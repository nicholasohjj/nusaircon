import { beforeEach, describe, expect, test, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

process.env.NODE_ENV = "test";
process.env.TELEGRAM_BOT_TOKEN ||= "123456:test";
process.env.TELEGRAM_BOT_MODE = "polling";
process.env.DB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "evs-bets-"));
delete process.env.POSTHOG_API_KEY;

const require = createRequire(import.meta.url);
const { HOSTELS, createBotConfig } = require("../bot/constants");
const roomBets = require("../bot/services/roomBets");
const {
  createGroupGuard,
  groupCommands,
} = require("../bot/services/groupChat");

const userStorePath = require.resolve("../bot/services/userStore.js");
const originalUserStore = require.cache[userStorePath];

function loadFreshStore() {
  process.env.DB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "evs-bets-"));
  delete require.cache[userStorePath];
  const store = require("../bot/services/userStore.js");
  require.cache[userStorePath] = originalUserStore;
  return store;
}

// 10:00 on Monday 23 Nov 2026 in Singapore.
const NOW = Date.UTC(2026, 10, 23, 2);
const DAY = 24 * 60 * 60 * 1000;
const NUS = createBotConfig("nus");
const SUTD = createBotConfig("sutd");
const GROUP_ID = -1001234;
const BOT = "TestAirconBot";

function groupCtx({
  text = null,
  data = null,
  from = { id: 1, first_name: "Ann" },
} = {}) {
  return {
    chat: { id: GROUP_ID, type: "supergroup" },
    botInfo: { username: BOT },
    from,
    message: text === null ? undefined : { text },
    callbackQuery: data === null ? undefined : { data },
    reply: vi.fn().mockResolvedValue({}),
    answerCbQuery: vi.fn().mockResolvedValue(true),
    editMessageText: vi.fn().mockResolvedValue(true),
  };
}

function makeGuard(store, { config = NUS, now = NOW, fetchAverage } = {}) {
  return createGroupGuard(
    { config, state: {}, bot: { botInfo: { username: BOT } } },
    {
      store,
      fetchAverage: fetchAverage || vi.fn().mockResolvedValue(2.03),
      clock: () => now,
    },
  );
}

function linkGroup(store) {
  store.setGroupMeter(GROUP_ID, "12345678", HOSTELS.CP2NUS, [
    HOSTELS.CP2NUS,
    HOSTELS.CP2,
  ]);
}

function readings(from, amounts) {
  return amounts.map((amount, index) => ({
    reading_timestamp: `${roomBets.addDays(from, index)}T23:30:00`,
    reading_diff: amount,
  }));
}

describe("lines and payouts", () => {
  test("suggests a week at the recent daily rate, to the nearest 50 cents", () => {
    expect(roomBets.suggestLine(2.03)).toBe(14);
    expect(roomBets.suggestLine(2.1)).toBe(14.5);
    expect(roomBets.suggestLine(0.01)).toBe(0.5);
    expect(roomBets.suggestLine(null)).toBeNull();
    expect(roomBets.suggestLine(0)).toBeNull();
  });

  test.each([
    ["15", 15],
    ["$12.50", 12.5],
    ["SGD 20", 20],
    ["0.5", null],
    ["500", null],
    ["ten", null],
  ])("reads a line from %s", (text, expected) => {
    expect(roomBets.parseLine(text)).toBe(expected);
  });

  test("winners split the losing side in proportion to their stakes", () => {
    const stakes = [
      { userId: "1", side: "over", points: 30 },
      { userId: "2", side: "over", points: 10 },
      { userId: "3", side: "under", points: 20 },
    ];
    const result = roomBets.computePayouts(stakes, 15.2, 14);
    expect(result.outcome).toBe("over");
    expect(result.refunded).toBe(false);
    expect(result.payouts).toEqual(
      new Map([
        ["1", 45],
        ["2", 15],
      ]),
    );
  });

  test("points left over from rounding go to the biggest winner", () => {
    const stakes = [
      { userId: "1", side: "over", points: 10 },
      { userId: "2", side: "over", points: 20 },
      { userId: "3", side: "over", points: 10 },
      { userId: "4", side: "under", points: 10 },
    ];
    const { payouts } = roomBets.computePayouts(stakes, 15, 14);
    expect(payouts).toEqual(
      new Map([
        ["1", 12],
        ["2", 26],
        ["3", 12],
      ]),
    );
    const paidOut = [...payouts.values()].reduce((a, b) => a + b, 0);
    expect(paidOut).toBe(50);
  });

  test("a tie, a one-sided bet or missing data gives stakes back", () => {
    const stakes = [
      { userId: "1", side: "over", points: 30 },
      { userId: "2", side: "over", points: 10 },
    ];
    for (const [actual, outcome] of [
      [14, "push"],
      [9, "under"],
      [null, "void"],
    ]) {
      const result = roomBets.computePayouts(stakes, actual, 14);
      expect(result.outcome).toBe(outcome);
      expect(result.refunded).toBe(true);
      expect(result.payouts.get("1")).toBe(30);
    }
  });

  test("only counts readings inside the week", () => {
    const history = [
      ...readings("2026-11-23", [9, 1, 1, 1, 1, 1, 1, 1, 9]),
      { reading_timestamp: "2026-11-26T23:30:00", reading_diff: null },
    ];
    expect(roomBets.windowTotal(history, "2026-11-24", "2026-11-30")).toEqual({
      total: 7,
      days: 7,
    });
  });
});

