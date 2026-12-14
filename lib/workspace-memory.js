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
 *
 * 旧接口用 recentDays 控制带几天日志，现在改为字节预算（budgetBytes）驱动。
 * 原因（用户原话）：「天数多日志内容可多可少，字数更好体现内容」——
 * 天数是间接指标，字节数才真正对应成本。
 *
 * 取舍顺序：
 *   1. MEMORY.md 优先全文读入 —— 它是最精炼的长期结论，永远不裁
 *   2. 日志从**最新**往回填，装满预算为止
 *   3. 最新的那一篇即使超预算也要带（按预算截断），
 *      因为「读最新的」就是这个功能的全部意义；更早的装不下就丢
 *
 * @returns {{project: string, recent: Array<{date: string, text: string}>, hasAny: boolean, dir: string}}
 */
export async function readWorkspaceMemory(cwd, options = {}) {
  const budgetBytes = Number.isFinite(options.budgetBytes) ? options.budgetBytes : 4000
  // maxDays 只在 wb_recall 主动查历史时作为上限使用；
  // 自动注入不传它，等于不限天数、纯按预算装满。
  const maxDays = Number.isFinite(options.recentDays) ? Math.max(0, options.recentDays) : Infinity
  const result = { project: '', recent: [], hasAny: false, dir: memoryDir(cwd) }
  if (!cwd) return result

  const dir = memoryDir(cwd)
  const projectFile = join(dir, 'MEMORY.md')
  const project = await readTextIfExists(projectFile)
  if (project && project.trim()) {
    result.project = project.trim()
  }

  // 日志预算 = 总预算 - MEMORY.md 已用
  const used = Buffer.byteLength(result.project, 'utf8')
  const remaining = Math.max(0, budgetBytes - used)

  const allLogs = await listDailyLogs(cwd)
  const logs = Number.isFinite(maxDays) ? allLogs.slice(0, maxDays) : allLogs
  await fillRecentLogs(async () => logs, cwd, remaining, result)
  result.hasAny = Boolean(result.project) || result.recent.length > 0
  return result
}

/**
 * 从最新日志往回填，直到预算用完。
 *
 * 抽出成独立函数是为了让同步/异步两份实现共用同一套取舍规则 ——
 * 两份逻辑如果各写一遍，很容易在「最新一篇超预算怎么办」这类边界上分叉。
 *
 * @param {(cwd) => Promise<Array<{date: string, path: string}>>|Array} lister 日志列表函数
 * @param {string} cwd
 * @param {number} budget 日志可用字节
 * @param {object} result 就地写入 result.recent
 * @param {(path: string) => string|null} readText 读文本（同步版传同步读）
 */
async function fillRecentLogs(lister, cwd, budget, result, readText) {
  const logs = await lister(cwd)
  const read = readText ?? (async (p) => readTextIfExists(p))
  let remaining = budget
  let first = true

  for (const log of logs) {
    const text = await read(log.path)
    if (!text || !text.trim()) continue
    const trimmed = text.trim()
    const size = Buffer.byteLength(trimmed, 'utf8') + 40 // 日期标题开销

    if (size <= remaining) {
      remaining -= size
      result.recent.push({ date: log.date, text: trimmed })
      first = false
      continue
    }

    // 第一篇（最新那篇）超预算：截断它也要带上，否则「读最新的」落空
    if (first && remaining > 200) {
      const cut = cutToBytes(trimmed, remaining - 40)
      if (cut) result.recent.push({ date: log.date, text: cut })
    }
    break
  }
}

/**
 * 按 UTF-8 字节数把文本截到不超过 limit，**保留尾部**。
 *
 * 为什么保留尾部：日志是追加写的（appendDailyLog 往文件末尾加），
 * 所以文件越往后越新。预算不够时该丢的是开头那些旧内容，
 * 而不是末尾刚写的。截掉尾部等于「把最新的一条丢了」，与这个功能的目的相反。
 *
 * 从尾部往前累积到预算为止，然后跳到最近一个换行处，
 * 避免把一行切成半句。
 */
