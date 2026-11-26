#!/usr/bin/env node
/**
 * 把当前检出（后端 + web/ 前端）部署到一个已在运行的 Cloudflare Worker，沿用它线上的绑定与变量。
 *
 * 仓库里的 wrangler.jsonc 是公开模板（KV、DB_DRIVER=auto、DB_FORMAT=map），直接拿它部署私有实例
 * 会把线上的 D1 / 变量换掉。本脚本读取线上当前版本的绑定，叠加到模板的代码与资源配置上，
 * 先上传新版本、再切 100% 流量；部署失败时线上版本保持不变。Secret 由平台按名保留，无需处理。
 *
 * 用法：
 *   CLOUDFLARE_ACCOUNT_ID=<账户 ID> node scripts/deploy-private.mjs <worker 名称> [--message "说明"] [--skip-build]
 */
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import JSON5 from "json5"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const TEMP_CONFIG = path.join(ROOT, "wrangler.private.jsonc")

const args = process.argv.slice(2)
const flag = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args.splice(i, 2)[1] : undefined
}
const skipBuild = args.includes("--skip-build")
if (skipBuild) args.splice(args.indexOf("--skip-build"), 1)
const message = flag("--message")
const name = args[0]
if (!name || name.startsWith("-")) {
  console.error("用法：CLOUDFLARE_ACCOUNT_ID=<账户 ID> node scripts/deploy-private.mjs <worker 名称> [--message \"说明\"] [--skip-build]")
  process.exit(1)
}

function run(cmd, cmdArgs, { capture = false, cwd = ROOT } = {}) {
  if (!capture) console.log(`\n$ ${cmd} ${cmdArgs.join(" ")}`)
  return execFileSync(cmd, cmdArgs, { cwd, stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit", encoding: "utf8" })
}

const wrangler = (cmdArgs, opts) => run("pnpm", ["exec", "wrangler", ...cmdArgs], opts)

// 线上绑定 → wrangler 配置字段；遇到未识别的类型直接中止，避免部署时悄悄丢掉绑定
function bindingsToConfig(bindings) {
  const config = { vars: {}, d1_databases: [], kv_namespaces: [], r2_buckets: [], services: [], durable_objects: { bindings: [] } }
  for (const b of bindings) {
    switch (b.type) {
      case "plain_text":
        config.vars[b.name] = b.text
        break
      case "json":
        config.vars[b.name] = b.json
        break
      case "d1":
        config.d1_databases.push({ binding: b.name, database_id: b.database_id ?? b.id })
        break
      case "kv_namespace":
        config.kv_namespaces.push({ binding: b.name, id: b.namespace_id })
        break
      case "r2_bucket":
        config.r2_buckets.push({ binding: b.name, bucket_name: b.bucket_name, ...(b.jurisdiction ? { jurisdiction: b.jurisdiction } : {}) })
        break
      case "service":
        config.services.push({ binding: b.name, service: b.service, ...(b.environment ? { environment: b.environment } : {}) })
        break
      case "durable_object_namespace":
        config.durable_objects.bindings.push({ name: b.name, class_name: b.class_name, ...(b.script_name ? { script_name: b.script_name } : {}) })
        break
      case "secret_text":
      case "assets":
        break
      default:
        throw new Error(`线上绑定 ${b.name} 的类型 ${b.type} 未被本脚本支持，已中止以免丢失该绑定`)
    }
  }
  for (const key of ["d1_databases", "kv_namespaces", "r2_buckets", "services"]) if (!config[key].length) delete config[key]
  if (!config.durable_objects.bindings.length) delete config.durable_objects
  return config
}

function main() {
  if (!process.env.CLOUDFLARE_ACCOUNT_ID) console.warn("[提示] 未设置 CLOUDFLARE_ACCOUNT_ID；登录账号下有多个账户时 wrangler 会拒绝执行。")

  const status = JSON.parse(wrangler(["deployments", "status", "--name", name, "--json"], { capture: true }))
  const live = status.versions?.length === 1 ? status.versions[0] : null
  if (!live || live.percentage !== 100) throw new Error(`${name} 当前不是单一版本 100% 流量（${JSON.stringify(status.versions)}），请先处理灰度再部署`)
  const view = JSON.parse(wrangler(["versions", "view", live.version_id, "--name", name, "--json"], { capture: true }))
  const bindings = (view.resources ?? view).bindings ?? []
  console.log(`[线上] ${name} 当前版本 ${live.version_id}，绑定：${bindings.map((b) => `${b.name}(${b.type})`).join(", ")}`)

  if (!skipBuild) {
    run("pnpm", ["--dir", "web", "install", "--ignore-workspace", "--frozen-lockfile"])
    run("pnpm", ["--dir", "web", "run", "build"])
  }

  const template = JSON5.parse(fs.readFileSync(path.join(ROOT, "wrangler.jsonc"), "utf8"))
  for (const key of ["vars", "d1_databases", "kv_namespaces", "r2_buckets", "services", "durable_objects", "routes", "route"]) delete template[key]
  const config = { ...template, name, ...bindingsToConfig(bindings) }
  fs.writeFileSync(TEMP_CONFIG, JSON.stringify(config, null, 2))

  const commit = run("git", ["rev-parse", "--short", "HEAD"], { capture: true }).trim()
  const dirty = run("git", ["status", "--porcelain", "--untracked-files=no"], { capture: true }).trim() ? "-dirty" : ""
  const note = message || run("git", ["log", "-1", "--format=%s"], { capture: true }).trim()
  try {
    const output = wrangler(["versions", "upload", "-c", TEMP_CONFIG, "--tag", `${commit}${dirty}`, "--message", note], { capture: true })
    process.stdout.write(output)
    const version = output.match(/Worker Version ID:\s*([0-9a-f-]{36})/)?.[1]
    if (!version) throw new Error("没有从 wrangler 输出中读到新版本 ID")
    wrangler(["versions", "deploy", `${version}@100%`, "--name", name, "--message", note, "--yes"])
    console.log(`\n[完成] ${name} 已切到版本 ${version}（${commit}${dirty}）。回滚：pnpm exec wrangler rollback ${live.version_id} --name ${name}`)
  } finally {
    fs.rmSync(TEMP_CONFIG, { force: true })
  }
}

try {
  main()
} catch (err) {
  console.error(`\n[失败] ${err instanceof Error ? err.message : err}`)
  process.exit(1)
}
