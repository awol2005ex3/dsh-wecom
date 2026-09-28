/**
 * 用假 `connection` + 假 `settings` 驱动插件宿主 RPC，校验：
 *   1. 路由以 exact Fetch 方式注册（POST / buffered），可反注册
 *   2. get：secret 必须脱敏、明文绝不过线，并回传 revision
 *   3. update：patch 落到 settings.update(ns, patch, revision)；未提交 secret 不动已存密钥
 *   4. 陈旧 revision 冲突（SETTINGS_CONFLICT）→ 用最新值重写一次
 *   5. 烂信封 → 400；业务错误 → 200 + 完整信封（code/message/details 缺一不可）
 *   6. settings 服务缺席 / 命名空间对不上 → 报错而非静默返回空值
 */
import assert from 'node:assert/strict'
import { registerRpcHandler } from '../lib/rpc.js'

const routes = new Map()
const connection = {
  fetch: {
    register(route) {
      if (routes.has(route.path)) throw new Error(`already registered: ${route.path}`)
      routes.set(route.path, route)
      return async () => { routes.delete(route.path) }
    },
  },
}

/* ── 宿主 settings 服务替身（dsh ≥ 0.1.7 `SettingsForms` 的两方法契约） ── */

const state = {
  value: { botId: 'bot-1', secret: 's3cr3t', preset: 'standard', replyMode: 'stream', sessionTtlMs: 1800000 },
  revision: 7,
}
const updates = []

const settings = {
  describe(options) {
    assert.equal(options?.redactSecrets, true, '宿主半必须要求脱敏')
    const { secret: _secret, ...rest } = state.value
    return [{
      ns: 'wecom',
      // 脱敏视图：secret 字段直接不在 value 里
      value: rest,
      revision: state.revision,
      secrets: [{ path: ['secret'], set: Boolean(state.value.secret) }],
    }]
  },
  async update(ns, patch, expectedRevision) {
    assert.equal(ns, 'wecom')
    if (expectedRevision !== undefined && expectedRevision !== state.revision) {
      throw Object.assign(new Error('stale revision'), { code: 'SETTINGS_CONFLICT' })
    }
    updates.push({ patch, expectedRevision })
    Object.assign(state.value, patch)
    state.revision += 1
  },
}

const warnings = []

const dispose = registerRpcHandler(connection, settings, 'wecom', (m) => warnings.push(m))

assert.deepEqual([...routes.keys()].sort(), ['/api/wecom-rpc/get', '/api/wecom-rpc/update'])
assert.equal(warnings.length, 0)

async function post(path, body) {
  const route = routes.get(path)
  assert.ok(route, `route missing: ${path}`)
  assert.deepEqual(route.methods, ['POST'])
  assert.equal(route.requestBody, 'buffered')
  return route.fetch(new Request(`http://dsh.internal${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
}

function rpc(path, args) {
  return post(path, { type: 'client-request', rpcId: `id-${Math.random()}`, method: `wecom-rpc/${path.split('/').pop()}`, payload: { args } })
}

// 1. get：secret 必须脱敏，明文绝不过线，并回传 revision
{
  const res = await post('/api/wecom-rpc/get', { type: 'client-request', rpcId: 'r1', method: 'wecom-rpc/get', payload: {} })
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.type, 'server-response')
  assert.equal(json.rpcId, 'r1')
  assert.equal(json.result.ok, true)
  assert.equal(json.result.value.secret, '***')
  assert.equal(json.result.value.botId, 'bot-1')
  assert.equal(json.result.value.revision, 7)
  assert.ok(!JSON.stringify(json).includes('s3cr3t'), '响应里不得出现 secret 明文')
}

// 2. update：patch 落到 settings.update，返回新 revision
{
  const res = await rpc('/api/wecom-rpc/update', { botId: 'bot-2', sessionTtlMs: 60000, revision: 7 })
  const json = await res.json()
  assert.equal(json.result.ok, true, JSON.stringify(json.result))
  assert.deepEqual(updates[0].patch, { botId: 'bot-2', sessionTtlMs: 60000 })
  assert.equal(updates[0].expectedRevision, 7)
  assert.equal(json.result.value.revision, 8)
  assert.equal(state.value.secret, 's3cr3t', '未提交 secret 时不得改动已存密钥')
}

// 3. 陈旧 revision 冲突 → 用最新值无条件重写一次（失败的那次不会提交，所以只有 1 次）
{
  updates.length = 0
  const res = await rpc('/api/wecom-rpc/update', { botId: 'bot-3', revision: 1 })
  const json = await res.json()
  assert.equal(json.result.ok, true, JSON.stringify(json.result))
  assert.equal(updates.length, 1, '冲突那次被拒后应只重试一次')
  assert.equal(updates[0].expectedRevision, undefined, '重试必须去掉陈旧 revision')
  assert.equal(state.value.botId, 'bot-3')
}

// 4. 空 patch → 不触发写入
{
  updates.length = 0
  const res = await rpc('/api/wecom-rpc/update', {})
  const json = await res.json()
  assert.equal(json.result.ok, true)
  assert.equal(updates.length, 0)
}

// 5. 烂信封 → 400（无 rpcId 可回填）
{
  const res = await post('/api/wecom-rpc/get', { type: 'nope' })
  assert.equal(res.status, 400)
}

// 6. 业务抛错 → 200 + 完整错误信封（code/message/details 缺一不可）
{
  const errRoutes = new Map()
  registerRpcHandler(
    { fetch: { register(route) { errRoutes.set(route.path, route); return async () => {} } } },
    undefined, // settings 服务缺席
    'wecom',
    () => {},
  )
  const route = errRoutes.get('/api/wecom-rpc/get')
  const res = await route.fetch(new Request('http://dsh.internal/api/wecom-rpc/get', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'r6', method: 'wecom-rpc/get', payload: {} }),
  }))
  const json = await res.json()
  assert.equal(json.result.ok, false)
  assert.equal(json.result.error.code, 'gateway/bad-request')
  assert.ok(json.result.error.message.length > 0)
  assert.deepEqual(json.result.error.details, {})
}

// 7. settings 里没有本命名空间（条目 id 不一致）→ 报错而不是返回空值
{
  const oddRoutes = new Map()
  registerRpcHandler(
    { fetch: { register(route) { oddRoutes.set(route.path, route); return async () => {} } } },
    { describe: () => [{ ns: 'other', value: {}, revision: 1 }], update: async () => {} },
    'wecom',
    () => {},
  )
  const route = oddRoutes.get('/api/wecom-rpc/get')
  const res = await route.fetch(new Request('http://dsh.internal/api/wecom-rpc/get', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'r7', method: 'wecom-rpc/get', payload: {} }),
  }))
  const json = await res.json()
  assert.equal(json.result.ok, false)
  assert.match(json.result.error.message, /wecom/)
}

// 8. 反注册
await dispose()
assert.equal(routes.size, 0)

console.log('rpc-check: OK')
