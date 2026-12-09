// 把 Tools 註冊成 MCP 工具。
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { Session } from './session'
import { CREATABLE_TYPES, ToolError, Tools } from './tools'

const INSTRUCTIONS = `share-doc 是一個即時共編的筆記和資料庫 App。你透過 Relay 加入使用者的工作區，跟 App 一起同步：
你寫入的內容會一段一段出現在使用者的 App 裡，App 也會顯示你的名字和游標。

- 頁面可以用 ID、標題，或「資料庫標題/列標題」指定。不確定時先用 list_pages 或 search。
- 正文是 Markdown，支援 [[頁面標題]] 和 [[資料庫/列]] 連結、Mermaid、表格、:::center / :::row 版面。
- 複習卡片寫在正文裡：一行「問題 :: 答案」（:: 兩邊要有空白）是問答卡片，「{{答案}}」是挖空卡片（一行一張）。使用者在 App 的「複習」頁複習，進度不用你管。
  底線、螢光筆、文字顏色寫成 <u>…</u>、<mark>…</mark>、<span style="color: #d44c47">…</span>（同一行裡成對；顏色用 #hex，其他 HTML 不會顯示）。
- 修改前先用 read_page 看目前的內容；edit_page 的 anchor 要逐字複製正文裡只出現一次的一段。
- 需要互動、圖表、自訂版面時，可以用 create_html_page 做 HTML 頁面（例如儀表板、小工具、簡報）。App 把它放在沙盒裡執行：
  CSS 和 JS 寫在頁面裡（<style>、<script>），預設不能連網（不能用 CDN），不能用 localStorage、cookie，也碰不到工作區的其他資料。
  HTML 頁面的原始碼一樣可以用 read_page 讀、用 edit_page 改。
  使用者上傳 zip 做成的 HTML 頁面另外附帶檔案（JS、CSS、圖片）：read_page 會列出路徑和大小，read_page_file 讀其中一個文字檔；
  標成「函式庫」的（React、three.js、打包過的檔案）通常不用讀。附帶的檔案是唯讀的，只有入口的 HTML（原始碼）可以用 edit_page 改。
- 資料庫：create_database 建立、add_property 在已經有的資料庫加欄位、read_database 讀、add_row / update_row 新增和修改資料列。
  圖片欄位（image）的值是圖片的完整路徑或網址，你給了之後會上傳到工作區，App 在儲存格顯示縮圖。
- 筆記和資料列可以留言（給人看的討論，不改正文）：list_comments 讀、add_comment 留言或回覆、resolve_comment 標成已解決。
  read_page 會提示有幾個未解決的留言；被要求「看留言、處理意見」時，改完正文可以回覆並標成已解決。
- 筆記可以貼標籤（read_page 會列出）：list_labels 看有哪些標籤和說明，set_labels 貼上或拿掉。`

type Result = { content: { type: 'text'; text: string }[]; isError?: boolean }

/** 工具錯誤（找不到頁面、值不對）回給模型看，讓它自己修正；其他錯誤照樣丟出。 */
async function run(f: () => Promise<string> | string): Promise<Result> {
  try {
    return { content: [{ type: 'text', text: await f() }] }
  } catch (e) {
    if (e instanceof ToolError) return { content: [{ type: 'text', text: e.message }], isError: true }
    throw e
  }
}

const page = z.string().describe('頁面的 ID、標題，或「資料庫標題/列標題」')
const values = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.null()]))
  .describe(
    '欄位名稱 → 值。單選填選項名稱、多選和人員填名稱陣列（沒有的會自動新增；人員也可以填工作區成員的名稱或 email，會連到他的帳號、通知他）、日期填 YYYY-MM-DD、關聯填對方資料列的標題、null 清空。' +
      '圖片（image）填陣列，每一項是這台電腦上圖片的完整路徑、http(s) 網址或 data: URL（會上傳到工作區），或這一格已經有的圖片檔名（留著）；沒列出來的會被拿掉',
  )

const property = z.object({
  name: z.string().min(1),
  type: z.enum(CREATABLE_TYPES).describe('image：圖片（儲存格顯示縮圖，可以當相簿檢視的封面）；file：任何檔案（要在 App 裡上傳）'),
  options: z.array(z.string()).optional().describe('單選、多選的選項'),
  target: z.string().optional().describe('relation：連到哪個資料庫（ID 或標題）'),
  formula: z.string().optional().describe('formula：公式，例如 prop("價格") * 2'),
})

