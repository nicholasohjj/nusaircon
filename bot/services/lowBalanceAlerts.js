const { Markup } = require("telegraf");
const { botContexts } = require("../bot");
const { HOSTELS } = require("../constants");
const {
  THRESHOLD_RANGE_TEXT,
  formatThreshold,
  meterAlertThreshold,
  parseAlertThreshold,
} = require("./alertThreshold");
const { savedMeterCallbackData } = require("./savedMeterPicker");
const userStore = require("./userStore");
const { track, captureException } = require("../../services/analytics");
const { getMeterSummary } = require("../../services/ore");
const { getSutdMeterSummary } = require("../../services/sutdService");
const { escHtml } = require("../../services/utils");
const balanceReset = require("./balanceReset");
const { getBotUsername, topupStartUrl } = require("./roommateShare");

// A failed lookup gives null or "", and Number() would turn those into a
// balance of 0 and send a false alert.
function parseBalance(value) {
  if (value === null || value === undefined || value === "") return null;
  const balance = Number(value);
  return Number.isFinite(balance) ? balance : null;
}

async function fetchMeterBalance({ meterId, hostel }) {
  const summary =
    hostel === HOSTELS.SUTD
      ? await getSutdMeterSummary(meterId)
      : await getMeterSummary(meterId);
  return parseBalance(summary?.credit_bal);
}

// Group chat IDs are negative; private chat IDs are the user's ID.
function isGroupChatId(chatId) {
  return String(chatId).startsWith("-");
}

/**
 * @param {string|null} groupTopupUrl for a group chat, a link to top up in a
 *   private chat; groups can't use the callback button or the payment page
 */
function buildAlertMessage(meter, balance, groupTopupUrl = null) {
  const isGroup = isGroupChatId(meter.chatId);
  const button = isGroup
    ? groupTopupUrl && Markup.button.url("⚡ Top up", groupTopupUrl)
    : Markup.button.callback("⚡ Top up", savedMeterCallbackData("topup", meter));
  return {
    text:
      `⚠️ <b>Low balance</b>\n\n` +
      `🔌 ${escHtml(meter.label)} (<code>${meter.meterId}</code>)\n` +
      `💰 SGD ${balance.toFixed(2)} ` +
      `(alert level ${formatThreshold(meterAlertThreshold(meter))})\n\n` +
      `Top up soon so your electricity doesn't run out. ` +
      `Use /alerts off to stop these messages, or /alerts and an amount ` +
      `to change the level.`,
    extra: {
      parse_mode: "HTML",
      ...(button ? Markup.inlineKeyboard([[button]]) : {}),
    },
  };
}

function isBlockedByUser(err) {
  return err?.response?.error_code === 403;
}

/**
 * Sends one alert each time a meter drops below the threshold. The next alert
 * can only follow a check that sees the balance back above it.
 */
async function runLowBalanceCheck({
  store = userStore,
  contexts = botContexts,
  fetchBalance = fetchMeterBalance,
  fetchAverage = balanceReset.fetchAverageDaily,
  now = Date.now(),
} = {}) {
  const summary = {
    checked: 0,
    alerted: 0,
    recovered: 0,
    failed: 0,
    resetReminded: 0,
  };
  const balances = new Map();
  const averages = new Map();

  function lookupAverage(meter) {
    const key = `${meter.hostel}:${meter.meterId}`;
    if (!averages.has(key)) {
      averages.set(
        key,
        Promise.resolve()
          .then(() => fetchAverage(meter.meterId))
          .catch(() => null),
      );
    }
    return averages.get(key);
  }

  // Warns that credit will be lost at the reset. Each stage (14 and 3 days
  // before) is sent once per meter per reset date.
  async function maybeSendResetReminder(meter, context, balance) {
    const resetDate = balanceReset.getResetDate(
      context.config.audience,
      store,
      now,
    );
    if (!resetDate) return;
    const daysLeft = balanceReset.daysUntil(resetDate, now);
    const stage = balanceReset.dueReminderStage(daysLeft);
    if (stage === null) return;
    const marker = `${resetDate}:${stage}`;
    if (meter.resetReminder === marker) return;
    if (balance < balanceReset.MIN_LOSS_SGD) return;

    const avgDaily =
      meter.hostel === HOSTELS.SUTD || daysLeft === 0
        ? null
        : await lookupAverage(meter);
    const text = balanceReset.buildReminder({
      meter,
      resetDate,
      daysLeft,
      balance,
      avgDaily,
    });
    if (!text) return;

    try {
      await context.bot.telegram.sendMessage(meter.chatId, text, {
        parse_mode: "HTML",
      });
      store.setResetReminder(meter.chatId, meter.meterId, meter.hostel, marker);
      summary.resetReminded += 1;
    } catch (err) {
      summary.failed += 1;
      if (isBlockedByUser(err)) {
        store.disableLowBalanceAlertsForChat(meter.chatId);
      } else {
        captureException(err, meter.chatId, { route: "reset_reminder" });
      }
    }
  }

  async function groupLink(context, meter) {
    const username = await getBotUsername(context.bot);
    return username
      ? topupStartUrl(username, context.config.audience, meter.meterId, "group")
      : null;
  }

  // Sharing a lookup means roommates on one meter cost one EVS request.
  function lookupBalance(meter) {
    const key = `${meter.hostel}:${meter.meterId}`;
    if (!balances.has(key)) {
      balances.set(
        key,
        Promise.resolve()
          .then(() => fetchBalance(meter))
          .catch((err) => {
            captureException(err, meter.meterId, { route: "low_balance_check" });
            return null;
          }),
      );
    }
    return balances.get(key);
  }

  for (const meter of store.getLowBalanceAlertMeters()) {
    const context = contexts.find((candidate) =>
      candidate.config.allowedHostels.includes(meter.hostel),
    );
    if (!context) continue;

    summary.checked += 1;
    const balance = await lookupBalance(meter);
    if (balance === null) {
      summary.failed += 1;
      continue;
    }

    await maybeSendResetReminder(meter, context, balance);

    if (balance >= meterAlertThreshold(meter)) {
      if (meter.alertSentAt) {
        store.setLowBalanceAlertSentAt(meter.chatId, meter.meterId, meter.hostel, 0);
        summary.recovered += 1;
      }
      continue;
    }

    if (meter.alertSentAt) continue;

    const groupTopupUrl = isGroupChatId(meter.chatId)
      ? await groupLink(context, meter)
      : null;
    const { text, extra } = buildAlertMessage(meter, balance, groupTopupUrl);
    try {
      await context.bot.telegram.sendMessage(meter.chatId, text, extra);
      store.setLowBalanceAlertSentAt(
        meter.chatId,
        meter.meterId,
        meter.hostel,
        Date.now(),
      );
      summary.alerted += 1;
    } catch (err) {
      summary.failed += 1;
      if (isBlockedByUser(err)) {
        store.disableLowBalanceAlertsForChat(meter.chatId);
      } else {
        captureException(err, meter.chatId, { route: "low_balance_check" });
      }
    }
  }

  return summary;
}

