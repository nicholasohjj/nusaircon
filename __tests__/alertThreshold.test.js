import { describe, expect, test } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  meterAlertThreshold,
  parseAlertThreshold,
} = require("../bot/services/alertThreshold");

describe("parseAlertThreshold", () => {
  test.each([
    ["10", 10],
    ["7.50", 7.5],
    ["$8", 8],
    ["SGD12", 12],
    ["1", 1],
    ["100", 100],
  ])("reads %s", (text, expected) => {
    expect(parseAlertThreshold(text)).toBe(expected);
  });

  test.each(["", "on", "0", "0.99", "100.01", "1e2", "-5", "5.555", null])(
    "rejects %s",
    (text) => {
      expect(parseAlertThreshold(text)).toBeNull();
    },
  );
});

describe("meterAlertThreshold", () => {
  test("falls back to the default", () => {
    expect(meterAlertThreshold({ alertThreshold: null })).toBe(5);
    expect(meterAlertThreshold({})).toBe(5);
    expect(meterAlertThreshold(null)).toBe(5);
    expect(meterAlertThreshold({ alertThreshold: 12.5 })).toBe(12.5);
  });
});
