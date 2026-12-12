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
      global: '',
      // 全局记忆是否允许模型写
      globalWritable: true,
      // 自动写入模式：auto | approve | turnEnd | off
      writeMode: 'approve',
      // 注入预算（字节）
      residentBudgetBytes: 6000,
      // 自动带出最近几天的项目日志
      recentDays: 3,
      // 写入详略档位：terse | brief | normal | detailed
      // 只影响以后怎么写，不改已有记忆内容
      level: 'normal',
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

/** 读取配置；文件不存在或损坏时返回默认值，绝不抛错。 */
export async function loadConfig(env = process.env) {
  const file = configPath(env)
  try {
    const text = await readFile(file, 'utf8')
    const parsed = JSON.parse(text)
    return mergeDefaults(defaultConfig(), parsed)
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
    return mergeDefaults(defaultConfig(), JSON.parse(text))
  } catch {
    return defaultConfig()
  }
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