export function createServer(session: Session, version: string): McpServer {
  const tools = new Tools(session)
  const server = new McpServer({ name: 'share-doc', version }, { instructions: INSTRUCTIONS })

  server.registerTool(
    'list_pages',
    { title: '列出頁面', description: '列出工作區的檔案樹（資料夾、筆記、資料庫、HTML 頁面）和它們的 ID。', annotations: { readOnlyHint: true } },
    () => run(() => tools.listPages()),
  )

  server.registerTool(
    'read_page',
    {
      title: '讀取頁面',
      description: '讀取筆記或資料列的 Markdown 正文（資料列也會列出欄位值）；HTML 頁面會列出原始碼；資料庫會列出欄位和資料列；資料夾會列出裡面的頁面。',
      inputSchema: { page },
      annotations: { readOnlyHint: true },
    },
    ({ page }) => run(() => tools.readPage(page)),
  )

  server.registerTool(
    'read_page_file',
    {
      title: '讀取 HTML 頁面附帶的檔案',
      description: '讀取 HTML 頁面附帶的一個文字檔（使用者上傳的 zip 裡的 JS、CSS、JSON…）。先用 read_page 看這一頁有哪些檔案。入口的 HTML 是頁面的原始碼，用 read_page 讀。',
      inputSchema: {
        page,
        path: z.string().min(1).describe('檔案在這包裡的路徑，例如 js/app.js（照 read_page 列出來的寫）'),
        offset: z.number().int().min(0).optional().describe('從第幾個字開始（檔案很長、上一次沒讀完時用）'),
      },
      annotations: { readOnlyHint: true },
    },
    (input) => run(() => tools.readPageFile(input)),
  )

  server.registerTool(
    'search',
    {
      title: '全文搜尋',
      description:
        '搜尋筆記、HTML 頁面、資料庫和資料列的標題、正文與欄位值，依相關程度排序。query 可以是幾個關鍵字，也可以是一整句話：' +
        '只符合一部分的也會列出來（排在後面）。比對的是字面，沒有同義詞，找不到時換個說法再查。',
      inputSchema: { query: z.string(), limit: z.number().int().min(1).max(100).optional() },
      annotations: { readOnlyHint: true },
    },
    ({ query, limit }) => run(() => tools.search(query, limit)),
  )

  server.registerTool(
    'backlinks',
    {
      title: '反向連結',
      description: '哪些筆記和資料列用 [[連結]] 連到這一頁。',
      inputSchema: { page },
      annotations: { readOnlyHint: true },
    },
    ({ page }) => run(() => tools.backlinks(page)),
  )

  server.registerTool(
    'create_page',
    {
      title: '建立筆記',
      description: '建立新的筆記，可以一起寫入 Markdown 正文。',
      inputSchema: {
        title: z.string().min(1),
        content: z.string().optional().describe('Markdown 正文'),
        parent: z.string().optional().describe('放在哪個資料夾（ID 或標題）；不給就放在最上層'),
      },
    },
    (input) => run(() => tools.createPage(input)),
  )

  server.registerTool(
    'edit_page',
    {
      title: '修改正文',
      description:
        '修改筆記或資料列的 Markdown 正文，或 HTML 頁面的原始碼。append / prepend：加在結尾 / 開頭（自動空一行）；' +
        'insert_after / insert_before：插在 anchor 的後面 / 前面（不會自動加換行）；replace：把 anchor 換成 text；set：整篇換成 text。' +
        'anchor 必須是正文裡剛好出現一次的一段文字。',
      inputSchema: {
        page,
        action: z.enum(['append', 'prepend', 'insert_after', 'insert_before', 'replace', 'set']),
        text: z.string(),
        anchor: z.string().optional(),
      },
      annotations: { destructiveHint: true },
    },
    (input) => run(() => tools.editPage(input)),
  )

  server.registerTool(
    'list_comments',
    {
      title: '讀取留言',
      description: '列出筆記或資料列的留言（討論串、留言的那段原文、每一則留言）。預設只列沒解決的。',
      inputSchema: { page, include_resolved: z.boolean().optional().describe('也列出已解決的') },
      annotations: { readOnlyHint: true },
    },
    ({ page, include_resolved }) => run(() => tools.listComments(page, include_resolved)),
  )

  server.registerTool(
    'add_comment',
    {
      title: '留言',
      description:
        '在筆記或資料列的正文留言。新的討論串：quote 是正文裡要留言的那段文字（必須剛好出現一次）；回覆：給 thread（list_comments 列出的 ID）。' +
        '留言是給人看的討論，不會改到正文；要改正文請用 edit_page。',
      inputSchema: {
        page,
        text: z.string().min(1),
        quote: z.string().optional().describe('新的討論串：正文裡要留言的那段文字'),
        thread: z.string().optional().describe('回覆：討論串的 ID'),
      },
    },
    (input) => run(() => tools.addComment(input)),
  )

  server.registerTool(
    'resolve_comment',
    {
      title: '解決留言',
      description: '把討論串標成已解決（resolved: true）或重新打開（false）。',
      inputSchema: { page, thread: z.string(), resolved: z.boolean() },
    },
    (input) => run(() => tools.resolveComment(input)),
  )

  server.registerTool(
    'create_html_page',
    {
      title: '建立 HTML 頁面',
      description:
        '建立 HTML 頁面（互動的小工具、圖表、儀表板、簡報…）。App 把它放在沙盒（iframe）裡執行，script 會跑，但碰不到 App 和工作區的資料。' +
        '請給一份完整、自己帶齊所有東西的 HTML：CSS 寫在 <style>、JS 寫在 <script>、圖片用 data: URL 或 inline SVG。' +
        '預設不能連網（CDN 的 script、外部圖片、fetch 都會被擋；使用者可以在那台裝置上手動打開），也不能用 localStorage、sessionStorage、IndexedDB、cookie。' +
        '頁面會填滿 App 的內容區，寬度不固定，請做成響應式。',
      inputSchema: {
        title: z.string().min(1),
        html: z.string().min(1).describe('完整的 HTML 文件，例如 <!doctype html><html><head><style>…</style></head><body>…<script>…</script></body></html>'),
        parent: z.string().optional().describe('放在哪個資料夾（ID 或標題）；不給就放在最上層'),
      },
    },
    (input) => run(() => tools.createHtmlPage(input)),
  )

  server.registerTool(
    'create_database',
    {
      title: '建立資料庫',
      description: '建立新的資料庫（第一個欄位固定是「名稱」）。',
      inputSchema: {
        title: z.string().min(1),
        parent: z.string().optional().describe('放在哪個資料夾（ID 或標題）'),
        properties: z.array(property).optional(),
      },
    },
    (input) => run(() => tools.createDatabase(input)),
  )

  server.registerTool(
    'add_property',
    {
      title: '新增欄位',
      description: '在已經有的資料庫新增一個或多個欄位（加在最後面；已經有的資料列在新欄位是空的）。欄位名稱不能跟現有的重複。',
      inputSchema: {
        database: z.string().describe('資料庫的 ID 或標題'),
        properties: z.array(property).min(1),
      },
    },
    (input) => run(() => tools.addProperty(input)),
  )

  server.registerTool(
    'read_database',
    {
      title: '讀取資料庫',
      description: '依檢視（篩選、排序）列出資料庫的資料列，包括公式、關聯、彙總的計算結果。',
      inputSchema: {
        database: z.string().describe('資料庫的 ID 或標題'),
        view: z.string().optional().describe('檢視名稱；不給就用第一個'),
        limit: z.number().int().min(1).max(500).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    ({ database, view, limit }) => run(() => tools.readDatabase(database, { view, limit })),
  )

  server.registerTool(
    'add_row',
    {
      title: '新增資料列',
      description: '在資料庫新增一列，可以一起寫入正文。',
      inputSchema: {
        database: z.string().describe('資料庫的 ID 或標題'),
        values: values.optional(),
        content: z.string().optional().describe('這一列的 Markdown 正文'),
      },
    },
    (input) => run(() => tools.addRow(input)),
  )

  server.registerTool(
    'update_row',
    {
      title: '修改資料列',
      description: '修改資料列的欄位值（正文請用 edit_page）。',
      inputSchema: {
        row: z.string().describe('列的 ID、標題（要一起給 database），或「資料庫/列」'),
        database: z.string().optional(),
        values,
      },
    },
    (input) => run(() => tools.updateRow(input)),
  )

  server.registerTool(
    'list_labels',
    {
      title: '列出標籤',
      description: '列出工作區的標籤（名稱、說明、有幾篇筆記貼著）。筆記可以貼標籤分類；說明寫的是「什麼樣的筆記屬於這個標籤」。',
      annotations: { readOnlyHint: true },
    },
    () => run(() => tools.listLabels()),
  )

  server.registerTool(
    'set_labels',
    {
      title: '貼標籤',
      description:
        '幫筆記貼上或拿掉標籤（用標籤名稱）。add 裡沒有的標籤會自動新增；要選標籤時先用 list_labels 看有哪些、各自的說明。' +
        '拿掉的標籤之後不會被 App 的自動分類貼回來。',
      inputSchema: {
        page,
        add: z.array(z.string()).optional().describe('要貼上的標籤名稱'),
        remove: z.array(z.string()).optional().describe('要拿掉的標籤名稱'),
      },
    },
    (input) => run(() => tools.setLabels(input)),
  )

  return server
}
