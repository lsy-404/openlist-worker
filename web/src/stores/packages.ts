import { markRaw, reactive } from "vue"
import { makeZip } from "client-zip"
import { api, type FsEntry } from "@/api"
import { getToken, retryDelay, sleep } from "@/api/http"
import { t } from "@/i18n"
import { fetchFile, fetchErrorMessage } from "@/previews/fetch"
import { passwordFor, passwordsAround } from "@/stores/passwords"
import { entryDownloadUrl } from "@/utils/links"
import { joinPath } from "@/utils/path"

export type PackageStatus = "running" | "done" | "failed" | "cancelled"
/** `server` streams the zip from the server as a regular browser download; `browser` fetches every file and zips it on this page. */
export type PackageMode = "server" | "browser"
/** Where the finished zip lands: the file picked in the save dialog, or the browser's download list. */
export type PackageDestination = "picked" | "downloads"

export interface PackageItem {
  id: number
  /** Zip file name. */
  name: string
  /** Folder the selection was made in, in URL space. */
  dir: string
  size: number
  loaded: number
  /** Zip-relative path of the file being fetched. */
  current: string
  status: PackageStatus
  mode: PackageMode
  destination: PackageDestination
  error: string
  /** Starts the same package again as a new task; resolves false when the save dialog was dismissed. */
  restart: () => Promise<boolean>
  controller: AbortController
  startedAt: number
  endedAt: number
}

interface ZipFile {
  rel: string
  url: string
  size: number
  modified: Date | undefined
}

interface Collected {
  files: ZipFile[]
  dirs: string[]
}

type SaveTarget = WritableStream<Uint8Array>
type SavePicker = (options: { suggestedName: string; types: { description: string; accept: Record<string, string[]> }[] }) => Promise<{
  name: string
  createWritable(): Promise<SaveTarget>
}>

const LIST_CONCURRENCY = 3
const FETCH_CONCURRENCY = 4
const FETCH_ATTEMPTS = 4
// Bytes of files fetched ahead of the one being written
const AHEAD_LIMIT = 64 * 1024 ** 2
// Without the File System Access API the whole archive is held in memory
const BLOB_LIMIT = 1024 ** 3

export const packages = reactive<{ items: PackageItem[] }>({ items: [] })

let nextId = 1

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err))

function zipFile(dir: string, entry: FsEntry, rel: string): ZipFile {
  const time = Date.parse(entry.modified)
  return { rel, url: entryDownloadUrl(joinPath(dir, entry.name), entry.sign), size: entry.size, modified: Number.isNaN(time) ? undefined : new Date(time) }
}

async function collect(dir: string, entries: FsEntry[], signal: AbortSignal): Promise<Collected> {
  const out: Collected = { files: [], dirs: [] }
  const pending: { path: string; rel: string }[] = []
  const add = (parent: string, rel: string, list: FsEntry[]) => {
    for (const entry of list) {
      const name = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.is_dir) pending.push({ path: joinPath(parent, entry.name), rel: name })
      else out.files.push(zipFile(parent, entry, name))
    }
  }
  add(dir, "", entries)
  const worker = async () => {
    for (let job = pending.pop(); job; job = pending.pop()) {
      const list = await api.fsList(job.path, passwordFor(job.path), { signal }).catch((err) => {
        throw signal.aborted ? err : new Error(t("files.package.listFailed", { path: job.rel, reason: reason(err) }))
      })
      if (!list.content?.length) out.dirs.push(job.rel)
      else add(job.path, job.rel, list.content)
    }
  }
  await Promise.all(Array.from({ length: LIST_CONCURRENCY }, worker))
  return out
}

async function* sources(item: PackageItem, { files, dirs }: Collected, signal: AbortSignal) {
  for (const dir of dirs) yield { name: `${dir}/` }
  const read = readAhead(item, files, signal)
  for (let i = 0; i < files.length; i++) {
    signal.throwIfAborted()
    item.current = files[i].rel
    yield { name: files[i].rel, lastModified: files[i].modified, input: read(i) }
  }
}

interface Ahead {
  chunks: Uint8Array[]
  done: boolean
  error: unknown
}