describe("/bet in a group", () => {
  let store;
  beforeEach(() => {
    store = loadFreshStore();
  });

  test("needs a linked meter", async () => {
    const ctx = groupCtx({ text: "/bet" });
    await makeGuard(store)(ctx, vi.fn());
    expect(ctx.reply.mock.calls[0][0]).toContain("isn't linked to a meter");
  });

  test("isn't offered on SUTD, which has no usage history", async () => {
    const ctx = groupCtx({ text: "/bet" });
    await makeGuard(store, { config: SUTD })(ctx, vi.fn());
    expect(ctx.reply.mock.calls[0][0]).toContain("SUTD");
    expect(groupCommands(SUTD).map((entry) => entry.command)).not.toContain(
      "bet",
    );
    expect(groupCommands(NUS).map((entry) => entry.command)).toContain("bet");
  });

  test("opens a week from tomorrow with a line from last week", async () => {
    linkGroup(store);
    const ctx = groupCtx({ text: "/bet" });
    await makeGuard(store)(ctx, vi.fn());

    const market = store.getOpenBetMarket(GROUP_ID);
    expect(market).toMatchObject({
      meterId: "12345678",
      line: 14,
      startDate: "2026-11-24",
      endDate: "2026-11-30",
    });
    const [text, extra] = ctx.reply.mock.calls[0];
    expect(text).toContain("more than <b>SGD 14.00</b>");
    expect(text).toContain("24 Nov to 30 Nov");
    expect(text).toContain("no cash value");
    expect(extra.reply_markup.inline_keyboard[0][0].callback_data).toBe(
      `bet:${market.id}:over`,
    );
  });

  test("takes a line of your own, and shows the running bet after that", async () => {
    linkGroup(store);
    await makeGuard(store)(groupCtx({ text: "/bet 20" }), vi.fn());
    expect(store.getOpenBetMarket(GROUP_ID).line).toBe(20);

    const again = groupCtx({ text: "/bet 30" });
    await makeGuard(store)(again, vi.fn());
    expect(again.reply.mock.calls[0][0]).toContain("already a bet running");
    expect(store.getOpenBetMarket(GROUP_ID).line).toBe(20);
  });

  test("two /bet commands at once open only one bet", async () => {
    linkGroup(store);
    let release;
    const slow = new Promise((resolve) => {
      release = resolve;
    });
    const guard = makeGuard(store, { fetchAverage: () => slow });
    const first = groupCtx({ text: "/bet" });
    const second = groupCtx({ text: "/bet" });
    const pending = Promise.all([
      guard(first, vi.fn()),
      guard(second, vi.fn()),
    ]);
    release(2.03);
    await pending;

    const markets = store
      .getUnsettledBetMarkets()
      .filter((market) => market.groupId === String(GROUP_ID));
    expect(markets).toHaveLength(1);
    expect(second.reply.mock.calls[0][0]).toContain("already a bet running");
  });

  test("asks for a line when there's no recent usage", async () => {
    linkGroup(store);
    const ctx = groupCtx({ text: "/bet" });
    await makeGuard(store, {
      fetchAverage: vi.fn().mockRejectedValue(new Error("down")),
    })(ctx, vi.fn());
    expect(ctx.reply.mock.calls[0][0]).toContain("/bet 15");
    expect(store.getOpenBetMarket(GROUP_ID)).toBeNull();
  });
});

