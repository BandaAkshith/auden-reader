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

// Match voiced loudness across clips and gently tame unusually loud phrases.
// Smooth the gain through the waveform so the timing and pauses stay intact.
export function balanceSpeech(samples: Float32Array, target: number, sampleRate: number) {
  const blockSize = Math.max(1, Math.round(sampleRate * .18))
  const blocks = Math.ceil(samples.length / blockSize)
  const energies = new Float64Array(blocks)
  const counts = new Uint32Array(blocks)
  let energy = 0
  let audible = 0
  let peak = 0
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i]
    const magnitude = Math.abs(sample)
    peak = Math.max(peak, magnitude)
    if (magnitude < .012) continue
    const squared = sample * sample
    const block = Math.floor(i / blockSize)
    energies[block] += squared
    counts[block]++
    energy += squared
    audible++
  }
  if (!audible) return
  const rms = Math.sqrt(energy / audible)
  const gain = Math.min(.98 / peak, Math.max(.74, Math.min(1.28, target / rms)))
  const limit = .98 / peak
  const levels = energies.map((_, block) => {
    const start = Math.max(0, block - 1)
    const end = Math.min(blocks - 1, block + 1)
    let windowEnergy = 0
    let windowCount = 0
    for (let i = start; i <= end; i++) {
      windowEnergy += energies[i]
      windowCount += counts[i]
    }
    if (!windowCount) return gain
    const localRms = Math.sqrt(windowEnergy / windowCount) * gain
    const correction = Math.sqrt(target / localRms)
    return Math.min(limit, gain * Math.max(.68, Math.min(1.16, correction)))
  })
  for (let i = 0; i < samples.length; i++) {
    const position = Math.max(0, i / blockSize - .5)
    const left = Math.floor(position)
    const current = levels[left]
    const next = levels[left + 1] ?? current
    samples[i] *= current + (next - current) * (position - left)
  }

  // Calibrate both sides of a join against the same voiced level. Hold the
  // adjustment through the measured phrase, then return smoothly to unity.
  const edgeLength = Math.min(Math.floor(samples.length / 2), Math.round(sampleRate * 2))
  function levelEdge(origin: number, step: number) {
    let sum = 0
    let count = 0
    let measured = 0
    for (; measured < edgeLength && count < sampleRate * .42; measured++) {
      const sample = samples[origin + measured * step]
      if (Math.abs(sample) < .012) continue
      sum += sample * sample
      count++
    }
    if (count < sampleRate * .04) return
    const correction = Math.max(.66, Math.min(1.42, target / Math.sqrt(sum / count)))
    const hold = Math.min(measured, Math.floor(edgeLength * .65))
    for (let i = 0; i < edgeLength; i++) {
      const index = origin + i * step
      const weight = 1 - Math.max(0, i - hold) / (edgeLength - hold)
      const adjusted = samples[index] * (1 + (correction - 1) * weight)
      samples[index] = Math.max(-.98, Math.min(.98, adjusted))
    }
  }
  levelEdge(0, 1)
  levelEdge(samples.length - 1, -1)
}
