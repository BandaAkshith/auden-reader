import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

const temporary = await mkdtemp(join(tmpdir(), 'auden-reader-'))
try {
  for (const name of ['chapters', 'readingLayout', 'playbackClips', 'voiceCatalog', 'qwen', 'narrationAudio', 'wordTiming', 'wordAlignment', 'rollingNarration']) {
    const source = await readFile(new URL(`../src/${name}.ts`, import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    })
    await writeFile(join(temporary, name + '.mjs'), outputText.replace(/from '(\.\/[^']+)'/g, "from '$1.mjs'"))
  }

  const { paginate, bookStructure } = await import(pathToFileURL(join(temporary, 'readingLayout.mjs')))
  const { makeClip, nextReadable, narrationBatch, batchUtterances, positionInClip, spokenText, trimAudioPadding, FIRST_BATCH_SIZE, SUBSEQUENT_BATCH_SIZE, TARGET_READY_BUFFER_BATCHES } = await import(pathToFileURL(join(temporary, 'playbackClips.mjs')))
  const { createQwenRenderQueue, DEFAULT_QWEN_VOICE, isStandaloneQwenText, permitsDeviceSpeech, QWEN_UTTERANCE_CHARACTERS, QWEN_DIRECTION, qwenVoices, voiceEngines } = await import(pathToFileURL(join(temporary, 'qwen.mjs')))
  const { ROLLING_START_SECONDS, rollingWindow } = await import(pathToFileURL(join(temporary, 'rollingNarration.mjs')))
  assert.equal(ROLLING_START_SECONDS, 30)
  assert.deepEqual(rollingWindow(0), { end: 90, discardThrough: 0 })
  assert.deepEqual(rollingWindow(29.99), { end: 90, discardThrough: 0 })
  assert.deepEqual(rollingWindow(30), { end: 120, discardThrough: 0 })
  assert.deepEqual(rollingWindow(30, 2), { end: 180, discardThrough: 0 })
  assert.deepEqual(rollingWindow(60), { end: 150, discardThrough: 30 })
  assert.deepEqual(rollingWindow(3600), { end: 3690, discardThrough: 3570 })
  assert.deepEqual(voiceEngines.filter(permitsDeviceSpeech), ['auto', 'device'])
  const passages = ['Chapter 1: Arrival', 'Part I: The Harbor', 'A long line with words in it. '.repeat(90),
    'Chapter 2: Departure', 'Part II: The Coast', 'Then the ship left. '.repeat(80), 'Afterword', 'Appendix']
  const structure = bookStructure(passages)

  for (const width of [14, 24, 45, 67]) for (const height of [8, 11, 17, 29]) {
    const { leaves, pageAt } = paginate(passages, structure, width, height)
    const rebuilt = passages.map(() => '')
    for (const [page, leaf] of leaves.entries()) {
      assert(leaf.some(part => !structure.opening.has(part.index)), 'A leaf contains headings without body text')
      for (const part of leaf) {
        assert.equal(pageAt(part.index, part.from), page)
        rebuilt[part.index] += passages[part.index].slice(part.from, part.to)
      }
    }
    assert.deepEqual(rebuilt, passages)
  }

  const contents = Array.from({ length: 24 }, (_, index) => `Chapter ${index + 1}: A chapter title`).join(' ')
  const withContents = ['Contents', contents, 'Chapter 1: A chapter title', 'The first chapter begins here.']
  const printed = bookStructure(withContents)
  const printedPages = paginate(withContents, printed, 26, 9)
  const splitRows = printedPages.leaves.flatMap(leaf => leaf.filter(part => part.rows))
  assert(splitRows.length > 1, 'A long table of contents should turn across several leaves')
  assert.equal(splitRows.flatMap(({ rows }) => printed.printedPassages.get(1).slice(...rows)).length, 24)
  assert.equal(splitRows.map(part => contents.slice(part.from, part.to)).join(''), contents)

  const segments = ['Contents to skip', 'The red fox ran. '.repeat(38), 'A new line.']
  const shouldSkip = index => index === 0
  let position = nextReadable(segments, { index: 0, offset: 0 }, shouldSkip)
  let transcript = ''
  let clips = 0
  while (position.index < segments.length) {
    const clip = makeClip(segments, position)
    assert(clip && clip.text.length <= 300)
    transcript += clip.text
    position = nextReadable(segments, clip.next, shouldSkip)
    assert(++clips < 20, 'Playback position did not advance')
  }
  assert.equal(transcript.trim(), (segments[1] + segments[2]).trim())
  assert(clips > 2)
  assert.equal(FIRST_BATCH_SIZE, 6)
  assert.equal(SUBSEQUENT_BATCH_SIZE, 8)
  assert.equal(TARGET_READY_BUFFER_BATCHES, 3)
  const { ADDITIONAL_MALE_VOICES, VOICE_PROFILES, naturalSpeaker } = await import(pathToFileURL(join(temporary, 'voiceCatalog.mjs')))
  assert.equal(ADDITIONAL_MALE_VOICES, 3)
  assert.deepEqual(VOICE_PROFILES, ['Deep Voice', 'Bass Voice', 'Manly Voice'])
  assert.deepEqual(qwenVoices, VOICE_PROFILES)
  assert.equal(DEFAULT_QWEN_VOICE, 'Deep Voice')
  assert.equal(new Set(VOICE_PROFILES.map(naturalSpeaker)).size, ADDITIONAL_MALE_VOICES)
  const longSentence = 'This unusually long sentence adds several words to its clauses, '.repeat(9).trimEnd() + ' and then ends.'
  const book = [
    'Title to skip',
    'Rain fell. The lamp glowed.',
    longSentence,
    '“Go away,” he shouted.',
    'Mira went home. The fire was warm.',
    ...Array.from({ length: 33 }, (_, i) => `The lighthouse flashed ${i + 1} times.`),
  ]
  const skipTitle = index => index === 0
  const opening = narrationBatch(book, { index: 0, offset: 0 }, skipTitle, undefined, FIRST_BATCH_SIZE)
  assert.equal(opening.sentences, 6)
  assert.deepEqual(opening.next, { index: 5, offset: 0 })
  assert.equal(opening.parts[2].text, longSentence)
  assert.equal(positionInClip(opening, opening.parts[3].at + 4).part.point.index, 3)
  assert.equal(positionInClip(opening, opening.parts[3].at + 4).offset, 4)
  const tailSizes = []
  let nextStart = opening.next
  while (nextStart.index < book.length) {
    const batch = narrationBatch(book, nextStart, skipTitle)
    tailSizes.push(batch.sentences)
    nextStart = batch.next
    assert(tailSizes.length <= 5)
  }
  assert.deepEqual(tailSizes, [8, 8, 8, 8, 1])
  const qwenOpening = narrationBatch(book, { index: 0, offset: 0 }, skipTitle, undefined, 1)
  const qwenRefill = narrationBatch(book, qwenOpening.next, skipTitle, undefined, 1)
  assert.equal(qwenOpening.sentences, 1)
  assert.equal(qwenRefill.sentences, 1)
  assert.deepEqual(qwenOpening.next, qwenRefill.point)
  const longOpening = narrationBatch([longSentence], { index: 0, offset: 0 }, () => false, undefined, 1, QWEN_UTTERANCE_CHARACTERS)
  assert.equal(longOpening.next.index, 0)
  assert(longOpening.text.length <= QWEN_UTTERANCE_CHARACTERS && /\s$/.test(longOpening.text))
  let rebuiltOpening = longOpening.text
  let after = longOpening.next
  while (after.index === 0) {
    const clip = narrationBatch([longSentence], after, () => false, undefined, 1, QWEN_UTTERANCE_CHARACTERS)
    assert(clip.text.length <= QWEN_UTTERANCE_CHARACTERS && clip.end > after.offset)
    rebuiltOpening += clip.text
    after = clip.next
  }
  assert.equal(rebuiltOpening, longSentence)
  assert.deepEqual(batchUtterances(Array(10).fill('The lamp glowed.'), QWEN_UTTERANCE_CHARACTERS, () => QWEN_DIRECTION).map(item => item.ranges.length), [10])
  const chapterAudio = batchUtterances(['Chapter 214: Land of Hope', 'Choo-choo!',
    'A train whistle resounded.', 'The train stopped.'], QWEN_UTTERANCE_CHARACTERS, () => QWEN_DIRECTION, isStandaloneQwenText)
  assert.deepEqual(chapterAudio.map(item => item.text), ['Chapter 214: Land of Hope', 'Choo-choo!',
    'A train whistle resounded. The train stopped.'])
  assert.deepEqual(chapterAudio.map(item => item.ranges.map(range => range.part)), [[0], [1], [2, 3]])
  assert.equal(narrationBatch(book, opening.next, skipTitle, 8).sentences, 3)
  const utterances = batchUtterances(opening.parts.map(part => part.text), 220, () => QWEN_DIRECTION)
  assert(utterances.every(item => item.text.length <= 220))
  assert.equal(utterances.map(item => item.text).join(' '), opening.parts.map(part => part.text.trim()).join(' '))
  assert(utterances.every(item => item.direction === 'plain'))
  assert.equal(spokenText('Chu chu!', 'The train left the station.'), 'Choo-choo!')
  assert.equal(spokenText('Tuk tuk.', 'She knocked on the door.'), 'Tuck. Tuck.')
  assert.equal(spokenText('Tuk tuk passed by.', 'We were stuck in traffic.'), 'Tuk tuk passed by.')
  assert.equal(QWEN_DIRECTION, 'plain')
  const originalFetch = globalThis.fetch
  let streamed
  globalThis.fetch = async (url, request) => {
    assert(url.endsWith('/narrate-stream'))
    assert.deepEqual(JSON.parse(request.body).items.map(item => item.text), ['First.', 'Second.'])
    return new Response(new ReadableStream({ start(controller) { streamed = controller } }))
  }
  try {
    const queueQwen = createQwenRenderQueue(new AbortController().signal, () => ({ batch: true, stream: true }))
    const firstWave = queueQwen([{ text: 'First.', direction: 'plain' }], DEFAULT_QWEN_VOICE, true)
    const secondWave = queueQwen([{ text: 'Second.', direction: 'plain' }], DEFAULT_QWEN_VOICE, false)
    await new Promise(resolve => setTimeout(resolve, 0))
    // Item 1 finishes first, and its header arrives in two fragments.
    streamed.enqueue(Uint8Array.of(1, 0, 0))
    streamed.enqueue(Uint8Array.of(0, 2, 0, 0, 0, 8, 9))
    assert.deepEqual([...new Uint8Array((await secondWave)[0])], [8, 9])
    streamed.enqueue(Uint8Array.of(0, 0, 0, 0, 1, 0, 0, 0, 7))
    assert.deepEqual([...new Uint8Array((await firstWave)[0])], [7])
  } finally {
    globalThis.fetch = originalFetch
  }
  const signal = new Float32Array(1000)
  signal.fill(.5, 350, 450)
  assert.equal(trimAudioPadding(signal, 1000).length, 235)
  assert.equal(trimAudioPadding(new Float32Array(100), 1000).length, 100)
  const { stretchSpeech, levelQwenSpeech, shortenQwenPauses, hasQwenSpeech, qwenClipTempo, DEFAULT_NARRATION_RATE, narrationRates, QWEN_SPEECH_LEVEL_DBFS } = await import(pathToFileURL(join(temporary, 'narrationAudio.mjs')))
  assert.equal(DEFAULT_NARRATION_RATE, 1.1)
  assert(narrationRates.includes(DEFAULT_NARRATION_RATE))
  assert.equal(Math.max(...narrationRates), 2)
  const openingPace = 9.92 / qwenClipTempo(9.92, 37)
  const nextPace = 19.52 / qwenClipTempo(19.52, 39)
  assert(Math.abs(openingPace - nextPace) < 1)
  assert.equal(qwenClipTempo(2, 40), 1, 'Do not stretch a suspiciously short render')
  assert.equal(qwenClipTempo(2, 2), 1, 'Keep short exclamations natural')
  assert.equal(qwenClipTempo(30, 20), 1.6)
  const sampleRate = 24_000
  const pitch = 145
  const tone = Float32Array.from({ length: sampleRate }, (_, i) => .1 * Math.sin(i * 2 * Math.PI * pitch / sampleRate))
  assert(hasQwenSpeech(tone, sampleRate, 3))
  assert(!hasQwenSpeech(new Float32Array(sampleRate), sampleRate, 3))
  assert(!hasQwenSpeech(tone.subarray(0, sampleRate * .02), sampleRate, 3))
  const withLongPause = new Float32Array(sampleRate * 5)
  withLongPause.set(tone)
  withLongPause.set(tone, sampleRate * 4)
  const shortened = shortenQwenPauses(withLongPause, sampleRate)
  assert(shortened.length / sampleRate < 2.24)
  // Repeated gaps must be shortened even if the utterance was already fast.
  const burst = tone.subarray(0, sampleRate * .25)
  const choppy = new Float32Array(sampleRate * 1.25)
  choppy.set(burst)
  choppy.set(burst, sampleRate * .5)
  choppy.set(burst, sampleRate)
  const flowed = shortenQwenPauses(choppy, sampleRate)
  assert(flowed.length / sampleRate < 1.12)
  const naturalPause = new Float32Array(sampleRate * 2.125)
  naturalPause.set(tone)
  naturalPause.set(tone, sampleRate * 1.125)
  assert.equal(shortenQwenPauses(naturalPause, sampleRate), naturalPause)
  assert.equal(stretchSpeech(tone, sampleRate, 1), tone)
  for (const speed of [.75, DEFAULT_NARRATION_RATE, 1.15, 1.5, qwenClipTempo(19.52, 39) * 2, 2]) {
    const stretched = stretchSpeech(tone, sampleRate, speed)
    assert.equal(stretched.length, Math.round(sampleRate / speed))
    let cycles = 0
    for (let i = 1; i < stretched.length; i++) if (stretched[i - 1] <= 0 && stretched[i] > 0) cycles++
    assert(Math.abs(cycles * sampleRate / stretched.length - pitch) < 5)
    assert(stretched.every(Number.isFinite))
  }
  const frameSize = sampleRate / 20
  for (const amplitudes of [[.022, .08, .04], [.5, .08, .86], [.15, .4, .08]]) {
    const clip = Float32Array.from({ length: sampleRate * 4 }, (_, index) =>
      (amplitudes[Math.floor(index / sampleRate)] ?? 0) * Math.sin(index * .07))
    const source = clip.slice()
    levelQwenSpeech(clip, sampleRate)
    const speech = clip.subarray(0, sampleRate * 3)
    const level = 10 * Math.log10(speech.reduce((sum, sample) => sum + sample ** 2, 0) / speech.length)
    assert(Math.abs(level - QWEN_SPEECH_LEVEL_DBFS) < .01, 'Different clips must reach the same fixed speech level')
    assert.equal(clip.length, source.length, 'Leveling must preserve timing')
    assert(clip.subarray(sampleRate * 3).every(sample => sample === 0), 'Leveling must preserve pauses')
    const phraseLevels = amplitudes.map((_, phrase) => {
      const centre = clip.subarray(phrase * sampleRate + frameSize * 6, phrase * sampleRate + frameSize * 14)
      return 10 * Math.log10(centre.reduce((sum, sample) => sum + sample ** 2, 0) / centre.length)
    })
    assert(Math.max(...phraseLevels) - Math.min(...phraseLevels) < 2, 'Steady phrases should stay close to the same level')
    assert(clip.every(value => Math.abs(value) < .961))
    for (let index = frameSize; index < sampleRate * 3; index += frameSize) {
      if (Math.min(Math.abs(source[index]), Math.abs(source[index - 1])) < .002) continue
      assert(Math.abs(clip[index] / source[index] - clip[index - 1] / source[index - 1]) < .01,
        'The gain must stay continuous at frame boundaries')
    }
  }
  const { acousticWord, forcedWordSpans, wordAt, wordRanges, wordStartAt } = await import(pathToFileURL(join(temporary, 'wordTiming.mjs')))
  const { hasUnspokenSentence, utteranceWords } = await import(pathToFileURL(join(temporary, 'wordAlignment.mjs')))
  assert.deepEqual(wordRanges('“We’re ready.”').map(word => word.text), ['We’re', 'ready'])
  assert.equal(wordStartAt('The old ferry arrived.', 10), 8)
  assert.equal(wordStartAt('The old ferry arrived.', 7), 8)
  assert.equal(wordStartAt('“We’re ready.”', 14), 7)
  assert.equal(acousticWord('42'), 'FORTY|TWO')
  const signalLabels = [0, 1, 0, 1, 0, 2, 0, 3, 0]
  const emissions = Float32Array.from({ length: signalLabels.length * 4 }, (_, i) => signalLabels[i >> 2] === i % 4 ? 8 : -8)
  const spans = forcedWordSpans(emissions, signalLabels.length, 4, [1, 1, 2, 3], [0, 0, -1, 1], 2, 0, .18)
  assert(spans[0].start > .02 && spans[0].end < .09)
  assert(spans[1].start > .14 && spans[1].end < .17)
  const words = spans.map((span, index) => ({ ...span, part: 0, from: index * 3, to: index * 3 + 2 }))
  assert.equal(wordAt(words, .04), words[0])
  assert.equal(wordAt(words, .11), undefined)
  assert.equal(wordAt(words, .11, .11), words[0])
  assert.equal(wordAt(words, spans[1].start, .11), words[1])
  assert.equal(wordAt(words, .15), words[1])
  const originals = ['Chu chu! The train left.', 'The lamp glowed.']
  const spoken = [spokenText(originals[0], originals[0]), originals[1]]
  const audioUtterances = batchUtterances(spoken, 220, () => QWEN_DIRECTION)
  const ranges = utteranceWords(originals, spoken, audioUtterances[0].ranges)
  assert.deepEqual(ranges.map(word => [word.text, originals[word.part].slice(word.from, word.to)]).slice(0, 4),
    [['Choo', 'Chu'], ['choo', 'chu'], ['The', 'The'], ['train', 'train']])
  const matched = ranges.filter(word => word.part === 0).map(word => ({ ...word, start: 0, end: .1 }))
  assert(hasUnspokenSentence(ranges, matched))
  assert(!hasUnspokenSentence(ranges, []))
  assert(!hasUnspokenSentence(ranges, [...matched, { ...ranges.at(-1), start: 1, end: 1.1 }]))
  console.log('Reader regression checks passed.')
} finally {
  await rm(temporary, { recursive: true, force: true })
}
