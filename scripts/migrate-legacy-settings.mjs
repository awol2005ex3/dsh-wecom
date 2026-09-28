/**
 * 一次性迁移：把 dsh ≤ 0.1.6 存在 `~/.dsh/settings.yaml`（老 settings 服务）里的
 * wecom 配置，搬进当前 profile 的 `cordis.patch.yml`。
 *
 * 背景：dsh ≥ 0.1.7 删除了 `ctx.settings.register()`，插件配置改为「插件 Config +
 * profile 条目 config」。harness 自带的 `settings.yaml` 导入只会把段落搬到**已注册**
 * 的命名空间，插件这一段无处可去，于是只留在 `settings.yaml.imported` 里——
 * 插件重启后会提示「botId/secret 未配置」。本脚本补齐这一步。
 *
 * 用法：
 *   node scripts/migrate-legacy-settings.mjs [profile目录或patch文件路径]
 * 默认目标：~/.dsh/profiles/web/cordis.patch.yml
 *
 * 特性：幂等（目标已有 wecom config 就退出）、只搬 FIELDS 白名单字段、
 * 日志只打印字段名与长度，绝不回显 secret。
 */
import { readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const NS = 'wecom'
const PLUGIN_NAME = 'dsh-plugin-wecom'
/** 只认 schema 里声明的字段，其余原样丢弃（老文件里可能有历史残留）。 */
const FIELDS = ['botId', 'secret', 'preset', 'replyMode', 'sessionTtlMs', 'welcomeText']
const REQUIRED = ['botId', 'secret']

const legacyCandidates = [
  join(homedir(), '.dsh', 'settings.yaml'),
  join(homedir(), '.dsh', 'settings.yaml.imported'),
]

function fail(message) {
  console.error(`migrate: ${message}`)
  process.exit(1)
}

/** 从老文件里抽出 `wecom:` 段（到下一个顶层键为止）。 */
function extractSection(text) {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((line) => /^wecom:\s*$/.test(line))
  if (start < 0) return undefined
  const section = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    if (!/^\s/.test(line)) break // 顶层键 → 段落结束
    section.push(line)
  }
  return section.length ? section : undefined
}

function parsePairs(section) {
  const values = {}
  for (const line of section) {
    const match = line.match(/^\s+([A-Za-z][\w-]*):\s*(.*)$/)
    if (!match) continue
    const [, key, raw] = match
    if (!FIELDS.includes(key)) continue
    let value = raw.trim()
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length > 1) ||
      (value.startsWith("'") && value.endsWith("'") && value.length > 1)
    ) {
      value = value.slice(1, -1)
    }
    values[key] = value
  }
  return values
}

/** YAML 双引号标量（JSON.stringify 的转义规则与 YAML 1.2 双引号风格一致）。 */
function scalar(key, value) {
  if (key === 'sessionTtlMs' && /^\d+$/.test(value)) return value
  return JSON.stringify(value)
}

async function main() {
  const legacyPath = legacyCandidates.find((candidate) => existsSync(candidate))
  if (!legacyPath) fail(`找不到老配置文件（尝试过 ${legacyCandidates.join(' / ')}）`)

  const targetArg = process.argv[2]
  const target = targetArg
    ? (targetArg.endsWith('.yml') || targetArg.endsWith('.yaml') ? targetArg : join(targetArg, 'cordis.patch.yml'))
    : join(homedir(), '.dsh', 'profiles', 'web', 'cordis.patch.yml')
  if (!existsSync(target)) fail(`目标 profile patch 不存在：${target}`)

  const legacy = await readFile(legacyPath, 'utf8')
  const section = extractSection(legacy)
  if (!section) fail(`${legacyPath} 里没有 wecom 段，无需迁移`)

  const values = parsePairs(section)
  const missing = REQUIRED.filter((key) => !values[key])
  if (missing.length) fail(`wecom 段缺少必填字段：${missing.join(', ')}，请改到设置页手工填写`)

  const patch = await readFile(target, 'utf8')
  // 幂等：目标里已有 `- id: wecom`（非 insert）且带 config → 不重复写
  const rows = patch.split(/\r?\n/)
  const wecomIndex = rows.findIndex((line) => /^\s*-\s+id:\s*wecom\s*$/.test(line))
  let hasConfig = false
  if (wecomIndex >= 0) {
    for (let i = wecomIndex + 1; i < rows.length; i += 1) {
      if (/^\s*-/.test(rows[i])) break // 下一个条目
      if (/^\s{2}config:\s*$/.test(rows[i])) { hasConfig = true; break }
    }
  }
  if (hasConfig) {
    console.log(`migrate: 目标 patch 已有 wecom config，跳过：${target}`)
    return
  }

  const block = [
    '',
    `# ${NS}：迁移自 ${legacyPath}（dsh ≥ 0.1.7 插件配置由 profile 的 Config 承载，`,
    '# 老 settings 服务的 wecom 段无法被 harness 自动导入）',
    `- id: ${NS}`,
    `  name: ${PLUGIN_NAME}`,
    '  config:',
    ...FIELDS.filter((key) => values[key] !== undefined).map((key) => `    ${key}: ${scalar(key, values[key])}`),
  ].join('\n')

  await writeFile(target, patch.replace(/\s*$/, '') + block + '\n', 'utf8')

  const migrated = FIELDS.filter((key) => values[key] !== undefined)
  // 只报字段名与长度，绝不回显值（尤其 secret）
  const detail = migrated.map((key) => `${key}(${values[key].length})`).join(', ')
  console.log(`migrate: 已把 ${legacyPath} 的 wecom 配置写入 ${target}`)
  console.log(`migrate: 迁移字段 ${detail}`)
  console.log('migrate: 下次启动 dsh 后生效；也可随时在「设置 → 插件 → 企微机器人」中修改')
}

await main()
