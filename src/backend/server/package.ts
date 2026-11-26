import type { Context } from "hono"
import { makeZip, predictLength } from "client-zip"
import { getTrustedHosts } from "../pkg/http"
import { safeProxyFetch } from "./raw"

/**
 * 服务器打包下载：POST /api/fs/package（表单提交，浏览器按普通下载处理，进入下载列表）。
 *
 * 列目录与取文件都通过 `dispatch` 在本进程内重放 /api/fs/list 与 /d、/sd 请求，
 * 携带与浏览器相同的 token 和目录密码，因此权限、密码、隐藏与签名规则与网页端逐项下载完全一致。
 */

type Dispatch = (req: Request, c: Context) => Promise<Response>

interface ListEntry {
  name: string
  size: number
  is_dir: boolean
  modified: string
  sign?: string
}

interface ZipFile {
  rel: string
  url: string
  size: number
  modified: Date | undefined
}

const LIST_CONCURRENCY = 3
// 同时打开的文件数；只为小文件提前建立连接，大文件按顺序读取，避免上游连接长时间空闲
const OPEN_AHEAD = 4
const AHEAD_BYTES = 4 * 1024 ** 2
const MAX_REDIRECTS = 5
const FETCH_ATTEMPTS = 4

class PackageError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

const splitPath = (path: string) => path.split("/").filter(Boolean)
const joinPath = (...parts: string[]) => "/" + splitPath(parts.join("/")).join("/")
const encodePath = (path: string) => "/" + splitPath(path).map((s) => encodeURIComponent(s).replace(/%40/g, "@")).join("/")
const isSharePath = (path: string) => path === "/@s" || path.startsWith("/@s/")

function passwordFor(passwords: Record<string, string>, path: string): string {
  let current = joinPath(path)
  for (;;) {
    if (passwords[current]) return passwords[current]
    if (current === "/") return ""
    current = current.slice(0, current.lastIndexOf("/")) || "/"
  }
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    throw new PackageError("malformed request", 400)
  }
}

function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_")
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase())
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

export function createPackageHandler(dispatch: Dispatch) {
  return async (c: Context): Promise<Response> => {
    try {
      return await handle(c, dispatch)
    } catch (err) {
      const status = err instanceof PackageError ? err.status : 502
      const message = err instanceof Error ? err.message : String(err)
      // 纯文本便于前端从隐藏 iframe 里读出原因（JSON 可能被浏览器的 JSON 查看器改写）
      return c.text(message || `HTTP ${status}`, status as 400, { "Cache-Control": "no-store" })
    }
  }
}

