// Service worker：讓 Web 版裝到手機主畫面後，沒有網路也打得開（資料本來就存在這台裝置的 IndexedDB）。
//
// 建置時由 vite.config.ts 的 `pwa` plugin 把下面兩個佔位字串換掉，輸出成 /sw.js：
//   __SD_PRECACHE__  安裝時先抓好的檔案（首頁、主程式、樣式、wasm、資料庫頁面…）
//   __SD_VERSION__   這份清單的雜湊；清單變了（發了新版）快取就換一份
//
// 策略：
//   - 換頁（開 App、重新整理）：先問網路（拿得到新版就用新版），沒網路才用快取的首頁
//   - /assets/ 底下的檔案（檔名帶內容雜湊，內容不會變）：先看快取，沒有才抓，抓到就存起來
//     —— 沒有列在預先抓好清單裡的（各種程式語言的語法上色…）第一次用到時存起來，之後離線也能用
//   - 其他同網域的 GET（圖示、沙盒外殼）：先問網路，失敗用快取
//   - 不是 GET、不同網域（Relay、GitHub、AI）一律不管
// 新版的 service worker 裝好後不搶著接手（不 skipWaiting）：開著的分頁繼續用舊版的檔案，全部關掉後下次打開才換，
// 不會有「頁面是舊的、延後載入的檔案卻是新的」這種情況。
const PRECACHE = __SD_PRECACHE__
const CACHE = 'sd-__SD_VERSION__'

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(PRECACHE)))
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name.startsWith('sd-') && name !== CACHE) await caches.delete(name)
      }
      // 第一次安裝：馬上接手已經開著的頁面，之後載入的檔案才會進快取
      await self.clients.claim()
    })(),
  )
})

// 只比網址：伺服器回 `Vary: Origin` 時，預先抓的（沒有 Origin 標頭）和頁面要的（<script crossorigin> 有）會被當成不同的東西，
// 離線時就拿不到明明在快取裡的主程式。同一個網址的內容不會因為這些標頭不同而不同。
const MATCH = { ignoreVary: true }

async function cacheFirst(request) {
  const cache = await caches.open(CACHE)
  const hit = await cache.match(request, MATCH)
  if (hit) return hit
  const res = await fetch(request)
  if (res.ok) void cache.put(request, res.clone())
  return res
}

async function networkFirst(request, fallback) {
  const cache = await caches.open(CACHE)
  try {
    const res = await fetch(request)
    if (res.ok) void cache.put(request, res.clone())
    return res
  } catch (e) {
    const hit = (await cache.match(request, { ...MATCH, ignoreSearch: true })) ?? (fallback ? await cache.match(fallback, MATCH) : undefined)
    if (hit) return hit
    throw e
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/assets/')) event.respondWith(cacheFirst(request))
  // 開 App（整頁的換頁）沒網路時給快取的首頁；iframe（沙盒外殼）只給它自己那個檔案
  else event.respondWith(networkFirst(request, request.mode === 'navigate' && request.destination === 'document' ? '/' : null))
})
