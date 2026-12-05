const Database = require("better-sqlite3");
const path = require("path");
const fs = require("fs");
const { resolveDbDir } = require("./dbDir");

// Railway Volume should be mounted at /data. Fall back to local for dev.
const DB_DIR = resolveDbDir();
const DB_PATH = path.join(DB_DIR, "evs_users.db");

if (process.env.DB_DIR?.trim() === "/data" && DB_DIR === ".") {
  console.warn(
    "DB_DIR=/data but /data is not available locally; using ./evs_users.db. Use DB_DIR=/data on Railway with a mounted volume.",
  );
}

fs.mkdirSync(DB_DIR, { recursive: true });

const db = new Database(DB_PATH);

// WAL mode: better concurrent read performance, safer on crashes
db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    chat_id   TEXT PRIMARY KEY,
    meter_id  TEXT NOT NULL,
    hostel    TEXT NOT NULL,
    saved_at  INTEGER NOT NULL,
    last_seen INTEGER NOT NULL DEFAULT 0
  )
`);

function ensureColumn(tableName, columnName, definition) {
  const columns = db
    .prepare(`PRAGMA table_info(${tableName})`)
    .all()
    .map((column) => column.name);

  if (!columns.includes(columnName)) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
  }
}

ensureColumn("users", "saved_at", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("users", "last_seen", "INTEGER NOT NULL DEFAULT 0");

db.exec(`
  CREATE TABLE IF NOT EXISTS user_meters (
    chat_id   TEXT NOT NULL,
    meter_id  TEXT NOT NULL,
    hostel    TEXT NOT NULL,
    label     TEXT NOT NULL,
    saved_at  INTEGER NOT NULL,
    last_used INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (chat_id, meter_id, hostel)
  )
`);

db.exec(`
  INSERT OR IGNORE INTO user_meters (
    chat_id,
    meter_id,
    hostel,
    label,
    saved_at,
    last_used
  )
  SELECT
    chat_id,
    meter_id,
    hostel,
    'Meter ' || substr(meter_id, -4),
    saved_at,
    COALESCE(NULLIF(last_seen, 0), saved_at)
  FROM users
`);

ensureColumn("user_meters", "low_balance_alerts", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("user_meters", "alert_sent_at", "INTEGER NOT NULL DEFAULT 0");
// The chat's own low-balance alert level in SGD; NULL means the default.
ensureColumn("user_meters", "alert_threshold", "REAL");
// "<reset date>:<days-before stage>" of the last balance-reset reminder sent.
ensureColumn("user_meters", "reset_reminder", "TEXT NOT NULL DEFAULT ''");

// Small owner-set values that must survive a restart, such as reset dates.
db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )
`);

function getSetting(key) {
  return (
    db.prepare("SELECT value FROM settings WHERE key = ?").get(key)?.value ??
    null
  );
}

/** Saves a setting; null or "" removes it. */
function setSetting(key, value) {
  if (value === null || value === undefined || value === "") {
    db.prepare("DELETE FROM settings WHERE key = ?").run(key);
    return;
  }
  db.prepare(
    `
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `,
  ).run(key, String(value));
}

// Successful top-ups made through the bot, for /paid. Keyed by the payment
// reference so a repeated notification is only counted once.
db.exec(`
  CREATE TABLE IF NOT EXISTS topup_payments (
    ref      TEXT PRIMARY KEY,
    chat_id  TEXT NOT NULL,
    meter_id TEXT NOT NULL,
    hostel   TEXT NOT NULL,
    amount   REAL NOT NULL,
    paid_at  INTEGER NOT NULL
  )
`);
db.exec(
  "CREATE INDEX IF NOT EXISTS topup_payments_meter ON topup_payments (meter_id, hostel, paid_at)",
);

/** @returns {boolean} false if this payment was already recorded */
function recordTopupPayment({ ref, chatId, meterId, hostel, amount, paidAt }) {
  return (
    db
      .prepare(
        `
        INSERT OR IGNORE INTO topup_payments
          (ref, chat_id, meter_id, hostel, amount, paid_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `,
      )
      .run(String(ref), String(chatId), meterId, hostel, amount, paidAt)
      .changes > 0
  );
}

