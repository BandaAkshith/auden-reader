import { AutoModelForCTC, AutoProcessor, AutoTokenizer, env } from '@huggingface/transformers'
import wasmUrl from '../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm?url'
import moduleUrl from '../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.mjs?url'
import { acousticWord, forcedWordSpans } from './wordTiming'
import { qwenAlignmentLogits } from './qwen'

env.allowLocalModels = true
env.localModelPath = new URL('../word-model/', self.location.href).href
env.backends.onnx.wasm.numThreads = 1
env.backends.onnx.wasm.wasmPaths = {
  wasm: new URL(wasmUrl, self.location.href).href,
  mjs: new URL(moduleUrl, self.location.href).href,
}

const modelId = 'onnx-community/wav2vec2-base-960h-ONNX'
const revision = '729c1a6730fb549c20a1c73a3d3f96f11020225e'
function load() {
  return Promise.all([AutoModelForCTC.from_pretrained(modelId, { dtype: 'q8', device: 'wasm', revision }),
    AutoProcessor.from_pretrained(modelId, { revision })])
}
let resources: ReturnType<typeof load> | undefined
let vocabularyModel: ReturnType<typeof AutoTokenizer.from_pretrained> | undefined
let queue = Promise.resolve()
let cancelledThrough = -1
let active: { id: number; controller: AbortController } | undefined

self.onmessage = ({ data }: MessageEvent<{ id: number; samples: Float32Array; words: string[]; native?: boolean } | { cancelThrough: number }>) => {
  if ('cancelThrough' in data) {
    cancelledThrough = Math.max(cancelledThrough, data.cancelThrough)
    if (active && active.id <= cancelledThrough) active.controller.abort()
    return
  }
  queue = queue.then(async () => {
    if (data.id !== 0 && data.id <= cancelledThrough) return
    try {
      vocabularyModel ??= AutoTokenizer.from_pretrained(modelId, { revision }).catch(error => { vocabularyModel = undefined; throw error })
      if (!data.native) resources ??= load().catch(error => { resources = undefined; throw error })
      const tokenizer = await vocabularyModel
      if (data.id === 0) { if (!data.native) await resources; return }
      if (data.id !== 0 && data.id <= cancelledThrough) return
      const vocabulary = tokenizer.model.tokens_to_ids
      const labels: number[] = []
      const wordOfLabel: number[] = []
      for (const [index, word] of data.words.entries()) {
        const normalized = acousticWord(word)
        if (!normalized) continue
        for (const letter of (labels.length ? '|' : '') + normalized) {
          const token = vocabulary.get(letter)
          if (token === undefined) continue
          labels.push(token)
          wordOfLabel.push(letter === '|' ? -1 : index)
        }
      }
      if (!labels.length) { self.postMessage({ id: data.id, spans: [] }); return }
      let acoustic: Awaited<ReturnType<typeof qwenAlignmentLogits>> | undefined
      if (data.native) {
        active = { id: data.id, controller: new AbortController() }
        try { acoustic = await qwenAlignmentLogits(data.samples, active.controller.signal) }
        catch { if (data.id <= cancelledThrough) return }
        finally { active = undefined }
      }
      if (!acoustic) {
        resources ??= load().catch(error => { resources = undefined; throw error })
        const [model, processor] = await resources
        if (data.id <= cancelledThrough) return
        const inputs = await processor(data.samples)
        const { logits } = await model(inputs)
        const [, frames, width] = logits.dims
        acoustic = { values: logits.data as Float32Array, frames, width }
      }
      const blank = tokenizer.pad_token_id ?? 0
      const spans = forcedWordSpans(acoustic.values, acoustic.frames, acoustic.width, labels, wordOfLabel, data.words.length, blank, data.samples.length / 16000)
      self.postMessage({ id: data.id, spans })
    } catch {
      self.postMessage({ id: data.id, failed: true })
    }
  })
}
