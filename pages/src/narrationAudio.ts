import { wordRanges, type TimedWord } from './wordTiming'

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

export function matchQwenPace(samples: Float32Array, sampleRate: number, text: string) {
  const words = wordRanges(text).length
  if (!words) return samples
  const targetSeconds = Math.max(.75, words * 60 / QWEN_NARRATION_WORDS_PER_MINUTE)
  const trimmed = shortenQwenPauses(samples, sampleRate, targetSeconds)
  return paceToDuration(trimmed, sampleRate, targetSeconds)
}

function paceToDuration(samples: Float32Array, sampleRate: number, seconds: number) {
  const ratio = samples.length / sampleRate / seconds
  // Aiming at the benchmark must not make the voice lurch between clips.
  if (Math.abs(ratio - 1) < .03) return samples
  return stretchSpeech(samples, sampleRate, Math.max(.95, Math.min(1.12, ratio)))
}

export function paceAlignedQwenSentences(samples: Float32Array, rate: number,
  sentences: { part: number; text: string }[], words: TimedWord[]) {
  if (sentences.length < 2) return
  const bySentence = sentences.map(({ part }) => words.filter(word => word.part === part))
  const boundaries = [0]
  for (let index = 1; index < sentences.length; index++) {
    const previous = bySentence[index - 1].at(-1)
    const upcoming = bySentence[index][0]
    if (!previous || !upcoming || previous.end > upcoming.start || upcoming.start - previous.end > .8) return
    const boundary = Math.round(rate * (previous.end + upcoming.start) / 2)
    if (boundary <= boundaries.at(-1)! || boundary >= samples.length) return
    boundaries.push(boundary)
  }
  boundaries.push(samples.length)
  const chunks: Float32Array[] = []
  const adjusted: TimedWord[] = []
  let size = 0
  for (const [index, { text }] of sentences.entries()) {
    const start = boundaries[index]
    const original = samples.subarray(start, boundaries[index + 1])
    const seconds = Math.max(.75, wordRanges(text).length * 60 / QWEN_NARRATION_WORDS_PER_MINUTE)
    const paced = paceToDuration(original, rate, seconds)
    if (paced !== original) {
      // Preserve the waveform at sentence joins, where breaths and quiet
      // consonants can sit very close to the acoustic boundary.
      const edge = Math.min(Math.round(rate * .015), Math.floor(paced.length / 2), Math.floor(original.length / 2))
      for (let i = 0; i < edge; i++) {
        const mix = i / edge
        paced[i] = paced[i] * mix + original[i] * (1 - mix)
        paced[paced.length - i - 1] = paced[paced.length - i - 1] * mix + original[original.length - i - 1] * (1 - mix)
      }
    }
    const map = (time: number) => (size + (time * rate - start) * paced.length / original.length) / rate
    adjusted.push(...bySentence[index].map(word => ({ ...word, start: map(word.start), end: map(word.end) })))
    chunks.push(paced)
    size += paced.length
  }
  const audio = new Float32Array(size)
  let offset = 0
  for (const chunk of chunks) {
    audio.set(chunk, offset)
    offset += chunk.length
  }
  return { audio, words: adjusted }
}

function shortenQwenPauses(samples: Float32Array, sampleRate: number, targetSeconds: number) {
  let remaining = Math.floor(samples.length - sampleRate * targetSeconds)
  if (remaining <= 0) return samples
  const step = Math.max(1, Math.round(sampleRate * .01))
  const minimumPause = Math.round(sampleRate * .4)
  const retainedPause = Math.round(sampleRate * .27)
  const fade = Math.max(1, Math.round(sampleRate * .005))
  const removals: [number, number][] = []
  let quietFrom = -1
  for (let from = 0; from < samples.length && remaining > 0; from += step) {
    const end = Math.min(samples.length, from + step)
    let peak = 0
    for (let i = from; i < end; i++) peak = Math.max(peak, Math.abs(samples[i]))
    if (peak < .012) {
      if (quietFrom === -1) quietFrom = from
    } else if (quietFrom >= 0) {
      if (quietFrom > 0 && from - quietFrom >= minimumPause) {
        const count = Math.min(remaining, from - quietFrom - retainedPause)
        const middle = Math.floor((quietFrom + from - count) / 2)
        removals.push([middle, middle + count])
        remaining -= count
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
    return count ? Math.max(.45, Math.min(2.2, (speechRms / Math.sqrt(power / count)) ** .8)) : 1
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
