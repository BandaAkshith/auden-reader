export const ROLLING_START_SECONDS = 30
const READY_BATCHES_AHEAD = 2

export function rollingWindow(secondsPlayed: number, rate = 1) {
  const batch = Math.floor(Math.max(0, secondsPlayed) / ROLLING_START_SECONDS)
  return {
    end: (batch + 1 + READY_BATCHES_AHEAD * Math.max(1, rate)) * ROLLING_START_SECONDS,
    discardThrough: Math.max(0, batch - 1) * ROLLING_START_SECONDS,
  }
}
