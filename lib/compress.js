/**
 * dsh-workbuddy-bridge — 记忆压缩。
 *
 * 用户明确的两个要点：
 *   1. 「在原有 memory 的基础上压缩」—— 原地瘦身，**不是**把日志内容搬进 MEMORY.md
 *   2. 「三个各压各的」—— 全局记忆、MEMORY.md 各自独立压缩，日志不参与
 *
 * 所以这里只做两件事：给定一段文本，返回压缩后的文本。
 * 读哪个文件、写回哪里，由调用方（index.js）决定。
 *
 * 两种引擎：
 *   rules —— 纯程序，零 token：去重行、删空行、合并重复标题、去掉纯装饰行
 *   model —— 交给模型做语义压缩（保留结论、合并同类项、删过时内容）
 *
 * 为什么规则压缩也要认真写：它是 model 档不可用时的兜底，
 * 而且用户会拿它和 model 档对比效果，太粗糙会显得这个功能没用。
 */

/**
 * 规则压缩：把文本瘦身。
 *
 * 保守原则 —— 只删明确冗余的东西：
 *   - 完全重复的行（保留首次出现）
 *   - 连续空行压成一个
 *   - 只有分隔线的行（---、***、===）
 *   - 重复的 Markdown 标题
 * 不做的事：不删任何有实际内容的行，不改写措辞，不重排顺序。
 * 这样即使规则压缩也「只减不伤」。
 *
 * @param {string} text
 * @returns {{text: string, before: number, after: number, removed: object}}
 */
