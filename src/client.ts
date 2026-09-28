/**
 * 企业微信机器人插件 · 浏览器端 bundle 模块体。
 *
 * 构建契约同 dsh-role-manager/src/client.ts：
 * 本文件经 tsc 编译后，由 scripts/wrap-client.mjs 包上闭包工厂外壳。
 *
 * 功能：提供 wecom 插件的配置面板（botId/secret/preset/replyMode 等）。
 *
 * 读写通道（运行时择优，见 createChannel）：
 * 1. 首选 dsh 自带的配置表单服务 `ctx.configForms`（设置页官方通道：
 *    描述镜像 + `settings.mutate` 远程写，含 secret 脱敏与乐观并发）；
 * 2. 退路是插件自己的宿主 RPC `/api/wecom-rpc/{get,update}`（宿主端用
 *    connection.fetch.register 挂 exact 路由）。
 *
 * 挂载策略（设置页插槽，逐级降级）：
 * 1. `settings.plugins.tab`（dsh ≥ 0.1.7：设置 → 插件 → 内置插件 的 tab，
 *    options.id 必须等于宿主配置命名空间 'wecom'）；
 * 2. `settings.plugin.item`（旧版「设置 → 插件 → 插件配置」卡片）；
 * 3. `settings.section`（设置导航里的独立分区）；
 * 4. 都没有时回退旧行为：侧边栏「⚙ 企微」启动器 + 浮动面板。
 * 面板经 React 壳组件挂载真实 DOM。
 *
 * ⚠ 退路通道固定为 /api：宿主端是 connection.fetch.register() 注册的 exact 路由
 * （0.1.5 起 rpc.handle 对插件失效），只有 /api 前缀才会被路由表命中。
 */

const PLUGIN_ID = 'dsh-plugin-wecom'
const RPC_CHANNEL = '/api'
const RPC_PREFIX = 'wecom-rpc/'

declare const module: { exports: unknown }
declare function require(id: string): unknown

const win = window as unknown as { __dshWecomMounted?: boolean }
const doc = document

/* ── 工具函数 ── */

type ElProps = { style?: string; [key: string]: unknown }

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: ElProps,
  children?: (Node | string)[],
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag)
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (key === 'style') node.setAttribute('style', value as string)
      else (node as unknown as Record<string, unknown>)[key] = value
    }
  }
  if (children) {
    for (const c of children) node.append(typeof c === 'string' ? doc.createTextNode(c) : c)
  }
  return node
}

/* ── RPC 调用 ── */

interface RpcResponse {
  ok: boolean
  value?: unknown
  /** 0.1.5 起宿主必须回 code / message / details，否则浏览器校验信封失败。 */
  error?: { code: string; message: string; details?: unknown }
}

async function callRpc(conn: any, endpoint: string, args?: Record<string, unknown>): Promise<unknown> {
  const res = (await conn.rpc.call(RPC_CHANNEL, `${RPC_PREFIX}${endpoint}`, args ? { args } : {})) as RpcResponse
  if (!res || res.ok !== true) {
    throw new Error(res?.error?.message ?? 'rpc error')
  }
  return res.value
}

/* ── 配置读写通道 ── */

/** 面板读写配置的最小契约；两个实现：dsh 官方 configForms、插件自建 RPC。 */
interface SettingsChannel {
  read(): Promise<WecomConfig>
  write(patch: Record<string, unknown>, revision?: number): Promise<void>
}

/**
 * 安全地取一个服务。
 *
 * cordis 4 的属性访问受 `inject` 严格约束：本插件只声明了 `connection`，读
 * `ctx.configForms` / `ctx.slots` 会抛 `cannot get property "…" without inject`，
 * 进而让整个浏览器半的 fiber 进入 failed（页面只显示「entry did not activate」）。
 * `ctx.get(name)` 是官方的可选查找，不受 inject 限制；直接取属性只留给测试替身。
 */
function service(ctx: any, name: string): any {
  try {
    if (typeof ctx?.get === 'function') return ctx.get(name)
    return ctx?.[name]
  } catch {
    return undefined
  }
}

/** 退路通道：插件宿主端的 /api/wecom-rpc/* 端点。 */
function rpcChannel(conn: any): SettingsChannel | undefined {
  if (!conn || !conn.rpc || typeof conn.rpc.call !== 'function') return undefined
  return {
    read: async () => (await callRpc(conn, 'get', {})) as WecomConfig,
    write: async (patch, revision) => {
      const args = revision === undefined ? patch : { ...patch, revision }
      await callRpc(conn, 'update', args)
    },
  }
}

