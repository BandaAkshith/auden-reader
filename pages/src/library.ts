import { profile } from './accounts'
import type { NarrationBatch, Position } from './playbackClips'
import type { TimedWord } from './wordTiming'

export type Format = 'PDF' | 'EPUB' | 'DOCX' | 'TXT'

export type OutlineEntry = { title: string; sourcePage: number; depth: number; index?: number }

export type Book = {
  id: string
  title: string
  format: Format
  wordCount: number
  passageCount: number
  addedAt: number
  openedAt?: number
  cursor: number
  cursorOffset?: number
  bookmarks: number[]
  headings?: number[]
  outline?: OutlineEntry[]
  notes: { id: string; cursor: number; body: string }[]
}

export type ImportedBook = { book: Book; passages: string[]; original?: Blob }
export type PdfIllustration = { page: number; at: number; after?: boolean; image: Blob }
export type PreparedClip = { clip: NarrationBatch; rate: number; pcm: Int16Array; words: TimedWord[] }
export type NarrationProgress = { next: Position; count: number; complete: boolean }

let database: Promise<IDBDatabase> | undefined

function openLibrary() {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(profile ? `auden-pages-library:${profile.id}` : 'auden-pages-library', 2)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains('books')) {
        db.createObjectStore('books', { keyPath: 'id' })
        db.createObjectStore('texts')
        db.createObjectStore('originals')
      }
      db.createObjectStore('illustrations')
      db.createObjectStore('narration')
    }
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => { db.close(); database = undefined }
      resolve(db)
    }
    request.onerror = () => reject(request.error)
  }).catch(error => { database = undefined; throw error })
  return database!
}

function result<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function committed(transaction: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error)
  })
}

export async function listBooks(): Promise<Book[]> {
  const db = await openLibrary()
  return result(db.transaction('books').objectStore('books').getAll())
}

export async function readPassages(id: string): Promise<string[] | undefined> {
  const db = await openLibrary()
  return result(db.transaction('texts').objectStore('texts').get(id))
}

export async function readOriginal(id: string): Promise<Blob | undefined> {
  const db = await openLibrary()
  return result(db.transaction('originals').objectStore('originals').get(id))
}

export async function storeBooks(entries: ImportedBook[], skipExisting = false) {
  const db = await openLibrary()
  const transaction = db.transaction(['books', 'texts', 'originals'], 'readwrite')
  const done = committed(transaction)
  const books = transaction.objectStore('books')
  const added: Book[] = []

  for (const { book, passages, original } of entries) {
    const insert = () => {
      books.add(book)
      transaction.objectStore('texts').add(passages, book.id)
      if (original) transaction.objectStore('originals').add(original, book.id)
      added.push(book)
    }
    if (skipExisting) {
      const existing = books.getKey(book.id)
      existing.onsuccess = () => { if (existing.result === undefined) insert() }
    } else insert()
  }
  await done
  return added
}

export function storeBook(entry: ImportedBook) {
  return storeBooks([entry])
}

export async function updateBook(id: string, patch: Partial<Pick<Book, 'cursor' | 'cursorOffset' | 'openedAt' | 'bookmarks' | 'notes'>>) {
  const db = await openLibrary()
  const transaction = db.transaction('books', 'readwrite')
  const done = committed(transaction)
  const store = transaction.objectStore('books')
  const request = store.get(id)
  request.onsuccess = () => {
    const book = request.result as Book | undefined
    if (book) store.put({ ...book, ...patch })
  }
  return done
}

export async function removeBook(id: string) {
  const db = await openLibrary()
  const stores = ['books', 'texts', 'originals', 'illustrations', 'narration']
  const transaction = db.transaction(stores, 'readwrite')
  const done = committed(transaction)
  for (const store of stores) {
    transaction.objectStore(store).delete(store === 'narration' ? IDBKeyRange.bound([id], [id, []], false, true) : id)
  }
  return done
}

export async function readIllustrations(id: string): Promise<PdfIllustration[] | undefined> {
  const db = await openLibrary()
  return result(db.transaction('illustrations').objectStore('illustrations').get(id))
}

export async function saveIllustrations(id: string, images: PdfIllustration[]) {
  const db = await openLibrary()
  const tx = db.transaction('illustrations', 'readwrite')
  tx.objectStore('illustrations').put(images, id)
  return committed(tx)
}

const narrationVersion = 1
const narrationPrefix = (id: string, voice: string) => [id, narrationVersion, voice]
const narrationKey = (id: string, voice: string, point: Position) => [...narrationPrefix(id, voice), point.index, point.offset]
const progressKey = (id: string, voice: string) => narrationKey(id, voice, { index: -1, offset: 0 })

export async function readNarrationProgress(id: string, voice: string): Promise<NarrationProgress | undefined> {
  const db = await openLibrary()
  return result(db.transaction('narration').objectStore('narration').get(progressKey(id, voice)))
}

export async function savePreparedClip(id: string, voice: string, clip: PreparedClip, progress: NarrationProgress) {
  const db = await openLibrary()
  const tx = db.transaction('narration', 'readwrite')
  const store = tx.objectStore('narration')
  store.put(clip, narrationKey(id, voice, clip.clip.point))
  const key = progressKey(id, voice)
  const previous = store.get(key)
  previous.onsuccess = () => {
    if ((previous.result?.count ?? 0) < progress.count) store.put(progress, key)
  }
  return committed(tx)
}

export async function readPreparedClip(id: string, voice: string, point: Position): Promise<PreparedClip | undefined> {
  const db = await openLibrary()
  return result(db.transaction('narration').objectStore('narration').get(narrationKey(id, voice, point)))
}

export async function findPreparedClip(id: string, voice: string, point: Position): Promise<PreparedClip | undefined> {
  const db = await openLibrary()
  const store = db.transaction('narration').objectStore('narration')
  const range = IDBKeyRange.bound([...narrationPrefix(id, voice), 0], narrationKey(id, voice, point))
  return (await result(store.openCursor(range, 'prev')))?.value
}
