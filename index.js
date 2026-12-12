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

import { loadConfig, saveConfig, configDir, readConfigSync } from './lib/store.js'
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
  writeProjectMemory,
  workspaceStatus,
  memoryDir,
} from './lib/workspace-memory.js'
import {
  buildPersonaText,
  buildInstructionsText,
  buildGlobalMemoryText,
  buildWorkspaceMemorySection,
} from './lib/prompt.js'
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

                const memory = readWorkspaceMemorySync(cwdCache, {
                  recentDays: config.memory?.recentDays ?? 3,
                })
                return buildWorkspaceMemorySection(
                  cwdCache,
                  memory,
                  config.memory?.residentBudgetBytes ?? 6000,
                  // 写入详略档位：只影响「以后怎么记」，不改已有内容
                  config.memory?.level,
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
                },
              },
              render: (_args, value) => textBlock(JSON.stringify(value, null, 2)),
            },
            async execute(_args, exec) {
              const config = await current()
              const cwd = resolveCwd(tctx, exec?.agent)
              if (!cwd) return { workspaceDir: '', exists: false, projectBytes: 0, logCount: 0, latestDate: '', globalEnabled: false }
              const st = await workspaceStatus(cwd)
              return {
                workspaceDir: st.dir,
                exists: st.exists,
                projectBytes: st.projectBytes,
                logCount: st.logCount,
                latestDate: st.latestDate ?? '',
                globalEnabled: Boolean(config.switches?.memory),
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
              'Append one note to this workspace memory. Use it for results, decisions and pitfalls worth keeping across sessions. '
              + 'How detailed the note should be is set by the user\'s memory-level preference shown in <workspace_memory>; follow it. '
              + 'The memory directory is created on first use.',
            parameters: {
              text: {
                type: 'string',
                description: 'One concise note: a Markdown bullet or a short block.',
              },
              area: {
                type: 'string',
                enum: ['daily', 'project'],
                description:
                  'daily (default) appends to today log; project rewrites the curated MEMORY.md instead.',
              },
            },
            output: {
              schema: {
                type: 'object',
                properties: { path: { type: 'string' } },
              },
              render: (_args, value) => textBlock(value?.path ? `已写入 ${value.path}` : '未写入'),
            },
            async execute(args, exec) {
              const config = await current()
              if (!config.switches?.memory) return { path: '' }
              const mode = config.memory?.writeMode ?? 'approve'
              if (mode === 'off') return { path: '' }
              const cwd = resolveCwd(tctx, exec?.agent)
              if (!cwd) return { path: '' }
              const text = String(args?.text ?? '').trim()
              if (!text) return { path: '' }
              if (args?.area === 'project') {
                return { path: await writeProjectMemory(cwd, text) }
              }
              return { path: await appendDailyLog(cwd, text) }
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
              const memory = await readWorkspaceMemory(cwd, { recentDays: days })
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
