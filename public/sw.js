/* ============================================================
   mokori Service Worker
   ・方針: Network First（いつも最新を取りに行き、取れた分だけキャッシュ更新）
     つながらない／すごく遅いときだけキャッシュを使うので、デプロイ後に
     「古い画面・古いJSが残って新機能が動かない」事故は起きない。
   ・絶対にキャッシュしないもの:
       /api/ 以下のAPI（音楽のフル尺 /api/music/fullfile、プロキシ、チャット等）、
       Firebase/認証など別オリジン、動画・音声（Range付きリクエスト）、
       POST等のGET以外、大きすぎるファイル
   ・本体が落ちている間も「画面」だけは開けるようにする（オフライン案内）
   ============================================================ */
const VERSION = "mokori-sw-v8-2026-12-17";
const CACHE = "mokori-" + VERSION;
const ADMIN_NOTICE_URL = "https://mokori-admin-h35s.onrender.com/api/notice";

const PRECACHE = [
  "/chat.html",
  "/offline.html",
  "/manifest.json",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/apple-touch-icon.png"
];

// キャッシュがある時にネットワークを待つ上限（ミリ秒）。過ぎたらキャッシュで即表示し、裏で更新。
const NET_TIMEOUT_MS = 4000;
// 画面遷移は少し長めに待つ（Renderの起動直後など）
const NAV_TIMEOUT_MS = 5000;
// これより大きいファイルはキャッシュしない
const MAX_CACHE_BYTES = 3 * 1024 * 1024;

const SKIP_EXT = /\.(mp4|webm|m4a|mp3|ogg|wav|m4v|mov|unityweb|wasm|data|mem|zip|iso)(\?|$)/i;

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(CACHE);
      await Promise.all(
        PRECACHE.map((url) =>
          fetch(url, { cache: "reload" })
            .then((res) => (res && res.ok ? cache.put(url, res.clone()) : null))
            .catch(() => null)
        )
      );
    } catch (_) {}
    // 新しい版をすぐ有効にする（古いSWが残り続けない）
    try { await self.skipWaiting(); } catch (_) {}
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k.indexOf("mokori-") === 0 && k !== CACHE)
          .map((k) => caches.delete(k))
      );
    } catch (_) {}
    try { await self.clients.claim(); } catch (_) {}
  })());
});

function isCacheable(request, url) {
  if (request.method !== "GET") return false;
  // 別オリジン（Firebase, mokori-admin, gstatic, YouTube 等）は一切触らない
  if (url.origin !== self.location.origin) return false;
  // API は絶対にキャッシュしない（古いメッセージ・古い曲を見せない）
  if (url.pathname.indexOf("/api/") === 0) return false;
  // 動画・音声のシーク（Range）は素通り（音楽のフル尺再生を壊さない）
  if (request.headers.has("range")) return false;
  // 大きなメディア・ゲームデータはキャッシュしない
  if (SKIP_EXT.test(url.pathname)) return false;
  const d = request.destination;
  return (
    d === "document" || d === "script" || d === "style" || d === "image" ||
    d === "font" || d === "manifest" || d === "worker" || d === ""
  );
}

async function putSafe(cache, request, response) {
  try {
    const len = Number(response.headers.get("content-length") || 0);
    if (len && len > MAX_CACHE_BYTES) return;
    await cache.put(request, response);
  } catch (_) {}
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } },
      (e) => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } }
    );
  });
}

// 本体が落ちているとき用の緊急お知らせを取りに行く（取れたらキャッシュに残す）
async function refreshNotice(cache) {
  try {
    const res = await withTimeout(fetch(ADMIN_NOTICE_URL, { cache: "no-store" }), 2500);
    if (res && res.ok) cache.put("/__notice", res.clone()).catch(() => {});
  } catch (_) {}
}

async function navigationResponse(request, cache) {
  try {
    const res = await withTimeout(fetch(request), NAV_TIMEOUT_MS);
    if (res && res.ok) {
      putSafe(cache, request, res.clone());
      return res;
    }
    throw new Error("bad status " + res.status);
  } catch (_) {
    // オフライン: まずその画面のキャッシュ → トップ（チャット）→ オフライン案内
    const cached = (await cache.match(request, { ignoreVary: true })) ||
      (await cache.match("/chat.html", { ignoreVary: true }));
    refreshNotice(cache); // 次のオフライン表示のために取っておく
    if (cached) return cached;
    const offline = await cache.match("/offline.html", { ignoreVary: true });
    if (offline) return offline;
    return new Response(
      "<!doctype html><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>" +
      "<body style='font-family:-apple-system,sans-serif;padding:24px;background:#faf9f6;color:#34342f'>" +
      "<h2>mokori は今つながりません</h2><p>少し待ってからもう一度開いてください。</p></body>",
      { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } }
    );
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method === "HEAD") return;

  let url;
  try { url = new URL(request.url); } catch (_) { return; }

  // 対象外は完全に素通り（ブラウザの通常動作＝今までと同じ）
  if (!isCacheable(request, url)) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);

    if (request.mode === "navigate") return navigationResponse(request, cache);

    const cached = await cache.match(request, { ignoreVary: true });
    const network = fetch(request).then((res) => {
      if (res && res.ok) putSafe(cache, request, res.clone());
      return res;
    });
    if (!cached) {
      try { return await network; } catch (_) { return new Response("", { status: 504, statusText: "offline" }); }
    }
    try {
      return await withTimeout(network, NET_TIMEOUT_MS);
    } catch (_) {
      return cached;
    }
  })());
});
