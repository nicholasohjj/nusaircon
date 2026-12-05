const { Markup } = require("telegraf");
const userStore = require("./userStore");
const balanceReset = require("./balanceReset");
const { getMeterUsage } = require("../../services/ore");
const { track, captureException } = require("../../services/analytics");
const { escHtml } = require("../../services/utils");

// Room bets: people in a room's group chat bet play points on whether the
// room's meter will spend more or less than a line over the next 7 days. The
// meter's own daily usage settles it. Points have no cash value and can't be
// bought, sold or moved, so nothing of value changes hands.

const STARTING_POINTS = 100;
const STAKE = 10;
// After each settlement, anyone in the group below this is raised to it, so
// nobody is locked out of the game for good.
const COMEBACK_POINTS = 20;
const WINDOW_DAYS = 7;
// Days after the window to wait for EVS to fill in missing readings.
const GRACE_DAYS = 3;
const LINE_MIN = 1;
const LINE_MAX = 200;
const CALLBACK_PATTERN = /^bet:(\d+):(over|under)$/;

function addDays(date, days) {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** A week's spend from a daily average, to the nearest SGD 0.50. */
function suggestLine(avgDaily) {
  if (!Number.isFinite(avgDaily) || avgDaily <= 0) return null;
  return Math.max(0.5, Math.round(avgDaily * WINDOW_DAYS * 2) / 2);
}

/** "/bet 14.5" → 14.5; null for anything outside the allowed range. */
function parseLine(text) {
  const clean = String(text || "")
    .trim()
    .replace(/^(?:sgd|\$)\s*/i, "");
  if (!/^\d+(?:\.\d{1,2})?$/.test(clean)) return null;
  const line = Number(clean);
  return line >= LINE_MIN && line <= LINE_MAX ? line : null;
}

function sgd(amount) {
  return `SGD ${amount.toFixed(2)}`;
}

/** Total spend over the window's days, and how many of them have a reading. */
function windowTotal(history, startDate, endDate) {
  const byDay = new Map();
  for (const record of history || []) {
    const day = String(record?.reading_timestamp || "").slice(0, 10);
    const amount = Number(record?.reading_diff);
    if (day < startDate || day > endDate) continue;
    if (record?.reading_diff == null || !Number.isFinite(amount) || amount < 0)
      continue;
    byDay.set(day, amount);
  }
  let total = 0;
  for (const amount of byDay.values()) total += amount;
  return { total, days: byDay.size };
}

/**
 * Who gets what back. Winners share the losing side's points in proportion
 * to their stakes, on top of their own. A tie, a void market or a market with
 * nobody on one side gives everyone their stake back.
 * @returns {{ outcome: "over"|"under"|"push"|"void", refunded: boolean,
 *   payouts: Map<string, number> }}
 */
function computePayouts(stakes, actual, line) {
  const refund = (outcome) => ({
    outcome,
    refunded: true,
    payouts: new Map(stakes.map((stake) => [stake.userId, stake.points])),
  });

  if (actual === null) return refund("void");
  if (Math.abs(actual - line) < 0.005) return refund("push");

  const outcome = actual > line ? "over" : "under";
  const winners = stakes.filter((stake) => stake.side === outcome);
  const losers = stakes.filter((stake) => stake.side !== outcome);
  if (!winners.length || !losers.length) {
    return { ...refund(outcome), outcome };
  }

  const winPool = winners.reduce((sum, stake) => sum + stake.points, 0);
  const losePool = losers.reduce((sum, stake) => sum + stake.points, 0);
  const payouts = new Map();
  let paid = 0;
  for (const stake of winners) {
    const share = Math.floor((losePool * stake.points) / winPool);
    payouts.set(stake.userId, stake.points + share);
    paid += share;
  }
  // Rounding each share down can leave a few points over. They go to the
  // biggest winning stake, so the whole losing pool is always paid out.
  const biggest = [...winners].sort(
    (a, b) => b.points - a.points || a.userId.localeCompare(b.userId),
  )[0];
  payouts.set(biggest.userId, payouts.get(biggest.userId) + losePool - paid);
  return { outcome, refunded: false, payouts };
}

function bettingOpen(market, now) {
  return balanceReset.todayInSingapore(now) < market.startDate;
}

function sideTotals(stakes) {
  const totals = {
    over: { points: 0, people: 0 },
    under: { points: 0, people: 0 },
  };
  for (const stake of stakes) {
    totals[stake.side].points += stake.points;
    totals[stake.side].people += 1;
  }
  return totals;
}

function peopleText(count) {
  return count === 1 ? "1 person" : `${count} people`;
}

function marketText(market, stakes, now) {
  const from = balanceReset.formatResetDate(market.startDate);
  const to = balanceReset.formatResetDate(market.endDate);
  const totals = sideTotals(stakes);
  const open = bettingOpen(market, now);
  return [
    "🎲 <b>Room bet</b>",
    "",
    `Will this room spend more than <b>${sgd(market.line)}</b> on electricity from ${from} to ${to}?`,
    "",
    `⬆️ Over: ${totals.over.points} points from ${peopleText(totals.over.people)}`,
    `⬇️ Under: ${totals.under.points} points from ${peopleText(totals.under.people)}`,
    "",
    open
      ? `Each tap bets ${STAKE} points. Betting closes at midnight before ${from}. Winners split the losing side's points.`
      : `Betting is closed. I'll post the result after ${to}, once the meter's readings are in.`,
    "",
    "<i>Points are just for fun. They have no cash value and can't be bought or swapped.</i>",
  ].join("\n");
}

function marketKeyboard(market) {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback(
        `⬆️ Over ${sgd(market.line)}`,
        `bet:${market.id}:over`,
      ),
      Markup.button.callback(
        `⬇️ Under ${sgd(market.line)}`,
        `bet:${market.id}:under`,
      ),
    ],
  ]);
}

