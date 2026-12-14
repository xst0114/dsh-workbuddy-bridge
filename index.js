/**
 * dsh-workbuddy-bridge — Host 半。
 *
 * 职责：
 *   1. 把人设注入系统提示词、把指令与记忆注入上下文（只追加，不替换）
 *   2. 提供 wb_* 记忆工具
 *   3. 提供设置读写与 WorkBuddy 目录扫描的 HTTP 桥（供设置面板调用）
 *
 * 隔离承诺：
 *   - 不改任何内置预设、不改 AGENTS.md、不写 profile 的 cordis.patch.yml
 *   - 所有注册都包在 ctx.effect 里，卸载即消失
 *   - 四个开关任一关闭，对应部分完全不注册
 */

import { existsSync, readFileSync, writeFileSync, copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { loadConfig, saveConfig, configDir, readConfigSync, appendGlobalMemory } from './lib/store.js'
import {
  scanRoot,
  looksLikeWorkBuddyRoot,
  listSkills,
  parseFrontmatter,
  readTextIfExists,
} from './lib/workbuddy.js'
import {
  readWorkspaceMemory,
  readWorkspaceMemorySync,
  buildMemoryContext,
  appendDailyLog,
  appendProjectMemory,
  rewriteProjectMemory,
  guardShrink,
  workspaceStatus,
  memoryDir,
} from './lib/workspace-memory.js'
import {
  buildPersonaText,
  buildInstructionsText,
  buildGlobalMemoryText,
  buildWorkspaceMemorySection,
  buildWritePolicyText,
} from './lib/prompt.js'
import { normalizeWriteMode } from './lib/memory-level.js'
import { redactSensitive, describeRedaction } from './lib/redact.js'
import {
  compressByRules,
  buildCompressPrompt,
  cleanModelOutput,
  worthCompressing,
  pickWeakestEffort,
} from './lib/compress.js'
import { STYLES } from './styles.js'

const NS = 'workbuddy-bridge'
const BRIDGE_PREFIX = '/api/dsh-workbuddy-bridge'

// 提示词排序：排在 DSH 自身内容之后，确保不抢占既有规则的位置。
// persona 段在 10200 之后，context 段在记忆之前。
const ORDER_PERSONA = 10300
const ORDER_INSTRUCTIONS = 5100
const ORDER_GLOBAL_MEMORY = 5200
const ORDER_WORKSPACE_GUIDE = 5300
const ORDER_WORKSPACE_BODY = 5400
// 写入策略排在记忆正文之前，紧贴记忆指南
const ORDER_WRITE_POLICY = 5250

const CONFIG_TARGET = { kind: 'config' }

/** 本插件的工具集合名，避免与其他插件的工具撞名。 */
const TOOL_PREFIX = 'wb_'

function textBlock(text) {
  return [{ type: 'text', text }]
}

/**
 * 当前配置的读取器。
 * 每次调用都重新读文件，保证面板改了之后下一个请求就生效，
 * 代价是一次很小的磁盘读，远小于重启插件。
 */
function makeConfigReader() {
  let cache = null
  let cacheTime = 0
  const TTL = 500
  const read = async function current() {
    const now = Date.now()
    if (cache && now - cacheTime < TTL) return cache
    cache = await loadConfig()
    cacheTime = now
    return cache
  }
  /**
   * 作废缓存。
   *
   * 必须有这个：POST /config 的合并基准是 `{...(await current()), ...body}`，
   * 若那个 current() 命中 500ms 缓存，拿到的是**旧值**，
   * 于是刚写进去的字段会被旧快照覆盖回去，
   * 表现为「写入返回 ok，但立刻读回来是空的，过一会才对」。
   * 写入后主动作废，读回就一致了。
   */
  read.invalidate = () => {
    cache = null
    cacheTime = 0
  }
  return read
}

/**
 * 同步配置快照。
 *
 * 两处需要它：
 *   - 提示词组装（section/context 的 text 是同步求值）
 *   - 工具的 when 条件（同步判定是否注册）
 *
 * 文件只有几 KB，同步读的代价可忽略；带 1 秒 TTL 避免每步都读盘。
 */
function makeSyncConfigReader() {
  let cache = null
  let at = 0
  const read = function cachedConfig() {
    const now = Date.now()
    if (cache && now - at < 1000) return cache
    cache = readConfigSync()
    at = now
    return cache
  }
  /** 作废缓存：保存设置后立即生效，不必等 TTL 过期。 */
  read.invalidate = () => {
    cache = null
    at = 0
  }
  return read
}

/**
 * 把两个读取器的缓存一起作废。
 *
 * 为什么必须成对：提示词走同步读取器、工具 when 走同步读取器，
 * 而 HTTP 桥的 POST 走异步读取器。只作废一个的话，
 * 保存设置后会出现「工具已经变了、但提示词还是旧的」这种半生效状态。
 */
function invalidateAll(current, cachedConfig) {
  try {
    current.invalidate?.()
  } catch {
    // 忽略
  }
  try {
    cachedConfig.invalidate?.()
  } catch {
    // 忽略
  }
}

export function apply(ctx) {
  const current = makeConfigReader()
  const cachedConfig = makeSyncConfigReader()

  // ------------------------------------------------------------ 压缩（共用）
  //
  // 放在 apply 作用域而不是某个 ctx.inject 内部：手动指令和「写入后自动压缩」
  // 都要用它。若定义在指令回调里，工具那边就够不着了。
  //
  // 引擎跟随设置（用户要求）：自动压缩不单独用规则，
  // 因为写入必然发生在对话中，模型额度不是问题。

  /**
   * 推理档位缓存。
   *
   * 查一次 `resolveModelInfo` 要走适配器（可能含网络请求），一次压缩要调两次
   * 模型（首遍 + 未达标时的二次），不缓存就白等两遍。缓存按「provider/model」
   * 存最弱档，进程内有效即可 —— 档位是模型能力，不会中途变。
   */
  const effortCache = new Map()

  /**
   * 压缩一段记忆文本。
   *
   * @param {'global'|'project'} kind
   * @param {string} original
   * @param {object} config
   * @param {AbortSignal} [signal]
   * @param {{targetBytes?: number, mode?: 'normal'|'aggressive'}} [opts]
   *   targetBytes 会把目标写进提示词，让模型一开始就选对力度；
   *   mode='aggressive' 用于二次压缩。
   * @returns {Promise<{ok: boolean, text?: string, stats?: object, fellBack?: boolean, error?: string}>}
   */
  const compressText = async (kind, original, config, signal, opts = {}) => {
    const engine = config.memory?.compress?.engine === 'rules' ? 'rules' : 'model'

    if (engine === 'rules') {
      const r = compressByRules(original)
      return { ok: true, text: r.text, stats: r }
    }

    // 模型语义压缩：用当前默认模型，最小上下文（不挂工具、不带历史）
    const llm = ctx.get?.('llm') ?? null
    if (!llm || typeof llm.stream !== 'function') {
      // 没有 llm 服务就退回规则压缩，而不是直接失败 ——
      // 触发压缩的人要的是结果，不是报错。
      const r = compressByRules(original)
      return { ok: true, text: r.text, stats: r, fellBack: true }
    }

    let sel = null
    try {
      sel = ctx.get?.('agentDefaultModel')?.currentSelection?.() ?? null
    } catch {
      sel = null
    }
    if (!sel?.provider || !sel?.model) {
      const r = compressByRules(original)
      return { ok: true, text: r.text, stats: r, fellBack: true }
    }

    // 推理档位压到最弱（用户要求：快速、简单、省 token）。
    //
    // 以前是沿用它：会话用什么档位，压缩就用什么档位 —— 等于让模型用
    // 会话当前档位来做改写。本机 deepseek-v4.1-flash 默认就是 high，
    // 压一段几百字节的笔记也要先思考一大段，既慢又费思考 token。
    // 压缩不需要深思，取模型支持的最弱档。
    //
    // 拿不到模型元信息时不传这个字段（沿用适配器默认），不要瞎猜档位名 ——
    // 不支持的档位会被 resolveCallConfig 直接拒绝，整次压缩就失败了。
    let effort = null
    const cacheKey = `${sel.provider}/${sel.model}`
    if (effortCache.has(cacheKey)) {
      effort = effortCache.get(cacheKey)
    } else {
      try {
        const info = await llm.resolveModelInfo?.(sel.provider, sel.model, signal)
        effort = pickWeakestEffort(info) ?? null
      } catch {
        effort = null
      }
      effortCache.set(cacheKey, effort)
    }

    const prompt = buildCompressPrompt(
      kind, original, opts.targetBytes, opts.mode ?? 'normal', opts.recentLogs,
    )

    /**
     * 发一次请求收全文。
     *
     * 单独抽出来是为了「档位不被接受时降级重试」：
     * 我们挑的档位如果适配器不认（配置里把这个档删了、换了模型等），
     * resolveCallConfig 会直接拒；这时不带档位再发一次即可，
     * 不能因为一个可选的加速参数让整次压缩失败。
     */
    const run = async (useEffort) => {
      let text = ''
      const stream = llm.stream({
        provider: sel.provider,
        model: sel.model,
        ...(useEffort ? { reasoningEffort: useEffort } : {}),
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        signal,
      })
      for await (const chunk of stream) {
        if (chunk?.type === 'text-delta') text += chunk.text ?? ''
        if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') {
          const err = new Error(chunk.reason.failure?.message || '模型调用失败')
          err.llmRejected = true
          throw err
        }
        if (chunk?.type === 'finish' && chunk.reason?.kind === 'aborted') {
          const err = new Error('已取消')
          err.aborted = true
          throw err
        }
      }
      return text
    }

    try {
      out = await run(effort)
    } catch (e) {
      if (e?.aborted) return { ok: false, error: '已取消' }
      if (!effort) return { ok: false, error: e?.message || String(e) }
      // 带的档位被拒：清掉缓存，改不带档位再试一次
      effortCache.delete(cacheKey)
      try {
        out = await run(null)
      } catch (e2) {
        return { ok: false, error: e2?.message || String(e2) }
      }
    }

    const cleaned = cleanModelOutput(out)
    if (!cleaned) return { ok: false, error: '模型没有返回内容' }
    return { ok: true, text: cleaned }
  }

  /**
   * 压缩到目标体积：先给目标、不够再来一次更激进的。
   *
   * 抽成共用函数，自动压缩与手动指令都走这一套 ——
   * 否则两处逻辑容易分叉（曾经手动指令只要「变小」就写，
   * 自动压缩要求 80%，同一个功能两种标准）。
   *
   * 规则压缩不重试：同样的输入必然得到同样的输出，重试纯浪费。
   *
   * @param {string} [cwd] 工作目录，用来读近期日志作为「哪些内容还活着」的判断依据
   * @returns {Promise<{ok: boolean, text?: string, after?: number, passes?: number,
   *                    fellBack?: boolean, stats?: object, error?: string}>}
   */
  const compressToTarget = async (kind, original, config, signal, targetBytes, cwd) => {
    const before = Buffer.byteLength(original, 'utf8')

    // 取近期日志作为窗口指导：用户要求「大致看一下某段信息在近期日志有没有用到」，
    // 一直没再出现的条目多半已过时，可以删。这不是硬规则，只给模型参考。
    // 只取最近 2 天且限 1500 字节，避免压缩请求本身变得很贵。
    let recentLogs = ''
    if (cwd) {
      try {
        const mem = readWorkspaceMemorySync(cwd, { budgetBytes: 1500 })
        recentLogs = mem.recent
          .slice(0, 2)
          .map((r) => `### ${r.date}\n${r.text}`)
          .join('\n\n')
      } catch {
        recentLogs = ''
      }
    }

    let r = await compressText(kind, original, config, signal, { targetBytes, recentLogs })
    if (!r.ok || !r.text) return { ok: false, error: r.error || '模型没有返回内容' }

    let after = Buffer.byteLength(r.text, 'utf8')
    let passes = 1

    // 只有真走了模型才值得重试；退回规则压缩的没有第二次机会
    if (Number.isFinite(targetBytes) && targetBytes > 0 && after > targetBytes && !r.fellBack) {
      const r2 = await compressText(kind, original, config, signal, {
        targetBytes,
        mode: 'aggressive',
        recentLogs,
      })
      if (r2.ok && r2.text) {
        const after2 = Buffer.byteLength(r2.text, 'utf8')
        if (after2 < after) {
          r = r2
          after = after2
          passes = 2
        }
      }
    }

    return { ok: true, text: r.text, after, passes, fellBack: r.fellBack, stats: r.stats }
  }


  const writeWithBackup = (file, next) => {
    try {
      if (existsSync(file)) {
        try {
          copyFileSync(file, `${file}.bak`)
        } catch {
          // 备份失败不阻断
        }
      }
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, next, 'utf8')
      return true
    } catch {
      return false
    }
  }

  /**
   * 自动压缩：写入成功后按体积判断，超限就地压一次。
   *
   * 触发时机是「每次写入后」（用户要求）。limit 为 0 表示不设限。
   *
   * 三种结局都会返回一句给用户看的说明：
   *   - 压下去了      → 「（已自动压缩 A → B 字节）」
   *   - 压不动        → 「（已超阈值 X 字节，但压缩没能减小，建议手动 /wb-compress-project）」
   *   - 未超阈值/出错 → 空串（不打扰）
   *
   * 「压不动」必须说出来：规则压缩只删重复行与空行，对每条都不同的
   * 真实笔记完全无效。真实事故是体积 2648 > 阈值 1000 却静默没反应，
   * 用户以为功能坏了。宁可多一句提示，也不要静默。
   *
   * 失败必须静默 —— 它挂在 wb_remember 的返回路径上，
   * 压缩出问题不能反过来让「记忆已写入」变成失败。
   *
   * @param {string} [cwd] 工作目录，用于取近期日志作「哪些内容还活着」的判断依据
   * @returns {Promise<string>} 一行给用户看的说明（空串表示没动作）
   */
  const autoCompressIfNeeded = async (kind, file, signal, cwd) => {
    try {
      const config = await current()
      const limit = kind === 'global'
        ? Number(config.memory?.compress?.autoGlobalBytes ?? 0)
        : Number(config.memory?.compress?.autoProjectBytes ?? 0)
      if (!Number.isFinite(limit) || limit <= 0) return ''

      let text = ''
      try {
        if (kind === 'global') {
          text = String(config.memory?.global ?? '')
        } else {
          text = readFileSync(file, 'utf8')
        }
      } catch {
        return ''
      }
      const before = Buffer.byteLength(text, 'utf8')
      if (before <= limit) return ''

      const cmd = kind === 'global' ? '/wb-compress-global' : '/wb-compress-project'
      const over = before - limit

      // 达标标准：必须降到阈值的 80% 以下（用户明确要求）。
      // 留 20% 余量，下次写入不必立刻再压一遍。
      const target = Math.floor(limit * 0.8)

      // 一次调用完成「给目标 + 必要时二次压缩」
      const res = await compressToTarget(kind, text, config, signal, target, cwd)
      if (!res.ok) {
        return `（已超阈值 ${over} 字节，压缩失败：${res.error}，建议手动 ${cmd}）`
      }
      const after = res.after
      const passes = res.passes

      if (after > target) {
        const why = res.fellBack
          ? '模型不可用，退回的规则压缩只能删重复行与空行'
          : passes === 2
            ? '已尝试两次（第二次更激进）仍未达标'
            : '规则压缩只能删重复行与空行'
        return `（已超阈值 ${over} 字节，压到 ${after} 字节，未达目标 ${target} 字节`
          + `（阈值 ${limit} 的 80%）。${why}，这份记忆每条都不同，`
          + `建议把「压缩方式」改成模型压缩，或手动 ${cmd}）`
      }

      if (kind === 'global') {
        await saveConfig({ ...config, memory: { ...config.memory, global: res.text } })
        invalidateAll(current, cachedConfig)
      } else if (!writeWithBackup(file, res.text)) {
        return `（已超阈值 ${over} 字节，压缩成功但写入失败，建议手动 ${cmd}）`
      }
      const extra = passes === 2 ? '（二次压缩）' : ''
      return `（已自动压缩 ${before} → ${after} 字节${extra}）`
    } catch {
      // 自动压缩失败绝不影响写入结果
      return ''
    }
  }

  // ---------------------------------------------------------------- 提示词

  // systemPrompt 不是必装服务：在缺少它的 profile 里插件应保持不激活而非抛错，
  // 因此用 ctx.inject 按需取得，而不是直接 ctx.systemPrompt。
  //
  // 关键：section()/context() 的 text 支持传函数，每次组装提示词时重新求值。
  // 用它读取实时配置，就不用「保存后再注册/轮询」那套复杂机制——
  // 面板一改，下一个请求立刻生效。
  //
  // 之前这里套了 `() => async function ...`，Cordis 拿到的是函数对象、
  // 不会调用它，三块提示词从未真正注册（提示词根本没生效）。
  ctx.inject(['systemPrompt'], (pctx) => {
    pctx.effect(
      () =>
        pctx.systemPrompt.section({
          name: `${NS}:persona`,
          order: ORDER_PERSONA,
          text: () => buildPersonaText(cachedConfig()),
        }),
      `${NS}: persona section`,
    )

    pctx.effect(
      () =>
        pctx.systemPrompt.context({
          name: `${NS}:instructions`,
          order: ORDER_INSTRUCTIONS,
          text: () => buildInstructionsText(cachedConfig()),
        }),
      `${NS}: instructions context`,
    )

    pctx.effect(
      () =>
        pctx.systemPrompt.context({
          name: `${NS}:global-memory`,
          order: ORDER_GLOBAL_MEMORY,
          text: () => buildGlobalMemoryText(cachedConfig()),
        }),
      `${NS}: global memory context`,
    )

    // 写入策略：只有两套策略偏离默认态时才出现，常态下不占 token。
    pctx.effect(
      () =>
        pctx.systemPrompt.section({
          name: `${NS}:write-policy`,
          order: ORDER_WRITE_POLICY,
          text: () => buildWritePolicyText(cachedConfig()),
        }),
      `${NS}: write policy section`,
    )
  })

  // 工作区记忆正文改为「系统提示词 section」，见下方 workspace-memory 段。

  // ------------------------------------------------------------ 技能挂载

  // 把配置里的技能目录注册成 DSH 的一个技能来源。
  // 用 registerProvider 而不是 customSkillDirs：后者是预设配置、需要改
  // cordis.patch.yml（会覆盖别人的行），前者是运行时注册、卸载即消失。
  const skillProvider = {
    name: `${NS}-skills`,
    async list() {
      const config = await current()
      if (!config.switches?.skills) {
        return { candidates: [], complete: true }
      }
      const dirs = Array.isArray(config.skills?.dirs) ? config.skills.dirs : []
      // 用户逐个关掉的技能：完全不挂载。
      // 用 Set 查表，避免每个技能都跑一遍数组 includes。
      const disabled = new Set(
        Array.isArray(config.skills?.disabled) ? config.skills.disabled : [],
      )
      const candidates = []
      for (const dir of dirs) {
        const found = await listSkills(dir)
        for (const skill of found) {
          if (!skill.usable) continue
          // 关掉的不返回 —— 模型看不到、用户也调不到，token 真正省下来。
          if (disabled.has(skill.name)) continue
          candidates.push({
            name: skill.name,
            description: skill.description,
            invocation: skill.userInvocableOnly
              ? { modelInvocable: false, userInvocable: true }
              : { modelInvocable: true, userInvocable: true },
            source: 'custom',
            provider: `${NS}-skills`,
            path: skill.path,
            rank: 300,
            locator: { path: skill.path, name: skill.name },
          })
        }
      }
      return { candidates, complete: true }
    },
    async get(candidate) {
      const locator = candidate.locator
      if (!locator?.path) return undefined
      const text = await readTextIfExists(locator.path)
      if (text === null) return undefined
      const { body } = parseFrontmatter(text)
      return {
        name: candidate.name,
        description: candidate.description,
        content: body,
        invocation: candidate.invocation,
        source: candidate.source,
        provider: candidate.provider,
        path: candidate.path,
      }
    },
  }

  ctx.inject(['skills'], (sctx) => {
    sctx.effect(
      () => sctx.skills.registerProvider(() => skillProvider),
      `${NS}: skill provider`,
    )
  })

  // ------------------------------------------------- 工作区记忆（系统提示词）
  //
  // 落点选择：systemPrompt.section，**不进对话历史**。
  //
  // 为什么不是 agent/pre-step 注入：那样每份记忆都会作为一条 user/message
  // 永久留在历史里，UI 上看得见、token 反复消耗、还要自己防重复注入。
  // section 只在装配提示词时拼接，不产生任何会话事件。
  //
  // 为什么必须按 agent 注册：全局 section 的 text 只拿到 AssembleContext
  // （只有 scope 和 signal），拿不到会话的工作目录，也就找不到
  // <workspace>/.workbuddy/memory。所以挂在 agent.ctx 上，
  // 用闭包捕获这个 agent 的 cwd。
  if (typeof ctx.on === 'function') {
    // 每个 agent 一个 disposer，插件卸载时统一回收
    const agentDisposers = new Map()

    const registerForAgent = (agent) => {
      if (!agent?.id || agentDisposers.has(agent.id)) return

      const sectionCtx = agent.ctx
      if (!sectionCtx || typeof sectionCtx.effect !== 'function') return
      if (typeof sectionCtx.systemPrompt?.section !== 'function') return

      // 不在这里定死 cwd：agent/created 触发时会话可能还没登记进 sessions，
      // resolveCwd 这时拿不到。改成在 text() 里惰性解析并缓存，
      // 第一次真正装配提示词时 cwd 一定已经就绪。
      let cwdCache

      const dispose = sectionCtx.effect(
        () =>
          sectionCtx.systemPrompt.section({
            name: `${NS}:workspace-memory`,
            order: ORDER_WORKSPACE_BODY,
            // 每次装配重新求值：文件变了、开关拨了，下一个请求立刻反映。
            // 同步读盘 + mtime 缓存，见 readWorkspaceMemorySync。
            text: () => {
              try {
                const config = cachedConfig()
                if (!config.switches?.memory) return ''

                if (cwdCache === undefined) cwdCache = resolveCwd(ctx, agent)
                if (!cwdCache) return ''

                // 预算只算一次，读取与组装共用同一个值：
                // 如果读取用 A、组装再用 B，实际注入量就说不清了。
                const injectMode = config.memory?.injectMode === 'guide' ? 'guide' : 'full'
                const budget = config.memory?.residentBudgetBytes ?? 4000

                // guide 模式下不读正文 —— 这是它省 token 的根本原因：
                // 不管攒了多久日志，每轮固定只注入那段说明书。
                // 也就不必读盘，省掉一次 IO。
                const memory = injectMode === 'guide'
                  ? { project: '', recent: [], hasAny: false, dir: memoryDir(cwdCache) }
                  : readWorkspaceMemorySync(cwdCache, { budgetBytes: budget })

                return buildWorkspaceMemorySection(
                  cwdCache,
                  memory,
                  // 这里传 0 表示不再二次截断：预算已在读取阶段按「保住最新」消费过，
                  // 再截一次会把刚保住的最新内容又切掉。
                  0,
                  // 工作区记忆用项目侧的详略档位（全局那套只影响全局记忆）
                  config.memory?.projectWrite?.level,
                  {
                    mode: injectMode,
                    writeLimitChars: config.memory?.memoryWriteLimitChars ?? 3000,
                  },
                )
              } catch {
                // 提示词装配绝不能因为记忆读盘失败而整体失败
                return ''
              }
            },
          }),
        `${NS}: workspace memory section`,
      )
      agentDisposers.set(agent.id, dispose)
    }

    ctx.on('agent/created', (payload) => {
      try {
        registerForAgent(payload?.agent)
      } catch {
        // 注册失败不应阻断 agent 启动
      }
    })

    // 补注册：插件热重载时，已存在的会话不会再收到 agent/created，
    // 只靠上面那条会让老会话拿不到记忆段。
    // registerForAgent 幂等（已注册直接 return），且**不往历史里塞任何消息**，
    // 每步的代价只有一次 Map.has。
    ctx.on('agent/pre-step', (payload, next) => {
      try {
        registerForAgent(payload?.agent)
      } catch {
        // 忽略；装配时还有 try/catch 兜底
      }
      // 只补注册，绝不改 decision——上一版就是在这里构造消息导致历史膨胀
      return next()
    })

    // agent 销毁或插件卸载时回收；两处都收，防止任一侧漏掉
    ctx.on('agent/disposed', (payload) => {
      const id = payload?.agent?.id
      if (!id) return
      const dispose = agentDisposers.get(id)
      if (dispose) {
        agentDisposers.delete(id)
        try {
          dispose()
        } catch {
          // 已被上下文连带回收
        }
      }
    })

    ctx.effect(() => () => {
      for (const dispose of agentDisposers.values()) {
        try {
          dispose()
        } catch {
          // 忽略
        }
      }
      agentDisposers.clear()
    })
  }

  // ---------------------------------------------------------------- 工具

  /**
   * 用提问框征求一次写入同意（approve 模式的落点）。
   *
   * 用户要求：「像现在这样的提问框询问，而且应当是觉得值得写入全局的记忆才写，
   * 不要太频繁」。所以这里只问一次、问得具体（把内容原文给用户看），
   * 拿不到问答服务就当拒绝 —— 宁可不记，也不擅自改全局记忆。
   *
   * @returns {Promise<boolean>} 用户是否同意
   */
  async function askToWrite(tctx, area, text) {
    // 每次都要重新取：问答服务可能尚未装载
    let q = null
    try {
      q = tctx.get?.('userQuestions') ?? null
    } catch {
      return false
    }
    if (!q || typeof q.ask !== 'function') return false

    const isGlobal = area === 'global'
    const preview = text.length > 600 ? `${text.slice(0, 600)}…` : text

    const options = [
      { id: 'yes', label: isGlobal ? '写入全局记忆' : '写入工作区记忆' },
      { id: 'no', label: '不用记' },
    ]

    try {
      const answer = await q.ask({
        title: isGlobal ? '要记住这条吗？（全局）' : '要记住这条吗？',
        // 全局记忆会影响每个项目，说明写得更明确
        description: isGlobal
          ? '这条会写进全局记忆，之后每次对话都会带上。如果只是当前项目的细节，选「不用记」更合适。'
          : '这条会写进当前工作区的记忆。',
        questions: [{
          id: 'write',
          header: '确认写入',
          question: `要写入记忆的内容：\n\n${preview}`,
          options,
        }],
      })

      // 回答形状容错：不同版本可能回 answers / selected / 直接数组
      const pick = (a) => {
        if (!a) return null
        if (typeof a === 'string') return a
        if (Array.isArray(a)) return a[0] ?? null
        if (a.answers) {
          const first = Array.isArray(a.answers) ? a.answers[0] : a.answers.write ?? a.answers
          if (Array.isArray(first)) return first[0] ?? null
          if (first && typeof first === 'object') return first.selected?.[0] ?? first.id ?? null
          return first ?? null
        }
        return a.selected?.[0] ?? a.id ?? null
      }

      const chosen = pick(answer)
      return chosen === 'yes'
    } catch {
      // 询问失败按拒绝处理
      return false
    }
  }

  ctx.inject(['tools'], (tctx) => {
    tctx.effect(() => {
      const disposers = []

      // ---- 状态：让模型知道自己有哪些记忆可用
      disposers.push(
        tctx.tools.register({
            name: `${TOOL_PREFIX}memory_status`,
            description:
              'Report the current workspace memory directory and how much it holds. Read-only.',
            parameters: {},
            output: {
              schema: {
                type: 'object',
                properties: {
                  workspaceDir: { type: 'string' },
                  exists: { type: 'boolean' },
                  projectBytes: { type: 'number' },
                  logCount: { type: 'number' },
                  latestDate: { type: 'string' },
                  globalEnabled: { type: 'boolean' },
                  globalPolicy: { type: 'string' },
                  projectPolicy: { type: 'string' },
                },
              },
              render: (_args, value) => textBlock(JSON.stringify(value, null, 2)),
            },
            async execute(_args, exec) {
              const config = await current()
              const policyOf = (p) => `${p?.enabled === false ? '关' : '开'}/${normalizeWriteMode(p?.mode)}/${p?.level ?? 'normal'}`
              const globalPolicy = policyOf(config.memory?.globalWrite)
              const projectPolicy = policyOf(config.memory?.projectWrite)
              const cwd = resolveCwd(tctx, exec?.agent)
              if (!cwd) {
                return {
                  workspaceDir: '', exists: false, projectBytes: 0, logCount: 0,
                  latestDate: '', globalEnabled: false, globalPolicy, projectPolicy,
                }
              }
              const st = await workspaceStatus(cwd)
              return {
                workspaceDir: st.dir,
                exists: st.exists,
                projectBytes: st.projectBytes,
                logCount: st.logCount,
                latestDate: st.latestDate ?? '',
                globalEnabled: Boolean(config.switches?.memory),
                globalPolicy,
                projectPolicy,
              }
            },
        }, {
          // 记忆开关关闭后，工具从模型目录中消失，不再占用 schema token
          when: () => cachedConfig().switches?.memory !== false,
        }),
      )
      // ---- 记录：追加一条工作区日志
      disposers.push(
        tctx.tools.register({
            name: `${TOOL_PREFIX}remember`,
            description:
              'Append one note to memory. Use it for results, decisions and pitfalls worth keeping across sessions. '
              + 'How detailed the note should be is set by the user\'s memory policy, shown in <workspace_memory> and <memory_write_policy>; follow it. '
              + 'Default is this workspace; use area="global" only for preferences that apply to every project '
              + '(and only when the user allows model-written global memory). '
              + 'The memory directory is created on first use.',
            parameters: {
              text: {
                type: 'string',
                description: 'One concise note: a Markdown bullet or a short block.',
              },
              area: {
                type: 'string',
                enum: ['daily', 'project', 'rewrite', 'global'],
                description:
                  'daily (default) appends to today log; project APPENDS to the curated MEMORY.md; '
                  + 'rewrite REPLACES MEMORY.md entirely (only for reorganizing the whole note); '
                  + 'global appends a cross-project preference to the global memory (only when the user allows it).',
              },
            },
            output: {
              schema: {
                type: 'object',
                properties: {
                  path: { type: 'string' },
                  added: { type: 'boolean' },
                  appended: { type: 'boolean' },
                  rewritten: { type: 'boolean' },
                  compressNote: { type: 'string' },
                  redactNote: { type: 'string' },
                  error: { type: 'string' },
                },
              },
              render: (_args, value) => {
                if (value?.error) return textBlock(`未写入：${value.error}`)
                if (!value?.path) return textBlock('未写入')
                if (value.added === false) return textBlock('已在记忆里，未重复写入')
                const how = value.rewritten ? '（整体重写）' : value.appended ? '（追加）' : ''
                return textBlock(`已写入 ${value.path}${how}${value.redactNote || ''}${value.compressNote || ''}`)
              },
            },
            async execute(args, exec) {
              const config = await current()
              if (!config.switches?.memory) return { path: '' }

              let text = String(args?.text ?? '').trim()
              if (!text) return { path: '' }

              // 写入时脱敏（用户要求）。必须在最前面做，理由有三：
              //   1. approve 模式下，用户确认时看到的应该是**脱敏后**的内容 ——
              //      否则等于给了一个「确认把密钥写进去」的机会；
              //   2. 脱敏后再落盘，密钥从来不进文件，也就不进 git、不进压缩；
              //   3. 自动压缩、注入、回读全都基于磁盘内容，源头干净后面就都干净。
              // 关掉开关时完全跳过，不做任何替换。
              let redactNote = ''
              if (config.memory?.redactOnWrite !== false) {
                const red = redactSensitive(text, {
                  maskPhone: config.memory?.redactMaskPhone !== false,
                  maskEmail: config.memory?.redactMaskEmail !== false,
                })
                if (red.total > 0) {
                  text = red.text
                  redactNote = describeRedaction(red.hits)
                }
              }

              const isGlobal = args?.area === 'global'
              // 全局与项目各有一套独立策略：开关 / 模式 / 详略互不影响
              const policy = isGlobal
                ? (config.memory?.globalWrite ?? {})
                : (config.memory?.projectWrite ?? {})

              // 开关：这一侧被关掉就完全不写
              if (policy.enabled === false) return { path: '' }

              const mode = normalizeWriteMode(policy.mode)
              if (mode === 'off') return { path: '' }

              // approve：用 DSH 的提问框真问一次。
              // 只有真问到用户、得到同意才写；问不到（无 UI）就按拒绝处理，
              // 宁可漏记一条，也不要在用户不知情时改全局记忆。
              if (mode === 'approve') {
                const ok = await askToWrite(tctx, args?.area, text)
                if (!ok) return { path: '', declined: true }
              }

              if (isGlobal) {
                const r = await appendGlobalMemory(text)
                if (r.path) invalidateAll(current, cachedConfig)
                // 写入后按体积判断是否自动压缩（用户要求：每次写入后判断）
                // 全局记忆也带上 cwd：近期日志能帮模型判断哪些全局条目还活着
                const gcwd = resolveCwd(tctx, exec?.agent)
                const note = r.added
                  ? await autoCompressIfNeeded(
                      'global', join(configDir(), 'config.json'), exec?.signal, gcwd || undefined,
                    )
                  : ''
                return { path: r.path, added: r.added, compressNote: note, redactNote }
              }

              // 工作区记忆，必须有工作目录
              const cwd = resolveCwd(tctx, exec?.agent)
              if (!cwd) return { path: '' }
              const file = join(memoryDir(cwd), 'MEMORY.md')

              // rewrite：整体重写。只有显式要求整理笔记时才该走这里，
              // 所以要过一道防误删保护。
              if (args?.area === 'rewrite') {
                const guard = await guardShrink(cwd, text)
                if (!guard.ok) {
                  return { path: '', error: guard.reason }
                }
                const path = await rewriteProjectMemory(cwd, text)
                const note = await autoCompressIfNeeded('project', file, exec?.signal, cwd)
                return { path, rewritten: true, compressNote: note, redactNote }
              }

              // project：追加到 MEMORY.md（默认安全行为）
              if (args?.area === 'project') {
                const path = await appendProjectMemory(cwd, text)
                const note = await autoCompressIfNeeded('project', file, exec?.signal, cwd)
                return { path, appended: true, compressNote: note, redactNote }
              }

              // daily：追加到当天日志。日志不参与压缩 —— 它们不进自动注入，不花 token
              return { path: await appendDailyLog(cwd, text), redactNote }
            },
        }, {
          when: () => cachedConfig().switches?.memory !== false,
        }),
      )

      // ---- 读取：按日期翻日志
      disposers.push(
        tctx.tools.register({
            name: `${TOOL_PREFIX}recall`,
            description:
              'Read this workspace curated MEMORY.md and the most recent daily logs. Use it when an earlier decision or result matters to the current task.',
            parameters: {
              days: {
                type: 'number',
                description: 'How many recent daily logs to include. Default 3, max 14.',
              },
            },
            output: {
              schema: { type: 'object', properties: { text: { type: 'string' } } },
              render: (_args, value) => textBlock(value?.text ?? ''),
            },
            async execute(args, exec) {
              const config = await current()
              if (!config.switches?.memory) return { text: '记忆开关已关闭' }
              const cwd = resolveCwd(tctx, exec?.agent)
              if (!cwd) return { text: '当前会话没有工作目录' }
              const days = Math.min(Math.max(Number(args?.days) || 3, 1), 14)
              // wb_recall 是「主动查历史」，与自动注入的取舍不同：
              // 这里按天数取，且给足预算（20 KB），不会被自动注入的小预算卡住。
              // 天数在此只作为「最多翻几天」的上限，实际裁剪交给 buildMemoryContext。
              const memory = await readWorkspaceMemory(cwd, { budgetBytes: 20000, recentDays: days })
              if (!memory.hasAny) return { text: `工作区还没有记忆（${memoryDir(cwd)}）` }
              return { text: buildMemoryContext(memory, 20000) }
            },
        }, {
          when: () => cachedConfig().switches?.memory !== false,
        }),
      )

      return () => {
        for (const d of disposers) {
          try {
            d()
          } catch {
            // 忽略
          }
        }
      }
    }, `${NS}: memory tools`)
  })

  // ------------------------------------------------------- 记忆压缩指令
  //
  // 落点：对话里的指令（加号菜单与自动补全都能进）。
  //
  // 为什么不放设置页：设置页是 Client 侧，拿不到模型。
  // 指令由 Host 执行，能直接读 config、写文件、调用 llm 与 compaction ——
  // 而且 token 从当前会话模型扣，不需要用户额外配 key。
  //
  // 两个指令各压各的（用户明确要求）：
  //   /wb-compress-global   只压全局记忆
  //   /wb-compress-project  只压工作区 MEMORY.md
  // 日志不参与压缩 —— 它们不进自动注入，不花 token。
  //
  // 依赖只声明 commands —— 它是硬依赖，拿不到就没法注册指令。
  // compaction / agents 用 ctx.get() 可选获取：
  //   · compaction 是抽象服务，由具体实现（如 compact-basic 行）挂载，
  //     某些 profile 可能没装；写成硬依赖会让整个 inject 一直 pending，
  //     结果是指令一起消失，用户点都点不到。
  //   · 拿不到时只跳过「顺带压缩上下文」，压缩记忆本身照常工作。
  //
  // 教训：ctx.get() 只能取到**本作用域已声明**的服务。之前只 inject(['commands'])
  // 却去 get('compaction')，永远拿到 undefined，于是「压完顺带压缩上下文」
  // 一次都没生效过，只打印「宿主未提供 compaction」。
  // 正确做法是从父作用域 ctx 取（它声明全了），而不是从注入子作用域 cctx 取。
  ctx.inject(['commands'], (cctx) => {
    const disposers = []

    /**
     * 压完顺带压一次对话上下文（用户要求，可在设置里关）。
     *
     * 注意：这会改写当前会话历史 —— 前面聊的细节会变成摘要。
     * 所以做成配置开关，默认开但用户能关。
     */
    const maybeCompactContext = async (invocation, notes) => {
      const config = await current()
      if (config.memory?.compress?.compactContextAfter === false) {
        notes.push('（未压缩对话上下文：设置里已关闭）')
        return
      }
      const agent = ctx.get?.('agents')?.get?.(invocation.agent.id) ?? invocation.agent
      const hit = findCompaction(ctx, agent)
      if (!hit) {
        // 失败时把诊断信息一起带出来，方便用户回报定位，不再只说「没有实现」
        const diag = [
          `agentPresets=${ctx.get?.('agentPresets') ? '有' : '无'}`,
          `preset=${safePresetId(ctx, agent) ?? '未知'}`,
          `host.compaction=${ctx.get?.('compaction') ? '有' : '无'}`,
        ]
        notes.push(`（当前 agent 组合里没有 compaction 实现，跳过上下文压缩；${diag.join('，')}）`)
        return
      }
      try {
        const r = await hit.svc.compactNow(agent, invocation.signal, invocation.commandId)
        notes.push(r ? `已顺带压缩对话上下文（经 ${hit.via}）` : '对话无需压缩')
      } catch (e) {
        const msg = e?.message || String(e)
        // runMaintenance 在 agent 非 idle 时抛这个，属于预期情形，不该报成 bug
        if (/already has active work/.test(msg)) {
          notes.push('（对话正在处理中，本次未压缩上下文；空闲后再执行一次即可）')
        } else {
          notes.push(`上下文压缩失败：${msg}`)
        }
      }
    }

    /** 压缩全局记忆。 */
    disposers.push(
      cctx.commands.register({
        name: 'wb-compress-global',
        description: '把全局记忆原地精简（去重、合并同类项、删过时结论），不改日志。压完按设置决定是否顺带压缩对话上下文。',
        handler: async (invocation) => {
          const config = await current()
          if (!config.switches?.memory) {
            return { kind: 'error', text: '记忆开关已关闭' }
          }
          const original = String(config.memory?.global ?? '')
          if (!original.trim()) {
            return { kind: 'error', text: '全局记忆是空的，无需压缩。' }
          }
          if (!worthCompressing(original)) {
            return {
              kind: 'success',
              text: `全局记忆只有 ${Buffer.byteLength(original, 'utf8')} 字节，太短，压缩意义不大，已跳过。`,
            }
          }

          const before = Buffer.byteLength(original, 'utf8')
          // 手动指令同样用 80% 阈值标准，与自动压缩保持一致
          const limit = Number(config.memory?.compress?.autoGlobalBytes ?? 0)
          const target = limit > 0 ? Math.floor(limit * 0.8) : Math.floor(before * 0.5)

          // 取当前工作区的近期日志，作为「哪些全局条目还活着」的判断依据
          let gcwd
          try {
            const agent = ctx.get?.('agents')?.get?.(invocation.agent.id) ?? invocation.agent
            gcwd = resolveCwd(cctx, agent) || undefined
          } catch {
            gcwd = undefined
          }

          const res = await compressToTarget('global', original, config, invocation.signal, target, gcwd)
          if (!res.ok) return { kind: 'error', text: `压缩失败：${res.error}` }

          const after = res.after
          if (after >= before) {
            return {
              kind: 'success',
              text: `压缩后没有变小（${before} → ${after} 字节），保持原样未写入。`
            }
          }

          // 写回配置文件
          const next = { ...config, memory: { ...config.memory, global: res.text } }
          await saveConfig(next)
          invalidateAll(current, cachedConfig)

          const notes = [`全局记忆：${before} → ${after} 字节（省 ${before - after}）`]
          if (res.passes === 2) notes.push('（二次压缩）')
          if (res.fellBack) notes.push('（模型不可用，已退回规则压缩）')
          if (limit > 0 && after > target) {
            notes.push(`未达目标 ${target} 字节（阈值 ${limit} 的 80%），内容可能已难以再压缩`)
          }
          if (res.stats?.removed) {
            const d = res.stats.removed
            notes.push(`去掉重复行 ${d.lines}、空行 ${d.blanks}、分隔线 ${d.rules}、重复标题 ${d.dupHeadings}`)
          }
          await maybeCompactContext(invocation, notes)
          return { kind: 'success', text: notes.join('\n') }
        },
      }),
    )

    /** 压缩项目 MEMORY.md。 */
    disposers.push(
      cctx.commands.register({
        name: 'wb-compress-project',
        description: '把当前工作区的 MEMORY.md 原地精简（不是把日志合并进来），不改日志文件。压完按设置决定是否顺带压缩对话上下文。',
        handler: async (invocation) => {
          const config = await current()
          if (!config.switches?.memory) {
            return { kind: 'error', text: '记忆开关已关闭' }
          }
          const agent = ctx.get?.('agents')?.get?.(invocation.agent.id) ?? invocation.agent
          const cwd = resolveCwd(cctx, agent)
          if (!cwd) {
            return { kind: 'error', text: '当前会话没有工作目录，无法定位 MEMORY.md。' }
          }
          const file = join(memoryDir(cwd), 'MEMORY.md')
          let original = ''
          try {
            original = readFileSync(file, 'utf8')
          } catch {
            return { kind: 'error', text: `没有找到 ${file}，无需压缩。` }
          }
          if (!worthCompressing(original)) {
            return {
              kind: 'success',
              text: `MEMORY.md 只有 ${Buffer.byteLength(original, 'utf8')} 字节，太短，压缩意义不大，已跳过。`,
            }
          }

          const before = Buffer.byteLength(original, 'utf8')
          // 手动指令同样用 80% 阈值标准，与自动压缩保持一致
          const limit = Number(config.memory?.compress?.autoProjectBytes ?? 0)
          const target = limit > 0 ? Math.floor(limit * 0.8) : Math.floor(before * 0.5)

          const res = await compressToTarget('project', original, config, invocation.signal, target, cwd)
          if (!res.ok) return { kind: 'error', text: `压缩失败：${res.error}` }

          const after = res.after
          if (after >= before) {
            return {
              kind: 'success',
              text: `压缩后没有变小（${before} → ${after} 字节），保持原样未写入。`,
            }
          }

          if (!writeWithBackup(file, res.text)) {
            return { kind: 'error', text: `写入失败：${file}` }
          }

          const notes = [`MEMORY.md：${before} → ${after} 字节（省 ${before - after}）`, `已备份为 ${file}.bak`]
          if (res.passes === 2) notes.push('（二次压缩）')
          if (res.fellBack) notes.push('（模型不可用，已退回规则压缩）')
          if (limit > 0 && after > target) {
            notes.push(`未达目标 ${target} 字节（阈值 ${limit} 的 80%），内容可能已难以再压缩`)
          }
          if (res.stats?.removed) {
            const d = res.stats.removed
            notes.push(`去掉重复行 ${d.lines}、空行 ${d.blanks}、分隔线 ${d.rules}、重复标题 ${d.dupHeadings}`)
          }
          await maybeCompactContext(invocation, notes)
          return { kind: 'success', text: notes.join('\n') }
        },
      }),
    )

    cctx.effect(() => () => {
      for (const d of disposers) {
        try {
          d()
        } catch {
          // 忽略
        }
      }
    })
  })

  // ------------------------------------------------------- 设置 HTTP 桥

  ctx.inject(['webServer'], (sctx) => {
    sctx.effect(() => {
      const routes = buildBridgeRoutes(sctx, current, skillProvider, cachedConfig)
      const disposers = routes.map((route) => sctx.webServer.register(route))
      return () => {
        for (const d of disposers) {
          try {
            d()
          } catch {
            // 忽略
          }
        }
      }
    }, `${NS}: settings bridge`)
  })
}