/**
 * Fetches the next few files at once while the zip takes them in order; bodies of files whose turn
 * has not come are buffered up to AHEAD_LIMIT.
 */
function readAhead(item: PackageItem, files: ZipFile[], signal: AbortSignal): (index: number) => AsyncGenerator<Uint8Array> {
  const slots = new Map<number, Ahead>()
  let head = 0
  let buffered = 0
  let waiters: (() => void)[] = []
  const changed = () => {
    const list = waiters
    waiters = []
    for (const wake of list) wake()
  }
  const wait = () => new Promise<void>((resolve) => waiters.push(resolve))
  signal.addEventListener("abort", changed, { once: true })

  // A dropped connection resumes from the bytes already received instead of failing the whole package
  const load = async (index: number, slot: Ahead) => {
    let received = 0
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetchFile(files[index].url, signal, received)
        if (!res.body) throw new Error("empty response")
        // A server that ignores Range sends the whole file again; skip what is already buffered
        let skip = received > 0 && res.status !== 206 ? received : 0
        const reader = res.body.getReader()
        for (;;) {
          // The file being written still reads with a full buffer, or the later files filling it would stall the zip
          while (buffered >= AHEAD_LIMIT && !(index === head && !slot.chunks.length)) {
            await wait()
            signal.throwIfAborted()
          }
          const { done, value } = await reader.read()
          if (done) break
          let chunk = value
          if (skip) {
            const drop = Math.min(skip, chunk.byteLength)
            skip -= drop
            chunk = chunk.subarray(drop)
            if (!chunk.byteLength) continue
          }
          slot.chunks.push(chunk)
          received += chunk.byteLength
          buffered += chunk.byteLength
          item.loaded += chunk.byteLength
          changed()
        }
        break
      } catch (err) {
        if (!signal.aborted && attempt < FETCH_ATTEMPTS) {
          await sleep(retryDelay(attempt), signal).catch(() => undefined)
          if (!signal.aborted) continue
        }
        slot.error = signal.aborted ? err : new Error(t("files.package.fetchFailed", { path: files[index].rel, reason: fetchErrorMessage(err) }))
        break
      }
    }
    slot.done = true
    changed()
  }

  return async function* (index) {
    head = index
    for (let i = index; i < Math.min(files.length, index + FETCH_CONCURRENCY); i++) {
      if (slots.has(i)) continue
      const slot: Ahead = { chunks: [], done: false, error: null }
      slots.set(i, slot)
      void load(i, slot)
    }
    changed()
    const slot = slots.get(index)!
    for (;;) {
      const chunk = slot.chunks.shift()
      if (chunk) {
        buffered -= chunk.byteLength
        changed()
        yield chunk
      } else if (slot.error) throw slot.error
      else if (slot.done) break
      else await wait()
    }
    slots.delete(index)
  }
}

// Response.blob() would replace the stream's own error with a generic network failure
async function toBlob(stream: ReadableStream<Uint8Array>): Promise<Blob> {
  const parts: Uint8Array[] = []
  const reader = stream.getReader()
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) parts.push(chunk.value)
  return new Blob(parts, { type: "application/zip" })
}

function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = name
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

async function run(item: PackageItem, entries: FsEntry[], target: SaveTarget | null): Promise<void> {
  const { signal } = item.controller
  try {
    const collected = await collect(item.dir, entries, signal)
    item.size = collected.files.reduce((sum, file) => sum + file.size, 0)
    if (!target && item.size > BLOB_LIMIT) throw new Error(t("files.package.tooLarge"))
    const stream = makeZip(sources(item, collected, signal))
    if (target) await stream.pipeTo(target, { signal })
    else saveBlob(await toBlob(stream), item.name)
    item.status = "done"
  } catch (err) {
    item.status = signal.aborted ? "cancelled" : "failed"
    item.error = signal.aborted ? "" : reason(err)
    await target?.abort().catch(() => undefined)
  } finally {
    item.endedAt = Date.now()
  }
}

const MODE_KEY = "package.mode"

export function preferredPackageMode(): PackageMode {
  try {
    return localStorage.getItem(MODE_KEY) === "browser" ? "browser" : "server"
  } catch {
    return "server"
  }
}