async function handle(c: Context, dispatch: Dispatch): Promise<Response> {
  const form = await c.req.parseBody().catch(() => {
    throw new PackageError("request body unavailable, please retry", 503)
  })
  const token = typeof form.token === "string" ? form.token : ""
  const dir = joinPath(typeof form.dir === "string" ? form.dir : "/")
  const names = parseJson<unknown>(form.names, [])
  const passwords = parseJson<Record<string, string>>(form.passwords, {})
  const baseName = (typeof form.name === "string" && form.name.trim()) || "download"
  if (!Array.isArray(names) || !names.length || names.some((n) => typeof n !== "string" || !n || n.includes("/"))) {
    throw new PackageError("nothing to package", 400)
  }

  const origin = new URL(c.req.url).origin
  const signal = c.req.raw.signal
  // 内部请求带上原始客户端 IP，限流与流量统计仍按真实用户计
  const client: Record<string, string> = {}
  for (const name of ["CF-Connecting-IP", "x-real-ip", "x-forwarded-for"]) {
    const value = c.req.header(name)
    if (value) client[name] = value
  }
  const auth: Record<string, string> = token ? { ...client, Authorization: token } : client
  const trustedHosts = getTrustedHosts(undefined, c.env)

  const dispatchTo = (path: string, headers: Record<string, string>, init: RequestInit = {}) =>
    dispatch(new Request(origin + path, { ...init, headers: { ...headers, ...(init.headers as Record<string, string>) } }), c)
  // 列目录与 /api/me 需要 token；下载链接和浏览器一样不带 token，只靠签名或分享密码
  const internal = (path: string, init: RequestInit = {}) => dispatchTo(path, auth, init)
  const download = (path: string, init: RequestInit = {}) => dispatchTo(path, client, init)

  const list = async (path: string): Promise<ListEntry[]> => {
    for (let attempt = 1; ; attempt++) {
      const res = await internal("/api/fs/list", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path, password: passwordFor(passwords, path), page: 1, per_page: 0 }),
      })
      const body = (await res.json().catch(() => null)) as { code?: number; message?: string; data?: { content?: ListEntry[] | null } } | null
      if (body?.code === 200) return body.data?.content ?? []
      const denied = body?.code === 401 || body?.code === 403 || body?.code === 404
      if (denied || attempt >= FETCH_ATTEMPTS || signal.aborted) {
        throw new PackageError(`cannot list ${path}: ${body?.message || res.status}`, denied ? body!.code! : 502)
      }
      await new Promise((resolve) => setTimeout(resolve, 500 * 3 ** (attempt - 1)))
    }
  }

  let basePath = "/"
  if (!isSharePath(dir)) {
    const me = (await internal("/api/me").then((r) => r.json()).catch(() => null)) as { code?: number; data?: { base_path?: string } } | null
    if (me?.code === 200 && me.data?.base_path) basePath = me.data.base_path
  }

  const downloadUrl = (path: string, sign: string | undefined) => {
    if (isSharePath(path)) {
      const root = "/" + splitPath(path).slice(0, 2).join("/")
      const pwd = passwordFor(passwords, root)
      const url = "/sd" + encodePath("/" + splitPath(path).slice(1).join("/"))
      return pwd ? `${url}?pwd=${encodeURIComponent(pwd)}` : url
    }
    const url = "/d" + encodePath(joinPath(basePath, path))
    return sign ? `${url}?sign=${encodeURIComponent(sign)}` : url
  }

  // 列出选中项并递归展开文件夹；任何列目录失败都在响应开始前以 JSON 报错
  const files: ZipFile[] = []
  const emptyDirs: string[] = []
  const pending: { path: string; rel: string }[] = []
  const add = (parent: string, rel: string, entries: ListEntry[]) => {
    for (const entry of entries) {
      const name = rel ? `${rel}/${entry.name}` : entry.name
      const path = joinPath(parent, entry.name)
      if (entry.is_dir) pending.push({ path, rel: name })
      else {
        const time = Date.parse(entry.modified)
        files.push({ rel: name, url: downloadUrl(path, entry.sign), size: Number(entry.size) || 0, modified: Number.isNaN(time) ? undefined : new Date(time) })
      }
    }
  }
  const wanted = new Set(names as string[])
  const top = (await list(dir)).filter((entry) => wanted.has(entry.name))
  if (!top.length) throw new PackageError("selected items no longer exist", 404)
  add(dir, "", top)
  const worker = async () => {
    for (let job = pending.pop(); job; job = pending.pop()) {
      signal.throwIfAborted()
      const entries = await list(job.path)
      if (!entries.length) emptyDirs.push(job.rel)
      else add(job.path, job.rel, entries)
    }
  }
  await Promise.all(Array.from({ length: LIST_CONCURRENCY }, worker))

  const fetchOnce = async (file: ZipFile, offset: number): Promise<Response> => {
    const range: Record<string, string> = offset > 0 ? { Range: `bytes=${offset}-` } : {}
    let res = await download(file.url, { signal, headers: range })
    for (let hop = 0; res.status >= 300 && res.status < 400; hop++) {
      const location = res.headers.get("Location")
      if (!location || hop >= MAX_REDIRECTS) break
      const next = new URL(location, origin + file.url)
      if (next.origin === origin) res = await download(next.pathname + next.search, { signal, headers: range })
      else {
        // 存储外链逐跳做 SSRF 校验，防止经重定向读到内网地址后写进压缩包
        res = await safeProxyFetch(next.toString(), range, trustedHosts)
        break
      }
    }
    if (res.ok && !res.body) return new Response(new Uint8Array(0), { status: 200 })
    if (!res.ok || !res.body) {
      void res.body?.cancel()
      const err = new Error(`cannot download ${file.rel}: HTTP ${res.status}`)
      ;(err as Error & { transient?: boolean }).transient = res.status === 429 || res.status >= 500
      throw err
    }
    return res
  }

  // 偶发的网络错误、429 与 5xx 退避重试；4xx 是确定的拒绝，直接失败
  const open = async (file: ZipFile, offset = 0): Promise<Response> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fetchOnce(file, offset)
      } catch (err) {
        const transient = (err as { transient?: boolean }).transient !== false
        if (signal.aborted || !transient || attempt >= FETCH_ATTEMPTS) throw err
        await new Promise((resolve) => setTimeout(resolve, 500 * 3 ** (attempt - 1)))
      }
    }
  }

  // 大小为 0 通常表示存储没有报告大小，此时不声明 Content-Length，避免实际字节与声明不符
  const sized = files.every((file) => file.size > 0)
  const folders = emptyDirs.map((rel) => ({ name: `${rel}/` }))
  const length = sized ? predictLength([...folders, ...files.map((file) => ({ name: file.rel, size: file.size }))]) : undefined

  const opened = new Map<number, Promise<Response>>()
  // client-zip 取消时不会结束正在读取的文件流，这里自己记住并在取消时释放
  let active: { res: Response; reader?: ReadableStreamDefaultReader<Uint8Array> } | undefined
  const start = (index: number) => {
    if (opened.has(index) || index >= files.length) return
    const res = open(files[index])
    res.catch(() => undefined)
    opened.set(index, res)
  }

  // 读到一半断开时用 Range 从已收到的字节处续传；上游不支持 Range 时跳过重复部分
  async function* body(file: ZipFile, first: Response): AsyncGenerator<Uint8Array> {
    let count = 0
    let res = first
    for (let attempt = 1; ; attempt++) {
      let skip = count > 0 && res.status !== 206 ? count : 0
      let finished = false
      const reader = res.body!.getReader()
      active = { res, reader }
      try {
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
          let value = chunk.value
          if (skip) {
            const drop = Math.min(skip, value.byteLength)
            skip -= drop
            value = value.subarray(drop)
            if (!value.byteLength) continue
          }
          count += value.byteLength
          yield value
        }
        finished = true
      } catch (err) {
        if (signal.aborted || attempt >= FETCH_ATTEMPTS) throw err
      } finally {
        if (!finished) void reader.cancel().catch(() => undefined)
      }
      if (finished) break
      await new Promise((resolve) => setTimeout(resolve, 500 * 3 ** (attempt - 1)))
      res = await open(file, count)
    }
    if (sized && count !== file.size) throw new Error(`size of ${file.rel} changed: expected ${file.size} bytes, got ${count}`)
  }

  async function* sources() {
    yield* folders
    for (let i = 0; i < files.length; i++) {
      start(i)
      // 当前文件本身已经很大时不再提前打开后面的文件，免得它们的连接空闲到超时
      let ahead = files[i].size
      for (let j = i + 1; j < Math.min(files.length, i + OPEN_AHEAD); j++) {
        ahead += files[j].size
        if (ahead > AHEAD_BYTES) break
        start(j)
      }
      const res = await opened.get(i)!
      opened.delete(i)
      active = { res }
      yield { name: files[i].rel, lastModified: files[i].modified, size: files[i].size, input: body(files[i], res) }
    }
  }

  const discard = () => {
    for (const res of opened.values()) void res.then((r) => r.body?.cancel()).catch(() => undefined)
    opened.clear()
    if (active?.reader) void active.reader.cancel().catch(() => undefined)
    else void active?.res.body?.cancel().catch(() => undefined)
    active = undefined
  }
  const zip = makeZip(sources()).getReader()
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await zip.read()
        if (done) controller.close()
        else controller.enqueue(value)
      } catch (err) {
        discard()
        controller.error(err)
      }
    },
    cancel(reason) {
      discard()
      return zip.cancel(reason)
    },
  })

  const headers: Record<string, string> = {
    "Content-Type": "application/zip",
    "Content-Disposition": contentDisposition(`${baseName.replace(/[\\/:*?"<>|]/g, "_")}.zip`),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  }
  if (length === undefined) return new Response(stream, { headers })
  // Workers 会忽略流式响应上手写的 Content-Length，只认 FixedLengthStream
  const Fixed = (globalThis as { FixedLengthStream?: new (length: number | bigint) => TransformStream<Uint8Array, Uint8Array> }).FixedLengthStream
  if (!Fixed) return new Response(stream, { headers: { ...headers, "Content-Length": String(length) } })
  const fixed = new Fixed(length)
  void stream.pipeTo(fixed.writable).catch(() => undefined)
  return new Response(fixed.readable, { headers })
}