/**
 * 深合并：只覆盖 body 真正带来的字段，其余保留。
 * 数组按整体替换（技能目录列表就是这种语义），不逐项合并。
 */
function deepMerge(base, patch) {
  const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
  if (!isObj(base) || !isObj(patch)) return patch === undefined ? base : patch
  const out = { ...base }
  for (const key of Object.keys(patch)) {
    const b = base[key]
    const p = patch[key]
    out[key] = isObj(b) && isObj(p) ? deepMerge(b, p) : p
  }
  return out
}

/**
 * 解析会话的工作目录。
 *
 * 契约要点：
 *   - sessions 服务用 get(id) 取 Session（没有 binding 方法）；
 *   - workingDirectory.get() 接收 **Session**，不是 Agent；
 *   - Agent 接口只有 id，没有 cwd 字段。
 *
 * 之前的写法两条路都断了：sessions.binding 不存在（可选调用静默返回
 * undefined），agent.cwd 也不存在，于是永远返回 null、记忆写不进去。
 *
 * 拿不到就返回 null，由调用方跳过；绝不回退到 process.cwd()，
 * 那会把记忆写到 DSH 进程目录这种与工作区无关的地方。
 */
function resolveCwd(ctx, agent) {
  const agentId = agent?.id
  if (!agentId) return null
  try {
    const sessions = ctx.get?.('sessions')
    const wd = ctx.get?.('workingDirectory')
    if (!sessions || !wd) return null
    const session = sessions.get?.(agentId)
    if (!session) return null
    const dir = wd.get?.(session)
    if (typeof dir === 'string' && dir) return dir
  } catch {
    // 服务不可用
  }
  return null
}

