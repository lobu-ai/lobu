import { describe, expect, it } from "bun:test";
import { raceAbort } from "../../../utils/race-abort";
import { sleepAgainstAbort } from "../../../sandbox/run-script";

describe("raceAbort", () => {
  it("rejects with the signal's reason on abort, before the underlying promise resolves", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("AbortError: deadline")), 10);
    await expect(
      raceAbort(new Promise((r) => setTimeout(() => r("late"), 200)), controller.signal),
    ).rejects.toThrow(/deadline/);
  });
});

describe("sandbox sleep", () => {
  it("rejects invalid and over-limit durations", async () => {
    const signal = new AbortController().signal;
    await expect(sleepAgainstAbort(-1, signal)).rejects.toThrow(/InvalidSleepDuration/);
    await expect(sleepAgainstAbort(30_001, signal)).rejects.toThrow(/SleepLimitExceeded/);
  });

  it("rejects an active sleep with the overall script abort reason", async () => {
    const controller = new AbortController();
    const sleeping = sleepAgainstAbort(1_000, controller.signal);
    const reason = new Error("TimeoutError: script deadline");
    controller.abort(reason);

    await expect(sleeping).rejects.toBe(reason);
  });
});
