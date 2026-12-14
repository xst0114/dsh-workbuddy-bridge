/**
 * dsh-workbuddy-bridge — Client 半（设置面板）。
 *
 * 在「设置」里新增一页「WorkBuddy 风格」，四分区：
 *   ① 身份人设  ② 长期指令  ③ 记忆  ④ 技能
 *
 * 隔离：只注册 settings.section 的一个 id，不替换任何既有页面。
 * 关掉开关即停止注入；配置本身保留。
 */
window.__ModuleLoader__.load({
  id: 'dsh-workbuddy-bridge',
  factory(require) {
    // 版本标记：用来确认浏览器加载的到底是哪一版。
    // 之前出现过"改了但界面没变"的情况，八成是 client 模块被缓存了，
    // 有这行就能在控制台一眼确认，不必再猜。
    try {
      console.info('[workbuddy-bridge] client v7 · section-icon(白鲸鱼)')
    } catch {
      // 控制台不可用就算了，不影响功能
    }
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    const API = '/api/dsh-workbuddy-bridge'

    // ---------------------------------------------------------------- 样式

    // 全部颜色走 --dsw-alias-* 主题 token，明暗自动跟随。
    //
    // 注意：token 名必须与 cordis_inspect_query(Theme) 列出的完全一致。
    // 之前写的是 --dsw-alias-bg-primary / -border-secondary / -label-tertiary，
    // 这三个名字**都不存在**，于是每个 var() 都退到了后面的浅色兜底值，
    // 深色主题下整页仍是浅色 —— 这才是「没做深色适配」的真正原因，
    // 不是配色问题，是变量名问题。
    //
    // 现有 token：bg-base / bg-layer-1 / bg-layer-2 / bg-overlay /
    //   border-l1 / border-l2 / brand-primary / label-primary / label-secondary /
    //   state-{error,idle,success,warn}-primary / specific-sidebar-fill
    const CSS = `
.wbb-page{display:flex;flex-direction:column;gap:20px;padding:4px 0 40px;max-width:820px;color:var(--dsw-alias-label-primary)}
.wbb-card{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);overflow:hidden}
.wbb-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 16px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.wbb-head h3{margin:0;font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary)}
.wbb-head .wbb-sub{margin:2px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary)}
.wbb-body{padding:16px;display:flex;flex-direction:column;gap:14px}
.wbb-body.off{opacity:.45;pointer-events:none}
.wbb-field{display:flex;flex-direction:column;gap:6px}
.wbb-label{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.wbb-hint{font-size:12.5px;color:var(--dsw-alias-label-secondary);line-height:1.6;opacity:.92}
.wbb-input,.wbb-textarea,.wbb-select{width:100%;box-sizing:border-box;padding:8px 10px;font-size:13px;
  font-family:inherit;color:var(--dsw-alias-label-primary);
  background:var(--dsw-alias-bg-layer-2);
  border:1px solid var(--dsw-alias-border-l1);border-radius:7px;outline:none;transition:border-color .15s}
.wbb-input::placeholder,.wbb-textarea::placeholder{
  /* 之前是 label-secondary + opacity .62。
     实测：深色下 label-secondary 是 rgb(207,211,214)，
     叠 62% 不透明度后落在 rgb(41,41,41) 的深底上等效约 rgb(139,143,147)，
     对比度只剩 3.9:1 —— 13px 小字在这个水平上确实发虚。
     改成不透明度 .8：等效约 rgb(174,177,181)，对比度约 5.9:1，
     既明显弱于正文 rgb(249,250,251)，又足够读清楚。 */
  color:var(--dsw-alias-label-secondary);opacity:.8
}
.wbb-input:focus,.wbb-textarea:focus,.wbb-select:focus{border-color:var(--dsw-alias-brand-primary)}
.wbb-textarea{resize:vertical;min-height:76px;line-height:1.65}
.wbb-textarea.tall{min-height:150px}
.wbb-select option{background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary)}
.wbb-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.wbb-btn{padding:7px 14px;font-size:13px;font-family:inherit;font-weight:500;cursor:pointer;
  border-radius:7px;border:1px solid var(--dsw-alias-border-l1);
  background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);transition:all .15s}
.wbb-btn:hover{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
/* 品牌色按钮上的文字用「页面底色反色」而不是写死白色：
   浅色主题下 bg-base 是白，深色主题下是深色。
   这样亮蓝底+白字（深色主题下对比度只有 2.8:1，发虚）的问题就没了，
   两个主题下都能到 4.5:1 以上。 */
.wbb-btn.primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);
  color:var(--dsw-alias-bg-base)}
.wbb-btn.primary:hover{opacity:.9;color:var(--dsw-alias-bg-base)}
.wbb-btn:disabled{opacity:.5;cursor:not-allowed}
.wbb-switch{position:relative;width:38px;height:21px;flex:0 0 auto;cursor:pointer;
  border-radius:11px;border:none;padding:0;background:var(--dsw-alias-border-l2);transition:background .18s}
.wbb-switch[aria-checked="true"]{background:var(--dsw-alias-brand-primary)}
/* 开关圆点用白色是刻意为之：它压在饱和的品牌色轨道上，
   明暗两个主题下都该是亮的才能看清滑动位置。
   这是图形不是文字，不适用文字对比度规则，测试对这条声明单独豁免。 */
.wbb-switch::after{content:"";position:absolute;top:2.5px;left:2.5px;width:16px;height:16px;
  border-radius:50%;background:#fff;transition:transform .18s;box-shadow:0 1px 2px rgba(0,0,0,.25)}
.wbb-switch[aria-checked="true"]::after{transform:translateX(17px)}
.wbb-note{padding:10px 12px;border-radius:7px;font-size:12.5px;line-height:1.6;
  color:var(--dsw-alias-label-primary);border-left:3px solid var(--dsw-alias-border-l2);
  background:var(--dsw-alias-bg-layer-2)}
/* 状态色只用于背景染色与左边框；正文一律用 label-primary 保证任何主题下都够对比 */
.wbb-note.info{background:var(--dsw-alias-bg-layer-2);border-left-color:var(--dsw-alias-brand-primary)}
.wbb-note.warn{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 14%,transparent);
  border-left-color:var(--dsw-alias-state-warn-primary)}
.wbb-note.ok{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 14%,transparent);
  border-left-color:var(--dsw-alias-state-success-primary)}
.wbb-note.err{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 14%,transparent);
  border-left-color:var(--dsw-alias-state-error-primary)}
.wbb-skill{display:flex;align-items:flex-start;gap:9px;padding:8px 0;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:12.5px}
.wbb-skill:last-child{border-bottom:none}
.wbb-skill .mark{flex:0 0 16px;font-weight:700}
.wbb-skill .ok{color:var(--dsw-alias-state-success-primary)}
.wbb-skill .bad{color:var(--dsw-alias-state-error-primary)}
.wbb-skill .name{font-weight:600;color:var(--dsw-alias-label-primary)}
.wbb-skill .desc{color:var(--dsw-alias-label-secondary);margin-top:1px;line-height:1.5}

/* 导入结果明细：紧贴在「选择目录并导入」按钮下方，让反馈出现在点击的位置 */.wbb-import-report{margin-top:10px;border:1px solid var(--dsw-alias-border-l1);
  border-radius:8px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.wbb-ir-head{display:flex;align-items:center;justify-content:space-between;gap:10px;
  padding:9px 12px;background:var(--dsw-alias-bg-layer-1);
  border-bottom:1px solid var(--dsw-alias-border-l1)}
.wbb-ir-title{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary)}
.wbb-ir-count{font-size:12px;color:var(--dsw-alias-state-success-primary);font-variant-numeric:tabular-nums}
.wbb-ir-grid{padding:6px 12px}
.wbb-ir-row{display:flex;align-items:baseline;justify-content:space-between;gap:12px;
  padding:3px 0;font-size:12px;line-height:1.6}
.wbb-ir-label{color:var(--dsw-alias-label-secondary)}
.wbb-ir-val{color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}
/* 空项用 idle 色 + 虚线，一眼区分「有内容」与「没内容」，不必读文字 */
.wbb-ir-row.empty .wbb-ir-val{color:var(--dsw-alias-state-idle-primary);opacity:.85}
.wbb-ir-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;
  padding:8px 12px;font-size:11.5px;color:var(--dsw-alias-label-secondary);
  border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}

/* 技能开关列表 */
.wbb-skill-list{margin-top:4px;border:1px solid var(--dsw-alias-border-l1);
  border-radius:8px;overflow:hidden;background:var(--dsw-alias-bg-layer-2)}/* 总开关关掉时置灰，但保留用户已做的逐个选择（重新打开即恢复） */
.wbb-skill-list.off{opacity:.45;pointer-events:none}
.wbb-skill-head{display:flex;align-items:center;justify-content:space-between;gap:10px;
  padding:8px 12px;font-size:12px;color:var(--dsw-alias-label-secondary);
  border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);
  cursor:pointer;user-select:none}
.wbb-skill-head:hover{background:var(--dsw-alias-bg-layer-2)}
.wbb-skill-head:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
.wbb-skill-toggle{display:inline-flex;align-items:center;gap:6px;min-width:0}
/* 折叠箭头：收起时朝右，展开时旋转 90° 朝下 */
.wbb-caret{display:inline-block;transition:transform .15s;transform:rotate(0deg)}
.wbb-caret.open{transform:rotate(90deg)}
.wbb-skill-actions{display:flex;gap:12px}
.wbb-link{background:none;border:none;padding:0;font:inherit;font-size:12px;cursor:pointer;
  color:var(--dsw-alias-brand-primary)}
.wbb-link:hover{text-decoration:underline}
.wbb-skill-row{display:flex;align-items:flex-start;gap:10px;padding:9px 12px;
  border-bottom:1px solid var(--dsw-alias-border-l1)}
.wbb-skill-row:last-child{border-bottom:none}
.wbb-skill-text{min-width:0;flex:1}
.wbb-skill-text .name{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary);
  word-break:break-all}
.wbb-skill-text .desc{font-size:12px;color:var(--dsw-alias-label-secondary);
  margin-top:2px;line-height:1.5}
.wbb-path{font-family:ui-monospace,Consolas,monospace;font-size:11.5px;
  background:var(--dsw-alias-bg-layer-2);padding:2px 6px;border-radius:4px;
  color:var(--dsw-alias-label-secondary);word-break:break-all}
.wbb-save{position:sticky;bottom:0;padding:12px 0;background:linear-gradient(to top,var(--dsw-alias-bg-base) 70%,transparent);
  display:flex;gap:10px;align-items:center}
.wbb-status{font-size:12.5px;color:var(--dsw-alias-label-secondary)}
.wbb-status.ok{color:var(--dsw-alias-state-success-primary);font-weight:600}
.wbb-status.err{color:var(--dsw-alias-state-error-primary);font-weight:600}

/* 顶部「有未保存修改」条：改成文字后不点保存，刷新就丢了。
   用 warn 色描边而不是整块填色，避免和错误提示混淆。 */
.wbb-dirty-bar{display:flex;align-items:center;gap:9px;padding:9px 12px;margin-bottom:12px;
  border:1px solid var(--dsw-alias-state-warn-primary);border-radius:8px;
  background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 12%,transparent)}
.wbb-dirty-dot{color:var(--dsw-alias-state-warn-primary);font-size:10px;line-height:1}
.wbb-dirty-text{flex:1;font-size:12.5px;color:var(--dsw-alias-label-primary)}
.wbb-btn.small{padding:4px 10px;font-size:12px}
.wbb-count{font-size:12px;color:var(--dsw-alias-label-secondary);margin-left:auto}

/* 写入策略：全局 / 项目两组并排，窄容器自动堆叠 */
.wbb-policy-wrap{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:10px}
@media (max-width:640px){.wbb-policy-wrap{grid-template-columns:1fr}}
.wbb-policy{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;
  background:var(--dsw-alias-bg-layer-2);overflow:hidden}
/* 该侧写入关闭时整块变淡，但仍可操作（要能重新打开） */
.wbb-policy.off{opacity:.55}
.wbb-policy-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;
  padding:9px 12px;background:var(--dsw-alias-bg-layer-1);
  border-bottom:1px solid var(--dsw-alias-border-l1)}
.wbb-policy-title{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary)}
.wbb-policy-desc{font-size:11.5px;color:var(--dsw-alias-label-secondary);
  margin-top:2px;line-height:1.5}
.wbb-policy-body{padding:10px 12px;display:flex;flex-direction:column;gap:8px}
.wbb-policy-body .wbb-field{margin:0}
`

    /**
     * 让原生控件（select 下拉、数字输入的上下箭头、滚动条）跟随宿主明暗。
     *
     * 这些部件由浏览器按 `color-scheme` 渲染，不认 CSS 变量：
     * 深色主题下若不设 color-scheme，select 展开会掉出白底白字。
     * 所以读一次宿主实际的 bg-base 算亮度，再决定设为 dark 还是 light。
     */
    function applyColorScheme() {
      if (typeof document === 'undefined') return
      try {
        const probe = document.createElement('div')
        probe.style.cssText =
          'position:absolute;width:0;height:0;opacity:0;pointer-events:none;' +
          'background:var(--dsw-alias-bg-base)'
        document.body.appendChild(probe)
        const rgb = getComputedStyle(probe).backgroundColor
        document.body.removeChild(probe)
        const m = /rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/.exec(rgb || '')
        if (!m) return
        // 相对亮度：0 黑，255 白
        const lum = 0.2126 * +m[1] + 0.7152 * +m[2] + 0.0722 * +m[3]
        document.documentElement.style.colorScheme = lum < 128 ? 'dark' : 'light'
      } catch {
        // 拿不到就保持宿主默认
      }
    }

    // ------------------------------------------------------ 设置导航行图标
    //
    // 显示在「设置」面板左侧导航列表里「WorkBuddy 风格」那一行的图形。
    // 绿底取自 WorkBuddy 原图的真实像素（见 probe/bg-from-original-v5.cjs），
    // 鲸鱼用白色 —— WorkBuddy 原版的猫头本身就是白色实心图形，绿底白图是它的视觉语言。
    // 128px 源图：外壳按 ownerProps.size 渲染，高分屏需要 2x/3x 余量。
    const TRIGGER_ICON = 'data:image/png;base64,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'

    // 设置面板导航行图标（128px 源图，外壳按 ownerProps.size 渲染，覆盖高分屏）
    const SECTION_ICON = 'data:image/png;base64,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'
    const cssTagId = 'dsh-workbuddy-bridge/settings.css'
    function ensureStyle() {
      if (typeof document === 'undefined') return
      if (document.querySelector(`style[data-plugin-css="${cssTagId}"]`) === null) {
        const tag = document.createElement('style')
        tag.dataset.plugin = 'dsh-workbuddy-bridge'
        tag.dataset.pluginCss = cssTagId
        tag.textContent = CSS
        document.head.appendChild(tag)
      }
      // 面板已存在也要重算：用户可能刚切换了明暗主题
      applyColorScheme()
    }

    // ---------------------------------------------------------------- 小组件

    function Switch({ checked, onChange, label }) {
      return h('button', {
        type: 'button',
        className: 'wbb-switch',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': label,
        onClick: () => onChange(!checked),
      })
    }

    function Field({ label, hint, children }) {
      return h('div', { className: 'wbb-field' },
        h('div', { className: 'wbb-label' }, label),
        children,
        hint ? h('div', { className: 'wbb-hint' }, hint) : null,
      )
    }

    function Card({ title, subtitle, checked, onToggle, toggleLabel, children, off }) {
      return h('section', { className: 'wbb-card' },
        h('div', { className: 'wbb-head' },
          h('div', null,
            h('h3', null, title),
            subtitle ? h('p', { className: 'wbb-sub' }, subtitle) : null,
          ),
          onToggle
            ? h(Switch, { checked, onChange: onToggle, label: toggleLabel || title })
            : null,
        ),
        h('div', { className: 'wbb-body' + (off ? ' off' : '') }, children),
      )
    }

    function Note({ kind, children }) {
      return h('div', { className: 'wbb-note ' + kind }, children)
    }

    /**
     * 设置面板内导航行图标（「WorkBuddy 风格」那一行左侧）。
     *
     * 契约要点（cordis_inspect_query 的 settings.section.icon 文档确认）：
     *   - list 槽，注册 id 必须等于目标 settings.section 的 id，否则不渲染；
     *   - 外壳通过 ownerProps 传 { size, active }，按 size 指定方形边长；
     *   - 外壳负责整行的按钮、文字、选中态，这里只交付图形本身。
     *
     * 与 SettingsTrigger（主侧边栏底部设置按钮）是两个不同位置，别混。
     */
    function SectionIcon(props) {
      const size = Number(props?.size) > 0 ? Number(props.size) : 20
      return h('img', {
        src: SECTION_ICON,
        width: size,
        height: size,
        alt: '',
        'aria-hidden': 'true',
        draggable: false,
        style: {
          display: 'block',
          width: size + 'px',
          height: size + 'px',
          borderRadius: Math.round(size * 0.22) + 'px',
          objectFit: 'contain',
        },
      })
    }

    /**
     * 主侧边栏底部的设置按钮内容（替换原来的齿轮）。
     *
     * 契约要点（cordis_inspect_query 的 settings.trigger 文档确认）：
     *   - 这是 single 槽，交付的只是「图标 + 文字」内容；
     *   - 按钮外壳、点击行为、打开设置面板全部由 DSH 外壳拥有
     *     （原话 "The shell renders the button chrome and owns open state."）；
     *   - 因此这里不能自建 <button>，否则按钮套按钮、点击失效；
     *   - props.wide 表示侧边栏展开；56px 导轨时为 false。
     *
     * 注意别和 settings.section.icon 搞混 —— 那是设置面板**内部**
     * 左侧导航行里「WorkBuddy 风格」的图标，本插件不碰它。
     */
    function SettingsTrigger(props) {
      const wide = props?.wide !== false
      return h('span', {
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: wide ? '8px' : '0',
          minWidth: 0,
        },
      },
        h('img', {
          src: TRIGGER_ICON,
          width: 18,
          height: 18,
          alt: '',
          'aria-hidden': 'true',
          draggable: false,
          // 图标自带绿底与圆角，这里只需保证高分屏下不被拉花
          style: {
            display: 'block',
            flex: '0 0 18px',
            borderRadius: '5px',
            objectFit: 'contain',
          },
        }),
        // 可访问名来自内容本身（契约原话：the accessible name comes from the content）。
        // 所以窄状态下**不能删掉这段文字**，否则屏幕阅读器和 title 都拿不到名字；
        // 用标准视觉隐藏（clip 方式），而不是 display:none 或直接不渲染。
        h('span', {
          style: wide
            ? { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
            : {
                position: 'absolute',
                width: '1px',
                height: '1px',
                padding: 0,
                margin: '-1px',
                overflow: 'hidden',
                clip: 'rect(0 0 0 0)',
                whiteSpace: 'nowrap',
                border: 0,
              },
        }, '设置'),
      )
    }

    // ---------------------------------------------------------------- 主面板

    /** 面板本体。所有 Hook 都在这一个组件里，避免自定义 Hook 命名问题。 */
    function SettingsPage({ ctxRef }) {
      const [config, setConfig] = useState(null)
      const [styles, setStyles] = useState([])
      const [status, setStatus] = useState('')
      const [busy, setBusy] = useState(false)
      const [scan, setScan] = useState(null)
      const [skills, setSkills] = useState(null)
      // 技能开关列表：从 /skill-list 读，{ skills: [{name, description, enabled}], total, enabled }
      const [skillList, setSkillList] = useState(null)
      const [skillListLoading, setSkillListLoading] = useState(false)
      // 技能列表展开状态。默认收起 —— 十多个技能全列出来会把卡片撑很长。
      const [skillsOpen, setSkillsOpen] = useState(false)
      // 导入结果明细：选完目录自动导入后，逐项记录填了多少字。
      // 之前只弹一行提示且在页面最底部，用户视线在顶部，等于没反馈。
      // 现在把结果留在导入卡片里，逐项列出，用户一眼能看到导入了什么。
      const [imported, setImported] = useState(null)
      // 有未保存修改：任何一次编辑都置真，保存成功后置假。
      // 用户要求「保留保存按钮，但提醒未保存」——
      // 所以不做自动保存，只把「改了没存」这件事显性化。
      const [dirty, setDirty] = useState(false)
      // dirty 的 ref 镜像：重读监听要判断「有没有未保存修改」，
      // 但监听不该因为 dirty 变化而反复解绑重绑，所以读 ref。
      const dirtyRef = useRef(false)
      dirtyRef.current = dirty
      const [error, setError] = useState('')

      useEffect(() => { ensureStyle() }, [])

      const load = useCallback(async () => {
        try {
          const r = await fetch(`${API}/config`)
          const j = await r.json()
          setConfig(j.config)
          setStyles(j.styles || [])
          setError('')
          // 从磁盘刚读回来，此时内存与磁盘一致，不能算「未保存」。
          setDirty(false)
        } catch (e) {
          setError('无法读取配置：' + (e && e.message ? e.message : e))
        }
      }, [])

      useEffect(() => { load() }, [load])

      // 每次重新打开设置页都重读磁盘。
      //
      // 为什么需要：模型可能在我们不知情时自动写了全局记忆
      // （area='global' + auto 模式），此时磁盘已经变了，
      // 而设置页组件在 DSH 里是常驻的 —— 关掉再打开不会重新挂载，
      // 不重读就会一直显示打开时的旧内容，用户一保存反而把模型写的覆盖掉。
      //
      // 两个触发点：
      //   1. 页面重新可见（切走再切回、关闭再打开）
      //   2. 窗口重新获得焦点（从别的应用切回来）
      // 都只在**没有未保存修改**时才重读，避免覆盖用户正在编辑的内容。
      useEffect(() => {
        if (typeof document === 'undefined') return undefined

        const reloadIfClean = () => {
          // 有未保存修改时不动，否则会把用户正在编辑的内容冲掉
          if (dirtyRef.current) return
          load()
        }

        const onVisible = () => {
          if (document.visibilityState === 'visible') reloadIfClean()
        }
        document.addEventListener('visibilitychange', onVisible)
        window.addEventListener('focus', reloadIfClean)
        return () => {
          document.removeEventListener('visibilitychange', onVisible)
          window.removeEventListener('focus', reloadIfClean)
        }
      }, [load])

      /**
       * 读取当前配置下的技能清单（含各自开关状态）。
       *
       * 只读可用技能 —— 格式坏掉的不列出，免得清单被噪声撑长。
       * 配置里还没有目录时直接跳过，不发无谓请求。
       */
      const loadSkillList = useCallback(async () => {
        setSkillListLoading(true)
        try {
          const r = await fetch(`${API}/skill-list`)
          const j = await r.json()
          if (j && j.ok) setSkillList(j)
        } catch {
          // 读不到就保持原样，不打断其他设置
        } finally {
          setSkillListLoading(false)
        }
      }, [])

      // 配置里一有目录就去读清单（首次加载、以及刚选完目录后）
      useEffect(() => {
        const dirs = config?.skills?.dirs
        if (Array.isArray(dirs) && dirs.length > 0) loadSkillList()
      }, [config?.skills?.dirs?.join('\u0000'), loadSkillList])

      /**
       * 立即保存当前配置（不动 busy 状态，用于开关这类即时动作）。
       * 失败只记状态，不弹错——开关本身已在本地翻转，下次保存会带上。
       */
      const saveQuiet = useCallback(async (next) => {
        try {
          const r = await fetch(`${API}/config`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(next),
          })
          const j = await r.json()
          if (j && j.ok) setConfig(j.config)
          return !!(j && j.ok)
        } catch {
          // 忽略：下次手动保存会补上
          return false
        }
      }, [])

      /**
       * 切换单个技能。
       *
       * 用「黑名单」存：关掉的写进 skills.disabled，新技能默认就是开的。
       * 立即写盘，不等「保存设置」—— 开关是即时生效的动作，
       * 让用户再点一次保存容易漏。
       */
      // patch 必须定义在 toggleSkill / setAllSkills 之前。
      // 之前把它放在这两个之后，而 const 有暂时性死区（TDZ）——
      // 组件一渲染就抛 "Cannot access 'patch' before initialization"，
      // 整个侧边栏直接空白。这个错误用外层 render() 测不出来，
      // 必须真正执行组件函数体才会暴露。
      const patch = useCallback((updater) => {
        setStatus('')
        // 任何编辑都算「未保存修改」，让用户在页尾与顶部都能看到提示。
        setDirty(true)
        setConfig((prev) => (typeof updater === 'function' ? updater(prev) : { ...prev, ...updater }))
      }, [])

      /**
       * 切换单个技能。
       *
       * 用「黑名单」存：关掉的写进 skills.disabled，新技能默认就是开的。
       * 立即写盘，不等「保存设置」—— 开关是即时生效的动作，
       * 让用户再点一次保存容易漏。
       */
      const toggleSkill = useCallback((name, enabled) => {
        let next = null
        patch((c) => {
          const cur = Array.isArray(c.skills?.disabled) ? c.skills.disabled : []
          const disabled = enabled
            ? cur.filter((n) => n !== name)
            : (cur.includes(name) ? cur : [...cur, name])
          next = { ...c, skills: { ...c.skills, disabled } }
          return next
        })
        // 本地清单同步翻转，避免等下一次请求
        setSkillList((prev) => prev ? {
          ...prev,
          skills: prev.skills.map((s) => s.name === name ? { ...s, enabled } : s),
          enabled: prev.skills.filter((s) => (s.name === name ? enabled : s.enabled)).length,
        } : prev)
        if (next) saveQuiet(next).then((ok) => { if (ok) setDirty(false) })
      }, [patch, saveQuiet])

      /** 全开 / 全关。 */
      const setAllSkills = useCallback((enabled) => {
        let next = null
        patch((c) => {
          const all = (skillList?.skills || []).map((s) => s.name)
          next = { ...c, skills: { ...c.skills, disabled: enabled ? [] : all } }
          return next
        })
        setSkillList((prev) => prev ? {
          ...prev,
          skills: prev.skills.map((s) => ({ ...s, enabled })),
          enabled: enabled ? prev.skills.length : 0,
        } : prev)
        if (next) saveQuiet(next).then((ok) => { if (ok) setDirty(false) })
      }, [patch, skillList, saveQuiet])

      const save = useCallback(async () => {
        if (!config) return
        setBusy(true)
        try {
          const r = await fetch(`${API}/config`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(config),
          })
          const j = await r.json()
          if (j && j.ok) {
            setConfig(j.config)
            setDirty(false)
            setStatus('已保存，下一轮对话生效')
          } else {
            setStatus('保存失败')
          }
        } catch (e) {
          setStatus('保存失败：' + (e && e.message ? e.message : e))
        } finally {
          setBusy(false)
        }
      }, [config])

      /** 调用 DSH 自带的原生目录选择器。 */
      const pickDirectory = useCallback(async () => {
        try {
          const ui = ctxRef.current?.get ? ctxRef.current.get('uiWorkspace') : null
          if (!ui || typeof ui.pickDirectory !== 'function') {
            setError('当前环境不支持目录选择，请手动填写路径')
            return null
          }
          return await ui.pickDirectory()
        } catch (e) {
          setError('目录选择失败：' + (e && e.message ? e.message : e))
          return null
        }
      }, [ctxRef])

      const setSwitch = (key) => (value) =>
        patch((c) => ({ ...c, switches: { ...c.switches, [key]: value } }))

      /**
       * 把扫描结果写入配置并立即落盘。
       *
       * 抽成独立函数，是因为「选目录后自动导入」和将来的重试都要用它。
       * 返回真正写进配置的行数，供状态提示使用。
       */
      const applyScan = (s) => {
        if (!s) return 0

        // 关键：既更新内存，也立刻写盘。
        //
        // 曾经只调 patch()（只改内存），磁盘上一直是空的 ——
        // 当场能看到内容，一旦刷新页面或重开设置页，load() 读回来还是全空。
        // 而 patch 内部拿不到新值，所以这里自己算出 next 再交给 saveQuiet。
        let next = null
        patch((c) => {
          next = {
            ...c,
            identity: {
              ...c.identity,
              userName: s.identity.userName || c.identity.userName,
              userCallName: s.identity.userCallName || c.identity.userCallName,
              agentName: s.identity.agentName || c.identity.agentName,
              personality: s.identity.personality || c.identity.personality,
            },
            instructions: s.instructions || c.instructions,
            memory: { ...c.memory, global: s.memory || c.memory.global },
            lastImport: { root: s.root, at: new Date().toISOString() },
          }
          return next
        })
        // 导入是用户的明确决定，不该因为忘了点保存而丢掉。
        // 手动微调仍按「点保存」提交。落盘失败就保留脏标记，提示还需手动保存。
        if (next) saveQuiet(next).then((ok) => { if (ok) setDirty(false) })

        // 逐项记录「填了什么、多少字」，让用户能核对、也知道哪里是空的。
        // 空项明确标成「未导入」而不是 0 字 —— 0 字看起来像失败了。
        const len = (v) => (typeof v === 'string' ? v.replace(/\s+/g, '').length : 0)
        const rows = [
          { label: '我的名字', value: s.identity.userName, field: 'userName' },
          { label: '对我的称呼', value: s.identity.userCallName, field: 'userCallName' },
          { label: '智能体名字', value: s.identity.agentName, field: 'agentName' },
          { label: '人设设定', value: s.identity.personality, field: 'personality' },
          { label: '长期指令', value: s.instructions, field: 'instructions' },
          { label: '全局记忆', value: s.memory, field: 'memory' },
        ].map((r) => ({ ...r, chars: len(r.value), empty: len(r.value) === 0 }))

        const usable = Array.isArray(s.skills) ? s.skills.filter((x) => x.usable).length : 0
        setImported({ rows, skills: usable, root: s.root, at: Date.now() })

        return rows.filter((r) => !r.empty).length
      }

      /**
       * 选目录 → 扫描 → 直接导入。
       *
       * 以前要用户再点一次确认才写入，多一步且容易漏。
       * 用户既然选了目录，就是要导入，所以合成一个动作。
       */
      const doImport = async () => {
        const root = await pickDirectory()
        if (!root) return
        setError('')
        // 换数据源，旧明细先作废，否则会显示上一次的字数，与实际不符。
        setImported(null)
        setScan(null)
        setStatus('正在读取 WorkBuddy 数据…')
        try {
          const r = await fetch(`${API}/scan`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ root }),
          })
          const j = await r.json()
          if (!j.ok) {
            setError((j.notes && j.notes[0]) || '该目录不可用')
            setStatus('')
            return
          }
          setScan(j.scan)
          const filled = applyScan(j.scan)
          setStatus(filled > 0
            ? `已导入 ${filled} 项并保存，可在下方微调`
            : '该目录里没有可导入的内容')
        } catch (e) {
          setError('扫描失败：' + (e && e.message ? e.message : e))
          setStatus('')
        }
      }

      const doScanSkills = async () => {
        const dir = await pickDirectory()
        if (!dir) return
        try {
          const r = await fetch(`${API}/skills`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ dir }),
          })
          const j = await r.json()
          if (j.ok) {
            setSkills({ dir, list: j.skills, usable: j.usable, skipped: j.skipped })
            patch((c) => ({ ...c, skills: { ...c.skills, dirs: [dir] } }))
          }
        } catch (e) {
          setError('读取技能失败：' + (e && e.message ? e.message : e))
        }
      }

      if (error && !config) {
        return h('div', { className: 'wbb-page' }, h(Note, { kind: 'err' }, error))
      }
      if (!config) {
        return h('div', { className: 'wbb-page' }, h('div', { className: 'wbb-status' }, '加载中…'))
      }

      const sw = config.switches || {}
      const ident = config.identity || {}
      const memory = config.memory || {}
      const skillsCfg = config.skills || {}

      /**
       * 一组写入策略控件（开关 + 模式 + 详略）。
       *
       * 全局与项目共用这套结构，只是默认值不同：
       *   全局 —— 开 / 批准后写 / 默认详略（进每一轮对话，值得确认一次）
       *   项目 —— 开 / 全自动 / 默认详略（只在本工作区，风险低）
       *
       * @param {'globalWrite'|'projectWrite'} key 配置字段名
       * @param {string} title 小标题
       * @param {string} desc  说明
       */
      const writePolicyBlock = (key, title, desc) => {
        const p = memory[key] || {}
        const setP = (field, value) => patch((c) => ({
          ...c,
          memory: { ...c.memory, [key]: { ...(c.memory?.[key] || {}), [field]: value } },
        }))
        return h('div', { className: 'wbb-policy' + (p.enabled === false ? ' off' : '') },
          h('div', { className: 'wbb-policy-head' },
            h('div', null,
              h('div', { className: 'wbb-policy-title' }, title),
              h('div', { className: 'wbb-policy-desc' }, desc),
            ),
            h('div', { className: 'wbb-row' },
              h(Switch, {
                checked: p.enabled !== false,
                onChange: (v) => setP('enabled', v),
                label: `${title}允许模型写入`,
              }),
              h('span', { className: 'wbb-hint' }, p.enabled === false ? '只读' : '可写'),
            ),
          ),
          h('div', { className: 'wbb-policy-body' },
            h(Field, { label: '写入模式' },
              h('select', {
                className: 'wbb-select',
                value: p.mode || 'auto',
                onChange: (e) => setP('mode', e.target.value),
              },
                h('option', { value: 'auto' }, '全自动：判断值得记就直接写'),
                h('option', { value: 'approve' }, '批准后写：先用提问框问你一次'),
                h('option', { value: 'off' }, '不写入：只在明确要求时写'),
              )),
            h(Field, { label: '写入详略' },
              h('select', {
                className: 'wbb-select',
                value: p.level || 'normal',
                onChange: (e) => setP('level', e.target.value),
              },
                h('option', { value: 'terse' }, '极简：只留结论，能省的字全省'),
                h('option', { value: 'brief' }, '简略：要点 + 必要线索，一两句'),
                h('option', { value: 'normal' }, '默认：结论与关键过程都记'),
                h('option', { value: 'detailed' }, '详细：背景、取舍、踩坑全记'),
              )),
          ),
        )
      }

      /** 全局 + 项目两组并排。 */
      const writePolicyBlocks = () => [
        h('div', { className: 'wbb-policy-wrap' },
          writePolicyBlock(
            'globalWrite',
            '全局记忆写入',
            '跨项目共享的偏好。会影响每一轮对话，所以默认「批准后写」。',
          ),
          writePolicyBlock(
            'projectWrite',
            '项目记忆写入',
            '只存在当前工作区。默认「全自动」，记笔记不打断你。',
          ),
        ),
        h('div', { className: 'wbb-hint' },
          '详略只影响以后怎么写，不改已有内容。关掉写入后，该侧记忆保持只读，你自己仍可手填。'),
      ]

      const pages = []

      // ---- 导入引导
      //
      // 选完目录就直接导入并保存，不再需要第二步确认：
      // 用户既然点了「选择目录」，意图就是要导入。
      pages.push(h(Card, {
        key: 'import',
        title: '从 WorkBuddy 导入',
        subtitle: '选择你的 WorkBuddy 数据目录（通常是用户目录下的 .workbuddy），选中即导入',
      },
        h('div', { className: 'wbb-row' },
          h('button', { className: 'wbb-btn primary', onClick: doImport }, '选择目录并导入'),
        ),
        scan ? h(Note, { kind: 'ok' },
          `已识别：名字 ${scan.identity.agentName || '（空）'}｜` +
          `称呼 ${scan.identity.userCallName || scan.identity.userName || '（空）'}｜` +
          `人设 ${scan.identity.personality ? scan.identity.personality.length + ' 字' : '（空模板）'}｜` +
          `指令 ${scan.instructions ? scan.instructions.length + ' 字' : '（空）'}｜` +
          `记忆 ${scan.memory ? scan.memory.length + ' 字' : '（空）'}｜` +
          `技能 ${scan.skills.filter((x) => x.usable).length} 个`
        ) : null,

        // 导入结果明细：出现在按钮正下方，
        // 用户在点击的位置就能看到「填了什么、各多少字、哪些是空的」。
        // 空项明确写出「未导入」，避免用户以为漏掉了。
        imported ? h('div', { className: 'wbb-import-report' },
          h('div', { className: 'wbb-ir-head' },
            h('span', { className: 'wbb-ir-title' }, '已导入并保存，可在下方微调'),
            h('span', { className: 'wbb-ir-count' },
              `${imported.rows.filter((r) => !r.empty).length}/${imported.rows.length} 项`),
          ),
          h('div', { className: 'wbb-ir-grid' },
            ...imported.rows.map((r) => h('div', {
              key: r.field,
              className: 'wbb-ir-row' + (r.empty ? ' empty' : ''),
            },
              h('span', { className: 'wbb-ir-label' }, r.label),
              h('span', { className: 'wbb-ir-val' },
                r.empty ? '未导入' : `${r.chars} 字`),
            )),
            imported.skills > 0
              ? h('div', { className: 'wbb-ir-row' },
                  h('span', { className: 'wbb-ir-label' }, '技能'),
                  h('span', { className: 'wbb-ir-val' }, `${imported.skills} 个可用`))
              : null,
          ),
          h('div', { className: 'wbb-ir-foot' },
            '内容已写入下方对应文本框，可直接修改。',
            h('button', {
              className: 'wbb-link', type: 'button',
              onClick: () => setImported(null),
            }, '收起'),
          ),
        ) : null,
        h('div', { className: 'wbb-hint' },
          '导入只读取一次，之后设置与记忆都存在 DSH 自己的配置里，与 WorkBuddy 独立。'),
      ))

      // ---- ① 身份人设
      pages.push(h(Card, {
        key: 'persona',
        title: '① 身份与人设',
        subtitle: '注入到系统提示词，排在 DSH 自身设定之后',
        checked: sw.persona !== false,
        onToggle: setSwitch('persona'),
        toggleLabel: '启用身份与人设',
        off: sw.persona === false,
      },
        h(Field, { label: '我的名字' },
          h('input', {
            className: 'wbb-input',
            value: ident.userName || '',
            placeholder: '你的名字',
            onChange: (e) => patch((c) => ({ ...c, identity: { ...c.identity, userName: e.target.value } })),
          })),
        h(Field, { label: '对我的称呼' },
          h('input', {
            className: 'wbb-input',
            value: ident.userCallName || '',
            placeholder: '希望它怎么称呼你',
            onChange: (e) => patch((c) => ({ ...c, identity: { ...c.identity, userCallName: e.target.value } })),
          })),
        h(Field, { label: '智能体的名字' },
          h('input', {
            className: 'wbb-input',
            value: ident.agentName || '',
            placeholder: '它怎么称呼自己',
            onChange: (e) => patch((c) => ({ ...c, identity: { ...c.identity, agentName: e.target.value } })),
          })),
        h(Field, { label: '回复风格' },
          h('select', {
            className: 'wbb-select',
            value: ident.styleId || 'default',
            onChange: (e) => patch((c) => ({ ...c, identity: { ...c.identity, styleId: e.target.value } })),
          },
            ...styles.map((st) => h('option', { key: st.id, value: st.id },
              (st.label && (st.label.zh || st.label)) || st.id)),
            h('option', { key: 'custom', value: 'custom' }, '自定义'),
          )),
        ident.styleId === 'custom'
          ? h(Field, { label: '自定义风格' },
              h('textarea', {
                className: 'wbb-textarea',
                value: ident.styleCustom || '',
                placeholder: '描述你希望的回复风格',
                onChange: (e) => patch((c) => ({ ...c, identity: { ...c.identity, styleCustom: e.target.value } })),
              }))
          : null,
        h(Field, { label: '人设设定', hint: '设定身份、性格与表达方式，对所有回复生效' },
          h('textarea', {
            className: 'wbb-textarea tall',
            value: ident.personality || '',
            placeholder: '例：你是一个直接、务实的助手，不喜欢客套话……',
            onChange: (e) => patch((c) => ({ ...c, identity: { ...c.identity, personality: e.target.value } })),
          })),
      ))

      // ---- ② 长期指令
      pages.push(h(Card, {
        key: 'instructions',
        title: '② 长期指令',
        subtitle: '注入到上下文，排在 AGENTS.md 之后',
        checked: sw.instructions !== false,
        onToggle: setSwitch('instructions'),
        toggleLabel: '启用长期指令',
        off: sw.instructions === false,
      },
        h(Field, {
          label: '一直遵守的要求',
          hint: '写下希望始终遵守的要求，之后每次对话都会生效。与 AGENTS.md 并存，冲突时以 AGENTS.md 优先。',
        },
          h('textarea', {
            className: 'wbb-textarea tall',
            value: config.instructions || '',
            placeholder: '例：回答前先确认需求范围；不擅自增加没有要求的功能……',
            onChange: (e) => patch((c) => ({ ...c, instructions: e.target.value })),
          })),
      ))

      // ---- ③ 记忆
      pages.push(h(Card, {
        key: 'memory',
        title: '③ 记忆',
        subtitle: '跨会话保存的重要信息与结论',
        checked: sw.memory !== false,
        onToggle: setSwitch('memory'),
        toggleLabel: '启用记忆',
        off: sw.memory === false,
      },
        h(Field, {
          label: '全局长期记忆',
          hint: '跨项目共享的偏好与结论，注入到每一轮对话。可手动编辑；开启下方开关后模型也能追加。',
        },
          h('textarea', {
            className: 'wbb-textarea tall',
            value: memory.global || '',
            placeholder: '例：交付物优先做成单文件 HTML；删除文件一律走回收站……',
            onChange: (e) => patch((c) => ({ ...c, memory: { ...c.memory, global: e.target.value } })),
          })),
        h(Field, {
          label: '项目记忆',
          hint: '自动使用当前工作区的 .workbuddy/memory/ 目录，首次写入时才创建。无需配置。',
        },
          h('div', { className: 'wbb-path' }, '<工作区>\\.workbuddy\\memory\\')),

        // ---- 写入策略：全局与项目各自一套（开关 / 模式 / 详略）----
        //
        // 为什么拆两组：全局记忆进每一轮对话、成本高、跨项目都受影响；
        // 项目记忆只在本工作区，风险低。共用一个开关没法表达
        // 「想记项目笔记但不想污染全局」这种正常需求。
        ...writePolicyBlocks(),

        // 记忆注入预算：用字节而不是「天数」。
        // 天数只是间接指标（日志可长可短），字节数才直接对应上下文成本。
        // 消费方式：从最新日志往回读，装满为止；单篇放不下就保留该篇尾部。
        h(Field, {
          label: '记忆注入预算（字节）',
          hint: '每次对话自动带出的记忆总量上限：MEMORY.md 优先全文，日志从最新往回填，装满为止。'
            + '约 1000 字节 ≈ 500 汉字。更早的内容让模型用 wb_recall 按需读取。',
        },
          h('div', { className: 'wbb-row' },
            h('input', {
              className: 'wbb-input',
              type: 'number',
              min: 1000,
              max: 40000,
              step: 1000,
              value: memory.residentBudgetBytes ?? 4000,
              onChange: (e) => patch((c) => ({
                ...c,
                memory: {
                  ...c.memory,
                  residentBudgetBytes: Math.max(1000, Number(e.target.value) || 4000),
                },
              })),
            }),
            h('span', { className: 'wbb-hint' },
              `约 ${Math.round((memory.residentBudgetBytes ?? 4000) / 2)} 汉字`),
          )),

        // ---- 注入方式：对齐 WorkBuddy 的两档 ----
        //
        // WorkBuddy 的做法是只注入一段固定说明书（约 1.5KB），
        // 记忆内容留给模型自己按需读文件。好处是 token 恒定、容量无上限；
        // 代价是每轮可能多一次工具往返。
        // 我们默认保留「全文注入」，因为量小时更快；两种都留着让人选。
        h(Field, {
          label: '记忆注入方式',
          hint: '全文注入：把 MEMORY.md 与近期日志直接放进上下文，模型不用读文件就能用（更快）。'
            + '说明书：只告诉模型记忆在哪、怎么用，内容由它自己按需读取'
            + '（token 恒定，记忆再长也不涨）。',
        },
          h('select', {
            className: 'wbb-select',
            value: memory.injectMode === 'guide' ? 'guide' : 'full',
            onChange: (e) => patch((c) => ({
              ...c,
              memory: { ...c.memory, injectMode: e.target.value },
            })),
          },
            h('option', { value: 'full' }, '全文注入（推荐，记忆量小时更快）'),
            h('option', { value: 'guide' }, '说明书（token 恒定，适合长期积累）'),
          )),
        // 注入预算只在 full 模式下起作用，guide 模式不读正文。
        // 但仍显示，切换回来时不用重新设。
        h(Field, {
          label: 'MEMORY.md 单次写入上限（字符）',
          hint: '说明书里会把这个数字告诉模型，防止它一次往 MEMORY.md 里灌太多。'
            + '填 0 表示不设上限。',
        },
          h('div', { className: 'wbb-row' },
            h('input', {
              className: 'wbb-input',
              type: 'number',
              min: 0,
              max: 50000,
              step: 500,
              value: memory.memoryWriteLimitChars ?? 3000,
              onChange: (e) => patch((c) => ({
                ...c,
                memory: {
                  ...c.memory,
                  memoryWriteLimitChars: Math.max(0, Number(e.target.value) || 0),
                },
              })),
            }),
            h('span', { className: 'wbb-hint' }, '字符'),
          )),

        // ---- 写入脱敏 ----
        // 记忆是明文 Markdown，写进去就一直跟着走。密钥落盘比事后过滤更难补救，
        // 所以在写入前就替换掉。
        h(Field, {
          label: '写入时脱敏',
          hint: '写记忆前把 API key、密码、私钥、token 等替换成 <redacted:类型> 占位符，'
            + '避免凭据随记忆一起被注入和推到 git。',
        },
          h('div', { className: 'wbb-row' },
            h(Switch, {
              checked: memory.redactOnWrite !== false,
              onChange: (v) => patch((c) => ({
                ...c,
                memory: { ...c.memory, redactOnWrite: v },
              })),
              label: '写入时脱敏',
            }),
            h('span', { className: 'wbb-hint' },
              memory.redactOnWrite !== false ? '开启' : '关闭'),
          )),
        memory.redactOnWrite !== false
          ? h('div', { className: 'wbb-row' },
              h(Switch, {
                checked: memory.redactMaskPhone !== false,
                onChange: (v) => patch((c) => ({
                  ...c,
                  memory: { ...c.memory, redactMaskPhone: v },
                })),
                label: '手机号也脱敏',
              }),
              h('span', { className: 'wbb-hint' }, '手机号'),
              h(Switch, {
                checked: memory.redactMaskEmail !== false,
                onChange: (v) => patch((c) => ({
                  ...c,
                  memory: { ...c.memory, redactMaskEmail: v },
                })),
                label: '邮箱也脱敏',
              }),
              h('span', { className: 'wbb-hint' }, '邮箱'),
            )
          : null,

        // ---- 压缩设置 ----
        // 压缩是「原地瘦身」：全局记忆压全局记忆，MEMORY.md 压自己，各压各的。
        // 日志不参与 —— 它们按预算从最新往回读，旧的根本不进上下文。
        h(Field, {
          label: '压缩方式',
          hint: '在输入框左侧「+」菜单里点「压缩全局记忆」或「压缩项目记忆」时使用。',
        },
          h('select', {
            className: 'wbb-select',
            value: memory.compress?.engine || 'model',
            onChange: (e) => patch((c) => ({
              ...c,
              memory: { ...c.memory, compress: { ...(c.memory?.compress || {}), engine: e.target.value } },
            })),
          },
            h('option', { value: 'model' }, '模型语义压缩：去重合并、保留结论，会消耗对话 token'),
            h('option', { value: 'rules' }, '程序规则压缩：只去重复行与空行，零 token'),
          )),
        h(Field, {
          label: '压缩后顺带压缩对话上下文',
          hint: '开启后，压缩完记忆会自动再压缩一次当前对话。注意：对话前面的细节会变成摘要。',
        },
          h('div', { className: 'wbb-row' },
            h(Switch, {
              checked: memory.compress?.compactContextAfter !== false,
              onChange: (v) => patch((c) => ({
                ...c,
                memory: { ...c.memory, compress: { ...(c.memory?.compress || {}), compactContextAfter: v } },
              })),
              label: '压缩后顺带压缩对话上下文',
            }),
            h('span', { className: 'wbb-hint' },
              memory.compress?.compactContextAfter !== false ? '开启' : '关闭'),
          )),

        // 自动压缩：每次写入后判断体积，超过上限就地压一次。
        // 0 = 不设限（关闭）。用户要求默认全局 2000、项目 1000。
        h(Field, {
          label: '自动压缩阈值',
          hint: '每次写入记忆后检查体积，超过阈值就地压缩一次。填 0 表示不设限。'
            + '压缩引擎跟随上面的「压缩方式」。',
        },
          h('div', { className: 'wbb-row' },
            h('span', { className: 'wbb-hint' }, '全局'),
            h('input', {
              className: 'wbb-input',
              type: 'number',
              min: 0,
              max: 100000,
              step: 500,
              value: memory.compress?.autoGlobalBytes ?? 2000,
              onChange: (e) => patch((c) => ({
                ...c,
                memory: {
                  ...c.memory,
                  compress: {
                    ...(c.memory?.compress || {}),
                    autoGlobalBytes: Math.max(0, Number(e.target.value) || 0),
                  },
                },
              })),
            }),
            h('span', { className: 'wbb-hint' }, '字节'),
          )),
          h('div', { className: 'wbb-row' },
            h('span', { className: 'wbb-hint' }, '项目'),
            h('input', {
              className: 'wbb-input',
              type: 'number',
              min: 0,
              max: 100000,
              step: 500,
              value: memory.compress?.autoProjectBytes ?? 1000,
              onChange: (e) => patch((c) => ({
                ...c,
                memory: {
                  ...c.memory,
                  compress: {
                    ...(c.memory?.compress || {}),
                    autoProjectBytes: Math.max(0, Number(e.target.value) || 0),
                  },
                },
              })),
            }),
            h('span', { className: 'wbb-hint' }, '字节'),
          )),
        h(Note, { kind: 'warn' },
          '注意：不要在 WorkBuddy 与 DSH 中同时修改同一个工作区的记忆文件，后写的会覆盖先写的。'),
      )

      // ---- ④ 技能
      //
      // 流程：选目录 → 自动读取该目录下所有可用技能 → 逐个开关。
      // 关掉的技能完全不挂载（模型看不到、用户也调不到），token 真正省下来。
      // 用「黑名单」存 disabled：新放进目录的技能默认就是开的，
      // 不会出现「装了新技能却没生效」这种困惑。
      pages.push(h(Card, {
        key: 'skills',
        title: '④ 技能',
        subtitle: '直接引用已有的技能目录，不复制',
        checked: sw.skills !== false,
        onToggle: setSwitch('skills'),
        toggleLabel: '启用技能',
        off: sw.skills === false,
      },
        h('div', { className: 'wbb-row' },
          h('button', { className: 'wbb-btn', onClick: doScanSkills }, '选择技能目录'),
          skillList
            ? h('button', { className: 'wbb-btn', onClick: loadSkillList }, '刷新列表')
            : null,
        ),
        (skillsCfg.dirs && skillsCfg.dirs.length)
          ? h('div', { className: 'wbb-hint' }, '已引用：',
              ...skillsCfg.dirs.map((d, i) => h('div', { key: i, className: 'wbb-path' }, d)))
          : h('div', { className: 'wbb-hint' }, '尚未选择技能目录。通常指向 WorkBuddy 的 skills 目录。'),

        // 总开关关掉时：列表置灰但保留选择（用户确认要这样），
        // 重新打开总开关后，之前的逐个选择原样还在。
        //
        // 用 Array.isArray 兜底：接口异常或旧版后端返回不带 skills 字段时，
        // 不能因为读 .length 就抛错 —— 这个组件一抛错就是整个侧边栏空白，
        // 代价太大，宁可少显示一段。
        //
        // 默认折叠：技能多的目录能列出十几二十行，展开会把整张卡片撑得很长。
        // 头部整行可点，点一次开、再点关；「全开/全关」放在头部右侧，
        // 折叠状态下也能直接操作，不用先展开。
        (skillList && Array.isArray(skillList.skills) && skillList.skills.length > 0)
          ? h('div', { className: 'wbb-skill-list' + (sw.skills === false ? ' off' : '') },
              h('div', {
                className: 'wbb-skill-head',
                role: 'button',
                tabIndex: 0,
                'aria-expanded': skillsOpen ? 'true' : 'false',
                onClick: () => setSkillsOpen((v) => !v),
                onKeyDown: (e) => {
                  // 键盘可达：回车/空格切换，和无障碍惯例一致
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setSkillsOpen((v) => !v)
                  }
                },
              },
                h('span', { className: 'wbb-skill-toggle' },
                  h('span', { className: 'wbb-caret' + (skillsOpen ? ' open' : '') }, '▸'),
                  h('span', null, `共 ${skillList.total} 个，已开 ${skillList.enabled} 个`),
                ),
                // 按钮上的点击不能冒泡到头部，否则点「全开」会顺带折叠/展开
                h('span', { className: 'wbb-skill-actions' },
                  h('button', {
                    className: 'wbb-link', type: 'button',
                    onClick: (e) => { e.stopPropagation(); setAllSkills(true) },
                  }, '全开'),
                  h('button', {
                    className: 'wbb-link', type: 'button',
                    onClick: (e) => { e.stopPropagation(); setAllSkills(false) },
                  }, '全关'),
                ),
              ),
              skillsOpen
                ? skillList.skills.map((sk) => h('div', { key: sk.name, className: 'wbb-skill-row' },
                    h(Switch, {
                      checked: sk.enabled,
                      onChange: (v) => toggleSkill(sk.name, v),
                      label: `启用 ${sk.name}`,
                    }),
                    h('div', { className: 'wbb-skill-text' },
                      h('div', { className: 'name' }, sk.name),
                      sk.description ? h('div', { className: 'desc' }, sk.description) : null,
                    ),
                  ))
                : null,
            )
          : (skillsCfg.dirs && skillsCfg.dirs.length)
            ? h('div', { className: 'wbb-hint' }, skillListLoading ? '正在读取技能列表…' : '该目录下没有可用技能。')
            : null,

        skills
          ? h(Note, { kind: skills.skipped > 0 ? 'warn' : 'ok' },
              `新选目录已载入 ${skills.usable} 个技能` +
              (skills.skipped > 0 ? `，${skills.skipped} 个格式有问题已忽略` : ''))
          : null,
      ))

      return h('div', { className: 'wbb-page' },
        h(Note, { kind: 'info' },
          '本插件是 DSH 的扩展：只追加内容，不改动 DSH 本体、内置预设或 AGENTS.md。' +
          '四个分区可独立开关，关闭后对应内容不再注入。'),
        // 顶部固定「有未保存修改」条：用户改了一堆文字却忘了点保存时，
        // 刷新就会丢。放在最上面，滚动到哪里都能看到。
        dirty
          ? h('div', { className: 'wbb-dirty-bar' },
              h('span', { className: 'wbb-dirty-dot' }, '●'),
              h('span', { className: 'wbb-dirty-text' }, '有未保存的修改，刷新页面会丢失'),
              h('button', {
                className: 'wbb-btn primary small',
                disabled: busy,
                onClick: save,
              }, busy ? '保存中…' : '立即保存'),
            )
          : null,

        error ? h(Note, { kind: 'err' }, error) : null,
        ...pages,
        h('div', { className: 'wbb-save' },
          h('button', { className: 'wbb-btn primary', disabled: busy, onClick: save },
            busy ? '保存中…' : dirty ? '保存设置 ●' : '保存设置'),
          h('button', {
            className: 'wbb-btn',
            onClick: () => { setScan(null); setImported(null) },
          }, '清除预览'),
          // 状态提示按语义上色：成功绿、失败红，不能只靠读一小行灰字。
          status
            ? h('span', {
                className: 'wbb-status' +
                  (status.includes('失败') ? ' err' : '') +
                  (status.includes('已保存') || status.includes('导入') ? ' ok' : ''),
              }, status)
            : null,
        ),
      )
    }

    // ---------------------------------------------------------------- 注册

    return {
      inject: ['slots'],
      apply(ctx) {
        const ctxRef = { current: ctx }

        // 提供本地化标签：语言切换时由 thunk 重新求值
        const dict = {
          zh: { title: 'WorkBuddy 风格' },
          en: { title: 'WorkBuddy style' },
        }
        const label = () => {
          try {
            const loc = ctx.get('locale')
            const id = loc?.getSnapshot?.()?.id || loc?.getLocale?.()?.id || 'zh'
            return dict[id]?.title ?? dict.zh.title
          } catch {
            return dict.zh.title
          }
        }

        ctx.effect(() =>
          ctx.slots.inject('settings.section', () =>
            ctx.slots.register(
              {
                name: 'settings.section',
                id: 'workbuddy-bridge',
                order: 33,
                label,
              },
              (props) => h(SettingsPage, { ...props, ctxRef }),
            ),
          ),
        )

        // ---- 主侧边栏底部的设置按钮 → 绿底白鲸鱼 ----
        //
        // 之前误以为这个槽位是侧边栏空白的原因，把它去掉过一次。
        // 真正的根因是 toggleSkill/setAllSkills 里 patch 的 TDZ 错误（已修），
        // 与槽位无关，所以这里恢复。
        //
        // 契约（cordis_inspect_query 确认）：
        //   - single 槽，交付的只是「图标 + 文字」内容；
        //   - 按钮外壳、点击行为、打开设置面板全部由 DSH 外壳拥有；
        //   - 因此不能自建 <button>；
        //   - props.wide 表示侧边栏展开；56px 导轨时为 false，
        //     此时外壳只把 label「视觉隐藏」，内容仍需完整渲染。
        ctx.effect(() =>
          ctx.slots.inject('settings.trigger', () =>
            ctx.slots.register(
              { name: 'settings.trigger' },
              (props) => h(SettingsTrigger, props),
            ),
          ),
        )

        // ---- 设置面板左侧导航行图标（「WorkBuddy 风格」那一行） ----
        //
        // 契约：注册 id 必须等于目标 settings.section 的 id，否则不渲染。
        // replaceRisk: none —— 只在该行有图标时替换图形，其余全归外壳。
        ctx.effect(() =>
          ctx.slots.inject('settings.section.icon', () =>
            ctx.slots.register(
              {
                name: 'settings.section.icon',
                id: 'workbuddy-bridge',
                order: 33,
              },
              (props) => h(SectionIcon, props),
            ),
          ),
        )
      },
    }
  },
})