/**
 * 找到真正能用的 compaction 实现。
 *
 * 为什么不能只 `ctx.get('compaction')`：
 *   官方 agent-preset 会把 compaction 放进 `cordis:group` 并 `isolate: compaction`。
 *   isolate 之后组内的服务对组外不可见 —— 于是 Host 层 `ctx.get('compaction')`
 *   永远是 undefined，哪怕进程里明明装好了 compaction-basic。
 *   官方注解写得很直接：组外的普通 Context 查找（**包括 agent.ctx**）
 *   仍然选择 Host realm —— "it does not change ordinary service lookup" ——
 *   只有 `agentPresets.serviceFor()` 会去查那份保留的组合。
 *
 * 所以顺序是：先问 agentPresets（唯一能穿透隔离的正路），
 * 再退回 agent.ctx / 父 ctx（profile 没做预设隔离时够用）。
 *
 * 每层都做类型检查，拿到没有 compactNow 的东西等于没拿到。
 */
function findCompaction(ctx, agent) {
  const usable = (svc, via) =>
    (svc && typeof svc.compactNow === 'function' ? { svc, via } : null)

  // 1. 穿透 preset 隔离组的正路
  try {
    const hit = usable(ctx.get?.('agentPresets')?.serviceFor?.(agent, 'compaction'), 'preset')
    if (hit) return hit
  } catch {
    // serviceFor 在 agent 未绑定 preset 时会抛，忽略
  }

  // 2. agent 自己的作用域（未做隔离的 profile）
  try {
    const hit = usable(agent?.ctx?.get?.('compaction'), 'agent.ctx')
    if (hit) return hit
  } catch {
    // ignore
  }

  // 3. Host 父作用域
  try {
    return usable(ctx.get?.('compaction'), 'host')
  } catch {
    return null
  }
}