/**
 * 首选通道：dsh 自带的配置表单服务（`@deepseek-ai/dsh-client-ui-settings` provide 的
 * `configForms`）。
 *
 * `get(entryId)` 拿到本命名空间的表单控制器：
 *   - `getSnapshot()` → `{ status, value, revision, writable }`（`value` 已按 schema 脱敏）；
 *   - `mutate(ops, revision)` → 走远端 `settings.mutate` 落盘（volatile 字段写进 profile
 *     patch，宿主据此热更新，无需重挂插件）。
 * secret 是否已配置要看描述镜像里的 `secrets[]`（值本身永不过线）。
 *
 * 服务/命名空间任一步不可得时返回 undefined，交由 RPC 退路。
 */
function configFormsChannel(ctx: any, ns: string): SettingsChannel | undefined {
  const forms = service(ctx, 'configForms')
  if (!forms || typeof forms.get !== 'function') return undefined

  let resolved = false
  let usable = false

  /** 首次使用才解析命名空间：镜像可能晚于本插件就绪。 */
  function ensure(): boolean {
    if (resolved) return usable
    resolved = true
    try {
      const mirror = typeof forms.describe === 'function' ? forms.describe() : undefined
      if (!mirror || typeof mirror.getSnapshot !== 'function') return false
      usable = mirror.getSnapshot()?.view?.namespaces?.some((row: any) => row?.ns === ns) === true
    } catch {
      return false
    }
    return usable
  }

  if (!ensure()) return undefined

  const form = (): any => forms.get(ns)

  /** 表单镜像从宿主拉取是异步的：等 `status === 'ready'`（超时/不可用都报错，别让面板一直转圈）。 */
  function waitReady(): Promise<any> {
    const ready = (): any => {
      const snap = form().getSnapshot()
      return snap?.status === 'ready' ? snap : undefined
    }
    const settled = ready()
    if (settled) return Promise.resolve(settled)

    return new Promise((resolve, reject) => {
      let done = false
      const timer = setTimeout(() => {
        if (done) return
        done = true
        off?.()
        reject(new Error('读取配置超时（宿主配置镜像未就绪）'))
      }, 15000)
      const off = typeof form().subscribe === 'function' ? form().subscribe(check) : undefined

      function check(): void {
        if (done) return
        const snap = form().getSnapshot()
        if (snap?.status === 'ready') {
          done = true
          clearTimeout(timer)
          off?.()
          resolve(snap)
        } else if (snap?.status === 'unavailable') {
          done = true
          clearTimeout(timer)
          off?.()
          reject(new Error('宿主配置表单不可用（本页不是受信任的 loopback 页面？）'))
        }
      }
      check()
    })
  }

  /** secret 只暴露「是否已配置」：读描述镜像的脱敏槽位。 */
  function secretSet(): boolean {
    try {
      const view = forms.describe()?.getSnapshot()?.view
      const row = view?.namespaces?.find((candidate: any) => candidate?.ns === ns)
      return row?.secrets?.some((slot: any) => slot?.path?.length === 1 && slot.path[0] === 'secret' && slot.set) === true
    } catch {
      return false
    }
  }

  return {
    async read() {
      const snap = await waitReady()
      const value = (snap?.value ?? {}) as Record<string, unknown>
      return {
        ...value,
        secret: secretSet() ? '***' : '',
        revision: snap?.revision,
      } as WecomConfig
    },
    async write(patch, revision) {
      const ops = Object.entries(patch)
        .filter(([, value]) => value !== undefined)
        .map(([path, value]) => ({ op: 'set', path: [path], value }))
      if (ops.length === 0) return
      const ok = await form().mutate(ops, revision)
      if (ok !== true) throw new Error('保存被宿主拒绝（配置可能已被其他页面改动，请重试）')
    },
  }
}

/**
 * 运行时择优建通道：每次读写都重新探测一次 `configForms`（宿主表单服务可能比本插件
 * 就绪得晚），拿不到才退到插件自建的 RPC。
 *
 * 注意这里**不缓存**探测结果：早期探测失败不代表以后也不可用（设置页的配置镜像要等
 * 宿主首次 describe 回来）。两个通道的代价都很低（一次 map 查找 + 一次 rpc 信封）。
 */
