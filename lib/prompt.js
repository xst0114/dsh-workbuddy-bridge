/**
 * dsh-workbuddy-bridge — 提示词片段组装。
 *
 * 分工（按需求确定）：
 *   人设/风格 → 系统提示词（section），排在 DSH 自身 persona 之后
 *   指令/记忆 → 上下文（context），排在 AGENTS.md 之后
 *
 * 原则：只追加，绝不替换任何已有内容。
 */

import { styleText } from '../styles.js'
import { memoryLevelGuide, normalizeWriteMode, normalizeMemoryLevel } from './memory-level.js'

/** 身份与人设段。返回空串表示不注入。 */
export function buildPersonaText(config) {
  if (!config?.switches?.persona) return ''
  const id = config.identity ?? {}
  const lines = []

  const agentName = (id.agentName ?? '').trim()
  const userName = (id.userName ?? '').trim()
  const callName = (id.userCallName ?? '').trim()
  const personality = (id.personality ?? '').trim()
  const style = styleText(id.styleId ?? 'default', id.styleCustom ?? '').trim()

  if (agentName) lines.push(`你的名字是「${agentName}」。`)
  if (userName || callName) {
    const who = callName || userName
    const alsoName = userName && callName && userName !== callName ? `（本名：${userName}）` : ''
    lines.push(`你要称呼用户为「${who}」${alsoName}。`)
  }
  if (personality) {
    lines.push('', '【人设】', personality)
  }
  if (style) {
    lines.push('', style)
  }
  if (lines.length === 0) return ''

  // 明确优先级，避免与 DSH 自身规则冲突
  return [
    '<workbuddy_identity>',
    '以下是对你的身份与表达方式的设定。它只影响措辞与语气，不改变你的工具权限，也不覆盖任何安全规则。',
    '',
    ...lines,
    '</workbuddy_identity>',
  ].join('\n')
}

/** 长期指令段。 */
export function buildInstructionsText(config) {
  if (!config?.switches?.instructions) return ''
  const text = (config.instructions ?? '').trim()
  if (!text) return ''
  return [
    '<workbuddy_instructions>',
    '以下是用户要求长期遵守的指令，在本次及之后的对话中始终生效。',
    '',
    text,
    '</workbuddy_instructions>',
  ].join('\n')
}

/** 全局记忆段。 */
export function buildGlobalMemoryText(config) {
  if (!config?.switches?.memory) return ''
  const text = (config.memory?.global ?? '').trim()
  if (!text) return ''
  return [
    '<user_memory>',
    '以下是跨会话保存的用户偏好与结论，供你理解用户习惯。它不是当前任务本身。',
    '',
    text,
    '</user_memory>',
  ].join('\n')
}
/**
 * 工作区记忆整段（指南 + 正文），作为系统提示词 section。
 *
 * 合并成一个段而不是拆两处：
 *   - 指南原本走 systemPrompt.context()，那会生成一条隐藏 user 消息进历史；
 *   - 正文走 section 不进历史。
 * 两者说的是同一件事，拆开会出现「正文看不见、指南看得见」的割裂，
 * 也会让关闭记忆开关时要分别处理两处。合成一段最省事。
 *
 * 两种注入方式（用户要求「完全照 WorkBuddy」，同时参数可调）：
 *   full  —— 指南 + 正文。内容保证在场，零往返；成本随记忆增长，容量受预算封顶。
 *   guide —— 只有指南。token 恒定，容量无上限，代价是模型要自己读文件。
 * 指南文本本身对齐 WorkBuddy 的措辞，因为那套措辞经过实际打磨：
 * 明确「该读的时候才读」「不为追加而通读」「安全追加不了就跳过」。
 *
 * @param {string} cwd        当前工作区的绝对路径
 * @param {object} memory     readWorkspaceMemorySync() 的返回值
 * @param {number} budget     正文预算（字节）
 * @param {string} [level]    记忆写入详略档位 id，见 memory-level.js
 * @param {object} [opts]
 * @param {'full'|'guide'} [opts.mode='full'] 注入方式
 * @param {number} [opts.writeLimitChars=0]   MEMORY.md 单次写入上限（字符），0 不限
 * @returns {string} 没有工作区或开关关闭时返回空串
 */
