/**
 * dsh-workbuddy-bridge — 记忆脱敏。
 *
 * 为什么需要：记忆是明文 Markdown，写进去的东西会一直跟着走 ——
 * 每轮注入、每次压缩、每次回读都带着。一旦有人顺手把 API key
 * 或密码记进 MEMORY.md，它就永久的留在工作区里，还可能被推到 git。
 *
 * 参照 WorkBuddy 的做法：它的 sanitizeMemoryBlock() 用正则把敏感内容
 * 换成占位符，并统计被替换的次数。这里做同样的事，只是加在**写入时**
 * （用户要求），而不是注入时 —— 写的时候就不落地，比事后过滤更彻底。
 *
 * 设计原则：宁可多替换，也不要漏。误伤一段普通文本的代价，远小于
 * 泄漏一个真实凭据。
 */

/** 占位符。写成 <redacted:类型> 便于回看时知道这里原本是什么东西。 */
const PLACEHOLDER = (kind) => `<redacted:${kind}>`

/**
 * 规则表。顺序有意义 —— 先匹配更具体的形态，避免被通用规则先吃掉。
 *
 * 每条：
 *   name  报告给用户看的类型名
 *   re    匹配正则
 *   keep  可选，保留前几个字符（如 sk-abcd… 保留 sk- 前缀便于辨认）
 */
const RULES = [
  // OpenAI / Anthropic / DeepSeek 等 sk- 风格
  { name: 'API Key', re: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  // GitHub token（classic 与 fine-grained 两种）
  { name: 'GitHub Token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { name: 'GitHub Token', re: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g },
  // AWS
  { name: 'AWS Key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'AWS Key', re: /\baws_secret_access_key\s*[:=]\s*\S+/gi },
  // 云厂商 / 常见平台的 access key 赋值
  {
    name: 'Access Key',
    re: /\b(?:access[_-]?key(?:[_-]?id)?|secret[_-]?key|api[_-]?key|apikey|token|password|passwd|pwd)\s*[:=]\s*["']?[A-Za-z0-9_\-+/=]{12,}["']?/gi,
  },
  // Slack
  { name: 'Slack Token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  // 私钥整块（含 PEM 头尾）
  {
    name: 'Private Key',
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  },
  // JWT
  { name: 'JWT', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  // URL 里内嵌的账号密码  scheme://user:pass@host
  { name: 'URL Credential', re: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi },
  // 中国大陆手机号（记忆里出现手机号通常是个人信息，不该留在共享笔记里）
  { name: '手机号', re: /\b1[3-9]\d{9}\b/g },
  // 邮箱
  { name: '邮箱', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
]

/**
 * 脱敏一段文本。
 *
 * @param {string} text
 * @param {object} [options]
 * @param {boolean} [options.maskPhone=true]   是否处理手机号
 * @param {boolean} [options.maskEmail=true]   是否处理邮箱
 * @returns {{text: string, hits: Array<{name: string, count: number}>, total: number}}
 */
export function redactSensitive(text, options = {}) {
  const src = String(text ?? '')
  if (!src) return { text: src, hits: [], total: 0 }

  const maskPhone = options.maskPhone !== false
  const maskEmail = options.maskEmail !== false

  let out = src
  const hits = []
  let total = 0

  for (const rule of RULES) {
    if (rule.name === '手机号' && !maskPhone) continue
    if (rule.name === '邮箱' && !maskEmail) continue

    // 每轮重新建正则：带 /g 的正则有 lastIndex 状态，复用会漏匹配
    const re = new RegExp(rule.re.source, rule.re.flags)
    let count = 0
    out = out.replace(re, (match, ...groups) => {
      count++
      // URL 凭据保留 scheme:// 前缀，读起来才知道这是条链接
      if (rule.name === 'URL Credential' && typeof groups[0] === 'string') {
        return `${groups[0]}${PLACEHOLDER('credential')}@`
      }
      return PLACEHOLDER(rule.name)
    })

    if (count > 0) {
      // 同类规则可能有多条（如两种 GitHub token 形态），合并统计
      const found = hits.find((h) => h.name === rule.name)
      if (found) found.count += count
      else hits.push({ name: rule.name, count })
      total += count
    }
  }

  return { text: out, hits, total }
}

/**
 * 生成一行给用户看的说明（没有命中时返回空串）。
 *
 * @param {Array<{name: string, count: number}>} hits
 * @returns {string}
 */
export function describeRedaction(hits) {
  if (!hits || hits.length === 0) return ''
  const parts = hits.map((h) => `${h.name} ${h.count} 处`)
  return `（已脱敏：${parts.join('、')}）`
}
