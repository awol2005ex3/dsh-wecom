import z from '@deepseek-ai/schemastery'

/**
 * 只依赖 `get()` 的结构类型。
 *
 * dsh ≥ 0.1.7 里插件的 Config 字段由 schemastery 的 `.volatile()` 解析成 cosmokit 的
 * `Volatile<T>` **稳定引用**（改动时 loader 原地更新引用、不重挂插件）。这里只声明
 * 用得到的 `get()`，既不把插件绑死在某个 cosmokit 版本上，也让旧版 dsh（字段是普通值）
 * 与测试替身同样通过类型检查。
 */
export interface VolatileRef<T> {
  get(): T
}

/** 字段可能是 volatile 引用（dsh ≥ 0.1.7）或普通值（旧版 dsh / 测试替身）。 */
export type MaybeVolatile<T> = T | VolatileRef<T>

/** 宿主半与 bridge 使用的**普通值**配置快照。 */
export interface WecomSettings {
  botId: string
  secret: string
  preset: string
  replyMode: 'markdown' | 'stream'
  sessionTtlMs: number
  welcomeText?: string
}

/**
 * `Config` schema 的解析结果：每个字段都可能是 volatile 引用。
 *
 * ⚠ 不要在这里做业务判断——一律经 {@link readWecomSettings} 解包成普通值，
 * 这样同一份代码在新旧 dsh 上都能跑。
 */
export interface WecomConfig {
  botId?: MaybeVolatile<string>
  secret?: MaybeVolatile<string>
  preset?: MaybeVolatile<string>
  replyMode?: MaybeVolatile<'markdown' | 'stream'>
  sessionTtlMs?: MaybeVolatile<number>
  welcomeText?: MaybeVolatile<string>
}

/** 与 Schema 默认值保持一致的常量兜底（配置缺字段 / 解包失败时使用）。 */
const DEFAULTS = {
  botId: '',
  secret: '',
  preset: 'standard',
  replyMode: 'stream' as const,
  sessionTtlMs: 1800000,
}

/**
 * 企微插件的 **Config schema**（dsh ≥ 0.1.7 的配置载体）。
 *
 * dsh 0.1.7 起插件配置不再由 `ctx.settings.register()` 注册，而是「插件 Config +
 * profile 条目 config」：只有标记 `.volatile()` 的字段会进入
 * 「设置 → 插件 → 内置插件」表单，且写入后 loader 只把新值提交进运行中的
 * volatile 引用（`_commitVolatile`，不重挂插件）并广播 `loader/volatile-update`，
 * 插件据此热重启长连接（见 `src/index.ts`）。
 */
export const WecomConfigSchema = z.object({
  botId: z.string().default(DEFAULTS.botId).volatile().description(
    '企微智能机器人 Bot ID（API模式→长连接页面获取）。⚠️ 同一 BotID 仅允许 1 个有效长连接，多实例会互踢',
  ),
  secret: z.string().role('secret').default(DEFAULTS.secret).volatile().description(
    'Bot Secret（仅创建时显示一次，丢失需重新生成）',
  ),
  preset: z.string().default(DEFAULTS.preset).volatile().description(
    'Agent 使用的 dsh preset 名称（standard / ptc / minimal / cordis）',
  ),
  replyMode: z.union([z.const('markdown'), z.const('stream')]).default(DEFAULTS.replyMode).volatile().description(
    '回复模式：markdown 一次性返回 / stream 流式打字机',
  ),
  sessionTtlMs: z.number().min(60000).default(DEFAULTS.sessionTtlMs).volatile().description(
    '会话空闲超时（毫秒）',
  ),
  welcomeText: z.string().default('').volatile().description(
    '用户进入会话时的欢迎语（纯文本，企微欢迎语不支持 markdown），留空使用默认文案',
  ),
})

/** 解包 volatile 引用（dsh ≥ 0.1.7）或普通值（旧版 dsh / 测试替身）。 */
function unwrap<T>(value: MaybeVolatile<T> | undefined | null): T | undefined {
  if (value === undefined || value === null) return undefined
  const ref = value as VolatileRef<T>
  if (typeof ref.get === 'function') {
    try {
      return ref.get()
    } catch {
      // 引用被替换/尚未提交时不致命：退回默认值，长连接照旧按旧配置运行。
      return undefined
    }
  }
  return value as T
}

/**
 * 取一份**普通值**配置快照。
 *
 * 每次启停服务前都调用它（而不是缓存 apply 时的配置）：volatile 字段的值随时可能被
 * 设置页改写，引用本身不变、值在变，所以必须现读现用。
 */
export function readWecomSettings(config?: WecomConfig | null): WecomSettings {
  const source: WecomConfig = config ?? {}
  const replyMode = unwrap(source.replyMode)
  const ttl = unwrap(source.sessionTtlMs)
  // 欢迎语：两端统一按去空白后的结果生效（纯空白视为「用默认文案」）
  const welcomeText = unwrap(source.welcomeText)?.trim()

  return {
    botId: unwrap(source.botId) ?? DEFAULTS.botId,
    secret: unwrap(source.secret) ?? DEFAULTS.secret,
    preset: unwrap(source.preset) || DEFAULTS.preset,
    replyMode: replyMode === 'markdown' ? 'markdown' : 'stream',
    sessionTtlMs: typeof ttl === 'number' && Number.isFinite(ttl) ? ttl : DEFAULTS.sessionTtlMs,
    welcomeText: welcomeText ? welcomeText : undefined,
  }
}