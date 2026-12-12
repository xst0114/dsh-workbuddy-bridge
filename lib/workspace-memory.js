/**
 * dsh-workbuddy-bridge — 工作区记忆。
 *
 * 位置：<workspace>/.workbuddy/memory/
 *   - YYYY-MM-DD.md  每日日志，只追加
 *   - MEMORY.md      项目精炼笔记
 *
 * 懒创建：只有真的要写入时才建目录，
 * 纯 DSH 用户从不写记忆就不会凭空多出 .workbuddy 文件夹。
 */

import { mkdir, readdir, readFile, rename, stat, writeFile, copyFile } from 'node:fs/promises'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 工作区记忆目录。 */
export function memoryDir(cwd) {
  return join(cwd, '.workbuddy', 'memory')
}

function todayKey(now = new Date()) {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

async function readTextIfExists(file) {
  try {
    return await readFile(file, 'utf8')
  } catch {
    return null
  }
}

/** 列出工作区已有的日志文件（只认 YYYY-MM-DD.md），按日期倒序。 */
export async function listDailyLogs(cwd) {
  const dir = memoryDir(cwd)
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const e of entries) {
    if (!e.isFile()) continue
    const m = /^(\d{4}-\d{2}-\d{2})\.md$/.exec(e.name)
    if (!m) continue
    out.push({ date: m[1], path: join(dir, e.name) })
  }
  out.sort((a, b) => b.date.localeCompare(a.date))
  return out
}

/**
 * 读取工作区记忆，供注入使用。
 * 返回 { project, recent[], hasAny }，任何一步失败都退化为空。
 */
export async function readWorkspaceMemory(cwd, options = {}) {
  const recentDays = Number.isFinite(options.recentDays) ? options.recentDays : 3
  const result = { project: '', recent: [], hasAny: false, dir: memoryDir(cwd) }
  if (!cwd) return result

  const dir = memoryDir(cwd)
  const projectFile = join(dir, 'MEMORY.md')
  const project = await readTextIfExists(projectFile)
  if (project && project.trim()) {
    result.project = project.trim()
  }

  const logs = await listDailyLogs(cwd)
  for (const log of logs.slice(0, Math.max(0, recentDays))) {
    const text = await readTextIfExists(log.path)
    if (text && text.trim()) {
      result.recent.push({ date: log.date, text: text.trim() })
    }
  }
  result.hasAny = Boolean(result.project) || result.recent.length > 0
  return result
}

/** 进程内互斥：同一进程内的并发写串行化。 */
const locks = new Map()

async function withLock(key, fn) {
  const previous = locks.get(key) ?? Promise.resolve()
  let release
  const current = new Promise((resolve) => {
    release = resolve
  })
  locks.set(key, previous.then(() => current))
  try {
    await previous
    return await fn()
  } finally {
    release()
    if (locks.get(key) === current) locks.delete(key)
  }
}

/** 原子覆盖写：临时文件 + rename，并留一份 .bak。 */
async function writeFileAtomic(file, content) {
  await mkdir(join(file, '..'), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmp, content, 'utf8')
  if (existsSync(file)) {
    try {
      await copyFile(file, `${file}.bak`)
    } catch {
      // 备份失败不阻断
    }
  }
  await rename(tmp, file)
}

/** 追加到今天的日志；目录与文件都在此刻才创建。 */
export async function appendDailyLog(cwd, text, now = new Date()) {
  const dir = memoryDir(cwd)
  const file = join(dir, `${todayKey(now)}.md`)
  return withLock(file, async () => {
    await mkdir(dir, { recursive: true })
    const existing = await readTextIfExists(file)
    if (existing === null) {
      await writeFileAtomic(file, `# ${todayKey(now)}\n\n${text.trim()}\n`)
    } else {
      await writeFileAtomic(file, `${existing.replace(/\s*$/, '')}\n\n${text.trim()}\n`)
    }
    return file
  })
}

/** 覆盖项目精炼笔记 MEMORY.md。 */
export async function writeProjectMemory(cwd, text) {
  const dir = memoryDir(cwd)
  const file = join(dir, 'MEMORY.md')
  return withLock(file, async () => {
    await mkdir(dir, { recursive: true })
    await writeFileAtomic(file, text.trim() ? `${text.trim()}\n` : '')
    return file
  })
}

