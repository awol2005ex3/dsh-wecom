// @dsh-version 0.1.7-rc.2
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-presets'
import type {} from '@deepseek-ai/dsh-sandbox-policy'

import { WsClient } from './ws.js'
import { SessionBridge } from './bridge.js'
import { WecomConfigSchema, readWecomSettings, type WecomConfig, type WecomSettings } from './settings.js'
import { registerRpcHandler, type WecomHostConnection, type WecomSettingsService } from './rpc.js'
import { debugLog, tee } from './debuglog.js'

export const name = 'wecom'

/**
 * 插件配置 schema（dsh 承载插件配置的正式通道）。
 *
 * dsh ≥ 0.1.7 起**没有** `ctx.settings.register()`：配置就是 profile 条目上的 Config，
 * 只有标记 `.volatile()` 的字段会进入「设置 → 插件」表单，并被允许热改。
 */
export const Config = WecomConfigSchema

export const inject = ['agents', 'agentPresets', 'agentDefaultModel', 'sandboxPolicy', 'connection', 'settings'] as const

/** 宿主 settings 表单服务（dsh ≥ 0.1.7 的 `SettingsForms`，只用到 describe/update）。 */
function settingsService(ctx: Context): WecomSettingsService | undefined {
  return ctx.get('settings') as WecomSettingsService | undefined
}

/**
 * 配置命名空间 = profile 条目 id（本插件的 bundle patch 用 `id: wecom`）。
 *
 * 面板注册到 `settings.plugins.tab` 时用的 id 必须与它一致；离线/测试替身没有
 * fiber 元数据时退回 'wecom'。
 */
function settingsNamespace(ctx: Context): string {
  const fiber = (ctx as unknown as { fiber?: { entry?: { options?: { id?: string } } } }).fiber
  return fiber?.entry?.options?.id ?? 'wecom'
}

export function apply(ctx: Context, config: WecomConfig) {
  const logger = ctx.logger('wecom')

  let ws: WsClient | undefined
  let bridge: SessionBridge | undefined

  /**
   * 停止并**彻底释放**上一轮服务。
   *
   * agent 的 dispose 是异步的（会话要从 session store 移除），不 await 就建新 bridge
   * 会让新 agent 撞上尚未释放的同名会话 → `session "<id>" already exists`。
   */
  async function stopServices() {
    if (ws) { ws.stop(); ws = undefined }
    if (bridge) {
      const old = bridge
      bridge = undefined
      await old.dispose()
    }
  }

  /** 串行化所有启停：并发重启是 session 冲突的主要来源。 */
  let pending: Promise<void> = Promise.resolve()

  /**
   * 用一份**普通值**配置启停服务。
   *
   * 注意配置值要现读（`readWecomSettings(config)`），不能在 apply 时缓存：volatile
   * 字段的引用不变、值在变。
   */
  function startServices(settings: WecomSettings): Promise<void> {
    const run = async (): Promise<void> => {
      await stopServices()

      if (!settings.botId || !settings.secret) {
        logger.warn('wecom: botId/secret 未配置，跳过长连接。请在 DSH 控制台 → 设置 → 插件中填写。')
        return
      }

      logger.info('wecom plugin started, botId=%s, preset=%s, replyMode=%s',
        settings.botId, settings.preset, settings.replyMode)
      debugLog(`[svc] start: botId=${settings.botId} preset=${settings.preset} replyMode=${settings.replyMode}`)

      const nextWs = new WsClient(settings, tee(logger))
      const nextBridge = new SessionBridge(ctx, settings)
      ws = nextWs
      bridge = nextBridge

      nextWs.on('message', (pkt: any) => nextBridge.handle(pkt, nextWs))
      nextWs.on('event', (pkt: any) => nextBridge.handleEvent(pkt, nextWs))
      nextWs.on('raw', (pkt: any) => {
        // 心跳回包每次都会走 raw，降噪跳过；其余未知帧（含订阅失败原因）必须可见
        const cmd = pkt?.cmd ?? ''
        if (cmd.includes('heartbeat')) return
        logger.info('raw frame: cmd=%s body=%j', cmd, pkt?.body)
        debugLog(`[raw] ${JSON.stringify(pkt)}`)
      })

      nextWs.start()
    }

    pending = pending.catch(() => {}).then(run)
    // 无人 await 时也别让 rejection 变成 unhandled
    pending.catch((err) => logger.warn('wecom: startServices failed: %s', String(err)))
    return pending
  }

  void startServices(readWecomSettings(config))

  /*
   * 配置热更新（dsh ≥ 0.1.7）。
   *
   * volatile-only 的配置改动**不重挂插件**：loader 把新值提交进运行中的 volatile 引用
   * 后，在本插件的 ctx 上广播 `loader/volatile-update`（见 cordis-plugin-loader 的
   * `_commitVolatile`）。这里据此重读配置并热重启长连接。
   *
   * 事件名由 @deepseek-ai/cordis-plugin-loader 增补到 cordis 的 Events，本插件不依赖
   * 该包，故用宽松调用避免类型耦合（运行时 `ctx.on` 接受任意事件名）；ctx.on 的监听随
   * fiber 卸载自动反注册，无需手动清理。改写若被 loader 判定为「普通配置变更」，插件会
   * 整体重挂 —— 那时 apply 重新执行，同样会拿到新配置，两条路径都覆盖。
   */
  const onEvent = (ctx as unknown as {
    on?: (event: string, listener: (...args: unknown[]) => void) => unknown
  }).on
  onEvent?.call(ctx, 'loader/volatile-update', () => {
    logger.info('wecom: settings updated, restarting services')
    void startServices(readWecomSettings(config))
  })

  // 用 ctx.get 拿 connection：不做 inject 检查，plugin 的 inject 已声明它，
  // 而 get 在服务缺席时返回 undefined 而不是抛错。
  const connection = ctx.get('connection') as WecomHostConnection | undefined
  // 面板主路径走浏览器端 configForms（无需 RPC）；这两个端点是退路，配置改动统一由
  // 上面的 loader/volatile-update 监听触发重启，因此这里不再需要 update 回调。
  const disposeRpc = registerRpcHandler(
    connection,
    settingsService(ctx),
    settingsNamespace(ctx),
    (message) => logger.warn(message),
  )

  ctx.effect(() => async () => {
    logger.info('wecom plugin disposing')
    disposeRpc()
    // 先等排队中的启停跑完，再释放，避免卸载时又建出孤儿 agent
    await pending.catch(() => {})
    await stopServices()
  }, 'wecom: lifecycle')
}
