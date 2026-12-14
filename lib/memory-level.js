/**
 * dsh-workbuddy-bridge — 记忆写入详略档位。
 *
 * 为什么需要：
 *   记忆是长期累积的，写得越细，日后每次会话注入的 token 越多。
 *   但「写多细」在不同场景下要求不同：
 *     - 只想记个结论 → 极简就够
 *     - 排查一个复杂 bug → 详细才有价值
 *   所以做成四档，让用户在设置里按需切换。
 *
 * 关键设计约束（用户明确要求）：
 *   1. 档位只管**写入**时的详略，不改已有记忆。切档不会重写历史内容，
 *      避免自动压缩把意思改坏。
 *   2. 「极简」不是要求用文言文语法，而是**压缩到极致**——
 *      能省的字全省，只保留信息骨架。
 *   3. 不写死字数上限，只给语义描述。字数硬指标会让模型为了凑数
 *      删掉关键信息，语义引导更稳。
 *
 * 传递方式：
 *   档位不进工具参数（模型看不到档位本身），而是拼进
 *   `<workspace_memory>` 段的指南文字里。
 *   这样模型读到的就是「当前该写多细」的自然语言说明。
 */

/** 四档定义。id 用于配置存取，guide 是拼进提示词的原话。 */
export const MEMORY_LEVELS = [
  {
    id: 'terse',
    label: { zh: '极简', en: 'Terse' },
    // 用户原话：不是文言文，是「极简如文言文」——压到极致
    guide: [
      '【记忆详略：极简】',
      '写记忆时压到极致：只留结论与关键标识，能省的字全省，像短札一样。',
      '不写背景、不写过程、不写理由，只写「做了什么 / 结论是什么」。',
      '宁可少写一条，也不要写长。',
    ].join('\n'),
  },
  {
    id: 'brief',
    label: { zh: '简略', en: 'Brief' },
    guide: [
      '【记忆详略：简略】',
      '只记要点：结论 + 必要的上下文线索，一两句说清。',
      '不复述过程，不展开论证。',
    ].join('\n'),
  },
  {
    id: 'normal',
    label: { zh: '默认', en: 'Normal' },
    guide: [
      '【记忆详略：默认】',
      '完整记下结论与关键过程：做了什么、为什么这么做、结果如何。',
      '保留日后回看会用到的细节，但不铺陈无关内容。',
    ].join('\n'),
  },
  {
    id: 'detailed',
    label: { zh: '详细', en: 'Detailed' },
    guide: [
      '【记忆详略：详细】',
      '尽量记全：背景、方案取舍、踩过的坑、验证方式都写下来。',
      '宁长勿缺，日后排查同类问题时会省很多时间。',
    ].join('\n'),
  },
]

/** 默认档位。选「默认」是因为它对应原本的写入行为，切档不改变老用户预期。 */
export const DEFAULT_MEMORY_LEVEL = 'normal'

/** 合法的档位 id 集合。 */
export const MEMORY_LEVEL_IDS = MEMORY_LEVELS.map((l) => l.id)

/**
 * 规范化档位 id：非法值一律回落到默认档。
 * @param {unknown} id
 * @returns {string}
 */
export function normalizeMemoryLevel(id) {
  return typeof id === 'string' && MEMORY_LEVEL_IDS.includes(id) ? id : DEFAULT_MEMORY_LEVEL
}

/**
 * 取某一档的指南文字；档位非法或缺失时用默认档。
 * @param {unknown} id
 * @returns {string}
 */
export function memoryLevelGuide(id) {
  const level = MEMORY_LEVELS.find((l) => l.id === normalizeMemoryLevel(id))
  return level ? level.guide : ''
}

/**
 * 给设置面板用的轻量清单（只含 id 与本地化标签）。
 * @returns {Array<{id: string, label: object}>}
 */
export function listMemoryLevels() {
  return MEMORY_LEVELS.map((l) => ({ id: l.id, label: l.label }))
}

// ------------------------------------------------------------ 写入模式

/**
 * 三档写入模式。
 *
 * 原本有四档，`turnEnd`（会话收尾时集中写）已取消 ——
 * 判定「会话何时收尾」不可靠，且用户明确说不要这个选项。
 *
 * 三档的实际行为差异必须是真的：
 *   auto    直接写盘
 *   approve 先用提问框征求意见，同意才写（只有全局记忆用得上）
 *   off     完全不写
 */
export const WRITE_MODES = [
  {
    id: 'auto',
    label: { zh: '全自动', en: 'Automatic' },
    hint: '判断值得记就直接写，不打断你。',
  },
  {
    id: 'approve',
    label: { zh: '批准后写', en: 'Ask first' },
    hint: '先用提问框问你一次，同意后才写。',
  },
  {
    id: 'off',
    label: { zh: '不写入', en: 'Off' },
    hint: '只在你明确要求时才写。',
  },
]

export const DEFAULT_WRITE_MODE = 'auto'

export const WRITE_MODE_IDS = WRITE_MODES.map((m) => m.id)

/** 规范化写入模式；非法值回落默认。 */
export function normalizeWriteMode(id) {
  return typeof id === 'string' && WRITE_MODE_IDS.includes(id) ? id : DEFAULT_WRITE_MODE
}

/** 给设置面板用的轻量清单。 */
export function listWriteModes() {
  return WRITE_MODES.map((m) => ({ id: m.id, label: m.label, hint: m.hint }))
}
