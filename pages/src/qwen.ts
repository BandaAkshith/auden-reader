import { VOICE_PROFILES } from './voiceCatalog'

export const voiceEngines = ['auto', 'natural', 'qwen', 'device'] as const
export const voiceEngineLabels = { auto: 'Automatic', natural: 'Kokoro', qwen: 'Qwen3-TTS (local)', device: 'Device speech' } as const
export const permitsDeviceSpeech = (engine: typeof voiceEngines[number]) => engine === 'auto' || engine === 'device'
export const qwenVoices = VOICE_PROFILES
export const DEFAULT_QWEN_VOICE = qwenVoices[0]
export const QWEN_BATCH_SENTENCES = 10
export const QWEN_UTTERANCE_CHARACTERS = 290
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
    if (health.state === 'ready') return health.batch === true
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
    try { return await (await request()).arrayBuffer() }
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
  return (await request()).arrayBuffer()
}

type QwenUtterance = { text: string; direction: ReturnType<typeof qwenDirection> }

export async function renderQwenBatch(items: QwenUtterance[], voice: QwenVoice, signal: AbortSignal, batchAvailable: boolean) {
  const single = (item: QwenUtterance) => renderRequest('/narrate', { ...item, voice, speed: 1 }, signal)
  if (items.length === 1) return [await single(items[0])]
  if (batchAvailable) {
    const audio = await renderRequest('/narrate-batch', { items, voice, speed: 1 }, signal)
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
