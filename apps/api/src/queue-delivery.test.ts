import { afterEach, describe, expect, it, vi } from "vitest";
import { withDeliveryDeadline } from "./queue-delivery";

afterEach(() => vi.useRealTimers());

describe("queue delivery deadline", () => {
  it("returns a successful value and releases its timer", async () => {
    vi.useFakeTimers();
    expect(await withDeliveryDeadline(async () => "accepted", 100)).toBe("accepted");
    expect(vi.getTimerCount()).toBe(0);
  });
  it("propagates rejection and releases its timer", async () => {
    vi.useFakeTimers();
    await expect(withDeliveryDeadline(async () => { throw Error("unavailable"); }, 100)).rejects.toThrow("unavailable");
    expect(vi.getTimerCount()).toBe(0);
  });
  it("bounds a pending delivery and safely observes a late failure", async () => {
    vi.useFakeTimers();
    let rejectLate: (error: Error) => void = () => undefined;
    const pending = withDeliveryDeadline(() => new Promise((_resolve, reject) => { rejectLate = reject; }), 100);
    const observed = expect(pending).rejects.toThrow("deadline exceeded");
    await vi.advanceTimersByTimeAsync(100);
    await observed;
    rejectLate(new Error("late failure"));
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(0);
  });
});