function createChannel(ctx: any): SettingsChannel | undefined {
  const resolve = (): SettingsChannel | undefined =>
    configFormsChannel(ctx, SETTINGS_NS) ?? rpcChannel(service(ctx, 'connection'))

  if (!resolve()) return undefined

  const required = (): SettingsChannel => {
    const channel = resolve()
    if (!channel) throw new Error('没有可用的配置读写通道（configForms / RPC 均不可用）')
    return channel
  }

  return {
    read: () => required().read(),
    write: (patch, revision) => required().write(patch, revision),
  }
}

/* ── 配置面板 ── */

/** 设置页内嵌模式：随卡片容器布局，继承对话框配色。 */
const PANEL_CSS = [
  'position:relative;width:100%;max-width:520px;box-sizing:border-box;',
  'overflow:auto;background:transparent;color:inherit;border:1px solid rgba(127,127,127,.25);',
  'border-radius:12px;font:13px/1.5 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;',
  'padding:14px;margin:8px 0;',
].join('')

/** 浮动面板回退模式：固定在视口左下。 */
const PANEL_FLOAT_CSS = [
  'position:fixed;left:16px;bottom:64px;z-index:2147483646;width:380px;max-height:80vh;',
  'overflow:auto;background:#fff;color:#1f2328;border:1px solid #d0d7de;border-radius:12px;',
  'box-shadow:0 8px 28px rgba(0,0,0,.18);font:13px/1.5 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;',
  'padding:16px;',
].join('')

const FIELD_CSS = 'width:100%;box-sizing:border-box;padding:5px 8px;margin-bottom:4px;border:1px solid #d0d7de;border-radius:6px;font-size:13px;'
const LABEL_CSS = 'display:block;margin-top:10px;font-weight:600;color:#24292f;'
const HINT_CSS = 'display:block;font-size:11px;color:#57606a;margin-bottom:4px;'

interface WecomConfig {
  botId: string
  secret: string
  preset: string
  replyMode: 'markdown' | 'stream'
  sessionTtlMs: number
  welcomeText?: string
  /** 读出配置时宿主给的乐观并发令牌，写回时原样带上（RPC 通道会用到）。 */
  revision?: number
}

interface PanelHandle {
  root: HTMLElement
  refresh: () => void
  /** true = 浮动面板（显示关闭按钮）；false = 设置页内嵌卡片。 */
  setChrome: (floating: boolean) => void
}

