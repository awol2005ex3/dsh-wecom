import type { WecomSettings } from './settings.js'

/**
 * 插件 RPC 的挂载点：0.1.5 起只能用 `connection.fetch.register()`。
 *
 * 为什么不用 `connection.rpc.handle()`：它内部执行 `owner.webServer.register(route)`，
 * 而 connection 插件 0.1.5 把 `inject` 缩成了 `['credentials']`（`/api` 改由
 * `ctx.inject(['webServer'])` 延迟挂载），cordis 4 的严格属性访问随即抛
 * `cannot get property "webServer" without inject`；该错误被 connection 的 catch 吞掉，
 * host 无日志，浏览器只看到 `transport failure ... HTTP 405`。
 *
 * exact Fetch 路由在 `/api` prefix 之前命中（见 `HostConnectionService.createSharedFetchHandler`），
 * 所以 `/api/wecom-rpc/*` 能合法压过通用分发，且依然经过 `/api` 的
 * Host/Origin 信任栅栏与浏览器鉴权。
 */
const API_PATH = '/api'
const RPC_ROUTE = 'wecom-rpc'

/** 与 `packages/client/connection/src/rpc.ts` 的 wire 契约保持一致。 */
interface ClientRequestEnvelope {
  type?: unknown
  rpcId?: unknown
  method?: unknown
  payload?: unknown
}

interface RpcFailure {
  code: string
  message: string
  details: object
}

/** 浏览器端 `parseConnectionResponse` 要求 error 同时具备 code / message / details。 */
interface RpcResult {
  ok: boolean
  value?: unknown
  error?: RpcFailure
}

type FetchMethod = 'GET' | 'HEAD' | 'POST'

interface ConnectionFetchRoute {
  readonly path: string
  readonly methods: readonly FetchMethod[]
  readonly requestBody: 'buffered' | 'streaming'
  readonly fetch: (request: Request) => Promise<Response>
}

interface HostConnectionFetch {
  register(route: ConnectionFetchRoute): () => Promise<void>
}

/** 只声明用到的部分，避免对私有包类型的硬依赖。 */
export interface WecomHostConnection {
  fetch?: HostConnectionFetch
}

/* ── 宿主 settings 服务（dsh ≥ 0.1.7 的 `SettingsForms`） ── */

/** schema 里 `role('secret')` 字段的位置与「是否已配置」状态（值本身永不过线）。 */
export interface WecomSecretSlot {
  path: string[]
  set: boolean
}

/** `settings.describe()` 的一行：一个 profile 条目（命名空间）的表单描述。 */
export interface WecomSettingsDescriptor {
  /** profile 条目 id，即配置命名空间（本插件为 `wecom`）。 */
  ns: string
  /** 已解析的配置值（调用方要求脱敏时，secret 字段已被移除）。 */
  value: unknown
  /** 乐观并发令牌，写回时原样带上。 */
  revision?: number
  secrets?: WecomSecretSlot[]
}

/**
 * 只声明用到的两个方法，避免把插件绑死在 dsh-settings 的包版本上
 * （0.1.7 起 `register/watch/SettingsScope` 已不存在）。
 */
export interface WecomSettingsService {
  describe(options?: { redactSecrets?: boolean }): WecomSettingsDescriptor[]
  update(ns: string, patch: object, expectedRevision?: number): Promise<void>
}

type Endpoint = 'get' | 'update'

const ENDPOINTS: readonly Endpoint[] = ['get', 'update']

function failure(err: unknown): RpcResult {
  const message = err instanceof Error ? err.message : String(err)
  // code 用 bad-request 而非 internal：部分客户端遇到 internal 会触发重试。
  return { ok: false, error: { code: 'gateway/bad-request', message, details: {} } }
}

function serverResponse(rpcId: string, result: RpcResult): Response {
  return Response.json({ type: 'server-response', rpcId, result })
}

/**
 * 注册 wecom 配置面板的两个 host 端 RPC 端点。
 *
 * 面板主路径是 dsh 自带的配置表单（浏览器端 `ctx.configForms`，见 src/client.ts）；
 * 这两个端点是退路，供拿不到 `configForms` 的宿主使用——因此请求/响应信封必须与
 * `packages/client/connection/src/rpc.ts` 完全一致。
 *
 * @param connection - 宿主 `connection` 服务（只需 `fetch` 注册能力，不依赖 webServer）。
 * @param settings - 宿主 `settings` 服务（Config 表单读写）。
 * @param ns - 本插件 profile 条目 id，即配置命名空间。
 * @param warn - 注册失败时的留痕回调（用插件 logger，不要 console）。
 * @returns 反注册函数；未拿到 `fetch` 时返回空实现（例如非 web profile）。
 */
