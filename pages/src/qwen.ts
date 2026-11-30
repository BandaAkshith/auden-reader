import { VOICE_PROFILES } from './voiceCatalog'

export const voiceEngines = ['auto', 'natural', 'qwen', 'device'] as const
export const voiceEngineLabels = { auto: 'Automatic', natural: 'Kokoro', qwen: 'Qwen3-TTS (local)', device: 'Device speech' } as const
export const permitsDeviceSpeech = (engine: typeof voiceEngines[number]) => engine === 'auto' || engine === 'device'
export const qwenVoices = VOICE_PROFILES
export const DEFAULT_QWEN_VOICE = qwenVoices[0]
export const QWEN_BATCH_SENTENCES = 10
export const QWEN_UTTERANCE_CHARACTERS = 220
export const QWEN_OPENING_CHARACTERS = 108
export const QWEN_READY_CLIPS = 6
export const QWEN_BUFFER_SECONDS = 52
export type QwenVoice = typeof qwenVoices[number]

export const qwenLocalUrl = 'http://127.0.0.1:8776/'
const host = qwenLocalUrl + 'v1'
export const onQwenCompanion = () => window.location.origin + '/' === qwenLocalUrl

async function bridge(path: string, options: RequestInit) {
  let response: Response
  try {
    response = await fetch(host + path, { ...options, cache: 'no-store', credentials: 'omit', redirect: 'error' })
  } catch (error) {
    if (options.signal?.aborted && options.signal.reason?.name === 'AbortError') throw error
    throw new Error('Could not reach Auden Qwen. Start the companion on this Mac, or try Open local Auden in Audio settings.')
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw Object.assign(new Error(typeof body?.error === 'string' ? body.error : 'The local Qwen companion returned an error.'), { status: response.status })
  }
  return response
}

export async function waitForQwen(signal: AbortSignal, loading: () => void) {
  const deadline = Date.now() + 25_000
  while (Date.now() < deadline) {
    const response = await bridge('/health', { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) })
    const health = await response.json()
    if (health.state === 'ready') return { batch: health.batch === true, stream: health.stream === true, alignment: health.alignment === true }
    loading()
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        signal.removeEventListener('abort', abort)
        resolve()
      }, 1500)
      function abort() { window.clearTimeout(timer); reject(signal.reason) }
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
  }
  throw new Error('Qwen is still loading. Wait until the companion says Qwen3-TTS ready, then try again.')
}

export async function qwenAlignmentLogits(samples: Float32Array, signal: AbortSignal) {
  const response = await bridge('/align', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: samples.buffer as ArrayBuffer,
    signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
  })
  const audio = await response.arrayBuffer()
  const header = new DataView(audio)
  const frames = header.getUint32(0, true)
  const width = header.getUint32(4, true)
  if (!frames || width !== 32 || audio.byteLength !== 8 + frames * width * 4) throw new Error('Invalid word timing response.')
  return { values: new Float32Array(audio, 8), frames, width }
}

export function qwenDirection(text: string) {
  if (/^[\s“"‘']*choo[\s-]+choo\b/i.test(text)) return 'train'
  if (/^[\s“"‘']*tuck\. tuck\b/i.test(text)) return 'knock'
  // A tag directly following dialogue can shape that quote. A description
  // elsewhere in the sentence shouldn't change the narrator's delivery.
  const attribution = /["“][^"“”]+["”]\s*[,;]?\s*((?:[\p{L}'’-]+\s+){0,4}(?:whispered|said softly|said angrily|shouted|snapped|yelled|said sadly|said through tears|sobbed))\b/iu.exec(text)?.[1]
  if (/\b(?:whispered|said softly)$/i.test(attribution ?? '')) return 'quiet'
  if (/\b(?:said angrily|shouted|snapped|yelled)$/i.test(attribution ?? '')) return 'emphatic'
  if (/\b(?:said sadly|said through tears|sobbed)$/i.test(attribution ?? '')) return 'sad'
  return 'plain'
}

async function renderRequest(path: string, payload: object, signal: AbortSignal) {
  const request = () => bridge(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
  })
  for (const delay of [400, 1000, 2200]) {
    try { return await request() }
    catch (error) {
      if ((error as { status?: number }).status !== 429) throw error
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve() }, delay)
        function cancel() { clearTimeout(timer); reject(signal.reason) }
        signal.addEventListener('abort', cancel, { once: true })
        if (signal.aborted) cancel()
      })
    }
  }
  return request()
}

