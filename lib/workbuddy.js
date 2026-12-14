/**
 * dsh-workbuddy-bridge — WorkBuddy 目录解析。
 *
 * 设计铁律（面向分发，不针对任何特定机器）：
 *   1. 所有路径都由调用方传入，本模块不读任何硬编码目录。
 *   2. 找不到就返回 null / 空数组，从不抛错，也不"猜一个试试"。
 *   3. 只按白名单读取已知文件，绝不遍历无关目录。
 *
 * 已知结构（实测 + 官方文档）：
 *   <root>/user-<UUID>-personal/{SOUL,USER,IDENTITY,MEMORY}.md
 *   <root>/agent-cli-prompt-vars/<UUID>.prompt-vars.json
 *   <root>/skills/<name>/SKILL.md
 *   <workspace>/.workbuddy/memory/{YYYY-MM-DD.md, MEMORY.md}
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** 只在这些文件名里找，其余一概不碰。 */
const IDENTITY_FILES = ['SOUL.md', 'USER.md', 'IDENTITY.md', 'MEMORY.md']

/** 判断是否是 WorkBuddy 数据目录：至少命中一个已知成员。 */
export async function looksLikeWorkBuddyRoot(dir) {
  if (!dir) return false
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.some(
      (e) =>
        (e.isDirectory() && /^user-.*-personal$/i.test(e.name)) ||
        (e.isFile() && /\.prompt-vars\.json$/i.test(e.name)) ||
        (e.isDirectory() && e.name === 'skills') ||
        (e.isFile() && e.name === 'MEMORY.md'),
    )
  } catch {
    return false
  }
}

export async function readTextIfExists(file) {
  try {
    return await readFile(file, 'utf8')
  } catch {
    return null
  }
}

/**
 * 选出"真正在用"的账号目录。
 * 同一台机器可能有多个 user-*-personal，其中一些是空的；
 * 取 MEMORY.md 最大且最新的那个，全空则取第一个。
 */
export async function findAccountDir(root) {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return null
  }
  const candidates = []
  for (const e of entries) {
    if (!e.isDirectory() || !/^user-.*-personal$/i.test(e.name)) continue
    const dir = join(root, e.name)
    const memFile = join(dir, 'MEMORY.md')
    let size = 0
    let mtime = 0
    try {
      const st = await stat(memFile)
      size = st.size
      mtime = st.mtimeMs
    } catch {
      // 没有 MEMORY.md 也算候选，只是权重最低
    }
    candidates.push({ dir, name: e.name, size, mtime })
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => b.size - a.size || b.mtime - a.mtime)
  return candidates[0].dir
}

/** 解析 Markdown 里的 YAML frontmatter（只取简单 key: value，够用即可）。 */
export function parseFrontmatter(text) {
  if (!text || !text.startsWith('---')) return { data: {}, body: text ?? '' }
  const end = text.indexOf('\n---', 3)
  if (end === -1) return { data: {}, body: text }
  const raw = text.slice(3, end)
  const body = text.slice(end + 4).replace(/^\r?\n/, '')
  const data = {}
  for (const line of raw.split(/\r?\n/)) {
    const m = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line)
    if (!m) continue
    let value = m[2].trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    data[m[1]] = value
  }
  return { data, body }
}

/**
 * 判断文件是否还是 WorkBuddy 预置的空白模板。
 *
 * 难点：模板正文里也有 **加粗句**（如 "Be genuinely helpful..."），
 * 它们不是填写字段。所以不能简单地"见到加粗就当事填了"。
 *
 * 可靠判据（按优先级）：
 *   1. 存在"占位字段"（**Name:** 后面为空 / 下划线 / 括号提示）→ 模板
 *   2. 命中模板专属句 → 模板
 *   3. 以上都不成立 → 已填写
 *
 * 这样"用户只写了一段性格、没有任何字段"也能被正确判为已填写。
 */
