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
import { memoryLevelGuide } from './memory-level.js'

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
 * @param {string} cwd        当前工作区的绝对路径
 * @param {object} memory     readWorkspaceMemorySync() 的返回值
 * @param {number} budget     正文预算（字节）
 * @param {string} [level]    记忆写入详略档位 id，见 memory-level.js
 * @returns {string} 没有工作区或开关关闭时返回空串
 */
export function buildWorkspaceMemorySection(cwd, memory, budget = 6000, level) {
  if (!cwd) return ''

  const lines = [
    '<workspace_memory>',
    `当前工作区的记忆存放在 ${cwd}\\.workbuddy\\memory\\ 目录下：MEMORY.md 是精炼笔记，YYYY-MM-DD.md 是每日日志。`,
    '需要更早的上下文时用 wb_recall 读取；没有相关历史就跳过，不必每次翻。',
  ]

  // 写入详略档位：拼在「怎么写」这句之前，模型读到的就是当前该写多细。
  // 档位只管写入，不改已有内容 —— 这是用户明确要求的，避免自动压缩改坏意思。
  const guide = memoryLevelGuide(level)
  if (guide) {
    lines.push('完成实质性工作后，可用 wb_remember 追加一条日志。' + guide)
  } else {
    lines.push('完成实质性工作后，可用 wb_remember 追加一条日志。')
  }

  const body = memory?.hasAny
    ? buildMemoryBody(memory, budget)
    : ''
  if (body) {
    lines.push('', body)
  }

  lines.push('</workspace_memory>')
  return lines.join('\n')
}

/** 只产出正文（项目笔记 + 最近日志），不含外层的指南文字。 */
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

  let text = parts.join('\n\n')
  if (Buffer.byteLength(text, 'utf8') > budgetBytes) {
    let cut = text
    while (Buffer.byteLength(cut, 'utf8') > budgetBytes - 100 && cut.length > 0) {
      cut = cut.slice(0, Math.floor(cut.length * 0.9))
    }
    text = `${cut}\n...[已截断，完整内容见 ${memory.dir}]`
  }
  return text
}

/** 工作区记忆段的引导语（正文由 workspace-memory 生成）。 */
export function buildWorkspaceMemoryGuide() {
  return [
    '<workspace_memory>',
    '当前工作区的记忆存放在该工作区的 .workbuddy/memory/ 目录下：MEMORY.md 是精炼笔记，YYYY-MM-DD.md 是每日日志。',
    '需要更早的上下文时用 wb_recall 读取；没有相关历史就跳过，不必每次翻。',
    '完成实质性工作后，可用 wb_remember 追加一条日志。',
    '</workspace_memory>',
  ].join('\n')
}
