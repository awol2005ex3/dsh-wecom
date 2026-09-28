/**
 * 用最小假 cordis 上下文驱动插件入口 apply()，守住 dsh ≥ 0.1.7 的契约：
 *   1. 回归：`ctx.settings.register` 已被 dsh 0.1.7 删除——apply 里**绝不能**碰它
 *      （假 ctx 上 `ctx.settings` 是个取值即抛错的 getter，谁调谁炸）
 *   2. 导出的 Config 是带 `.volatile()` 的 schema（否则设置页看不到、也不能热改），
 *      且 secret 字段带 role('secret')（宿主才好脱敏）
 *   3. apply 不抛错，配置缺 botId/secret 时只告警不连网
 *   4. `loader/volatile-update` 监听已挂上：配置热改后能重读并重启服务
 *   5. RPC 路由按 (connection, settings, 命名空间) 注册
 *   6. 清理（ctx.effect 的 disposer）可正常跑完
 */
import assert from 'node:assert/strict'
import { apply, Config, inject, name } from '../lib/index.js'
import { readWecomSettings } from '../lib/settings.js'

/* ── 1. 元数据 ── */

assert.equal(name, 'wecom')
assert.deepEqual([...inject], ['agents', 'agentPresets', 'agentDefaultModel', 'sandboxPolicy', 'connection', 'settings'])
assert.ok(Config && Config.type === 'object' && Config.dict, 'Config 必须是 schemastery 的 object schema')

const expectedVolatile = ['botId', 'secret', 'preset', 'replyMode', 'sessionTtlMs', 'welcomeText']
for (const field of expectedVolatile) {
  const node = Config.dict[field]
  assert.ok(node, `Config 缺少字段 ${field}`)
  assert.equal(node.meta?.volatile, true, `Config.${field} 必须标记 .volatile()，否则设置页不可见/不可热改`)
}
assert.equal(Config.dict.secret.meta.role, 'secret', 'secret 必须 role("secret") 供宿主脱敏')

/* ── 2. 配置读取（volatile 引用与普通值都要能读） ── */

assert.deepEqual(readWecomSettings(undefined), {
  botId: '', secret: '', preset: 'standard', replyMode: 'stream', sessionTtlMs: 1800000, welcomeText: undefined,
})
assert.deepEqual(readWecomSettings({
  botId: { get: () => 'b1' },
  secret: { get: () => 's1' },
  preset: { get: () => 'ptc' },
  replyMode: { get: () => 'markdown' },
  sessionTtlMs: { get: () => 60000 },
  welcomeText: { get: () => '  hi  ' },
}), {
  botId: 'b1', secret: 's1', preset: 'ptc', replyMode: 'markdown', sessionTtlMs: 60000, welcomeText: 'hi',
})
// 引用抛错时退回默认值，而不是让插件崩溃
assert.equal(readWecomSettings({ botId: { get() { throw new Error('boom') } } }).botId, '')
// 普通值（旧 dsh / 测试替身）也能读
assert.equal(readWecomSettings({ botId: 'plain' }).botId, 'plain')

/* ── 3. 驱动 apply ── */

const logs = { info: [], warn: [], error: [] }
const volatileListeners = []
const routes = new Map()
const cleanups = []

const settingsService = {
  describe: () => [{ ns: 'wecom', value: { botId: '', preset: 'standard' }, revision: 1, secrets: [] }],
  update: async () => {},
}

const ctx = {
  logger: () => ({
    info: (...a) => logs.info.push(a),
    warn: (...a) => logs.warn.push(a),
    error: (...a) => logs.error.push(a),
    debug: () => {},
  }),
  get: (service) => {
    if (service === 'settings') return settingsService
    if (service === 'connection') {
      return { fetch: { register: (route) => { routes.set(route.path, route); return async () => { routes.delete(route.path) } } } }
    }
    return undefined
  },
  on: (event, listener) => {
    if (event === 'loader/volatile-update') volatileListeners.push(listener)
    return () => {}
  },
  effect: (fn) => { const cleanup = fn(); cleanups.push(cleanup); return cleanup },
}

// dsh 0.1.7 没有 ctx.settings.register —— 访问即抛错，确保 apply 绝不碰它。
Object.defineProperty(ctx, 'settings', {
  get() { throw new TypeError('ctx.settings.register is not a function') },
})

// 配置缺 botId/secret：只告警、不建 ws（引用的 get() 恒为 undefined，绝不触网）
const config = Object.fromEntries(expectedVolatile.map((field) => [field, { get: () => undefined }]))
assert.doesNotThrow(() => apply(ctx, config), 'apply 不得抛错（旧版因 ctx.settings.register 而崩）')
await new Promise((resolve) => setImmediate(resolve))

assert.equal(logs.error.length, 0, `apply 阶段不应有 error 日志：${JSON.stringify(logs.error)}`)
assert.ok(
  logs.warn.some((args) => String(args[0]).includes('botId/secret 未配置')),
  '未配置时应给出明确告警',
)
assert.deepEqual([...routes.keys()].sort(), ['/api/wecom-rpc/get', '/api/wecom-rpc/update'], 'RPC 路由应按 (connection, settings) 注册')

/* ── 4. 配置热更新：volatile 更新广播 → 重读 + 重启 ── */

assert.equal(volatileListeners.length, 1, 'apply 必须挂 loader/volatile-update 监听（配置热改的唯一入口）')

const warningsBefore = logs.warn.length
const infosBefore = logs.info.length
volatileListeners.forEach((listener) => listener())
await new Promise((resolve) => setImmediate(resolve))

assert.ok(
  logs.info.slice(infosBefore).some((args) => String(args[0]).includes('settings updated')),
  'volatile 更新后应记录重启日志',
)
assert.ok(logs.warn.length > warningsBefore, '重读后应重新按现值判定（此处仍未配置 → 再次告警）')

/* ── 5. 清理 ── */

for (const cleanup of cleanups) {
  if (typeof cleanup === 'function') await cleanup()
}
await new Promise((resolve) => setImmediate(resolve))
assert.ok(logs.info.some((args) => String(args[0]).includes('disposing')), '清理应跑到插件 dispose 日志')

console.log('plugin-check: OK')