function buildPanel(channel: SettingsChannel): PanelHandle {
  const status = el('div', { style: 'margin:4px 0;min-height:16px;font-size:12px;' })
  let savedSecret = ''
  /** 最近一次读到的 revision：写回时做乐观并发校验。 */
  let revision: number | undefined

  function say(node: HTMLElement, text: string, ok: boolean): void {
    node.textContent = text
    node.style.color = ok ? '#1a7f37' : '#cf222e'
  }

  /* 表单字段 */
  const botIdInput = el('input', { placeholder: '必填', style: FIELD_CSS }) as HTMLInputElement
  const secretInput = el('input', { type: 'password', placeholder: '留空则不修改', style: FIELD_CSS }) as HTMLInputElement

  const presetInput = el('input', { placeholder: 'standard', style: FIELD_CSS }) as HTMLInputElement
  const sessionTtlInput = el('input', { type: 'number', placeholder: '1800000', min: '60000', style: FIELD_CSS }) as HTMLInputElement
  const welcomeTextInput = el('textarea', { placeholder: '用户进入会话时的欢迎语（支持 Markdown），留空使用默认文案', style: FIELD_CSS + 'min-height:60px;resize:vertical;' }) as HTMLTextAreaElement

  /* 单选项：回复模式 */
  const streamRadio = el('input', { type: 'radio', name: 'replyMode', value: 'stream', id: 'rm-stream' }) as HTMLInputElement
  const markdownRadio = el('input', { type: 'radio', name: 'replyMode', value: 'markdown', id: 'rm-markdown' }) as HTMLInputElement

  /* 表单保存（保存反馈放在按钮旁，面板顶部状态在设置页里可能滚出视口） */
  const saveBtn = el('button', {
    type: 'button',
    textContent: '保存配置',
    style: 'margin-top:12px;padding:6px 16px;font-size:13px;cursor:pointer;border:1px solid #1f6feb;background:#1f6feb;color:#fff;border-radius:6px;',
  }) as HTMLButtonElement
  const saveStatus = el('span', { style: 'margin-left:10px;font-size:12px;' })

  function getFormValues(): Record<string, unknown> {
    const patch: Record<string, unknown> = {
      botId: botIdInput.value.trim(),

      preset: presetInput.value.trim() || 'standard',
      replyMode: streamRadio.checked ? 'stream' : 'markdown',
      sessionTtlMs: parseInt(sessionTtlInput.value, 10) || 1800000,
      welcomeText: welcomeTextInput.value.trim(),
    }
    const secret = secretInput.value
    if (secret && secret !== savedSecret) {
      patch.secret = secret
    }
    return patch
  }

  function setFormValues(cfg: WecomConfig): void {
    botIdInput.value = cfg.botId || ''
    savedSecret = cfg.secret || ''
    secretInput.value = ''
    secretInput.placeholder = cfg.secret === '***' ? '已配置（输入新值覆盖）' : '必填'

    presetInput.value = cfg.preset || ''
    if (cfg.replyMode === 'markdown') markdownRadio.checked = true; else streamRadio.checked = true
    sessionTtlInput.value = String(cfg.sessionTtlMs ?? 1800000)
    welcomeTextInput.value = cfg.welcomeText ?? ''
  }

  async function refresh(showMsg = true): Promise<void> {
    try {
      const cfg = await channel.read()
      revision = cfg.revision
      setFormValues(cfg)
      if (showMsg) say(status, '✓ 已加载', true)
    } catch (err) {
      if (showMsg) say(status, err instanceof Error ? `加载失败：${err.message}` : '加载失败', false)
    }
  }

  saveBtn.addEventListener('click', async () => {
    const patch = getFormValues()
    if (!(patch.botId as string)) {
      say(saveStatus, 'botId 为必填项', false)
      return
    }
    if (!savedSecret && !(patch.secret as string)) {
      say(saveStatus, 'secret 为必填项', false)
      return
    }
    saveBtn.disabled = true
    saveBtn.textContent = '保存中…'
    try {
      await channel.write(patch, revision)
      say(saveStatus, '✓ 已保存', true)
      void refresh(false)
    } catch (err) {
      say(saveStatus, err instanceof Error ? `保存失败：${err.message}` : '保存失败', false)
      // 失败多半是 revision 过期或配置被改名：重新读一次，让用户看到真实状态
      void refresh(false)
    } finally {
      saveBtn.disabled = false
      saveBtn.textContent = '保存配置'
    }
  })

  /* 关闭按钮（仅浮动模式显示） */
  const closeBtn = el('button', {
    type: 'button',
    textContent: '✕',
    ariaLabel: '关闭',
    title: '关闭',
    style: 'margin-left:8px;padding:2px 8px;font-size:13px;line-height:1;cursor:pointer;border:1px solid #d0d7de;background:#f6f8fa;color:#57606a;border-radius:6px;display:none;',
  }) as HTMLButtonElement

  const root = el('div', { style: PANEL_CSS }, [
    el('div', { style: 'display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;' }, [
      el('div', { style: 'font-weight:700;font-size:14px;', textContent: '⚙ 企微机器人配置' }),
      closeBtn,
    ]),
    status,

    /* botId */
    el('label', { style: LABEL_CSS, textContent: 'Bot ID' }),
    el('span', { style: HINT_CSS, textContent: '企微智能机器人 Bot ID（API 模式 → 长连接页面获取）' }),
    botIdInput,

    /* secret */
    el('label', { style: LABEL_CSS, textContent: 'Bot Secret' }),
    el('span', { style: HINT_CSS, textContent: '仅创建时显示一次，丢失需重新生成。保持为空则不修改当前密钥。' }),
    secretInput,


    /* preset */
    el('label', { style: LABEL_CSS, textContent: 'Preset' }),
    el('span', { style: HINT_CSS, textContent: 'Agent 使用的 dsh preset 名称' }),
    presetInput,

    /* replyMode */
    el('label', { style: LABEL_CSS, textContent: '回复模式' }),
    el('div', { style: 'margin:4px 0;' }, [
      el('label', { style: 'margin-right:16px;cursor:pointer;' }, [
        streamRadio, el('span', { textContent: ' 流式（stream）' }),
      ]),
      el('label', { style: 'cursor:pointer;' }, [
        markdownRadio, el('span', { textContent: ' 一次性（markdown）' }),
      ]),
    ]),

    /* sessionTtlMs */
    el('label', { style: LABEL_CSS, textContent: '会话超时（毫秒）' }),
    el('span', { style: HINT_CSS, textContent: '最小 60000（1 分钟），默认 1800000（30 分钟）' }),
    sessionTtlInput,

    /* welcomeText */
    el('label', { style: LABEL_CSS, textContent: '欢迎语' }),
    el('span', { style: HINT_CSS, textContent: '用户进入会话时展示的 Markdown 文本，留空使用默认文案' }),
    welcomeTextInput,

    el('div', { style: 'display:flex;align-items:center;' }, [saveBtn, saveStatus]),
  ])

  closeBtn.addEventListener('click', () => { root.style.display = 'none' })

  function setChrome(floating: boolean): void {
    root.style.cssText = floating ? PANEL_FLOAT_CSS : PANEL_CSS
    closeBtn.style.display = floating ? '' : 'none'
    if (!floating) root.style.display = ''
  }

  void refresh()
  return { root, refresh, setChrome }
}

