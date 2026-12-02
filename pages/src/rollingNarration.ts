export const ROLLING_START_SECONDS = 30
const READY_BATCHES_AHEAD = 2

export function rollingWindow(secondsPlayed: number) {
  const batch = Math.floor(Math.max(0, secondsPlayed) / ROLLING_START_SECONDS)
  return {
    end: (batch + 1 + READY_BATCHES_AHEAD) * ROLLING_START_SECONDS,
    discardThrough: Math.max(0, batch - 1) * ROLLING_START_SECONDS,
  }
}
