import { useEffect, useRef, useState } from 'react'
import { batchUtterances, FIRST_BATCH_SIZE, makeClip, narrationBatch, nextReadable, positionInClip, spokenText, TARGET_READY_BUFFER_BATCHES, trimAudioPadding, type Clip, type NarrationBatch, type Position } from './playbackClips'
import { profileKey } from './accounts'
import { useNarrationRate, usePreference } from './readerPreferences'
import { naturalSpeaker, naturalVoiceChoices, type NaturalVoice, type NaturalVoiceChoice } from './voiceCatalog'
import { createQwenRenderQueue, DEFAULT_QWEN_VOICE, isStandaloneQwenText, onQwenCompanion, permitsDeviceSpeech, QWEN_BUFFER_SECONDS, QWEN_DIRECTION, QWEN_READY_CLIPS, QWEN_UTTERANCE_CHARACTERS, qwenVoices, voiceEngines, waitForQwen, type QwenVoice } from './qwen'
import { hasQwenSpeech, levelQwenSpeech, qwenClipTempo, shortenQwenPauses, stretchSpeech } from './narrationAudio'
import { createWordAligner, hasUnspokenSentence, utteranceWords } from './wordAlignment'
import { wordAt, wordRanges, type TimedWord } from './wordTiming'
import { findPreparedClip, readNarrationProgress, readPreparedClip, savePreparedClip, type NarrationProgress } from './library'
import { ROLLING_START_SECONDS, rollingWindow } from './rollingNarration'

export type { Position } from './playbackClips'
type AudioData = { samples: Float32Array; sampleRate: number }
type State = 'idle' | 'loading' | 'buffering' | 'playing' | 'paused'
type Engine = typeof voiceEngines[number]
type Lane = 0 | 1
type Pending = { lane: Lane; resolve: (data?: AudioData) => void; reject: (error: Error) => void; progress: (status: string) => void; timeout: number }
type SpeechClip = Clip | NarrationBatch
type Prediction = { clip: SpeechClip; voice: string; words: TimedWord[]; promise: Promise<AudioBuffer | null>; result?: AudioBuffer | null; error?: string; firstAlignment?: Promise<void> }
type PlayingAudio = { buffer: AudioBuffer; voice: string; offset: number; start: number; speed: number; ended: () => void; progress: (seconds: number) => void; schedule: () => void }
type ScheduledAudio = { job: Prediction; node: AudioBufferSourceNode; time: number; rate: number }

const sample = 'The lights in the reading room flickered. “Did you hear that?” Mira whispered, setting her book down.'
const order = (a: Position, b: Position) => a.index - b.index || a.offset - b.offset
const sameClip = (a: SpeechClip, b: SpeechClip) => order(a.point, b.point) === 0 && order(a.next, b.next) === 0

function canRenderInParallel() {
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory
  const desktopMac = /Macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints < 2
  return navigator.hardwareConcurrency >= 6 && (memory === undefined ? desktopMac : memory >= 8)
}

function resumeAudio(context: AudioContext): Promise<void> {
  if (context.state === 'running') return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => reject(new Error('The browser paused audio.')), 2000)
    void context.resume().then(() => {
      window.clearTimeout(timeout)
      if (context.state === 'running') resolve()
      else reject(new Error('The browser paused audio.'))
    }, error => { window.clearTimeout(timeout); reject(error) })
  })
}

function initialEngine(): Engine {
  if (onQwenCompanion()) return 'qwen'
  try { if (localStorage.getItem(profileKey('engine')) === '"device"') return 'device' }
  catch { /* Fall back to automatic voices. */ }
  return 'auto'
}

