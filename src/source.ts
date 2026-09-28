// @dsh-version 0.1.2-rc.1
/**
 * 本插件在 harness 消息日志里的生产者归属声明。
 *
 * dsh 的 session 格式 v4 取消了共享的兜底 `kind: 'plugin'` 包装
 * （`packages/session/session-format-v3-to-v4/src/message-sources.ts`：
 * `source.kind` 为 `'plugin'` 或缺失时抛
 * `format v4 message requires a producer-owned source kind`）。
 * 改为「每个生产者用 `declare module` 往 `MessageSourceMap` 声明自己的 kind」
 * —— 与 harness 内建 `webhook` / `time-context` 等包同一套路。
 *
 * 本文件必须被 `bridge.ts` import（`declare module` 才会进入编译单元），
 * 因此不能只靠 `import type {}` 的擦除式引入。
 */
import type { ContextFormed } from '@deepseek-ai/dsh-llm'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** 由企业微信长连接机器人转发的一条真实用户提问。 */
    wecom: {
      readonly kind: 'wecom'
      /** 会话定位：单聊为 userid，群聊为群 chatid。 */
      readonly chatId: string
      /** 1 = 单聊，2 = 群聊。 */
      readonly chatType: 1 | 2
      /** 企微消息 id（已用于幂等去重，额外留痕便于排查）。 */
      readonly msgId: string
    } & ContextFormed
  }
}
