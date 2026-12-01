// share-doc 的 MCP server（stdio）。
//
//   SHARE_DOC_TOKEN=<個人存取 token> share-doc-mcp --relay ws://127.0.0.1:8787/sync --room <Room ID>
//
// token 只能用環境變數給（放在命令列參數，別人用 ps 就看得到）。
// 其他也可以用環境變數：SHARE_DOC_RELAY、SHARE_DOC_ROOM、SHARE_DOC_NAME、SHARE_DOC_DATA、SHARE_DOC_TYPING_MS。
// stdout 是 MCP 的通道，log 一律寫到 stderr。
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createServer } from './server'
import { DEFAULT_OPTIONS, Session } from './session'

declare const __SD_VERSION__: string

const USAGE = `用法：SHARE_DOC_TOKEN=<token> share-doc-mcp --relay <ws://…/sync> --room <Room ID> [--name Claude] [--color #d97757] [--data <資料夾>] [--typing-ms 18]

  SHARE_DOC_TOKEN  個人存取 token：在 App 的設定頁 →「帳號」建立。權限跟你的帳號一樣（viewer 只能讀）
  SHARE_DOC_KEY    端對端加密的工作區才需要：建立 token 時一起產生的金鑰`

function dataDir() {
  if (process.env.SHARE_DOC_DATA) return process.env.SHARE_DOC_DATA
  const base = process.platform === 'win32' ? (process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')) : (process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'))
  return join(base, 'share-doc-mcp')
}

async function main() {
  const { values } = parseArgs({
    options: {
      relay: { type: 'string' },
      room: { type: 'string' },
      name: { type: 'string' },
      color: { type: 'string' },
      data: { type: 'string' },
      'typing-ms': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    console.error(USAGE)
    return
  }
  const relay = values.relay ?? process.env.SHARE_DOC_RELAY
  const room = values.room ?? process.env.SHARE_DOC_ROOM
  if (!relay || !room) {
    console.error(`缺少 Relay 位址或 Room ID。\n${USAGE}\nRoom ID 在 App 的「同步」設定裡。`)
    process.exit(2)
  }
  const token = process.env.SHARE_DOC_TOKEN?.trim()
  if (!token) {
    console.error(`缺少 SHARE_DOC_TOKEN（個人存取 token）。\n${USAGE}`)
    process.exit(2)
  }
  const color = values.color ?? DEFAULT_OPTIONS.user.color
  const typing = Number(values['typing-ms'] ?? process.env.SHARE_DOC_TYPING_MS ?? DEFAULT_OPTIONS.typingMs)
  const session = await Session.open({
    ...DEFAULT_OPTIONS,
    relay,
    room,
    token,
    e2eeKey: process.env.SHARE_DOC_KEY?.trim() || undefined,
    data: values.data ?? dataDir(),
    user: { name: values.name ?? process.env.SHARE_DOC_NAME ?? DEFAULT_OPTIONS.user.name, color, colorLight: `${color}33` },
    typingMs: Number.isFinite(typing) && typing >= 0 ? typing : DEFAULT_OPTIONS.typingMs,
  })
  const st = session.status
  if (st.state === 'error' && st.code?.startsWith('e2ee')) {
    console.error(`[share-doc-mcp] room ${room} 開啟了端對端加密：${st.message}${st.code === 'e2ee-locked' ? '（請設定 SHARE_DOC_KEY）' : ''}`)
    await session.close()
    process.exit(1)
  }
  if (st.state === 'error' && (st.code === 'auth' || st.code === 'forbidden')) {
    // token 不對或不是成員：繼續跑也只會寫進一份永遠同步不出去的副本
    console.error(`[share-doc-mcp] 無法加入 room ${room}：${st.message}`)
    await session.close()
    process.exit(1)
  }
  console.error(`[share-doc-mcp] room ${room}：${st.state === 'online' ? `已連上 Relay（${st.role}）` : `還沒連上 Relay（${st.message ?? st.state}），先用本地副本`}`)

  const server = createServer(session, __SD_VERSION__)
  let closing = false
  const shutdown = async () => {
    if (closing) return
    closing = true
    await server.close().catch(() => {})
    await session.close()
    process.exit(0)
  }
  process.stdin.on('close', shutdown)
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  await server.connect(new StdioServerTransport())
}

main().catch((e) => {
  console.error('[share-doc-mcp]', e)
  process.exit(1)
})