export function registerRpcHandler(
  connection: WecomHostConnection | undefined,
  settings: WecomSettingsService | undefined,
  ns: string,
  warn: (message: string) => void,
): () => void {
  const fetchRegistry = connection?.fetch
  if (!fetchRegistry) {
    warn('wecom: connection.fetch 不可用（非 web profile？），配置面板 RPC 未注册')
    return () => {}
  }

  const disposers: Array<() => Promise<void>> = []

  for (const endpoint of ENDPOINTS) {
    const path = `${API_PATH}/${RPC_ROUTE}/${endpoint}`
    try {
      disposers.push(fetchRegistry.register({
        path,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: (request: Request) => dispatch(endpoint, request, settings, ns),
      }))
    } catch (err) {
      // 路径被占用时 register 会同步抛错；单个端点失败不应拖垮插件加载，
      // 但必须留痕，否则浏览器端只会看到 404。
      const message = err instanceof Error ? err.message : String(err)
      warn(`wecom: 注册 RPC 路由 ${path} 失败：${message}`)
    }
  }

  return () => {
    void Promise.allSettled(disposers.map((dispose) => dispose()))
  }
}

async function dispatch(
  endpoint: Endpoint,
  request: Request,
  settings: WecomSettingsService | undefined,
  ns: string,
): Promise<Response> {
  let rpcId = ''
  try {
    const body = (await request.json()) as ClientRequestEnvelope
    if (body?.type !== 'client-request' || typeof body.rpcId !== 'string') {
      // 信封不对时没法回填 rpcId，只能走 HTTP 层。
      return new Response('malformed envelope', { status: 400 })
    }
    rpcId = body.rpcId
    const payload = (body.payload ?? {}) as { args?: Record<string, unknown> }
    const args = payload.args ?? {}
    return serverResponse(rpcId, await handle(endpoint, args, settings, ns))
  } catch (err) {
    return serverResponse(rpcId, failure(err))
  }
}

async function handle(
  endpoint: Endpoint,
  args: Record<string, unknown>,
  settings: WecomSettingsService | undefined,
  ns: string,
): Promise<RpcResult> {
  switch (endpoint) {
    case 'get':
      return { ok: true, value: await read(ns, settings) }
    case 'update': {
      const { revision, ...patch } = args as { revision?: unknown } & Partial<WecomSettings>
      await write(ns, settings, patch, typeof revision === 'number' ? revision : undefined)
      return { ok: true, value: await read(ns, settings) }
    }
  }
}

/** 读一份脱敏后的表单值（secret 只回 `'***'` / `''` 标记是否已配置）。 */
async function read(ns: string, settings: WecomSettingsService | undefined): Promise<Record<string, unknown>> {
  const descriptor = describeSelf(ns, settings)
  const value = { ...(descriptor.value as Record<string, unknown> | undefined) }
  // 防御：describe 已按 role('secret') 脱敏；万一宿主的 schema 投影没做，
  // 也绝不能让明文 secret 过线。
  delete value.secret
  return {
    ...value,
    secret: secretConfigured(descriptor) ? '***' : '',
    revision: descriptor.revision,
  }
}

/**
 * 写回配置。
 *
 * `patch` 是「表单里被用户改过的字段」，未知字段交给宿主校验（本插件的 schema
 * 每个字段都是 volatile，路径校验必然通过）；`secret` 只在用户输入新值时才带上，
 * 因此不会误删已存的密钥。
 */
async function write(
  ns: string,
  settings: WecomSettingsService | undefined,
  patch: Partial<WecomSettings>,
  revision: number | undefined,
): Promise<void> {
  const service = requireSettings(settings)
  if (Object.keys(patch).length === 0) return
  try {
    await service.update(ns, patch, revision)
  } catch (err) {
    // 陈旧 revision 冲突（SettingsConflictError，code=SETTINGS_CONFLICT）时用最新值
    // 无条件重写一次：面板通常只有一个写入者，重试比让用户重新加载更友好。
    if (revision === undefined || !isConflict(err)) throw err
    await service.update(ns, patch, undefined)
  }
}

function requireSettings(settings: WecomSettingsService | undefined): WecomSettingsService {
  if (!settings) {
    throw new Error('宿主 settings 服务不可用（dsh < 0.1.7 且未挂载本插件的 RPC 依赖？）')
  }
  return settings
}

function describeSelf(ns: string, settings: WecomSettingsService | undefined): WecomSettingsDescriptor {
  const rows = requireSettings(settings).describe({ redactSecrets: true })
  const row = rows.find((candidate) => candidate.ns === ns)
  if (!row) {
    throw new Error(`settings 未暴露命名空间 "${ns}"；请确认插件条目 id 与插件已激活`)
  }
  return row
}

function secretConfigured(descriptor: WecomSettingsDescriptor): boolean {
  const slot = descriptor.secrets?.find((entry) => entry.path.length === 1 && entry.path[0] === 'secret')
  if (slot) return slot.set
  // 未要求脱敏的宿主会直接给出明文，这里兜底判断（值本身不回传）。
  const raw = descriptor.value as Record<string, unknown> | undefined
  return typeof raw?.secret === 'string' && raw.secret !== ''
}

function isConflict(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  if (code === 'SETTINGS_CONFLICT') return true
  const message = err instanceof Error ? err.message : String(err)
  return /conflict/i.test(message)
}