/** Each chat's total for a meter since a time, largest first. */
function getTopupTotals(meterId, hostels, since) {
  if (!hostels.length) return [];
  return db
    .prepare(
      `
      SELECT chat_id, SUM(amount) AS total, COUNT(*) AS count
      FROM topup_payments
      WHERE meter_id = ?
        AND hostel IN (${hostels.map(() => "?").join(", ")})
        AND paid_at >= ?
      GROUP BY chat_id
      ORDER BY total DESC, chat_id
    `,
    )
    .all(meterId, ...hostels, since)
    .map((row) => ({ chatId: row.chat_id, total: row.total, count: row.count }));
}

// Room bets: a group bets play points on its own meter's spend over 7 days.
// Points have no cash value and can't be bought, sold or moved between groups.
db.exec(`
  CREATE TABLE IF NOT EXISTS bet_markets (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id   TEXT NOT NULL,
    meter_id   TEXT NOT NULL,
    hostel     TEXT NOT NULL,
    line       REAL NOT NULL,
    start_date TEXT NOT NULL,
    end_date   TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'open',
    actual     REAL,
    created_at INTEGER NOT NULL
  )
`);
db.exec(
  "CREATE INDEX IF NOT EXISTS bet_markets_group ON bet_markets (group_id, status)",
);
db.exec(`
  CREATE TABLE IF NOT EXISTS bet_stakes (
    market_id INTEGER NOT NULL,
    user_id   TEXT NOT NULL,
    side      TEXT NOT NULL,
    points    INTEGER NOT NULL,
    PRIMARY KEY (market_id, user_id)
  )
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS bet_wallets (
    group_id TEXT NOT NULL,
    user_id  TEXT NOT NULL,
    name     TEXT NOT NULL,
    points   INTEGER NOT NULL,
    PRIMARY KEY (group_id, user_id)
  )
`);

function marketRow(row) {
  return row
    ? {
        id: row.id,
        groupId: row.group_id,
        meterId: row.meter_id,
        hostel: row.hostel,
        line: row.line,
        startDate: row.start_date,
        endDate: row.end_date,
        status: row.status,
        actual: row.actual,
      }
    : null;
}

/** The group's market that hasn't been settled yet, or null. */
function getOpenBetMarket(groupId) {
  return marketRow(
    db
      .prepare(
        "SELECT * FROM bet_markets WHERE group_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1",
      )
      .get(String(groupId)),
  );
}

function getBetMarket(id) {
  return marketRow(
    db.prepare("SELECT * FROM bet_markets WHERE id = ?").get(id),
  );
}

function getUnsettledBetMarkets() {
  return db
    .prepare("SELECT * FROM bet_markets WHERE status = 'open' ORDER BY id")
    .all()
    .map(marketRow);
}

/**
 * Opens a market unless the group already has one. Checking and inserting in
 * one transaction stops two /bet commands at once from opening two.
 * @returns {object|null} the new market, or null if one is already open
 */
