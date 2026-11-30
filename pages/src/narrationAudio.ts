// Overlap nearby matching portions of speech so the clip's length changes
// without shifting the pitch of the narrator.
export function stretchSpeech(input: Float32Array, sampleRate: number, speed: number) {
  if (speed === 1 || input.length < 2) return input
  const output = new Float32Array(Math.max(1, Math.round(input.length / speed)))
  const overlap = Math.min(Math.round(sampleRate * .018), input.length, output.length)
  const search = Math.round(sampleRate * .011)
  const stride = Math.max(1, Math.round(sampleRate / 6000))
  const step = stride * 2
  const weights = Array.from({ length: overlap }, (_, i) => .5 - .5 * Math.cos(Math.PI * i / overlap))

  output.set(input.subarray(0, Math.min(overlap * 2, output.length)))
  for (let at = overlap; at < output.length; at += overlap) {
    const width = Math.min(overlap * 2, output.length - at)
    const blend = Math.min(overlap, width)
    const last = Math.max(0, input.length - width)
    const expected = Math.min(last, Math.round(at * speed))
    let start = expected
    if (blend > overlap / 2) {
      let referenceEnergy = 0
      for (let i = 0; i < blend; i += stride) referenceEnergy += output[at + i] ** 2
      if (referenceEnergy > .00001) {
        let best = -Infinity
        for (let position = Math.max(0, expected - search); position <= Math.min(last, expected + search); position += step) {
          let match = 0
          let energy = 0
          for (let i = 0; i < blend; i += stride) {
            const value = input[position + i]
            match += value * output[at + i]
            energy += value * value
          }
          const score = match / Math.sqrt(referenceEnergy * energy + 1e-12) - .06 * Math.abs(expected - position) / Math.max(1, search)
          if (score > best) { best = score; start = position }
        }
      }
    }
    for (let i = 0; i < blend; i++) output[at + i] = output[at + i] * (1 - weights[i]) + input[start + i] * weights[i]
    output.set(input.subarray(start + blend, start + width), at + blend)
  }
  return output
}

export const QWEN_SPEECH_WINDOW_SECONDS = .24
export const QWEN_SPEECH_RANGE_DB = 1
const speechTarget = .085
const peakCeiling = .96

// Use short voiced windows for level matching. Silence and the shape of
// individual speech sounds are preserved. A short ramp avoids clicks at joins.
export function levelQwenSpeech(samples: Float32Array, sampleRate: number) {
  const frameSize = Math.max(1, Math.round(sampleRate * .01))
  const framesPerWindow = Math.round(QWEN_SPEECH_WINDOW_SECONDS / .01)
  const voiced = new Uint8Array(Math.ceil(samples.length / frameSize))
  const levels: { start: number; end: number; count: number; gain: number }[] = []
  for (let frame = 0; frame < voiced.length; frame += framesPerWindow) {
    const start = frame * frameSize
    const end = Math.min(samples.length, (frame + framesPerWindow) * frameSize)
    let energy = 0
    let count = 0
    for (let n = frame; n < frame + framesPerWindow && n < voiced.length; n++) {
      const from = n * frameSize
      const to = Math.min(end, from + frameSize)
      let power = 0
      for (let i = from; i < to; i++) power += samples[i] ** 2
      if (power < .008 ** 2 * (to - from)) continue
      voiced[n] = 1
      count += to - from
      energy += power
    }
    levels.push({ start, end, count, gain: count ? speechTarget / Math.sqrt(energy / count) : 1 })
  }

  const ratio = 10 ** (QWEN_SPEECH_RANGE_DB / 40)
  for (const [index, { start, end, count, gain }] of levels.entries()) {
    if (!count) continue
    const ramp = Math.max(1, Math.min(Math.round(sampleRate * .004), Math.floor((end - start) / 2)))
    const left = levels[index - 1]?.count ? Math.min(gain, levels[index - 1].gain) : gain
    const right = levels[index + 1]?.count ? Math.min(gain, levels[index + 1].gain) : gain

    function apply(center: number, write: boolean) {
      let power = 0
      for (let i = start; i < end; i++) {
        const fadeIn = (i - start) / ramp
        const fadeOut = (end - 1 - i) / ramp
        const scale = fadeIn < 1 ? left + (center - left) * fadeIn
          : fadeOut < 1 ? right + (center - right) * fadeOut : center
        const active = voiced[Math.floor(i / frameSize)]
        const value = Math.max(-peakCeiling, Math.min(peakCeiling, samples[i] * (active ? scale : Math.min(1, scale))))
        if (active) power += value * value
        if (write) samples[i] = value
      }
      return Math.sqrt(power / count)
    }

    let center = gain
    const rms = apply(center, false)
    if (rms < speechTarget / ratio || rms > speechTarget * ratio) {
      // An isolated loud onset can dominate a ramp's energy. Tighten the
      // estimate using the same peak ceiling that will be used for playback.
      let lo = rms < speechTarget ? center : 0
      let hi = rms < speechTarget ? center * 16 : center
      for (let step = 0; step < 12; step++) {
        const probe = (lo + hi) / 2
        if (apply(probe, false) < speechTarget) lo = probe
        else hi = probe
      }
      center = (lo + hi) / 2
    }
    apply(center, true)
  }
}
