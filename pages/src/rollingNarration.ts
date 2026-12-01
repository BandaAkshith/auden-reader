export const ROLLING_BATCH_SECONDS = 60
export const ROLLING_START_SECONDS = 5 * ROLLING_BATCH_SECONDS

export function rollingWindow(secondsPlayed: number) {
  const refill = Math.floor(secondsPlayed / (2 * ROLLING_BATCH_SECONDS))
  return {
    end: refill ? (6 + 2 * refill) * ROLLING_BATCH_SECONDS : ROLLING_START_SECONDS,
    discardThrough: refill ? (2 * refill - 1) * ROLLING_BATCH_SECONDS : 0,
  }
}
