import { readPdfOutline } from './pdfOutline'
import { looksLikeHeading } from './chapters'
import { getDocument, GlobalWorkerOptions, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs'
import type { PDFPageProxy } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'

GlobalWorkerOptions.workerSrc = workerUrl

export async function loadPdf(file: Blob) {
  const task = getDocument({ data: new Uint8Array(await file.arrayBuffer()) })
  try {
    return { pdf: await task.promise, close: () => task.destroy() }
  } catch (error) {
    await task.destroy()
    throw error
  }
}

export async function pdfText(file: Blob, progress: (status: string) => void,
  inspect?: (page: PDFPageProxy, text: string) => Promise<void>) {
  const { pdf, close } = await loadPdf(file)
  try {
    const pages: string[] = []
    let inContents = false
    for (let index = 1; index <= pdf.numPages; index++) {
      const page = await pdf.getPage(index)
      const paragraphs: string[] = []
      const { items } = await page.getTextContent()
      const lines: { text: string; x: number; y: number; height: number }[] = []
      let line: typeof lines[number] | undefined
      for (const item of items) {
        if (!('str' in item)) continue
        const [, , , scale, x, y] = item.transform
        const height = Math.max(1, item.height || Math.abs(scale))
        if (!line || Math.abs(y - line.y) > Math.max(2, height * .45)) {
          line = { text: '', x, y, height }
          lines.push(line)
        }
        if (item.str) line.text += item.str + ' '
        if (item.hasEOL) line = undefined
      }
      const readable = lines.map(line => ({ ...line, text: line.text.replace(/\s+/g, ' ').trim() }))
        .filter(line => line.text && !/^\d{1,4}$/.test(line.text))
      const contentsHeading = readable.some(line => /^(?:table of |detailed )?contents:?$/i.test(line.text))
      const contentsRows = readable.filter(line => /^(?:chapter|part|book)\s+\d+\s*[:.\-–—]|(?:\.{2,}|…)\s*\d+$/i.test(line.text)).length
      if (contentsHeading || contentsRows >= 3 || (inContents && contentsRows && readable.length <= contentsRows * 3)) {
        inContents = true
        // Preserve the original lines for the in-book contents view.
        paragraphs.push(readable.map(line => line.text).join('\n'))
      } else {
        inContents = false
        let pending = ''
        let last: typeof lines[number] | undefined
        const flush = () => {
          if (pending) paragraphs.push(pending)
          pending = ''
        }
        const left = Math.min(...readable.map(line => line.x))
        for (const row of readable) {
          if (looksLikeHeading(row.text)) {
            flush()
            paragraphs.push(row.text)
          } else {
            if (last && (last.y - row.y > Math.max(last.height, row.height) * 1.85 ||
              (row.x - left > row.height * .9 && last.x - left < row.height * .7))) flush()
            pending = pending.endsWith('-') && /^\p{Ll}/u.test(row.text)
              ? pending.slice(0, -1) + row.text : pending ? pending + ' ' + row.text : row.text
          }
          last = row
        }
        flush()
      }
      pages.push(paragraphs.join('\n\n'))
      if (inspect) await inspect(page, pages.at(-1)!)
      page.cleanup()
      if (index % 10 === 0 || index === pdf.numPages) progress(`Reading PDF page ${index} of ${pdf.numPages}…`)
    }
    return { pages, outline: await readPdfOutline(pdf).catch(() => []) }
  } finally {
    await close()
  }
}

export async function pageIllustrations(page: PDFPageProxy, signal: AbortSignal) {
  const { fnArray, argsArray } = await page.getOperatorList()
  const base = page.getViewport({ scale: 1 })
  const boxes: { x: number; y: number; width: number; height: number }[] = []
  let matrix = new DOMMatrix()
  const stack: DOMMatrix[] = []
  function transform(values: number[] | undefined) {
    if (values?.length === 6 && values.every(Number.isFinite)) matrix = matrix.multiply(new DOMMatrix([...values]))
  }
  function record(position: DOMMatrix) {
    const corners = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => {
      const point = position.transformPoint({ x, y })
      return base.convertToViewportPoint(point.x, point.y)
    })
    const x = Math.max(0, Math.min(...corners.map(point => point[0])))
    const y = Math.max(0, Math.min(...corners.map(point => point[1])))
    const width = Math.min(base.width, Math.max(...corners.map(point => point[0]))) - x
    const height = Math.min(base.height, Math.max(...corners.map(point => point[1]))) - y
    if (width < 32 || height < 32 || width * height < base.width * base.height * .006) return
    if (!boxes.some(box => Math.abs(x - box.x) + Math.abs(y - box.y) + Math.abs(width - box.width) + Math.abs(height - box.height) < 2))
      boxes.push({ x, y, width, height })
  }
  for (const [i, opcode] of fnArray.entries()) {
    const args = argsArray[i]
    if (opcode === OPS.save || opcode === OPS.paintFormXObjectBegin) {
      stack.push(matrix)
      if (opcode === OPS.paintFormXObjectBegin) transform(args?.[0])
    } else if (opcode === OPS.restore || opcode === OPS.paintFormXObjectEnd) matrix = stack.pop() ?? matrix
    else if (opcode === OPS.transform) transform(args)
    else if (opcode === OPS.paintImageXObject || opcode === OPS.paintInlineImageXObject) record(matrix)
  }
  const illustrations: Blob[] = []
  for (const box of boxes.sort((a, b) => a.y - b.y || a.x - b.x)) {
    signal.throwIfAborted()
    const scale = Math.min(2, 1000 / Math.max(box.width, box.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.ceil(box.width * scale)
    canvas.height = Math.ceil(box.height * scale)
    const render = page.render({ canvas, viewport: page.getViewport({ scale }),
      transform: [1, 0, 0, 1, -box.x * scale, -box.y * scale] })
    const cancel = () => render.cancel()
    signal.addEventListener('abort', cancel, { once: true })
    try {
      await render.promise
      const image = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/webp', .85))
      if (image) illustrations.push(image)
    } finally {
      signal.removeEventListener('abort', cancel)
      canvas.width = 0
      canvas.height = 0
    }
  }
  return illustrations
}

export async function pdfOutline(file: Blob) {
  const { pdf, close } = await loadPdf(file)
  try { return await readPdfOutline(pdf) }
  finally { await close() }
}