function marketExtra(market, now) {
  return {
    parse_mode: "HTML",
    ...(bettingOpen(market, now) ? marketKeyboard(market) : {}),
  };
}

function displayName(from) {
  const name = [from?.first_name, from?.last_name].filter(Boolean).join(" ");
  return (name || from?.username || "Someone").slice(0, 32);
}

/**
 * /bet shows the group's current bet, or starts one on its linked meter.
 * /bet 14.5 starts one with a line of your own.
 */
async function handleBetCommand(
  ctx,
  args,
  meter,
  { store, fetchAverage, now },
) {
  const groupId = ctx.chat.id;
  const showCurrent = (current, note) =>
    ctx.reply(
      (note ? "There's already a bet running here. Here it is:\n\n" : "") +
        marketText(current, store.getBetStakes(current.id), now),
      marketExtra(current, now),
    );

  const current = store.getOpenBetMarket(groupId);
  if (current) return showCurrent(current, Boolean(args));

  let line;
  if (args) {
    line = parseLine(args);
    if (line === null) {
      return ctx.reply(
        `⚠️ Send /bet on its own for a line based on last week, or /bet and an amount from ${LINE_MIN} to ${LINE_MAX}, such as <code>/bet 15</code>.`,
        { parse_mode: "HTML" },
      );
    }
  } else {
    const avgDaily = await Promise.resolve()
      .then(() => fetchAverage(meter.meterId))
      .catch(() => null);
    line = suggestLine(avgDaily);
    if (line === null) {
      return ctx.reply(
        "⚠️ I couldn't get enough recent usage to set a line. Pick one yourself, for example <code>/bet 15</code> for SGD 15.",
        { parse_mode: "HTML" },
      );
    }
  }

  const startDate = addDays(balanceReset.todayInSingapore(now), 1);
  const market = store.createBetMarket({
    groupId,
    meterId: meter.meterId,
    hostel: meter.hostel,
    line,
    startDate,
    endDate: addDays(startDate, WINDOW_DAYS - 1),
  });
  // Someone else opened one while we were looking up last week's usage.
  if (!market) return showCurrent(store.getOpenBetMarket(groupId), true);
  track("room_bet_opened", {
    chatId: groupId,
    meterId: meter.meterId,
    line,
    custom: Boolean(args),
  });
  return ctx.reply(marketText(market, [], now), marketExtra(market, now));
}

async function handleBetAction(ctx, { store, now }) {
  const match = String(ctx.callbackQuery?.data || "").match(CALLBACK_PATTERN);
  if (!match) return false;
  const answer = (text) => ctx.answerCbQuery(text).catch(() => {});

  const market = store.getBetMarket(Number(match[1]));
  if (!market || market.groupId !== String(ctx.chat?.id)) {
    await answer("This bet isn't running any more.");
    return true;
  }
  if (market.status !== "open" || !bettingOpen(market, now)) {
    await answer("Betting on this one is closed.");
    return true;
  }

  const userId = ctx.from?.id;
  if (!userId) return true;
  const side = match[2];
  store.getBetWallet(
    market.groupId,
    userId,
    displayName(ctx.from),
    STARTING_POINTS,
  );
  const result = store.placeBetStake(market, userId, side, STAKE);

  if (!result.ok) {
    await answer(
      result.reason === "side"
        ? "You've already bet on the other side of this one."
        : `You need ${STAKE} points to bet. Everyone below ${COMEBACK_POINTS} goes back up to ${COMEBACK_POINTS} after each result.`,
    );
    return true;
  }

  track("room_bet_placed", {
    chatId: market.groupId,
    marketId: market.id,
    side,
  });
  await answer(
    `You have ${result.staked} on ${side === "over" ? "Over" : "Under"}. ${result.balance} points left.`,
  );
  await ctx
    .editMessageText(
      marketText(market, store.getBetStakes(market.id), now),
      marketExtra(market, now),
    )
    .catch(() => {});
  return true;
}