export function useNarration(passages: string[], onPosition: (point: Position) => void, report: (message: string) => void, shouldSkip: (index: number) => boolean, nextChapter?: number, pdfId?: string) {
  const synth = window.speechSynthesis
  const [engine, setEngine] = usePreference<Engine>('playback-engine', initialEngine(), voiceEngines)
  const [autoplay, setAutoplay] = usePreference<boolean>('playback-autoplay', true)
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([])
  const [voiceKey, setVoiceKey] = usePreference<string>('voice', '')
  const [naturalVoice, setNaturalVoice] = usePreference<NaturalVoiceChoice>('natural-voice', 'am_michael', Object.keys(naturalVoiceChoices) as NaturalVoiceChoice[])
  const [qwenVoice, setQwenVoice] = usePreference<QwenVoice>('qwen-voice', DEFAULT_QWEN_VOICE, qwenVoices)
  const [rate, setRate] = useNarrationRate(engine === 'qwen')
  const [state, setState] = useState<State>('idle')
  const [speaker, setSpeaker] = useState<'device' | 'natural' | null>(null)
  const [playingVoice, setPlayingVoice] = useState<string>()
  const [boundary, setBoundary] = useState<{ index: number; start: number; end: number; sentence?: boolean } | null>(null)
  const [minutes, setMinutes] = useState(0)
  const [buffered, setBuffered] = useState(0)
  const [rollingBuffer, setRollingBuffer] = useState<{ priming: boolean; seconds: number }>()
  const [preparation, setPreparation] = useState<'idle' | 'preparing' | 'ready'>('idle')
  const [qwenPreparation, setQwenPreparation] = useState(false)
  const [preparingBook, setPreparingBook] = useState(false)
  const [archive, setArchive] = useState<{ voice: QwenVoice; progress?: NarrationProgress }>()
  const [clock, setClock] = useState({ elapsed: 0, duration: 0 })
  const config = useRef({ autoplay, rate, naturalVoice, qwenVoice, onPosition, report, shouldSkip })
  config.current = { autoplay, rate, naturalVoice, qwenVoice, onPosition, report, shouldSkip }
  const transport = useRef<{ paused: boolean; pause: () => void; resume: () => void; changeDeviceRate?: () => void } | undefined>(undefined)
  const previewAudio = useRef<HTMLAudioElement | null>(null)
  const utterance = useRef<SpeechSynthesisUtterance | null>(null)
  const timer = useRef<number | undefined>(undefined)
  const chapterStop = useRef<number | undefined>(undefined)
  const generation = useRef(0)
  const context = useRef<AudioContext | null>(null)
  const source = useRef<AudioBufferSourceNode | null>(null)
  const audio = useRef<PlayingAudio | null>(null)
  const scheduled = useRef<ScheduledAudio | null>(null)
  const stretched = useRef(new WeakMap<AudioBuffer, { rate: number; buffer: AudioBuffer }>())
  const clipTempos = useRef(new WeakMap<AudioBuffer, number>())
  const workers = useRef<[Worker | null, Worker | null]>([null, null])
  const parallelFailed = useRef(false)
  const warm = useRef<Promise<void> | null>(null)
  const warmReady = useRef(false)
  const requestId = useRef(0)
  const qwenRequest = useRef<AbortController | null>(null)
  const pending = useRef(new Map<number, Pending>())
  const aligner = useRef<ReturnType<typeof createWordAligner> | null>(null)
  const recentQwen = useRef(new Map<string, { audio: AudioBuffer; words: TimedWord[] }>())
  const seekWord = useRef<((point: Position) => boolean) | null>(null)
  const savedPlayback = useRef(false)

  useEffect(() => {
    if (!pdfId || engine !== 'qwen') return
    let active = true
    void readNarrationProgress(pdfId, qwenVoice).then(progress => {
      if (active) setArchive({ voice: qwenVoice, progress })
    }).catch(() => undefined)
    return () => { active = false }
  }, [pdfId, engine, qwenVoice])

  useEffect(() => {
    if (!synth) return
    const refresh = () => setVoices(synth.getVoices().filter(voice => voice.localService))
    refresh()
    synth.addEventListener('voiceschanged', refresh)
    return () => synth.removeEventListener('voiceschanged', refresh)
  }, [synth])

  useEffect(() => {
    if (engine === 'device' || !window.AudioContext) return
    aligner.current ??= createWordAligner()
    aligner.current.prepare(engine === 'qwen')
  }, [engine])

  useEffect(() => {
    if (engine !== 'natural' || !window.AudioContext) return
    const preload = window.setTimeout(() => { void prepareModel(generation.current, false).catch(() => undefined) }, 0)
    return () => window.clearTimeout(preload)
  }, [engine])

  useEffect(() => () => {
    generation.current++
    window.clearTimeout(timer.current)
    previewAudio.current?.pause()
    qwenRequest.current?.abort()
    if (utterance.current) { utterance.current = null; synth?.cancel() }
    stopSource()
    aligner.current?.close()
    releaseWorker(new Error('Narration closed.'))
    void context.current?.close()
    context.current = null
  }, [synth])

  useEffect(() => {
    if (state !== 'playing' || speaker !== 'natural') return
    const ctx = context.current!
    function checkAudioState() {
      if (ctx.state === 'running' || !source.current || !transport.current) return
      transport.current.paused = true
      transport.current.pause()
      config.current.report('Audio output was interrupted. Press Resume to continue from here.')
    }
    ctx.addEventListener('statechange', checkAudioState)
    checkAudioState()
    let frame = 0
    let lastClock = -Infinity
    function tick(timestamp: number) {
      if (audio.current && source.current) {
        const audible = ctx.getOutputTimestamp?.().contextTime
        const heardAt = audible && audible <= ctx.currentTime && ctx.currentTime - audible < 1
          ? audible : ctx.currentTime - (ctx.outputLatency || ctx.baseLatency || 0)
        const sound = audio.current
        sound.progress(heardAt < sound.start ? -1 : sound.offset + (heardAt - sound.start) * sound.speed)
        if (timestamp - lastClock >= 160) {
          lastClock = timestamp
          setClipClock(elapsed(), sound.buffer)
        }
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => {
      ctx.removeEventListener('statechange', checkAudioState)
      cancelAnimationFrame(frame)
    }
  }, [state, speaker])

  useEffect(() => {
    audio.current?.schedule()
  }, [autoplay])

  useEffect(() => {
    if (previewAudio.current) previewAudio.current.playbackRate = rate
    if (transport.current?.paused) return
    if (audio.current && source.current) {
      atSpeed(audio.current.buffer)
      const position = elapsed()
      if (audio.current.buffer.duration - position > .025) startBuffer(position)
      else audio.current.schedule()
    } else transport.current?.changeDeviceRate?.()
  }, [rate])

  function elapsed() {
    const sound = audio.current
    return sound ? Math.min(sound.buffer.duration, sound.offset + (source.current ? (context.current!.currentTime - sound.start) * sound.speed : 0)) : 0
  }

  function cancelScheduled() {
    const queued = scheduled.current
    if (!queued) return
    queued.node.stop()
    queued.node.disconnect()
    scheduled.current = null
  }

  function stopSource() {
    cancelScheduled()
    if (!source.current) return
    source.current.onended = null
    source.current.stop()
    source.current.disconnect()
    source.current = null
  }

  function cancelUtterance() {
    if (!utterance.current) return
    utterance.current = null
    synth?.cancel()
  }

  function stop() {
    setPreparingBook(false)
    aligner.current?.cancel()
    for (const worker of workers.current) worker?.postMessage({ kind: 'cancel', session: generation.current })
    generation.current++
    qwenRequest.current?.abort()
    qwenRequest.current = null
    setQwenPreparation(false)
    transport.current = undefined
    seekWord.current = null
    savedPlayback.current = false
    previewAudio.current?.pause()
    previewAudio.current = null
    cancelUtterance()
    stopSource()
    audio.current = null
    setClock({ elapsed: 0, duration: 0 })
    setState('idle')
    setSpeaker(null)
    setPlayingVoice(undefined)
    setBoundary(null)
    setBuffered(0)
    setRollingBuffer(undefined)
  }

  function setSleepTimer(value: number) {
    window.clearTimeout(timer.current)
    chapterStop.current = value === -1 ? nextChapter ?? passages.length : undefined
    audio.current?.schedule()
    setMinutes(value)
    if (value > 0) timer.current = window.setTimeout(() => {
      stop()
      setSleepTimer(0)
      config.current.report('The sleep timer stopped narration.')
    }, value * 60_000)
  }

  function releaseWorker(error: Error, lane?: Lane) {
    if (lane !== 1) {
      workers.current[0]?.terminate()
      workers.current[0] = null
      warm.current = null
      warmReady.current = false
    }
    if (lane !== 0) {
      workers.current[1]?.terminate()
      workers.current[1] = null
    }
    for (const [id, request] of pending.current) {
      if (lane !== undefined && request.lane !== lane) continue
      window.clearTimeout(request.timeout)
      request.reject(error)
      pending.current.delete(id)
    }
  }

  function request(kind: 'prepare' | 'synthesize', session: number, voice: NaturalVoice, reportStatus: boolean, text?: string, speed?: number, lane: Lane = 0) {
    if (!workers.current[lane]) {
      const instance = new Worker(new URL('./narration.worker.ts', import.meta.url), { type: 'module' })
      instance.onmessage = ({ data }) => {
        const request = pending.current.get(data.id)
        if (!request) return
        if (typeof data.progress === 'number') { request.progress(`Downloading Kokoro · ${data.progress}%`); return }
        if (data.phase) { request.progress(data.phase); return }
        window.clearTimeout(request.timeout)
        pending.current.delete(data.id)
        if (data.error) request.reject(new Error(data.error))
        else request.resolve(data.samples ? data : undefined)
      }
      instance.onerror = () => {
        if (workers.current[lane] !== instance) return
        releaseWorker(new Error('The voice worker could not start.'), lane)
        if (lane === 0) setPreparation('idle')
      }
      workers.current[lane] = instance
    }
    const id = ++requestId.current
    return new Promise<AudioData | undefined>((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        releaseWorker(new Error('Kokoro took too long to prepare.'), lane)
        if (lane === 0) setPreparation('idle')
      }, 150_000)
      pending.current.set(id, { lane, resolve, reject, timeout, progress: status => {
        if (reportStatus && session === generation.current) config.current.report(status)
      } })
      workers.current[lane]!.postMessage({ kind, id, session, text, voice, speed })
    })
  }

  function prepareModel(session: number, showProgress: boolean) {
    if (!warm.current) {
      setPreparation('preparing')
      warm.current = request('prepare', session, naturalSpeaker(config.current.naturalVoice), showProgress).then(() => {
        warmReady.current = true
        setPreparation('ready')
      }).catch(error => {
        warm.current = null
        setPreparation('idle')
        throw error
      })
    }
    return warm.current
  }

  async function prepareKokoro() {
    const session = generation.current
    config.current.report('Preparing the Kokoro model…')
    try {
      await prepareModel(session, true)
      if (session === generation.current) config.current.report('Kokoro is ready to start.')
    } catch {
      if (session === generation.current) config.current.report('Kokoro could not load. Try again or switch to Device speech.')
    }
  }

  async function prepareQwen() {
    qwenRequest.current?.abort()
    const request = new AbortController()
    qwenRequest.current = request
    setQwenPreparation(true)
    try {
      await waitForQwen(request.signal, () => config.current.report('Qwen is loading on this Mac…'))
      if (!request.signal.aborted) config.current.report('Qwen3-TTS is ready.')
    } catch (error) {
      if (!request.signal.aborted) config.current.report((error as Error).message)
    } finally {
      if (qwenRequest.current === request) {
        qwenRequest.current = null
        setQwenPreparation(false)
      }
    }
  }

  function clipTempo(buffer: AudioBuffer) {
    return clipTempos.current.get(buffer) ?? 1
  }

  function clipDuration(buffer: AudioBuffer) {
    return buffer.duration / clipTempo(buffer)
  }

  function setClipClock(offset: number, buffer: AudioBuffer) {
    setClock({ elapsed: offset / clipTempo(buffer), duration: clipDuration(buffer) })
  }

  function atSpeed(original: AudioBuffer) {
    // Render the correction and the user's speed together, so playback applies
    // one pitch-preserving stretch and alignment stays in source time.
    const rate = clipTempo(original) * config.current.rate
    if (rate === 1) return original
    const cached = stretched.current.get(original)
    if (cached?.rate === rate) return cached.buffer
    const samples = stretchSpeech(original.getChannelData(0), original.sampleRate, rate)
    const buffer = context.current!.createBuffer(1, samples.length, original.sampleRate)
    buffer.getChannelData(0).set(samples)
    stretched.current.set(original, { rate, buffer })
    return buffer
  }

  function startBuffer(offset: number, prepared?: ScheduledAudio) {
    const sound = audio.current
    const ctx = context.current
    if (!sound || !ctx) return
    if (prepared) scheduled.current = null
    else stopSource()
    sound.offset = Math.min(Math.max(0, offset), Math.max(0, sound.buffer.duration - .02))
    const node = prepared?.node ?? ctx.createBufferSource()
    if (!prepared) {
      node.buffer = atSpeed(sound.buffer)
      node.connect(ctx.destination)
    }
    sound.speed = sound.buffer.duration / node.buffer!.duration
    sound.start = prepared?.time ?? ctx.currentTime
    node.onended = () => {
      if (source.current !== node) return
      source.current = null
      node.disconnect()
      sound.ended()
    }
    source.current = node
    if (!prepared) node.start(sound.start, sound.offset / sound.speed)
    setClipClock(sound.offset, sound.buffer)
    setSpeaker('natural')
    setPlayingVoice(sound.voice)
    setState('playing')
    sound.schedule()
  }

  function playPreview() {
    if (engine === 'device') {
      const voice = deviceVoice()
      if (!synth || !voice) { report('No on-device voice is available.'); return }
      const item = new SpeechSynthesisUtterance(sample)
      item.voice = voice
      item.rate = rate
      utterance.current = item
      item.onend = () => { if (utterance.current === item) { utterance.current = null; stop() } }
      item.onerror = () => { if (utterance.current === item) { stop(); report('The voice preview could not play.') } }
      transport.current = { paused: false, pause: () => { synth.pause(); setState('paused') }, resume: () => { synth.resume(); setState('playing') } }
      setState('playing')
      synth.speak(item)
      return
    }
    const player = new Audio(import.meta.env.BASE_URL + `voice-previews/${naturalSpeaker(naturalVoice)}.mp3`)
    player.playbackRate = rate
    previewAudio.current = player
    player.onended = () => { if (previewAudio.current === player) stop() }
    const failed = () => { if (previewAudio.current === player) { stop(); report('The voice preview could not load.') } }
    player.onerror = failed
    const resume = () => { void player.play().then(() => {
      if (previewAudio.current === player && !transport.current?.paused) setState('playing')
    }).catch(failed) }
    transport.current = { paused: false, pause: () => { player.pause(); setState('paused') }, resume }
    resume()
  }

  function deviceVoice() {
    const available = voices.length ? voices : synth?.getVoices().filter(item => item.localService) || []
    return available.find(item => item.voiceURI === voiceKey)
      || available.find(item => item.default && /^en\b/i.test(item.lang))
      || available.find(item => item.name === 'Samantha' && /^en\b/i.test(item.lang))
      || available.find(item => /^en\b/i.test(item.lang)) || available.find(item => item.default) || available[0]
  }

  function play(point: Position, preview = false, prepareOnly = false, useSaved = false) {
    if (!preview && !prepareOnly && !useSaved && seekWord.current?.(point)) return
    const requestedArchive = useSaved || savedPlayback.current
    stop()
    config.current.report('')
    const qwen = engine === 'qwen'
    const archiveVoice = config.current.qwenVoice
    const readingPrepared = Boolean(requestedArchive && qwen && pdfId && !preview && !prepareOnly &&
      archive?.voice === archiveVoice && archive.progress?.complete)
    savedPlayback.current = readingPrepared
    const rolling = Boolean(qwen && pdfId && !preview && !prepareOnly && !readingPrepared)
    if (preview && !qwen) { playPreview(); return }
    const session = generation.current
    const qwenSession = qwen ? new AbortController() : null
    if (qwenSession) qwenRequest.current = qwenSession
    let qwenReady = false
    let qwenBatchAvailable = false
    let qwenStreaming = false
    let qwenNativeAlignment = false
    const renderQwen = qwenSession && createQwenRenderQueue(qwenSession.signal, () => ({ batch: qwenBatchAvailable, stream: qwenStreaming }))
    const stillHere = () => session === generation.current
    const voice = deviceVoice()
    const natural = engine !== 'device' && Boolean(window.AudioContext)
    const automatic = permitsDeviceSpeech(engine) && natural && !preview && Boolean(voice)
    const useDevice = permitsDeviceSpeech(engine) && (!natural || automatic)
    let modelFailed = false
    let current: SpeechClip
    let bufferQueue: Prediction[] = []
    const inFlight: (Prediction | undefined)[] = []
    let rollingPosition = 0
    let rollingCurrentSeconds = 0
    let rollingHistory: { job: Prediction; start: number; end: number }[] = []
    let rollingRetry: Position | undefined
    let highlighted: Position | undefined
    let completed = false
    let resumeStep = () => {}
    let pauseStep = () => {}
    let rateStep: (() => void) | undefined
    let paused = false

    if (!natural && (!useDevice || !voice || !synth)) {
      config.current.report('Narration is unavailable in this browser.')
      return
    }
    if (natural) {
      context.current ??= new AudioContext()
      if (!prepareOnly) void context.current.resume().catch(() => undefined)
      if (!preview) {
        aligner.current ??= createWordAligner()
        aligner.current.prepare(qwen)
      }
    }

    function nextClip(origin: Position, maximumSentences?: number) {
      if (preview) return origin.index === 0 ? { point: origin, end: sample.length, next: { index: 1, offset: 0 }, text: sample } : undefined
      const next = nextReadable(passages, origin, config.current.shouldSkip)
      const stopAt = prepareOnly ? undefined : chapterStop.current
      if (stopAt !== undefined && next.index >= stopAt) return
      return natural ? narrationBatch(passages, next, config.current.shouldSkip, readingPrepared ? undefined : stopAt,
        maximumSentences ?? (qwen ? 4 : undefined), qwen ? QWEN_UTTERANCE_CHARACTERS : undefined) : makeClip(passages, next)
    }

    function finish() {
      const chapter = chapterStop.current !== undefined
      stop()
      if (preview) return
      setSleepTimer(0)
      config.current.report(chapter ? 'Stopped at the end of the chapter.' : 'You reached the end of the book.')
    }

    const canPlay = (job: Prediction) => Boolean(job.result && (!automatic || job.words.length))

    function updateBuffer() {
      if (rolling) return
      let next = nextClip(current.next)
      let ready = 0
      while (next) {
        const clip = next
        const job = bufferQueue.find(item => canPlay(item) && sameClip(item.clip, clip))
        if (!job) break
        ready++
        next = nextClip(job.clip.next)
      }
      setBuffered(ready)
    }

    function queue(clip: SpeechClip, visible: boolean, lane: Lane | 2 = 0): Prediction {
      const { naturalVoice: chosenNatural } = config.current
      const chosenQwen = prepareOnly || readingPrepared ? archiveVoice : config.current.qwenVoice
      const parts = 'parts' in clip ? clip.parts : [clip]
      const original = parts.map(part => part.text)
      const sentences = preview ? [sample] : qwen ? original : parts.map(part => {
        const index = part.point.index
        const nearby = passages[index].slice(Math.max(0, part.point.offset - 100), part.end + 180)
        return spokenText(part.text, nearby + ' ' + (passages[index + 1]?.slice(0, 120) || ''))
      })
      const cacheKey = qwen && !preview && !rolling ? JSON.stringify([chosenQwen, sentences, parts.map(part => [part.point, part.text])]) : ''
      const cached = cacheKey ? recentQwen.current.get(cacheKey) : undefined
      const job: Prediction = {
        clip, voice: qwen ? chosenQwen : naturalVoiceChoices[chosenNatural], words: cached?.words ?? [],
        promise: Promise.resolve().then(async () => {
          if (readingPrepared && pdfId) {
            const saved = await readPreparedClip(pdfId, archiveVoice, clip.point)
            if (!saved) throw new Error('This prepared clip is missing. Prepare the PDF again to restore it.')
            const buffer = context.current!.createBuffer(1, saved.pcm.length, saved.rate)
            buffer.getChannelData(0).set(Float32Array.from(saved.pcm, value => value / 32768))
            if (!hasQwenSpeech(buffer.getChannelData(0), saved.rate, wordRanges(saved.clip.text).length))
              throw new Error('Saved audio is incomplete here. Use Listen to generate this passage again.')
            clipTempos.current.set(buffer, qwenClipTempo(buffer.duration, wordRanges(saved.clip.text).length))
            job.words = saved.words
            return buffer
          }
          if (cached && !prepareOnly) {
            recentQwen.current.delete(cacheKey)
            recentQwen.current.set(cacheKey, cached)
            return cached.audio
          }
          const ctx = context.current!
          const pieces: Float32Array[] = []
          const alignments: Promise<void>[] = []
          let sampleRate = 0
          let elapsedAudio = 0
          function align(samples: Float32Array, words: ReturnType<typeof utteranceWords>) {
            aligner.current ??= createWordAligner()
            return aligner.current.align(samples, sampleRate, words, 0, qwenNativeAlignment)
          }
          function add(samples: Float32Array, ranges: Parameters<typeof utteranceWords>[2], timing?: Promise<TimedWord[]>) {
            if (!preview && stillHere()) {
              const offset = elapsedAudio
              alignments.push((timing ?? align(samples, utteranceWords(original, sentences, ranges))).then(words => {
                if (!stillHere() || !words.length) return
                job.words = [...job.words, ...words.map(word => ({ ...word, start: word.start + offset, end: word.end + offset }))].sort((a, b) => a.start - b.start)
                if (job.result && bufferQueue.includes(job)) prefetch()
              }))
            }
            pieces.push(samples)
            elapsedAudio += samples.length / sampleRate
          }
          if (renderQwen) {
            const utterances = batchUtterances(sentences, QWEN_UTTERANCE_CHARACTERS, () => QWEN_DIRECTION, isStandaloneQwenText)
            const waves = await renderQwen(utterances.map(({ text, direction }) => ({ text, direction })), chosenQwen, visible)
            if (!stillHere()) return null
            const decoded = await Promise.all(waves.map(wav => ctx.decodeAudioData(wav)))
            function process(buffer: AudioBuffer, text: string) {
              sampleRate = buffer.sampleRate
              const trimmed = trimAudioPadding(buffer.getChannelData(0), sampleRate)
              return wordRanges(text).length ? shortenQwenPauses(trimmed, sampleRate) : trimmed
            }
            for (const [index, item] of utterances.entries()) {
              const samples = process(decoded[index], item.text)
              const expected = utteranceWords(original, sentences, item.ranges)
              const audible = hasQwenSpeech(samples, sampleRate, wordRanges(item.text).length)
              let timing: Promise<TimedWord[]> | undefined
              let omitted = false
              if (audible) {
                levelQwenSpeech(samples, sampleRate)
                if (!preview && qwenNativeAlignment && item.ranges.length > 1) {
                  timing = align(samples, expected)
                  let timeout: number | undefined
                  const aligned = await Promise.race([timing, new Promise<TimedWord[]>(resolve => {
                    timeout = window.setTimeout(() => resolve([]), 1200)
                  })])
                  window.clearTimeout(timeout)
                  omitted = hasUnspokenSentence(expected, aligned)
                }
              }
              if (!stillHere()) return null
              if (audible && !omitted) {
                add(samples, item.ranges, timing)
                continue
              }
              if (item.ranges.length < 2) throw new Error('Qwen returned incomplete or silent speech for this passage.')
              const separate = item.ranges.map(({ part, from, to }) => ({
                text: sentences[part].slice(from, to).trim(), direction: QWEN_DIRECTION,
              } as const))
              const retry = await renderQwen(separate, chosenQwen, true)
              for (const [part, wav] of retry.entries()) {
                const decoded = await ctx.decodeAudioData(wav)
                if (!stillHere()) return null
                const cleaned = process(decoded, separate[part].text)
                if (!hasQwenSpeech(cleaned, sampleRate, wordRanges(separate[part].text).length))
                  throw new Error('Qwen returned incomplete or silent speech for this passage.')
                levelQwenSpeech(cleaned, sampleRate)
                add(cleaned, [item.ranges[part]])
              }
            }
          } else {
            for (const item of batchUtterances(sentences, 220, () => QWEN_DIRECTION)) {
              if (!stillHere()) return null
              const data = await request('synthesize', session, naturalSpeaker(chosenNatural), visible, item.text, 1, lane === 2 ? 0 : lane)
              if (!data || !stillHere()) return null
              sampleRate = data.sampleRate
              const samples = trimAudioPadding(data.samples, sampleRate)
              add(samples, item.ranges)
            }
          }
          if (!stillHere() || !pieces.length) return null
          job.firstAlignment = alignments[0]
          const buffer = ctx.createBuffer(1, pieces.reduce((length, piece) => length + piece.length, 0), sampleRate)
          const channel = buffer.getChannelData(0)
          let offset = 0
          for (const samples of pieces) {
            channel.set(samples, offset)
            offset += samples.length
          }
          if (qwen) clipTempos.current.set(buffer, qwenClipTempo(buffer.duration, wordRanges(sentences.join(' ')).length))
          if (prepareOnly) await Promise.all(alignments)
          if (cacheKey && !prepareOnly) void Promise.all(alignments).then(() => {
            if (!stillHere() || !job.words.length) return
            const cache = recentQwen.current
            cache.set(cacheKey, { audio: buffer, words: job.words })
            if (cache.size > QWEN_READY_CLIPS + 2) cache.delete(cache.keys().next().value!)
          })
          return buffer
        }).catch(error => {
          job.error = error instanceof Error ? error.message : 'Audio could not be rendered.'
          if (!qwen && lane === 1 && stillHere()) {
            parallelFailed.current = true
            releaseWorker(new Error('Parallel rendering is unavailable.'), lane)
          }
          return null
        }),
      }
      inFlight[lane] = job
      void job.promise.then(data => {
        job.result = data
        if (inFlight[lane] === job) inFlight[lane] = undefined
        if (!stillHere() || !current) return
        if (data || rolling || (!qwen && lane === 1)) prefetch()
        else updateBuffer()
      })
      return job
    }

    async function prepareSession() {
      if (!qwenSession) { await prepareModel(session, !automatic); return }
      if (qwenReady) return
      const capabilities = await waitForQwen(qwenSession.signal, () => {
        if (stillHere()) config.current.report('Qwen is loading on this Mac…')
      })
      qwenBatchAvailable = capabilities.batch
      qwenStreaming = capabilities.stream
      qwenNativeAlignment = capabilities.alignment
      qwenReady = true
    }

    function publishRolling(priming: boolean, seconds: number) {
      seconds = Math.floor(Math.max(0, seconds))
      setRollingBuffer(previous => previous?.priming === priming && previous.seconds === seconds ? previous : { priming, seconds })
    }

    function refillRolling(seconds: number) {
      const position = rollingPosition + (audio.current ? seconds / clipTempo(audio.current.buffer) : 0)
      const { end } = rollingWindow(position, config.current.rate)
      let readyUntil = rollingPosition + rollingCurrentSeconds
      let next = nextClip(current.next)
      let pending = false
      // Keep only the sequential prefix, including renders still in flight.
      // A changed chapter boundary can invalidate the remaining predictions.
      bufferQueue.sort((a, b) => order(a.clip.point, b.clip.point))
      let retained = 0
      for (const item of bufferQueue) {
        if (!next || !sameClip(next, item.clip)) break
        retained++
        pending ||= !item.result
        if (!pending) readyUntil += clipDuration(item.result!)
        next = nextClip(item.clip.next)
      }
      bufferQueue.length = retained
      publishRolling(false, (readyUntil - position) / config.current.rate)
      scheduleNext()
      if (!config.current.autoplay || readyUntil >= end) return
      const failed = bufferQueue.find(item => item.result === null)
      if (failed) {
        if (rollingRetry && !order(rollingRetry, failed.clip.point)) return
        const lane = (qwenStreaming ? [0, 1, 2] as const : [0] as const).find(lane => !inFlight[lane])
        if (lane !== undefined) {
          rollingRetry = failed.clip.point
          bufferQueue[bufferQueue.indexOf(failed)] = queue(failed.clip, false, lane)
        }
        return
      }
      for (const lane of qwenStreaming ? [0, 1, 2] as const : [0] as const) {
        if (!next || inFlight[lane]) continue
        bufferQueue.push(queue(next, false, lane))
        next = nextClip(next.next)
      }
    }

    function prefetch() {
      if (!stillHere() || !current || preview || !natural || modelFailed || !(qwen ? qwenReady : warmReady.current)) return
      if (rolling) { refillRolling(elapsed()); return }
      bufferQueue = bufferQueue.filter(job => order(job.clip.point, current.point) > 0 && job.result !== null &&
        (chapterStop.current === undefined || ('parts' in job.clip ? job.clip.parts.at(-1)!.point.index : job.clip.point.index) < chapterStop.current))
      // A chapter timer can change a previously planned batch boundary.
      const planned: SpeechClip[] = []
      let candidate = nextClip(current.next)
      const target = qwen ? QWEN_READY_CLIPS : TARGET_READY_BUFFER_BATCHES
      while (candidate && planned.length < target) {
        planned.push(candidate)
        candidate = nextClip(candidate.next)
      }
      bufferQueue = bufferQueue.filter(item => planned.some(clip => sameClip(item.clip, clip)))
      updateBuffer()
      scheduleNext()
      const secondsReady = bufferQueue.reduce((seconds, job) => seconds + (job.result ? clipDuration(job.result) : 0), 0)
      if (!config.current.autoplay || bufferQueue.length >= target || (qwen && secondsReady >= QWEN_BUFFER_SECONDS * config.current.rate)) return
      const parallel = !qwen && !automatic && !parallelFailed.current && canRenderInParallel()
      for (const lane of qwenStreaming ? [0, 1, 2] as const : parallel ? [0, 1] as const : [0] as const) {
        if (inFlight[lane]) continue
        const candidate = planned.find(clip => !bufferQueue.some(item => sameClip(item.clip, clip)))
        if (candidate) bufferQueue.push(queue(candidate, false, lane))
      }
    }

    function scheduleNext() {
      const ctx = context.current
      const sound = audio.current
      const playing = source.current
      const next = config.current.autoplay && nextClip(current.next)
      const job = next && bufferQueue.find(item => canPlay(item) && sameClip(item.clip, next))
      if (scheduled.current?.job === job && scheduled.current?.rate === config.current.rate) return
      cancelScheduled()
      if (!ctx || !sound || !playing || paused || !job || !job.result) return
      const time = sound.start + (sound.buffer.duration - sound.offset) / sound.speed
      if (time <= ctx.currentTime) return
      const node = ctx.createBufferSource()
      node.buffer = atSpeed(job.result)
      if (time <= ctx.currentTime) return
      node.connect(ctx.destination)
      node.start(time)
      scheduled.current = { job, node, time, rate: config.current.rate }
    }

    function trackPosition(point: Position) {
      if (preview) return
      if (!highlighted || order(highlighted, point) !== 0) {
        highlighted = point
        config.current.onPosition(point)
      }
    }

    function complete(clip: SpeechClip, job?: Prediction) {
      if (!stillHere()) return
      const next = nextClip(clip.next)
      if (!next) { finish(); return }
      if (rolling && job) {
        const end = rollingPosition + rollingCurrentSeconds
        const { discardThrough } = rollingWindow(end)
        rollingHistory.push({ job, start: rollingPosition, end })
        rollingHistory = rollingHistory.filter(item => item.end > discardThrough)
        rollingPosition = end
      }
      if (config.current.autoplay) { advance(next); return }
      cancelScheduled()
      completed = true
      audio.current = null
      setClock({ elapsed: 0, duration: 0 })
      if (transport.current) transport.current.paused = true
      resumeStep = () => { completed = false; advance(next) }
      setState('paused')
      config.current.report('Autoplay is off.')
    }

    function speak(clip: SpeechClip, offset = 0, allowFallback = false) {
      if (!synth || !voice) { stop(); report('No on-device voice is available.'); return }
      let spoken = offset
      const item = new SpeechSynthesisUtterance(clip.text.slice(offset))
      trackPosition(positionInClip(clip, offset).part.point)
      item.voice = voice
      item.lang = voice.lang
      item.rate = config.current.rate
      item.onboundary = event => {
        if (utterance.current !== item || event.name === 'sentence' || event.charIndex < 0 || event.charIndex >= item.text.length) return
        spoken = offset + event.charIndex
        const { part, offset: where } = positionInClip(clip, spoken)
        const word = wordRanges(part.text).find(entry => where < part.point.offset + entry.end)
        trackPosition(part.point)
        setBoundary(word ? { index: part.point.index, start: part.point.offset + word.start, end: part.point.offset + word.end } : null)
      }
      item.onend = () => {
        if (utterance.current !== item) return
        utterance.current = null
        complete(clip)
      }
      item.onerror = () => {
        if (utterance.current !== item || !stillHere()) return
        utterance.current = null
        if (allowFallback) { startNatural(clip); return }
        stop()
        report('Device speech could not continue. Try a different voice.')
      }
      pauseStep = () => { cancelUtterance(); resumeStep = () => speak(clip, spoken, allowFallback) }
      resumeStep = () => speak(clip, spoken, allowFallback)
      rateStep = () => { cancelUtterance(); resumeStep() }
      utterance.current = item
      setSpeaker('device')
      setState('playing')
      if (synth.paused) synth.resume()
      synth.speak(item)
      prefetch()
    }

    function startNatural(clip: SpeechClip, job?: Prediction, startOffset = 0) {
      rateStep = undefined
      const ctx = context.current!
      const queued = scheduled.current
      const prepared = queued && queued.job === job && ctx.currentTime < queued.time + queued.node.buffer!.duration ? queued : undefined
      if (!prepared) {
        setSpeaker(null)
        setState(paused ? 'paused' : clip === first ? 'loading' : 'buffering')
      }
      pauseStep = () => {}
      resumeStep = () => setState(clip === first ? 'loading' : 'buffering')
      function useBuffer(buffer: AudioBuffer, job: Prediction) {
        const { voice } = job
        let prior: TimedWord | undefined
        let priorSentence: Clip | undefined
        const parts = 'parts' in clip ? clip.parts : [clip]
        if (rolling) rollingCurrentSeconds = clipDuration(buffer)
        let lastRollingSecond = -1
        audio.current = { buffer, voice, offset: startOffset, start: 0, speed: 1, ended: () => complete(clip, job), schedule: prefetch, progress: seconds => {
          if (rolling && Math.floor(seconds) !== lastRollingSecond) {
            lastRollingSecond = Math.floor(seconds)
            refillRolling(seconds)
          }
          const word = wordAt(job.words, seconds, qwen ? .22 : .11)
          if (!word && qwen && seconds >= 0) {
            const upcomingIndex = job.words.findIndex(item => item.start > seconds)
            const spoken = upcomingIndex === 0 ? undefined : job.words.at(upcomingIndex < 0 ? -1 : upcomingIndex - 1)
            const sentence = spoken ? parts[spoken.part] : parts[0]
            if (sentence === priorSentence && !prior) return
            prior = undefined
            priorSentence = sentence
            trackPosition(sentence.point)
            setBoundary({ index: sentence.point.index, start: sentence.point.offset, end: sentence.end, sentence: true })
            return
          }
          if (word === prior && !priorSentence) return
          priorSentence = undefined
          prior = word
          if (!word) { setBoundary(null); return }
          const { point } = parts[word.part]
          trackPosition(point)
          setBoundary({ index: point.index, start: point.offset + word.from, end: point.offset + word.to })
        } }
        seekWord.current = point => {
          if (!stillHere() || !audio.current) return false
          function matchWord(prediction: Prediction) {
            const targetParts = 'parts' in prediction.clip ? prediction.clip.parts : [prediction.clip]
            return prediction.words.find(item => {
              const part = targetParts[item.part]
              return part.point.index === point.index && part.point.offset + item.from === point.offset
            })
          }
          const word = matchWord(job)
          const past = rolling && !word ? rollingHistory.find(item => matchWord(item.job)) : undefined
          const ready = word || past ? null : bufferQueue.find(item => item.result && matchWord(item))
          if (!word && !ready && !past) return false
          paused = false
          if (transport.current) transport.current.paused = false
          if (word) {
            audio.current.offset = word.start
            resumeStep()
          } else if (past) {
            stopSource()
            bufferQueue.unshift(...rollingHistory.filter(item => item.start >= past.start).map(item => item.job), job)
            rollingHistory = rollingHistory.filter(item => item.start < past.start)
            rollingPosition = past.start
            advance(past.job.clip, matchWord(past.job)!.start)
          } else if (ready) {
            stopSource()
            if (rolling) {
              rollingPosition += clipDuration(buffer)
              for (const item of bufferQueue) {
                if (item === ready) break
                if (item.result) rollingPosition += clipDuration(item.result)
              }
              rollingHistory = []
            }
            advance(ready.clip, matchWord(ready)!.start)
          }
          return true
        }
        resumeStep = () => {
          void resumeAudio(ctx).then(() => {
            if (stillHere() && !paused && current === clip && audio.current) {
              config.current.report('')
              startBuffer(audio.current.offset)
            }
          }).catch(() => {
            if (!stillHere()) return
            if (automatic) {
              audio.current = null
              setClock({ elapsed: 0, duration: 0 })
              if (paused) resumeStep = () => speak(clip)
              else speak(clip)
            }
            else {
              paused = true
              if (transport.current) transport.current.paused = true
              setState('paused')
              config.current.report('Press Resume to allow audio playback.')
            }
          })
        }
        pauseStep = () => { if (audio.current) audio.current.offset = elapsed(); stopSource() }
        setClipClock(0, buffer)
        updateBuffer()
        if (prepared) startBuffer(0, prepared)
        else if (!paused) resumeStep()
        prefetch()
      }
      if (job?.result) { useBuffer(job.result, job); return }
      void (async () => {
        await prepareSession()
        if (!stillHere()) return
        let active = job ?? queue(clip, !automatic)
        prefetch()
        let buffer = await active.promise
        if (!buffer && stillHere()) {
          config.current.report('Retrying this narration clip…')
          await prepareSession()
          if (!stillHere()) return
          active = queue(clip, !automatic)
          buffer = await active.promise
        }
        if (!stillHere()) return
        if (!buffer) throw new Error(active.error || 'Audio could not be rendered.')
        if (qwen && !rolling && clip === first && !preview && config.current.autoplay) {
          // Short sentences can finish before one refill is enough to
          // sustain playback. Prime up to two contiguous clips within a
          // single deadline, so the wait cannot grow with the book.
          let limit: number
          const deadline = new Promise<null>(resolve => { limit = window.setTimeout(() => resolve(null), 8000) })
          let next = nextClip(clip.next)
          let runway = clipDuration(buffer)
          for (let count = 0; count < 2 && next && runway < 8 && stillHere() && config.current.autoplay; count++) {
            const upcoming = bufferQueue.find(item => next && sameClip(item.clip, next))
            if (!upcoming) break
            const buffer = upcoming.result ?? await Promise.race([upcoming.promise, deadline])
            if (!buffer) break
            runway += clipDuration(buffer)
            next = nextClip(upcoming.clip.next)
          }
          window.clearTimeout(limit)
        }
        if (clip === first && qwenNativeAlignment && active.firstAlignment && !active.words.length) {
          let limit: number
          await Promise.race([active.firstAlignment, new Promise<void>(resolve => { limit = window.setTimeout(resolve, 750) })])
          window.clearTimeout(limit)
        }
        if (!qwen && clip === first && !preview && !automatic && config.current.autoplay) {
          const next = nextClip(clip.next)
          const upcoming = next && bufferQueue.find(item => sameClip(item.clip, next))
          if (upcoming && upcoming.result === undefined) {
            config.current.report('Preparing the next clip for continuous playback…')
            let limit: number
            await Promise.race([upcoming.promise, new Promise<void>(resolve => { limit = window.setTimeout(resolve, 8000) })])
            window.clearTimeout(limit)
          }
        }
        if (!stillHere()) return
        useBuffer(buffer, active)
      })().catch(error => {
        if (!stillHere()) return
        if (automatic) {
          modelFailed = true
          config.current.report('Kokoro is unavailable. Continuing with the device voice.')
          resumeStep = () => speak(clip)
          if (!paused) resumeStep()
        } else {
          qwenReady = false
          paused = true
          if (transport.current) transport.current.paused = true
          resumeStep = () => startNatural(clip, undefined, startOffset)
          setState('paused')
          config.current.report(`${error instanceof Error ? error.message : 'Narration could not continue.'} Press Resume to retry this passage.`)
        }
      })
    }

    function advance(clip: SpeechClip, startOffset = 0) {
      if (!stillHere()) return
      current = clip
      audio.current = null
      rollingCurrentSeconds = 0
      seekWord.current = null
      setClock({ elapsed: 0, duration: 0 })
      setBoundary(null)
      trackPosition(clip.point)
      const match = bufferQueue.find(job => sameClip(job.clip, clip))
      bufferQueue = bufferQueue.filter(job => order(job.clip.point, clip.point) > 0)
      updateBuffer()
      if (natural && (!automatic || (match && canPlay(match)))) { startNatural(clip, match, startOffset); return }
      if (automatic) config.current.report(modelFailed ? 'Using device voice.' : 'Device voice while Kokoro prepares.')
      speak(clip, 0, automatic && !modelFailed)
    }

    const openingSentences = natural && !automatic ? 1 : FIRST_BATCH_SIZE
    let first = nextClip(preview ? { index: 0, offset: 0 } : point, qwen ? undefined : openingSentences)
    if (prepareOnly && qwenSession && pdfId) {
      setPreparingBook(true)
      const id = pdfId
      void (async () => {
        try {
          const saved = await readNarrationProgress(id, archiveVoice)
          let count = saved?.count ?? 0
          let clip = nextClip(saved?.next ?? { index: 0, offset: 0 })
          if (!clip || !stillHere()) return
          config.current.report('Warming up Qwen for full PDF preparation…')
          const capabilities = await waitForQwen(qwenSession.signal, () => undefined)
          qwenBatchAvailable = capabilities.batch
          qwenStreaming = capabilities.stream
          qwenNativeAlignment = capabilities.alignment
          while (clip && stillHere()) {
            const planned = [clip]
            while (planned.length < (qwenStreaming ? 3 : 1)) {
              const upcoming = nextClip(planned.at(-1)!.next)
              if (!upcoming) break
              planned.push(upcoming)
            }
            const jobs = planned.map((item, lane) => queue(item, false, lane as Lane | 2))
            for (const job of jobs) {
              const buffer = await job.promise
              if (!stillHere()) return
              if (!buffer) throw new Error(job.error || 'An audio clip could not be generated.')
              const rate = Math.min(24000, buffer.sampleRate)
              const source = buffer.getChannelData(0)
              const scale = buffer.sampleRate / rate
              const pcm = Int16Array.from({ length: Math.round(source.length / scale) }, (_, index) => {
                const at = index * scale
                const left = Math.floor(at)
                const value = source[left] + ((source[left + 1] ?? source[left]) - source[left]) * (at - left)
                return Math.round(Math.max(-1, Math.min(32767 / 32768, value)) * 32768)
              })
              clip = nextClip(job.clip.next)
              const progress = { next: clip?.point ?? { index: passages.length, offset: 0 }, count: ++count, complete: !clip }
              await savePreparedClip(id, archiveVoice, { clip: job.clip as NarrationBatch, rate, pcm, words: job.words }, progress)
              if (!stillHere()) return
              setArchive({ voice: archiveVoice, progress })
              config.current.report(progress.complete ? 'Full PDF audio is ready. Choose Play saved audio to listen.'
                : `Preparing PDF narration · ${Math.floor(100 * progress.next.index / passages.length)}%`)
            }
          }
        } catch (error) {
          if (stillHere()) {
            qwenSession.abort()
            config.current.report(`${error instanceof Error ? error.message : 'Preparation stopped.'} Preparation can resume from the last saved clip.`)
          }
        } finally {
          if (stillHere()) setPreparingBook(false)
        }
      })()
      return
    }
    if (!first) { finish(); return }
    transport.current = {
      paused: false,
      changeDeviceRate: () => { rateStep?.() },
      pause: () => { paused = true; pauseStep(); setState('paused') },
      resume: () => {
        paused = false
        if (completed) config.current.report('')
        resumeStep()
      },
    }
    if (rolling) {
      const opening = first
      function prime() {
        setState('loading')
        publishRolling(true, 0)
        resumeStep = () => setState('loading')
        void (async () => {
          await prepareSession()
          let next: SpeechClip | undefined = opening
          let ready = 0
          const jobs: Prediction[] = []
          while (next && stillHere()) {
            const run: Prediction[] = []
            for (const lane of qwenStreaming ? [0, 1, 2] as const : [0] as const) {
              if (!next) break
              run.push(queue(next, false, lane))
              next = nextClip(next.next)
            }
            for (const [lane, prediction] of run.entries()) {
              let job = prediction
              let buffer = await job.promise
              if (!stillHere()) return
              if (!buffer) {
                job = queue(job.clip, true, lane as Lane | 2)
                buffer = await job.promise
              }
              if (!stillHere()) return
              if (!buffer) throw new Error(job.error || 'Audio could not be rendered.')
              ready += clipDuration(buffer)
              jobs.push(job)
              publishRolling(true, ready)
              if (ready >= ROLLING_START_SECONDS) {
                // Hand the remaining renders to the live queue and start audio now.
                bufferQueue = jobs.concat(run.slice(lane + 1))
                advance(opening)
                return
              }
            }
          }
          if (!stillHere()) return
          bufferQueue = jobs
          advance(opening)
        })().catch(error => {
          if (!stillHere()) return
          paused = true
          if (transport.current) transport.current.paused = true
          resumeStep = prime
          setState('paused')
          config.current.report(`${error instanceof Error ? error.message : 'Narration could not start.'} Press Resume to retry.`)
        })
      }
      prime()
    } else if (readingPrepared && pdfId) {
      qwenReady = true
      setState('loading')
      void findPreparedClip(pdfId, archiveVoice, first.point).then(saved => {
        if (!stillHere()) return
        if (saved && first && order(first.point, saved.clip.next) < 0) {
          const seekPoint = first.point
          first = saved.clip
          const word = saved.words.find(item => {
            const part = saved.clip.parts[item.part]
            return part && order({ index: part.point.index, offset: part.point.offset + item.from }, seekPoint) >= 0
          })
          advance(first, word?.start ?? 0)
        } else if (first) advance(first)
      }).catch(() => {
        if (stillHere()) { stop(); config.current.report('Auden could not open the prepared audio.') }
      })
    } else advance(first)
    if (automatic) {
      void prepareModel(session, false).then(prefetch).catch(() => {
        if (!stillHere()) return
        modelFailed = true
        config.current.report('Kokoro is unavailable. Playing device voice.')
      })
    }
  }

  function toggle(point: Position) {
    const controls = transport.current
    if (!controls) { play(point); return }
    controls.paused = !controls.paused
    if (controls.paused) controls.pause()
    else controls.resume()
  }

  function seek(seconds: number) {
    if (!audio.current) return
    const { buffer } = audio.current
    const offset = Math.max(0, Math.min(buffer.duration - .02, seconds * clipTempo(buffer)))
    if (state === 'playing') startBuffer(offset)
    else { audio.current.offset = offset; setClipClock(offset, buffer) }
  }

  const supported = (engine !== 'device' && Boolean(window.AudioContext)) || (permitsDeviceSpeech(engine) && Boolean(synth))
  return { supported, voices, voiceKey, setVoiceKey, naturalVoice, setNaturalVoice, engine, setEngine, autoplay, setAutoplay,
    rate, setRate, state, speaker, playingVoice, boundary, toggle, stop, play, minutes, setSleepTimer, clock, seek, buffered,
    preparation, prepareKokoro, qwenVoice, setQwenVoice, qwenPreparation, prepareQwen,
    preparingBook, rollingBuffer, archive: archive?.voice === qwenVoice ? archive.progress : undefined,
    playSaved: (point: Position) => play(point, false, false, true),
    prepareFullBook: () => play({ index: 0, offset: 0 }, false, true) }
}
