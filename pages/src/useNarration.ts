import { useEffect, useRef, useState } from 'react'
import { batchUtterances, narrationBatch, narrationBufferTarget, nextReadable, spokenText, trimAudioPadding, type NarrationBatch, type Position } from './playbackClips'
import { useNarrationRate, usePreference } from './readerPreferences'
import { naturalSpeaker, naturalVoiceChoices, type NaturalVoice, type NaturalVoiceChoice } from './voiceCatalog'
import { stretchSpeech } from './narrationAudio'
import { createWordAligner, utteranceWords } from './wordAlignment'
import { wordAt, type TimedWord } from './wordTiming'
export type { Position } from './playbackClips'
type AudioData = { samples: Float32Array; sampleRate: number }
type State = 'idle' | 'loading' | 'buffering' | 'playing' | 'paused'
type Lane = 0 | 1
type Pending = { lane: Lane; resolve: (data?: AudioData) => void; reject: (error: Error) => void; progress: (status: string) => void; timeout: number }
type SpeechClip = NarrationBatch
type Prediction = { clip: SpeechClip; voice: string; words: TimedWord[]; promise: Promise<AudioBuffer | null>; result?: AudioBuffer | null; error?: string; retried?: boolean }
type PlayingAudio = { buffer: AudioBuffer; voice: string; offset: number; start: number; speed: number; ended: () => void; progress: (seconds: number) => void; schedule: () => void }
type ScheduledAudio = { job: Prediction; node: AudioBufferSourceNode; time: number; rate: number }

const sample = 'The lights in the reading room flickered. “Did you hear that?” Mira whispered, setting her book down.'
const KOKORO_CLIP_CHARACTERS = 220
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