/** 给注入用的摘要：项目笔记全文 + 最近几天日志，超预算时截断。 */
export function buildMemoryContext(memory, budgetBytes = 6000) {
  const parts = []
  if (memory.project) {
    parts.push(`<project_memory>\n${memory.project}\n</project_memory>`)
  }
  if (memory.recent.length > 0) {
    const blocks = memory.recent.map((r) => `### ${r.date}\n${r.text}`)
    parts.push(`<recent_work_log>\n${blocks.join('\n\n')}\n</recent_work_log>`)
  }
  if (parts.length === 0) return ''
  let text = parts.join('\n\n')
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > budgetBytes) {
    // 按字节裁到预算内，尾部标注截断
    let cut = text
    while (Buffer.byteLength(cut, 'utf8') > budgetBytes - 100 && cut.length > 0) {
      cut = cut.slice(0, Math.floor(cut.length * 0.9))
    }
    text = `${cut}\n...[已截断，完整内容见 ${memory.dir}]`
  }
  return text
}

/**
 * 同步版：读取工作区记忆，供系统提示词 section 使用。
 *
 * 为什么必须同步：`systemPrompt.section()` 的 text 在装配提示词时
 * **同步**求值，拿不到 await 的机会。整个装配流程是同步的。
 *
 * 性能：每次装配读一次 MEMORY.md + 最近 N 天日志，都是几 KB 的小文件，
 * 同步读的代价远小于一次网络请求。用 mtime+size 做缓存键，
 * 文件没变就直接复用上次结果，避免同一步里装配多次时重复读盘。
 */
const syncCache = new Map()

function statKey(file) {
  try {
    const st = existsSync(file) ? statSync(file) : null
    if (!st) return null
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return null
  }
}

function readTextIfExistsSync(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

/** 同步列出日志文件，按日期倒序。 */
export function listDailyLogsSync(cwd) {
  const dir = memoryDir(cwd)
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const e of entries) {
    if (!e.isFile()) continue
    const m = /^(\d{4}-\d{2}-\d{2})\.md$/.exec(e.name)
    if (!m) continue
    out.push({ date: m[1], path: join(dir, e.name) })
  }
  out.sort((a, b) => b.date.localeCompare(a.date))
  return out
}

/**
 * 同步读取工作区记忆。
 * @returns {{project: string, recent: Array<{date: string, text: string}>, hasAny: boolean, dir: string}}
 */
export function readWorkspaceMemorySync(cwd, options = {}) {
  const recentDays = Number.isFinite(options.recentDays) ? options.recentDays : 3
  const result = { project: '', recent: [], hasAny: false, dir: memoryDir(cwd) }
  if (!cwd) return result

  const dir = memoryDir(cwd)
  const projectFile = join(dir, 'MEMORY.md')

  const parts = [statKey(projectFile)]
  const logs = listDailyLogsSync(cwd).slice(0, Math.max(0, recentDays))
  for (const log of logs) parts.push(log.path, statKey(log.path))
  const key = `${dir}\u0000${recentDays}\u0000${parts.join('|')}`

  const cached = syncCache.get(key)
  if (cached) return cached

  const project = readTextIfExistsSync(projectFile)
  if (project && project.trim()) result.project = project.trim()

  for (const log of logs) {
    const text = readTextIfExistsSync(log.path)
    if (text && text.trim()) result.recent.push({ date: log.date, text: text.trim() })
  }
  result.hasAny = Boolean(result.project) || result.recent.length > 0

  // 只保留最近若干条，防止无限增长
  if (syncCache.size > 64) syncCache.clear()
  syncCache.set(key, result)
  return result
}

/** 报告工作区记忆现状，供工具与面板使用。 */export async function workspaceStatus(cwd) {
  const dir = memoryDir(cwd)
  const logs = await listDailyLogs(cwd)
  let projectBytes = 0
  try {
    projectBytes = (await stat(join(dir, 'MEMORY.md'))).size
  } catch {
    projectBytes = 0
  }
  let logBytes = 0
  for (const log of logs) {
    try {
      logBytes += (await stat(log.path)).size
    } catch {
      // 忽略
    }
  }
  return {
    dir,
    exists: existsSync(dir),
    projectBytes,
    logCount: logs.length,
    logBytes,
    latestDate: logs[0]?.date ?? null,
  }
}
