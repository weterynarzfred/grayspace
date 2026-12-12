import { act } from "@testing-library/react";
import { vi } from "vitest";

export async function advanceTimersBy(ms) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

// Runs the timers set so far, as a debounce, whatever their length.
export async function runPendingTimers() {
  await act(async () => {
    await vi.runOnlyPendingTimersAsync();
  });
}

