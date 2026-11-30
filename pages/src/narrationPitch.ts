// Keep consonants and pauses intact. Only regular, voiced cycles are mapped
// towards a steady pitch, with the original timing and vocal formants.
export const qwenPitchCenter = {
  'Deep Voice': 110,
  'Bass Voice': 100,
  'Manly Voice': 122,
} as const

export function pitchPeriods(samples: Float32Array, sampleRate: number, hop: number) {
  const stride = Math.max(1, Math.round(sampleRate / 6000))
  const minimum = Math.ceil(sampleRate / (stride * 280))
  const maximum = Math.floor(sampleRate / (stride * 65))
  const width = Math.round(.022 * sampleRate / stride)
  const signal = new Float32Array(Math.floor(samples.length / stride))
  for (let i = 1; i < signal.length - 1; i++) {
    signal[i] = (samples[i * stride] * 2 + samples[i * stride - 1] + samples[i * stride + 1]) / 4
  }
  const periods = new Float32Array(Math.floor(samples.length / hop))
  const scores = new Float64Array(maximum + 2)
  for (let frame = 0; frame < periods.length; frame++) {
    const start = Math.round(frame * hop / stride) - Math.floor(width / 2)
    if (start < 0 || start + width + maximum + 1 >= signal.length) continue
    let energy = 0
    let mean = 0
    for (let i = 0; i < width; i++) mean += signal[start + i] / width
    for (let i = 0; i < width; i++) energy += (signal[start + i] - mean) ** 2
    if (energy < width * .012 ** 2) continue
    let best = 0
    for (let lag = minimum - 1; lag <= maximum + 1; lag++) {
      let cross = 0
      let power = 0
      for (let i = 0; i < width; i++) {
        const shifted = signal[start + i + lag] - mean
        cross += (signal[start + i] - mean) * shifted
        power += shifted * shifted
      }
      scores[lag] = cross / Math.sqrt(energy * power + 1e-12)
      if (lag >= minimum && lag <= maximum) best = Math.max(best, scores[lag])
    }
    if (best < .79) continue
    for (let lag = minimum; lag <= maximum; lag++) {
      const value = scores[lag]
      if (value < Math.max(.75, best - .08) || value <= scores[lag - 1] || value <= scores[lag + 1]) continue
      const curve = scores[lag - 1] - 2 * value + scores[lag + 1]
      const fraction = .5 * (scores[lag - 1] - scores[lag + 1]) / curve
      periods[frame] = (lag + fraction) * stride
      break
    }
  }
  return periods
}

export function steadyQwenPitch(samples: Float32Array, sampleRate: number, center: number) {
  const hop = Math.round(sampleRate * .012)
  const detected = pitchPeriods(samples, sampleRate, hop)
  const periods = detected.map((period, index) => {
    if (!period) return 0
    const nearby = detected.slice(Math.max(0, index - 2), index + 3).filter(value => value > 0).sort()
    return nearby[Math.floor(nearby.length / 2)] || period
  })
  for (let begin = 0; begin < periods.length;) {
    if (!periods[begin]) { begin++; continue }
    let end = begin + 1
    while (end < periods.length && periods[end] && Math.abs(Math.log2(periods[end] / periods[end - 1])) < .22) end++
    if (end - begin >= 6) steadyVoicedRun(samples, sampleRate, center, periods, hop, begin, end)
    begin = end
  }
}

function steadyVoicedRun(samples: Float32Array, sampleRate: number, center: number,
  periods: Float32Array, hop: number, first: number, last: number) {
  const start = first * hop
  const end = Math.min(last * hop, samples.length)
  const periodAt = (at: number) => periods[Math.max(first, Math.min(last - 1, Math.round(at / hop)))]
  const marks: number[] = []
  let predicted = start
  while (predicted < end) {
    const period = periodAt(predicted)
    const radius = Math.round(period * (marks.length ? .17 : .5))
    const left = Math.max(start, Math.round(predicted) - radius)
    const right = Math.min(end - 1, Math.round(predicted) + radius)
    let strongest = left
    for (let i = left + 1; i <= right; i++) if (samples[i] > samples[strongest]) strongest = i
    marks.push(strongest)
    predicted = strongest + periodAt(strongest)
  }
  if (marks.length < 5) return
  const output = new Float32Array(end - start)
  const weights = new Float32Array(output.length)
  let source = 0
  for (let target = marks[0]; target < end;) {
    while (source + 1 < marks.length && Math.abs(marks[source + 1] - target) < Math.abs(marks[source] - target)) source++
    const mark = marks[source]
    const period = periodAt(mark)
    const radius = Math.round(period)
    const middle = Math.round(target)
    for (let delta = -radius; delta <= radius; delta++) {
      const write = middle + delta - start
      const read = mark + delta
      if (write < 0 || write >= output.length || read < start || read >= end) continue
      const weight = .5 + .5 * Math.cos(Math.PI * delta / radius)
      output[write] += samples[read] * weight
      weights[write] += weight
    }
    const targetPeriod = sampleRate / center
    const adjustment = Math.log2(targetPeriod / periodAt(target)) * .65
    target += periodAt(target) * 2 ** Math.max(-.29, Math.min(.29, adjustment))
  }
  const fade = Math.round(sampleRate * .020)
  for (let i = 0; i < output.length; i++) {
    if (weights[i] < .25) continue
    const blend = Math.min(1, i / fade, (output.length - 1 - i) / fade)
    samples[start + i] += (output[i] / weights[i] - samples[start + i]) * blend
  }
}
