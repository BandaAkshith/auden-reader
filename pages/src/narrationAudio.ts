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

export const QWEN_SPEECH_LEVEL_DBFS = -24
export const QWEN_NARRATION_WORDS_PER_MINUTE = 160
export const DEFAULT_NARRATION_RATE = 1.1
export const narrationRates = [.75, .8, 1, DEFAULT_NARRATION_RATE, 1.15, 1.2, 1.3, 1.5, 1.75, 2]

export function qwenClipTempo(seconds: number, wordCount: number) {
  // Short exclamations and titles do not have a reliable words-per-minute pace.
  if (wordCount < 8) return 1
  const ratio = seconds * QWEN_NARRATION_WORDS_PER_MINUTE / (60 * wordCount)
  if (ratio < .55 || Math.abs(ratio - 1) <= .04) return 1
  return Math.max(.72, Math.min(1.6, ratio))
}

export function hasQwenSpeech(samples: Float32Array, sampleRate: number, wordCount: number) {
  if (!wordCount) return true
  const frameSize = Math.max(1, Math.round(sampleRate * .02))
  let active = 0
  for (let start = 0; start + frameSize <= samples.length; start += frameSize) {
    let power = 0
    for (let i = start; i < start + frameSize; i++) power += samples[i] ** 2
    if (power >= .003 ** 2 * frameSize) active += frameSize
  }
  return active >= Math.min(wordCount * .065, .08 + wordCount * .05) * sampleRate
}

export function shortenQwenPauses(samples: Float32Array, sampleRate: number) {
  const step = Math.max(1, Math.round(sampleRate * .01))
  const minimumPause = Math.round(sampleRate * .22)
  const retainedPause = Math.round(sampleRate * .16)
  const fade = Math.max(1, Math.round(sampleRate * .005))
  let speechPeak = 0
  for (const value of samples) speechPeak = Math.max(speechPeak, Math.abs(value))
  const quietThreshold = Math.min(.006, speechPeak * .025)
  const removals: [number, number][] = []
  let quietFrom = -1
  for (let from = 0; from < samples.length; from += step) {
    const end = Math.min(samples.length, from + step)
    let peak = 0
    for (let i = from; i < end; i++) peak = Math.max(peak, Math.abs(samples[i]))
    if (peak < quietThreshold) {
      if (quietFrom === -1) quietFrom = from
    } else if (quietFrom >= 0) {
      if (quietFrom > 0 && from - quietFrom >= minimumPause) {
        const count = from - quietFrom - retainedPause
        const middle = Math.floor((quietFrom + from - count) / 2)
        removals.push([middle, middle + count])
      }
      quietFrom = -1
    }
  }
  if (!removals.length) return samples
  const total = removals.reduce((length, [start, end]) => length + end - start, 0)
  const output = new Float32Array(samples.length - total)
  let input = 0
  let written = 0
  for (const [start, end] of removals) {
    output.set(samples.subarray(input, start), written)
    written += start - input
    for (let i = 0; i < fade && i < written; i++) {
      const mix = (i + 1) / (fade + 1)
      const index = written - fade + i
      if (index >= 0) output[index] = output[index] * (1 - mix) + samples[end - fade + i] * mix
    }
    input = end
  }
  output.set(samples.subarray(input), written)
  return output
}

const speechTarget = 10 ** (QWEN_SPEECH_LEVEL_DBFS / 20)
const speechFloor = .012
const peakKnee = .75

function softPeak(sample: number) {
  const magnitude = Math.abs(sample)
  if (magnitude <= peakKnee) return sample
  const excess = magnitude - peakKnee
  const room = .96 - peakKnee
  return Math.sign(sample) * (peakKnee + excess / (1 + excess / room))
}

// Calibrate each clip to one active-speech RMS target. Slow gain movement
// follows phrases without switching the gain abruptly at syllables or pauses.
export function levelQwenSpeech(samples: Float32Array, sampleRate: number) {
  const frameSize = Math.max(1, Math.round(sampleRate * .05))
  const frames = Math.ceil(samples.length / frameSize)
  const energy = new Float64Array(frames)
  const counts = new Uint32Array(frames)
  let speechEnergy = 0
  let speechSamples = 0
  for (let frame = 0; frame < frames; frame++) {
    const start = frame * frameSize
    const end = Math.min(samples.length, start + frameSize)
    let power = 0
    for (let i = start; i < end; i++) power += samples[i] ** 2
    if (power < speechFloor ** 2 * (end - start)) continue
    energy[frame] = power
    counts[frame] = end - start
    speechEnergy += power
    speechSamples += end - start
  }
  if (!speechSamples) return

  const speechRms = Math.sqrt(speechEnergy / speechSamples)
  const gains = energy.map((_, frame) => {
    let power = 0
    let count = 0
    for (let neighbour = Math.max(0, frame - 4); neighbour <= Math.min(frames - 1, frame + 4); neighbour++) {
      const weight = 5 - Math.abs(neighbour - frame)
      power += energy[neighbour] * weight
      count += counts[neighbour] * weight
    }
    return count ? Math.max(.16, Math.min(6, (speechRms / Math.sqrt(power / count)) ** .95)) : 1
  })

  let leveledEnergy = 0
  let peak = 0
  for (let frame = 0; frame < frames; frame++) {
    const start = frame * frameSize
    const end = Math.min(samples.length, start + frameSize)
    const before = (gains[frame - 1] ?? gains[frame])
    const after = (gains[frame + 1] ?? gains[frame])
    const from = (before + gains[frame]) / 2
    const to = (gains[frame] + after) / 2
    const increment = (to - from) / frameSize
    for (let i = start; i < end; i++) {
      const sample = samples[i] * (from + (i - start) * increment)
      samples[i] = sample
      peak = Math.max(peak, Math.abs(sample))
      if (counts[frame]) leveledEnergy += sample * sample
    }
  }

  let gain = speechTarget / Math.sqrt(leveledEnergy / speechSamples)
  if (peak * gain > peakKnee) {
    // A soft knee protects exceptional peaks without flattening their shape.
    // Match the same RMS target after the knee has been applied.
    let lo = gain
    let hi = gain * 4
    for (let step = 0; step < 12; step++) {
      const probe = (lo + hi) / 2
      let power = 0
      for (let frame = 0; frame < frames; frame++) {
        if (!counts[frame]) continue
        const start = frame * frameSize
        for (let i = start; i < start + counts[frame]; i++) power += softPeak(samples[i] * probe) ** 2
      }
      if (power < speechTarget ** 2 * speechSamples) lo = probe
      else hi = probe
    }
    gain = (lo + hi) / 2
  }
  for (let i = 0; i < samples.length; i++) samples[i] = softPeak(samples[i] * gain)
}
