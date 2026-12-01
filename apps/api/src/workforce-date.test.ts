import { describe, expect, it } from "vitest";
import { workforceDay } from "./workforce-date";
describe("Philippine workforce business date", () => {
  it.each([
    ["2026-11-30T15:59:59Z", "2026-11-30"],
    ["2026-11-30T16:00:00Z", "2026-12-01"],
    ["2026-12-31T16:00:00Z", "2027-01-01"],
    ["2028-02-28T16:00:00Z", "2028-02-29"],
  ])("maps %s to %s", (instant, expected) => {
    expect(workforceDay(new Date(instant)).toISOString()).toBe(expected + "T00:00:00.000Z");
  });
});