function cutToBytes(text, limit) {
  if (limit <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= limit) return text

  // 中文多字节，先按预算估个起始位置再微调，避免逐字扫描大文本
  let start = Math.max(0, text.length - Math.floor(limit * 0.9))
  let slice = text.slice(start)
  while (Buffer.byteLength(slice, 'utf8') > limit && start < text.length) {
    start += Math.max(1, Math.floor((text.length - start) * 0.08))
    slice = text.slice(start)
  }

  // 尽量从换行处起头，别让首行是残句
  const nl = slice.indexOf('\n')
  if (nl >= 0 && nl < slice.length * 0.5) slice = slice.slice(nl + 1)

  return slice.trim()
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

/**
 * 追加一条到项目精炼笔记 MEMORY.md。
 *
 * 这是 `area='project'` 的默认行为 —— **追加**，不是覆盖。
 *
 * 为什么改：原先 `project` 是整体覆盖，模型以为在「补一条笔记」，
 * 实际把整份文件替换掉了。真实事故：一次写入把 2648 字节的笔记
 * 变成 194 字节，只剩刚写的那一条。覆盖写太容易误伤，
 * 所以拆成两个动作，默认走安全的那个。
 */
export async function appendProjectMemory(cwd, text) {
  const dir = memoryDir(cwd)
  const file = join(dir, 'MEMORY.md')
  return withLock(file, async () => {
    await mkdir(dir, { recursive: true })
    const clean = String(text ?? '').trim()
    if (!clean) return file
    const existing = await readTextIfExists(file)
    if (existing === null || !existing.trim()) {
      await writeFileAtomic(file, `${clean}\n`)
    } else {
      // 已有内容就追加到末尾，保留原结构
      await writeFileAtomic(file, `${existing.replace(/\s*$/, '')}\n\n${clean}\n`)
    }
    return file
  })
}

/**
 * 整体重写项目精炼笔记 MEMORY.md。
 *
 * 只有显式要求「整理/重写」时才该走这里。
 * 覆盖前留一份 .bak（writeFileAtomic 已做），并且拒绝明显的内容塌缩 ——
 * 见 guardShrink。
 */
export async function rewriteProjectMemory(cwd, text) {
  const dir = memoryDir(cwd)
  const file = join(dir, 'MEMORY.md')
  return withLock(file, async () => {
    await mkdir(dir, { recursive: true })
    await writeFileAtomic(file, text.trim() ? `${text.trim()}\n` : '')
    return file
  })
}

/** 兼容旧调用名：默认语义改为追加。 */
export const writeProjectMemory = appendProjectMemory

/**
 * 覆盖写保护：新内容比旧内容小太多时拒绝。
 *
 * 「整理重写」允许变短，但不该短到只剩零头 —— 那通常是模型
 * 只看到了局部内容，或把整份笔记当成一条记录处理。
 *
 * 门槛不能设太高：真实笔记 200 字节也有价值（刚起步的项目），
 * 所以只要原文件有实质内容（≥100 字节）就保护。
 *
 * @returns {{ok: boolean, before: number, after: number, reason?: string}}
 */
export async function guardShrink(cwd, next) {
  const file = join(memoryDir(cwd), 'MEMORY.md')
  let before = 0
  try {
    const cur = await readTextIfExists(file)
    before = cur ? Buffer.byteLength(cur.trim(), 'utf8') : 0
  } catch {
    before = 0
  }
  const after = Buffer.byteLength(String(next ?? '').trim(), 'utf8')

  // 原文几乎没有内容时不设限（没什么可丢的）
  if (before < 100) return { ok: true, before, after }
  // 缩到不足原来一半就拒绝
  if (after < before * 0.5) {
    return {
      ok: false,
      before,
      after,
      reason: `新内容只有 ${after} 字节，原文件有 ${before} 字节，缩水超过一半。`
        + '如果确实要精简到这么短，请先备份，或用 /wb-compress-project 走压缩流程。',
    }
  }
  return { ok: true, before, after }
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
 *
 * 与异步版走同一套取舍规则（fillRecentLogs），保证两侧行为不会分叉。
 * 同步版供系统提示词 section 使用 —— 装配是同步求值的，拿不到 await。
 *
 * @returns {{project: string, recent: Array<{date: string, text: string}>, hasAny: boolean, dir: string}}
 */
export function readWorkspaceMemorySync(cwd, options = {}) {
  const budgetBytes = Number.isFinite(options.budgetBytes) ? options.budgetBytes : 4000
  const result = { project: '', recent: [], hasAny: false, dir: memoryDir(cwd) }
  if (!cwd) return result

  const dir = memoryDir(cwd)
  const projectFile = join(dir, 'MEMORY.md')

  const parts = [statKey(projectFile)]
  const logs = listDailyLogsSync(cwd)
  for (const log of logs) parts.push(log.path, statKey(log.path))
  // 缓存键必须含预算：改了设置就得重新算，不能复用旧结果
  const key = `${dir}\u0000${budgetBytes}\u0000${parts.join('|')}`

  const cached = syncCache.get(key)
  if (cached) return cached

  const project = readTextIfExistsSync(projectFile)
  if (project && project.trim()) result.project = project.trim()

  const used = Buffer.byteLength(result.project, 'utf8')
  const remaining = Math.max(0, budgetBytes - used)

  // 同步填充：与 fillRecentLogs 同一规则，只是读文件用同步版
  let left = remaining
  let first = true
  for (const log of logs) {
    const text = readTextIfExistsSync(log.path)
    if (!text || !text.trim()) continue
    const trimmed = text.trim()
    const size = Buffer.byteLength(trimmed, 'utf8') + 40

    if (size <= left) {
      left -= size
      result.recent.push({ date: log.date, text: trimmed })
      first = false
      continue
    }
    // 最新一篇超预算也要带（按预算截断）——「读最新的」是这功能的全部意义
    if (first && left > 200) {
      const cut = cutToBytes(trimmed, left - 40)
      if (cut) result.recent.push({ date: log.date, text: cut })
    }
    break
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
