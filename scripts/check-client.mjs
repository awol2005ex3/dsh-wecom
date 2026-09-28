/**
 * 冒烟执行**浏览器半**（lib/client.js 就是 scripts/wrap-client.mjs 包好的 CJS 闭包工厂），
 * 在 Node 里复现浏览器的加载过程，抓住「页面报 `entry did not activate`」这类只在浏览器
 * 暴露的错误。
 *
 * 覆盖：
 *   1. 工厂能被 window.__ModuleLoader__.load 装载并导出 { name, inject, apply }
 *   2. apply 挂进新版设置页插槽 settings.plugins.tab（id = 宿主配置命名空间），不抛错
 *   3. 插槽完全不可用时退到侧边栏启动器，且不抛错
 *   4. configForms 通道优先（没有 connection 也能装载）
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')

/* ── 最小 DOM / React 替身 ── */

function makeElement(tag) {
  return {
    tagName: String(tag).toUpperCase(),
    style: {},
    dataset: {},
    classList: { add() {}, remove() {} },
    children: [],
    attributes: {},
    textContent: '',
    id: '',
    setAttribute(name, value) { this.attributes[name] = value },
    appendChild(child) { this.children.push(child); return child },
    append(child) { this.children.push(child) },
    addEventListener() {},
    remove() {},
  }
}

const documentStub = {
  createElement: makeElement,
  createTextNode: (text) => ({ text }),
  querySelector: () => null,
  body: makeElement('body'),
  head: makeElement('head'),
  documentElement: makeElement('html'),
}

const reactStub = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useRef: () => ({ current: null }),
  useEffect: () => {},
}

/** 每个用例都跑在全新的 vm 里，避免 `__dshWecomMounted` 之类的全局量串味。 */
function loadBundle() {
  const sandbox = {
    window: {
      __dshWecomMounted: false,
      __ModuleLoader__: { load: (options) => { sandbox.window.__entry = options } },
    },
    document: documentStub,
    MutationObserver: class { observe() {} disconnect() {} },
    clearTimeout,
    setTimeout,
    structuredClone: (value) => JSON.parse(JSON.stringify(value)),
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'lib/client.js' })
  const entry = sandbox.window.__entry
  assert.ok(entry, 'window.__ModuleLoader__.load 未被调用')
  assert.equal(entry.id, 'dsh-plugin-wecom')
  const mod = entry.factory((id) => {
    if (id === 'react') return reactStub
    throw new Error(`未预期的 require: ${id}`)
  })
  return { sandbox, mod }
}

/* ── 1/2：装载 + 挂进新版设置页 tab 插槽 ── */

{
  const { mod } = loadBundle()
  assert.equal(mod.name, 'dsh-plugin-wecom')
  assert.deepEqual([...mod.inject], ['connection'])
  assert.equal(typeof mod.apply, 'function')

  const registered = []
  const slots = {
    // 0.1.7：`settings.plugins.tab` 由「内置插件」页声明；`specDynamic` 是声明探针
    inject(name, callback) {
      if (name !== 'settings.plugins.tab') return () => {}
      const dispose = callback()
      registered.push({ name, dispose })
      return dispose
    },
    register(options, Comp) {
      registered.push({ name: options.name, options, Comp })
      return () => {}
    },
    specDynamic(name) { return name === 'settings.plugins.tab' },
  }
  const rpcCalls = []
  const conn = {
    rpc: {
      call: async (channel, method, payload) => {
        rpcCalls.push({ channel, method, payload })
        return { ok: true, value: { botId: 'bot-1', secret: '***', revision: 3 } }
      },
    },
  }
  const ctx = {
    connection: conn,
    get: (name) => (name === 'connection' ? conn : undefined),
    inject: (deps, callback) => { if (deps.includes('slots')) callback({ slots }) },
  }

  assert.doesNotThrow(() => mod.apply(ctx), 'apply 不得抛错')

  const tab = registered.find((row) => row.name === 'settings.plugins.tab')
  assert.ok(tab, '应注册进 settings.plugins.tab')
  assert.equal(tab.options.id, 'wecom', 'tab 的 id 必须等于宿主配置命名空间')
  assert.equal(typeof tab.options.label, 'function')
  assert.equal(typeof tab.Comp, 'function')
  assert.ok(tab.Comp({}), '组件应返回可渲染的元素')

  // 面板装载时先读一次配置（此例走 RPC 退路通道）
  // 注：对象来自 vm 另一个 realm，deepStrictEqual 会因原型不同而失败，故用 JSON 比对。
  assert.ok(rpcCalls.length >= 1, '面板应读取一次配置')
  assert.equal(rpcCalls[0].channel, '/api')
  assert.equal(rpcCalls[0].method, 'wecom-rpc/get')
  assert.equal(JSON.stringify(rpcCalls[0].payload), JSON.stringify({ args: {} }))
}

/* ── 3：插槽完全不可用 → 退到侧边栏启动器，且不抛错 ── */

{
  const { mod } = loadBundle()
  const conn = { rpc: { call: async () => ({ ok: true, value: { botId: 'bot-1', secret: '***', revision: 1 } }) } }
  const ctx = {
    connection: conn,
    get: (name) => (name === 'connection' ? conn : undefined),
    inject: (deps, callback) => { if (deps.includes('slots')) callback({}) },
  }
  assert.doesNotThrow(() => mod.apply(ctx), '插槽缺席时不得抛错')
}

/* ── 4：configForms 通道优先（没有 connection 也能装载） ── */

{
  const { mod } = loadBundle()
  const writes = []
  const snapshot = {
    status: 'ready',
    value: { botId: 'bot-9', preset: 'ptc', replyMode: 'markdown', sessionTtlMs: 90000, welcomeText: '' },
    revision: 11,
  }
  const form = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    mutate: async (ops, revision) => { writes.push({ ops, revision }); return true },
  }
  const forms = {
    get: (id) => { assert.equal(id, 'wecom'); return form },
    describe: () => ({
      getSnapshot: () => ({
        view: {
          namespaces: [{ ns: 'wecom', value: snapshot.value, revision: 11, secrets: [{ path: ['secret'], set: true }] }],
        },
      }),
    }),
  }
  const ctx = { connection: undefined, get: (name) => (name === 'configForms' ? forms : undefined), inject: () => {} }
  assert.doesNotThrow(() => mod.apply(ctx), 'configForms 通道下不得抛错')
}

/* ── 5：cordis 严格属性访问（未 inject 的服务读属性即抛）——本插件只 inject connection ── */

{
  const { mod } = loadBundle()
  const conn = { rpc: { call: async () => ({ ok: true, value: { botId: 'b', secret: '***', revision: 2 } }) } }
  const injected = new Set(['connection'])
  const base = {
    get: (name) => (name === 'connection' ? conn : undefined),
    inject: (deps, callback) => { if (deps.includes('slots')) callback({}) },
  }
  // cordis 4：属性访问受 inject 约束，未声明的服务读属性抛错
  const strictCtx = new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop]
      if (typeof prop === 'symbol' || prop === 'fiber' || prop === 'logger') return undefined
      if (!injected.has(prop)) {
        throw new TypeError(`cannot get property "${String(prop)}" without inject`)
      }
      return undefined
    },
  })
  assert.doesNotThrow(() => mod.apply(strictCtx), '严格模式下不得抛错（configForms/slots 只能走 ctx.get）')
}

console.log('client-check: OK')