function rememberMode(mode: PackageMode): void {
  try {
    localStorage.setItem(MODE_KEY, mode)
  } catch {
    /* storage unavailable */
  }
}

function zipName(baseName: string): string {
  return `${baseName.replace(/[\\/:*?"<>|]/g, "_")}.zip`
}

function track(fields: Pick<PackageItem, "name" | "dir" | "mode" | "destination" | "status" | "restart">): PackageItem {
  const item = reactive<PackageItem>({
    id: nextId++,
    size: 0,
    loaded: 0,
    current: "",
    error: "",
    controller: markRaw(new AbortController()),
    startedAt: Date.now(),
    endedAt: 0,
    ...fields,
  })
  packages.items.push(item)
  return item
}

/**
 * Packs the entries of `dir` (folders recursively) into one zip and resolves once it has started, or false when the save dialog was dismissed.
 * Must run inside the click handler: the save dialog needs the user activation, so nothing may be awaited before it.
 */
export async function startPackage(dir: string, entries: FsEntry[], baseName: string, mode: PackageMode): Promise<boolean> {
  rememberMode(mode)
  const restart = markRaw(() => startPackage(dir, entries, baseName, mode))
  if (mode === "server") {
    submitServerPackage(track({ name: zipName(baseName), dir, mode, destination: "downloads", status: "done", restart }), entries, baseName)
    return true
  }
  const name = zipName(baseName)
  const picker = (window as unknown as { showSaveFilePicker?: SavePicker }).showSaveFilePicker
  let target: SaveTarget | null = null
  let saved = name
  if (picker) {
    try {
      const handle = await picker.call(window, { suggestedName: name, types: [{ description: "ZIP", accept: { "application/zip": [".zip"] } }] })
      saved = handle.name
      target = await handle.createWritable()
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return false
      throw err
    }
  }
  const item = track({ name: saved, dir, mode, destination: target ? "picked" : "downloads", status: "running", restart })
  void run(item, entries, target)
  return true
}

const FRAME_LIFETIME = 60 * 60 * 1000

/**
 * Posts the selection to the server from a hidden frame, so the zip arrives as an ordinary download
 * with the browser's own progress. A download leaves the frame on about:blank; anything that replaces it is an error page,
 * whose text (the server answers errors in plain text) is shown on the task.
 */
function submitServerPackage(item: PackageItem, entries: FsEntry[], baseName: string): void {
  const frame = document.createElement("iframe")
  frame.name = `package-${item.id}-${Date.now().toString(36)}`
  frame.hidden = true
  const form = document.createElement("form")
  form.method = "POST"
  form.action = "/api/fs/package"
  form.target = frame.name
  form.hidden = true
  const fields: Record<string, string> = {
    token: getToken(),
    dir: item.dir,
    names: JSON.stringify(entries.map((entry) => entry.name)),
    name: baseName,
    passwords: JSON.stringify(passwordsAround(item.dir)),
  }
  for (const [key, value] of Object.entries(fields)) {
    const input = document.createElement("input")
    input.type = "hidden"
    input.name = key
    input.value = value
    form.appendChild(input)
  }
  const remove = () => {
    frame.remove()
    form.remove()
  }
  frame.addEventListener("load", () => {
    let loaded = true
    let text = ""
    try {
      loaded = frame.contentWindow?.location.href !== "about:blank"
      text = frame.contentDocument?.body?.textContent?.trim() ?? ""
    } catch {
      /* a cross-origin error page is still an error */
    }
    if (!loaded) return
    item.status = "failed"
    item.error = t("files.package.serverFailed", { reason: text.slice(0, 300) || t("errors.requestFailed") })
    item.endedAt = Date.now()
    remove()
  })
  document.body.append(frame, form)
  form.submit()
  item.endedAt = Date.now()
  // The frame owns the request until the download starts; it is dropped once that has surely happened
  setTimeout(remove, FRAME_LIFETIME)
}

export function cancelPackage(item: PackageItem): void {
  if (item.status === "running") item.controller.abort()
}

export function clearFinishedPackages(): void {
  packages.items = packages.items.filter((item) => item.status === "running")
}