describe("betting with the buttons", () => {
  let store;
  let market;
  beforeEach(async () => {
    store = loadFreshStore();
    linkGroup(store);
    await makeGuard(store)(groupCtx({ text: "/bet 14" }), vi.fn());
    market = store.getOpenBetMarket(GROUP_ID);
  });

  async function tap(side, from = { id: 1, first_name: "Ann" }, now = NOW) {
    const ctx = groupCtx({ data: `bet:${market.id}:${side}`, from });
    await makeGuard(store, { now })(ctx, vi.fn());
    return ctx;
  }

  test("each tap moves 10 points onto a side and updates the message", async () => {
    await tap("over");
    const ctx = await tap("over");
    expect(ctx.answerCbQuery).toHaveBeenCalledWith(
      "You have 20 on Over. 80 points left.",
    );
    expect(ctx.editMessageText.mock.calls[0][0]).toContain(
      "Over: 20 points from 1 person",
    );
  });

  test("can't switch sides", async () => {
    await tap("over");
    const ctx = await tap("under");
    expect(ctx.answerCbQuery.mock.calls[0][0]).toContain("other side");
    expect(store.getBetStakes(market.id)).toEqual([
      { userId: "1", side: "over", points: 10 },
    ]);
  });

  test("can't bet more points than you have", async () => {
    for (let i = 0; i < 10; i += 1) await tap("under");
    const ctx = await tap("under");
    expect(ctx.answerCbQuery.mock.calls[0][0]).toContain("You need 10 points");
  });

  test("closes once the week starts", async () => {
    const ctx = await tap("over", undefined, NOW + DAY);
    expect(ctx.answerCbQuery).toHaveBeenCalledWith(
      "Betting on this one is closed.",
    );
    expect(store.getBetStakes(market.id)).toEqual([]);
  });

  test("ignores a button from another group's bet", async () => {
    const ctx = groupCtx({ data: `bet:${market.id}:over` });
    ctx.chat.id = -999;
    await makeGuard(store)(ctx, vi.fn());
    expect(ctx.answerCbQuery).toHaveBeenCalledWith(
      "This bet isn't running any more.",
    );
  });

  test("/points ranks the group", async () => {
    await tap("over", { id: 1, first_name: "Ann" });
    await tap("under", { id: 2, first_name: "<Bo>" });
    await tap("under", { id: 2, first_name: "<Bo>" });
    const ctx = groupCtx({ text: "/points" });
    await makeGuard(store)(ctx, vi.fn());
    expect(ctx.reply.mock.calls[0][0]).toContain(
      "🥇 Ann: 90\n🥈 &lt;Bo&gt;: 80",
    );
  });

  describe("settling", () => {
    const context = (sendMessage) => [
      { config: NUS, bot: { telegram: { sendMessage } } },
    ];
    // 10:00 on Tuesday 1 Dec, the day after the week ends.
    const SETTLE = Date.UTC(2026, 11, 1, 2);

    test("pays the winners and posts the result in the group", async () => {
      await tap("over", { id: 1, first_name: "Ann" });
      await tap("under", { id: 2, first_name: "Bo" });
      await tap("under", { id: 2, first_name: "Bo" });
      const sendMessage = vi.fn().mockResolvedValue({});
      const fetchUsage = vi.fn().mockResolvedValue({
        history: readings("2026-11-24", [3, 3, 3, 3, 3, 0, 0.5]),
      });

      const summary = await roomBets.runBetSettlement({
        store,
        contexts: context(sendMessage),
        fetchUsage,
        now: SETTLE,
      });

      expect(summary).toMatchObject({ settled: 1, waiting: 0 });
      expect(fetchUsage).toHaveBeenCalledWith("12345678", 9);
      const text = sendMessage.mock.calls[0][1];
      expect(sendMessage.mock.calls[0][0]).toBe(String(GROUP_ID));
      expect(text).toContain(
        "spent <b>SGD 15.50</b> against a line of SGD 14.00",
      );
      expect(text).toContain("⬆️ Over wins");
      expect(text).toContain("🟢 Ann: +20");
      expect(text).toContain("🔴 Bo: −20");
      expect(store.getBetLeaderboard(GROUP_ID)).toEqual([
        { userId: "1", name: "Ann", points: 120 },
        { userId: "2", name: "Bo", points: 80 },
      ]);
      expect(store.getOpenBetMarket(GROUP_ID)).toBeNull();
    });

    test("waits for missing readings, then calls the bet off", async () => {
      await tap("over");
      const sendMessage = vi.fn().mockResolvedValue({});
      const fetchUsage = vi.fn().mockResolvedValue({
        history: readings("2026-11-24", [3, 3, 3]),
      });

      const waiting = await roomBets.runBetSettlement({
        store,
        contexts: context(sendMessage),
        fetchUsage,
        now: SETTLE,
      });
      expect(waiting.waiting).toBe(1);
      expect(sendMessage).not.toHaveBeenCalled();

      const voided = await roomBets.runBetSettlement({
        store,
        contexts: context(sendMessage),
        fetchUsage,
        now: SETTLE + 3 * DAY,
      });
      expect(voided.voided).toBe(1);
      expect(sendMessage.mock.calls[0][1]).toContain("this bet is off");
      expect(store.getBetLeaderboard(GROUP_ID)[0].points).toBe(100);
    });

    test("doesn't settle before the week is over", async () => {
      const fetchUsage = vi.fn();
      await roomBets.runBetSettlement({
        store,
        contexts: context(vi.fn()),
        fetchUsage,
        now: Date.UTC(2026, 10, 30, 2),
      });
      expect(fetchUsage).not.toHaveBeenCalled();
    });

    test("lifts anyone who went broke back up to 20", async () => {
      for (let i = 0; i < 10; i += 1)
        await tap("under", { id: 2, first_name: "Bo" });
      await tap("over", { id: 1, first_name: "Ann" });
      await roomBets.runBetSettlement({
        store,
        contexts: context(vi.fn().mockResolvedValue({})),
        fetchUsage: vi.fn().mockResolvedValue({
          history: readings("2026-11-24", [5, 5, 5, 5, 5, 5, 5]),
        }),
        now: SETTLE,
      });
      expect(store.getBetLeaderboard(GROUP_ID)).toEqual([
        { userId: "1", name: "Ann", points: 200 },
        { userId: "2", name: "Bo", points: 20 },
      ]);
    });
  });

  test("the SUTD bot leaving the group keeps the NUS bot's bets", async () => {
    await tap("over");
    const ctx = {
      ...groupCtx(),
      myChatMember: {
        old_chat_member: { status: "member" },
        new_chat_member: { status: "left" },
      },
    };
    await makeGuard(store, { config: SUTD })(ctx, vi.fn());
    expect(store.getOpenBetMarket(GROUP_ID)).not.toBeNull();
    expect(store.getBetLeaderboard(GROUP_ID)).toHaveLength(1);
  });

  test("removing the bot from the group deletes its bets", async () => {
    await tap("over");
    const ctx = {
      ...groupCtx(),
      myChatMember: {
        old_chat_member: { status: "member" },
        new_chat_member: { status: "left" },
      },
    };
    await makeGuard(store)(ctx, vi.fn());
    expect(store.getOpenBetMarket(GROUP_ID)).toBeNull();
    expect(store.getBetLeaderboard(GROUP_ID)).toEqual([]);
  });
});
