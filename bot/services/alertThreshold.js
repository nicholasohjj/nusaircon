const { LOW_BALANCE_THRESHOLD_SGD } = require("../constants");

const MIN_ALERT_THRESHOLD_SGD = 1;
const MAX_ALERT_THRESHOLD_SGD = 100;

/**
 * Reads an alert level typed after /alerts, such as "10", "7.50" or "$8".
 * @returns {number|null} the amount in SGD, or null if it isn't one
 */
function parseAlertThreshold(text) {
  const match = /^(?:sgd)?\$?(\d{1,3}(?:\.\d{1,2})?)$/i.exec(
    String(text || "").trim(),
  );
  if (!match) return null;
  const amount = Number(match[1]);
  return amount >= MIN_ALERT_THRESHOLD_SGD && amount <= MAX_ALERT_THRESHOLD_SGD
    ? amount
    : null;
}

/** The level a meter alerts at: its own, or the default. */
function meterAlertThreshold(meter) {
  const own = Number(meter?.alertThreshold);
  return meter?.alertThreshold != null && Number.isFinite(own) && own > 0
    ? own
    : LOW_BALANCE_THRESHOLD_SGD;
}

function formatThreshold(amount) {
  return `SGD ${Number(amount).toFixed(2)}`;
}

const THRESHOLD_RANGE_TEXT =
  `${formatThreshold(MIN_ALERT_THRESHOLD_SGD)} and ` +
  formatThreshold(MAX_ALERT_THRESHOLD_SGD);

module.exports = {
  MAX_ALERT_THRESHOLD_SGD,
  MIN_ALERT_THRESHOLD_SGD,
  THRESHOLD_RANGE_TEXT,
  formatThreshold,
  meterAlertThreshold,
  parseAlertThreshold,
};