/* ── 挂载进 dsh 设置页（主路径） ── */

/**
 * 宿主配置命名空间（= profile 条目 id）。
 *
 * `settings.plugins.tab` 的 `id` / 旧版 `settings.plugin.item` 的 `key` 必须是它，
 * 才能被设置页派发到本插件的表单。
 */
const SETTINGS_NS = 'wecom'
const SECTION_LABEL = '企微机器人'

/** 设置页候选插槽，按优先级从高到低（见 tryRegisterSettingsSlot 的说明）。 */
function settingsSlotOptions(React: any): Array<[string, Record<string, unknown>]> {
  // 新版设置页的 label 由 slots 的 resolveSlotLabel 解析，函数/字符串都可以；
  // 用函数形式以兼容两种实现。
  const label = (): string => SECTION_LABEL
  return [
    // dsh ≥ 0.1.7：设置 → 插件 → 内置插件 里的 tab（id 需等于宿主配置命名空间）
    ['settings.plugins.tab', { id: SETTINGS_NS, order: 20, label }],
    // 旧版：设置 → 插件 → 插件配置 的卡片（key 命中命名空间才会被派发）
    ['settings.plugin.item', { key: SETTINGS_NS, label }],
    // 最后退路：设置导航里的独立分区
    ['settings.section', { id: PLUGIN_ID, label, title: SECTION_LABEL, icon: createNavIcon(React) }],
  ]
}

function createSettingsComponent(React: any, handle: PanelHandle): any {
  return function WecomSettings() {
    const ref = React.useRef(null)
    React.useEffect(function () {
      const node = ref.current as HTMLElement | null
      if (!node) return
      handle.setChrome(false)
      node.appendChild(handle.root)
      handle.refresh()
    }, [])
    return React.createElement('div', { ref, 'data-dsh-wecom-settings': 'true' })
  }
}

function createNavIcon(React: any): any {
  return function NavIcon(props: Record<string, unknown>) {
    return React.createElement(
      'svg',
      Object.assign({ width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, 'aria-hidden': true }, props),
      React.createElement('path', { d: 'M21 11.5a8.38 8.38 0 0 1-8.5 8.5 9.26 9.26 0 0 1-3.8-.8L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 8.5-8.5 8.38 8.38 0 0 1 8.5 8.5z' }),
    )
  }
}

/**
 * 把面板注册进 dsh 设置页，按优先级择一：`settings.plugins.tab`（0.1.7）→
 * `settings.plugin.item`（旧版卡片）→ `settings.section`（独立分区）。
 *
 * 插槽的声明早晚不确定（`settings.plugins.tab` 由「内置插件」页声明），所以统一走
 * `slots.inject(name, cb)`：声明出现即回调、声明消失即释放。同一时刻只允许挂在一个
 * 插槽上（面板是同一份 DOM，注册两处会互相搬走）。
 *
 * @returns true = 面板此刻已挂在设置页里（调用方不必再挂回退启动器）；
 *   false = 只能挂回退；此时 onSlotted 会在插槽稍后真正注册时触发，用于撤掉回退。
 */