export function useNarration(passages: string[], onPosition: (point: Position) => void, report: (message: string) => void, shouldSkip: (index: number) => boolean, nextChapter?: number) {
  const [autoplay, setAutoplay] = usePreference<boolean>('playback-autoplay', true)
  const [naturalVoice, setNaturalVoice] = usePreference<NaturalVoiceChoice>('natural-voice', 'am_michael', Object.keys(naturalVoiceChoices) as NaturalVoiceChoice[])
  const [rate, setRate] = useNarrationRate()
  const [state, setState] = useState<State>('idle')
  const [playingVoice, setPlayingVoice] = useState<string>()
  const [boundary, setBoundary] = useState<{ index: number; start: number; end: number } | null>(null)
  const [minutes, setMinutes] = useState(0)
  const [buffered, setBuffered] = useState<{ seconds: number; target: number; phase?: 'opening' | 'refilling' }>()
  const [preparation, setPreparation] = useState<'idle' | 'preparing' | 'ready'>('idle')
  const [clock, setClock] = useState({ elapsed: 0, duration: 0 })
  const config = useRef({ autoplay, rate, naturalVoice, onPosition, report, shouldSkip })
  config.current = { autoplay, rate, naturalVoice, onPosition, report, shouldSkip }
  const transport = useRef<{ paused: boolean; pause: () => void; resume: () => void } | undefined>(undefined)
  const previewAudio = useRef<HTMLAudioElement | null>(null)
  const timer = useRef<number | undefined>(undefined)
  const chapterStop = useRef<number | undefined>(undefined)
  const generation = useRef(0)
  const context = useRef<AudioContext | null>(null)
  const source = useRef<AudioBufferSourceNode | null>(null)
  const audio = useRef<PlayingAudio | null>(null)
  const scheduled = useRef<ScheduledAudio | null>(null)
  const stretched = useRef(new WeakMap<AudioBuffer, { rate: number; buffer: AudioBuffer }>())
  const workers = useRef<[Worker | null, Worker | null]>([null, null])
  const parallelFailed = useRef(false)
  const secondaryReady = useRef(false)
  const warm = useRef<Promise<void> | null>(null)
  const warmReady = useRef(false)
  const requestId = useRef(0)
  const pending = useRef(new Map<number, Pending>())
  const aligner = useRef<ReturnType<typeof createWordAligner> | null>(null)
  const seekWord = useRef<((point: Position) => boolean) | null>(null)

  useEffect(() => {
    if (!window.AudioContext) return
    aligner.current ??= createWordAligner()
    aligner.current.prepare()
    const preload = window.setTimeout(() => { void prepareModel(generation.current, false).catch(() => undefined) }, 0)
    return () => window.clearTimeout(preload)
  }, [])

  useEffect(() => () => {
    generation.current++
    window.clearTimeout(timer.current)
    previewAudio.current?.pause()
    stopSource()
    aligner.current?.close()
    releaseWorker(new Error('Narration closed.'))
    void context.current?.close()
    context.current = null
  }, [])

  useEffect(() => {
    const ctx = context.current
    if (state !== 'playing' || !ctx) return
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
  }, [state])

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
    }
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

  function stop() {
    aligner.current?.cancel()
    for (const worker of workers.current) worker?.postMessage({ kind: 'cancel', session: generation.current })
    generation.current++
    transport.current = undefined
    seekWord.current = null
    previewAudio.current?.pause()
    previewAudio.current = null
    stopSource()
    audio.current = null
    setClock({ elapsed: 0, duration: 0 })
    setState('idle')
    setPlayingVoice(undefined)
    setBoundary(null)
    setBuffered(undefined)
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
      secondaryReady.current = false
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
      if (session === generation.current) config.current.report('Kokoro could not load. Check your connection and try again.')
    }
  }

  function setClipClock(offset: number, buffer: AudioBuffer) {
    setClock({ elapsed: offset, duration: buffer.duration })
  }

  function atSpeed(original: AudioBuffer) {
    const rate = config.current.rate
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
    setPlayingVoice(sound.voice)
    setState('playing')
    sound.schedule()
  }

  function playPreview() {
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

  function play(point: Position, preview = false) {
    if (!preview && seekWord.current?.(point)) return
    stop()
    config.current.report('')
    if (preview) { playPreview(); return }
    if (!window.AudioContext) {
      config.current.report('Narration is unavailable in this browser.')
      return
    }
    const session = generation.current
    const stillHere = () => session === generation.current
    let current: SpeechClip
    let bufferQueue: Prediction[] = []
    const inFlight: (Prediction | undefined)[] = []
    let highlighted: Position | undefined
    let completed = false
    let resumeStep = () => {}
    let pauseStep = () => {}
    let paused = false
    let filling: 'opening' | 'refilling' | undefined = 'opening'
    let underruns = 0

    context.current ??= new AudioContext()
    void context.current.resume().catch(() => undefined)
    aligner.current ??= createWordAligner()

    function nextClip(origin: Position, maximumSentences?: number) {
      return narrationBatch(passages, nextReadable(passages, origin, config.current.shouldSkip),
        config.current.shouldSkip, chapterStop.current, maximumSentences, KOKORO_CLIP_CHARACTERS)
    }

    function finish() {
      const chapter = chapterStop.current !== undefined
      stop()
      setSleepTimer(0)
      config.current.report(chapter ? 'Stopped at the end of the chapter.' : 'You reached the end of the book.')
    }

    function publishBuffer(duration: number) {
      const seconds = Math.floor(duration / config.current.rate)
      const phase = filling
      const target = narrationBufferTarget(underruns).start
      setBuffered(previous => previous?.seconds === seconds && previous.phase === phase && previous.target === target
        ? previous : { seconds, phase, target })
    }

    function queue(clip: SpeechClip, visible: boolean, lane: Lane = 0): Prediction {
      const chosenVoice = config.current.naturalVoice
      const original = clip.parts.map(part => part.text)
      const sentences = clip.parts.map(part => {
        const index = part.point.index
        const nearby = passages[index].slice(Math.max(0, part.point.offset - 100), part.end + 180)
        return spokenText(part.text, nearby + ' ' + (passages[index + 1]?.slice(0, 120) || ''))
      })
      const job: Prediction = {
        clip, voice: naturalVoiceChoices[chosenVoice], words: [],
        promise: Promise.resolve().then(async () => {
          const pieces: Float32Array[] = []
          let sampleRate = 0
          let elapsedAudio = 0
          for (const item of batchUtterances(sentences, KOKORO_CLIP_CHARACTERS, () => 'plain')) {
            if (!stillHere()) return null
            const data = await request('synthesize', session, naturalSpeaker(chosenVoice), visible, item.text, 1, lane)
            if (!data || !stillHere()) return null
            sampleRate = data.sampleRate
            const samples = trimAudioPadding(data.samples, sampleRate)
            void aligner.current!.align(samples, sampleRate, utteranceWords(original, sentences, item.ranges), elapsedAudio).then(words => {
              if (stillHere() && words.length) job.words = [...job.words, ...words].sort((a, b) => a.start - b.start)
            })
            pieces.push(samples)
            elapsedAudio += samples.length / sampleRate
          }
          if (!pieces.length) return null
          const buffer = context.current!.createBuffer(1, pieces.reduce((length, piece) => length + piece.length, 0), sampleRate)
          const channel = buffer.getChannelData(0)
          let offset = 0
          for (const samples of pieces) {
            channel.set(samples, offset)
            offset += samples.length
          }
          return buffer
        }).catch(error => {
          job.error = error instanceof Error ? error.message : 'Audio could not be rendered.'
          if (lane === 1 && stillHere()) {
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
        prefetch()
      })
      return job
    }

    function prefetch() {
      if (!stillHere() || !current || !warmReady.current) return
      let candidate = nextClip(current.next)
      let ready = 0
      let rendered = 0
      let retained = 0
      let pending = false
      // Only count a consecutive run of decoded audio. Later renders can
      // finish before the one needed next.
      for (const item of bufferQueue) {
        if (!candidate || !sameClip(item.clip, candidate)) break
        retained++
        pending ||= !item.result
        rendered += item.result?.duration ?? 0
        if (!pending) ready += item.result!.duration
        candidate = nextClip(item.clip.next)
      }
      bufferQueue.length = retained
      if (!filling) publishBuffer(ready)
      scheduleNext()
      if (!config.current.autoplay) return
      const failed = bufferQueue.find(item => item.result === null)
      const lanes = secondaryReady.current ? [0, 1] as const : [0] as const
      if (failed) {
        const lane = lanes.find(lane => !inFlight[lane])
        if (lane !== undefined && !failed.retried) {
          const retry = queue(failed.clip, false, lane)
          retry.retried = true
          bufferQueue[bufferQueue.indexOf(failed)] = retry
        }
        return
      }
      if (rendered >= narrationBufferTarget(underruns).ahead * config.current.rate) return
      if (candidate && !workers.current[1] && !parallelFailed.current && canRenderInParallel()) {
        // Keep the next needed clip on the warm worker while the spare loads.
        void request('prepare', session, naturalSpeaker(config.current.naturalVoice), false, undefined, undefined, 1)
          .then(() => { secondaryReady.current = true; prefetch() })
          .catch(() => { parallelFailed.current = true })
      }
      for (const lane of lanes) {
        if (inFlight[lane] || !candidate) continue
        bufferQueue.push(queue(candidate, false, lane))
        candidate = nextClip(candidate.next)
      }
    }

    function scheduleNext() {
      const ctx = context.current
      const sound = audio.current
      const playing = source.current
      const next = config.current.autoplay && nextClip(current.next)
      const job = next && bufferQueue.find(item => item.result && sameClip(item.clip, next))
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
      if (!highlighted || order(highlighted, point) !== 0) {
        highlighted = point
        config.current.onPosition(point)
      }
    }

    function complete(clip: SpeechClip) {
      if (!stillHere()) return
      const next = nextClip(clip.next)
      if (!next) { finish(); return }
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

    function startNatural(clip: SpeechClip, job?: Prediction, startOffset = 0) {
      const ctx = context.current!
      const queued = scheduled.current
      const prepared = queued && queued.job === job && ctx.currentTime < queued.time + queued.node.buffer!.duration ? queued : undefined
      if (!prepared) setState(paused ? 'paused' : clip === first ? 'loading' : 'buffering')
      if (!job?.result && !filling && config.current.autoplay) {
        underruns++
        filling = 'refilling'
        publishBuffer(0)
      }
      pauseStep = () => {}
      resumeStep = () => setState(clip === first ? 'loading' : 'buffering')
      function useBuffer(buffer: AudioBuffer, job: Prediction) {
        const { voice } = job
        let prior: TimedWord | undefined
        const parts = clip.parts
        audio.current = { buffer, voice, offset: startOffset, start: 0, speed: 1, ended: () => complete(clip), schedule: prefetch, progress: seconds => {
          const word = wordAt(job.words, seconds, .11)
          if (word === prior) return
          prior = word
          if (!word) { setBoundary(null); return }
          const { point } = parts[word.part]
          trackPosition(point)
          setBoundary({ index: point.index, start: point.offset + word.from, end: point.offset + word.to })
        } }
        seekWord.current = point => {
          if (!stillHere() || !audio.current) return false
          function matchWord(prediction: Prediction) {
            const targetParts = prediction.clip.parts
            return prediction.words.find(item => {
              const part = targetParts[item.part]
              return part.point.index === point.index && part.point.offset + item.from === point.offset
            })
          }
          const word = matchWord(job)
          const ready = word ? null : bufferQueue.find(item => item.result && matchWord(item))
          if (!word && !ready) return false
          paused = false
          if (transport.current) transport.current.paused = false
          if (word) {
            audio.current.offset = word.start
            resumeStep()
          } else if (ready) {
            stopSource()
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
            paused = true
            if (transport.current) transport.current.paused = true
            setState('paused')
            config.current.report('Press Resume to allow audio playback.')
          })
        }
        pauseStep = () => { if (audio.current) audio.current.offset = elapsed(); stopSource() }
        setClipClock(0, buffer)
        if (prepared) startBuffer(0, prepared)
        else if (!paused) resumeStep()
        prefetch()
      }
      if (job?.result) { useBuffer(job.result, job); return }
      void (async () => {
        await prepareModel(session, true)
        if (!stillHere()) return
        let active = job ?? queue(clip, true)
        prefetch()
        let buffer = await active.promise
        if (!buffer && stillHere()) {
          config.current.report('Retrying this narration clip…')
          await prepareModel(session, true)
          if (!stillHere()) return
          active = queue(clip, true)
          buffer = await active.promise
        }
        if (!stillHere()) return
        if (!buffer) throw new Error(active.error || 'Audio could not be rendered.')
        if (filling) {
          let duration = buffer.duration
          let next = nextClip(clip.next)
          publishBuffer(duration)
          while (next && config.current.autoplay && duration / config.current.rate < narrationBufferTarget(underruns).start) {
            let upcoming = bufferQueue.find(item => next && sameClip(item.clip, next))
            if (!upcoming) {
              upcoming = queue(next, false)
              bufferQueue.push(upcoming)
            }
            let decoded = await upcoming.promise
            if (!stillHere()) return
            if (!decoded) {
              const index = bufferQueue.indexOf(upcoming)
              const replacement = bufferQueue.find(item => sameClip(item.clip, upcoming!.clip))
              if (replacement && replacement !== upcoming) upcoming = replacement
              else if (!upcoming.retried) {
                upcoming = queue(upcoming.clip, true)
                upcoming.retried = true
                if (index < 0) bufferQueue.push(upcoming)
                else bufferQueue[index] = upcoming
              }
              decoded = await upcoming.promise
              if (!stillHere()) return
              if (!decoded) throw new Error(upcoming.error || 'The next clip could not be rendered.')
            }
            duration += decoded.duration
            publishBuffer(duration)
            next = nextClip(upcoming.clip.next)
          }
          filling = undefined
        }
        if (!stillHere()) return
        useBuffer(buffer, active)
      })().catch(error => {
        if (!stillHere()) return
        paused = true
        if (transport.current) transport.current.paused = true
        resumeStep = () => startNatural(clip, undefined, startOffset)
        setState('paused')
        config.current.report(`${error instanceof Error ? error.message : 'Narration could not continue.'} Press Resume to retry this passage.`)
      })
    }

    function advance(clip: SpeechClip, startOffset = 0) {
      if (!stillHere()) return
      current = clip
      audio.current = null
      seekWord.current = null
      setClock({ elapsed: 0, duration: 0 })
      setBoundary(null)
      trackPosition(clip.point)
      const match = bufferQueue.find(job => sameClip(job.clip, clip))
      bufferQueue = bufferQueue.filter(job => order(job.clip.point, clip.point) > 0)
      startNatural(clip, match, startOffset)
    }

    const first = nextClip(point, 1)
    if (!first) { finish(); return }
    publishBuffer(0)
    transport.current = {
      paused: false,
      pause: () => { paused = true; pauseStep(); setState('paused') },
      resume: () => {
        paused = false
        if (completed) config.current.report('')
        resumeStep()
      },
    }
    advance(first)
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
    const offset = Math.max(0, Math.min(buffer.duration - .02, seconds))
    if (state === 'playing') startBuffer(offset)
    else { audio.current.offset = offset; setClipClock(offset, buffer) }
  }

  const supported = Boolean(window.AudioContext)
  return { supported, naturalVoice, setNaturalVoice, autoplay, setAutoplay,
    rate, setRate, state, playingVoice, boundary, toggle, stop, play, minutes, setSleepTimer, clock, seek, buffered,
    preparation, prepareKokoro }
}