type QwenUtterance = { text: string; direction: ReturnType<typeof qwenDirection> }

async function renderQwenBatch(items: QwenUtterance[], voice: QwenVoice, signal: AbortSignal, batchAvailable: boolean) {
  const single = async (item: QwenUtterance) => (await renderRequest('/narrate', { ...item, voice, speed: 1 }, signal)).arrayBuffer()
  if (items.length === 1) return [await single(items[0])]
  if (batchAvailable) {
    const audio = await (await renderRequest('/narrate-batch', { items, voice, speed: 1 }, signal)).arrayBuffer()
    const header = new DataView(audio)
    let offset = 0
    return items.map((_, index) => {
      if (offset + 4 > audio.byteLength) throw new Error('Qwen returned an incomplete narration batch.')
      const length = header.getUint32(offset, true)
      const start = offset + 4
      offset = start + length
      if (!length || offset > audio.byteLength || (index === items.length - 1 && offset !== audio.byteLength))
        throw new Error('Qwen returned an incomplete narration batch.')
      return audio.slice(start, offset)
    })
  }
  // Older companions support one utterance per request.
  const waves: ArrayBuffer[] = []
  for (const item of items) waves.push(await single(item))
  return waves
}

async function streamWaves(items: QwenUtterance[], voice: QwenVoice, signal: AbortSignal, ready: (index: number, audio: ArrayBuffer) => void) {
  const response = await renderRequest('/narrate-stream', { items, voice, speed: 1 }, signal)
  const reader = response.body!.getReader()
  let remaining = new Uint8Array()
  const received = new Set<number>()
  try {
    while (received.size < items.length) {
      const frame = await reader.read()
      if (frame.done) throw new Error('Qwen returned an incomplete narration batch.')
      const joined = new Uint8Array(remaining.length + frame.value.length)
      joined.set(remaining)
      joined.set(frame.value, remaining.length)
      let offset = 0
      while (joined.length - offset >= 8) {
        const header = new DataView(joined.buffer, offset, 8)
        const index = header.getUint32(0, true)
        const length = header.getUint32(4, true)
        if (index >= items.length || received.has(index) || !length || length > 8_000_000)
          throw new Error('Qwen returned an invalid narration frame.')
        const end = offset + 8 + length
        if (end > joined.length) break
        received.add(index)
        ready(index, joined.buffer.slice(offset + 8, end))
        offset = end
      }
      remaining = joined.slice(offset)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

export function createQwenRenderQueue(signal: AbortSignal, capabilities: () => { batch: boolean; stream: boolean }) {
  type Request = { item: QwenUtterance; voice: QwenVoice; resolve: (audio: ArrayBuffer) => void; reject: (error: unknown) => void }
  const pending: Request[] = []
  let running = false
  signal.addEventListener('abort', () => {
    for (const request of pending.splice(0)) request.reject(signal.reason)
  }, { once: true })

  async function pump() {
    if (running || !pending.length || signal.aborted) return
    running = true
    const { batch, stream } = capabilities()
    const voice = pending[0].voice
    const next = pending.findIndex(request => request.voice !== voice)
    const group = pending.splice(0, Math.min(3, next < 0 ? pending.length : next))
    try {
      const items = group.map(request => request.item)
      if (stream && group.length > 1) await streamWaves(items, voice, signal, (index, audio) => group[index].resolve(audio))
      else (await renderQwenBatch(items, voice, signal, batch)).forEach((audio, index) => group[index].resolve(audio))
    } catch (error) {
      for (const request of group) request.reject(error)
    } finally {
      running = false
      void pump()
    }
  }

  return (items: QwenUtterance[], voice: QwenVoice, urgent: boolean) => {
    if (signal.aborted) return Promise.reject(signal.reason)
    const requests: Request[] = []
    const waves = items.map(item => new Promise<ArrayBuffer>((resolve, reject) => requests.push({ item, voice, resolve, reject })))
    if (urgent) pending.unshift(...requests)
    else pending.push(...requests)
    queueMicrotask(() => { void pump() })
    return Promise.all(waves)
  }
}