export function isBlankTemplate(text) {
  if (!text) return true

  // 模板专属句：这些句子只在未修改的预置模板里出现。
  const templateMarkers = [
    'Fill this in when the moment fits',
    'Learn about the person you',
    'Save this file at the workspace root',
    'What should they call you',
    'Workspace template for SOUL.md',
    'Agent identity record',
    'User profile record',
    "You're becoming someone",
    'You’re becoming someone',
    'This file is yours to evolve',
    'pick something you like',
    'Be the assistant you',
    'Be genuinely helpful, not performatively helpful',
    'Be resourceful before asking',
    'Earn trust through competence',
    'Remember you',
    'Not a corporate drone',
    'Have opinions.',
  ]
  const hitCount = templateMarkers.filter((m) => text.includes(m)).length

  // 占位字段判定。真实格式有三种：
  //   - **Name:** 张伟      → 标签 "Name:"，值 "张伟"
  //   - **Name**: 张伟      → 标签 "Name"， 值 "张伟"
  //   - **Name:**           → 标签 "Name:"，值 ""
  // 模板正文里的 **加粗句。** 不含冒号结尾，不会被误判为字段。
  let placeholders = 0
  let filledFields = 0
  for (const raw of text.split(/\r?\n/)) {
    // 抓取一对 ** **，再取星号之后到冒号之间的部分作为标签
    const m = /^\s*[-*]?\s*\*\*([^*]+)\*\*\s*([:：]?)\s*(.*)$/.exec(raw)
    if (!m) continue
    const label = m[1].trim()
    const colon = m[2]
    const value = m[3].trim()
    // 标签必须以冒号结尾，或星号之后紧跟冒号，才算字段行
    if (!/[:：]$/.test(label) && colon === '') continue
    const isEmptyValue =
      value === '' || /^[_\-—]+$/.test(value) || /^_?\(.*\)_?$/.test(value)
    if (isEmptyValue) placeholders++
    else filledFields++
  }

  // 1. 有占位字段且一个都没填 → 模板
  if (placeholders > 0 && filledFields === 0) return true
  // 2. 填过字段 → 已填写（用户可能保留了部分模板句，只要字段有值就算）
  if (filledFields > 0) return false
  // 3. 命中模板专属句且没有任何字段 → 模板
  if (hitCount > 0) return true
  // 4. 其余一律视为用户已填写
  return false
}