function handlePointsCommand(ctx, { store }) {
  const board = store.getBetLeaderboard(ctx.chat.id);
  if (!board.length) {
    return ctx.reply(
      `Nobody here has bet yet. Send /bet to start one. Everyone starts with ${STARTING_POINTS} points.`,
    );
  }
  const medals = ["🥇", "🥈", "🥉"];
  const lines = board.map(
    (row, index) =>
      `${medals[index] || `${index + 1}.`} ${escHtml(row.name)}: ${row.points}`,
  );
  return ctx.reply(`🏆 <b>Points in this group</b>\n\n${lines.join("\n")}`, {
    parse_mode: "HTML",
  });
}

function resultText(market, stakes, settled, names) {
  const { outcome, refunded, payouts, actual } = settled;
  const lines = ["🎲 <b>Room bet result</b>", ""];

  if (outcome === "void") {
    lines.push(
      `I couldn't get all the meter readings for ${balanceReset.formatResetDate(market.startDate)} to ${balanceReset.formatResetDate(market.endDate)}, so this bet is off and everyone gets their points back.`,
    );
  } else {
    lines.push(
      `This room spent <b>${sgd(actual)}</b> against a line of ${sgd(market.line)}.`,
    );
    if (outcome === "push") {
      lines.push(
        "That's exactly the line, so everyone gets their points back.",
      );
    } else {
      lines.push(`${outcome === "over" ? "⬆️ Over" : "⬇️ Under"} wins.`);
      if (refunded && stakes.length) {
        lines.push(
          "Nobody took the other side, so everyone gets their points back.",
        );
      }
    }
  }

  if (!refunded && stakes.length) {
    lines.push("");
    for (const stake of stakes) {
      const change = (payouts.get(stake.userId) || 0) - stake.points;
      const name = escHtml(names.get(stake.userId) || "Someone");
      lines.push(
        `${change >= 0 ? "🟢" : "🔴"} ${name}: ${change >= 0 ? "+" : "−"}${Math.abs(change)}`,
      );
    }
  }

  lines.push("", "/points for standings, /bet to start the next one.");
  return lines.join("\n");
}

/**
 * Settles every bet whose week is over and posts the result in its group.
 * Waits up to GRACE_DAYS for missing readings, then calls the bet off.
 */
async function runBetSettlement({
  store = userStore,
  // Required lazily: ../bot needs a bot token, and the group chat code loads
  // this module even where there is none, such as the UI tests in CI.
  contexts = require("../bot").botContexts,
  fetchUsage = getMeterUsage,
  now = Date.now(),
} = {}) {
  const summary = { settled: 0, voided: 0, waiting: 0, failed: 0 };

  for (const market of store.getUnsettledBetMarkets()) {
    const daysSinceEnd = -balanceReset.daysUntil(market.endDate, now);
    if (daysSinceEnd < 1) continue;

    let actual = null;
    try {
      const back = -balanceReset.daysUntil(market.startDate, now) + 2;
      const usage = await fetchUsage(market.meterId, back);
      const { total, days } = windowTotal(
        usage?.history,
        market.startDate,
        market.endDate,
      );
      if (days >= WINDOW_DAYS) actual = Math.round(total * 100) / 100;
    } catch (err) {
      captureException(err, market.meterId, { route: "room_bet_settle" });
    }

    if (actual === null && daysSinceEnd <= GRACE_DAYS) {
      summary.waiting += 1;
      continue;
    }

    const stakes = store.getBetStakes(market.id);
    const settled = { ...computePayouts(stakes, actual, market.line), actual };
    const names = new Map(
      store
        .getBetLeaderboard(market.groupId, 1000)
        .map((row) => [row.userId, row.name]),
    );
    const done = store.settleBetMarket(
      market,
      actual === null ? "void" : "settled",
      actual,
      settled.payouts,
      COMEBACK_POINTS,
    );
    if (!done) continue;
    summary[actual === null ? "voided" : "settled"] += 1;
    track("room_bet_settled", {
      chatId: market.groupId,
      marketId: market.id,
      outcome: settled.outcome,
    });

    const context = contexts.find((candidate) =>
      candidate.config.allowedHostels.includes(market.hostel),
    );
    if (!context) continue;
    try {
      await context.bot.telegram.sendMessage(
        market.groupId,
        resultText(market, stakes, settled, names),
        { parse_mode: "HTML" },
      );
    } catch (err) {
      summary.failed += 1;
      if (err?.response?.error_code !== 403) {
        captureException(err, market.groupId, { route: "room_bet_settle" });
      }
    }
  }

  return summary;
}

let activeSettlement = null;

/** Starts a settlement in the background unless one is already running. */
function startBetSettlement(options) {
  if (activeSettlement) return false;
  activeSettlement = runBetSettlement(options)
    .then((summary) => track("room_bet_settlement_completed", summary))
    .catch((err) =>
      captureException(err, "anonymous", { route: "room_bet_settle" }),
    )
    .finally(() => {
      activeSettlement = null;
    });
  return true;
}

module.exports = {
  COMEBACK_POINTS,
  STAKE,
  STARTING_POINTS,
  addDays,
  computePayouts,
  handleBetAction,
  handleBetCommand,
  handlePointsCommand,
  marketText,
  parseLine,
  runBetSettlement,
  startBetSettlement,
  suggestLine,
  windowTotal,
};