let activeCheck = null;

/**
 * Starts a check in the background unless one is already running.
 * @returns {boolean} whether a new check started
 */
function startLowBalanceCheck(options) {
  if (activeCheck) return false;

  activeCheck = runLowBalanceCheck(options)
    .then((summary) => track("low_balance_check_completed", summary))
    .catch((err) =>
      captureException(err, "anonymous", { route: "low_balance_check" }),
    )
    .finally(() => {
      activeCheck = null;
    });

  return true;
}

// "SGD 10.00", or a pointer to /alerts when the meters differ.
function describeLevels(meters) {
  const levels = new Set(meters.map((meter) => meterAlertThreshold(meter)));
  return levels.size === 1
    ? formatThreshold([...levels][0])
    : "its alert level (see /alerts)";
}

async function handleAlertsCommand(ctx, config, store = userStore) {
  const chatId = ctx.chat?.id;
  if (!chatId) return;

  const action = String(ctx.message?.text || "")
    .trim()
    .split(/\s+/)[1]
    ?.toLowerCase();
  const threshold = parseAlertThreshold(action);
  const meters = store
    .getSavedMeters(chatId)
    .filter((meter) => config.allowedHostels.includes(meter.hostel));

  if (!meters.length) {
    return ctx.reply(
      "ℹ️ Low-balance alerts work on saved meters, and you don't have any yet. Use /topup and your meter will be saved.",
      config.mainKeyboard,
    );
  }

  if (action === "on" || action === "off") {
    const enabled = action === "on";
    store.setLowBalanceAlerts(chatId, config.allowedHostels, enabled);
    track("low_balance_alerts_changed", { chatId, enabled });
    return ctx.reply(
      enabled
        ? `🔔 Low-balance alerts are on for your saved meters. We check about once a day and message you when a balance drops below ${describeLevels(meters)}.\n\nAlerts can be late or missed, so check your balance before you rely on it.`
        : "🔕 Low-balance alerts are off.",
      config.mainKeyboard,
    );
  }

  if (threshold !== null || action === "default") {
    store.setLowBalanceAlertThreshold(chatId, config.allowedHostels, threshold);
    track("low_balance_threshold_changed", {
      chatId,
      threshold: threshold ?? "default",
    });
    const level = formatThreshold(
      meterAlertThreshold({ alertThreshold: threshold }),
    );
    return ctx.reply(
      `🔔 Low-balance alerts are on. We check about once a day and message you when a saved meter drops below ${level}.\n\nAlerts can be late or missed, so check your balance before you rely on it.`,
      config.mainKeyboard,
    );
  }

  const lines = meters.map(
    (meter) =>
      `${meter.lowBalanceAlerts ? "🔔" : "🔕"} ${meter.label} (${meter.meterId})` +
      ` · below ${formatThreshold(meterAlertThreshold(meter))}`,
  );
  return ctx.reply(
    (action ? `⚠️ Enter an amount between ${THRESHOLD_RANGE_TEXT}.\n\n` : "") +
      "Low-balance alerts message you when a saved meter drops below its alert level.\n\n" +
      `${lines.join("\n")}\n\n` +
      "Use /alerts on or /alerts off to change this, or /alerts and an amount, " +
      "such as /alerts 10, to set the level (/alerts default goes back to " +
      `${formatThreshold(meterAlertThreshold(null))}).`,
    config.mainKeyboard,
  );
}

module.exports = {
  buildAlertMessage,
  fetchMeterBalance,
  handleAlertsCommand,
  parseBalance,
  runLowBalanceCheck,
  startLowBalanceCheck,
};