/** 读当前 agent 绑定的 preset id，仅用于诊断文案，拿不到就返回 null。 */
function safePresetId(ctx, agent) {
  try {
    return ctx.get?.('agentPresets')?.presetForSession?.(agent?.session) ?? null
  } catch {
    return null
  }
}

function writeJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  const MAX = 1024 * 1024
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX) return undefined
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return undefined
  }
}

/**
 * 桥路由。webServer 的路由是 Node 原生形状：
 *   { kind: 'exact', path, handler(req, res) }
 * handler 需要自己 writeHead/end，不返回 Response。
 *
 *   GET  /api/dsh-workbuddy-bridge/config   读配置
 *   POST /api/dsh-workbuddy-bridge/config   写配置
 *   POST /api/dsh-workbuddy-bridge/scan     扫描用户选中的 WorkBuddy 目录
 *   POST /api/dsh-workbuddy-bridge/skills   列出某目录下的技能
 */
function buildBridgeRoutes(_ctx, current, skillProvider, cachedConfig) {
  return [
    {
      kind: 'exact',
      path: `${BRIDGE_PREFIX}/config`,
      handler: async (req, res) => {
        if (req.method === 'GET') {
          const config = await current()
          writeJson(res, 200, {
            config,
            styles: STYLES.map((s) => ({ id: s.id, label: s.label })),
            dir: configDir(),
          })
          return
        }
        if (req.method === 'POST') {
          const body = await readJsonBody(req)
          if (!body || typeof body !== 'object') {
            writeJson(res, 400, { error: 'invalid body' })
            return
          }
          // 合并基准必须是磁盘上的最新值，不能是缓存快照，
          // 否则刚写入的字段会被旧快照盖回去（表现为「写成功但读回是空的」）。
          current.invalidate?.()
          // 深合并：前端若只提交 {switches:{memory:false}}，
          // 浅合并会把整个 switches 替换掉，persona/instructions 开关就丢了。
          const merged = deepMerge(await current(), body)
          await saveConfig(merged)
          // 保存后立刻作废两个读取器的缓存：同步读取器供提示词与工具 when 用，
          // 不作废的话面板改了设置、提示词却还是旧值，要等 TTL 才生效。
          invalidateAll(current, cachedConfig)
          writeJson(res, 200, { ok: true, config: await current() })
          return
        }
        writeJson(res, 405, { error: 'method not allowed' })
      },
    },
    {
      kind: 'exact',
      path: `${BRIDGE_PREFIX}/scan`,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: 'method not allowed' })
          return
        }
        const body = await readJsonBody(req)
        const root = typeof body?.root === 'string' ? body.root.trim() : ''
        if (!root) {
          writeJson(res, 400, { error: '缺少目录' })
          return
        }
        if (!(await looksLikeWorkBuddyRoot(root))) {
          writeJson(res, 200, { ok: false, notes: ['该目录不像 WorkBuddy 数据目录'], scan: null })
          return
        }
        writeJson(res, 200, { ok: true, scan: await scanRoot(root) })
      },
    },
    {
      // 设置页用：列出所有已配置目录里的可用技能 + 各自开关状态。
      //
      // 与 POST /skills 的区别：那个是「扫描某个目录看看有什么」，
      // 用于选目录时的预览；这个是「读当前配置下真正生效的技能」，
      // 用于设置页的开关列表。只返回 usable 的 —— 坏技能不列出，
      // 免得清单被噪声撑长（用户已确认）。
      kind: 'exact',
      path: `${BRIDGE_PREFIX}/skill-list`,
      handler: async (req, res) => {
        if (req.method !== 'GET') {
          writeJson(res, 405, { error: 'method not allowed' })
          return
        }
        try {
          const config = await current()
          const dirs = Array.isArray(config.skills?.dirs) ? config.skills.dirs : []
          const disabled = new Set(
            Array.isArray(config.skills?.disabled) ? config.skills.disabled : [],
          )

          const items = []
          const seen = new Set()
          for (const dir of dirs) {
            const found = await listSkills(dir)
            for (const sk of found) {
              if (!sk.usable) continue
              // 多个目录可能有同名技能，按名字去重（provider 里也是按 name 索引的）
              if (seen.has(sk.name)) continue
              seen.add(sk.name)
              items.push({
                name: sk.name,
                description: sk.description || '',
                dir,
                // enabled 由 disabled 反推：黑名单里有就是关的
                enabled: !disabled.has(sk.name),
              })
            }
          }
          items.sort((a, b) => a.name.localeCompare(b.name))

          writeJson(res, 200, {
            ok: true,
            skills: items,
            total: items.length,
            enabled: items.filter((s) => s.enabled).length,
            dirs,
          })
        } catch (e) {
          writeJson(res, 500, { ok: false, error: e?.message ?? String(e) })
        }
      },
    },
    {
      kind: 'exact',
      path: `${BRIDGE_PREFIX}/skills`,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: 'method not allowed' })
          return
        }
        const body = await readJsonBody(req)
        const dir = typeof body?.dir === 'string' ? body.dir.trim() : ''
        if (!dir) {
          writeJson(res, 400, { error: '缺少目录' })
          return
        }
        const skills = await listSkills(dir)
        writeJson(res, 200, {
          ok: true,
          skills,
          usable: skills.filter((s) => s.usable).length,
          skipped: skills.filter((s) => !s.usable).length,
        })
      },
    },
    {
      // 自检：直接调用 skill provider 的 list()，验证它产出的候选是否合法。
      // 这比"等新会话看技能列表"可靠得多——能看到真实返回值而非猜测。
      kind: 'exact',
      path: `${BRIDGE_PREFIX}/skill-provider`,
      handler: async (req, res) => {
        if (req.method !== 'GET') {
          writeJson(res, 405, { error: 'method not allowed' })
          return
        }
        try {
          const result = await skillProvider.list()
          writeJson(res, 200, {
            ok: true,
            provider: skillProvider.name,
            complete: result.complete,
            count: result.candidates.length,
            candidates: result.candidates.map((c) => ({
              name: c.name,
              description: c.description,
              invocation: c.invocation,
              source: c.source,
              path: c.path,
            })),
          })
        } catch (e) {
          writeJson(res, 500, { ok: false, error: e?.message ?? String(e) })
        }
      },
    },
  ]
}