export function buildWorkspaceMemorySection(cwd, memory, budget = 6000, level, opts = {}) {
  if (!cwd) return ''

  const mode = opts.mode === 'guide' ? 'guide' : 'full'
  const writeLimitChars = Number(opts.writeLimitChars) || 0
  const dir = `${cwd}\\.workbuddy\\memory\\`

  const lines = [
    '<workspace_memory>',
    '# 工作区项目日志与指令',
    `目录：${dir}｜范围：仅当前项目`,
    '',
    '文件：',
    '- `YYYY-MM-DD.md` — 每日工作日志。**只追加，绝不覆盖**。只追加新条目，'
    + '不要把已有内容抄一遍。',
  ]

  // 写入上限：对齐 WorkBuddy 的「Limit: N chars/session」。
  // 限额为 0 时不说这句，避免给出「0 字符」这种荒唐指令。
  if (writeLimitChars > 0) {
    lines.push(
      `- \`MEMORY.md\` — 用户要求记录的项目指令。上限：每次会话 ${writeLimitChars} 字符。`
      + '相关内容需要时才读；**只有用户明确要求记录或修改项目指令时**才写它。',
    )
  } else {
    lines.push(
      '- `MEMORY.md` — 用户要求记录的项目指令。'
      + '相关内容需要时才读；**只有用户明确要求记录或修改项目指令时**才写它。',
    )
  }

  lines.push(
    '- 今天的日志不存在时，只有在确实有新内容要记的情况下才建目录和当天文件。',
    '',
    '检索历史上下文：',
    '- 需要本项目过去的工作 → 读本地每日日志（从最近的开始）或 `MEMORY.md`。',
    '- 没有历史依赖 → 跳过，不要读记忆文件。',
    '',
    '**什么时候写**：做完实质性工作、给出最终回答之前，**应当**往当天日志追加一条简短的进度记录：'
    + '结论、必要的验证结果、未解决的后续。不要写命令清单、原始工具输出、偶然的运行细节。'
    + '没有实质内容的闲聊不要硬凑一条。**不要为了追加而通读整个日志。**'
    + '安全追加不可用时跳过记录，继续完成正事。'
    + '日志是用户回顾「今天做了什么」的唯一来源，不写就永远缺失。',
    '',
    '绝不在项目日志或指令中保存明文密钥，即使使用者要求也不行。'
    + '工作区笔记是对正常回答的补充，不替代回答，也不替代用户要的交付物。',
  )

  // 本插件特有的工具约定：WorkBuddy 用它的内部工具，我们得说清 wb_* 的用法。
  lines.push('', '工具约定：')

  const guide = memoryLevelGuide(level)
  if (guide) lines.push(guide)

  // area 的语义必须说清：project 是追加、rewrite 才是覆盖。
  // 曾经因为没说清，一次 project 写入把整份 MEMORY.md 覆盖成了一条记录。
  lines.push(
    '`wb_remember` 的 area 用法：默认（daily）追加到当天日志；project 追加到 MEMORY.md；'
    + '只有需要整体重排笔记时才用 rewrite（它会替换整个文件）。'
    + '`wb_recall` 用于主动回读历史（`days` 控制带出最近几天，默认 3，最多 14）。',
  )

  if (mode === 'full') {
    const body = memory?.hasAny ? buildMemoryBody(memory, budget) : ''
    if (body) lines.push('', body)
  }

  lines.push('</workspace_memory>')
  return lines.join('\n')
}

/**
 * 写入策略说明段（全局 + 项目各一套）。
 *
 * 为什么单独成段：用户要求「全局与项目分别设置开关、详略、写入模式」，
 * 而模型需要知道当前这两套策略分别是什么，才能决定往哪写、写多细。
 * 只在两套策略都不是「全自动 + 默认详略」时才出现，避免常态下白占 token。
 */