const createBetMarket = db.transaction(function createBetMarket({
  groupId,
  meterId,
  hostel,
  line,
  startDate,
  endDate,
}) {
  if (getOpenBetMarket(groupId)) return null;
  const { lastInsertRowid } = db
    .prepare(
      `
      INSERT INTO bet_markets
        (group_id, meter_id, hostel, line, start_date, end_date, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
    )
    .run(
      String(groupId),
      meterId,
      hostel,
      line,
      startDate,
      endDate,
      Date.now(),
    );
  return getBetMarket(Number(lastInsertRowid));
});

/** A player's wallet in a group, created with the starting points if new. */
function getBetWallet(groupId, userId, name, startingPoints) {
  db.prepare(
    `
    INSERT INTO bet_wallets (group_id, user_id, name, points) VALUES (?, ?, ?, ?)
    ON CONFLICT(group_id, user_id) DO UPDATE SET name = excluded.name
  `,
  ).run(String(groupId), String(userId), name, startingPoints);
  return db
    .prepare(
      "SELECT points FROM bet_wallets WHERE group_id = ? AND user_id = ?",
    )
    .get(String(groupId), String(userId)).points;
}

function getBetStakes(marketId) {
  return db
    .prepare("SELECT user_id, side, points FROM bet_stakes WHERE market_id = ?")
    .all(marketId)
    .map((row) => ({
      userId: row.user_id,
      side: row.side,
      points: row.points,
    }));
}

/**
 * Moves points from a wallet onto a side of a market, in one transaction.
 * @returns {{ ok: true, staked: number, balance: number } |
 *   { ok: false, reason: "points" | "side" }}
 */
const placeBetStake = db.transaction((market, userId, side, points) => {
  const user = String(userId);
  const wallet = db
    .prepare(
      "SELECT points FROM bet_wallets WHERE group_id = ? AND user_id = ?",
    )
    .get(market.groupId, user);
  if (!wallet || wallet.points < points) return { ok: false, reason: "points" };

  const existing = db
    .prepare(
      "SELECT side, points FROM bet_stakes WHERE market_id = ? AND user_id = ?",
    )
    .get(market.id, user);
  if (existing && existing.side !== side) return { ok: false, reason: "side" };

  db.prepare(
    "UPDATE bet_wallets SET points = points - ? WHERE group_id = ? AND user_id = ?",
  ).run(points, market.groupId, user);
  db.prepare(
    `
    INSERT INTO bet_stakes (market_id, user_id, side, points) VALUES (?, ?, ?, ?)
    ON CONFLICT(market_id, user_id) DO UPDATE SET points = points + excluded.points
  `,
  ).run(market.id, user, side, points);

  return {
    ok: true,
    staked: (existing?.points || 0) + points,
    balance: wallet.points - points,
  };
});

/**
 * Closes a market and pays out, in one transaction.
 * @param {Map<string, number>} payouts user ID → points to add
 * @param {number} floor wallets in the group below this are raised to it
 */
const settleBetMarket = db.transaction(
  (market, status, actual, payouts, floor) => {
    const changed = db
      .prepare(
        "UPDATE bet_markets SET status = ?, actual = ? WHERE id = ? AND status = 'open'",
      )
      .run(status, actual, market.id).changes;
    if (!changed) return false;
    const add = db.prepare(
      "UPDATE bet_wallets SET points = points + ? WHERE group_id = ? AND user_id = ?",
    );
    for (const [userId, points] of payouts)
      add.run(points, market.groupId, userId);
    db.prepare(
      "UPDATE bet_wallets SET points = ? WHERE group_id = ? AND points < ?",
    ).run(floor, market.groupId, floor);
    return true;
  },
);

function getBetLeaderboard(groupId, limit = 10) {
  return db
    .prepare(
      `
      SELECT user_id, name, points FROM bet_wallets
      WHERE group_id = ?
      ORDER BY points DESC, name
      LIMIT ?
    `,
    )
    .all(String(groupId), limit)
    .map((row) => ({
      userId: row.user_id,
      name: row.name,
      points: row.points,
    }));
}

function forgetBets(groupId) {
  const id = String(groupId);
  db.transaction(() => {
    db.prepare(
      "DELETE FROM bet_stakes WHERE market_id IN (SELECT id FROM bet_markets WHERE group_id = ?)",
    ).run(id);
    db.prepare("DELETE FROM bet_markets WHERE group_id = ?").run(id);
    db.prepare("DELETE FROM bet_wallets WHERE group_id = ?").run(id);
  })();
}

/**
 * Links a group chat to one meter, replacing any earlier link. Alerts start
 * on, since getting them in the room's chat is the point of linking. Groups
 * only get a user_meters row, so they stay out of broadcasts and user counts.
 */
function setGroupMeter(groupId, meterId, hostel, ownedHostels) {
  const placeholders = ownedHostels.map(() => "?").join(", ");
  const now = Date.now();
  db.transaction(() => {
    db.prepare(
      `DELETE FROM user_meters WHERE chat_id = ? AND hostel IN (${placeholders})`,
    ).run(String(groupId), ...ownedHostels);
    db.prepare(
      `
      INSERT INTO user_meters
        (chat_id, meter_id, hostel, label, saved_at, last_used, low_balance_alerts)
      VALUES (?, ?, ?, 'Room', ?, ?, 1)
    `,
    ).run(String(groupId), meterId, hostel, now, now);
  })();
}

/** A group that became a supergroup gets a new ID; keep its meter. */
function moveChat(fromChatId, toChatId) {
  const from = String(fromChatId);
  const to = String(toChatId);
  db.transaction(() => {
    db.prepare(
      "UPDATE OR REPLACE user_meters SET chat_id = ? WHERE chat_id = ?",
    ).run(to, from);
    db.prepare("UPDATE bet_markets SET group_id = ? WHERE group_id = ?").run(
      to,
      from,
    );
    db.prepare(
      "UPDATE OR REPLACE bet_wallets SET group_id = ? WHERE group_id = ?",
    ).run(to, from);
  })();
}

function defaultLabel(meterId) {
  return `Meter ${String(meterId).slice(-4)}`;
}

function normalizeLabel(label, meterId) {
  const clean = String(label || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 24);
  return clean || defaultLabel(meterId);
}

function syncPrimaryUserRow(chatId) {
  const row = db
    .prepare(
      `
      SELECT meter_id, hostel, saved_at, last_used
      FROM user_meters
      WHERE chat_id = ?
      ORDER BY last_used DESC, saved_at DESC, rowid DESC
      LIMIT 1
    `,
    )
    .get(String(chatId));

  if (!row) {
    db.prepare("DELETE FROM users WHERE chat_id = ?").run(String(chatId));
    return null;
  }

  db.prepare(
    `
    INSERT INTO users (chat_id, meter_id, hostel, saved_at, last_seen)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(chat_id) DO UPDATE SET
      meter_id = excluded.meter_id,
      hostel = excluded.hostel,
      saved_at = excluded.saved_at
  `,
  ).run(
    String(chatId),
    row.meter_id,
    row.hostel,
    row.saved_at,
    row.last_used || 0,
  );

  return row;
}

/**
 * Save or overwrite a user's meter ID and hostel.
 * @param {string|number} chatId
 * @param {string} meterId   — 8-digit string
 * @param {string} hostel    — "cp2" | "cp2nus" | "sutd"
 * @param {string} label
 */
function saveUser(chatId, meterId, hostel, label = "") {
  const now = Date.now();
  const chatIdText = String(chatId);
  const cleanLabel = normalizeLabel(label, meterId);

  db.prepare(
    `
    INSERT INTO user_meters (chat_id, meter_id, hostel, label, saved_at, last_used)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(chat_id, meter_id, hostel) DO UPDATE SET
      label = CASE
        WHEN excluded.label = ? THEN user_meters.label
        ELSE excluded.label
      END,
      saved_at = excluded.saved_at,
      last_used = excluded.last_used
  `,
  ).run(chatIdText, meterId, hostel, cleanLabel, now, now, defaultLabel(meterId));

  db.prepare(
    `
    INSERT INTO users (chat_id, meter_id, hostel, saved_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(chat_id) DO UPDATE SET
      meter_id = excluded.meter_id,
      hostel   = excluded.hostel,
      saved_at = excluded.saved_at
  `,
  ).run(chatIdText, meterId, hostel, now);
}

function touchUser(chatId) {
  db.prepare(
    `
    UPDATE users SET last_seen = ? WHERE chat_id = ?
  `,
  ).run(Date.now(), String(chatId));
}

// Restricts a users query to chats with a saved meter on one of these hostels.
function hostelFilter(hostels) {
  if (!hostels) return { sql: "", params: [] };
  if (!hostels.length) return { sql: "AND 0", params: [] };
  return {
    sql: `AND EXISTS (
      SELECT 1 FROM user_meters
      WHERE user_meters.chat_id = users.chat_id
        AND user_meters.hostel IN (${hostels.map(() => "?").join(", ")})
    )`,
    params: hostels,
  };
}

/**
 * @param {string[]|null} hostels only chats with a saved meter on one of
 *   these hostels; null means every saved user
 */
function getAllChatIds(hostels = null) {
  const filter = hostelFilter(hostels);
  return db
    .prepare(`SELECT chat_id FROM users WHERE 1 ${filter.sql}`)
    .all(...filter.params)
    .map((r) => r.chat_id);
}

// A user counts as active if they paid through the Mini App (last_seen) or
// used one of their saved meters (last_used) within the window. last_seen alone
// is only set by Mini App sendData, which rarely fires, so it undercounts.
const ACTIVE_USER_FILTER = `
  users.last_seen >= @cutoff
  OR EXISTS (
    SELECT 1 FROM user_meters
    WHERE user_meters.chat_id = users.chat_id
      AND user_meters.last_used >= @cutoff
  )
`;

function getActiveChatIds(windowMs = 30 * 24 * 60 * 60 * 1000, hostels = null) {
  const cutoff = Date.now() - windowMs;
  const filter = hostelFilter(hostels);
  return db
    .prepare(
      `SELECT chat_id FROM users WHERE (${ACTIVE_USER_FILTER}) ${filter.sql}`,
    )
    .all({ cutoff }, ...filter.params)
    .map((r) => r.chat_id);
}

function getUserStats(windowMs = 30 * 24 * 60 * 60 * 1000) {
  const cutoff = Date.now() - windowMs;
  const total = db.prepare("SELECT COUNT(*) AS count FROM users").get().count;
  const active = db
    .prepare(
      `SELECT COUNT(*) AS count FROM users WHERE ${ACTIVE_USER_FILTER}`,
    )
    .get({ cutoff }).count;

  return { total, active };
}

/**
 * Retrieve saved meter ID and hostel for a user.
 * @param {string|number} chatId
 * @returns {{ meterId: string, hostel: string } | null}
 */
function getUser(chatId) {
  const row = db
    .prepare(
      `
      SELECT meter_id, hostel, label
      FROM user_meters
      WHERE chat_id = ?
      ORDER BY last_used DESC, saved_at DESC, rowid DESC
      LIMIT 1
    `,
    )
    .get(String(chatId));

  if (row) {
    return {
      meterId: row.meter_id,
      hostel: row.hostel,
      label: row.label,
    };
  }

  const legacy = db
    .prepare("SELECT meter_id, hostel FROM users WHERE chat_id = ?")
    .get(String(chatId));

  return legacy
    ? {
        meterId: legacy.meter_id,
        hostel: legacy.hostel,
        label: defaultLabel(legacy.meter_id),
      }
    : null;
}

function getSavedMeters(chatId) {
  return db
    .prepare(
      `
      SELECT meter_id, hostel, label, saved_at, last_used, low_balance_alerts,
        alert_threshold
      FROM user_meters
      WHERE chat_id = ?
      ORDER BY last_used DESC, saved_at DESC, rowid DESC
    `,
    )
    .all(String(chatId))
    .map((row) => ({
      meterId: row.meter_id,
      hostel: row.hostel,
      label: row.label,
      savedAt: row.saved_at,
      lastUsed: row.last_used,
      lowBalanceAlerts: Boolean(row.low_balance_alerts),
      alertThreshold: row.alert_threshold,
    }));
}

/**
 * Turn low-balance alerts on or off for a chat's saved meters. Turning them on
 * also clears any earlier alert, so a meter that is already low gets one.
 * @returns {number} how many meters changed
 */
function setLowBalanceAlerts(chatId, hostels, enabled) {
  const placeholders = hostels.map(() => "?").join(", ");
  return db
    .prepare(
      `
      UPDATE user_meters
      SET low_balance_alerts = ?, alert_sent_at = 0
      WHERE chat_id = ? AND hostel IN (${placeholders})
    `,
    )
    .run(enabled ? 1 : 0, String(chatId), ...hostels).changes;
}

/**
 * Set the low-balance alert level for a chat's saved meters and turn their
 * alerts on. Clears any earlier alert, so the new level is checked afresh.
 * @param {number|null} threshold SGD, or null for the default
 * @returns {number} how many meters changed
 */
function setLowBalanceAlertThreshold(chatId, hostels, threshold) {
  const placeholders = hostels.map(() => "?").join(", ");
  return db
    .prepare(
      `
      UPDATE user_meters
      SET alert_threshold = ?, low_balance_alerts = 1, alert_sent_at = 0
      WHERE chat_id = ? AND hostel IN (${placeholders})
    `,
    )
    .run(threshold, String(chatId), ...hostels).changes;
}

function getLowBalanceAlertMeters() {
  return db
    .prepare(
      `
      SELECT chat_id, meter_id, hostel, label, alert_sent_at, reset_reminder,
        alert_threshold
      FROM user_meters
      WHERE low_balance_alerts = 1
    `,
    )
    .all()
    .map((row) => ({
      chatId: row.chat_id,
      meterId: row.meter_id,
      hostel: row.hostel,
      label: row.label,
      alertSentAt: row.alert_sent_at,
      resetReminder: row.reset_reminder,
      alertThreshold: row.alert_threshold,
    }));
}

/**
 * Counts for the owner's /stats: who has low-balance alerts on, and how many
 * of those meters are currently below the threshold and have been alerted.
 */
function getLowBalanceAlertStats() {
  const totals = db
    .prepare(
      `
      SELECT
        COUNT(DISTINCT chat_id) AS users,
        COUNT(*) AS meters,
        COALESCE(SUM(alert_sent_at > 0), 0) AS alerted
      FROM user_meters
      WHERE low_balance_alerts = 1
    `,
    )
    .get();

  const byHostel = {};
  for (const row of db
    .prepare(
      `
      SELECT hostel, COUNT(*) AS count
      FROM user_meters
      WHERE low_balance_alerts = 1
      GROUP BY hostel
    `,
    )
    .all()) {
    byHostel[row.hostel] = row.count;
  }

  return { ...totals, byHostel };
}

function setLowBalanceAlertSentAt(chatId, meterId, hostel, sentAt) {
  db.prepare(
    `
    UPDATE user_meters
    SET alert_sent_at = ?
    WHERE chat_id = ? AND meter_id = ? AND hostel = ?
  `,
  ).run(sentAt, String(chatId), meterId, hostel);
}

function setResetReminder(chatId, meterId, hostel, marker) {
  db.prepare(
    `
    UPDATE user_meters
    SET reset_reminder = ?
    WHERE chat_id = ? AND meter_id = ? AND hostel = ?
  `,
  ).run(String(marker || ""), String(chatId), meterId, hostel);
}

function disableLowBalanceAlertsForChat(chatId) {
  db.prepare(
    "UPDATE user_meters SET low_balance_alerts = 0 WHERE chat_id = ?",
  ).run(String(chatId));
}

function setActiveSavedMeter(chatId, meterId, hostel) {
  const result = db
    .prepare(
      `
      UPDATE user_meters
      SET last_used = ?
      WHERE chat_id = ? AND meter_id = ? AND hostel = ?
    `,
    )
    .run(Date.now(), String(chatId), meterId, hostel);

  if (result.changes > 0) syncPrimaryUserRow(chatId);
  return result.changes > 0;
}

function forgetSavedMeter(chatId, meterId, hostel) {
  const result = db
    .prepare(
      `
      DELETE FROM user_meters
      WHERE chat_id = ? AND meter_id = ? AND hostel = ?
    `,
    )
    .run(String(chatId), meterId, hostel);

  if (result.changes > 0) syncPrimaryUserRow(chatId);
  return result.changes > 0;
}

/**
 * Delete saved meter ID and hostel for a user.
 * @param {string|number} chatId
 * @returns {boolean} true if a row was deleted
 */
function forgetUser(chatId, hostels = null) {
  const chatIdText = String(chatId);
  const allowedHostels = Array.isArray(hostels)
    ? hostels.filter(Boolean)
    : null;

  if (allowedHostels?.length) {
    const placeholders = allowedHostels.map(() => "?").join(", ");
    db.prepare(
      `DELETE FROM topup_payments WHERE chat_id = ? AND hostel IN (${placeholders})`,
    ).run(chatIdText, ...allowedHostels);
    const result = db
      .prepare(
        `DELETE FROM user_meters WHERE chat_id = ? AND hostel IN (${placeholders})`,
      )
      .run(chatIdText, ...allowedHostels);

    if (result.changes > 0) syncPrimaryUserRow(chatIdText);
    return result.changes > 0;
  }

  db.prepare("DELETE FROM user_meters WHERE chat_id = ?").run(chatIdText);
  db.prepare("DELETE FROM topup_payments WHERE chat_id = ?").run(chatIdText);
  const result = db.prepare("DELETE FROM users WHERE chat_id = ?").run(chatIdText);
  return result.changes > 0;
}

module.exports = {
  saveUser,
  getUser,
  getSavedMeters,
  setActiveSavedMeter,
  forgetSavedMeter,
  forgetUser,
  getAllChatIds,
  getActiveChatIds,
  getUserStats,
  touchUser,
  setLowBalanceAlerts,
  setLowBalanceAlertThreshold,
  getLowBalanceAlertMeters,
  getLowBalanceAlertStats,
  setLowBalanceAlertSentAt,
  setResetReminder,
  disableLowBalanceAlertsForChat,
  getSetting,
  setSetting,
  recordTopupPayment,
  getTopupTotals,
  setGroupMeter,
  moveChat,
  getOpenBetMarket,
  getBetMarket,
  getUnsettledBetMarkets,
  createBetMarket,
  getBetWallet,
  getBetStakes,
  placeBetStake,
  settleBetMarket,
  getBetLeaderboard,
  forgetBets,
};