function tryRegisterSettingsSlot(ctx: any, handle: PanelHandle, onSlotted: () => void): boolean {
  let wired = false
  let mounted = false

  const register = (slots: any): void => {
    if (wired || !slots || typeof slots.inject !== 'function') return
    let React: any
    try { React = require('react') } catch { return }
    if (!React || typeof React.createElement !== 'function') return
    wired = true

    const Comp = createSettingsComponent(React, handle)
    const options = settingsSlotOptions(React)
    const priority = new Map(options.map(([name], index) => [name, index]))
    const mountedAt = new Set<string>()

    /** 插槽此刻是否已声明（拿不到探针时按「未知」处理）。 */
    const declared = (name: string): boolean => {
      if (typeof slots.specDynamic !== 'function') return false
      try { return Boolean(slots.specDynamic(name)) } catch { return false }
    }

    for (const [name, opts] of options) {
      try {
        slots.inject(name, () => {
          // 已有更高优先级的插槽处于已声明状态 → 让位（0.1.7 里 settings.section 同样存在）
          for (const [other] of options) {
            if (priority.get(other)! < priority.get(name)! && declared(other)) return
          }
          // 已经挂在别的插槽上：不重复注册，否则同一份 DOM 会被搬来搬去
          if (mountedAt.size > 0 && !mountedAt.has(name)) return

          const dispose = slots.register({ name, ...opts }, Comp)
          mountedAt.add(name)
          mounted = true
          onSlotted()
          return () => {
            mountedAt.delete(name)
            if (typeof dispose === 'function') dispose()
          }
        })
      } catch { /* 单个插槽注入失败不影响其余候选 */ }
    }
  }

  try {
    // slots 服务可能比本插件晚就绪：先试延迟注入，再试同步取用（两者内部去重）。
    if (typeof ctx?.inject === 'function') ctx.inject(['slots'], (scope: any) => { register(scope?.slots) })
    register(service(ctx, 'slots'))
  } catch { /* 回退到侧边栏启动器 */ }
  return mounted
}

/* ── 回退挂载：侧边栏启动器 + 浮动面板 ── */

const SIDEBAR_SLOT = 'sidebar.footer.action'
const SIDEBAR_BTN_CSS =
  'display:flex;align-items:center;gap:6px;width:100%;box-sizing:border-box;' +
  'margin:4px 0;padding:8px 10px;font-size:13px;cursor:pointer;' +
  'border:1px solid rgba(127,127,127,.25);background:transparent;color:inherit;' +
  'border-radius:8px;'
const FLOAT_BTN_CSS =
  'position:fixed;left:16px;bottom:16px;z-index:2147483647;padding:9px 14px;' +
  'font-size:13px;background:#1f6feb;color:#fff;border:none;border-radius:8px;' +
  'box-shadow:0 2px 8px rgba(0,0,0,.3);margin:0;'

function mountLauncher(launcher: HTMLButtonElement): () => void {
  let dead = false
  const styleSidebar = (): void => { launcher.style.cssText = SIDEBAR_BTN_CSS }
  const styleFloat = (): void => { launcher.style.cssText = FLOAT_BTN_CSS }

  function sidebarHost(): Element | null {
    return doc.querySelector(`[data-slot="${SIDEBAR_SLOT}"]`)
  }
  function ensureMounted(): void {
    if (dead) return
    const host = sidebarHost()
    if (host) {
      if (launcher.parentElement !== host) { host.append(launcher); styleSidebar() }
    } else if (launcher.parentElement !== doc.body) {
      doc.body.append(launcher); styleFloat()
    }
  }
  ensureMounted()
  const observer = new MutationObserver(() => ensureMounted())
  observer.observe(doc.documentElement, { childList: true, subtree: true })
  return () => { dead = true; observer.disconnect(); launcher.remove() }
}

/* ── 客户端插件契约 ── */

function apply(ctx: any): void {
  if (win.__dshWecomMounted === true) return
  // 通道在首次读写时才最终决定（configForms 可能比本插件就绪得晚），所以这里只判断
  // 「有没有任何可用通道」。
  const channel = createChannel(ctx)
  if (!channel) return
  win.__dshWecomMounted = true

  const handle = buildPanel(channel)
  const panel = handle.root
  panel.id = 'dsh-wecom-panel'

  let disposeLauncher: (() => void) | undefined
  // 已挂进设置页 → 不需要回退启动器；否则先挂，插槽稍后真正就绪时由 onSlotted 撤掉。
  if (tryRegisterSettingsSlot(ctx, handle, () => { disposeLauncher?.() })) return

  // 回退：设置页插槽不可用时保留侧边栏启动器 + 浮动面板
  handle.setChrome(true)
  panel.style.display = 'none'
  doc.body.append(panel)

  const launcher = el('button', {
    textContent: '⚙ 企微',
    id: 'dsh-wecom-launcher',
  }) as HTMLButtonElement

  launcher.addEventListener('click', () => {
    if (panel.style.display === 'none') {
      panel.style.display = 'block'
      handle.refresh()
    } else {
      panel.style.display = 'none'
    }
  })

  disposeLauncher = mountLauncher(launcher)
}

module.exports = { name: PLUGIN_ID, inject: ['connection'], apply }