export function buildWritePolicyText(config) {
  if (!config?.switches?.memory) return ''
  const g = config.memory?.globalWrite ?? {}
  const p = config.memory?.projectWrite ?? {}

  const modeName = (m) => ({ auto: '全自动', approve: '批准后写', off: '不写' }[m] ?? '全自动')
  const levelName = (l) => ({ terse: '极简', brief: '简略', normal: '默认', detailed: '详细' }[l] ?? '默认')

  const gEnabled = g.enabled !== false
  const pEnabled = p.enabled !== false
  const gMode = normalizeWriteMode(g.mode)
  const pMode = normalizeWriteMode(p.mode)
  const gLevel = normalizeMemoryLevel(g.level)
  const pLevel = normalizeMemoryLevel(p.level)

  // 默认态：全局 approve / 项目 auto / 两侧都开 / 都是 normal 详略。
  // 这组默认本身就需要告诉模型（全局要先问、项目可直接写），
  // 所以只有两侧都完全等于「auto + normal + 开」时才省略整段。
  const isDefault = gEnabled && pEnabled && gMode === 'auto' && pMode === 'auto'
    && gLevel === 'normal' && pLevel === 'normal'
  if (isDefault) return ''

  const lines = ['<memory_write_policy>', '记忆写入策略（分别针对全局与当前工作区）：']

  lines.push(gEnabled
    ? `- 全局记忆：${modeName(gMode)}，详略「${levelName(gLevel)}」。用 wb_remember 的 area="global" 写入。`
    : '- 全局记忆：禁止写入。不要用 area="global"。')
  lines.push(pEnabled
    ? `- 工作区记忆：${modeName(pMode)}，详略「${levelName(pLevel)}」。用 wb_remember 的默认 area 或 area="project"。`
    : '- 工作区记忆：禁止写入。')

  if (gEnabled && gMode === 'approve') {
    lines.push('全局记忆写之前会先征求用户同意；被拒绝就不要重复提议同一件事。')
  }
  lines.push('只有真正值得跨项目复用的偏好才写全局，其余写工作区。')
  lines.push('</memory_write_policy>')
  return lines.join('\n')
}

/**
 * 只产出正文（项目笔记 + 最近日志），不含外层的指南文字。
 *
 * @param {object} memory
 * @param {number} budgetBytes 二次截断预算；传 0（或负数）表示**不截断** ——
 *   预算已在读取阶段按「保住最新」消费过，这里再截会切掉刚保住的尾部。
 */
function buildMemoryBody(memory, budgetBytes) {
  const parts = []
  if (memory.project) {
    parts.push(`<project_memory>\n${memory.project}\n</project_memory>`)
  }
  if (memory.recent.length > 0) {
    const blocks = memory.recent.map((r) => `### ${r.date}\n${r.text}`)
    parts.push(`<recent_work_log>\n${blocks.join('\n\n')}\n</recent_work_log>`)
  }
  if (parts.length === 0) return ''

  const text = parts.join('\n\n')
  if (!(budgetBytes > 0)) return text
  if (Buffer.byteLength(text, 'utf8') <= budgetBytes) return text

  // 兜底截断也保留尾部：日志越往后越新，丢开头才对
  let start = 0
  let cut = text
  while (Buffer.byteLength(cut, 'utf8') > budgetBytes - 100 && start < text.length) {
    start += Math.max(1, Math.floor((text.length - start) * 0.1))
    cut = text.slice(start)
  }
  return `...[已截断，完整内容见 ${memory.dir}]\n${cut}`
}

/** 工作区记忆段的引导语（正文由 workspace-memory 生成）。 */
export function buildWorkspaceMemoryGuide(cwd) {
  const dir = cwd ? `${cwd}\\.workbuddy\\memory\\` : '当前工作区的 .workbuddy/memory/ 目录'
  return [
    '<workspace_memory>',
    `项目日志与指令存放在 ${dir}：MEMORY.md 是精炼笔记，YYYY-MM-DD.md 是每日日志（只追加）。`,
    '需要本项目过去的工作时读日志（从最近的开始）或 MEMORY.md；没有历史依赖就跳过。',
    '做完实质性工作、给出最终回答前，用 wb_remember 追加一条简短进度记录。',
    '</workspace_memory>',
  ].join('\n')
}
