/* ====================================================
   mokori Service Worker
   ・mokori01 のURLのままでも、本体が落ちている間「画面」だけは開けるようにする
     （アプリの画面をキャッシュしておき、通信できないときはそれを返す）
   ・API（/api/...）は絶対にキャッシュしない（古いメッセージを見せないため）
   ==================================================== */
const VERSION = "mokori-sw-v6-2026-12-01";
const ADMIN_NOTICE_URL = "https://mokori-admin.onrender.com/api/notice";
const SHELL = [
  "/",
  "/chat.html",
  "/admin.html",
  "/games.css",
  "/ai.css",
  "/games.js",
  "/lobby.js",
  "/offline.html",
  "/status.html"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(VERSION).then((cache) =>
      Promise.all(
        SHELL.map((url) =>
          fetch(url, { cache: "reload" })
            .then((res) => (res && res.ok ? cache.put(url, res.clone()) : null))
            .catch(() => null)
        )
      )
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // API はキャッシュしない（常にネットワーク）
  if (url.pathname.startsWith("/api/")) return;

  // 画面遷移: ネットワーク優先（4秒で諦める）→ キャッシュ → オフライン案内
  if (req.mode === "navigate") {
    event.respondWith((async () => {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4000);
        const res = await fetch(req, { signal: controller.signal });
        clearTimeout(timer);
        if (res && res.ok) {
          const cache = await caches.open(VERSION);
          cache.put(req, res.clone()).catch(() => {});
          return res;
        }
        throw new Error("bad status " + res.status);
      } catch (_) {
        const cache = await caches.open(VERSION);
        // もこりが落ちているとき用の緊急お知らせを取りに行く（取れたら次のオフライン表示で使う）
        try {
          const nc = new AbortController();
          const nt = setTimeout(() => nc.abort(), 2500);
          const nr = await fetch(ADMIN_NOTICE_URL, { cache: "no-store", signal: nc.signal });
          clearTimeout(nt);
          if (nr && nr.ok) cache.put("/__notice", nr.clone()).catch(() => {});
        } catch (_) {}
        const cached = (await cache.match(req)) || (await cache.match("/chat.html")) || (await cache.match("/"));
        if (cached) return cached;
        const offline = await cache.match("/offline.html");
        if (offline) return offline;
        return new Response(
          "<!doctype html><meta charset='utf-8'><body style='font-family:sans-serif;padding:24px'><h2>mokori は今つながりません</h2><p>少し待ってからもう一度開いてください。</p></body>",
          { headers: { "Content-Type": "text/html; charset=utf-8" } }
        );
      }
    })());
    return;
  }

  // 静的ファイル: ネットワーク優先（更新をすぐ反映）→ 落ちているときだけキャッシュ
  //   ※キャッシュ優先にすると、更新したJSがいつまでも古いまま配られてしまうため。
  event.respondWith((async () => {
    const cache = await caches.open(VERSION);
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      const res = await fetch(req, { signal: controller.signal });
      clearTimeout(timer);
      if (res && res.ok) {
        cache.put(req, res.clone()).catch(() => {});
        return res;
      }
      throw new Error("bad status");
    } catch (_) {
      const cached = await cache.match(req);
      if (cached) return cached;
      return new Response("", { status: 504 });
    }
  })());
});