export function compressByRules(text) {
  const raw = String(text ?? '')
  const before = Buffer.byteLength(raw, 'utf8')
  if (!raw.trim()) {
    return { text: raw, before, after: before, removed: { lines: 0, blanks: 0, rules: 0, dupHeadings: 0 } }
  }

  const lines = raw.split(/\r?\n/)
  const seenLines = new Set()
  const seenHeadings = new Set()
  const out = []
  const removed = { lines: 0, blanks: 0, rules: 0, dupHeadings: 0 }
  let blankRun = 0

  for (const line of lines) {
    const trimmed = line.trim()

    // 纯空行：连续空行压成一个
    if (trimmed === '') {
      blankRun++
      if (blankRun > 1) {
        removed.blanks++
        continue
      }
      out.push('')
      continue
    }
    blankRun = 0

    // 纯分隔线：没有语义，直接丢
    if (/^([-*_=])\1{2,}$/.test(trimmed)) {
      removed.rules++
      continue
    }

    // 重复标题：同名标题只留第一个
    const h = /^(#{1,6})\s+(.*)$/.exec(trimmed)
    if (h) {
      const key = h[2].trim().toLowerCase()
      if (seenHeadings.has(key)) {
        removed.dupHeadings++
        continue
      }
      seenHeadings.add(key)
      out.push(line)
      continue
    }

    // 完全重复的行：只留第一次。
    //
    // 门槛 4 个字符：短于这个的多半是「- 是」「1.」这类列表标记或连接词，
    // 重复出现不代表冗余（可能是两个不同段落各自的条目）。
    // 「- 跑测试」这样的 5 字符条目仍然会去重 —— 它是实质内容，
    // 在同一次压缩里出现两遍就是重复。
    if (trimmed.length >= 4) {
      if (seenLines.has(trimmed)) {
        removed.lines++
        continue
      }
      seenLines.add(trimmed)
    }
    out.push(line)
  }

  // 去掉尾部多余空行
  while (out.length > 0 && out[out.length - 1].trim() === '') out.pop()

  const result = out.join('\n')
  return {
    text: result,
    before,
    after: Buffer.byteLength(result, 'utf8'),
    removed,
  }
}

/**
 * 挑最弱的推理档位。
 *
 * 为什么需要：压缩是「照方抓药的改写」，不需要深思。但 llm.stream 默认
 * 继承当前会话的档位（本机 deepseek-v4.1-flash 的 defaultEffort 是 high），
 * 于是压一段几百字节的笔记，模型先思考一大段再动笔 —— 又慢又费 token。
 * 2026-12-14 用户明确要求「快速简单省 token」，所以压到最弱档。
 *
 * 档位名不是统一的（low / minimal / high / max …），所以不能写死，
 * 要从模型自己声明的 efforts 里挑。known 顺序只用于排序，未知名排中间，
 * 保证尽量选到已知的最弱档。
 *
 * @param {object} modelInfo llm.resolveModelInfo() 的返回
 * @returns {string|undefined} 档位 id；模型不推理时返回 undefined（不传该字段）
 */
export function pickWeakestEffort(modelInfo) {
  const efforts = modelInfo?.reasoning?.efforts
  if (!Array.isArray(efforts) || efforts.length === 0) return undefined

  const rank = (id) => {
    const k = String(id ?? '').toLowerCase()
    const known = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
    const i = known.indexOf(k)
    return i >= 0 ? i : 50
  }

  let best
  for (const e of efforts) {
    const id = typeof e === 'string' ? e : e?.id
    if (!id) continue
    if (best === undefined || rank(id) < rank(best)) best = id
  }
  return best
}

/**
 * 生成给模型的压缩指令。
 *
 * 关键约束写在提示里，避免模型自由发挥：
 *   - 只压缩，不新增（防止它编造没提过的东西）
 *   - 保留可执行结论、路径、命令、标识符（这些丢了就没价值）
 *   - 去掉过程叙述、重复、已过时的中间状态
 *
 * 提示词本身要短（2026-12-14 用户要求「快速简单省 token」）：
 * 压缩是照方抓药的改写任务，长提示不会让它压得更好，只会让每次调用
 * 多背几百字节、首字延迟更长。所以条款压成一行一条，话说到位就停。
 *
 * @param {'global'|'project'} kind
 * @param {string} original
 * @param {number} [targetBytes] 目标体积。给了就明确要求模型压到这个值以下 ——
 *   比只说「压缩一下」有效得多，能让模型一开始就选对力度，省一次重试。
 * @param {'normal'|'aggressive'} [mode] aggressive 时允许删更多细节
 * @param {string} [recentLogs] 近期日志摘录，供模型判断哪些结论还"活着"
 * @returns {string}
 */
export function buildCompressPrompt(kind, original, targetBytes, mode = 'normal', recentLogs = '') {
  const what = kind === 'global' ? '全局记忆' : '项目笔记 MEMORY.md'

  const originalBytes = Buffer.byteLength(String(original ?? ''), 'utf8')
  const lines = [`压缩下面的${what}。`]

  // 给出明确目标，模型才知道该压多狠
  if (Number.isFinite(targetBytes) && targetBytes > 0) {
    const pct = Math.max(1, Math.round((targetBytes / originalBytes) * 100))
    lines.push(`目标：≤ ${targetBytes} 字节（原文约 ${originalBytes}，减到 ${pct}%）。硬要求。`)
  }

  lines.push(
    '规则：',
    '1. 只压缩合并，禁止新增或推测原文没有的信息。',
    '2. 保留结论、路径、命令、配置项、版本号、取舍决定。',
    '3. 删掉探路过程、试错记录、已被取代的中间状态、重复表述。',
    '4. 保持 Markdown，标题层级不变深。',
    '5. 直接输出压缩后的正文，不要前言、解释或代码围栏。',
    '6. 判断过时不必求全：记下来就没再用过的条目可直接删。',
  )

  if (mode === 'aggressive') {
    lines.push(
      '这次二次压缩，上次未达标，更激进：',
      '- 每条压成一行，能合并的直接合并。',
      '- 只留「下次还会用到」的；一次性操作步骤整段删。',
      '- 同主题多条合成一条，用分号隔开。',
    )
  }

  // 近期日志作为判断依据附在后面（有才附，避免白占体积）
  const logs = String(recentLogs ?? '').trim()
  if (logs) {
    lines.push(
      '以下近期日志只用于判断上面哪些内容还在用，不要合并进结果：',
      '-----',
      logs,
      '-----',
    )
  }

  lines.push('-----', original, '-----')
  return lines.join('\n')
}

/**
 * 清洗模型返回的压缩结果。
 *
 * 模型常见的多余输出：整段包在 ``` 里、开头加「压缩后：」、
 * 结尾加「以上」。这些都要剥掉，否则会被写进记忆文件。
 *
 * @param {string} text
 * @returns {string}
 */
export function cleanModelOutput(text) {
  let s = String(text ?? '').trim()
  if (!s) return ''

  // 去掉整段代码围栏
  const fence = /^```[a-zA-Z]*\s*\n([\s\S]*?)\n```\s*$/.exec(s)
  if (fence) s = fence[1].trim()

  // 去掉「压缩后：」「以下是压缩结果：」这类前缀
  s = s.replace(/^(压缩后[^\n:：]*[:：]?\s*\n)/, '')
  s = s.replace(/^(以下是[^\n]*压缩[^\n]*[:：]\s*\n)/, '')
  // 去掉「以上」这类结尾
  s = s.replace(/\n\s*(以上|完毕|希望对你有帮助)[。.]?\s*$/, '')

  return s.trim()
}

/**
 * 判断压缩是否值得执行。
 *
 * 太短的内容压缩没有意义（还会消耗 token）。
 *
 * @param {string} text
 * @param {number} minBytes 低于这个体积就不压
 * @returns {boolean}
 */
export function worthCompressing(text, minBytes = 400) {
  const s = String(text ?? '').trim()
  if (!s) return false
  return Buffer.byteLength(s, 'utf8') >= minBytes
}
