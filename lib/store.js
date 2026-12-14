/**
 * dsh-workbuddy-bridge — 配置存储。
 *
 * 全局设置（身份、人设、指令、长期记忆、开关）存在 DSH 自己的配置目录下，
 * 与 WorkBuddy 完全独立：导入只是"读一次"，之后两边各走各的。
 *
 * 路径：$DSH_HOME/workbuddy-bridge/config.json
 */

import { mkdir, readFile, rename, writeFile, copyFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** DSH 配置根：优先 $DSH_HOME，否则 ~/.dsh。 */
export function resolveDshHome(env = process.env) {
  const explicit = env.DSH_HOME?.trim()
  if (explicit) return explicit
  return join(homedir(), '.dsh')
}

/** 本插件的配置目录。 */
export function configDir(env = process.env) {
  return join(resolveDshHome(env), 'workbuddy-bridge')
}

export function configPath(env = process.env) {
  return join(configDir(env), 'config.json')
}

/** 默认配置。所有字段都必须可缺省，旧配置读进来也能用。 */
export function defaultConfig() {
  return {
    version: 1,
    // 四个独立开关，默认全开
    switches: {
      persona: true,
      instructions: true,
      memory: true,
      skills: true,
    },
    identity: {
      userName: '',
      userCallName: '',
      agentName: '',
      styleId: 'default',
      styleCustom: '',
      personality: '',
    },
    instructions: '',
    memory: {
      // 全局记忆：跨项目共享的偏好与结论
      global: '',
      // 全局与项目各自独立的写入策略。
      //
      // 为什么拆成两组：全局记忆进每一轮对话、项目记忆只在本工作区，
      // 两者的写入频率与风险完全不同。共用一个开关会让「想记项目笔记
      // 但不想污染全局」这种正常需求无法表达。
      globalWrite: {
        enabled: true,
        // 写入模式：auto（直接写）| approve（用提问框确认）| off（不写）
        // 全局默认 approve —— 它影响每个项目，值得确认一次。
        mode: 'approve',
        // 写入详略：terse | brief | normal | detailed
        level: 'normal',
      },
      projectWrite: {
        enabled: true,
        // 项目记忆只在当前工作区，风险低，默认全自动
        mode: 'auto',
        level: 'normal',
      },
      // 记忆正文注入预算（字节）。
      // 为什么用字节而不是「天数」：日志内容多少不定，天数只是间接指标；
      // 字节数才真正对应上下文成本。按「从最新往回读，装满为止」消费。
      residentBudgetBytes: 4000,
      // 注入方式：参照 WorkBuddy 的两档。
      //   full  —— 把 MEMORY.md 与近期日志正文直接注入（内容保证在场，零往返）
      //   guide —— 只注入固定说明书，内容留待模型自己按需读文件（token 恒定）
      injectMode: 'full',
      // 说明书里显示的 MEMORY.md 单次写入上限（字符）。0 表示不限制。
      // 对应 WorkBuddy 的「Limit: 3,000 chars/session」。
      memoryWriteLimitChars: 3000,
      // 写入时脱敏：把 API key、密码、私钥、手机号等替换成占位符再落盘。
      // 为什么在写入时做而不是注入前：写进去的东西会一直跟着走，
      // 不落盘比事后过滤更彻底。
      redactOnWrite: true,
      // 脱敏范围（仅 redactOnWrite 打开时有效）
      redactMaskPhone: true,
      redactMaskEmail: true,
      // 压缩设置：把 MEMORY.md / 全局记忆自己内部精简（不改日志、不互相搬内容）
      compress: {
        // 引擎：model（模型语义压缩）| rules（程序规则压缩，零 token）
        engine: 'model',
        // 压缩完是否顺带压缩一次对话上下文（DSH 自带 compaction）
        compactContextAfter: true,
        // 自动压缩：每次成功写入后判断体积，超过上限就地压一次。
        // 0 表示不设限（关闭自动压缩）。
        // 默认值按用户要求：全局 2000、项目 1000。
        autoGlobalBytes: 2000,
        autoProjectBytes: 1000,
      },
    },
    skills: {
      dirs: [],
      // 用户逐个关掉的技能名。
      // 用「黑名单」而不是「白名单」：新放进目录的技能默认就是开的，
      // 不会出现「装了新技能但没生效」这种莫名其妙的情况。
      disabled: [],
    },
    // 上次导入的来源目录，仅用于面板回显
    lastImport: null,
  }
}

/** 深合并：用默认值兜底，避免旧配置缺字段。 */
function mergeDefaults(base, incoming) {
  if (incoming === null || typeof incoming !== 'object' || Array.isArray(incoming)) {
    return incoming === undefined ? base : incoming
  }
  const out = Array.isArray(base) ? [] : { ...base }
  for (const key of Object.keys(incoming)) {
    const b = base?.[key]
    const v = incoming[key]
    const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
    out[key] = isObj(b) && isObj(v) ? mergeDefaults(b, v) : v
  }
  return out
}

/**
 * 旧版 memory 结构迁移到新版。
 *
 * 旧版是扁平的：{ global, globalWritable, writeMode, level }，
 * 全局与项目共用一套策略。新版拆成 globalWrite / projectWrite 两组。
 *
 * 必须在 mergeDefaults **之前**读取原始 JSON 里的旧字段：
 * defaultConfig() 已经不含这些字段，合并后它们不会出现，
 * 一旦先合并就再也拿不到用户原本的选择了。
 *
 * @param {object} raw   磁盘上的原始配置（合并前）
 * @param {object} merged 已经用默认值兜底后的配置（就地去改）
 */
function migrateMemory(raw, merged) {
  const old = raw?.memory
  if (!old || typeof old !== 'object') return merged
  const legacyMode = old.writeMode
  const legacyLevel = old.level
  const legacyWritable = old.globalWritable
  const hasLegacy = legacyMode !== undefined || legacyLevel !== undefined || legacyWritable !== undefined

  const m = merged.memory
  if (!m || typeof m !== 'object') return merged

  if (hasLegacy) {
    // 只在原始配置里没写过对应新字段时才继承，避免覆盖用户新版选择
    const rawGlobal = old.globalWrite
    const rawProject = old.projectWrite

    if (legacyWritable !== undefined && rawGlobal?.enabled === undefined) {
      m.globalWrite.enabled = legacyWritable !== false
    }
    if (legacyMode !== undefined) {
      // turnEnd 已取消，行为等同 auto
      const mode = legacyMode === 'turnEnd' ? 'auto' : legacyMode
      if (rawGlobal?.mode === undefined) m.globalWrite.mode = mode
      if (rawProject?.mode === undefined) m.projectWrite.mode = mode
    }
    if (legacyLevel !== undefined) {
      if (rawGlobal?.level === undefined) m.globalWrite.level = legacyLevel
      if (rawProject?.level === undefined) m.projectWrite.level = legacyLevel
    }
  }

  // 清掉旧字段。mergeDefaults 是从原始 JSON 逐键合并的，
  // 旧字段会被原样带进来；不清掉的话它们会一直留在配置里，
  // 以后有人看到 writeMode 会以为它还生效。
  delete m.writeMode
  delete m.level
  delete m.globalWritable
  // recentDays 已取消：改成按字节预算（residentBudgetBytes）驱动。
  // 用户原来设的天数不再有意义，去掉以免误解。
  delete m.recentDays

  return merged
}

/**
 * 解析配置 JSON，容忍 UTF-8 BOM。
 *
 * 为什么必须容忍：Windows 上 PowerShell 的 `Set-Content -Encoding UTF8`
 * 和一些编辑器默认写入 BOM（EF BB BF），`JSON.parse` 会直接抛
 * "Unexpected token"，而我们这里是 catch 后回落默认配置 ——
 * 结果就是「用户改的配置全部失效，且没有任何报错」。
 * 这个坑真实发生过：改完预算后用户的详略档位悄悄变回默认值。
 */
function parseJsonLoose(text) {
  // 去掉文件最前面的 BOM（可能不止一个，保守用循环）
  let s = text
  while (s.charCodeAt(0) === 0xFEFF) s = s.slice(1)
  return JSON.parse(s)
}

/** 读取配置；文件不存在或损坏时返回默认值，绝不抛错。 */
export async function loadConfig(env = process.env) {
  const file = configPath(env)
  try {
    const text = await readFile(file, 'utf8')
    const raw = parseJsonLoose(text)
    const merged = mergeDefaults(defaultConfig(), raw)
    migrateMemory(raw, merged)
    return merged
  } catch {
    return defaultConfig()
  }
}

/**
 * 同步读取配置。
 *
 * 提示词组装是同步求值的（section/context 的 text 可以是函数），
 * 拿不到 Promise，因此需要这一条同步路径。文件很小（几 KB），
 * 代价可忽略。
 */
export function readConfigSync(env = process.env) {
  const file = configPath(env)
  try {
    const text = readFileSync(file, 'utf8')
    const raw = parseJsonLoose(text)
    const merged = mergeDefaults(defaultConfig(), raw)
    migrateMemory(raw, merged)
    return merged
  } catch {
    return defaultConfig()
  }
}

/**
 * 把一条记录追加到全局记忆末尾。
 *
 * 用「追加」而不是「覆盖」：全局记忆存的是跨项目的偏好与结论，
 * 模型每记一条就重写整个文件的话，很容易把之前的内容改丢。
 * 追加 + 去重是更安全的语义；要精简请用压缩（另做）。
 *
 * 读-改-写不是原子的，但这里只可能被工具调用与设置页保存先后触发，
 * 冲突概率极低；保存路径本身已是原子 rename。
 *
 * @returns {Promise<{path: string, added: boolean}>}
 */
export async function appendGlobalMemory(text, env = process.env) {
  const clean = String(text ?? '').trim()
  if (!clean) return { path: '', added: false }

  const config = await loadConfig(env)
  const prev = String(config.memory?.global ?? '')

  // 完全相同的行已在里面就不重复追加 —— 模型常会重复记同一件事
  if (prev.includes(clean)) return { path: configPath(env), added: false }

  const body = prev.trim() ? `${prev.trim()}\n\n${clean}` : clean
  config.memory = { ...config.memory, global: body }
  await saveConfig(config, env)
  return { path: configPath(env), added: true }
}

/**
 * 原子写入：先写临时文件再 rename，避免半个文件。
 * 保留一份 .bak，便于用户手滑后恢复。
 */
export async function saveConfig(config, env = process.env) {
  const file = configPath(env)
  const dir = dirname(file)
  await mkdir(dir, { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  const body = JSON.stringify(config, null, 2)
  await writeFile(tmp, body, 'utf8')
  if (existsSync(file)) {
    try {
      await copyFile(file, `${file}.bak`)
    } catch {
      // 备份失败不阻断保存
    }
  }
  await rename(tmp, file)
  return file
}