/** 从 USER.md 里取名字与称呼。 */
export function extractUserFields(text) {
  const out = { userName: '', userCallName: '', context: '' }
  if (!text || isBlankTemplate(text)) return out
  const grab = (label) => {
    const re = new RegExp(`^\\s*-?\\s*\\*\\*${label}\\*\\*\\s*[:：]\\s*(.*)$`, 'im')
    const m = re.exec(text)
    if (!m) return ''
    return m[1].replace(/^_+|_+$/g, '').replace(/^\(.*\)$/, '').trim()
  }
  out.userName = grab('Name')
  out.userCallName = grab('What to call them') || grab('What to call you')
  const ctxIdx = text.search(/^##\s*Context/im)
  if (ctxIdx !== -1) {
    const rest = text.slice(ctxIdx).replace(/^##\s*Context[^\n]*\n?/i, '')
    const cleaned = rest.split(/^---$/m)[0].trim()
    if (cleaned && !isBlankTemplate(cleaned)) out.context = cleaned
  }
  return out
}

/** 从 IDENTITY.md 里取智能体名字。 */
export function extractAgentName(text) {
  if (!text || isBlankTemplate(text)) return ''
  const m = /^\s*-?\s*\*\*Name\*\*\s*[:：]\s*(.*)$/im.exec(text)
  if (!m) return ''
  return m[1].replace(/^_+|_+$/g, '').replace(/^\(.*\)$/, '').trim()
}

/**
 * 扫描整个 WorkBuddy 根目录，返回可导入的内容。
 * 全程只读；任何子项失败都跳过而不是中断。
 */
export async function scanRoot(root) {
  const result = {
    root,
    ok: false,
    accountDir: null,
    identity: { userName: '', userCallName: '', agentName: '', personality: '' },
    instructions: '',
    memory: '',
    skills: [],
    promptVars: null,
    notes: [],
  }
  if (!root) {
    result.notes.push('未指定目录')
    return result
  }
  if (!(await looksLikeWorkBuddyRoot(root))) {
    result.notes.push('该目录不像 WorkBuddy 数据目录')
    return result
  }

  const account = await findAccountDir(root)
  if (account) {
    result.accountDir = account
    const texts = {}
    for (const name of IDENTITY_FILES) {
      const t = await readTextIfExists(join(account, name))
      if (t !== null) texts[name] = t
    }

    if (texts['USER.md']) {
      const u = extractUserFields(texts['USER.md'])
      result.identity.userName = u.userName
      result.identity.userCallName = u.userCallName
    }
    if (texts['IDENTITY.md']) {
      result.identity.agentName = extractAgentName(texts['IDENTITY.md'])
    }
    if (texts['SOUL.md'] && !isBlankTemplate(texts['SOUL.md'])) {
      // SOUL.md 去掉 frontmatter 后就是人设正文
      const { body } = parseFrontmatter(texts['SOUL.md'])
      result.identity.personality = body.trim()
    }
    if (texts['MEMORY.md'] && !isBlankTemplate(texts['MEMORY.md'])) {
      result.memory = texts['MEMORY.md'].trim()
    }
    if (Object.keys(texts).length === 0) {
      result.notes.push('账号目录里没有可读的身份文件')
    }
  } else {
    result.notes.push('未找到 user-*-personal 账号目录')
  }

  // 自定义指令：文件名是随机 UUID，按通配符取最新的一个
  result.promptVars = await readPromptVars(root)
  if (result.promptVars?.userCustomPrompt) {
    result.instructions = result.promptVars.userCustomPrompt
  }

  // 技能清单
  result.skills = await listSkills(join(root, 'skills'))

  result.ok = true
  return result
}

/** 读取 agent-cli-prompt-vars 下最新的 *.prompt-vars.json。 */
export async function readPromptVars(root) {
  const dir = join(root, 'agent-cli-prompt-vars')
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return null
  }
  const files = []
  for (const e of entries) {
    if (!e.isFile() || !/\.prompt-vars\.json$/i.test(e.name)) continue
    const full = join(dir, e.name)
    try {
      const st = await stat(full)
      files.push({ full, mtime: st.mtimeMs })
    } catch {
      // 忽略
    }
  }
  if (files.length === 0) return null
  files.sort((a, b) => b.mtime - a.mtime)
  for (const f of files) {
    try {
      let text = await readFile(f.full, 'utf8')
      // 容忍 BOM：WorkBuddy 相关的 json 也可能被编辑器加上 BOM，
      // 不处理的话这里会抛错并被 catch 吞掉，自定义指令静默丢失。
      while (text.charCodeAt(0) === 0xFEFF) text = text.slice(1)
      const parsed = JSON.parse(text)
      const vars = parsed?.variables ?? parsed
      if (!vars || typeof vars !== 'object') continue
      return {
        file: f.full,
        userCustomPrompt: typeof vars.UserCustomPrompt === 'string' ? vars.UserCustomPrompt.trim() : '',
        responseLanguage: typeof vars.ResponseLanguage === 'string' ? vars.ResponseLanguage.trim() : '',
      }
    } catch {
      // 换下一个
    }
  }
  return null
}

/**
 * 列出技能。DSH 要求 name 为 kebab-case 且有 description，
 * 不合规的单独标出来，让设置页能显示"跳过 N 个及原因"。
 */
export async function listSkills(dir) {
  const out = []
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue
    // 下划线开头的迁移标记目录等一律跳过
    if (e.name.startsWith('_') || e.name.startsWith('.')) continue
    const skillFile = join(dir, e.name, 'SKILL.md')
    const text = await readTextIfExists(skillFile)
    if (text === null) continue
    const { data } = parseFrontmatter(text)
    const name = (data.name || e.name).trim()
    const description = (data.description || '').trim()
    const problems = []
    if (!/^[a-z][a-z0-9-]*$/.test(name)) problems.push('名称不是 kebab-case')
    if (!description) problems.push('缺少 description')
    // WorkBuddy 用 disable-model-invocation / user-invocable 控制可见性，
    // 与 DSH 的命名一致；user-invocable-only 是它的旧写法。
    const flag = (v) => typeof v === 'string' && /^(true|yes|on|1)$/i.test(v.trim())
    const userOnly =
      data['disable-model-invocation'] !== undefined
        ? flag(data['disable-model-invocation'])
        : data['user-invocable'] !== undefined
          ? flag(data['user-invocable']) === false
          : false
    out.push({
      dirName: e.name,
      name,
      description,
      path: skillFile,
      usable: problems.length === 0,
      problems,
      userInvocableOnly: userOnly,
    })
  }
  out.sort((a, b) => a.name.localeCompare(b.name))
  return out
}
