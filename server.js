const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const https = require("https");
const vm = require("vm");
const { Readable } = require("stream");
const dns = require("dns");
// Render などのクラウド環境では、外向きの IPv6 接続が確立しないまま固まり
// fetch が UND_ERR_CONNECT_TIMEOUT（fetch failed）で落ちることがある。
// 名前解決の結果を IPv4 優先にしておく（DNS の AAAA が先に返るホスト対策）。
// 例: 天才プロキシで「相手のサイトが一時的に応答していない…」と出る原因のひとつ。
try { dns.setDefaultResultOrder("ipv4first"); } catch (_) {}
const express = require("express");
const admin = require("firebase-admin");
const bcrypt = require("bcryptjs");
const { generateAiReply, aiErrorText } = require("./lib/ai-reply");
const { createIceServersProvider } = require("./lib/turn-ice");

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);

// ☁️ 帯域オフロード: 動画・音楽・プロキシなど「バイト数が大きいGET応答」だけを別サーバーへ302で逃がす。
// 例: MEDIA_OFFLOAD_BASE=https://mokori-media.onrender.com を入れると、このサーバーは数バイトの302を返すだけで、
// 実データは逃がし先（別Renderアカウントの専用サーバー）が返す（Renderの無料帯域を消費しない）。
// 未設定なら従来どおり自分で処理するので、既存の挙動は変わらない。
// チャット・ログイン・AIなどログイン状態が要るものは逃がさない（Cookieは逃がし先に無いため）。
const MEDIA_OFFLOAD_BASE = String(process.env.MEDIA_OFFLOAD_BASE || "").trim().replace(/\/+$/, "");
const MEDIA_OFFLOAD_HOST = (() => {
  try { return new URL(MEDIA_OFFLOAD_BASE).hostname.toLowerCase(); } catch (_) { return ""; }
})();
const MEDIA_OFFLOAD_PATHS = [
  /^\/api\/music\/(fullfile|stream|full)$/,           // 音楽のフル尺・ストリーム
  /^\/api\/proxy\/?$/,                                 // 天才プロキシ本体（ページ・JS・画像すべて）
  /^\/api\/tube\/(proxy-stream|stream|play|thumb)$/,   // 若雪Tubeの動画・サムネ
  /^\/api\/tube\/mirror\//                             // Tubeのミラー経由
];
if (MEDIA_OFFLOAD_BASE && MEDIA_OFFLOAD_HOST) {
  app.use((req, res, next) => {
    if (req.method !== "GET") return next();
    if (!MEDIA_OFFLOAD_PATHS.some((rx) => rx.test(req.path))) return next();
    // 逃がし先自身が受けているリクエストはそのまま処理する（302の無限ループ防止）
    if (String(req.hostname || "").toLowerCase() === MEDIA_OFFLOAD_HOST) return next();
    // クエリをそのまま引き継いで逃がし先へ（302なのでブラウザはGETで取り直す）
    try {
      res.setHeader("Cache-Control", "no-store");
      return res.redirect(302, MEDIA_OFFLOAD_BASE + req.originalUrl);
    } catch (_) {
      return next();
    }
  });
}
// 🧯 ずっと返らないリクエストで接続を埋め尽くされないようにする（25秒で打ち切り）
app.use((req, res, next) => {
  if (req.path.startsWith("/api/proxy") || req.path.startsWith("/api/tube") || req.path.startsWith("/api/music") || req.path.startsWith("/api/ai") || req.path.startsWith("/api/d1/") || req.path.startsWith("/api/admin/d1")) {
    return next(); // ストリーミング系・AI・D1の一括同期は長くかかるので除外
  }
  const timer = setTimeout(() => {
    if (!res.headersSent) {
      try {
        res.status(503).json({ error: "処理が混み合っています。少し待ってからもう一度試してね。", dbBusy: true, retryable: true });
      } catch (_) {}
    }
  }, 25000);
  if (timer.unref) timer.unref();
  const done = () => clearTimeout(timer);
  res.on("finish", done);
  res.on("close", done);
  next();
});

app.use(express.json({ limit: "15mb", verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true, limit: "15mb", verify: (req, _res, buf) => { req.rawBody = buf; } }));

async function requireLogin(req, res, next) {
  if (!auth) {
    return res.status(503).json({
      error: "認証サービスが利用できません。"
    });
  }

  const header = req.headers.authorization || "";
  const match = header.match(/^Bearer (.+)$/);

  if (!match) {
    return res.status(401).json({
      error: "ログインしてください。"
    });
  }

  try {
    const decoded = await auth.verifyIdToken(match[1]);
    req.user = decoded;
    // 利用停止（BAN）の判定はメモリ上の設定で行う（Firestore読み取りを増やさない）
    try {
      const banned = Array.isArray(appSettings.data.bannedUids) ? appSettings.data.bannedUids : [];
      if (banned.includes(decoded.uid)) {
        return res.status(403).json({ error: "このアカウントは利用停止中です。", banned: true });
      }
    } catch (_) {}
    next();
  } catch (error) {
    return res.status(401).json({
      error: "ログイン情報を確認できませんでした。"
    });
  }
}

// キャッシュ無効化ミドルウェア (Safari・iPad・学校端末での古いコード・UI残存を完全防止)
app.use((req, res, next) => {
  if (req.path.endsWith(".html") || req.path === "/" || req.path.endsWith(".js") || req.path.endsWith(".css")) {
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
  }
  next();
});

// 🏠 プロキシ中の「見た目のホーム（/?__px=1）」だけは、もこりのトップではなく
// プロキシしていたサイトへ戻す（YouTube のトップを再読み込みしても消えないように）。
app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  if ((req.path || "/") !== "/") return next();
  if (!("__px" in (req.query || {}))) return next();
  const origin = proxyOriginFromRequest(req);
  if (!origin) return next();
  return res.redirect(307, "/api/proxy?url=" + encodeURIComponent(origin + "/") + "&_spa=1");
});

app.use(express.static("public", {
  etag: false,
  maxAge: 0,
  setHeaders: (res, filePath) => {
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    // 📱 PWA: Renderは .webmanifest を binary/octet-stream で返してしまうため、明示しておく
    const p = String(filePath || "");
    if (p.endsWith(".webmanifest")) {
      res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
    } else if (p.endsWith("manifest.json")) {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
    }
  }
}));

// ====================================================
// ⚡ プロキシ内相対リンク・Instagram/TikTok遷移の自動救済
// ====================================================
app.use((req, res, next) => {
  // 1. Instagramの典型的なパス（/accounts/...）
  if (req.path.startsWith("/accounts/")) {
    const targetUrl = new URL(req.originalUrl, "https://www.instagram.com").href;
    return res.redirect(`/api/proxy?url=${encodeURIComponent(targetUrl)}`);
  }

  // 2. Refererがプロキシの場合の相対リクエスト救済
  const referer = req.headers.referer || "";
  if (referer.includes("proxy?url=") && !req.path.startsWith("/api/")) {
    try {
      const prevTarget = decodeURIComponent((referer.split("proxy?url=")[1] || "").split("&")[0]);
      if (prevTarget) {
        const targetUrl = new URL(req.originalUrl, prevTarget).href;
        if (req.accepts("html") && req.method === "GET") {
          return res.redirect(`/api/proxy?url=${encodeURIComponent(targetUrl)}`);
        }
      }
    } catch (_) {}
  }

  next();
});

let db;
let auth;
let d1 = null; // ☁️ Cloudflare D1 ミラー（クォータ枯渇時の自動切替）

try {
  const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT;

  if (serviceAccountJson) {
    const serviceAccount = JSON.parse(serviceAccountJson);

    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount)
    });

    db = admin.firestore();
    auth = admin.auth();
    console.log("Firebase connected");

    // ☁️ DB層だけを D1フォールバック対応にする（ログイン認証=Firebase Authはそのまま）
    try {
      d1 = require("./lib/d1-fallback").create({ rawDb: db, admin });
      db = d1.db;
      console.log(d1.configured
        ? "D1 mirror enabled: " + (process.env.D1_MIRROR_URL || "")
        : "D1 mirror disabled (set D1_MIRROR_URL / D1_MIRROR_SECRET to enable)");
    } catch (e) {
      d1 = null;
      console.warn("D1 fallback init failed:", e.message);
    }
  } else {
    console.warn("Firebase is not configured yet.");
  }
} catch (error) {
  console.error("Firebase setup error:", error.message);
}

// ====================================================
// 📊 訪問者カウンター＆オンライン人数
//   ・「今見てる人」= 直近45秒以内にハートビートが来た人の数（メモリ上）
//   ・「累計」「今日」= 訪問の回数（メモリ上で数え、Firestoreへは45秒に1回だけ保存）
//   ・Firestoreの無料枠（1日5万読み取り）を圧迫しないよう、読み込みは起動時の1回だけ。
//   ・FIREBASE_SERVICE_ACCOUNT が無い環境でもメモリだけで動く（db=null でフォールバック）。
//   ・日付の区切りは日本時間（Asia/Tokyo）。実装は lib/stats-counter.js。
// ====================================================
const { createStatsCounter, isValidVisitorId: isValidStatsVisitorId } = require("./lib/stats-counter");
const statsCounter = createStatsCounter({
  getDb: () => db || null,
  log: (msg) => console.log(msg)
});
// 起動時に1回だけ読み込んで、保存タイマーを回す（失敗してもメモリで続行）
statsCounter.load()
  .catch((e) => console.warn("[stats] load error:", e && e.message))
  .finally(() => statsCounter.start());

// ====================================================
// 🤝 AI中継(/api/ai)のログイン確認
//   ・mokori本体のログイン（mokori-by-riona-iwakami）に加えて、
//     なかまの myyajuu（schoolsns-9d994）のログインでもAIを使えるようにする。
//   ・usa-1192 から mokori01 のAIへフォールバックしたときに、ここが mokori 用の
//     トークンしか通さず 401 で弾いていたのが「aiが401」の原因（2026-12-08 修正）。
//   ・署名の検証は Firebase の公開鍵で行うため、追加プロジェクトの
//     サービスアカウント（環境変数）は要らない。aud（プロジェクトID）で必ず固定する。
//   ・未ログイン／不正トークン／期限切れは今まで通り 401 で弾く（認証の抜け穴は作らない）。
// ====================================================
const AI_TRUSTED_PROJECTS = String(process.env.AI_TRUSTED_PROJECTS || "schoolsns-9d994")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const aiAuthApps = []; // [{ projectId, auth }]

function addAiAuthApp(projectId, authInstance) {
  if (!authInstance) return;
  const pid = String(projectId || "");
  if (aiAuthApps.some((a) => a.projectId === pid)) return;
  aiAuthApps.push({ projectId: pid, auth: authInstance });
}

(function setupAiAuthApps() {
  if (auth) {
    let mainProjectId = "";
    try { mainProjectId = admin.app().options.projectId || ""; } catch (_) {}
    addAiAuthApp(mainProjectId, auth);
  }
  for (const pid of AI_TRUSTED_PROJECTS) {
    if (!pid) continue;
    if (aiAuthApps.some((a) => a.projectId === pid)) continue;
    try {
      const appName = "ai-auth-" + pid.replace(/[^a-zA-Z0-9_-]/g, "");
      const existing = (admin.apps || []).find((a) => a && a.name === appName);
      const extraApp = existing || admin.initializeApp({ projectId: pid }, appName);
      addAiAuthApp(pid, extraApp.auth());
      console.log("AI auth: extra project enabled ->", pid);
    } catch (e) {
      console.warn("AI auth: extra project setup failed (" + pid + "):", e.message);
    }
  }
})();

// 「トークン自体が不正」と分かるエラー。これ以外（通信失敗・鍵取得失敗など）は
// 一時障害の可能性があるので 401 ではなく 503 にして、正規の利用者を締め出さない。
const AI_INVALID_TOKEN_CODES = new Set([
  "auth/argument-error",
  "auth/id-token-expired",
  "auth/id-token-revoked",
  "auth/invalid-id-token",
  "auth/user-disabled"
]);

async function verifyAiIdToken(token) {
  if (!aiAuthApps.length) return { ok: false, status: 503, reason: "no_verifier" };
  let invalid = 0;
  let other = 0;
  let lastCode = "";
  for (const entry of aiAuthApps) {
    try {
      const decoded = await entry.auth.verifyIdToken(token, false);
      return { ok: true, decoded, projectId: entry.projectId };
    } catch (err) {
      const code = (err && err.code) || "";
      lastCode = code || (err && err.message) || "unknown";
      if (AI_INVALID_TOKEN_CODES.has(code)) invalid += 1;
      else other += 1;
    }
  }
  // 全部のプロジェクトで「不正」と判定できたときだけ 401（＝確実に弾ける）
  if (invalid === aiAuthApps.length) return { ok: false, status: 401, reason: lastCode };
  return { ok: false, status: 503, reason: lastCode };
}

async function requireAiLogin(req, res, next) {
  const header = req.headers.authorization || "";
  const match = header.match(/^Bearer (.+)$/);
  if (!match) {
    return res.status(401).json({ error: "ログインしてください。" });
  }
  const result = await verifyAiIdToken(match[1]);
  if (!result.ok) {
    if (result.status === 401) {
      return res.status(401).json({ error: "ログイン情報を確認できませんでした。" });
    }
    return res.status(503).json({
      error: "認証サービスが利用できません。少し待ってからもう一度試してください。",
      retryable: true
    });
  }
  req.user = result.decoded;
  // 利用停止（BAN）の判定はメモリ上の設定で行う（Firestore読み取りを増やさない）
  try {
    const banned = Array.isArray(appSettings.data.bannedUids) ? appSettings.data.bannedUids : [];
    if (banned.includes(result.decoded.uid)) {
      return res.status(403).json({ error: "このアカウントは利用停止中です。", banned: true });
    }
  } catch (_) {}
  return next();
}

// ====================================================
// 🩺 Firestore の障害・クォータ枯渇を「見える化」して縮退運転する
//   ・しばらく使うとログインも送受信も全部止まる不具合の主因は、
//   　Firestoreの無料クォータ（1日5万読み取り）枯渇と、その失敗が
//   　画面上「読み込み中」のまま何も起きないことにあった。
//   ・ここでは失敗の種類を見分け、/api/health で状態を返し、
//   　読み取りはキャッシュで賄ってクォータ消費そのものを減らす。
// ====================================================
const dbHealth = {
  ok: true,
  degraded: false,
  reason: "",
  lastError: "",
  lastErrorWhere: "",
  lastErrorAt: 0,
  degradedUntil: 0,
  counters: { errors: 0, quotaErrors: 0, reads: 0, writes: 0, readLabels: {} },
  startedAt: Date.now()
};

function classifyDbError(error) {
  const msg = String((error && (error.message || error.details)) || error || "");
  const code = error && (typeof error.code !== "undefined" ? error.code : null);
  if (code === 8 || code === "resource-exhausted" || /RESOURCE_EXHAUSTED|Quota exceeded|quota/i.test(msg)) return "quota";
  if (code === 4 || /DEADLINE_EXCEEDED|Deadline exceeded|deadline exceeded/i.test(msg)) return "timeout";
  if (code === 14 || /UNAVAILABLE|unavailable|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket hang up/i.test(msg)) return "unavailable";
  if (code === 7 || /PERMISSION_DENIED|Missing or insufficient permissions/i.test(msg)) return "permission";
  return "unknown";
}

function noteDbFailure(error, where) {
  const kind = classifyDbError(error);
  dbHealth.ok = false;
  dbHealth.degraded = true;
  dbHealth.reason = kind;
  dbHealth.lastError = String((error && error.message) || error || "").slice(0, 300);
  dbHealth.lastErrorWhere = String(where || "");
  dbHealth.lastErrorAt = Date.now();
  dbHealth.counters.errors++;
  if (kind === "quota") dbHealth.counters.quotaErrors++;
  // ☁️ 1日5万読み取りの上限（code 8 / RESOURCE_EXHAUSTED）に達したら、D1へ自動で切り替える
  if (kind === "quota" && d1 && typeof d1.activate === "function") d1.activate("quota");
  // クォータ枯渇は日次リセットまで直らないので長めに縮退。それ以外は1分で再挑戦。
  dbHealth.degradedUntil = Date.now() + (kind === "quota" ? 10 * 60 * 1000 : 60 * 1000);
  console.warn(`[DB] ${kind} error at ${dbHealth.lastErrorWhere}: ${dbHealth.lastError}`);
}

function noteDbSuccess() {
  if (dbHealth.degraded || !dbHealth.ok) {
    dbHealth.ok = true;
    dbHealth.degraded = false;
    dbHealth.reason = "";
    dbHealth.degradedUntil = 0;
    console.log("[DB] recovered");
  }
}

function isDbDegraded() {
  return Boolean(dbHealth.degraded && Date.now() < dbHealth.degradedUntil);
}

// Firestore の読み書きはそのまま呼ばず、ここを通す（成功/失敗の記録＋詰まり対策のタイムアウト）
//   ・接続が詰まったまま戻らないと、そのリクエストが永久にぶら下がって
//     アプリ全体が固まる。12秒で打ち切って「混雑」として扱い、自動再試行に回す。
const DB_TIMEOUT_MS = 12000;
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const e = new Error(`${label || "db"} timed out after ${ms}ms`);
      e.code = "deadline-exceeded";
      reject(e);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function dbRead(where, fn) {
  dbHealth.counters.reads++;
  // 📊 どの処理が読み取りを使っているかをラベル別に数える（/api/health で確認できる）
  {
    const labels = dbHealth.counters.readLabels;
    const key = String(where || "unknown");
    labels[key] = (labels[key] || 0) + 1;
  }
  try {
    const r = await withTimeout(Promise.resolve().then(fn), DB_TIMEOUT_MS, where);
    noteDbSuccess();
    return r;
  } catch (e) {
    noteDbFailure(e, where);
    throw e;
  }
}

async function dbWrite(where, fn) {
  dbHealth.counters.writes++;
  try {
    const r = await withTimeout(Promise.resolve().then(fn), DB_TIMEOUT_MS, where);
    noteDbSuccess();
    return r;
  } catch (e) {
    noteDbFailure(e, where);
    throw e;
  }
}

// 🧹 キャッシュを捨てて作り直す（DBが回復したとき・メモリが苦しいとき）
function rebuildCaches(reason) {
  try {
    console.warn(`[Recovery] rebuilding caches: ${reason}`);
    chatsIndex = { map: new Map(), at: 0, loading: null };
    userNamesCache = { map: new Map(), at: 0 };
    appSettings.at = 0;
    messageCache.clear();
    // ⚠ メッセージのメモリは残す（消すと次のオープンでまた全件読み直し＝クォータ消費）
    readReceiptThrottle.clear();
    if (db) {
      loadChatsIndex(true).catch(() => {});
      getUserNamesMap(true).catch(() => {});
    }
  } catch (e) {
    console.warn("[Recovery] cache rebuild failed:", e.message);
  }
}

// 🐕 見張り番: 60秒ごとにDBとイベントループの健康を確認して自動復旧する
//   ⚠ 2026-12-10: 経過時間（正常時でも約6万ms）をそのまま「30秒超え＝詰まり」と
//   判定していたため、正常稼働中でも毎分キャッシュが全消去されていた。
//   期待間隔を引いた純粋な遅延（lag）で判定する。
const WATCHDOG_INTERVAL_MS = 60 * 1000;
let lastTickAt = Date.now();
let degradedSince = 0;
let recoveredAfter = 0;
setInterval(() => {
  const now = Date.now();
  const lag = now - lastTickAt - WATCHDOG_INTERVAL_MS;
  lastTickAt = now;

  if (isDbDegraded()) {
    if (!degradedSince) degradedSince = now;
    // 10分以上続いていたらキャッシュを作り直して再挑戦（回復のきっかけを作る）
    if (now - degradedSince > 10 * 60 * 1000) {
      rebuildCaches("db degraded for over 10 minutes");
      degradedSince = 0;
    }
  } else if (degradedSince) {
    degradedSince = 0;
    if (db) {
      rebuildCaches(`db recovered (after ${Math.round((now - recoveredAfter) / 1000)}s)`);
      recoveredAfter = now;
    }
  }

  // イベントループが（60秒の定刻から）30秒以上遅れたら、メモリを解放して立て直す
  if (lag > 30000) {
    console.warn(`[Recovery] event loop lag ${lag}ms over ${WATCHDOG_INTERVAL_MS}ms tick — shedding caches`);
    memoryChatMessages.clear();
    messageCache.clear();
    if (global.gc) { try { global.gc(); } catch (_) {} }
  }
}, WATCHDOG_INTERVAL_MS).unref?.();

// ====================================================
// ☁️ D1フォールバックからの自動復帰
//   ・1日5万読み取りの上限でD1モードに入ったあと、3分ごとにFirestoreの
//   　生存確認（1件だけ読む）をして、回復していたら通常運転に戻す。
//   ・D1に溜まった「Firestoreに書けなかった操作」を先に反映してから戻す。
// ====================================================
let d1RecoveryRunning = false;
setInterval(async () => {
  if (!d1 || !d1.isActive() || d1RecoveryRunning) return;
  d1RecoveryRunning = true;
  try {
    const ok = await d1.probeFirestore();
    if (!ok) return;
    const flushed = await d1.flushPending().catch((e) => ({ ok: false, error: String(e.message || e) }));
    if (flushed && flushed.stopped === "firestore_unavailable") {
      console.warn("[D1] Firestore はまだ書き込みを受け付けません。D1モードを続けます", flushed.replayed || 0);
      return;
    }
    d1.deactivate("firestore recovered");
    rebuildCaches("d1 fallback ended");
    console.log("[D1] 通常運転に戻りました。保留の反映:", flushed && flushed.replayed, "件");
  } catch (e) {
    console.warn("[D1] recovery loop error:", e.message);
  } finally {
    d1RecoveryRunning = false;
  }
}, 3 * 60 * 1000).unref?.();

// ====================================================
// 🔑 端末セッション（合言葉トークン）
//   ・Firebase のIDトークンが切れた／サーバーが再起動した／DBが混雑したときに
//   　「ログインできません」で詰まないよう、ログイン時に60日有効の署名つき
//   　セッションを発行する。これがあればDBを見なくてもログインし直せる。
//   ・署名鍵はサーバーだけが持つ（FIREBASE_SERVICE_ACCOUNT か SESSION_SECRET から導出）。
// ====================================================
const SESSION_TTL_MS = 60 * 24 * 60 * 60 * 1000; // 60日
let sessionHmacKey = null;
function getSessionKey() {
  if (sessionHmacKey) return sessionHmacKey;
  // 既定値（ソースに書いた固定文字列）は誰でも読めるので使わない。
  // 環境変数が無いときは「このプロセス限りのランダム鍵」にして、偽造を防ぐ
  // （再起動でセッションは切れるが、固定鍵で偽造されるより安全）。
  const envSrc = process.env.SESSION_SECRET || process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!envSrc) {
    console.warn("[security] SESSION_SECRET / FIREBASE_SERVICE_ACCOUNT が未設定のため、起動ごとのランダム鍵で署名します（再起動でログインが切れます）。");
  }
  const src = envSrc || crypto.randomBytes(32).toString("hex");
  sessionHmacKey = crypto.createHash("sha256").update("mokori-session-v1:" + src).digest();
  return sessionHmacKey;
}
function b64url(input) {
  return Buffer.from(input).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function signSession(payload) {
  const body = b64url(JSON.stringify(payload));
  const mac = b64url(crypto.createHmac("sha256", getSessionKey()).update(body).digest());
  return body + "." + mac;
}
function verifySession(token) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const body = parts[0];
    const mac = parts[1];
    const expect = b64url(crypto.createHmac("sha256", getSessionKey()).update(body).digest());
    if (mac.length !== expect.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expect))) return null;
    const json = JSON.parse(Buffer.from(body.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    if (!json || !json.uid) return null;
    if (json.exp && Date.now() > json.exp) return null;
    return json;
  } catch (_) {
    return null;
  }
}
function issueSession(uid, username) {
  return signSession({ uid, username, iat: Date.now(), exp: Date.now() + SESSION_TTL_MS });
}

// ----------------------------------------------------
// セキュリティ & 権限ヘルパー
// ----------------------------------------------------
const authRateLimits = new Map();
function checkAuthRateLimit(req, res, maxRequests = 60, windowMs = 60000) {
  const forwarded = req.headers["x-forwarded-for"];
  const ip = (typeof forwarded === "string" ? forwarded.split(",")[0].trim() : null) || req.ip || req.socket.remoteAddress || "unknown_ip";
  const now = Date.now();
  const record = authRateLimits.get(ip) || { count: 0, resetAt: now + windowMs };
  if (now > record.resetAt) {
    record.count = 1;
    record.resetAt = now + windowMs;
  } else {
    record.count++;
  }
  authRateLimits.set(ip, record);
  if (authRateLimits.size > 1000) {
    for (const [k, v] of authRateLimits.entries()) {
      if (now > v.resetAt) authRateLimits.delete(k);
    }
  }
  if (record.count > maxRequests) {
    res.status(429).json({ error: "リクエストが多すぎます。少し時間をおいて再度お試しください。" });
    return false;
  }
  return true;
}

// ----------------------------------------------------
// 🔑 ユーザー名の表記揺れ対策
//   ・「ｔａｍａ５」と「tama5」、「Ｍｏｋｏｒｉ」と「mokori」のような
//     全角/半角・大文字小文字の違いで「IDかパスワードが違う」にならないよう、
//     照合キーは NFKC 正規化＋小文字化して扱う（保存済みの名前は変えない）。
// ----------------------------------------------------
function normalizeUsernameKey(value) {
  return String(value == null ? "" : value).normalize("NFKC").trim().toLowerCase();
}

function isReservedUsernameKey(key) {
  // Firestore のドキュメントIDとして使えない値（/ を含む・制御文字・予約語）は
  // .get() 自体が例外になるため、ログインでは「該当なし」として扱う
  const k = String(key == null ? "" : key);
  if (k === "." || k === "..") return true;
  if (/^__.*__$/.test(k)) return true;
  if (k.length === 0 || k.length > 200) return true;
  if (/[\u0000-\u001f\u007f/]/.test(k)) return true;
  return false;
}

// usernames 索引を「完全一致 → 正規化した名前」の順で引く
async function findUsernameDoc(rawUsername) {
  const exactKey = String(rawUsername == null ? "" : rawUsername).trim().toLowerCase();
  const normalizedKey = normalizeUsernameKey(rawUsername);
  let doc = await db.collection("usernames").doc(exactKey).get();
  if (!doc.exists && normalizedKey !== exactKey) {
    doc = await db.collection("usernames").doc(normalizedKey).get();
  }
  if (!doc.exists) {
    // 索引(usernames)が欠けていても users から見つけられるようにする（改名・移行の取りこぼし対策）
    try {
      const snap = await db.collection("users").where("username", "==", String(rawUsername == null ? "" : rawUsername).trim()).limit(1).get();
      if (!snap.empty) return snap.docs[0];
      if (normalizedKey !== exactKey) {
        const snap2 = await db.collection("users").where("usernameLower", "==", normalizedKey).limit(1).get();
        if (!snap2.empty) return snap2.docs[0];
      }
    } catch (_) {}
  }
  return doc;
}

// findUsernameDoc は「usernames/{name}」か「users/{uid}」のどちらかを返す。
// users ドキュメントには uid フィールドが無いので、そこから uid を取ると
// doc(undefined) で500になっていた（古いアカウントの検索だけ落ちていた）。
function uidFromUsernameDoc(doc) {
  if (!doc || !doc.exists) return null;
  const isUserDoc = doc.ref && doc.ref.parent && doc.ref.parent.id === "users";
  if (isUserDoc) return doc.id;
  const data = typeof doc.data === "function" ? (doc.data() || {}) : {};
  return data.uid || null;
}

// パスワード照合（全角英数で打ってしまった場合・前後の空白を救済）
async function passwordMatches(password, hash) {
  if (!password || !hash) return false;
  if (await bcrypt.compare(password, hash)) return true;
  const nfkc = String(password).normalize("NFKC");
  if (nfkc !== password && (await bcrypt.compare(nfkc, hash))) return true;
  const trimmed = nfkc.trim();
  if (trimmed && trimmed !== nfkc && (await bcrypt.compare(trimmed, hash))) return true;
  return false;
}

// ----------------------------------------------------
// メッセージインメモリキャッシュ (Firestore読み書きクォータ爆発・競合・遅延を完全防止)
// ----------------------------------------------------
const messageCache = new Map();

// ----------------------------------------------------
// ⭐ 完全インメモリ超高速ストア (Firestoreクォータ枯渇・フリーズ・停止の完全防止)
// ----------------------------------------------------
const memoryChatMessages = new Map(); // chatId -> Array<msg>
// 🔁 チャットごとの更新版数。ETag の署名に混ぜて、本文は同じでも
//    「取り消し・リアクション」の変化をクライアントに必ず気づかせる。
const chatMutationVersion = new Map(); // chatId -> number
function bumpChatVersion(chatId) {
  if (!chatId) return;
  chatMutationVersion.set(chatId, (chatMutationVersion.get(chatId) || 0) + 1);
}
function chatVersion(chatId) {
  return chatMutationVersion.get(chatId) || 0;
}
// メモリ上の1通を書き換える（Firestore と memoryChatMessages の二重管理をやめる）
function patchMemoryMessage(chatId, messageId, patch) {
  const list = memoryChatMessages.get(chatId);
  if (Array.isArray(list)) {
    const item = list.find((m) => m && m.id === messageId);
    if (item) Object.assign(item, patch);
  }
  messageCache.delete(chatId);
  bumpChatVersion(chatId);
}
function removeMemoryMessage(chatId, messageId) {
  const list = memoryChatMessages.get(chatId);
  if (Array.isArray(list)) {
    const idx = list.findIndex((m) => m && m.id === messageId);
    if (idx >= 0) list.splice(idx, 1);
  }
  messageCache.delete(chatId);
  bumpChatVersion(chatId);
}
const memoryGameRooms = new Map();     // roomId -> roomObject
const sentClientIds = new Map();       // chatId -> Map(clientId -> messageId) 二重送信防止
// ⚠ 2026-12-01: 250→60に縮小。1回チャットを開くたびに250件（＝250読み取り）を
//    取っていたため、再起動・キャッシュ失効のたびに無料枠5万を一気に食っていた。
//    画面には直近60件を出し、それより前は「もっと前のメッセージ」で必要分だけ読む。
const MAX_MEM_MESSAGES = 60;
const MESSAGE_HISTORY_PAGE = 40; // 「もっと前のメッセージ」1回あたりの取得件数

// ----------------------------------------------------
// 🖼 写真（Base64）をメッセージ応答から追い出す
//   ・以前は写真が data:URL のまま本文に埋め込まれ、既読数が変わるたびに
//     直近60件まるごと（数十MB）を再送していた。通信量・電池・描画が重い。
//   ・応答では短い署名付きURLに置き換え、画像本体は /api/media/chat/... で
//     必要なときだけ取りにいく（ブラウザは強くキャッシュする）。
//   ・Firestore 側の保存形式は変えないので、古いメッセージもそのまま見れる。
// ----------------------------------------------------
const MEDIA_SIGN_KEY = process.env.MEDIA_SIGN_KEY || crypto
  .createHash("sha256")
  .update(
    "mokori-media-v1:" +
      (process.env.FIREBASE_SERVICE_ACCOUNT || process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex"))
  )
  .digest("hex");
function signMedia(chatId, messageId) {
  return crypto.createHmac("sha256", MEDIA_SIGN_KEY)
    .update(`${chatId}:${messageId}`).digest("hex").slice(0, 24);
}
function mediaUrlFor(chatId, messageId) {
  return `/api/media/chat/${encodeURIComponent(chatId)}/${encodeURIComponent(messageId)}?t=${signMedia(chatId, messageId)}`;
}
function stripInlineImages(chatId, messages) {
  if (!Array.isArray(messages)) return messages;
  return messages.map((m) => {
    if (!m || typeof m.imageUrl !== "string" || !m.imageUrl.startsWith("data:")) return m;
    return { ...m, imageUrl: mediaUrlFor(chatId, m.id), hasImage: true };
  });
}

async function getChatMessagesFast(chatId) {
  if (memoryChatMessages.has(chatId)) {
    return memoryChatMessages.get(chatId);
  }
  if (!db) return [];
  try {
    // ⚠️ 以前は asc + limit で「古い順に250件」を取っていたため、250件を超えたトークでは
    //    新しいメッセージ（今日の会話）が画面に出なくなっていた。最新250件を取ってから
    //    昇順に直す（＝常に直近の会話が見える）。
    const snapshot = await dbRead("messages.fast", () => db.collection("chats").doc(chatId)
      .collection("messages")
      .orderBy("createdAt", "desc")
      .limit(MAX_MEM_MESSAGES)
      .get());
    const msgs = [];
    snapshot.forEach(doc => {
      msgs.push({ id: doc.id, ...doc.data() });
    });
    msgs.reverse();
    memoryChatMessages.set(chatId, msgs);
    return msgs;
  } catch (err) {
    console.warn("Fast get messages DB fallback:", err.message);
    return memoryChatMessages.get(chatId) || [];
  }
}
const CACHE_TTL_MS = 3000;

// ----------------------------------------------------
// ⭐ 指定した言葉に一致するメッセージだけを消す（管理画面からの後片付け用）
//   ⚠ 2026-12-01: 以前は「テスト」「アップデート完了」「はると(cpu1)」「ぶろすたがすき」
//      などの固定文字列で消していたため、管理者が text= を指定して実行すると、
//      指定語以外の条件に当たる普通の会話まで消える危険があった。
//      → 消すのは「管理者が明示した言葉」だけ。指定が無ければ何もしない。
// ----------------------------------------------------
async function purgeUpdateAndTestMessages(extraWord = "") {
  if (!db) return { ok: false, error: "Firebase DB is not initialized" };
  const word = String(extraWord || "").trim();
  if (word.length < 2) {
    return { ok: false, error: "消す言葉（2文字以上）を指定してください。何も削除していません。" };
  }
  try {
    console.log(`[Cleanup] Starting purge of messages containing "${word}"...`);
    const chatsSnap = await db.collection("chats").get();
    let totalDeleted = 0;
    const deletedList = [];

    // 0. 検証用アカウントの完全消去（名前が明確に検証用のものだけ）
    try {
      const usersSnap = await db.collection("users").get();
      for (const uDoc of usersSnap.docs) {
        const uData = uDoc.data() || {};
        const uName = String(uData.username || "").toLowerCase();
        const isTarget =
          uName === "haruto_unlimited" ||
          uName === "haruto unlimited" ||
          uName === "haruto_unlimited_3" ||
          uName.includes("haruto_unlimited");

        if (isTarget) {
          console.log(`[Cleanup] Deleting test user ${uDoc.id} (${uData.username})`);
          await uDoc.ref.delete().catch(() => {});
          if (uData.username) {
            await db.collection("usernames").doc(String(uData.username).toLowerCase()).delete().catch(() => {});
          }
          // 全員グループのメンバー一覧からも除外
          try {
            const allRef = db.collection("chats").doc("all_members");
            const allSnap = await allRef.get();
            if (allSnap.exists) {
              const allData = allSnap.data() || {};
              const members = (allData.members || []).filter(uid => uid !== uDoc.id);
              const memberInfo = { ...(allData.memberInfo || {}) };
              delete memberInfo[uDoc.id];
              await allRef.update({ members, memberInfo }).catch(() => {});
            }
          } catch (_) {}
        }
      }

      // usernames コレクションも念のため直接点検
      const unSnap = await db.collection("usernames").get();
      for (const unDoc of unSnap.docs) {
        if (unDoc.id.includes("haruto_unlimited") || unDoc.id.includes("harutounlimited")) {
          await unDoc.ref.delete().catch(() => {});
        }
      }
    } catch (e) {
      console.warn("[Cleanup] User purge error:", e.message);
    }

    for (const chatDoc of chatsSnap.docs) {
      const chatId = chatDoc.id;
      const chatRef = db.collection("chats").doc(chatId);
      const msgsSnap = await chatRef.collection("messages").get();

      for (const mDoc of msgsSnap.docs) {
        const data = mDoc.data();
        const text = String(data.text || "");
        const origText = String(data.originalText || "");
        // 管理者が指定した言葉に一致するものだけを消す
        const shouldDelete =
          text.includes(word) || origText.includes(word);

        if (shouldDelete) {
          console.log(`[Cleanup] Deleting message ${mDoc.id} in ${chatId}: "${text}" (orig: "${origText}")`);
          await mDoc.ref.delete().catch(() => {});
          deletedList.push({ chatId, msgId: mDoc.id, text: origText || text, senderName: data.senderName });
          totalDeleted++;
        }
      }

      // lastMessage と announcement の復旧・クリーンアップ
      const cData = chatDoc.data();
      const updates = {};
      if (cData.lastMessage) {
        const lastId = String(cData.lastMessage.id || "");
        const lastText = String(cData.lastMessage.text || "");
        const needUpdateLast = lastText.includes(word);

        if (needUpdateLast) {
          const prevSnap = await chatRef.collection("messages").orderBy("createdAt", "desc").limit(10).get();
          let foundPrev = null;
          for (const pDoc of prevSnap.docs) {
            const pData = pDoc.data();
            const pText = String(pData.text || "");
            const pOrig = String(pData.originalText || "");
            if (!pText.includes(word) && !pOrig.includes(word)) {
              foundPrev = {
                id: pDoc.id,
                text: pText,
                senderName: pData.senderName || "",
                createdAt: pData.createdAt || null,
                unsent: Boolean(pData.unsent)
              };
              break;
            }
          }
          updates.lastMessage = foundPrev || null;
        }
      }
      if (cData.announcement) {
        const annText = String(cData.announcement.text || "");
        if (annText.includes(word)) {
          updates.announcement = null;
        }
      }
      if (Object.keys(updates).length > 0) {
        await chatRef.update(updates).catch(() => {});
        console.log(`[Cleanup] Fixed chat headers for ${chatId}:`, updates);
      }
    }

    memoryChatMessages.clear();
    messageCache.clear();
    console.log(`[Cleanup] Purge complete! Total messages deleted: ${totalDeleted}`);
    return { ok: true, deletedCount: totalDeleted, deleted: deletedList };
  } catch (err) {
    console.warn("[Cleanup] Purge error:", err.message);
    return { ok: false, error: err.message };
  }
}

// ----------------------------------------------------
// ⭐ 「もこり全員グループ」のメンバーを登録済みの全アカウントに揃える
//    （新規登録者の自動参加 + メンバー一覧から脱落してしまった既存アカウントの復元）
//    ※ joinedAt は「すでに入っている人」の値を残し、新しく足す人には入れない
//      （入れると「参加前のメッセージ」として過去ログが隠れてしまうため）
// ----------------------------------------------------
async function ensureAllMembersGroup() {
  if (!db) return null;
  try {
    const allRef = db.collection("chats").doc("all_members");
    const allSnap = await allRef.get();
    if (!allSnap.exists) return null;
    const usersSnap = await db.collection("users").get();
    if (usersSnap.empty) return null;

    const data = allSnap.data() || {};
    const members = Array.isArray(data.members) ? [...data.members] : [];
    const memberInfo = { ...(data.memberInfo || {}) };
    let changed = false;

    // 「もこり全員グループ」は必ず“グループトーク”として扱う。
    // 以前は type: "all" のままで、クライアント側が「1対1トーク」と誤判定して
    // メンバー一覧を開けなかった。DB側も type: "group" に揃えておく。
    const patch = {};
    if (data.type !== "group") patch.type = "group";
    if (data.isAllMembers !== true) patch.isAllMembers = true;

    const existingUids = new Set();
    usersSnap.forEach((uDoc) => existingUids.add(uDoc.id));

    for (const uDoc of usersSnap.docs) {
      const uid = uDoc.id;
      const uData = uDoc.data() || {};
      const uname = String(uData.username || "ユーザー");
      if (!members.includes(uid)) {
        members.push(uid);
        changed = true;
      }
      const info = memberInfo[uid];
      if (!info) {
        memberInfo[uid] = { username: uname };
        changed = true;
      } else if (info.username !== uname) {
        memberInfo[uid] = { ...info, username: uname };
        changed = true;
      }
    }

    // 退会・削除済みアカウントが残っていたら一覧から外す
    // （users に存在しない uid だけを対象にする。実在ユーザーは絶対に消さない）
    const prunedMembers = members.filter((uid) => existingUids.has(uid));
    if (prunedMembers.length !== members.length) {
      const removed = members.filter((uid) => !existingUids.has(uid));
      for (const uid of removed) {
        delete memberInfo[uid];
        console.log(`[AllMembers] pruned deleted account: ${uid}`);
      }
      members.length = 0;
      members.push(...prunedMembers);
      changed = true;
    }

    if (changed) {
      await allRef.update({
        ...patch,
        members,
        memberInfo,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      });
      console.log(`[AllMembers] synced: ${members.length} members`);
    } else if (Object.keys(patch).length > 0) {
      await allRef.update(patch);
      console.log(`[AllMembers] type fixed to group`);
    }
    return { ok: true, members: members.length, changed: changed || Object.keys(patch).length > 0 };
  } catch (e) {
    console.warn("[AllMembers] sync failed:", e.message);
    return { ok: false, error: e.message };
  }
}

// ----------------------------------------------------
// ⭐ 現在のユーザー名の解決（改名しても古い名前が残らないようにする）
//    chats.memberInfo の username や、メッセージ/プレビューの senderName は
//    「その時点のスナップショット」なので、名前を変えても古い名前が出てしまう。
//    返却時に users の現在の username で上書きする。
//    全ユーザーを短いTTLでまとめてキャッシュし、改名・登録時は即時破棄する
//    （チャットを開くたびにユーザー分のFirestore読み取りを増やさないため）。
//    ⚠ 2026-11-30: TTLを60秒→10分に延ばした。60秒だと稼働中の全員分の
//    ユーザー読み取りが毎分走り、無料枠の読み取りクォータをただで食っていた。
//    改名・新規登録時は invalidateUserNamesCache() で即時更新される。
// ----------------------------------------------------
// ⚠ 2026-12-01: 10分→60分。全ユーザー分（約17件）を読み直すため、短いと無駄に効く。
//    改名・新規登録時は invalidateUserNamesCache()/setCachedUserName() で即時更新する。
const USER_NAMES_TTL_MS = 60 * 60 * 1000;
let userNamesCache = { map: new Map(), at: 0 };

async function getUserNamesMap(force = false) {
  if (!db) return new Map();
  const now = Date.now();
  if (!force && userNamesCache.at && now - userNamesCache.at < USER_NAMES_TTL_MS) {
    return userNamesCache.map;
  }
  try {
    const snap = await db.collection("users").get();
    const map = new Map();
    snap.forEach((doc) => {
      const u = doc.data() || {};
      map.set(doc.id, String(u.username || "ユーザー"));
    });
    userNamesCache = { map, at: Date.now() };
    return map;
  } catch (err) {
    console.warn("[UserName] fetch failed:", err.message);
    return userNamesCache.map || new Map();
  }
}

function invalidateUserNamesCache() {
  userNamesCache = { map: new Map(), at: 0 };
}

function setCachedUserName(uid, username) {
  if (!uid || !username) return;
  if (!userNamesCache.map) userNamesCache.map = new Map();
  if (!userNamesCache.at) userNamesCache.at = Date.now();
  userNamesCache.map.set(uid, String(username));
}

// ====================================================
// 🗂 チャット一覧の共有インデックス
//   ・以前は /api/chats のたびに「自分が入っているチャット」をFirestoreから
//   　読み直し、さらに all_members / keep / ai の3ドキュメントも読んでいた。
//   　7.5秒ごとのポーリング×利用者数で1時間に数千読み取りになり、
//   　無料枠（1日5万読み取り）を数時間で使い切っていた。
//   ・いまはチャット全体（数十件）を60秒ごとに1回だけ読み、あとはメモリで
//   　ユーザーごとの一覧を組み立てる。書き込み時はその場でメモリにも反映する。
// ====================================================
// ⚠ 2026-12-01: 60秒→10分。1回の更新で全チャット（約55件）を読むため、
//    60秒だと稼働中だけで1日8千件近く消費していた。
//    発言・新規トーク・既読はこのサーバー内でいまも即時反映している（メモリ更新）。
const CHATS_INDEX_TTL_MS = 10 * 60 * 1000;
let chatsIndex = { map: new Map(), at: 0, loading: null };

function applyChatDocument(chatId, data, merge = true) {
  if (!chatId || !data) return;
  const prev = chatsIndex.map.get(chatId) || {};
  if (!merge) {
    chatsIndex.map.set(chatId, { ...data });
    return;
  }
  const next = { ...prev };
  // 丸ごと差し替える項目（部分マージだと削除したメンバーが残ってしまう）
  const REPLACE_KEYS = new Set(["members", "memberInfo", "ready", "players"]);
  for (const [k, v] of Object.entries(data)) {
    if (REPLACE_KEYS.has(k)) {
      next[k] = v;
      continue;
    }
    if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date) && prev[k] && typeof prev[k] === "object" && !Array.isArray(prev[k]) && typeof v.toMillis !== "function" && typeof v._seconds === "undefined") {
      next[k] = { ...prev[k], ...v };
    } else {
      next[k] = v;
    }
  }
  chatsIndex.map.set(chatId, next);
}

async function loadChatsIndex(force = false) {
  if (!db) return chatsIndex.map;
  const fresh = chatsIndex.at && Date.now() - chatsIndex.at < CHATS_INDEX_TTL_MS;
  if (!force && fresh) return chatsIndex.map;
  if (chatsIndex.loading) { try { await chatsIndex.loading; } catch (_) {} return chatsIndex.map; }
  chatsIndex.loading = (async () => {
    try {
      const snap = await dbRead("chats.index", () => db.collection("chats").get());
      const map = new Map();
      snap.forEach((doc) => map.set(doc.id, doc.data() || {}));
      chatsIndex.map = map;
      chatsIndex.at = Date.now();
    } catch (e) {
      console.warn("[ChatsIndex] refresh failed:", e.message);
      if (!chatsIndex.at) chatsIndex.at = Date.now();
    } finally {
      chatsIndex.loading = null;
    }
  })();
  try { await chatsIndex.loading; } catch (_) {}
  return chatsIndex.map;
}

// 個別チャットの取得（インデックス優先、未収載なら1件だけ読む）
async function getChatDocData(chatId) {
  const idx = await loadChatsIndex(false);
  if (idx.has(chatId)) return idx.get(chatId);
  if (!db) return null;
  try {
    const snap = await dbRead("chats.one", () => db.collection("chats").doc(chatId).get());
    if (snap.exists) {
      const data = snap.data() || {};
      applyChatDocument(chatId, data, false);
      return data;
    }
  } catch (_) {}
  return null;
}

async function reloadChatDocIntoIndex(chatId) {
  if (!db) return null;
  try {
    const snap = await dbRead("chats.reload", () => db.collection("chats").doc(chatId).get());
    if (snap.exists) {
      const data = snap.data() || {};
      applyChatDocument(chatId, data, false);
      return data;
    }
  } catch (_) {}
  return null;
}

// uid の現在名（退会済みなどで見つからなければ fallback）
function currentUserName(names, uid, fallback) {
  if (!names || !uid) return fallback;
  const n = names.get(uid);
  return n || fallback;
}

// memberInfo のうち「ユーザー名」だけを現在名に差し替えたコピーを返す
//   joinedAt などの他のフィールドはそのまま残す
function freshMemberInfo(memberInfo, names) {
  const src = memberInfo || {};
  if (!names || names.size === 0) return src;
  const out = {};
  for (const [uid, info] of Object.entries(src)) {
    const cur = names.get(uid);
    if (cur && (!info || info.username !== cur)) {
      out[uid] = { ...(info || {}), username: cur };
    } else {
      out[uid] = info || {};
    }
  }
  return out;
}

// メッセージ / lastMessage の senderName を現在名に差し替えたコピーを返す
//   system や ai_assistant など users にいない送信者はそのまま
function freshSenderName(obj, names) {
  if (!obj || !obj.senderUid || !names) return obj;
  const cur = names.get(obj.senderUid);
  if (!cur || cur === obj.senderName) return obj;
  return { ...obj, senderName: cur };
}

// 改名時に、参加している全チャットの memberInfo / lastMessage / announcement を
// 現在名で書き戻す（読み出し時の上書きと二重で、DB側も古い名前を残さない）
async function syncRenamedUserInChats(uid, newName) {
  if (!db || !uid || !newName) return { ok: false };
  try {
    const snap = await db.collection("chats").where("members", "array-contains", uid).get();
    if (snap.empty) return { ok: true, updated: 0 };
    const batch = db.batch();
    let updated = 0;

    for (const doc of snap.docs) {
      const data = doc.data() || {};
      const updates = {};

      const info = data.memberInfo && data.memberInfo[uid];
      if (info && info.username !== newName) {
        updates[`memberInfo.${uid}.username`] = newName;
      }
      if (data.lastMessage && data.lastMessage.senderUid === uid && data.lastMessage.senderName !== newName) {
        updates["lastMessage.senderName"] = newName;
      }
      if (data.announcement && data.announcement.senderUid === uid && data.announcement.senderName !== newName) {
        updates["announcement.senderName"] = newName;
      }

      if (Object.keys(updates).length > 0) {
        batch.update(doc.ref, updates);
        updated++;
      }
    }

    if (updated > 0) await batch.commit();
    console.log(`[Rename] synced ${updated} chats for ${uid} -> ${newName}`);
    return { ok: true, updated };
  } catch (err) {
    console.warn("[Rename] chat sync failed:", err.message);
    return { ok: false, error: err.message };
  }
}

// サーバー起動時の処理
// ⚠ 2026-11-30: 起動のたびに全チャット×全メッセージを走査する自動パージは廃止した。
//    Render無料枠は15分無通信でスリープし、起こされるたびに再起動＝その都度
//    数千件の読み取りが走っていた（クォータ枯渇の主因の一つ）。
//    ・掃除は管理者が /api/system/cleanup-messages?text=... を明示的に叩いたときだけ
//    ・ここでは全員グループの同期とユーザー名キャッシュの先読みだけを行う
setTimeout(() => {
  if (db) {
    // ⚠ 2026-12-01: 起動時に全ユーザー（約17件）と全チャット（約55件）を先読みしていたのを廃止。
    //    スリープ復帰のたびに無駄に読み取りを消費するため、必要になったときに読み込む。
    ensureAllMembersGroup().catch(() => {});
  }
}, 1500);

// メモリの掃除（キャッシュの無限肥大によるメモリ不足・再起動ループを防ぐ）
setInterval(() => {
  const now = Date.now();
  // 放置された通話（2時間超）を掃除
  for (const [chatId, call] of activeCalls.entries()) {
    if (!call || call.status === "ended" || now - (call.startedAt || 0) > 2 * 60 * 60 * 1000) {
      activeCalls.delete(chatId);
    }
  }
  // 放置されたゲームルーム（6時間超）を掃除
  for (const [roomId, room] of memoryGameRooms.entries()) {
    if (!room || now - (room.updatedAt || 0) > 6 * 60 * 60 * 1000) {
      memoryGameRooms.delete(roomId);
    }
  }
  // レート制限の記録を掃除
  for (const [ip, rec] of authRateLimits.entries()) {
    if (!rec || now > (rec.resetAt || 0) + 10 * 60 * 1000) authRateLimits.delete(ip);
  }
}, 10 * 60 * 1000);

// 手動呼び出し・確認用エンドポイント（管理者のみ）
//   text= で指定した語を含むメッセージだけを消す（引数なしでは何も消さない）
app.all("/api/system/cleanup-messages", requireLogin, async (req, res) => {
  const me = await db.collection("users").doc(req.user.uid).get().catch(() => null);
  const myData = me && me.exists ? me.data() : null;
  if (!(await isUserAdmin(req.user.uid, myData))) {
    return res.status(403).json({ error: "管理者のみ実行できます。" });
  }
  const extraWord = String((req.query && req.query.text) || (req.body && req.body.text) || "").trim();
  if (!extraWord) {
    return res.status(400).json({ error: "消す語（text=）を指定してください。（安全のため無指定では何も削除しません）" });
  }
  const result = await purgeUpdateAndTestMessages(extraWord);
  try {
    if (db) {
      const chatDoc = await db.collection("chats").doc("all_members").get();
      result.allMembersLastMessage = chatDoc.exists ? chatDoc.data().lastMessage : null;
      const mSnap = await db.collection("chats").doc("all_members").collection("messages").orderBy("createdAt", "desc").limit(10).get();
      const msgs = [];
      mSnap.forEach(m => msgs.push({ id: m.id, text: m.data().text, senderName: m.data().senderName }));
      result.allMembersMsgs = msgs;
    }
  } catch (err) {
    result.inspectError = err.message;
  }
  return res.json(result);
});

// 👑 管理者の判定
//   ・「かも」のアカウント（uid: uaqnYMGGkjbgXWMauTxcrUXUOX13）は管理者
//   ・管理画面（settings/global）の adminUids で追加できる
//   ⚠ 2026-12-01: 名前一致での判定を全廃した。以前は名前を「かも」「hato2170」に
//      するだけで誰でも管理者になれた（新規登録ONのため実際に再現できた）。
//      管理者は「uid」または Firestore のユーザー文書に明示された role/isAdmin だけ。
const KAMO_ADMIN_UID = "uaqnYMGGkjbgXWMauTxcrUXUOX13";

// 予約ユーザー名（なりすまし防止）。管理者名として使われていた名前も登録不可にする。
const RESERVED_USERNAMES = ["かも", "hato2170", "admin", "administrator", "mokori", "system", "ai_assistant"];
function isReservedUsername(name) {
  const key = normalizeUsernameKey(String(name || ""));
  if (!key) return false;
  return RESERVED_USERNAMES.some((n) => normalizeUsernameKey(n) === key);
}

async function isUserAdmin(uid, userObj) {
  if (!uid) return false;
  const settings = await getAppSettings().catch(() => DEFAULT_SETTINGS);
  const uids = [KAMO_ADMIN_UID, ...((settings && settings.adminUids) || [])].map(String);
  if (uids.includes(String(uid))) return true;
  if (db) {
    try {
      const uDoc = await dbRead("users.admin", () => db.collection("users").doc(uid).get());
      if (uDoc.exists) {
        const d = uDoc.data() || {};
        if (d.role === "admin" || d.isAdmin === true) return true;
      }
    } catch (_) {}
  }
  return false;
}

async function requireAdmin(req, res, next) {
  try {
    const uid = req.user && req.user.uid;
    if (!uid) return res.status(401).json({ error: "ログインしてください。" });
    const settings = await getAppSettings();
    if (Array.isArray(settings.bannedUids) && settings.bannedUids.includes(uid)) {
      return res.status(403).json({ error: "このアカウントは利用停止中です。", banned: true });
    }
    const ok = await isUserAdmin(uid, null);
    if (!ok) return res.status(403).json({ error: "管理者のみ使えます。" });
    req.adminUid = uid;
    next();
  } catch (e) {
    return res.status(500).json({ error: "権限の確認に失敗しました。" });
  }
}

async function checkChatAccess(chatId, uid) {
  if (!chatId || !uid) return false;
  if (chatId === "all_members") return true;
  if (!db) return false;
  try {
    const data = await getChatDocData(chatId);
    if (!data) return false;
    return Array.isArray(data.members) && data.members.includes(uid);
  } catch (e) {
    return false;
  }
}

// ----------------------------------------------------
// ⚙️ 全体設定（管理画面からリアルタイム変更・Firestoreに永続化）
//   ・新規登録ON/OFF、メンテナンス、鬼電ON/OFFなどを settings/global に保存
//   ・30秒キャッシュ＋変更時即時反映
// ----------------------------------------------------
const REGISTRATION_CLOSED_MESSAGE =
  "現在、新規登録は一時停止しています。既存アカウントでログインしてください。";

const DEFAULT_SETTINGS = {
  registrationOpen: true,
  maintenance: false,
  maintenanceMessage: "ただいまメンテナンス中です。少し待っててね。",
  callsEnabled: true,
  callFeatureEnabled: true,
  callCooldownMs: 30000,     // 発信・終了のあと、次の発信まで待つ秒数
  callMaxPer10Min: 5,        // 10分あたりの発信上限（同じトーク相手ごと）
  allMembersPostingEnabled: true,
  aiEnabled: true,
  gamesEnabled: true,
  bannedUids: [],
  // 📢 全員へのお知らせ（管理画面から設定）
  statusActive: false,
  statusMessage: "",
  statusLevel: "info", // info | warn | down
  statusUpdatedAt: 0
};
const SETTINGS_TTL_MS = 120 * 1000;
let appSettings = { data: { ...DEFAULT_SETTINGS }, at: 0 };

async function getAppSettings(force = false) {
  if (!db) return appSettings.data;
  if (!force && appSettings.at && Date.now() - appSettings.at < SETTINGS_TTL_MS) return appSettings.data;
  try {
    const snap = await dbRead("settings.get", () => db.collection("settings").doc("global").get());
    const data = snap.exists ? (snap.data() || {}) : {};
    appSettings = { data: { ...DEFAULT_SETTINGS, ...data }, at: Date.now() };
  } catch (e) {
    // DBが読めないときは最後に分かっている設定のままで動かす（止めない）
    if (!appSettings.at) appSettings.at = Date.now();
  }
  return appSettings.data;
}

async function saveAppSettings(patch) {
  const next = { ...(await getAppSettings()), ...(patch || {}) };
  appSettings = { data: next, at: Date.now() };
  if (db) {
    await dbWrite("settings.set", () => db.collection("settings").doc("global").set({
      ...patch,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true }));
  }
  return next;
}

// 新規登録の可否: 「DBの設定」を最優先。環境変数 DISABLE_REGISTRATION=true は非常用停止。
// （以前は mokori01 というホスト名だけで無条件に止めていたため、復活できなかった）
function isRegistrationDisabled(req) {
  if (String(process.env.DISABLE_REGISTRATION || "").trim().toLowerCase() === "true") {
    return true;
  }
  return appSettings.data.registrationOpen === false;
}

// 外部のステータスページ（別ホスト）からも状態を読めるようにCORSを許可する
// （公開情報だけなので * で問題ない）
function allowStatusCors(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "no-store");
}

app.options("/api/health", (req, res) => { allowStatusCors(req, res); res.status(204).end(); });
// ステータスページ用の「かわりに確認」エンドポイント
//   ブラウザから直接読めないサイト（CORS非対応のStatic Siteなど）を、
//   サーバー側から取得して状態と応答時間だけ返す。社内の既知ホストだけ許可。
const PROBE_ALLOWED_HOSTS = [
  "mokori.onrender.com", "mokori02.onrender.com", "mokori-media.onrender.com",
  "myyajuu.onrender.com", "myyajuu-media.onrender.com",
  "japan-1192.onrender.com", "china-1192-0rnf.onrender.com",
  "filterexit.onrender.com", "myyajuu-ai-worker.harumei-260329.workers.dev",
  "radiation-quiz.onrender.com", "radiation-quiz.pages.dev",
  "future-kitasato-ai-gemini.onrender.com"
];

app.get("/api/probe", async (req, res) => {
  allowStatusCors(req, res);
  let target;
  try {
    target = new URL(String(req.query.url || ""));
  } catch (_) {
    return res.status(400).json({ error: "url が不正です。" });
  }
  if (!/^https?:$/.test(target.protocol) || !PROBE_ALLOWED_HOSTS.includes(target.hostname)) {
    return res.status(403).json({ error: "このホストは確認できません。" });
  }
  const t0 = Date.now();
  try {
    const r = await fetch(target.href, {
      method: "GET",
      redirect: "follow",
      headers: { "User-Agent": "mokori-status-probe/1.0" },
      signal: AbortSignal.timeout(20000)
    });
    // 本文は基本読まずに捨てる（通信量を増やさない）。
    // ただしエラー(5xx)のときだけ、先頭だけ見て「オーナーによる一時停止」かを判定する。
    // 予備サーバー(mokori02)は普段 Suspend しているので、status.html が
    // 「故障（赤）」ではなく「予備待機・節約停止中（黄）」と出せるようにするため。
    // &json=1 のときだけ JSON の本文も返す（予備の「世代」を確かめる用・小さい /api/health のみ）。
    const wantJson = String(req.query.json || "") === "1";
    let suspended = false;
    let body = null;
    if (!r.ok && r.status >= 500) {
      try {
        const text = await r.text();
        suspended = /suspend/i.test(String(text || "").slice(0, 2000));
      } catch (_) {}
    } else if (wantJson) {
      try {
        const ct = r.headers.get("content-type") || "";
        if (ct.includes("application/json")) body = await r.json();
        else { try { await r.arrayBuffer(); } catch (_) {} }
      } catch (_) {}
    } else {
      try { await r.arrayBuffer(); } catch (_) {}
    }
    return res.json({ ok: r.ok, status: r.status, ms: Date.now() - t0, suspended, body });
  } catch (e) {
    return res.json({ ok: false, status: 0, ms: Date.now() - t0, error: String(e.name || e.message || "error") });
  }
});



app.get("/api/health", (req, res) => {
  allowStatusCors(req, res);
  res.json({
    ok: true,
    app: "mokori",
    stability: 2, // 予備サーバー選びに使う世代番号（この版同士なら互換）
    // どのコミットが動いているか（デプロイ確認用。Renderが自動で入れる短縮SHA）
    build: String(process.env.RENDER_GIT_COMMIT || "").slice(0, 7),
    firebaseConfigured: Boolean(db && auth),
    // ☁️ 重い通信の逃がし先（未設定なら null）
    mediaOffload: MEDIA_OFFLOAD_BASE || null,
    registrationOpen: !isRegistrationDisabled(req),
    maintenance: appSettings.data.maintenance === true,
    dbOk: dbHealth.ok,
    dbDegraded: isDbDegraded(),
    dbReason: dbHealth.reason || "",
    // 1日上限に達したときの日本語の案内（画面に出す用）
    dbMessage: (d1 && d1.isActive())
      ? "1日の読み取り上限（5万回）に達したため、予備のデータベース（D1）で自動運転中です。メッセージはそのまま送れます。"
      : (dbHealth.reason === "quota"
        ? "1日の読み取り上限（5万回）に達しました。D1の予備データで自動運転中です。"
        : (dbHealth.reason ? "データベースが混み合っています。少し待つと自動で戻ります。" : "")),
    // ☁️ D1ミラー（Cloudflare D1）の状態
    ...(d1 ? d1.status() : { d1Configured: false, d1FallbackActive: false }),
    uptimeSec: Math.round((Date.now() - dbHealth.startedAt) / 1000),
    counters: dbHealth.counters,
    // 📊 読み取りを多く使っている処理（上位10件・再起動でリセット）
    readLabels: Object.entries(dbHealth.counters.readLabels || {})
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .reduce((acc, [k, v]) => { acc[k] = v; return acc; }, {}),
    // 📊 訪問者カウンター（今見てる人数・累計・今日）
    stats: statsCounter.status(),
    serverTime: new Date().toISOString()
  });
});

// フロント側が新規登録の可否・メンテ状態を知るための設定（ログイン前でも読める）
app.get("/api/config", async (req, res) => {
  allowStatusCors(req, res);
  const settings = await getAppSettings();
  const registrationDisabled = isRegistrationDisabled(req);
  res.json({
    ok: true,
    app: "mokori",
    registrationOpen: !registrationDisabled,
    registrationMessage: registrationDisabled ? REGISTRATION_CLOSED_MESSAGE : "",
    maintenance: settings.maintenance === true,
    maintenanceMessage: settings.maintenance ? settings.maintenanceMessage : "",
    callsEnabled: settings.callsEnabled !== false,
    dbDegraded: isDbDegraded(),
    // ☁️ 1日上限時でもD1の予備データで動いていることを画面に知らせる
    d1FallbackActive: Boolean(d1 && d1.isActive()),
    quotaMessage: (d1 && d1.isActive())
      ? "今は1日の読み取り上限（5万回）のため、予備のデータベース（D1）で動いています。メッセージはそのまま送れます。"
      : "",
    // 📢 全員へのお知らせ（画面のバナーに出す）
    statusActive: settings.statusActive === true,
    statusMessage: settings.statusActive ? String(settings.statusMessage || "") : "",
    statusLevel: settings.statusLevel || "info",
    statusUpdatedAt: settings.statusUpdatedAt || 0,
    serverTime: new Date().toISOString()
  });
});

// ☀️ 天気中継（Open-Meteo をサーバー側で取得して返す）
//   旧Android端末（dtab d-02H など）は api.open-meteo.com への直接HTTPSが
//   証明書/通信の都合で失敗することがあるため、自ドメイン経由で読めるようにする。
//   公開情報だけなので CORS は * 、10分キャッシュ付き。
let weatherRelayCache = { key: "", at: 0, data: null };
app.get("/api/weather", async (req, res) => {
  allowStatusCors(req, res);
  const lat = Number(req.query.lat || 35.33);
  const lon = Number(req.query.lon || 139.40);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return res.status(400).json({ error: "bad_coordinates" });
  }
  const key = lat.toFixed(2) + "," + lon.toFixed(2);
  const now = Date.now();
  if (weatherRelayCache.data && weatherRelayCache.key === key && now - weatherRelayCache.at < 10 * 60 * 1000) {
    return res.json(weatherRelayCache.data);
  }
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(lat)}&longitude=${encodeURIComponent(lon)}&current=temperature_2m,weather_code&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=Asia%2FTokyo`;
    const upstream = await fetch(url, { signal: AbortSignal.timeout(6000) });
    if (!upstream.ok) {
      if (weatherRelayCache.data && weatherRelayCache.key === key) return res.json(weatherRelayCache.data);
      return res.status(502).json({ error: "weather_upstream_" + upstream.status });
    }
    const data = await upstream.json();
    weatherRelayCache = { key, at: now, data };
    return res.json(data);
  } catch (err) {
    if (weatherRelayCache.data && weatherRelayCache.key === key) return res.json(weatherRelayCache.data);
    return res.status(502).json({ error: "weather_fetch_failed" });
  }
});
app.options("/api/weather", (req, res) => { allowStatusCors(req, res); res.status(204).end(); });

// ====================================================
// 📊 訪問者カウンター（公開・ログイン不要）
//   ログイン前の index.html でも「今見てる人／累計／今日」を出したいので、
//   この2つだけは認証を掛けない。代わりに軽い防御を入れる：
//     ・visitorId の形チェック（英数-_ の6〜64文字）
//     ・IPごとの回数制限（ハートビート20秒 + 画面移動を十分に許す範囲）
//     ・数字はサーバー側でしか増やさない（クライアントから任意の値を送れない）
// ====================================================
function allowStatsCors(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "no-store");
}

// IPごとの簡易レート制限（メモリ1分窓）
const statsRateBuckets = new Map();
function statsRateLimit(req, res, limitPerMinute) {
  const ip = String(req.ip || (req.headers["x-forwarded-for"] || "") || "unknown").split(",")[0].trim();
  const t = Date.now();
  let bucket = statsRateBuckets.get(ip);
  if (!bucket || t - bucket.at > 60000) {
    bucket = { at: t, n: 0 };
    statsRateBuckets.set(ip, bucket);
  }
  bucket.n += 1;
  if (statsRateBuckets.size > 5000) statsRateBuckets.clear(); // メモリ保護
  if (bucket.n > limitPerMinute) {
    res.setHeader("Retry-After", "30");
    res.status(429).json({ ok: false, error: "リクエストが多すぎます。少し待ってからもう一度試してね。" });
    return false;
  }
  return true;
}

function statsVisitorIdFrom(req) {
  const fromBody = req.body && typeof req.body.visitorId === "string" ? req.body.visitorId : "";
  const fromQuery = typeof req.query.visitorId === "string" ? req.query.visitorId : "";
  const fromQueryId = typeof req.query.id === "string" ? req.query.id : "";
  return String(fromBody || fromQuery || fromQueryId || "").trim();
}

function statsPayload(snap) {
  return {
    ok: true,
    onlineCount: snap.onlineCount,
    totalVisits: snap.totalVisits,
    todayVisits: snap.todayVisits,
    date: snap.date
  };
}

app.options(["/api/stats/presence", "/api/stats/leave"], (req, res) => {
  allowStatsCors(req, res);
  res.status(204).end();
});

// いまの数字を読むだけ（画面を開いた直後の表示用）
//   ・学校など1つの回線（NAT）をクラス全員で共有すると、同じIPで何十タブ分の
//     ハートビートが来る。正当な利用を切らないように、IPごとの上限は大きめ（600回/分）。
app.get("/api/stats/presence", (req, res) => {
  allowStatsCors(req, res);
  if (!statsRateLimit(req, res, 600)) return;
  return res.json(statsPayload(statsCounter.snapshot()));
});

// ハートビート＆訪問（visit:true のときだけ累計・今日に加算）
app.post("/api/stats/presence", (req, res) => {
  allowStatsCors(req, res);
  if (!statsRateLimit(req, res, 600)) return;
  const visitorId = statsVisitorIdFrom(req);
  if (!isValidStatsVisitorId(visitorId)) {
    return res.status(400).json({ ok: false, error: "visitorId が不正です。" });
  }
  const visit = Boolean(req.body && req.body.visit === true);
  const snap = statsCounter.touch(visitorId, visit);
  return res.json(statsPayload(snap));
});

// ページを離れたとき（navigator.sendBeacon など）に、その人をすぐ外す
//   sendBeacon は text/plain しか送れないことがあるため、?id= での受け取りも許可する。
app.post("/api/stats/leave", (req, res) => {
  allowStatsCors(req, res);
  if (!statsRateLimit(req, res, 600)) return;
  const visitorId = statsVisitorIdFrom(req);
  if (!isValidStatsVisitorId(visitorId)) {
    return res.status(400).json({ ok: false, error: "visitorId が不正です。" });
  }
  return res.json(statsPayload(statsCounter.leave(visitorId)));
});

// 📢 緊急お知らせのフェイルオーバー
//   mokori01 が落ちているあいだもお知らせを出せるように、mokori-admin が同じ内容を持っている。
//   このページ（とアプリ）は同じドメインの /api/notice を読むだけでよい（CORSエラーを出さないため）。
const ADMIN_NOTICE_BASE = (process.env.MOKORI_ADMIN_BASE || "https://mokori-admin-h35s.onrender.com").replace(/\/+$/, "");
let adminNoticeCache = { at: 0, data: null };
app.options("/api/notice", (req, res) => { allowStatusCors(req, res); res.status(204).end(); });
app.get("/api/notice", async (req, res) => {
  allowStatusCors(req, res);
  res.setHeader("Cache-Control", "no-store");
  if (adminNoticeCache.data && Date.now() - adminNoticeCache.at < 15000) {
    return res.json(adminNoticeCache.data);
  }
  let out;
  try {
    const r = await fetch(ADMIN_NOTICE_BASE + "/api/notice", {
      cache: "no-store",
      headers: { "User-Agent": "mokori-notice-failover/1.0" },
      signal: AbortSignal.timeout(2500)
    });
    const j = await r.json();
    out = {
      ok: true,
      active: j.active === true,
      level: j.level || "info",
      message: String(j.message || ""),
      updatedAt: j.updatedAt || null,
      source: "mokori-admin"
    };
  } catch (e) {
    out = { ok: false, active: false, level: "info", message: "", updatedAt: null, source: "mokori-admin", note: "mokori-admin にまだ届きません" };
  }
  adminNoticeCache = { at: Date.now(), data: out };
  return res.json(out);
});

// 🌐 予備サーバーの案内（クライアントの自動切り替え用）
//    環境変数 MOKORI_MIRRORS に「https://mokori02.onrender.com,https://xxx」のように
//    カンマ区切りで予備サーバーを書いておくと、アプリが自動で切り替える。
app.get("/api/instances", async (req, res) => {
  allowStatusCors(req, res);
  const fromEnv = String(process.env.MOKORI_MIRRORS || "")
    .split(",")
    .map((u) => u.trim().replace(/\/+$/, ""))
    .filter((u) => /^https?:\/\//.test(u));
  let fromSettings = [];
  try {
    const st = await getAppSettings();
    fromSettings = Array.isArray(st.mirrors) ? st.mirrors.map((u) => String(u).replace(/\/+$/, "")) : [];
  } catch (_) {}
  const mirrors = [...new Set([...fromEnv, ...fromSettings])];
  res.json({
    ok: true,
    self: "mokori",
    stability: 2,
    mirrors,
    primary: String(process.env.MOKORI_PRIMARY || "").trim() || null,
    serverTime: Date.now()
  });
});

// ----------------------------------------------------
// ☁️ D1ミラー（予備データベース）管理
//   ・普段はFirestoreの写しをD1に置いておき、1日5万読み取りの上限に
//   　達したら自動でD1に切り替える。ここはその状態確認・手動切替・
//   　初期同期(バックフィル)の窓口。
// ----------------------------------------------------
app.get("/api/admin/d1", requireLogin, requireAdmin, (req, res) => {
  if (!d1) return res.json({ ok: false, error: "D1ミラーは未設定です（D1_MIRROR_URL / D1_MIRROR_SECRET）。" });
  res.json({ ok: true, ...d1.status(), mirrorUrl: process.env.D1_MIRROR_URL || "" });
});

app.post("/api/admin/d1/backfill", requireLogin, requireAdmin, async (req, res) => {
  if (!d1) return res.status(503).json({ ok: false, error: "D1ミラーは未設定です。" });
  try {
    const result = await d1.backfill({
      messages: req.body && req.body.messages !== false,
      maxMessagesPerChat: Math.min(3000, Number((req.body && req.body.maxMessagesPerChat) || 1000))
    });
    return res.json(result);
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

app.post("/api/admin/d1/flush", requireLogin, requireAdmin, async (req, res) => {
  if (!d1) return res.status(503).json({ ok: false, error: "D1ミラーは未設定です。" });
  try {
    const result = await d1.flushPending();
    return res.json({ ok: true, ...result });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// 疑似的にD1モードへ入る／戻す（動作確認用。管理者のみ）
app.post("/api/admin/d1/simulate", requireLogin, requireAdmin, async (req, res) => {
  if (!d1) return res.status(503).json({ ok: false, error: "D1ミラーは未設定です。" });
  const body = req.body || {};
  if (body.off === true) {
    d1.force(0);
    d1.deactivate("manual");
    return res.json({ ok: true, mode: "normal", ...d1.status() });
  }
  const seconds = Math.min(3600, Math.max(30, Number(body.seconds) || 300));
  d1.force(seconds);
  return res.json({ ok: true, mode: "d1", seconds, ...d1.status() });
});

// 🩺 D1フォールバックの自己診断
//   ・管理者ログインなしで Render の外から叩けるよう、D1_MIRROR_SECRET を
//   　ヘッダー（x-d1-key）で求める。返すのは件数などの集計だけで、個人情報は含めない。
app.post("/api/d1/selftest", async (req, res) => {
  const expected = String(process.env.D1_MIRROR_SECRET || "");
  const got = String(req.headers["x-d1-key"] || "");
  if (!expected || got.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected))) {
    return res.status(403).json({ ok: false, error: "forbidden" });
  }
  if (!d1) return res.status(503).json({ ok: false, error: "D1ミラーは未設定です。" });

  const out = { ok: true, mode: d1.isActive() ? "d1" : "firestore", checks: {} };
  const forceSeconds = Math.min(3600, Math.max(10, Number((req.body && req.body.seconds) || 120)));
  const force = !(req.body && req.body.force === false);

  try {
    out.checks.worker = await d1.workerHealth();
    out.checks.state = d1.status();

    // 初回の一括複製（バックフィル）をここから走らせることもできる
    if (req.body && req.body.backfill === true) {
      out.checks.backfill = await d1.backfill({ messages: req.body.messages !== false });
      out.checks.workerAfterBackfill = await d1.workerHealth();
    }

    // Firestore 側の件数（管理者以外には出さない集計のみ）
    try {
      const usersSnap = await d1.rawDb.collection("users").get();
      out.checks.firestoreUsers = usersSnap.size;
      const chatsSnap = await d1.rawDb.collection("chats").get();
      out.checks.firestoreChats = chatsSnap.size;
    } catch (e) {
      out.checks.firestoreError = String(e.message || e).slice(0, 160);
    }

    if (force) d1.force(forceSeconds);
    out.checks.forcedFor = force ? forceSeconds : 0;

    const t0 = Date.now();
    const usersD1 = await db.collection("users").limit(50).get();
    out.checks.d1Users = usersD1.size;
    out.checks.d1UsersMs = Date.now() - t0;

    const t1 = Date.now();
    const chatsD1 = await db.collection("chats").get();
    out.checks.d1Chats = chatsD1.size;
    out.checks.d1ChatsMs = Date.now() - t1;

    const sampleChat = chatsD1.docs.find((d) => d.id === "all_members") || chatsD1.docs[0];
    if (sampleChat) {
      const t2 = Date.now();
      const msgs = await db.collection("chats").doc(sampleChat.id).collection("messages")
        .orderBy("createdAt", "desc").limit(20).get();
      out.checks.d1Messages = msgs.size;
      out.checks.d1MessagesMs = Date.now() - t2;
      const firstMsg = msgs.docs[0] ? (msgs.docs[0].data() || {}) : {};
      out.checks.messageCreatedAtOk = Boolean(firstMsg.createdAt && typeof firstMsg.createdAt.toMillis === "function");
      out.checks.sampleChatHasMembers = Array.isArray((sampleChat.data() || {}).members);
      out.checks.sampleChatLastMessage = Boolean((sampleChat.data() || {}).lastMessage);
    }

    // 書き込み→読み直し→削除（アプリのデータに触れない selftest_docs で行う）
    const testId = "selftest_" + Date.now();
    const testPath = db.collection("selftest_docs").doc(testId);
    await testPath.set({ note: "d1 selftest", at: admin.firestore.FieldValue.serverTimestamp(), n: 1 });
    const readBack = await testPath.get();
    out.checks.writeReadBack = Boolean(readBack.exists && readBack.data() && readBack.data().note === "d1 selftest");
    out.checks.writeReadBackHasTimestamp = Boolean(readBack.exists && readBack.data().at && typeof readBack.data().at.toMillis === "function");
    await testPath.delete();
    const afterDelete = await testPath.get();
    out.checks.deleteWorks = !afterDelete.exists;

    if (!force && d1.isActive()) {
      // 何もしない（すでにD1モード）
    }
    out.checks.final = d1.status();
    return res.json(out);
  } catch (e) {
    out.ok = false;
    out.error = String(e.message || e).slice(0, 300);
    out.checks.final = d1.status();
    return res.status(500).json(out);
  }
});

// 🧹 使い捨てテストアカウントの後片付け（D1_MIRROR_SECRET を知っている人だけ）
//   ・検証のために作ったアカウントを、ユーザー名だけで完全に消す。
//   ・消すのは「そのアカウントの情報・ログイン情報・専用ルーム」だけで、
//   　みんなのトークやメッセージには触れない。
app.post("/api/d1/cleanup-user", async (req, res) => {
  const expected = String(process.env.D1_MIRROR_SECRET || "");
  const got = String(req.headers["x-d1-key"] || "");
  if (!expected || got.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected))) {
    return res.status(403).json({ ok: false, error: "forbidden" });
  }
  if (!db || !auth) return res.status(503).json({ ok: false, error: "firebase not ready" });
  const username = String((req.body && req.body.username) || "").trim();
  if (!username) return res.status(400).json({ ok: false, error: "username required" });
  // 検証用の名前（d1test / d1chk / d1e2e / test〜）だけを対象にする（本物のアカウントを触れない）
  if (!/^(d1test|d1chk|d1e2e|test[a-z0-9])/i.test(username)) {
    return res.status(403).json({ ok: false, error: "テスト用の名前（d1test... / d1chk... / test...）だけ削除できます。" });
  }
  const out = { ok: true, username, steps: [] };
  try {
    const key = normalizeUsernameKey(username);
    let uid = null;
    for (const k of [String(username).toLowerCase(), key]) {
      const snap = await db.collection("usernames").doc(k).get().catch(() => null);
      if (snap && snap.exists && snap.data().uid) { uid = snap.data().uid; break; }
    }
    if (!uid) {
      const q = await db.collection("users").where("username", "==", username).limit(1).get().catch(() => null);
      if (q && !q.empty) uid = q.docs[0].id;
    }
    if (!uid) return res.status(404).json({ ok: false, error: "user not found", username });
    out.uid = uid;

    for (const id of [`keep_${uid}`, `ai_${uid}`]) {
      try {
        const msgs = await db.collection("chats").doc(id).collection("messages").limit(300).get();
        const batch = db.batch();
        msgs.forEach((m) => batch.delete(m.ref));
        batch.delete(db.collection("chats").doc(id));
        await batch.commit();
        out.steps.push("deleted chat " + id);
      } catch (_) {}
    }
    try {
      const allRef = db.collection("chats").doc("all_members");
      const allSnap = await allRef.get();
      if (allSnap.exists) {
        const data = allSnap.data() || {};
        const members = (data.members || []).filter((u) => u !== uid);
        const memberInfo = { ...(data.memberInfo || {}) };
        delete memberInfo[uid];
        await allRef.update({ members, memberInfo });
        out.steps.push("removed from all_members");
      }
    } catch (_) {}
    for (const k of [String(username).toLowerCase(), key]) {
      await db.collection("usernames").doc(k).delete().catch(() => {});
    }
    await db.collection("users").doc(uid).delete().catch(() => {});
    out.steps.push("deleted user doc + usernames");
    await auth.deleteUser(uid).catch((e) => { out.steps.push("auth delete: " + e.message); });
    out.steps.push("auth deleteUser done");
    return res.json(out);
  } catch (e) {
    out.ok = false;
    out.error = String(e.message || e);
    return res.status(500).json(out);
  }
});

// ----------------------------------------------------
// 認証: 登録・ログイン
// ----------------------------------------------------
app.post("/api/register", async (req, res) => {
  // 一時停止中は、レート制限やFirebase設定より先に必ず 403 で断る
  if (isRegistrationDisabled(req)) {
    return res.status(403).json({
      error: REGISTRATION_CLOSED_MESSAGE,
      registrationDisabled: true
    });
  }

  if (!checkAuthRateLimit(req, res)) return;
  if (!db || !auth) {
    return res.status(503).json({
      error: "Firebaseの設定がまだ完了していません。"
    });
  }

  const username = String(req.body.username || "").trim().normalize("NFKC");
  const password = String(req.body.password || "");

  if (!/^[\p{L}\p{N}_-]{2,20}$/u.test(username)) {
    return res.status(400).json({
      error: "ユーザー名は2〜20文字で入力してください。"
    });
  }

  // 管理者名・システム名のなりすまし防止（予約名）
  if (isReservedUsername(username)) {
    return res.status(400).json({
      error: "このユーザー名は使えません。別の名前にしてください。"
    });
  }

  if (password.length < 8 || password.length > 128) {
    return res.status(400).json({
      error: "パスワードは8〜128文字にしてください。"
    });
  }

  const usernameKey = normalizeUsernameKey(username);
  const usernameRef = db.collection("usernames").doc(usernameKey);

  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const userRecord = await auth.createUser({
      displayName: username
    });

    try {
      await db.runTransaction(async (transaction) => {
        const existing = await transaction.get(usernameRef);

        if (existing.exists) {
          throw new Error("USERNAME_TAKEN");
        }

        transaction.set(usernameRef, {
          uid: userRecord.uid,
          createdAt: admin.firestore.FieldValue.serverTimestamp()
        });
      });
    } catch (error) {
      await auth.deleteUser(userRecord.uid).catch(() => {});
      if (error.message === "USERNAME_TAKEN") {
        return res.status(409).json({
          error: "このユーザー名はすでに使われています。"
        });
      }
      throw error;
    }

    await db.collection("users").doc(userRecord.uid).set({
      username,
      passwordHash,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    // 新規登録した人も「もこり全員グループ」に入れる
    await ensureAllMembersGroup().catch(() => {});
    invalidateUserNamesCache();
    setCachedUserName(userRecord.uid, username);
    // 全員グループの一覧をメモリ上でも即時更新（次のポーリングで自分が入っている状態に）
    try {
      const all = chatsIndex.map.get("all_members");
      if (all) {
        const members = Array.isArray(all.members) ? all.members.slice() : [];
        if (!members.includes(userRecord.uid)) members.push(userRecord.uid);
        applyChatDocument("all_members", {
          members,
          memberInfo: { ...(all.memberInfo || {}), [userRecord.uid]: { username } }
        });
      }
    } catch (_) {}

    const token = await auth.createCustomToken(userRecord.uid);
    res.status(201).json({ token, username, session: issueSession(userRecord.uid, username) });
  } catch (error) {
    console.error("Registration failed:", error.message);
    res.status(500).json({
      error: "登録に失敗しました。設定を確認してください。"
    });
  }
});

app.post("/api/login", async (req, res) => {
  if (!checkAuthRateLimit(req, res)) return;
  if (!db || !auth) {
    return res.status(503).json({
      error: "Firebaseの設定がまだ完了していません。"
    });
  }

  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");

  if (!username || !password) {
    return res.status(400).json({
      error: "ユーザー名とパスワードを入力してください。"
    });
  }

  // Firestore の予約済みドキュメントID（__xxx__ や . / ..）は読み取り自体が例外になるため、
  // ログイン失敗（401）として扱う（以前は 500「ログインに失敗しました」になっていた）
  const exactKey = username.toLowerCase();
  const normalizedKey = normalizeUsernameKey(username);
  if (isReservedUsernameKey(exactKey) || isReservedUsernameKey(normalizedKey)) {
    return res.status(401).json({
      error: "ユーザー名またはパスワードが違います。"
    });
  }

  try {
    // 完全一致 → 全角/半角・大文字小文字を揃えた名前の順で探す
    // （Firestoreの一時的な詰まりで落ちないよう、1回だけやり直す）
    let usernameDoc;
    try {
      usernameDoc = await findUsernameDoc(username);
    } catch (firstErr) {
      await new Promise((r) => setTimeout(r, 600));
      usernameDoc = await findUsernameDoc(username);
    }

    if (!usernameDoc.exists) {
      console.log(`[Login] username not found: ${normalizedKey}`);
      return res.status(401).json({
        error: "このユーザー名は登録されていません。名前（ID）を変更した場合は、新しいユーザー名でログインしてください。"
      });
    }

    // usernames 索引のドキュメントでも users ドキュメントでも受け付ける
    const isUserDoc = usernameDoc.ref && usernameDoc.ref.parent && usernameDoc.ref.parent.id === "users";
    const uid = isUserDoc ? usernameDoc.id : usernameDoc.data().uid;
    if (!uid) {
      return res.status(401).json({
        error: "このユーザー名は登録されていません。名前（ID）を変更した場合は、新しいユーザー名でログインしてください。"
      });
    }
    const userDoc = isUserDoc ? usernameDoc : await db.collection("users").doc(uid).get();

    if (!userDoc.exists) {
      return res.status(401).json({
        error: "このユーザー名は登録されていません。名前（ID）を変更した場合は、新しいユーザー名でログインしてください。"
      });
    }

    const userData = userDoc.data() || {};
    if (!userData.passwordHash) {
      return res.status(401).json({
        error: "パスワードが違います。"
      });
    }

    const valid = await passwordMatches(password, userData.passwordHash);

    if (!valid) {
      console.log(`[Login] password mismatch: ${normalizedKey}`);
      return res.status(401).json({
        error: "パスワードが違います。全角/半角・大文字小文字の入力にご注意ください。"
      });
    }

    const loginName = userData.username || username;
    // Firebase Auth 側の記録だけ欠けているアカウントは自動修復してからトークンを発行する
    // （Firestoreにパスワード照合済みの情報があるので本人確認は済んでいる）
    let token;
    try {
      token = await auth.createCustomToken(uid, { username: loginName });
    } catch (authErr) {
      const code = String((authErr && (authErr.code || authErr.message)) || "");
      if (/user-not-found|USER_NOT_FOUND/i.test(code)) {
        console.warn("[Login] Firebase Auth record missing, repairing:", uid);
        await auth.createUser({ uid, displayName: loginName }).catch(() => {});
        token = await auth.createCustomToken(uid, { username: loginName });
      } else {
        throw authErr;
      }
    }
    setCachedUserName(uid, loginName);
    res.json({
      token,
      username: loginName,
      session: issueSession(uid, loginName),
      banned: userData.banned === true
    });
  } catch (error) {
    const detail = String((error && (error.code || error.message)) || "");
    console.error("Login failed:", detail);
    noteDbFailure(error, "login");
    res.status(500).json({
      error: "ログインに失敗しました。" + (detail ? "（" + detail.slice(0, 80) + "）" : ""),
      reason: detail.slice(0, 120),
      retryable: true
    });
  }
});

// ----------------------------------------------------
// 🔁 セッション復帰（IDトークンが切れた・サーバーが再起動した・DBが混雑した時）
//   端末に残した署名つきセッションから、Firebase のログイントークンを発行し直す。
//   （bcrypt のパスワード照合も Firestore 読み取りも不要 → クォータ枯渇時でもログイン維持）
// ----------------------------------------------------
app.post("/api/session/refresh", async (req, res) => {
  if (!auth) {
    return res.status(503).json({ error: "認証サービスが利用できません。" });
  }
  const verified = verifySession(req.body && req.body.session);
  if (!verified) {
    return res.status(401).json({ error: "セッションの有効期限が切れました。もう一度ログインしてください。" });
  }

  // 停止（BAN）されていないかは、DBが読めるときだけ確認する（読めなくても止めない）
  let banned = false;
  let username = verified.username || "";
  const settings = await getAppSettings();
  if (Array.isArray(settings.bannedUids) && settings.bannedUids.includes(verified.uid)) banned = true;
  if (db && !isDbDegraded()) {
    try {
      const snap = await dbRead("session.user", () => db.collection("users").doc(verified.uid).get());
      if (!snap.exists) {
        // 退会・削除済みのアカウントは復帰させない（記録が消えている＝本人確認できない）
        return res.status(401).json({ error: "このアカウントは見つかりません。もう一度ログインしてください。" });
      }
      const d = snap.data() || {};
      if (d.banned === true) banned = true;
      if (d.username) username = d.username;
    } catch (_) {}
  }
  if (banned) {
    return res.status(403).json({ error: "このアカウントは利用停止中です。", banned: true });
  }

  try {
    const token = await auth.createCustomToken(verified.uid);
    return res.json({ ok: true, token, username, session: issueSession(verified.uid, username) });
  } catch (e) {
    noteDbFailure(e, "session.refresh");
    return res.status(500).json({ error: "セッションの復帰に失敗しました。" });
  }
});

// ----------------------------------------------------
// 友達機能: 検索・申請・承認・一覧
// ----------------------------------------------------
app.get("/api/users/search", requireLogin, async (req, res) => {
  try {
    const username = String(req.query.username || "").trim();

    if (!username || username.length > 20) {
      return res.status(400).json({
        error: "ユーザー名を入力してください。"
      });
    }

    const usernameDoc = await findUsernameDoc(username);

    if (!usernameDoc.exists) {
      return res.status(404).json({
        error: "ユーザーが見つかりませんでした。"
      });
    }

    const uid = uidFromUsernameDoc(usernameDoc);

    if (!uid) {
      return res.status(404).json({
        error: "ユーザーが見つかりませんでした。"
      });
    }

    if (uid === req.user.uid) {
      return res.status(400).json({
        error: "自分自身は検索結果にできません。"
      });
    }

    const userDoc = await db.collection("users").doc(uid).get();

    if (!userDoc.exists) {
      return res.status(404).json({
        error: "ユーザー情報が見つかりませんでした。"
      });
    }

    return res.json({
      user: {
        uid,
        username: userDoc.data().username
      }
    });
  } catch (error) {
    console.error("ユーザー検索エラー:", error);
    return res.status(500).json({
      error: "ユーザー検索に失敗しました。"
    });
  }
});

app.post("/api/friends/request", requireLogin, async (req, res) => {
  try {
    const myUid = req.user.uid;
    let targetUid = req.body.targetUid ? String(req.body.targetUid).trim() : null;
    let username = req.body.username ? String(req.body.username).trim() : "";

    if (!targetUid && !username) {
      return res.status(400).json({
        error: "申請する相手のユーザー名またはIDを指定してください。"
      });
    }

    if (targetUid) {
      const targetUserDoc = await db.collection("users").doc(targetUid).get();
      if (!targetUserDoc.exists) {
        return res.status(404).json({ error: "そのユーザーは見つかりませんでした。" });
      }
      username = targetUserDoc.data().username || "ユーザー";
    } else {
      if (username.length > 20) {
        return res.status(400).json({ error: "ユーザー名は20文字以内で入力してください。" });
      }
      const targetDoc = await findUsernameDoc(username);
      if (!targetDoc.exists) {
        return res.status(404).json({ error: "そのユーザーは見つかりませんでした。" });
      }
      targetUid = uidFromUsernameDoc(targetDoc);
      if (!targetUid) {
        return res.status(404).json({ error: "そのユーザーは見つかりませんでした。" });
      }
    }

    if (targetUid === myUid) {
      return res.status(400).json({
        error: "自分に友達申請は送れません。"
      });
    }

    const requestId = `${myUid}_${targetUid}`;
    const requestRef = db.collection("friendRequests").doc(requestId);

    const existing = await requestRef.get();

    if (existing.exists) {
      const status = existing.data().status;

      if (status === "pending") {
        return res.status(409).json({
          error: "すでに友達申請を送っています。"
        });
      }

      if (status === "accepted") {
        return res.status(409).json({
          error: "すでに友達です。"
        });
      }
    }

    await requestRef.set({
      fromUid: myUid,
      toUid: targetUid,
      status: "pending",
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    return res.json({
      ok: true,
      message: "友達申請を送信しました。"
    });
  } catch (error) {
    console.error("友達申請エラー:", error);
    return res.status(500).json({
      error: "友達申請に失敗しました。"
    });
  }
});

app.post("/api/friends/accept", requireLogin, async (req, res) => {
  try {
    const requestId = String(req.body.requestId || "").trim();

    if (!requestId || requestId.length > 200) {
      return res.status(400).json({
        error: "友達申請を指定してください。"
      });
    }

    const requestRef = db.collection("friendRequests").doc(requestId);

    const result = await db.runTransaction(async (transaction) => {
      const requestDoc = await transaction.get(requestRef);

      if (!requestDoc.exists) {
        return { status: "not_found" };
      }

      const request = requestDoc.data();

      if (request.toUid !== req.user.uid) {
        return { status: "forbidden" };
      }

      if (request.status === "accepted") {
        return { status: "already_accepted" };
      }

      if (request.status !== "pending") {
        return { status: "invalid" };
      }

      const fromUid = request.fromUid;
      const toUid = request.toUid;

      if (!fromUid || fromUid === toUid) {
        return { status: "invalid" };
      }

      const timestamp = admin.firestore.FieldValue.serverTimestamp();

      const fromFriendRef = db
        .collection("friendships")
        .doc(fromUid)
        .collection("friends")
        .doc(toUid);

      const toFriendRef = db
        .collection("friendships")
        .doc(toUid)
        .collection("friends")
        .doc(fromUid);

      transaction.update(requestRef, {
        status: "accepted",
        acceptedAt: timestamp
      });

      transaction.set(fromFriendRef, {
        uid: toUid,
        createdAt: timestamp
      });

      transaction.set(toFriendRef, {
        uid: fromUid,
        createdAt: timestamp
      });

      return { status: "accepted" };
    });

    if (result.status === "not_found") {
      return res.status(404).json({
        error: "友達申請が見つかりません。"
      });
    }

    if (result.status === "forbidden") {
      return res.status(403).json({
        error: "自分宛ての申請だけ承認できます。"
      });
    }

    if (result.status === "already_accepted") {
      return res.json({
        ok: true,
        message: "この申請はすでに承認済みです。"
      });
    }

    if (result.status !== "accepted") {
      return res.status(409).json({
        error: "この申請は承認できません。"
      });
    }

    return res.json({
      ok: true,
      message: "友達申請を承認しました！"
    });
  } catch (error) {
    console.error("友達申請の承認エラー:", error);
    return res.status(500).json({
      error: "友達申請の承認に失敗しました。"
    });
  }
});

app.get("/api/friends/requests", requireLogin, async (req, res) => {
  try {
    const snapshot = await db
      .collection("friendRequests")
      .where("toUid", "==", req.user.uid)
      .get();

    const requests = [];

    for (const doc of snapshot.docs) {
      const data = doc.data();

      if (data.status !== "pending") {
        continue;
      }

      const senderDoc = await db
        .collection("users")
        .doc(data.fromUid)
        .get();

      requests.push({
        requestId: doc.id,
        fromUid: data.fromUid,
        username: senderDoc.exists
          ? senderDoc.data().username
          : "不明なユーザー"
      });
    }

    return res.json({ requests });
  } catch (error) {
    console.error("友達申請一覧エラー:", error);
    return res.status(500).json({
      error: "友達申請一覧を取得できませんでした。"
    });
  }
});

app.get("/api/friends", requireLogin, async (req, res) => {
  try {
    const snapshot = await db
      .collection("friendships")
      .doc(req.user.uid)
      .collection("friends")
      .get();

    const friends = [];

    for (const doc of snapshot.docs) {
      const friendUid = doc.id;

      const userDoc = await db
        .collection("users")
        .doc(friendUid)
        .get();

      if (userDoc.exists) {
        friends.push({
          uid: friendUid,
          username: userDoc.data().username || "ユーザー"
        });
      }
    }

    friends.sort((a, b) => a.username.localeCompare(b.username, "ja"));

    return res.json({ friends });
  } catch (error) {
    console.error("友達一覧エラー:", error);
    return res.status(500).json({
      error: "友達一覧を取得できませんでした。"
    });
  }
});

// ----------------------------------------------------
// LINE風機能: トーク一覧 (個人・グループ)
// ----------------------------------------------------
// トーク一覧（メモリ上の共有インデックスから組み立てる＝Firestore読み取りを激減）
// 未読「件数」（以前はバッジが常に「1」だった）
//   ・メモリにメッセージがあればそこから数える（読み取りゼロ）
//   ・無いときは Firestore の count()（件数だけを返す集計。課金は1000件で1読み取り）
//      を20秒キャッシュで使う。開いていないトークでも実数で出すため。
const unreadCountCache = new Map(); // `${uid}:${chatId}` -> { n, at }
const UNREAD_COUNT_TTL_MS = 20 * 1000;
function tsToMs(v) {
  if (!v) return 0;
  if (typeof v === "number") return v;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (v._seconds) return v._seconds * 1000;
  return 0;
}
async function unreadCountFor(data, myUid, chatId) {
  if (!isChatUnreadFor(data, myUid)) return 0;
  const list = memoryChatMessages.get(chatId);
  if (Array.isArray(list) && list.length > 0) {
    const myReadTs = tsToMs(data.readStatus && data.readStatus[myUid]);
    let n = 0;
    for (const m of list) {
      if (!m || m.unsent) continue;
      if (m.senderUid === myUid || m.senderUid === "system") continue;
      if (m.createdAt && tsToMs(m.createdAt) > myReadTs) n++;
    }
    return Math.max(1, n);
  }
  const key = `${myUid}:${chatId}`;
  const cached = unreadCountCache.get(key);
  if (cached && Date.now() - cached.at < UNREAD_COUNT_TTL_MS) return cached.n;
  try {
    if (!db) return 1;
    const col = db.collection("chats").doc(chatId).collection("messages");
    const myReadTs = tsToMs(data.readStatus && data.readStatus[myUid]);
    const q = myReadTs > 0
      ? col.where("createdAt", ">", admin.firestore.Timestamp.fromMillis(myReadTs))
      : col;
    const snap = await dbRead("messages.unreadCount", () => q.count().get());
    const n = Math.max(1, Number((snap.data && snap.data().count) || 1));
    if (unreadCountCache.size > 500) unreadCountCache.clear();
    unreadCountCache.set(key, { n, at: Date.now() });
    return n;
  } catch (_) {
    return 1;
  }
}

function isChatUnreadFor(data, myUid) {
  if (!data || !data.lastMessage) return false;
  const lm = data.lastMessage;
  if (lm.senderUid === myUid || lm.unsent) return false;
  const msgTime = lm.createdAt && lm.createdAt.toMillis
    ? lm.createdAt.toMillis()
    : (typeof lm.createdAt === "number" ? lm.createdAt : (lm.createdAt && lm.createdAt._seconds ? lm.createdAt._seconds * 1000 : 0));
  const myRead = (data.readStatus && data.readStatus[myUid]) || null;
  const readTime = myRead && myRead.toMillis
    ? myRead.toMillis()
    : (typeof myRead === "number" ? myRead : (myRead && myRead._seconds ? myRead._seconds * 1000 : 0));
  return msgTime > readTime;
}

app.get("/api/chats", requireLogin, async (req, res) => {
  if (!db) {
    return res.status(503).json({ error: "データベースが利用できません。", dbBusy: true });
  }

  const myUid = req.user.uid;

  try {
    // チャット全体（数十件）を60秒キャッシュ・全ユーザー共有で読み、あとはメモリで組み立てる。
    // 以前はリクエストごとに「自分が入っているチャット全件＋3ドキュメント」を読んでいた。
    let index = await loadChatsIndex(false);
    if (index.size === 0) index = await loadChatsIndex(true);

    const names = await getUserNamesMap();
    const nowTs = admin.firestore.Timestamp.now();

    // 🐐 もこり全員グループ（無ければ作る）
    if (!index.has("all_members")) {
      const initialAllChat = {
        type: "group",
        name: "🐐 もこり全員グループ",
        description: "もこりに登録している全員が話せる全体グループです",
        isAllMembers: true,
        members: [myUid],
        memberInfo: { [myUid]: { username: "システム", joinedAt: Date.now() } },
        createdUid: "system",
        createdAt: nowTs,
        updatedAt: nowTs,
        lastMessage: {
          text: "もこりへようこそ！全員でチャットできるグループです🐐",
          type: "system",
          senderUid: "system",
          senderName: "システム",
          unsent: false,
          createdAt: nowTs
        },
        lastMessageAt: nowTs,
        readStatus: {}
      };
      index.set("all_members", initialAllChat);
      dbWrite("chats.createAllMembers", () => db.collection("chats").doc("all_members").set(initialAllChat)).catch(() => {});
      ensureAllMembersGroup().catch(() => {});
    }

    // 📌 Keepメモ（自分専用）
    const keepMemoId = `keep_${myUid}`;
    if (!index.has(keepMemoId)) {
      const keepDocData = {
        type: "keep",
        name: "📌 Keepメモ",
        description: "自分だけの専用メモ帳です。テキストや画像、リンクを保存できます。",
        members: [myUid],
        memberInfo: { [myUid]: { username: "自分", joinedAt: Date.now() } },
        lastMessage: {
          text: "Keepメモへようこそ！ここに入力した内容は自分だけに保存されます。",
          type: "system",
          senderUid: "system",
          senderName: "Keep",
          unsent: false,
          createdAt: nowTs
        },
        lastMessageAt: nowTs,
        readStatus: { [myUid]: nowTs }
      };
      index.set(keepMemoId, keepDocData);
      dbWrite("chats.createKeep", () => db.collection("chats").doc(keepMemoId).set(keepDocData)).catch(() => {});
    }

    // 🤖 AIアシスタント（自分専用）
    const aiChatId = `ai_${myUid}`;
    if (!index.has(aiChatId)) {
      const aiDocData = {
        type: "ai",
        name: "🤖 AIアシスタント",
        description: "いつでも質問や相談、雑談ができる専用AIです。",
        isAi: true,
        members: [myUid, "ai_assistant"],
        memberInfo: {
          [myUid]: { username: "あなた", joinedAt: Date.now() },
          "ai_assistant": { username: "AIアシスタント", joinedAt: Date.now(), isAi: true }
        },
        lastMessage: {
          text: "こんにちは！何でも聞いてくださいね。質問、雑談、勉強やプログラミングなど何でもお手伝いします！🤖",
          type: "text",
          senderUid: "ai_assistant",
          senderName: "AIアシスタント",
          unsent: false,
          createdAt: nowTs
        },
        lastMessageAt: nowTs,
        readStatus: { [myUid]: nowTs },
        createdAt: nowTs
      };
      index.set(aiChatId, aiDocData);
      dbWrite("chats.createAi", () => db.collection("chats").doc(aiChatId).set(aiDocData)).catch(() => {});
    }

    const chats = [];
    const seen = new Set();

    // 自分が入っているチャットだけをメモリ上で抽出
    for (const [id, data] of index.entries()) {
      if (!data || seen.has(id)) continue;
      const members = Array.isArray(data.members) ? data.members : [];
      const isAll = id === "all_members" || data.isAllMembers === true;
      const isMine = members.includes(myUid) || isAll;
      if (!isMine) continue;
      seen.add(id);

      let name = data.name;
      let partnerUid = null;
      if (data.type === "direct") {
        partnerUid = members.find((u) => u !== myUid) || myUid;
        const partnerInfo = data.memberInfo && data.memberInfo[partnerUid];
        name = currentUserName(names, partnerUid, partnerInfo ? partnerInfo.username : "ユーザー");
      }

      const entry = {
        id,
        type: data.type || "direct",
        name: name || "トーク",
        members,
        memberInfo: freshMemberInfo(data.memberInfo, names),
        partnerUid,
        lastMessage: freshSenderName(data.lastMessage, names),
        lastMessageAt: data.lastMessageAt || null,
        unread: isChatUnreadFor(data, myUid),
        unreadCount: await unreadCountFor(data, myUid, id),
        announcement: data.announcement || null,
        createdAt: data.createdAt || null
      };

      if (isAll) {
        entry.id = "all_members";
        entry.type = "group";
        entry.isAllMembers = true;
        entry.name = data.name || "🐐 もこり全員グループ";
        entry.description = data.description || "もこりに登録している全員が話せる全体グループです";
      }
      if (data.type === "keep") {
        entry.isKeep = true;
        entry.name = "📌 Keepメモ";
        entry.description = "自分だけの専用メモ帳";
        entry.unread = false;
        entry.unreadCount = 0;
        entry.memberInfo = data.memberInfo || {};
      }
      if (data.type === "ai") {
        entry.isAi = true;
        entry.partnerUid = "ai_assistant";
      }
      chats.push(entry);
    }

    // ID重複および「全員グループ」の重複を完全に一本化
    const seenChatIds = new Set();
    const finalChats = [];
    let hasAllMembersGroup = false;

    for (const c of chats) {
      if (!c || !c.id || seenChatIds.has(c.id)) continue;
      seenChatIds.add(c.id);
      if (c.id === "all_members") {
        if (hasAllMembersGroup) continue;
        hasAllMembersGroup = true;
      }
      finalChats.push(c);
    }

    // 全員グループを最上部に固定、残りは最新発言順にソート
    finalChats.sort((a, b) => {
      if (a.id === "all_members") return -1;
      if (b.id === "all_members") return 1;
      const tA = a.lastMessageAt && a.lastMessageAt.toMillis
        ? a.lastMessageAt.toMillis()
        : (typeof a.lastMessageAt === "number" ? a.lastMessageAt : 0);
      const tB = b.lastMessageAt && b.lastMessageAt.toMillis
        ? b.lastMessageAt.toMillis()
        : (typeof b.lastMessageAt === "number" ? b.lastMessageAt : 0);
      return tB - tA;
    });

    return res.json({ chats: finalChats, serverTime: Date.now() });
  } catch (error) {
    console.error("トーク一覧取得エラー:", error);
    return res.status(500).json({ error: "トーク一覧の取得に失敗しました。", dbBusy: isDbDegraded() });
  }
});

// 1対1トークの開始または取得
app.post("/api/chats/direct", requireLogin, async (req, res) => {
  if (!db) {
    return res.status(503).json({ error: "データベースが利用できません。" });
  }

  const myUid = req.user.uid;
  const friendUid = String(req.body.friendUid || "").trim();

  if (!friendUid || friendUid === myUid) {
    return res.status(400).json({ error: "有効な相手を指定してください。" });
  }

  try {
    // 相手が実在するか確認
    const friendUserCheck = await db.collection("users").doc(friendUid).get();
    if (!friendUserCheck.exists) {
      return res.status(404).json({ error: "相手のユーザーが存在しません。" });
    }
    const chatId = [myUid, friendUid].sort().join("_");
    const chatRef = db.collection("chats").doc(chatId);
    const existingData = await getChatDocData(chatId);

    if (existingData) {
      const data = existingData;
      const partnerInfo = data.memberInfo && data.memberInfo[friendUid];
      const names = await getUserNamesMap();
      return res.json({
        chat: {
          id: chatId,
          ...data,
          name: currentUserName(names, friendUid, partnerInfo ? partnerInfo.username : "ユーザー"),
          memberInfo: freshMemberInfo(data.memberInfo, names),
          lastMessage: freshSenderName(data.lastMessage, names),
          partnerUid: friendUid
        }
      });
    }

    const [myUserDoc, friendUserDoc] = await Promise.all([
      db.collection("users").doc(myUid).get(),
      db.collection("users").doc(friendUid).get()
    ]);

    const myUsername = myUserDoc.exists
      ? (myUserDoc.data().username || "ユーザー")
      : "ユーザー";
    const friendUsername = friendUserDoc.exists
      ? (friendUserDoc.data().username || "ユーザー")
      : "ユーザー";

    const now = admin.firestore.FieldValue.serverTimestamp();

    const newChat = {
      type: "direct",
      name: null,
      members: [myUid, friendUid],
      memberInfo: {
        [myUid]: { username: myUsername },
        [friendUid]: { username: friendUsername }
      },
      createdUid: myUid,
      createdAt: now,
      updatedAt: now,
      lastMessage: null,
      lastMessageAt: now,
      readStatus: {
        [myUid]: now
      }
    };

    await chatRef.set(newChat);
    applyChatDocument(chatId, { ...newChat, createdAt: admin.firestore.Timestamp.now(), lastMessageAt: admin.firestore.Timestamp.now() }, false);

    return res.status(201).json({
      chat: {
        id: chatId,
        ...newChat,
        name: friendUsername,
        partnerUid: friendUid
      }
    });
  } catch (error) {
    console.error("1対1トーク作成エラー:", error);
    return res.status(500).json({ error: "トークの作成に失敗しました。" });
  }
});

// グループトークの作成
app.post("/api/chats/group", requireLogin, async (req, res) => {
  if (!db) {
    return res.status(503).json({ error: "データベースが利用できません。" });
  }

  const myUid = req.user.uid;
  const name = String(req.body.name || "").trim();
  const rawMembers = Array.isArray(req.body.memberUids) ? req.body.memberUids : [];

  if (!name || name.length > 30) {
    return res.status(400).json({ error: "グループ名は1〜30文字で入力してください。" });
  }

  const memberUids = Array.from(new Set([myUid, ...rawMembers.filter(Boolean)]));
  if (memberUids.length < 2) {
    return res.status(400).json({ error: "グループには1人以上の友達を追加してください。" });
  }

  try {
    const myUserDoc = await db.collection("users").doc(myUid).get();
    const myUsername = myUserDoc.exists
      ? (myUserDoc.data().username || "ユーザー")
      : "ユーザー";

    const memberInfo = {};
    for (const uid of memberUids) {
      const uDoc = await db.collection("users").doc(uid).get();
      memberInfo[uid] = {
        username: uDoc.exists ? (uDoc.data().username || "ユーザー") : "ユーザー",
        joinedAt: Date.now()
      };
    }

    const now = admin.firestore.FieldValue.serverTimestamp();
    const chatRef = db.collection("chats").doc();

    const newChat = {
      type: "group",
      name,
      members: memberUids,
      memberInfo,
      createdUid: myUid,
      createdAt: now,
      updatedAt: now,
      lastMessage: {
        text: `${myUsername}がグループを作成しました`,
        type: "system",
        senderUid: "system",
        senderName: "システム",
        unsent: false,
        createdAt: now
      },
      lastMessageAt: now,
      readStatus: {
        [myUid]: now
      }
    };

    await chatRef.set(newChat);
    applyChatDocument(chatRef.id, { ...newChat, createdAt: admin.firestore.Timestamp.now(), lastMessageAt: admin.firestore.Timestamp.now() }, false);

    await chatRef.collection("messages").add({
      chatId: chatRef.id,
      senderUid: "system",
      senderName: "システム",
      type: "system",
      text: `${myUsername}がグループ「${name}」を作成しました`,
      readBy: memberUids,
      unsent: false,
      createdAt: now
    });

    return res.status(201).json({
      chat: {
        id: chatRef.id,
        ...newChat
      }
    });
  } catch (error) {
    console.error("グループ作成エラー:", error);
    return res.status(500).json({ error: "グループの作成に失敗しました。" });
  }
});

// 単一チャット情報
app.get("/api/chats/:chatId", requireLogin, async (req, res) => {
  if (!db) {
    return res.status(503).json({ error: "データベースが利用できません。" });
  }

  const chatId = req.params.chatId;
  const myUid = req.user.uid;

  try {
    const data = await getChatDocData(chatId);
    if (!data) {
      return res.status(404).json({ error: "チャットが見つかりません。" });
    }
    const isAllMembers = chatId === "all_members" || data.isAllMembers === true;
    if (!isAllMembers && (!data.members || !data.members.includes(myUid))) {
      return res.status(403).json({ error: "このチャットへの参加権限がありません。" });
    }
    // 全員グループは必ずグループトークとして返す（1対1扱いにならないように）
    if (isAllMembers) {
      data.type = "group";
      data.isAllMembers = true;
      data.name = data.name || "🐐 もこり全員グループ";
    }

    let name = data.name;
    let partnerUid = null;
    if (data.type === "direct" || data.type === "ai") {
      partnerUid = (data.members && data.members.find((u) => u !== myUid)) || (data.type === "ai" ? "ai_assistant" : myUid);
      const pInfo = data.memberInfo && data.memberInfo[partnerUid];
      name = pInfo ? pInfo.username : (data.name || "ユーザー");
    }

    // DM相手名・メンバー名・プレビュー送信者名を現在の名前で上書き
    const names = await getUserNamesMap();
    if (partnerUid && data.type !== "ai") {
      name = currentUserName(names, partnerUid, name);
    }

    return res.json({
      chat: {
        id: chatId,
        ...data,
        name: name || "トーク",
        memberInfo: freshMemberInfo(data.memberInfo, names),
        lastMessage: freshSenderName(data.lastMessage, names),
        announcement: freshSenderName(data.announcement, names),
        partnerUid
      }
    });
  } catch (error) {
    console.error("チャット情報取得エラー:", error);
    return res.status(500).json({ error: "チャット情報の取得に失敗しました。" });
  }
});

// 🚪 退会（自分のアカウントを削除）
//   ・パスワード再確認つき。消すのは本人のユーザー情報・ログイン情報・
//     自分専用ルーム（keep_/ai_）だけで、みんなのトークやメッセージは消さない。
//   ・全員グループからは「参加者一覧から外す」だけ（グループ自体・履歴は残す）。
app.post("/api/users/delete-account", requireLogin, async (req, res) => {
  if (!db || !auth) {
    return res.status(503).json({ error: "データベースが利用できません。", dbBusy: true });
  }
  const myUid = req.user.uid;
  const password = String((req.body && req.body.password) || "");
  if (!password) {
    return res.status(400).json({ error: "パスワードを入力してください。" });
  }

  try {
    const userRef = db.collection("users").doc(myUid);
    const snap = await dbRead("users.me", () => userRef.get());
    if (!snap.exists) {
      return res.status(404).json({ error: "アカウントが見つかりません。" });
    }
    const data = snap.data() || {};
    if (!data.passwordHash || !(await passwordMatches(password, data.passwordHash))) {
      return res.status(401).json({ error: "パスワードが違います。" });
    }

    const username = String(data.username || "");

    // 1) 自分専用ルームだけ削除（keep_/ai_）
    for (const id of [`keep_${myUid}`, `ai_${myUid}`]) {
      try {
        const chatRef = db.collection("chats").doc(id);
        const msgs = await chatRef.collection("messages").limit(300).get();
        const batch = db.batch();
        msgs.forEach((m) => batch.delete(m.ref));
        batch.delete(chatRef);
        await batch.commit().catch(() => {});
        chatsIndex.map.delete(id);
        memoryChatMessages.delete(id);
      } catch (_) {}
    }

    // 2) 全員グループから自分の分だけ外す
    try {
      const allRef = db.collection("chats").doc("all_members");
      const allSnap = await allRef.get();
      if (allSnap.exists) {
        const all = allSnap.data() || {};
        const members = (all.members || []).filter((u) => u !== myUid);
        const memberInfo = { ...(all.memberInfo || {}) };
        delete memberInfo[myUid];
        await allRef.update({ members, memberInfo });
        chatsIndex.map.delete("all_members");
        applyChatDocument("all_members", { members, memberInfo });
        await reloadChatDocIntoIndex("all_members").catch(() => {});
      }
    } catch (_) {}

    // 3) ログイン情報・ユーザー情報
    if (username) {
      const key = normalizeUsernameKey(username);
      await db.collection("usernames").doc(key).delete().catch(() => {});
      await db.collection("usernames").doc(String(username).toLowerCase()).delete().catch(() => {});
    }
    await userRef.delete().catch(() => {});
    await auth.deleteUser(myUid).catch(() => {});
    invalidateUserNamesCache();
    // 全員グループの名簿からも即座に外す（残骸を残さない）
    await ensureAllMembersGroup().catch(() => {});

    return res.json({ ok: true });
  } catch (e) {
    console.error("delete-account error:", e);
    return res.status(500).json({ error: "退会処理に失敗しました。" });
  }
});

// ----------------------------------------------------
// メッセージ: 取得・送信・既読・送信取り消し・リアクション・アナウンス
// ----------------------------------------------------
app.get("/api/chats/:chatId/messages", requireLogin, async (req, res) => {
  const chatId = req.params.chatId;
  const myUid = req.user.uid;

  try {
    // 🔐 2026-12-01: 参加チェックが無く、chatId を知っていれば他人の
    //    Keepメモ・AIチャット・DM を読めた（/messages/history には有った）。
    if (!(await checkChatAccess(chatId, myUid))) {
      return res.status(403).json({ error: "このチャットへの参加権限がありません。" });
    }

    // インメモリ超高速取得 (Firestoreクォータ枯渇・遅延・ハングを完全排除)
    let messages = await getChatMessagesFast(chatId);

    // 途中からグループ・全体グループに入ってきたメンバーへの過去ログ保護
    if (db && (chatId === "all_members" || chatId.startsWith("group_") || chatId.startsWith("grp_"))) {
      try {
        const cData = await getChatDocData(chatId);
        if (cData) {
          const myInfo = cData.memberInfo && cData.memberInfo[myUid];
          const myJoinedAt = myInfo && myInfo.joinedAt;
          if (myJoinedAt) {
            const joinMs = myJoinedAt.toMillis ? myJoinedAt.toMillis() : (typeof myJoinedAt === "number" ? myJoinedAt : 0);
            if (joinMs > 0) {
              messages = messages.filter(m => {
                if (!m.createdAt) return true;
                const mMs = m.createdAt.toMillis ? m.createdAt.toMillis() : (typeof m.createdAt === "number" ? m.createdAt : (m.createdAt._seconds ? m.createdAt._seconds * 1000 : 0));
                return mMs >= (joinMs - 2000); // 参加直前2秒以降のみ表示
              });
            }
          }
        }
      } catch (_) {}
    }

    // 送信者名も保存時点のスナップショットなので、現在のユーザー名で上書きして返す
    // （名前を変えても昔のメッセージに古い名前が残らない）
    const names = await getUserNamesMap();
    if (names && names.size > 0) {
      messages = messages.map((m) => freshSenderName(m, names));
    }

    // 🚀 変更がないときは本文を返さない（ETag / 304）
    //    2.5〜3秒ごとのポーリングで毎回250件分の本文を送っていたのが、
    //    通信量（Render無料枠の5GB/月）とiPhoneの体感速度を圧迫していた。
    //    ⚠ 2026-12-01: 本文・既読数が同じでも「送信取り消し・リアクション」は
    //      変わるので、チャットの更新版数（bumpChatVersion）を署名に混ぜる。
    const last = messages.length ? messages[messages.length - 1] : null;
    const readSig = messages.reduce((acc, m) => acc + ((m.readBy && m.readBy.length) || 0), 0);
    const sig = `${chatId}:${messages.length}:${last ? last.id : "none"}:${readSig}:${chatVersion(chatId)}`;
    const etag = 'W/"' + crypto.createHash("sha1").update(sig).digest("hex").slice(0, 16) + '"';
    res.setHeader("ETag", etag);
    res.setHeader("Cache-Control", "no-cache");
    const inm = req.headers["if-none-match"];
    if (inm && inm.split(",").map((s) => s.trim()).includes(etag)) {
      return res.status(304).end();
    }

    return res.json({ messages: stripInlineImages(chatId, messages), count: messages.length, serverTime: Date.now() });
  } catch (error) {
    console.error("メッセージ取得エラー:", error);
    return res.status(500).json({ error: "メッセージの取得に失敗しました。" });
  }
});

// 📜 もっと前のメッセージ（過去ログ）を必要な分だけ読む
//   ・初期表示は直近60件だけにしたので、古い会話を見たいときはここを呼ぶ
//   ・beforeId より前の MESSAGE_HISTORY_PAGE 件を返す（アンカー1件＋40件の読み取り）
app.get("/api/chats/:chatId/messages/history", requireLogin, async (req, res) => {
  if (!db) {
    return res.status(503).json({ error: "データベースが利用できません。", dbBusy: true });
  }
  const chatId = String(req.params.chatId || "");
  const myUid = req.user.uid;
  const beforeId = String(req.query.beforeId || "");
  const take = Math.min(60, Math.max(1, Number(req.query.limit) || MESSAGE_HISTORY_PAGE));

  try {
    const chatData = await getChatDocData(chatId);
    if (!chatData) {
      return res.status(404).json({ error: "チャットが見つかりません。" });
    }
    const isAllMembers = chatId === "all_members";
    if (!isAllMembers && (!Array.isArray(chatData.members) || !chatData.members.includes(myUid))) {
      return res.status(403).json({ error: "このチャットへの参加権限がありません。" });
    }

    const col = db.collection("chats").doc(chatId).collection("messages");
    let query = col.orderBy("createdAt", "desc").limit(take);

    if (beforeId) {
      const anchor = await dbRead("messages.anchor", () => col.doc(beforeId).get());
      if (!anchor.exists) {
        return res.json({ messages: [], hasMore: false });
      }
      query = col.orderBy("createdAt", "desc").startAfter(anchor).limit(take);
    }

    const snap = await dbRead("messages.history", () => query.get());
    const msgs = [];
    snap.forEach((doc) => msgs.push({ id: doc.id, ...doc.data() }));
    msgs.reverse();

    const names = await getUserNamesMap();
    const named = names && names.size > 0 ? msgs.map((m) => freshSenderName(m, names)) : msgs;

    return res.json({ messages: stripInlineImages(chatId, named), hasMore: snap.size === take, serverTime: Date.now() });
  } catch (error) {
    console.error("過去ログ取得エラー:", error);
    return res.status(500).json({ error: "過去のメッセージの取得に失敗しました。" });
  }
});

// 既読API (個別・グループ・全体・AIチャットの未読通知解除 & 既読者リスト更新)
//  ⚠ 2026-11-30: 以前は呼ばれるたびに「直近50件を読み直してバッチ更新」していたため、
//     新しい発言のたびに全員分×50件の読み取りが発生し、無料枠を一気に食っていた。
//     いまは「メモリ上で未読だった分だけ・最大25件」を書き、チャット本体の
//     既読時刻も15秒に1回までに絞る（未読バッジはこれで十分消える）。
const readReceiptThrottle = new Map(); // `${uid}:${chatId}` -> timestamp
const READ_RECEIPT_MIN_INTERVAL_MS = 15 * 1000;

app.post("/api/chats/:chatId/read", requireLogin, async (req, res) => {
  const chatId = req.params.chatId;
  const myUid = req.user.uid;
  const now = admin.firestore.Timestamp.now();

  try {
    // 🔐 他人のチャットの既読を書き換えられないように参加チェック
    if (!(await checkChatAccess(chatId, myUid))) {
      return res.status(403).json({ error: "このチャットへの参加権限がありません。" });
    }
    // 1. メモリ内メッセージのreadByを即時更新
    //    ⚠ 2026-12-01: キャッシュ未生成時に「最新60件を読み直す」のをやめた。
    //    チャットを開くと GET messages と POST read がほぼ同時に走るため、
    //    両方が全件読みして読み取りが二重になっていた。一覧の未読バッジは
    //    readStatus（下の書き込み）だけで消えるので、readBy はキャッシュが
    //    あるときだけ更新すれば足りる。
    let updatedCount = 0;
    const newlyReadIds = [];
    const list = memoryChatMessages.get(chatId) || [];
    for (const m of list) {
      if (!m.readBy) m.readBy = [];
      if (!m.readBy.includes(myUid)) {
        m.readBy.push(myUid);
        updatedCount++;
        if (m.id) newlyReadIds.push(m.id);
      }
      if (chatId.startsWith("ai_") && !m.readBy.includes("ai_assistant")) {
        m.readBy.push("ai_assistant");
      }
    }

    // 2. FirestoreのチャットreadStatusを更新 (未読バッジの即時消去)
    const throttleKey = `${myUid}:${chatId}`;
    const lastAt = readReceiptThrottle.get(throttleKey) || 0;
    const canWriteStatus = updatedCount > 0 || Date.now() - lastAt > READ_RECEIPT_MIN_INTERVAL_MS;

    if (db && canWriteStatus) {
      readReceiptThrottle.set(throttleKey, Date.now());
      const chatRef = db.collection("chats").doc(chatId);
      dbWrite("chats.readStatus", () => chatRef.set({
        readStatus: { [myUid]: now }
      }, { merge: true })).catch(() => {});
      // 一覧インデックスにも反映（次回のポーリングで未読が消える）
      const idxData = chatsIndex.map.get(chatId);
      if (idxData) {
        applyChatDocument(chatId, { readStatus: { [myUid]: now } });
      }

      // 3. メッセージのreadByもバッチ更新（未読だった分だけ・最大25件）
      const targets = newlyReadIds.slice(-25);
      if (targets.length > 0) {
        const batch = db.batch();
        for (const id of targets) {
          batch.update(chatRef.collection("messages").doc(id), {
            readBy: admin.firestore.FieldValue.arrayUnion(myUid)
          });
        }
        dbWrite("messages.readBy", () => batch.commit()).catch(() => {});
      }
    }

    return res.json({ ok: true, updatedCount });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/chats/:chatId/messages", requireLogin, async (req, res) => {
  if (!db) {
    return res.status(503).json({ error: "データベースが利用できません。", dbBusy: true });
  }

  const chatId = req.params.chatId;
  const myUid = req.user.uid;

  try {
    const settings = await getAppSettings();
    if (settings.maintenance === true) {
      return res.status(503).json({
        error: settings.maintenanceMessage || "只今メンテナンス中です。",
        maintenance: true
      });
    }
    if (chatId === "all_members" && settings.allMembersPostingEnabled === false) {
      return res.status(403).json({ error: "全員グループへの投稿は管理者が停止しています。" });
    }

    const chatRef = db.collection("chats").doc(chatId);
    const chatData = await getChatDocData(chatId);

    if (!chatData) {
      return res.status(404).json({ error: "チャットが見つかりません。" });
    }

    const isAllMembers = chatId === "all_members";
    if (!isAllMembers && (!chatData.members || !chatData.members.includes(myUid))) {
      return res.status(403).json({ error: "このチャットへの参加権限がありません。" });
    }

    // 名前はユーザー名キャッシュから取る（毎通のFirestore読み取りを1件減らす）
    const names = await getUserNamesMap();
    let myUsername = names.get(myUid) || "";
    if (!myUsername) {
      const userDoc = await db.collection("users").doc(myUid).get().catch(() => null);
      myUsername = userDoc && userDoc.exists ? (userDoc.data().username || "ユーザー") : "ユーザー";
      if (myUsername && myUsername !== "ユーザー") setCachedUserName(myUid, myUsername);
    }

    const type = req.body.type || "text"; // "text", "image", "stamp", "game_invite"
    const text = String(req.body.text || "").trim();
    const imageUrl = req.body.imageUrl ? String(req.body.imageUrl) : null;
    const stampId = req.body.stampId ? String(req.body.stampId) : null;
    const replyTo = req.body.replyTo && req.body.replyTo.messageId ? {
      messageId: String(req.body.replyTo.messageId),
      text: String(req.body.replyTo.text || "").slice(0, 100),
      senderName: String(req.body.replyTo.senderName || "")
    } : null;

    if (type === "text" && !text) {
      return res.status(400).json({ error: "メッセージを入力してください。" });
    }
    if (type === "image" && !imageUrl) {
      return res.status(400).json({ error: "画像データが指定されていません。" });
    }
    if (type === "stamp" && !stampId) {
      return res.status(400).json({ error: "スタンプが選択されていません。" });
    }

    let previewText = text;
    // 写真に一言そえて送れるようにしたので、一覧のプレビューにも文面を残す
    if (type === "image") previewText = text ? `📷 ${text}` : "📷 [画像]";
    if (type === "stamp") previewText = "🐐 [スタンプ]";
    const gameInvite = req.body.gameInvite || null;
    if (type === "game_invite") {
      const gTitle = (gameInvite && gameInvite.gameTitle) || "ゲーム";
      previewText = `🎮 [対戦招待] ${myUsername}から${gTitle}の対戦招待が届いたよ！`;
    }

    const messageData = {
      chatId,
      senderUid: myUid,
      senderName: myUsername,
      type,
      text: previewText,
      originalText: text,
      imageUrl,
      stampId,
      gameInvite,
      replyTo,
      reactions: {},
      readBy: [myUid],
      unsent: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    };

    // 🔁 同じ送信が二重に届かないように（通信失敗→自動再送の重複防止）
    const clientId = String(req.body.clientId || "").slice(0, 60);
    if (clientId) {
      if (!sentClientIds.has(chatId)) sentClientIds.set(chatId, new Map());
      const seen = sentClientIds.get(chatId);
      const prev = seen.get(clientId);
      if (prev) {
        return res.status(200).json({ ok: true, duplicate: true, messageId: prev });
      }
    }

    const msgDoc = await chatRef.collection("messages").add(messageData);
    if (clientId) {
      if (!sentClientIds.has(chatId)) sentClientIds.set(chatId, new Map());
      const seen = sentClientIds.get(chatId);
      seen.set(clientId, msgDoc.id);
      if (seen.size > 200) {
        const firstKey = seen.keys().next().value;
        seen.delete(firstKey);
      }
    }
    messageCache.delete(chatId);
    bumpChatVersion(chatId);
    const liveMsg = {
      id: msgDoc.id,
      ...messageData,
      createdAt: { _seconds: Math.floor(Date.now() / 1000), _nanoseconds: 0 }
    };
    if (memoryChatMessages.has(chatId)) {
      const cached = memoryChatMessages.get(chatId);
      cached.push(liveMsg);
      // 上限を超えたら古いものから捨てる（キャッシュが無限に膨らまないように）
      if (cached.length > MAX_MEM_MESSAGES) {
        cached.splice(0, cached.length - MAX_MEM_MESSAGES);
      }
    } else {
      // キャッシュ未生成のときに1通だけのキャッシュを作ると、以降の読み込みで
      // 過去ログが全部消えて見えてしまう。ここでは何もせず、次の読み込みで
      // DBから最新60件を取らせる（クライアントは送信直後に再取得する）。
    }

    const now = admin.firestore.FieldValue.serverTimestamp();
    await chatRef.update({
      lastMessage: {
        id: msgDoc.id,
        senderUid: myUid,
        senderName: myUsername,
        text: previewText,
        type,
        unsent: false,
        createdAt: now
      },
      lastMessageAt: now,
      [`readStatus.${myUid}`]: now
    });

    // 一覧インデックスにも即時反映（次のポーリングで読み直さずに済む）
    applyChatDocument(chatId, {
      lastMessage: {
        id: msgDoc.id,
        senderUid: myUid,
        senderName: myUsername,
        text: previewText,
        type,
        unsent: false,
        createdAt: admin.firestore.Timestamp.now()
      },
      lastMessageAt: admin.firestore.Timestamp.now(),
      readStatus: { [myUid]: admin.firestore.Timestamp.now() }
    });

    // AIチャットへの投稿なら自動でAIが返答（管理画面でOFFにできる）
    if ((chatId.startsWith("ai_") || chatData.isAi) && settings.aiEnabled !== false) {
      setTimeout(async () => {
        try {
          // 1. AIがユーザーのメッセージを既読にする (即時反映)
          if (memoryChatMessages.has(chatId)) {
            const list = memoryChatMessages.get(chatId) || [];
            for (const m of list) {
              if (!m.readBy) m.readBy = [];
              if (!m.readBy.includes("ai_assistant")) {
                m.readBy.push("ai_assistant");
              }
            }
          }
          if (db) {
            chatRef.collection("messages").doc(msgDoc.id).update({
              readBy: admin.firestore.FieldValue.arrayUnion("ai_assistant")
            }).catch(() => {});
          }

          const authHeader = req.headers.authorization || "";
          // 写真は AI が中身を見られない（画像入力は未対応）ので、
          // 何も送らずにエラーで終わらせず、写真が届いたことを文面で伝える。
          const aiInputText = text
            ? (type === "image" ? `${text}\n\n（※このアプリのAIは画像の中身を読み取れません）` : text)
            : type === "image"
              ? "（写真を送りました。このアプリのAIは写真の中身を読み取れないので、写っているものをことばで教えてもらえますか？）"
              : type === "stamp"
                ? "（スタンプを送りました）"
                : "";
          if (!aiInputText) return;
          // 返答生成は lib/ai-reply.js に集約:
          //  - GPT-OSS 20B → Llama 3.3 70B → Llama 3.2 3B の順にフォールバック
          //  - 会話がいっぱい(409)なら新しい会話で自動復帰（以前は永久に失敗していた）
          //  - 失敗理由は日本語でチャットに出す（成功を装う定型文は出さない）
          const aiResult = await generateAiReply({
            authHeader,
            message: aiInputText,
            conversationId: chatData.aiConversationId || null,
          });
          if (aiResult.conversationId && aiResult.conversationId !== chatData.aiConversationId) {
            // インデックス（メモリ）も同時に更新する。ここを忘れると次の発言で
            // 同じ会話IDを渡せず、毎回「初対面」の会話になって話の流れを忘れる。
            chatData.aiConversationId = aiResult.conversationId;
            applyChatDocument(chatId, { aiConversationId: aiResult.conversationId });
            await chatRef.update({ aiConversationId: aiResult.conversationId }).catch(() => {});
          }
          const aiText = aiResult.text || aiErrorText(aiResult.error);
          const aiNow = admin.firestore.FieldValue.serverTimestamp();
          const aiMsg = {
            chatId,
            senderUid: "ai_assistant",
            senderName: "AIアシスタント",
            type: "text",
            text: aiText,
            originalText: aiText,
            imageUrl: null,
            stampId: null,
            reactions: {},
            readBy: ["ai_assistant"],
            unsent: false,
            createdAt: aiNow
          };
          const aiMsgDoc = await chatRef.collection("messages").add(aiMsg);
          const memList = memoryChatMessages.get(chatId) || [];
          memList.push({ id: aiMsgDoc ? aiMsgDoc.id : ("ai_" + Date.now()), ...aiMsg, createdAt: Date.now() });
          memoryChatMessages.set(chatId, memList);
          await chatRef.update({
            lastMessage: {
              id: aiMsgDoc.id,
              senderUid: "ai_assistant",
              senderName: "AIアシスタント",
              text: aiText.slice(0, 60),
              type: "text",
              unsent: false,
              createdAt: aiNow
            },
            lastMessageAt: aiNow
          });
          messageCache.delete(chatId);
        } catch (aiErr) {
          console.error("AI reply error:", aiErr);
        }
      }, 300);
    }

    return res.status(201).json({
      ok: true,
      messageId: msgDoc.id,
      message: {
        id: msgDoc.id,
        ...messageData
      }
    });
  } catch (error) {
    console.error("メッセージ送信エラー:", error);
    const degraded = isDbDegraded();
    return res.status(degraded ? 503 : 500).json({
      error: degraded
        ? "今サーバーが混み合っています。少し待つと自動で再送されます。"
        : "メッセージの送信に失敗しました。",
      dbBusy: degraded,
      retryable: degraded
    });
  }
});

// ----------------------------------------------------
// ゲームセッション管理 (オセロ・UNO・大富豪などのマルチ対戦: 権限・入力完全検証)
// ----------------------------------------------------
// ====================================================
// 🛋 ゲーム待合室（ロビー）
//   ・部屋一覧 → 作成/参加 → 準備OK → ホストが開始 → 対戦 → 再戦
//   ・サーバーが部屋の状態を持ち、全員が同じ状態を見る（同期ズレ防止）
// ====================================================
const GAME_TYPES = ["othello", "uno", "daifugo", "drawquiz", "shogi"];
const GAME_MAX_PLAYERS = { othello: 2, shogi: 2, uno: 4, daifugo: 4, drawquiz: 8 };
const LOBBY_MAX_AGE_MS = 2 * 60 * 60 * 1000;

function normalizeRoom(room) {
  if (!room) return room;
  room.players = Array.isArray(room.players) ? room.players : [];
  if (!room.maxPlayers) room.maxPlayers = GAME_MAX_PLAYERS[room.gameType] || 4;
  room.ready = room.ready && typeof room.ready === "object" ? room.ready : {};
  room.status = room.status || "waiting";
  room.createdAt = room.createdAt || room.updatedAt || Date.now();
  return room;
}

async function saveRoom(roomId, room) {
  if (db) {
    await dbWrite("games.save", () => db.collection("game_rooms").doc(roomId).set(room, { merge: true }));
  }
  memoryGameRooms.set(roomId, room);
}

async function loadRoom(roomId) {
  if (db) {
    try {
      const snap = await dbRead("games.load", () => db.collection("game_rooms").doc(roomId).get());
      if (snap.exists) {
        const room = normalizeRoom(snap.data());
        memoryGameRooms.set(roomId, room);
        return room;
      }
      memoryGameRooms.delete(roomId);
      return null;
    } catch (_) {
      // Firestoreが一時的に読めない場合は、そのプロセスに残る最新値を使う。
    }
  }
  return normalizeRoom(memoryGameRooms.get(roomId));
}

// 部屋一覧（待合室に表示する公開ルーム）
app.get("/api/games/lobby", requireLogin, async (req, res) => {
  const now = Date.now();
  const rooms = [];
  let roomEntries = Array.from(memoryGameRooms.entries());
  if (db) {
    try {
      const snapshot = await dbRead("games.lobby", () => db.collection("game_rooms").where("status", "==", "waiting").get());
      roomEntries = snapshot.docs.map((doc) => [doc.id, doc.data()]);
      for (const [roomId, raw] of roomEntries) memoryGameRooms.set(roomId, raw);
    } catch (_) {
      // Firestoreが一時的に読めない場合は、プロセス内の待機部屋で一覧を返す。
    }
  }
  // 退会・削除済みのアカウントが作った部屋は出さない（ゴースト部屋の掃除）
  //   ・名前キャッシュはメモリ上なので読み取りは増えない。
  const names = await getUserNamesMap().catch(() => null);
  const knownNames = names && names.size > 0 ? names : null;
  for (const [roomId, raw] of roomEntries) {
    const room = normalizeRoom(raw);
    if (!room) continue;
    if (room.isPrivate === true) continue;
    if (now - (room.updatedAt || 0) > LOBBY_MAX_AGE_MS) continue;
    if (knownNames && room.hostUid && !knownNames.has(room.hostUid)) continue;
    rooms.push({
      roomId,
      gameType: room.gameType || "othello",
      hostUid: room.hostUid,
      hostName: room.hostName || (room.players[0] && room.players[0].username) || "ホスト",
      players: room.players.map((p) => ({ uid: p.uid, username: p.username, ready: room.ready[p.uid] === true })),
      maxPlayers: GAME_MAX_PLAYERS[room.gameType] || 2,
      status: room.status,
      round: room.round || 1,
      createdAt: room.createdAt,
      updatedAt: room.updatedAt || 0
    });
  }
  rooms.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return res.json({ ok: true, rooms: rooms.slice(0, 30), games: GAME_TYPES, serverTime: now });
});

// 部屋を作る（待合室から）
app.post("/api/games/rooms", requireLogin, async (req, res) => {
  try {
    const settings = await getAppSettings();
    if (settings.gamesEnabled === false) {
      return res.status(403).json({ error: "ゲームは管理者が停止しています。", gamesDisabled: true });
    }
  } catch (_) {}

  const myUid = req.user.uid;
  const gameType = String((req.body && req.body.gameType) || "othello");
  if (!GAME_TYPES.includes(gameType)) {
    return res.status(400).json({ error: "そのゲームには対応していません。" });
  }
  const isPrivate = (req.body && req.body.isPrivate) === true;
  const username = String((req.body && req.body.username) || req.user.name || "プレイヤー").slice(0, 20);
  const roomId = gameType + "_" + Date.now().toString(36) + "_" + crypto.randomBytes(16).toString("hex");
  const now = Date.now();

  const room = {
    roomId,
    gameType,
    hostUid: myUid,
    hostName: username,
    players: [{ uid: myUid, username, joinedAt: now }],
    ready: { [myUid]: false },
    status: "waiting",
    isPrivate,
    round: 1,
    state: {},
    createdAt: now,
    updatedAt: now
  };
  await saveRoom(roomId, room);
  return res.status(201).json({ ok: true, roomId, room });
});

app.get("/api/games/rooms/:roomId", requireLogin, async (req, res) => {
  const roomId = req.params.roomId;
  const room = await loadRoom(roomId);
  if (!room) {
    return res.status(404).json({ error: "ルームが見つかりません。" });
  }
  const isParticipant = room.hostUid === req.user.uid || (room.players || []).some((p) => p && p.uid === req.user.uid);
  if (!isParticipant) {
    return res.status(403).json({ error: "この部屋の参加者ではありません。" });
  }
  return res.json({ room });
});

app.post("/api/games/rooms/:roomId/join", requireLogin, async (req, res) => {
  try {
    const settings = await getAppSettings();
    if (settings.gamesEnabled === false) {
      return res.status(403).json({ error: "ゲームは管理者が停止しています。", gamesDisabled: true });
    }
  } catch (_) {}
  const myUid = req.user.uid;
  const username = String(req.body.username || req.user.name || "ユーザー").slice(0, 20);
  const gameType = String(req.body.gameType || "othello").slice(0, 30);
  const roomId = String(req.params.roomId || "").trim().slice(0, 60);

  if (!roomId) return res.status(400).json({ error: "無効なルームIDです。" });

  const now = Date.now();
  let room = await loadRoom(roomId);

  if (!room) {
    const rawInit = req.body.initialState;
    const initialState = (rawInit && typeof rawInit === "object" && !Array.isArray(rawInit)) ? rawInit : {};
    room = {
      roomId,
      gameType,
      hostUid: myUid,
      hostName: username,
      players: [{ uid: myUid, username, joinedAt: now }],
      ready: { [myUid]: false },
      status: "waiting",
      round: 1,
      state: initialState,
      createdAt: now,
      updatedAt: now
    };
    await saveRoom(roomId, room);
    return res.json({ room, role: 1 });
  }

  let players = Array.isArray(room.players) ? [...room.players] : [];
  const existingIdx = players.findIndex((p) => p.uid === myUid);
  let role = existingIdx >= 0 ? existingIdx + 1 : players.length + 1;
  const maxPlayers = GAME_MAX_PLAYERS[room.gameType] || (gameType === "drawquiz" ? 8 : 4);

  if (existingIdx === -1) {
    if (room.status !== "waiting") {
      return res.status(409).json({ error: "この部屋はすでに対戦中か終了しています。", inGame: true });
    }
    if (players.length >= maxPlayers) {
      return res.status(400).json({ error: "ルームが満員です。" });
    }
    players.push({ uid: myUid, username, joinedAt: now });
    role = players.length;
  } else {
    players[existingIdx].username = username;
  }

  // 人数がそろっても自動開始はしない（ホストの「開始」で動かす＝待合室として機能する）
  room.players = players;
  if (!room.hostUid) room.hostUid = players[0].uid;
  if (!room.ready) room.ready = {};
  if (typeof room.ready[myUid] === "undefined") room.ready[myUid] = false;
  room.updatedAt = now;
  await saveRoom(roomId, room);
  return res.json({ room, role });
});

// 準備OK / 取消
app.post("/api/games/rooms/:roomId/ready", requireLogin, async (req, res) => {
  const roomId = req.params.roomId;
  const myUid = req.user.uid;
  const room = await loadRoom(roomId);
  if (!room) return res.status(404).json({ error: "ルームが見つかりません。" });
  if (!(room.players || []).some((p) => p && p.uid === myUid)) {
    return res.status(403).json({ error: "この部屋の参加者ではありません。" });
  }
  if (room.status !== "waiting") return res.status(409).json({ error: "準備を変更できるのは待機中だけです。" });
  room.ready = room.ready || {};
  room.ready[myUid] = req.body && req.body.ready !== false;
  room.updatedAt = Date.now();
  await saveRoom(roomId, room);
  return res.json({ ok: true, room });
});

// ホストが開始（2人以上で、ホスト以外は準備OKが必要）
app.post("/api/games/rooms/:roomId/start", requireLogin, async (req, res) => {
  const roomId = req.params.roomId;
  const myUid = req.user.uid;
  const room = await loadRoom(roomId);
  if (!room) return res.status(404).json({ error: "ルームが見つかりません。" });
  if (room.hostUid !== myUid) {
    return res.status(403).json({ error: "開始できるのは部屋を作った人だけです。" });
  }
  if (room.status !== "waiting") return res.status(409).json({ error: "待機中の部屋だけ開始できます。" });
  if ((room.players || []).length < 2) {
    return res.status(400).json({ error: "まだ1人です。友達を招待してから開始してね。" });
  }
  const notReady = room.players.filter((p) => p.uid !== myUid && room.ready[p.uid] !== true);
  if (notReady.length > 0) {
    return res.status(400).json({ error: notReady.map((p) => p.username).join("、") + " がまだ準備OKになっていません。" });
  }
  room.status = "playing";
  room.startedAt = Date.now();
  room.updatedAt = Date.now();
  await saveRoom(roomId, room);
  return res.json({ ok: true, room });
});

// 退出（ホストが抜けたら次の人に交代、誰もいなければ部屋を消す）
app.post("/api/games/rooms/:roomId/leave", requireLogin, async (req, res) => {
  const roomId = req.params.roomId;
  const myUid = req.user.uid;
  const room = await loadRoom(roomId);
  if (!room) return res.json({ ok: true, deleted: true });
  if (!(room.players || []).some((p) => p && p.uid === myUid)) {
    return res.status(403).json({ error: "この部屋の参加者ではありません。" });
  }
  room.players = (room.players || []).filter((p) => p.uid !== myUid);
  if (room.ready) delete room.ready[myUid];
  if (room.players.length === 0) {
    memoryGameRooms.delete(roomId);
    if (db) await dbWrite("games.delete", () => db.collection("game_rooms").doc(roomId).delete());
    return res.json({ ok: true, deleted: true });
  }
  if (room.hostUid === myUid) {
    room.hostUid = room.players[0].uid;
    room.hostName = room.players[0].username;
  }
  room.updatedAt = Date.now();
  await saveRoom(roomId, room);
  return res.json({ ok: true, room });
});

// 再戦（状態をリセットして待合室に戻す）
app.post("/api/games/rooms/:roomId/rematch", requireLogin, async (req, res) => {
  const roomId = req.params.roomId;
  const myUid = req.user.uid;
  const room = await loadRoom(roomId);
  if (!room) return res.status(404).json({ error: "ルームが見つかりません。" });
  if (room.hostUid !== myUid) {
    return res.status(403).json({ error: "再戦を始められるのは部屋を作った人だけです。" });
  }
  if (room.status !== "finished") return res.status(409).json({ error: "終了したゲームだけ再戦できます。" });
  room.status = "waiting";
  room.state = {};
  room.round = (room.round || 1) + 1;
  room.ready = {};
  (room.players || []).forEach((p) => { room.ready[p.uid] = false; });
  room.startedAt = null;
  room.updatedAt = Date.now();
  await saveRoom(roomId, room);
  return res.json({ ok: true, room });
});

app.post("/api/games/rooms/:roomId/update", requireLogin, async (req, res) => {
  const roomId = req.params.roomId;
  const myUid = req.user.uid;

  const room = await loadRoom(roomId);
  if (!room) return res.status(404).json({ error: "ルームが見つかりません。" });

  // 2026-12-12: ログインしているだけで他部屋の状態を書き換えられていた。
  //   対局に参加している人（players に自分がいる）だけが更新できるようにする。
  const isParticipant = (room.players || []).some((p) => p && p.uid === myUid);
  if (!isParticipant) {
    return res.status(403).json({ error: "この部屋の参加者ではありません。", notParticipant: true });
  }

  if (req.body.state) {
    room.state = {
      ...(room.state || {}),
      ...req.body.state,
      updatedBy: myUid,
      updatedAt: Date.now()
    };
  }
  if (req.body.status !== undefined) {
    if (req.body.status !== "playing") {
      return res.status(400).json({ error: "このAPIで指定できる状態は開始のみです。" });
    }
    if (room.status !== "waiting") return res.status(409).json({ error: "待機中の部屋だけ開始できます。" });
    if (room.hostUid !== myUid) return res.status(403).json({ error: "開始できるのは部屋を作った人だけです。" });
    if ((room.players || []).length < 2) return res.status(400).json({ error: "開始には2人以上が必要です。" });
    room.status = "playing";
  }
  room.updatedAt = Date.now();
  await saveRoom(roomId, room);
  return res.json({ ok: true, room });
});

app.delete("/api/games/rooms/:roomId", requireLogin, async (req, res) => {
  const roomId = req.params.roomId;
  const room = await loadRoom(roomId);
  if (!room) return res.status(404).json({ error: "ルームが見つかりません。" });
  if (room.hostUid !== req.user.uid) {
    return res.status(403).json({ error: "削除できるのは部屋を作った人だけです。" });
  }
  if (db) await dbWrite("games.delete", () => db.collection("game_rooms").doc(roomId).delete());
  memoryGameRooms.delete(roomId);
  return res.json({ ok: true });
});


// ----------------------------------------------------
// 通話 (無料電話 / WebRTCシグナリング & リアルタイム通話管理)
// ----------------------------------------------------
const activeCalls = new Map(); // chatId -> callObject

// ====================================================
// 🚫 鬼電（連続発信）防止
//   ・発信した直後の再発信、終了直後のかけ直し、短時間の連打をサーバーで止める
//   ・クールダウン秒数・10分あたりの上限は管理画面（settings/global）から変更できる
// ====================================================
const callStartHistory = new Map(); // `${uid}:${chatId}` -> [timestamps]
const callEndedAt = new Map();      // `${uid}:${chatId}` -> 終了時刻
const CALL_WINDOW_MS = 10 * 60 * 1000;

function callSpamCheck(uid, chatId, settings) {
  const key = `${uid}:${chatId}`;
  const now = Date.now();
  const list = (callStartHistory.get(key) || []).filter((t) => now - t < CALL_WINDOW_MS);
  callStartHistory.set(key, list);

  const cooldownMs = Math.max(0, Number(settings.callCooldownMs ?? 30000));
  const lastStart = list.length ? list[list.length - 1] : 0;
  const lastEnd = callEndedAt.get(key) || 0;
  const last = Math.max(lastStart, lastEnd);
  if (last && now - last < cooldownMs) {
    return {
      blocked: true,
      retryAfterSec: Math.ceil((cooldownMs - (now - last)) / 1000),
      reason: lastEnd > lastStart ? "ended" : "cooldown"
    };
  }
  const maxPerWindow = Math.max(1, Number(settings.callMaxPer10Min ?? 5));
  if (list.length >= maxPerWindow) {
    return {
      blocked: true,
      retryAfterSec: Math.ceil((list[0] + CALL_WINDOW_MS - now) / 1000),
      reason: "rate"
    };
  }
  return { blocked: false };
}

function markCallStart(uid, chatId) {
  const key = `${uid}:${chatId}`;
  const now = Date.now();
  const list = (callStartHistory.get(key) || []).filter((t) => now - t < CALL_WINDOW_MS);
  list.push(now);
  callStartHistory.set(key, list.slice(-30));
}

app.post("/api/calls/:chatId/start", requireLogin, async (req, res) => {
  const chatId = req.params.chatId;
  const myUid = req.user.uid;

  try {
    const settings = await getAppSettings();
    if (settings.callFeatureEnabled === false) {
      return res.status(403).json({ error: "通話機能は管理者が停止しています。", callsDisabled: true });
    }

    const userDoc = await db.collection("users").doc(myUid).get();
    const myUsername = userDoc.exists ? (userDoc.data().username || "ユーザー") : "ユーザー";

    if (chatId !== "all_members") {
      const chatDoc = await db.collection("chats").doc(chatId).get();
      if (!chatDoc.exists || !chatDoc.data().members || !chatDoc.data().members.includes(myUid)) {
        return res.status(403).json({ error: "このチャットで通話を開始する権限がありません。" });
      }
    }

    const now = Date.now();
    const existing = activeCalls.get(chatId);
    if (existing && existing.status !== "ended" && (now - existing.startedAt < 7200000)) {
      if (!existing.participants.some(p => p.uid === myUid)) {
        existing.participants.push({ uid: myUid, username: myUsername, joinedAt: now });
      }
      return res.json({ ok: true, call: existing, isNew: false });
    }

    // 鬼電防止（同じ相手への連続発信・終了直後のかけ直しを止める）
    const spam = callSpamCheck(myUid, chatId, settings);
    if (spam.blocked) {
      return res.status(429).json({
        error: spam.reason === "rate"
          ? `短時間に何度も発信できません。あと${spam.retryAfterSec}秒待ってね`
          : `かけ直しは${spam.retryAfterSec}秒待ってからにしよう（連続発信はできません）`,
        retryAfterSec: spam.retryAfterSec,
        reason: spam.reason,
        callBlocked: true
      });
    }
    markCallStart(myUid, chatId);

    const callObj = {
      callId: "call_" + now + "_" + Math.random().toString(36).substring(2, 7),
      chatId,
      callerUid: myUid,
      callerName: myUsername,
      status: "ringing", // "ringing" | "connected" | "ended"
      startedAt: now,
      connectedAt: null,
      endedAt: null,
      participants: [{ uid: myUid, username: myUsername, joinedAt: now }],
      signals: {} // uid -> array of signals
    };

    activeCalls.set(chatId, callObj);

    // チャットに無料通話開始メッセージを自動投稿
    const chatRef = db.collection("chats").doc(chatId);
    await chatRef.collection("messages").add({
      chatId,
      senderUid: myUid,
      senderName: myUsername,
      type: "call_invite",
      text: `📞 ${myUsername}が無料通話を開始しました`,
      readBy: [myUid],
      unsent: false,
      callId: callObj.callId,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    }).catch(e => console.warn("Call invite msg error:", e.message));

    messageCache.delete(chatId);

    return res.json({ ok: true, call: callObj, isNew: true });
  } catch (err) {
    console.error("Call start error:", err);
    return res.status(500).json({ error: "通話の開始に失敗しました。" });
  }
});

// ☎️ 通話用の ICE サーバー一覧（TURN 付き）をクライアントへ渡す。
//   ・TURN の API キーはサーバー側の環境変数だけに置き、クライアントの JS には絶対に出さない。
//   ・METERED_TURN_DOMAIN / METERED_TURN_API_KEY が未設定・取得失敗のときは
//     従来どおり公開 STUN 4系統へフォールバックする（通話自体は今までどおり動く）。
//   ・取得ロジックは lib/turn-ice.js（テスト: tests/turn-ice.test.js）
//   ※ /api/calls/:chatId より先に登録する（後だと chatId="ice-servers" と解釈される）
const getCallIceServers = createIceServersProvider();
app.get("/api/calls/ice-servers", requireLogin, async (req, res) => {
  const result = await getCallIceServers();
  return res.json({ ok: true, turn: result.turn, iceServers: result.iceServers });
});

// 📞 自分あての着信中一覧（どのトークを見ていても着信に気づけるようにする）
//   ・以前は「開いているトーク」の着信しか鳴らず、トーク一覧や別トークでは
//     受話できなかった。ここで横断的に拾ってクライアントがモーダルを出す。
//   ※ /api/calls/:chatId より先に登録する（後だと chatId="incoming" と解釈される）
app.get("/api/calls/incoming", requireLogin, async (req, res) => {
  const myUid = req.user.uid;
  const ringing = [];
  for (const [chatId, call] of activeCalls.entries()) {
    if (!call || call.status !== "ringing") continue;
    if (call.callerUid === myUid) continue;
    if (call.rejectedBy && call.rejectedBy.includes(myUid)) continue;
    if ((call.participants || []).some((p) => p && p.uid === myUid)) continue;
    let ok = false;
    try { ok = await checkChatAccess(chatId, myUid); } catch (_) { ok = false; }
    if (!ok) continue;
    ringing.push({
      chatId,
      callId: call.callId,
      callerUid: call.callerUid,
      callerName: call.callerName,
      startedAt: call.startedAt,
      status: call.status
    });
  }
  return res.json({ ok: true, calls: ringing, serverTime: Date.now() });
});

app.get("/api/calls/:chatId", requireLogin, async (req, res) => {
  const chatId = req.params.chatId;
  const myUid = req.user.uid;
  // 🔐 参加していないトークの通話（相手のSDP/ICEを含む）を見られないように
  if (!(await checkChatAccess(chatId, myUid))) {
    return res.status(403).json({ error: "このチャットへの参加権限がありません。" });
  }
  const call = activeCalls.get(chatId);
  if (!call || call.status === "ended") {
    return res.json({ ok: true, call: null });
  }
  const mySignals = call.signals[myUid] || [];
  call.signals[myUid] = []; // 取得済みシグナルをクリア
  return res.json({ ok: true, call, signals: mySignals });
});

// ❌ 着信拒否（サーバーに伝えて通話オブジェクトを片付ける）
//   ・以前はモーダルを閉じるだけで、呼び出し側は鳴り続け・通話が2時間残り
//     「既存の通話」として返るため、その後かけ直せなくなっていた。
app.post("/api/calls/:chatId/reject", requireLogin, async (req, res) => {
  const chatId = req.params.chatId;
  const myUid = req.user.uid;
  if (!(await checkChatAccess(chatId, myUid))) {
    return res.status(403).json({ error: "このチャットへの参加権限がありません。" });
  }
  const call = activeCalls.get(chatId);
  if (!call || call.status === "ended") {
    return res.json({ ok: true, message: "通話はもう終わっています。", call: null });
  }
  if (call.callerUid === myUid) {
    // 自分がかけた通話をやめる場合は「終了」と同じ扱い
    activeCalls.delete(chatId);
    return res.json({ ok: true, message: "通話をとりやめました。", call: null });
  }
  // 呼ばれた側の拒否：通話そのものを消す（呼び出し側のポーリングが「終了」を拾う）
  activeCalls.delete(chatId);
  try {
    const chatRef = db.collection("chats").doc(chatId);
    const myDoc = await db.collection("users").doc(myUid).get();
    const myName = myDoc.exists ? (myDoc.data().username || "相手") : "相手";
    await chatRef.collection("messages").add({
      chatId,
      senderUid: "system",
      senderName: "通話",
      type: "system",
      text: `📞 ${myName}が着信を拒否しました`,
      readBy: [myUid],
      unsent: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });
    bumpChatVersion(chatId);
  } catch (_) {}
  return res.json({ ok: true, message: "着信を拒否しました。", call: null });
});

app.post("/api/calls/:chatId/join", requireLogin, async (req, res) => {
  const chatId = req.params.chatId;
  const myUid = req.user.uid;
  if (!(await checkChatAccess(chatId, myUid))) {
    return res.status(403).json({ error: "このチャットへの参加権限がありません。" });
  }
  const call = activeCalls.get(chatId);
  if (!call || call.status === "ended") {
    return res.status(404).json({ error: "通話は終了しているか存在しません。" });
  }

  const userDoc = await db.collection("users").doc(myUid).get();
  const myUsername = userDoc.exists ? (userDoc.data().username || "ユーザー") : "ユーザー";

  if (!call.participants.some(p => p.uid === myUid)) {
    call.participants.push({ uid: myUid, username: myUsername, joinedAt: Date.now() });
  }
  call.status = "connected";
  if (!call.connectedAt) call.connectedAt = Date.now();

  return res.json({ ok: true, call });
});

app.post("/api/calls/:chatId/signal", requireLogin, async (req, res) => {
  const chatId = req.params.chatId;
  const myUid = req.user.uid;
  if (!(await checkChatAccess(chatId, myUid))) {
    return res.status(403).json({ error: "このチャットへの参加権限がありません。" });
  }
  const call = activeCalls.get(chatId);
  if (!call || call.status === "ended") {
    // 相手が拒否・終了した直後に届く ICE/offer は「もう終わった通話」なので
    // エラー（404）ではなく正常終了として返す（コンソールに通信エラーを残さない）
    return res.json({ ok: true, ended: true });
  }

  const { toUid, signal } = req.body;
  if (toUid && signal) {
    if (!call.signals[toUid]) call.signals[toUid] = [];
    call.signals[toUid].push({ fromUid: myUid, signal, timestamp: Date.now() });
  } else if (signal) {
    call.participants.forEach(p => {
      if (p.uid !== myUid) {
        if (!call.signals[p.uid]) call.signals[p.uid] = [];
        call.signals[p.uid].push({ fromUid: myUid, signal, timestamp: Date.now() });
      }
    });
  }
  return res.json({ ok: true });
});

app.post("/api/calls/:chatId/end", requireLogin, async (req, res) => {
  const chatId = req.params.chatId;
  const myUid = req.user.uid;
  if (!(await checkChatAccess(chatId, myUid))) {
    return res.status(403).json({ error: "このチャットへの参加権限がありません。" });
  }
  const call = activeCalls.get(chatId);

  if (!call || call.status === "ended") {
    return res.json({ ok: true, message: "既に終了しています。" });
  }

  const now = Date.now();
  call.status = "ended";
  call.endedAt = now;
  try { callEndedAt.set(`${myUid}:${chatId}`, now); } catch (_) {}
  const durationSec = call.connectedAt ? Math.floor((now - call.connectedAt) / 1000) : 0;
  const mins = String(Math.floor(durationSec / 60)).padStart(2, "0");
  const secs = String(durationSec % 60).padStart(2, "0");
  const durationStr = `${mins}:${secs}`;

  activeCalls.delete(chatId);

  try {
    const userDoc = await db.collection("users").doc(myUid).get();
    const myUsername = userDoc.exists ? (userDoc.data().username || "ユーザー") : "ユーザー";
    const chatRef = db.collection("chats").doc(chatId);
    await chatRef.collection("messages").add({
      chatId,
      senderUid: "system",
      senderName: "通話",
      type: "system",
      text: `📞 通話が終了しました (${durationSec > 0 ? "通話時間 " + durationStr : "応答なし"})`,
      readBy: call.participants.map(p => p.uid),
      unsent: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });
    messageCache.delete(chatId);
  } catch (e) {
    console.warn("Call end msg error:", e.message);
  }

  const settings = await getAppSettings().catch(() => DEFAULT_SETTINGS);
  return res.json({
    ok: true,
    duration: durationStr,
    nextCallAllowedInSec: Math.max(0, Math.ceil(Number(settings.callCooldownMs ?? 30000) / 1000))
  });
});

// 送信取り消し (LINEと同じ: 権限検証)
app.post("/api/chats/:chatId/messages/:messageId/unsend", requireLogin, async (req, res) => {
  if (!db) {
    return res.status(503).json({ error: "データベースが利用できません。" });
  }

  const { chatId, messageId } = req.params;
  const myUid = req.user.uid;

  try {
    if (!(await checkChatAccess(chatId, myUid))) {
      return res.status(403).json({ error: "このチャットへの参加権限がありません。" });
    }
    const chatRef = db.collection("chats").doc(chatId);
    const msgRef = chatRef.collection("messages").doc(messageId);
    const msgDoc = await msgRef.get();

    if (!msgDoc.exists) {
      return res.status(404).json({ error: "メッセージが見つかりません。" });
    }

    const msgData = msgDoc.data();
    if (msgData.senderUid !== myUid) {
      return res.status(403).json({ error: "自分のメッセージのみ送信取り消しできます。" });
    }

    if (msgData.unsent) {
      return res.json({ ok: true, message: "すでに送信が取り消されています。" });
    }

    messageCache.delete(chatId);
    await msgRef.update({
      unsent: true,
      text: "メッセージの送信を取り消しました",
      imageUrl: null,
      stampId: null,
      gameInvite: null,
      reactions: {},
      replyTo: null,
      unsentAt: admin.firestore.FieldValue.serverTimestamp()
    });

    // 🧠 実際に返しているメモリキャッシュも同時に書き換える（これをしないと
    //    「取り消したのに消えない」＝ETag が変わらず再描画されない）
    patchMemoryMessage(chatId, messageId, {
      unsent: true,
      text: "メッセージの送信を取り消しました",
      imageUrl: null,
      stampId: null,
      gameInvite: null,
      reactions: {},
      replyTo: null
    });

    const chatDoc = await chatRef.get();
    if (chatDoc.exists) {
      const cData = chatDoc.data();
      if (cData.lastMessage && cData.lastMessage.id === messageId) {
        await chatRef.update({
          "lastMessage.unsent": true,
          "lastMessage.text": "メッセージの送信を取り消しました"
        });
      }
      if (cData.announcement && cData.announcement.messageId === messageId) {
        await chatRef.update({ announcement: null });
      }
    }

    return res.json({ ok: true, message: "送信を取り消しました。" });
  } catch (error) {
    console.error("送信取り消しエラー:", error);
    return res.status(500).json({ error: "送信取り消しに失敗しました。" });
  }
});

// メッセージ完全物理削除
app.delete("/api/chats/:chatId/messages/:messageId", requireLogin, async (req, res) => {
  if (!db) {
    return res.status(503).json({ error: "データベースが利用できません。" });
  }

  const { chatId, messageId } = req.params;
  const myUid = req.user.uid;

  try {
    const chatRef = db.collection("chats").doc(chatId);
    const msgRef = chatRef.collection("messages").doc(messageId);
    const msgDoc = await msgRef.get();

    if (!msgDoc.exists) {
      return res.status(404).json({ error: "メッセージが見つかりません。" });
    }

    const msgData = msgDoc.data();
    const isAdmin = await isUserAdmin(myUid, req.user);
    if (msgData.senderUid !== myUid && !isAdmin) {
      return res.status(403).json({ error: "自分のメッセージまたは管理者のみ削除できます。" });
    }

    await msgRef.delete();
    messageCache.delete(chatId);
    removeMemoryMessage(chatId, messageId);

    const chatDoc = await chatRef.get();
    if (chatDoc.exists) {
      const cData = chatDoc.data();
      if (cData.lastMessage && cData.lastMessage.id === messageId) {
        const prevSnap = await chatRef
          .collection("messages")
          .orderBy("createdAt", "desc")
          .limit(1)
          .get();

        if (!prevSnap.empty) {
          const prevMsg = prevSnap.docs[0].data();
          await chatRef.update({
            lastMessage: {
              id: prevSnap.docs[0].id,
              text: prevMsg.text || "",
              senderName: prevMsg.senderName || "",
              createdAt: prevMsg.createdAt || null
            }
          });
        } else {
          await chatRef.update({ lastMessage: null });
        }
      }
      if (cData.announcement && cData.announcement.messageId === messageId) {
        await chatRef.update({ announcement: null });
      }
    }

    return res.json({ ok: true, message: "メッセージを完全に削除しました。" });
  } catch (error) {
    console.error("メッセージ完全削除エラー:", error);
    return res.status(500).json({ error: "メッセージの削除に失敗しました。" });
  }
});

// リアクション (LINE風スタンプリアクション)
app.post("/api/chats/:chatId/messages/:messageId/reactions", requireLogin, async (req, res) => {
  if (!db) {
    return res.status(503).json({ error: "データベースが利用できません。" });
  }

  const { chatId, messageId } = req.params;
  const myUid = req.user.uid;
  const emoji = String(req.body.emoji || "").trim();

  const allowedEmojis = ["👍", "❤️", "😂", "😮", "😢", "🙏", "🔥", "🎉"];
  if (!allowedEmojis.includes(emoji)) {
    return res.status(400).json({ error: "無効なリアクションです。" });
  }

  try {
    // 🔐 参加しているトークのメッセージだけにリアクションできる
    if (!(await checkChatAccess(chatId, myUid))) {
      return res.status(403).json({ error: "このチャットへの参加権限がありません。" });
    }
    const msgRef = db.collection("chats").doc(chatId).collection("messages").doc(messageId);
    const msgDoc = await msgRef.get();

    if (!msgDoc.exists) {
      return res.status(404).json({ error: "メッセージが見つかりません。" });
    }

    if (msgDoc.data().unsent) {
      return res.status(400).json({ error: "送信取り消しされたメッセージにはリアクションできません。" });
    }

    const currentReactions = msgDoc.data().reactions || {};
    let uids = currentReactions[emoji] ? [...currentReactions[emoji]] : [];

    if (uids.includes(myUid)) {
      uids = uids.filter((u) => u !== myUid);
    } else {
      uids.push(myUid);
    }

    if (uids.length === 0) {
      delete currentReactions[emoji];
    } else {
      currentReactions[emoji] = uids;
    }

    await msgRef.update({ reactions: currentReactions });
    messageCache.delete(chatId);
    // メモリ側も更新（これをしないとリアクションが画面に出ない）
    patchMemoryMessage(chatId, messageId, { reactions: currentReactions });
    return res.json({ ok: true, reactions: currentReactions });
  } catch (error) {
    console.error("リアクションエラー:", error);
    return res.status(500).json({ error: "リアクションの更新に失敗しました。" });
  }
});

// アナウンス (ピン留め)
//   🔐 2026-12-01: 権限チェックが無く、ログインしていれば誰でも
//      全員グループのピン留めを消したり付けたりできた。
//      → 全員グループは管理者のみ、それ以外はそのトークの参加者だけ。
app.post("/api/chats/:chatId/announcement", requireLogin, async (req, res) => {
  if (!db) {
    return res.status(503).json({ error: "データベースが利用できません。" });
  }

  const chatId = req.params.chatId;
  const myUid = req.user.uid;
  const { messageId, clear } = req.body;

  try {
    if (chatId === "all_members") {
      if (!(await isUserAdmin(myUid, req.user))) {
        return res.status(403).json({ error: "全員グループのお知らせは管理者だけが変更できます。" });
      }
    } else if (!(await checkChatAccess(chatId, myUid))) {
      return res.status(403).json({ error: "このチャットへの参加権限がありません。" });
    }

    const chatRef = db.collection("chats").doc(chatId);

    if (clear) {
      await chatRef.update({ announcement: null });
      bumpChatVersion(chatId);
      return res.json({ ok: true, announcement: null });
    }

    const msgDoc = await chatRef.collection("messages").doc(messageId).get();
    if (!msgDoc.exists || msgDoc.data().unsent) {
      return res.status(400).json({ error: "このメッセージはアナウンスに設定できません。" });
    }

    const data = msgDoc.data();
    const announcement = {
      messageId,
      text: data.text || (data.type === "image" ? "[画像]" : "[スタンプ]"),
      senderName: data.senderName,
      pinnedAt: Date.now()
    };

    await chatRef.update({ announcement });
    bumpChatVersion(chatId);
    return res.json({ ok: true, announcement });
  } catch (error) {
    console.error("アナウンス設定エラー:", error);
    return res.status(500).json({ error: "アナウンスの設定に失敗しました。" });
  }
});

// グループメンバー招待
app.post("/api/chats/:chatId/members", requireLogin, async (req, res) => {
  if (!db) {
    return res.status(503).json({ error: "データベースが利用できません。" });
  }

  const chatId = req.params.chatId;
  const myUid = req.user.uid;
  const { memberUids } = req.body;

  if (!Array.isArray(memberUids) || memberUids.length === 0) {
    return res.status(400).json({ error: "追加するメンバーを選択してください。" });
  }

  try {
    const chatRef = db.collection("chats").doc(chatId);
    const chatDoc = await chatRef.get();

    if (!chatDoc.exists) {
      return res.status(404).json({ error: "チャットが見つかりません。" });
    }

    const chatData = chatDoc.data();
    if (chatData.type !== "group") {
      return res.status(400).json({ error: "グループチャットでのみメンバーを追加できます。" });
    }

    if (!chatData.members.includes(myUid)) {
      return res.status(403).json({ error: "このグループのメンバーではありません。" });
    }

    const myUserDoc = await db.collection("users").doc(myUid).get();
    const myUsername = myUserDoc.exists ? myUserDoc.data().username : "ユーザー";

    const newMembers = memberUids.filter((uid) => !chatData.members.includes(uid));
    if (newMembers.length === 0) {
      return res.status(400).json({ error: "指定されたユーザーは全員すでに追加されています。" });
    }

    const addedUsernames = [];
    const newMemberInfo = { ...(chatData.memberInfo || {}) };

    for (const uid of newMembers) {
      const uDoc = await db.collection("users").doc(uid).get();
      const uName = uDoc.exists ? uDoc.data().username : "ユーザー";
      addedUsernames.push(uName);
      newMemberInfo[uid] = { username: uName, joinedAt: Date.now() };
    }

    const updatedMembers = [...chatData.members, ...newMembers];
    await chatRef.update({
      members: updatedMembers,
      memberInfo: newMemberInfo
    });
    applyChatDocument(chatId, { members: updatedMembers, memberInfo: newMemberInfo });

    await chatRef.collection("messages").add({
      chatId,
      senderUid: "system",
      senderName: "システム",
      type: "system",
      text: `${myUsername}が${addedUsernames.join("、")}を招待しました`,
      readBy: updatedMembers,
      unsent: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    return res.json({ ok: true, members: updatedMembers, memberInfo: newMemberInfo });
  } catch (error) {
    console.error("メンバー追加エラー:", error);
    return res.status(500).json({ error: "メンバーの追加に失敗しました。" });
  }
});

// グループ退会
app.post("/api/chats/:chatId/leave", requireLogin, async (req, res) => {
  if (!db) {
    return res.status(503).json({ error: "データベースが利用できません。" });
  }

  const chatId = req.params.chatId;
  const myUid = req.user.uid;

  try {
    const chatRef = db.collection("chats").doc(chatId);
    const chatData = await getChatDocData(chatId);

    if (!chatData) {
      return res.status(404).json({ error: "チャットが見つかりません。" });
    }

    if (chatData.type !== "group") {
      return res.status(400).json({ error: "グループチャットでのみ退会できます。" });
    }

    if (!chatData.members.includes(myUid)) {
      return res.status(400).json({ error: "このグループに参加していません。" });
    }

    const userDoc = await db.collection("users").doc(myUid).get();
    const myUsername = userDoc.exists ? userDoc.data().username : "ユーザー";

    const updatedMembers = chatData.members.filter((uid) => uid !== myUid);
    await chatRef.update({
      members: updatedMembers
    });
    applyChatDocument(chatId, { members: updatedMembers });

    await chatRef.collection("messages").add({
      chatId,
      senderUid: "system",
      senderName: "システム",
      type: "system",
      text: `${myUsername}がグループを退会しました`,
      readBy: updatedMembers,
      unsent: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    return res.json({ ok: true, message: "グループを退会しました。" });
  } catch (error) {
    console.error("グループ退会エラー:", error);
    return res.status(500).json({ error: "グループの退会に失敗しました。" });
  }
});


// ====================================================
// ⭐ LINE Unlimited 新機能 API群 (プロフィールBGM, アルバム, ノート, 投票, 日程調整, VOOM)
// ====================================================

// フル尺音源（1曲まるごと）の解決: SoundCloud → Audius の順に探す
app.get("/api/music/full", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "no-store");
  try {
    const { resolveFull } = require("./lib/music-full");
    const out = await resolveFull({
      artist: req.query.artist,
      title: req.query.title,
      album: req.query.album,
      durationSec: Number(req.query.duration || 0) || 0
    });
    return res.json(out);
  } catch (err) {
    return res.status(500).json({ ok: false, why: String(err && err.message || err).slice(0, 150) });
  }
});

// リアルタイムのトレンドチャート（Apple Music / iTunes 公式RSS）
// 🎵 J-POPトレンド (genre=27) / 🎤 HipHopトレンド (genre=18) を本物のランキングから作る。
// 学校iPad（i-フィルター）でも自ドメイン経由で取れるよう、取得はサーバー側で行う。
app.get("/api/music/trends", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "public, max-age=300");
  try {
    const { getTrends } = require("./lib/music-trends");
    const out = await getTrends(req.query.genre);
    return res.json(out);
  } catch (err) {
    return res.status(200).json({ ok: false, why: String(err && err.message || err).slice(0, 150) });
  }
});

// YouTube の候補動画を返す（画面側の埋め込みプレーヤー用）
// サーバー側で音声ストリームを取れない（データセンターIPのYouTube遮断）ため、
// 「どの動画を鳴らすか」だけをサーバーで決めて、再生は端末のブラウザで行う。
app.get("/api/music/ytsearch", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "no-store");
  try {
    const { ytFind } = require("./lib/music-full");
    const out = await ytFind({
      artist: req.query.artist,
      title: req.query.title,
      durationSec: Number(req.query.duration || 0) || 0
    });
    return res.json(out);
  } catch (err) {
    return res.status(500).json({ ok: false, why: String(err && err.message || err).slice(0, 150) });
  }
});

// フル尺実体の中継（Range対応・iOS/iPad Safariがシークできるように）
app.get("/api/music/fullfile", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const src = String(req.query.src || "soundcloud");
  const id = String(req.query.id || "").trim();
  if (!id) return res.status(400).send("id required");
  // YouTube 由来は実体を抱えず、レンジ対応のストリーム中継へ逃がす（
  // 音声は itag=140 の m4a。iOS Safari でもそのままシークできる）
  if (src === "youtube") {
    try {
      const mod = require("./lib/music-full");
      const audio = await mod.ytAudioUrl(id);
      if (!audio || !audio.url) return res.status(502).json({ ok: false, error: "音声ストリームを取得できませんでした" });
      res.setHeader("Cache-Control", "private, max-age=60");
      return res.redirect(`/api/tube/proxy-stream?url=${encodeURIComponent(audio.url)}`);
    } catch (err) {
      return res.status(502).json({ ok: false, error: String(err && err.message || err).slice(0, 150) });
    }
  }
  // Bilibili は未キャッシュなら全体ダウンロードを待たず、CDN からそのまま流す
  // （最初の音が届くまで 27秒かかった例があったため。Range はそのまま引き継ぐ）。
  if (src === "bilibili") {
    try {
      const mod = require("./lib/music-full");
      if (typeof mod.bilibiliStreamResponse === "function") {
        const handled = await mod.bilibiliStreamResponse(id, req, res);
        if (handled) return;
      }
    } catch (e) {
      if (!res.headersSent) {
        console.warn("bilibili stream fallback:", String(e && e.message || e).slice(0, 120));
      } else {
        return;
      }
    }
  }
  try {
    const mod = require("./lib/music-full");
    const info = src === "audius" ? await mod.audiusFile(id)
      : src === "bilibili" ? await mod.bilibiliFile(id)
      : src === "kugou" ? await mod.kugouFile(id)
      : src === "kuwo" ? await mod.kuwoFile(id)
      : await mod.soundcloudFile(id);
    const size = info.size;
    res.setHeader("Accept-Ranges", "bytes");
    // 実ファイルの拡張子に合わせる（SoundCloudはprogressive配信だとmp3になる）
    res.setHeader("Content-Type", String(info.path).endsWith(".mp3") ? "audio/mpeg" : "audio/mp4");
    res.setHeader("Cache-Control", "public, max-age=3600");
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(String(range));
      let start = m ? parseInt(m[1], 10) : 0;
      let end = m && m[2] ? parseInt(m[2], 10) : size - 1;
      if (!Number.isFinite(start) || start < 0) start = 0;
      if (!Number.isFinite(end) || end >= size) end = size - 1;
      if (start > end) {
        res.status(416);
        res.setHeader("Content-Range", `bytes */${size}`);
        return res.end();
      }
      res.status(206);
      res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
      res.setHeader("Content-Length", String(end - start + 1));
      return fs.createReadStream(info.path, { start, end }).pipe(res);
    }
    res.setHeader("Content-Length", String(size));
    return fs.createReadStream(info.path).pipe(res);
  } catch (err) {
    return res.status(502).json({ ok: false, error: String(err && err.message || err).slice(0, 150) });
  }
});

// Apple Music (iTunes Search API) 30秒試聴・曲検索プロキシ (ちゅこミュージック & yaju&king & プロフィールBGM共用)
app.get("/api/music/search", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const query = String(req.query.q || req.query.term || "STUTS Kaneee").trim();
  if (!query) return res.json({ ok: true, tracks: [], results: [] });

  try {
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&country=jp&entity=song&limit=30`;
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) {
      return res.status(response.status).json({ error: "音楽の検索に失敗しました。" });
    }
    const data = await response.json();
    const songs = (data.results || []).map(item => ({
      id: item.trackId,
      trackId: item.trackId,
      title: item.trackName,
      trackName: item.trackName,
      artist: item.artistName,
      artistName: item.artistName,
      album: item.collectionName || "",
      collectionName: item.collectionName || "",
      artwork: item.artworkUrl100 ? item.artworkUrl100.replace("100x100bb", "600x600bb") : "",
      artworkUrl: item.artworkUrl100 ? item.artworkUrl100.replace("100x100bb", "600x600bb") : "",
      previewUrl: item.previewUrl || "",
      durationMs: item.trackTimeMillis || 30000,
      releaseDate: item.releaseDate ? item.releaseDate.slice(0, 10) : "",
      trackViewUrl: item.trackViewUrl || ""
    }));

    // iTunes（Apple Music）に無い曲を補う: サーバー側の音源（Bilibili / Kugou）からも探す。
    // 例: 安室奈美恵は配信停止中で iTunes では一切ヒットしないため、検索結果に出す。
    let extra = [];
    try {
      const { searchServerSources } = require("./lib/music-full");
      // 「justyouandi」のような空白無しの連結英字でも見つけられるように、
      // iTunes が返した正式表記のタイトル（Just You And I）でも探す。
      // また「(Originally performed by 安室奈美恵)」から原曲アーティスト名を拾って、
      // 「安室奈美恵 Just You and I」でも探し、その候補を上位に出す。
      const stripParen = (s) => String(s || "").replace(/[（(\[【][^）)\]】]*[）)\]】]/g, " ").replace(/\s+/g, " ").trim();
      const canonTitles = [];
      for (const s of songs) {
        const t = stripParen(s.title);
        if (t && t.length >= 2 && !canonTitles.includes(t)) canonTitles.push(t);
        if (canonTitles.length >= 3) break;
      }
      const originArtists = [];
      for (const s of songs) {
        const m = String((s.title || "") + " " + (s.album || "")).match(/originally\s+(?:performed|recorded)\s+by\s+([^)\]\[]+)/i);
        const name = m && m[1] ? m[1].replace(/\s+/g, " ").trim() : "";
        if (name && !originArtists.includes(name)) originArtists.push(name);
      }
      const queries = [query, ...canonTitles];
      for (const a of originArtists.slice(0, 2)) {
        for (const t of canonTitles.slice(0, 2)) queries.push(a + " " + t);
      }
      extra = await searchServerSources(queries, 8, { artistHints: originArtists, titles: canonTitles });
    } catch (e) {
      console.warn("music search supplement failed:", String(e && e.message || e).slice(0, 120));
    }
    const normKey = (s) => String(s || "").toLowerCase().replace(/[^0-9a-z\u3040-\u30ff\u3400-\u9fff]+/g, "");
    const seenKeys = new Set(songs.map(s => normKey(s.artist) + "|" + normKey(s.title)));
    const serverItems = [];
    for (const item of extra) {
      const key = normKey(item.artist) + "|" + normKey(item.title);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      serverItems.push({
        ...item,
        trackId: item.id,
        trackName: item.title,
        artistName: item.artist,
        collectionName: item.album || "",
        artworkUrl: item.artwork || "",
        trackTimeMillis: item.durationMs || 0,
        // この曲はサーバー側の音源をそのままフル再生できる（画面は source/sourceId を使う）
        serverSource: true,
        fullSource: item.source,
        fullUrl: `/api/music/fullfile?src=${encodeURIComponent(item.source)}&id=${encodeURIComponent(item.sourceId)}`
      });
    }
    // Apple Music に無い曲を取りこぼさないよう、先頭寄りに差し込む（iTunesの上位2件の次）
    if (serverItems.length) songs.splice(2, 0, ...serverItems);

    return res.json({
      ok: true,
      tracks: songs,
      results: songs,
      ...(req.query.debug === "1" ? { debug: require("./lib/music-full").searchDebugInfo() } : {})
    });
  } catch (err) {
    console.error("Music search error:", err);
    return res.status(500).json({ error: "音楽の取得に失敗しました。" });
  }
});

// 自分のプロフィール取得
app.get("/api/users/me", requireLogin, async (req, res) => {
  if (!db) return res.status(503).json({ error: "データベース未接続" });
  try {
    const userDoc = await db.collection("users").doc(req.user.uid).get();
    if (!userDoc.exists) {
      return res.status(404).json({ error: "ユーザー情報が見つかりません。" });
    }
    const data = userDoc.data();
    const isAdmin = await isUserAdmin(req.user.uid, data).catch(() => false);
    return res.json({
      user: {
        uid: req.user.uid,
        username: data.username || "ユーザー",
        statusMessage: data.statusMessage || "",
        photoURL: data.photoURL || null,
        coverUrl: data.coverUrl || null,
        bgm: data.bgm || null,
        bio: data.bio || "",
        isAdmin
      }
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get("/api/users/:uid", requireLogin, async (req, res) => {
  if (!db) return res.status(503).json({ error: "データベース未接続" });
  try {
    const userDoc = await db.collection("users").doc(req.params.uid).get();
    if (!userDoc.exists) {
      return res.status(404).json({ error: "ユーザーが見つかりません。" });
    }
    const data = userDoc.data();
    return res.json({
      user: {
        uid: req.params.uid,
        username: data.username || "ユーザー",
        statusMessage: data.statusMessage || "",
        bio: data.bio || "",
        photoURL: data.photoURL || null,
        coverUrl: data.coverUrl || null,
        bgm: data.bgm || null
      }
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ユーザープロフィール詳細更新 (ユーザー名・ステメ・アイコン・BGM・フォント・テーマ)
app.put("/api/users/profile", requireLogin, async (req, res) => {
  if (!db) return res.status(503).json({ error: "データベース未接続" });
  const myUid = req.user.uid;
  const { statusMessage, bgm, font, theme, coverUrl, photoURL, username } = req.body;

  try {
    const userRef = db.collection("users").doc(myUid);
    const userDoc = await userRef.get();
    if (!userDoc.exists) return res.status(404).json({ error: "ユーザーが見つかりません。" });

    const currentData = userDoc.data();
    const updateData = {};

    // ユーザー名変更の厳格なバリデーション & 重複検証
    if (username !== undefined) {
      const newUsername = String(username).trim().normalize("NFKC");
      if (!/^[\p{L}\p{N}_-]{2,20}$/u.test(newUsername)) {
        return res.status(400).json({
          error: "ユーザー名は2〜20文字で入力してください（文字・数字・_・-が使用可能）。"
        });
      }

      const oldUsername = currentData.username || "";
      const newKey = normalizeUsernameKey(newUsername);
      const oldKey = normalizeUsernameKey(oldUsername);
      if (newKey !== oldKey) {
        const newRef = db.collection("usernames").doc(newKey);
        const oldRef = oldKey ? db.collection("usernames").doc(oldKey) : null;

        await db.runTransaction(async (transaction) => {
          const newDoc = await transaction.get(newRef);
          if (newDoc.exists && newDoc.data().uid !== myUid) {
            throw new Error("USERNAME_TAKEN");
          }
          transaction.set(newRef, {
            uid: myUid,
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
          });
          if (oldRef) {
            // 旧ユーザー名は削除せず「別名（エイリアス）」として残す。
            // これを消すと、名前を変えた人が古いIDでログインしたときに
            // 「ユーザー名またはパスワードが違います」になってしまうため。
            transaction.set(oldRef, {
              uid: myUid,
              aliasOf: newKey,
              updatedAt: admin.firestore.FieldValue.serverTimestamp()
            });
          }
        });
      }

      updateData.username = newUsername;
      if (auth) {
        await auth.updateUser(myUid, { displayName: newUsername }).catch(() => {});
      }
    }

    if (statusMessage !== undefined) updateData.statusMessage = String(statusMessage).slice(0, 100);
    if (req.body.bio !== undefined) updateData.bio = String(req.body.bio).slice(0, 300);
    if (bgm !== undefined) updateData.bgm = bgm;
    if (font !== undefined) updateData.font = String(font).slice(0, 50);
    if (theme !== undefined) updateData.theme = String(theme).slice(0, 50);
    if (coverUrl !== undefined) updateData.coverUrl = String(coverUrl).slice(0, 1000);
    if (photoURL !== undefined) updateData.photoURL = String(photoURL).slice(0, 2000000);

    updateData.updatedAt = Date.now();
    await userRef.set(updateData, { merge: true });

    // 名前が変わったら、古い名前が残らないようキャッシュ破棄 + 各チャットの表示用データを書き戻す
    if (updateData.username && updateData.username !== (currentData.username || "")) {
      invalidateUserNamesCache();
      setCachedUserName(myUid, updateData.username);
      // メモリ上の一覧インデックスにも改名を反映（一覧の名前を即時に）
      for (const [cid, cdata] of chatsIndex.map.entries()) {
        if (cdata && cdata.memberInfo && cdata.memberInfo[myUid]) {
          applyChatDocument(cid, { memberInfo: { [myUid]: { ...cdata.memberInfo[myUid], username: updateData.username } } });
        }
        if (cdata && cdata.lastMessage && cdata.lastMessage.senderUid === myUid) {
          applyChatDocument(cid, { lastMessage: { senderName: updateData.username } });
        }
      }
      await syncRenamedUserInChats(myUid, updateData.username).catch(() => {});
    }

    return res.json({ ok: true, profile: { ...currentData, ...updateData } });
  } catch (err) {
    if (err.message === "USERNAME_TAKEN") {
      return res.status(409).json({ error: "このユーザー名はすでに使われています。" });
    }
    return res.status(500).json({ error: err.message });
  }
});

// アルバム一覧取得 (チャット参加者権限検証)
app.get("/api/chats/:chatId/albums", requireLogin, async (req, res) => {
  if (!db) return res.status(503).json({ error: "データベース未接続" });
  const myUid = req.user.uid;
  try {
    if (!(await checkChatAccess(req.params.chatId, myUid))) {
      return res.status(403).json({ error: "このチャットへのアクセス権限がありません。" });
    }
    const albumsRef = db.collection("chats").doc(req.params.chatId).collection("albums").orderBy("createdAt", "desc");
    const snap = await albumsRef.get();
    const albums = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    return res.json({ albums });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// アルバム作成
app.post("/api/chats/:chatId/albums", requireLogin, async (req, res) => {
  if (!db) return res.status(503).json({ error: "データベース未接続" });
  const myUid = req.user.uid;
  const { title, photos } = req.body;
  if (!title) return res.status(400).json({ error: "アルバム名を入力してください。" });

  try {
    if (!(await checkChatAccess(req.params.chatId, myUid))) {
      return res.status(403).json({ error: "このチャットへのアクセス権限がありません。" });
    }
    const albumData = {
      title: String(title).slice(0, 50),
      photos: Array.isArray(photos) ? photos.slice(0, 100) : [],
      creatorUid: myUid,
      createdAt: Date.now()
    };
    const docRef = await db.collection("chats").doc(req.params.chatId).collection("albums").add(albumData);
    return res.json({ ok: true, album: { id: docRef.id, ...albumData } });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ノート一覧取得
app.get("/api/chats/:chatId/notes", requireLogin, async (req, res) => {
  if (!db) return res.status(503).json({ error: "データベース未接続" });
  const myUid = req.user.uid;
  try {
    if (!(await checkChatAccess(req.params.chatId, myUid))) {
      return res.status(403).json({ error: "このチャットへのアクセス権限がありません。" });
    }
    const notesRef = db.collection("chats").doc(req.params.chatId).collection("notes").orderBy("createdAt", "desc");
    const snap = await notesRef.get();
    const notes = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    return res.json({ notes });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ノート投稿
app.post("/api/chats/:chatId/notes", requireLogin, async (req, res) => {
  if (!db) return res.status(503).json({ error: "データベース未接続" });
  const myUid = req.user.uid;
  const { text, images } = req.body;
  if (!text && (!images || images.length === 0)) return res.status(400).json({ error: "内容を入力してください。" });

  try {
    if (!(await checkChatAccess(req.params.chatId, myUid))) {
      return res.status(403).json({ error: "このチャットへのアクセス権限がありません。" });
    }
    const userDoc = await db.collection("users").doc(myUid).get();
    const authorName = userDoc.exists ? userDoc.data().username : "ユーザー";

    const noteData = {
      authorUid: myUid,
      authorName,
      text: String(text || "").slice(0, 5000),
      images: Array.isArray(images) ? images.slice(0, 20) : [],
      likes: [],
      comments: [],
      createdAt: Date.now()
    };
    const docRef = await db.collection("chats").doc(req.params.chatId).collection("notes").add(noteData);
    return res.json({ ok: true, note: { id: docRef.id, ...noteData } });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ノート いいねトグル
app.post("/api/chats/:chatId/notes/:noteId/like", requireLogin, async (req, res) => {
  if (!db) return res.status(503).json({ error: "データベース未接続" });
  const myUid = req.user.uid;
  try {
    if (!(await checkChatAccess(req.params.chatId, myUid))) {
      return res.status(403).json({ error: "このチャットへのアクセス権限がありません。" });
    }
    const noteRef = db.collection("chats").doc(req.params.chatId).collection("notes").doc(req.params.noteId);
    const snap = await noteRef.get();
    if (!snap.exists) return res.status(404).json({ error: "ノートが見つかりません。" });

    const data = snap.data();
    let likes = Array.isArray(data.likes) ? [...data.likes] : [];
    if (likes.includes(myUid)) {
      likes = likes.filter(u => u !== myUid);
    } else {
      likes.push(myUid);
    }
    await noteRef.update({ likes });
    return res.json({ ok: true, likes });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// 投票一覧取得 & 作成 & 投票
app.get("/api/chats/:chatId/polls", requireLogin, async (req, res) => {
  if (!db) return res.status(503).json({ error: "データベース未接続" });
  const myUid = req.user.uid;
  try {
    if (!(await checkChatAccess(req.params.chatId, myUid))) {
      return res.status(403).json({ error: "このチャットへのアクセス権限がありません。" });
    }
    const snap = await db.collection("chats").doc(req.params.chatId).collection("polls").orderBy("createdAt", "desc").get();
    const polls = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    return res.json({ polls });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/chats/:chatId/polls", requireLogin, async (req, res) => {
  if (!db) return res.status(503).json({ error: "データベース未接続" });
  const myUid = req.user.uid;
  const { title, options } = req.body;
  if (!title || !Array.isArray(options) || options.length < 2) {
    return res.status(400).json({ error: "質問と2つ以上の選択肢を入力してください。" });
  }

  try {
    if (!(await checkChatAccess(req.params.chatId, myUid))) {
      return res.status(403).json({ error: "このチャットへのアクセス権限がありません。" });
    }
    const pollData = {
      title: String(title).slice(0, 100),
      options: options.slice(0, 10).map(opt => ({ text: String(opt).slice(0, 50), votes: [] })),
      creatorUid: myUid,
      closed: false,
      createdAt: Date.now()
    };
    const docRef = await db.collection("chats").doc(req.params.chatId).collection("polls").add(pollData);
    return res.json({ ok: true, poll: { id: docRef.id, ...pollData } });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/chats/:chatId/polls/:pollId/vote", requireLogin, async (req, res) => {
  if (!db) return res.status(503).json({ error: "データベース未接続" });
  const myUid = req.user.uid;
  const { optionIdx } = req.body;

  try {
    if (!(await checkChatAccess(req.params.chatId, myUid))) {
      return res.status(403).json({ error: "このチャットへのアクセス権限がありません。" });
    }
    const pollRef = db.collection("chats").doc(req.params.chatId).collection("polls").doc(req.params.pollId);
    const snap = await pollRef.get();
    if (!snap.exists) return res.status(404).json({ error: "投票が見つかりません。" });

    const data = snap.data();
    const options = (data.options || []).map((opt, idx) => {
      let votes = (opt.votes || []).filter(u => u !== myUid);
      if (idx === optionIdx) votes.push(myUid);
      return { ...opt, votes };
    });

    await pollRef.update({ options });
    return res.json({ ok: true, options });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// イベント・日程調整
app.get("/api/chats/:chatId/events", requireLogin, async (req, res) => {
  if (!db) return res.status(503).json({ error: "データベース未接続" });
  const myUid = req.user.uid;
  try {
    if (!(await checkChatAccess(req.params.chatId, myUid))) {
      return res.status(403).json({ error: "このチャットへのアクセス権限がありません。" });
    }
    const snap = await db.collection("chats").doc(req.params.chatId).collection("events").orderBy("createdAt", "desc").get();
    const events = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    return res.json({ events });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/chats/:chatId/events", requireLogin, async (req, res) => {
  if (!db) return res.status(503).json({ error: "データベース未接続" });
  const myUid = req.user.uid;
  const { title, date, location } = req.body;
  if (!title) return res.status(400).json({ error: "イベント名を入力してください。" });

  try {
    if (!(await checkChatAccess(req.params.chatId, myUid))) {
      return res.status(403).json({ error: "このチャットへのアクセス権限がありません。" });
    }
    const eventData = {
      title: String(title).slice(0, 100),
      date: String(date || "").slice(0, 50),
      location: String(location || "").slice(0, 100),
      attendees: { [myUid]: "join" },
      creatorUid: myUid,
      createdAt: Date.now()
    };
    const docRef = await db.collection("chats").doc(req.params.chatId).collection("events").add(eventData);
    return res.json({ ok: true, event: { id: docRef.id, ...eventData } });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// VOOM (タイムライン) 投稿一覧 & 新規投稿
app.get("/api/voom/posts", requireLogin, async (req, res) => {
  if (!db) return res.status(503).json({ error: "データベース未接続" });
  try {
    const snap = await db.collection("voom_posts").orderBy("createdAt", "desc").limit(30).get();
    // 投稿者名も保存時のスナップショットなので、現在の名前で上書きして返す
    const names = await getUserNamesMap();
    const posts = snap.docs.map(d => {
      const post = { id: d.id, ...d.data() };
      const cur = post.authorUid && names ? names.get(post.authorUid) : null;
      if (cur && cur !== post.authorName) post.authorName = cur;
      return post;
    });
    return res.json({ posts });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/voom/posts", requireLogin, async (req, res) => {
  if (!db) return res.status(503).json({ error: "データベース未接続" });
  const myUid = req.user.uid;
  const { text, imageUrl } = req.body;
  if (!text && !imageUrl) return res.status(400).json({ error: "本文または画像を入力してください。" });

  try {
    const userDoc = await db.collection("users").doc(myUid).get();
    const userData = userDoc.exists ? userDoc.data() : {};
    const authorName = userData.username || "ユーザー";
    const authorAvatar = userData.photoURL || "";

    const postData = {
      authorUid: myUid,
      authorName,
      authorAvatar,
      text: String(text || ""),
      imageUrl: imageUrl ? String(imageUrl) : "",
      likes: [],
      comments: [],
      createdAt: Date.now()
    };
    const docRef = await db.collection("voom_posts").add(postData);
    return res.json({ ok: true, post: { id: docRef.id, ...postData } });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/voom/posts/:postId/like", requireLogin, async (req, res) => {
  if (!db) return res.status(503).json({ error: "データベース未接続" });
  const myUid = req.user.uid;
  try {
    const postRef = db.collection("voom_posts").doc(req.params.postId);
    const snap = await postRef.get();
    if (!snap.exists) return res.status(404).json({ error: "投稿が見つかりません。" });

    const data = snap.data();
    let likes = Array.isArray(data.likes) ? [...data.likes] : [];
    if (likes.includes(myUid)) {
      likes = likes.filter(u => u !== myUid);
    } else {
      likes.push(myUid);
    }
    await postRef.update({ likes });
    return res.json({ ok: true, likes });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// VOOM 投稿削除
app.delete("/api/voom/posts/:postId", requireLogin, async (req, res) => {
  if (!db) return res.status(503).json({ error: "データベース未接続" });
  const myUid = req.user.uid;
  try {
    const docRef = db.collection("voom_posts").doc(req.params.postId);
    const snap = await docRef.get();
    if (!snap.exists) return res.status(404).json({ error: "投稿が見つかりません" });
    const post = snap.data();
    if (post.authorUid !== myUid) {
      return res.status(403).json({ error: "自分の投稿のみ削除できます" });
    }
    await docRef.delete();
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// VOOM 投稿編集
app.put("/api/voom/posts/:postId", requireLogin, async (req, res) => {
  if (!db) return res.status(503).json({ error: "データベース未接続" });
  const myUid = req.user.uid;
  const { text, imageUrl } = req.body;
  try {
    const docRef = db.collection("voom_posts").doc(req.params.postId);
    const snap = await docRef.get();
    if (!snap.exists) return res.status(404).json({ error: "投稿が見つかりません" });
    const post = snap.data();
    if (post.authorUid !== myUid) {
      return res.status(403).json({ error: "自分の投稿のみ編集できます" });
    }
    const updateData = { updatedAt: Date.now() };
    if (text !== undefined) updateData.text = String(text).slice(0, 1000);
    if (imageUrl !== undefined) updateData.imageUrl = String(imageUrl);
    await docRef.update(updateData);
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});


// ==========================================
// AI Worker Proxy (学校iPad等のi-フィルターによるworkers.devドメイン遮断完全回避)
// ==========================================
app.use('/api/ai', (req, res, next) => {
  res.header('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, Origin, User-Agent, X-Requested-With');
  res.header('Access-Control-Max-Age', '86400');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  // ※ Cloudflare Worker (myyajuu-ai-worker) も自身で署名・有効期限を検証する。
  //    ここでは mokori と myyajuu（schoolsns-9d994）の両方のログインを通す。
  next();
}, requireAiLogin, async (req, res) => {

  const targetUrl = 'https://myyajuu-ai-worker.harumei-260329.workers.dev' + req.url;
  try {
    // ⚠ ここで content-length をそのまま渡すと、本文をJSON.stringifyし直した長さと
    //    ずれて fetch が即失敗する（「AIにつながらない」の原因になる）。
    //    接続まわりのヘッダは転送せず、Node側で組み立てさせる。
    const SKIP_HEADERS = new Set(['host', 'content-length', 'connection', 'keep-alive', 'transfer-encoding', 'accept-encoding', 'upgrade', 'te', 'trailer', 'proxy-connection']);
    const fetchHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!SKIP_HEADERS.has(k.toLowerCase())) fetchHeaders[k] = v;
    }
    const fetchOpts = {
      method: req.method,
      headers: fetchHeaders,
      // 返事が返らないまま画面が固まらないように上限を置く（AIの長文生成を待てる90秒）
      signal: AbortSignal.timeout(90000)
    };
    if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
      fetchOpts.body = typeof req.body === 'object' ? JSON.stringify(req.body) : req.body;
      if (!fetchHeaders['content-type']) fetchHeaders['content-type'] = 'application/json';
    }

    const workerResp = await fetch(targetUrl, fetchOpts);
    res.status(workerResp.status);
    for (const [hk, hv] of workerResp.headers.entries()) {
      if (!['access-control-allow-origin', 'content-encoding', 'content-length'].includes(hk.toLowerCase())) {
        res.setHeader(hk, hv);
      }
    }
    const data = await workerResp.arrayBuffer();
    return res.send(Buffer.from(data));
  } catch (err) {
    console.error('AI Proxy Error:', err);
    const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return res.status(502).json({
      error: timedOut ? 'ai_timeout' : 'proxy_error',
      message: timedOut ? 'AIの返事が時間内に返ってきませんでした。' : err.message
    });
  }
});

const port = process.env.PORT || 3000;

// 🚨 未処理の例外・Promise拒否でプロセスが「半分死んだ」状態にならないように
let crashCount = 0;
let crashWindowStart = Date.now();
function noteCrash(kind, detail) {
  const now = Date.now();
  if (now - crashWindowStart > 10 * 60 * 1000) {
    crashWindowStart = now;
    crashCount = 0;
  }
  crashCount++;
  console.error(`[Crash] ${kind}:`, detail);
  // 短時間に何度も壊れるなら、中途半端に動かさず再起動させる（Renderが自動で立ち上げる）
  if (crashCount >= 5) {
    console.error("[Crash] too many failures — restarting process");
    setTimeout(() => process.exit(1), 300);
  }
}

process.on("unhandledRejection", (reason) => {
  noteCrash("Unhandled Rejection", reason && (reason.stack || reason.message || String(reason)));
});

process.on("uncaughtException", (error) => {
  noteCrash("Uncaught Exception", error && (error.stack || error.message || String(error)));
});

// 📊 停止・再デプロイの前に、訪問者カウンターの未保存分を書き出す
//   （Renderはデプロイ時にSIGTERMを送る。待たれても数秒なので短く区切る）
for (const sig of ["SIGTERM", "SIGINT"]) {
  try {
    process.on(sig, () => {
      try {
        statsCounter.stop();
        Promise.resolve(statsCounter.save(true)).catch(() => {}).finally(() => process.exit(0));
        // 保存が返らないときも、デプロイを止めないように最大3秒で終了
        const t = setTimeout(() => process.exit(0), 3000);
        if (t.unref) t.unref();
      } catch (_) {
        process.exit(0);
      }
    });
  } catch (_) {}
}


function isBlockedHost(host) {
  if (!host) return true;
  const h = host.toLowerCase().trim();
  if (['localhost', '127.0.0.1', '0.0.0.0', '::1'].includes(h)) return true;
  if (h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.localhost')) return true;
  if (/^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  return false;
}

// 🎮 Poki のサイトロック（このゲームは公式サイトの中だけで起動する）用の案内ページ
function renderPokiLockPage(originalUrl, inFrame) {
  const mirrors = [
    { href: "/api/proxy?url=" + encodeURIComponent("https://anonymousbirb5100.github.io/drive-mad/drive-mad-new/"), label: "🚗 Drive Mad" },
    { href: "/api/proxy?url=" + encodeURIComponent("https://10minutestilldawnonline.github.io/a77/level-devil/"), label: "😈 Level Devil" },
    { href: "/api/proxy?url=" + encodeURIComponent("https://arcadeclash.github.io/subway-surfers-unblocked/"), label: "🏃 Subway Surfers" },
    { href: "/tensai-proxy/", label: "🎮 ゲーム一覧へ" }
  ];
  const btns = mirrors.map((m) => `<a class="btn btn-sec" href="${m.href}">${m.label}</a>`).join("\n      ");
  return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>このゲームはプロキシでは起動できません · 天才プロキシ</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: #0f172a; color: #e2e8f0; font-family: -apple-system, BlinkMacSystemFont, sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; padding: 20px; text-align: center; }
    .box { background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 26px 20px; max-width: 520px; width: 100%; }
    h2 { color: #fbbf24; font-size: 17px; line-height: 1.5; margin-bottom: 12px; }
    p { color: #94a3b8; font-size: 13px; line-height: 1.8; margin-bottom: 16px; }
    .row { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; }
    .btn { display: inline-block; padding: 9px 14px; border-radius: 10px; text-decoration: none; font-weight: 700; font-size: 12.5px; }
    .btn-sec { background: #334155; color: #e2e8f0; }
    .btn-pri { background: #0284c7; color: #fff; }
    .foot { margin-top: 16px; font-size: 11px; color: #64748b; word-break: break-all; }
  </style>
</head>
<body>
  <div class="box">
    <h2>🎮 このゲームはPoki公式サイトの中だけで起動する仕様です</h2>
    <p>Poki側のサイト制限で、プロキシからはこのタイトルを起動できません（ゲーム本体の不具合ではありません）。下のミラー版なら同じゲームをそのまま遊べます。</p>
    <div class="row">${btns}</div>
    <div class="foot">${inFrame ? "" : "対象: " + String(originalUrl || "").slice(0, 120)}</div>
  </div>
</body>
</html>`;
}

function renderProxyError(title, detail, retryUrl, extra) {  const links = (extra && Array.isArray(extra.links)) ? extra.links : [];
  const note = (extra && extra.note) ? `<p style="font-size:12px;color:#94a3b8;margin-top:0;">${extra.note}</p>` : "";
  const extraBtns = links.map((l) => `<a href="${l.href}" class="btn ${l.primary ? "btn-primary" : "btn-sec"}">${l.label}</a>`).join("\n      ");
  return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>お知らせ · 天才プロキシ</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: #0b1120; color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; padding: 20px; text-align: center; }
    .box { background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 28px 22px; max-width: 500px; width: 100%; box-shadow: 0 10px 30px rgba(0,0,0,0.5); }
    h2 { color: #fbbf24; font-size: 19px; margin-bottom: 12px; line-height: 1.4; }
    p { color: #94a3b8; font-size: 14px; line-height: 1.7; margin-bottom: 16px; }
    .btn-row { display: flex; gap: 10px; justify-content: center; flex-wrap: wrap; }
    .btn { display: inline-block; padding: 10px 16px; border-radius: 8px; text-decoration: none; font-weight: bold; font-size: 13px; }
    .btn-primary { background: #0284c7; color: #fff; }
    .btn-sec { background: #334155; color: #cbd5e1; }
    .foot { margin-top: 18px; font-size: 11px; color: #475569; word-break: break-all; }
  </style>
</head>
<body>
  <div class="box">
    <h2>⚠️ ${title}</h2>
    <p>${detail}</p>
    ${note}
    <div class="btn-row">
      ${retryUrl ? `<a href="${retryUrl}" class="btn btn-primary">🔄 もう一度読み込む</a>` : ""}
      ${extraBtns}
      <a href="/tensai-proxy/" class="btn btn-sec">🏠 天才プロキシへ戻る</a>
    </div>
    <div class="foot">天才プロキシ</div>
  </div>
</body>
</html>`;
}

// ====================================================
// ⭐ 天才プロキシ (Web Proxy Engine)
// 学校iPad等のフィルターを完全回避し、リンク書き換え & ストリーミング中継
// ====================================================
app.use(async (req, res, next) => {
  if (req.method === "GET" && req.path.startsWith("/api/")) {
    const filename = req.path.slice(5);
    // ここに無い /api/xxx は「プロキシ内の相対パス」とみなして上流へ取りに行ってしまう。
    // 管理APIなどを追加したら必ずここにも足す（足し忘れると404「Not found」になる）。
    const knownApiPrefixes = ["system", "health", "register", "login", "session", "users", "friends", "chats", "games", "calls", "music", "voom", "proxy", "tube", "tiktok", "instagram", "media", "tempmail", "ai", "admin", "probe", "config", "instances"];
    const firstPart = filename.split("/")[0].toLowerCase();
    if (!knownApiPrefixes.includes(firstPart)) {
      if (filename.includes("poki-sdk")) {
        res.setHeader("Content-Type", "application/javascript; charset=utf-8");
        res.setHeader("Access-Control-Allow-Origin", "*");
        return res.send(`
          (function() {
            window.pokiDebug = true;
            window.poki_nobot = true;
            var targetSDK = {
              init: function() { return Promise.resolve(); },
              gameLoadingStart: function() {},
              gameLoadingFinished: function() {},
              gameLoadingProgress: function() {},
              gameplayStart: function() {},
              gameplayStop: function() {},
              commercialBreak: function() { return Promise.resolve(); },
              rewardedBreak: function() { return Promise.resolve(true); },
              displayAd: function() { return Promise.resolve(); },
              destroyAd: function() {},
              setDebug: function() {},
              happyTime: function() {},
              showLeaderboard: function() { return Promise.resolve(); },
              getLeaderboard: function() { return Promise.resolve([]); },
              measure: function() {},
              setPlayerAge: function() {},
              toggleMute: function() {},
              captureError: function() {},
              muteAd: function() {},
              setPayload: function() {},
              customEvent: function() {},
              getPayload: function() { return Promise.resolve({}); },
              isAdBlocked: function() { return false; },
              getParam: function() { return null; },
              shareableURL: function() { return Promise.resolve(window.location.href); },
              dequeue: function() {}
            };
            window.PokiSDK = new Proxy(targetSDK, {
              get: function(t, p) {
                if (p in t) return t[p];
                return function() { return Promise.resolve(); };
              }
            });
            try {
              if (typeof targetSDK.dequeue === 'function') targetSDK.dequeue();
            } catch(_) {}
          })();
        `);
      }

      const referer = req.headers.referer || "";
      if (referer.includes("proxy?url=")) {
        try {
          const rawTarget = decodeURIComponent((referer.split("proxy?url=")[1] || "").split("&")[0]);
          const dir = rawTarget.substring(0, rawTarget.lastIndexOf("/") + 1);
          const candidates = [
            dir + filename,
            dir + "webapp/" + filename,
            new URL(filename, dir).href
          ];
          const isPokiTarget = rawTarget.includes("poki");
          const customHeaders = { "User-Agent": "Mozilla/5.0" };
          if (isPokiTarget) {
            customHeaders["Referer"] = "https://poki.com/";
            customHeaders["Origin"] = "https://poki.com";
          }
          for (const cand of candidates) {
            try {
              const resp = await fetch(cand, { headers: customHeaders });
              if (resp.ok) {
                const ct = resp.headers.get("content-type") || (filename.endsWith(".wasm") ? "application/wasm" : filename.endsWith(".js") ? "application/javascript" : "application/octet-stream");
                res.setHeader("Content-Type", ct);
                res.setHeader("Access-Control-Allow-Origin", "*");
                const buf = await resp.arrayBuffer();
                return res.end(Buffer.from(buf));
              }
            } catch (_) {}
          }
        } catch (_) {}
      }
      return res.status(404).send("Not found");
    }
  }
  next();
});

// ====================================================
// 🛡 上流フェッチの堅牢化
// 「ページを読み込めませんでした」「fetch failed」の多くは、上流がUAやIPで
// 接続を切っているだけなので、別UAで自動的にやり直せば通る。
// ====================================================
const UA_IOS_SAFARI = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const UA_DESKTOP_CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";
const UA_YOUTUBE = UA_DESKTOP_CHROME;

// 📱 端末がスマホかどうか（iPadはデスクトップ扱い: 画面が広く、PC版のままでも崩れない）
function isMobileClientUA(ua) {
  const s = String(ua || "");
  if (/iPad/i.test(s)) return false;
  return /iPhone|iPod|Android.*Mobile|Windows Phone|BlackBerry|Opera Mini/i.test(s);
}

function pickUAForHost(hostname, clientUA) {
  const h = String(hostname || "").toLowerCase();
  if (h.includes("instagram.com") || h.includes("cdninstagram.com") || h.includes("fbcdn.net")) return UA_IOS_SAFARI;
  if (h.includes("tiktok") || h.includes("ttwstatic") || h.includes("ibytedtos") || h.includes("ibyteimg")) {
    // TikTokはUAで違う画面を返す。PC版のログイン画面は幅390pxのiPhoneでは
    // カードが重なってボタンが切れる（＝「デザインがぶっ壊れてる」の正体）。
    // スマホから来たときは端末のUAをそのまま上流へ渡し、TikTok自身の
    // モバイル画面（スマホ用に組まれたレイアウト）を返してもらう。
    if (isMobileClientUA(clientUA)) return clientUA;
    return UA_DESKTOP_CHROME;
  }
  // YouTubeはiPhone SafariのUAだとデータセンターIPからの接続を切られる（実測: fetch failed）
  if (h.includes("youtube.com") || h.includes("youtu.be") || h.includes("ytimg.com") || h.includes("googlevideo.com") || h.includes("googleusercontent.com")) return UA_YOUTUBE;
  return clientUA || UA_DESKTOP_CHROME;
}

async function fetchUpstream(targetUrl, baseHeaders, fetchOpts, { allowUAChange = true, timeoutMs = 0, retries = 0 } = {}) {
  const uaList = [];
  if (baseHeaders["User-Agent"]) uaList.push(baseHeaders["User-Agent"]);
  if (allowUAChange && !uaList.includes(UA_DESKTOP_CHROME)) uaList.push(UA_DESKTOP_CHROME);
  let lastError = null;
  for (let i = 0; i < uaList.length; i++) {
    const headers = { ...baseHeaders, "User-Agent": uaList[i] };
    // 文書は待ち時間を切る。上流が無応答のまま数十秒ぶら下がると、Safari側が
    // 「問題が発生したため、ページを読み込めませんでした」で打ち切ってしまう。
    const attemptOpts = timeoutMs > 0 ? { ...fetchOpts, signal: AbortSignal.timeout(timeoutMs) } : fetchOpts;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const response = await fetch(targetUrl, { ...attemptOpts, headers });
        const wantsDoc = String(headers["Accept"] || "").includes("text/html");
        // 上流が文書そのものを拒否したときだけ、UAを替えて一度やり直す（429は回線制限なので再試行しない）
        if (i === 0 && wantsDoc && uaList.length > 1 && [401, 403, 406, 451, 502, 503].includes(response.status)) {
          lastError = new Error("upstream refused: HTTP " + response.status);
          break;
        }
        return response;
      } catch (err) {
        lastError = err;
        const code = err && err.cause ? String(err.cause.code || "") : "";
        // 🕒 接続タイムアウト（UND_ERR_CONNECT_TIMEOUT / ETIMEDOUT）は
        // 「相手が一瞬だけ応答しない」「IPv6 側で固まる」だけで起きる。
        // UA を変える意味は無いが、少し待って同じ URL を引き直すと通ることが多いので
        // 一度だけ即リトライする（以前はここで即諦めて 502 画面になっていた）。
        const connectTimeout = ["UND_ERR_CONNECT_TIMEOUT", "ETIMEDOUT", "UND_ERR_SOCKET", "ECONNRESET"].includes(code);
        // DNS 不能・経路そのものが無い場合は UA を変えても同じなので即あきらめる
        const unreachable = ["ENOTFOUND", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN"].includes(code);
        if (connectTimeout && !err.__tubeConnectRetried) {
          try {
            await new Promise((r) => setTimeout(r, 700));
            const retryResponse = await fetch(targetUrl, { ...attemptOpts, headers });
            return retryResponse;
          } catch (retryErr) {
            if (retryErr && typeof retryErr === "object") retryErr.__tubeConnectRetried = true;
            lastError = retryErr;
          }
        }
        if (unreachable || connectTimeout) return Promise.reject(lastError);
        // 「接続が途中で切れた」系（MetaがデータセンターIPを弾く典型）は少し待ってもう一度
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, 600));
          continue;
        }
      }
    }
  }
  throw lastError || new Error("upstream fetch failed");
}

// プロキシ経由のページから相対パスがはみ出したとき（Worker内の /ttwid/check/ 等）に
// どの上流へ戻すかを決めるためのCookie名
const PROXY_ORIGIN_COOKIE = "__px_origin";

// ====================================================
// 👷 Web Worker 用URL解決シム
// TikTok は Worker の中で `/ttwid/check/` や `/api/core.js` を「ワーカー基準の相対URL」で
// 呼ぶため、ページ側の書き換えが一切効かず、すべて mokori の404へ抜けて
// 「不明なエラーが発生しました」になっていた。Workerの中だけに、上流基準で
// 解決し直す小さなシムを先頭に注入する（通常のページ用スクリプトでは何もしない）。
// ====================================================
// 🧭 バンドル内の location 参照を、プロキシ用のモック location へ差し替える。
// 以前は `location.href` を `(条件 ? モック.href : location.href)` という【式】に
// 置き換えていたため、`location.href = url` のように代入の左辺に来ると Safari/JSC が
//   SyntaxError: Left side of assignment is not a reference
// を投げ、そのバンドルは1行も実行されなくなっていた（TurboWarp が起動しなかった原因。
// player.js 12行目・vendors~…player.js 13行目＝差し込みシムの直後の行で必ず失敗していた）。
// いまは「関数呼び出しの戻り値のプロパティ」= PX_LOC_EXPR.href の形だけを作る。
// これは読み取りにも代入の左辺にも使える参照なので、どちらでも構文エラーにならない。
//
// 置き換え先はグローバル変数ではなく、その場で完結した式にしてある。Worker が
// blob から作られていたり、シムを通らない文書（iframeのsrcdoc等）だったりしても、
// 「モックが無ければ本物の location」に自分でフォールバックするため、
// 未定義参照でバンドルが落ちることがない。
const PX_LOC_EXPR = "(function(){try{return (typeof window!=='undefined'&&window.__proxy_location)||location;}catch(e){return location;}})()";
function pxRewriteLocationRefs(js) {
  const rewriteCode = (code) => {
    if (code.indexOf("location") < 0) return code;
    // ① 裸の location への代入（location = url / window.location = url）は
    //    モックの href セッターへ回す（`==`/`===` の比較は対象外）
    let s = code.replace(/\b(?:window|self|document)\s*\.\s*location\s*=(?!=)/g, PX_LOC_EXPR + ".href =");
    s = s.replace(/(^|[^.\w$])location\s*=(?!=)/g, "$1" + PX_LOC_EXPR + ".href =");
    // ② window.location / self.location / document.location は本体ごとモックへ
    s = s.replace(/\b(?:window|self|document)\s*\.\s*location\b/g, PX_LOC_EXPR);
    // ③ 素の location はプロパティ参照・メソッド呼び出しだけを置き換える
    //    （オブジェクトのキー `{location: ...}` は触らない）
    s = s.replace(/(^|[^.\w$])location\b(?!\s*:)/g, "$1" + PX_LOC_EXPR);
    return s;
  };
  // 文字列・テンプレート・コメント・正規表現リテラルの中は書き換えない
  // （"location.pathname" のような文字列まで壊すと、サイト側の判定が狂うため）
  let out = "";
  let i = 0;
  let seg = 0;
  const n = js.length;
  let prevSig = "";
  const REGEX_OK = "([{!&|?:;,+-*%~^<>=";
  while (i < n) {
    const c = js[i];
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < n) {
        const d = js[j];
        if (d === "\\") { j += 2; continue; }
        if (d === c) { j++; break; }
        if (c !== "`" && (d === "\n" || d === "\r")) { j++; break; }
        j++;
      }
      out += rewriteCode(js.slice(seg, i)) + js.slice(i, j);
      seg = j;
      i = j;
      prevSig = c;
      continue;
    }
    if (c === "/" && js[i + 1] === "/") {
      let j = i + 2;
      while (j < n && js[j] !== "\n") j++;
      out += rewriteCode(js.slice(seg, i)) + js.slice(i, j);
      seg = j;
      i = j;
      continue;
    }
    if (c === "/" && js[i + 1] === "*") {
      let j = js.indexOf("*/", i + 2);
      j = j < 0 ? n : j + 2;
      out += rewriteCode(js.slice(seg, i)) + js.slice(i, j);
      seg = j;
      i = j;
      continue;
    }
    if (c === "/" && (prevSig === "" || REGEX_OK.indexOf(prevSig) >= 0)) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n) {
        const d = js[j];
        if (d === "\\") { j += 2; continue; }
        if (d === "\n") break;
        if (inClass) { if (d === "]") inClass = false; }
        else if (d === "[") inClass = true;
        else if (d === "/") { j++; closed = true; break; }
        j++;
      }
      if (closed) {
        while (j < n && /[a-z]/i.test(js[j])) j++;
        out += rewriteCode(js.slice(seg, i)) + js.slice(i, j);
        seg = j;
        i = j;
        prevSig = "/";
        continue;
      }
    }
    if (c !== " " && c !== "\n" && c !== "\t" && c !== "\r") prevSig = c;
    i++;
  }
  out += rewriteCode(js.slice(seg, n));
  return out;
}

// 差し替え後のコードが本当に構文として通るか確かめる（実行はしない）。
// ESモジュール（import/export を含むファイル）はここでは通らないので、
// その場合は「元も通らない＝判定不能」として差し替えをそのまま採用する。
function pxJsCompiles(src) {
  try {
    new vm.Script(src, { filename: "px-loc-check.js" });
    return true;
  } catch (_) {
    return false;
  }
}

const PROXY_WORKER_SHIM = `(function(){try{
if(typeof document!=="undefined"||typeof location==="undefined")return;
var q=location.search||"",m=/[?&]url=([^&]*)/.exec(q);if(!m)return;
var B="";try{B=decodeURIComponent(m[1]);}catch(e){return;}
if(!B)return;
var SX=location.origin;
function px(u){if(typeof u!=="string"||!u)return u;if(u.indexOf("/api/proxy?url=")>=0)return u;var p=u.slice(0,5);if(p==="data:"||p==="blob:"||p==="java")return u;try{var a=new URL(u,B);if(a.origin===SX)return a.href;return SX+"/api/proxy?url="+encodeURIComponent(a.href);}catch(e){return u;}}
if(typeof importScripts==="function"){var _is=importScripts;try{importScripts=function(){var a=[].slice.call(arguments);for(var i=0;i<a.length;i++)a[i]=px(a[i]);return _is.apply(this,a);};}catch(e){}}
if(typeof fetch==="function"){var _f=fetch;try{fetch=function(i,o){try{if(typeof i==="string")i=px(i);else if(i&&typeof i.url==="string"){var r=new Request(i,o);i=new Request(px(r.url),r);o=undefined;}}catch(e){}return _f.call(this,i,o);};}catch(e){}}
if(typeof XMLHttpRequest!=="undefined"&&XMLHttpRequest.prototype){var _o=XMLHttpRequest.prototype.open;try{XMLHttpRequest.prototype.open=function(a,b){try{if(typeof b==="string")arguments[1]=px(b);}catch(e){}return _o.apply(this,arguments);};}catch(e){}}
}catch(e){}})();\n`;

// ====================================================
// 🎬 Google IMA（動画広告SDK）の安全なスタブ
// 本物の ima3.js は先頭で「読み込み元が google ドメインか」を document.location と
// <script src> の両方で検証し、プロキシ経由（/api/proxy?url=...）では必ず
//   Error: IMA SDK is either not loaded from a google domain or is not a supported version.
// を投げる。広告待ちのゲームはその例外で広告ブレークから戻れなくなる
// （Pokiで出ていた ⚠ 1件の正体）。広告自体は中継できないので、ゲームが待っている
// イベント（AD_ERROR / ADS_MANAGER_LOADED / ALL_ADS_COMPLETED）だけを返す
// API互換スタブを配り、ゲームの進行は止めない。
// ====================================================
// Poki の本物のSDKが読み込まれた「後」に広告系だけ差し替える小さなパッチ
const POKI_SDK_PATCH = [
  ';/*__pokiInstant*/(function(){',
  'function p(){try{',
  'var s=window.PokiSDK;if(!s||s.__pokiInstant)return;',
  'var w=new Proxy(s,{get:function(t,k){',
  'if(k==="commercialBreak"||k==="displayAd"||k==="showLeaderboard"||k==="init"||k==="gameLoadingFinished"||k==="gameLoadingStart")return function(){return Promise.resolve();};',
  'if(k==="rewardedBreak")return function(){return Promise.resolve(true);};',
  'if(k==="isAdBlocked")return function(){return true;};',
  'var v=t[k];return typeof v==="function"?v.bind(t):v;',
  '}});',
  'Object.defineProperty(w,"__pokiInstant",{value:true});',
  'window.PokiSDK=w;',
  '}catch(e){}}',
  'p();[0,30,200,800,2000].forEach(function(ms){setTimeout(p,ms);});',
  '})();'
].join("\n");

const IMA_STUB_JS = `(function () {
  try {
    var W = window;
    var existing = W.google && W.google.ima;
    if (existing && existing.__pxImaStub) return;
    if (existing && existing.AdsLoader) return;

    function noop() {}
    function isFn(f) { return typeof f === "function"; }

    function Event(type, extra) {
      this.type = type;
      this.target = null;
      this.currentTarget = null;
      this._extra = extra || null;
    }
    Event.prototype.preventDefault = noop;
    Event.prototype.stopPropagation = noop;
    Event.prototype.stopImmediatePropagation = noop;
    Event.prototype.isDefaultPrevented = function () { return false; };

    function Bus() { this._l = {}; }
    Bus.prototype.addEventListener = function (type, fn) {
      if (!type || !isFn(fn)) return;
      (this._l[type] = this._l[type] || []).push(fn);
    };
    Bus.prototype.removeEventListener = function (type, fn) {
      var a = this._l[type];
      if (!a) return;
      var i = a.indexOf(fn);
      if (i >= 0) a.splice(i, 1);
    };
    Bus.prototype.removeAllListeners = function () { this._l = {}; };
    Bus.prototype._count = function (type) { var a = this._l[type]; return a ? a.length : 0; };
    Bus.prototype._fire = function (ev) {
      var a = ev && this._l[ev.type];
      if (!a || !a.length) return 0;
      a = a.slice();
      for (var i = 0; i < a.length; i++) {
        try { a[i].call(this, ev); } catch (e) { try { console.warn("[ima-stub]", e); } catch (_) {} }
      }
      return a.length;
    };

    function AdError(code, message, type) {
      this._c = (code == null ? 1005 : code);
      this._m = message || "Ads are not available here";
      this._t = type || "unknown";
    }
    AdError.prototype.getErrorCode = function () { return this._c; };
    AdError.prototype.getMessage = function () { return this._m; };
    AdError.prototype.getType = function () { return this._t; };
    AdError.prototype.getVastErrorCode = function () { return this._c; };
    AdError.prototype.getInnerError = function () { return null; };
    AdError.prototype.toString = function () { return "AdError(" + this._c + "): " + this._m; };
    AdError.ErrorCode = {
      UNKNOWN_ERROR: 900, ADS_REQUEST_NETWORK_ERROR: 101, INVALID_AD_TAG: 102,
      VAST_MALFORMED_RESPONSE: 100, VAST_TRAFFICKING_ERROR: 200, VAST_LOAD_TIMEOUT: 301,
      VAST_TOO_MANY_REDIRECTS: 302, VAST_NO_ADS_AFTER_WRAPPER: 303,
      VIDEO_PLAY_ERROR: 400, VAST_MEDIA_LOAD_TIMEOUT: 402, VAST_LINEAR_ASSET_MISMATCH: 403,
      COMPANION_REQUIRED_ERROR: 602, ADSLOT_TOO_LARGE_FOR_PLAYER: 605,
      REQUIRED_LISTENER_NOT_LISTENING: 905, REQUIRED_TAG_MISSING: 906,
      VAST_UNSUPPORTED_VERSION: 103, VAST_AD_NOT_SUPPORTED: 104
    };

    function AdEvent(type, ad) {
      Event.call(this, type);
      this._ad = ad || null;
      this.ad = ad || null;
    }
    AdEvent.prototype = Object.create(Event.prototype);
    AdEvent.prototype.constructor = AdEvent;
    AdEvent.prototype.getAd = function () { return this._ad; };
    AdEvent.prototype.getAdData = function () { return {}; };
    AdEvent.Type = {
      AD_BREAK_READY: "adBreakReady", AD_BREAK_START: "adBreakStart", AD_BREAK_END: "adBreakEnd",
      AD_BUFFERING: "adBuffering", AD_PROGRESS: "adProgress", AD_METADATA: "adMetadata",
      LOADED: "loaded", STARTED: "start", FIRST_QUARTILE: "firstquartile",
      MIDPOINT: "midpoint", THIRD_QUARTILE: "thirdquartile", COMPLETE: "complete",
      PAUSED: "pause", RESUMED: "resume", SKIPPED: "skip",
      SKIPPABLE_STATE_CHANGED: "skippableStateChanged", CLICK: "click", TAPPED: "tapped",
      ICON_TAPPED: "iconTapped", USER_CLOSE: "userClose", ALL_ADS_COMPLETED: "allAdsCompleted",
      CONTENT_PAUSE_REQUESTED: "contentPauseRequested", CONTENT_RESUME_REQUESTED: "contentResumeRequested",
      AD_PERFORMANCE_MEASUREMENT: "adPerformanceMeasurement", AD_IMPRESSION: "adImpression",
      INTERACTION: "interaction", VOLUME_CHANGED: "volumeChange", VOLUME_MUTED: "mute",
      DURATION_CHANGE: "durationChange", AD_POD_DURATION_CHANGED: "adPodDurationChanged",
      LINEAR_AD_DURATION_CHANGED: "linearAdDurationChanged"
    };

    function AdErrorEvent(error) {
      Event.call(this, "adError");
      this._e = error || new AdError();
    }
    AdErrorEvent.prototype = Object.create(Event.prototype);
    AdErrorEvent.prototype.constructor = AdErrorEvent;
    AdErrorEvent.prototype.getError = function () { return this._e; };
    AdErrorEvent.prototype.getUserRequestContext = function () { return null; };
    AdErrorEvent.Type = { AD_ERROR: "adError", LOAD: "load" };

    function AdDisplayContainer(adContainer, videoElement, clickTracking) {
      this._a = adContainer || null;
      this._v = videoElement || null;
      this._c = clickTracking || null;
    }
    AdDisplayContainer.prototype.initialize = noop;
    AdDisplayContainer.prototype.destroy = noop;
    AdDisplayContainer.prototype.getAdContainer = function () { return this._a; };
    AdDisplayContainer.prototype.getVideoElement = function () { return this._v; };

    function ImaSdkSettings() {
      this._numRedirects = 4;
      this._autoPlayAdBreaks = true;
      this._vpaidAllowed = true;
      this._playerType = "";
      this._playerVersion = "";
    }
    ImaSdkSettings.prototype.setVpaidAllowed = noop;
    ImaSdkSettings.prototype.setVpaidMode = noop;
    ImaSdkSettings.prototype.setDisableCustomPlaybackForIOS10Plus = noop;
    ImaSdkSettings.prototype.setAutoPlayAdBreaks = noop;
    ImaSdkSettings.prototype.setNumRedirects = noop;
    ImaSdkSettings.prototype.setPpid = noop;
    ImaSdkSettings.prototype.setPlayerType = noop;
    ImaSdkSettings.prototype.setPlayerVersion = noop;
    ImaSdkSettings.prototype.setSessionId = noop;
    ImaSdkSettings.prototype.setLocale = noop;
    ImaSdkSettings.prototype.setRestrictToCustomPlayback = noop;
    ImaSdkSettings.prototype.setMaxRedirects = noop;
    ImaSdkSettings.prototype.setFeatureFlags = noop;
    ImaSdkSettings.prototype.getNumRedirects = function () { return this._numRedirects; };
    ImaSdkSettings.prototype.getPpid = function () { return ""; };
    ImaSdkSettings.prototype.getPlayerType = function () { return this._playerType; };
    ImaSdkSettings.prototype.getPlayerVersion = function () { return this._playerVersion; };
    ImaSdkSettings.prototype.getLocale = function () { return "en"; };
    ImaSdkSettings.prototype.isVpaidAllowed = function () { return true; };
    ImaSdkSettings.prototype.getAutoPlayAdBreaks = function () { return true; };
    ImaSdkSettings.prototype.isRestrictToCustomPlayback = function () { return false; };

    var globalSettings = new ImaSdkSettings();

    function AdsRenderingSettings() {
      this.restoreCustomPlaybackStateOnAdBreakComplete = false;
      this.uiElements = [];
      this.enablePreloading = false;
      this.bitrate = -1;
      this.mimeTypes = [];
      this.playMuted = false;
    }
    AdsRenderingSettings.prototype.setMimeTypes = function () {};
    AdsRenderingSettings.prototype.setUiElements = function () {};

    function AdsRequest(obj) {
      this.adTagUrl = "";
      this.adsResponse = "";
      this.linearAdSlotWidth = 640;
      this.linearAdSlotHeight = 360;
      this.nonlinearAdSlotWidth = 640;
      this.nonlinearAdSlotHeight = 100;
      this.adWillAutoPlay = false;
      this.adWillPlayMuted = false;
      this.omidAccessModeRules = {};
      this.vastLoadTimeout = -1;
      this.loadTimeout = -1;
      if (obj) for (var k in obj) { try { this[k] = obj[k]; } catch (_) {} }
    }
    AdsRequest.prototype.setAdWillAutoPlay = function (v) { this.adWillAutoPlay = !!v; };
    AdsRequest.prototype.setAdWillPlayMuted = function (v) { this.adWillPlayMuted = !!v; };
    AdsRequest.prototype.setVastLoadTimeout = function (v) { this.vastLoadTimeout = v; };
    AdsRequest.prototype.setLoadTimeout = function (v) { this.loadTimeout = v; };
    AdsRequest.prototype.setContinuousPlayback = function () {};
    AdsRequest.prototype.setContentDuration = function () {};
    AdsRequest.prototype.setContentKeywords = function () {};
    AdsRequest.prototype.setContentTitle = function () {};

    function AdsManager(loader) {
      Bus.call(this);
      this._loader = loader || null;
      this._started = false;
      this._volume = 1;
    }
    AdsManager.prototype = Object.create(Bus.prototype);
    AdsManager.prototype.constructor = AdsManager;
    AdsManager.prototype._fireBoth = function (ev) {
      var n = this._fire(ev);
      if (this._loader && this._loader._fire) { try { n += this._loader._fire(ev); } catch (_) {} }
      return n;
    };
    AdsManager.prototype.init = noop;
    AdsManager.prototype.start = function () {
      var self = this;
      if (self._started) return;
      self._started = true;
      setTimeout(function () {
        self._fireBoth(new AdEvent(AdEvent.Type.CONTENT_PAUSE_REQUESTED));
        setTimeout(function () {
          self._fireBoth(new AdEvent(AdEvent.Type.ALL_ADS_COMPLETED));
          self._fireBoth(new AdEvent(AdEvent.Type.CONTENT_RESUME_REQUESTED));
        }, 0);
      }, 0);
    };
    AdsManager.prototype.stop = noop;
    AdsManager.prototype.pause = noop;
    AdsManager.prototype.resume = noop;
    AdsManager.prototype.destroy = noop;
    AdsManager.prototype.resize = noop;
    AdsManager.prototype.focus = noop;
    AdsManager.prototype.skip = noop;
    AdsManager.prototype.collapse = noop;
    AdsManager.prototype.expand = noop;
    AdsManager.prototype.click = noop;
    AdsManager.prototype.setClickElement = noop;
    AdsManager.prototype.setVolume = function (v) { this._volume = v; };
    AdsManager.prototype.getVolume = function () { return this._volume; };
    AdsManager.prototype.getRemainingTime = function () { return 0; };
    AdsManager.prototype.getCuePoints = function () { return []; };
    AdsManager.prototype.getCurrentAd = function () { return null; };
    AdsManager.prototype.getAdSkippableState = function () { return false; };
    AdsManager.prototype.isCustomPlaybackUsed = function () { return false; };
    AdsManager.prototype.getAdSkippableState = function () { return false; };

    function AdsManagerLoadedEvent(manager, userRequestContext) {
      Event.call(this, "adsManagerLoaded");
      this._m = manager || null;
      this._u = userRequestContext || null;
    }
    AdsManagerLoadedEvent.prototype = Object.create(Event.prototype);
    AdsManagerLoadedEvent.prototype.constructor = AdsManagerLoadedEvent;
    AdsManagerLoadedEvent.prototype.getAdsManager = function () { return this._m; };
    AdsManagerLoadedEvent.prototype.getUserRequestContext = function () { return this._u; };
    AdsManagerLoadedEvent.Type = { ADS_MANAGER_LOADED: "adsManagerLoaded" };

    function AdsLoader(container) {
      Bus.call(this);
      this._container = container || null;
      this._requested = false;
    }
    AdsLoader.prototype = Object.create(Bus.prototype);
    AdsLoader.prototype.constructor = AdsLoader;
    AdsLoader.prototype.getSettings = function () { return globalSettings; };
    AdsLoader.prototype.contentComplete = function () {
      this._fire(new AdEvent(AdEvent.Type.ALL_ADS_COMPLETED));
    };
    AdsLoader.prototype.destroy = noop;
    AdsLoader.prototype.requestAds = function (request) {
      var self = this;
      if (self._requested) return;
      self._requested = true;
      setTimeout(function () {
        var handled = self._fire(new AdErrorEvent(new AdError(1005, "Ads are skipped inside the proxy", "vast")));
        if (handled) return;
        var wantsManager = self._count(AdsManagerLoadedEvent.Type.ADS_MANAGER_LOADED) > 0;
        var manager = new AdsManager(self);
        self._fire(new AdsManagerLoadedEvent(manager, request));
        if (wantsManager) {
          setTimeout(function () { manager.start(); }, 0);
        }
      }, 0);
    };

    var ImaSdkFactory = {
      getInstance: function () {
        return {
          createAdDisplayContainer: function (a, v, c) { return new AdDisplayContainer(a, v, c); },
          createAdsLoader: function (c) { return new AdsLoader(c); },
          createAdsRequest: function () { return new AdsRequest(); },
          createAdsRenderingSettings: function () { return new AdsRenderingSettings(); },
          createImaSdkSettings: function () { return new ImaSdkSettings(); }
        };
      }
    };

    var ima = {
      __pxImaStub: true,
      VERSION: "3.799.0",
      AdsLoader: AdsLoader,
      AdsRequest: AdsRequest,
      AdsManager: AdsManager,
      AdsManagerLoadedEvent: AdsManagerLoadedEvent,
      AdDisplayContainer: AdDisplayContainer,
      AdError: AdError,
      AdErrorEvent: AdErrorEvent,
      AdEvent: AdEvent,
      AdsRenderingSettings: AdsRenderingSettings,
      ImaSdkSettings: ImaSdkSettings,
      ImaSdkFactory: ImaSdkFactory,
      settings: globalSettings,
      ViewMode: { NORMAL: "normal", FULLSCREEN: "fullscreen" },
      UiElements: { AD_ATTRIBUTION: "adAttribution", COUNTDOWN: "countdown" },
      AdType: { LINEAR: "linear", NONLINEAR: "nonlinear", COMPANION: "companion" },
      OmidAccessMode: { LIMITED: "limited", DOMAIN: "domain", FULL: "full" },
      OmidVerificationVendor: { OTHER: 1, GOOGLE: 2, MOAT: 3 }
    };

    try {
      if (typeof Proxy === "function") {
        ima = new Proxy(ima, {
          get: function (t, p) {
            if (p in t) return t[p];
            if (typeof p !== "string") return undefined;
            if (p === "then" || p === "toJSON" || p === "inspect" || p === "constructor" || p === "prototype") return undefined;
            var stub = function () {
              return new Proxy({}, {
                get: function (o, q) {
                  if (q === "then") return undefined;
                  return function () { return undefined; };
                }
              });
            };
            try { t[p] = stub; } catch (_) {}
            return stub;
          }
        });
      }
    } catch (_) {}

    W.google = W.google || {};
    try {
      Object.defineProperty(W.google, "ima", { value: ima, writable: true, configurable: true, enumerable: true });
    } catch (_) {
      W.google.ima = ima;
    }
  } catch (_) {}
})();`;


// ====================================================
// 🗄 不変アセットのキャッシュ（Instagram / TikTok / YouTube の CDN 用）
// Instagram は1ページで20〜30本・十数MBのJS/CSSを読む。プロキシが毎回それを
// Meta のCDNへ取りに行くと、データセンターIPはすぐ 429 を食らって
// 「Bootloading module failed」＝無限スピナーになる。ハッシュ付きの不変URLだけを
// メモリに溜め、ブラウザ側にもキャッシュさせる。
// ====================================================
const assetCache = new Map();
const ASSET_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const ASSET_CACHE_MAX_BYTES = 48 * 1024 * 1024;
const ASSET_CACHE_MAX_ITEM = 8 * 1024 * 1024;
let assetCacheBytes = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isCacheableAsset(hostname, pathname) {
  const h = String(hostname || "").toLowerCase();
  const p = String(pathname || "");
  const staticHosts = [
    "cdninstagram.com", "fbcdn.net", "ttwstatic.com", "tiktokcdn.com", "tiktokcdn-us.com",
    "ibytedtos.com", "ibyteimg.com", "muscdn.com", "ytimg.com", "ggpht.com", "gstatic.com",
    "googleusercontent.com"
  ];
  if (staticHosts.some((d) => h === d || h.endsWith("." + d))) return true;
  // サイト本体のドメインでも、ハッシュ付きの /rsrc.php/ や YouTube のバンドルは不変
  if (p.startsWith("/rsrc.php/") || /\/_\/(?:js|ss)\//.test(p)) return true;
  // 🧩 プロキシ側で中身を書き換えるホスト（Poki / Fancade / TurboWarp）のJSは、
  // 書き換え結果を使い回す。毎回5MB級のバンドルを走査して構文検証し直すと、
  // TurboWarpの初回表示が2秒近く余計にかかってしまう。
  const rewriteHosts = ["poki.com", "poki-cdn.com", "fancade.com", "turbowarp.org", "trampoline.turbowarp.xyz"];
  return /\.js$/i.test(p) && rewriteHosts.some((d) => h === d || h.endsWith("." + d));
}

function assetCacheGet(key) {
  const hit = assetCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expire) {
    assetCache.delete(key);
    assetCacheBytes -= hit.buf.length;
    return null;
  }
  return hit;
}

function assetCacheSet(key, buf, contentType) {
  if (!key || !buf || !buf.length || buf.length > ASSET_CACHE_MAX_ITEM) return;
  const prev = assetCache.get(key);
  if (prev) {
    assetCacheBytes -= prev.buf.length;
    assetCache.delete(key);
  }
  while (assetCacheBytes + buf.length > ASSET_CACHE_MAX_BYTES && assetCache.size) {
    const oldest = assetCache.keys().next().value;
    const e = assetCache.get(oldest);
    if (!e) break;
    assetCacheBytes -= e.buf.length;
    assetCache.delete(oldest);
  }
  assetCache.set(key, { buf, ct: contentType, expire: Date.now() + ASSET_CACHE_TTL_MS });
  assetCacheBytes += buf.length;
}

// 🎬 YouTube のモジュールバンドルは `/_/js/`・`/_/ss/` の疑似パスでブラウザから来る。
// リダイレクトせず、その場で上流（= __px_origin Cookie のオリジン）へ中継する。
// YouTube のモジュールローダーは #base-js の src に `/_/js/` と `/k=` があるか検証し、
// 無いと Error("rc") を投げて起動を止める（＝「現在オフラインです」の正体）。
app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  if (!/\/_\/(?:js|ss)\//.test(req.path || "")) return next();
  const origin = proxyOriginFromRequest(req);
  if (!origin) return next();
  req.url = "/api/proxy?url=" + encodeURIComponent(origin + req.originalUrl) + "&_asset=1";
  next();
});

// 🧲 同じInstagramページを同時に開いたときの合流（1回だけ上流へ取りに行き、全員に配る）。
// 学校で何人もが同時に開くと、Renderの無料枠と Metaのレート制限の両方が一度に押される。
const proxyInflightDocs = new Map();
// ページキャッシュと一緒に預けるSet-Cookie（キャッシュを配る相手にも同じ無名の身元を見せる）
const igDocCookieCache = new Map();
function proxyDocWait(key) {
  const e = proxyInflightDocs.get(key);
  return e ? e.promise : null;
}
function proxyDocStart(key) {
  if (!key || proxyInflightDocs.has(key)) return () => {};
  let done;
  const promise = new Promise((r) => { done = r; });
  const entry = { promise };
  entry.done = () => {
    if (proxyInflightDocs.get(key) === entry) proxyInflightDocs.delete(key);
    done();
  };
  proxyInflightDocs.set(key, entry);
  const timer = setTimeout(entry.done, 15000);
  if (timer.unref) timer.unref();
  return entry.done;
}

// 🍪 上流Cookieのジャー（Instagram用）。プロキシはブラウザのCookieを上流へ送らないため、
// Instagramの ajax が csrftoken/mid/ig_did を持たないリクエストになり、ログインや
// モジュール取得が 404/429 で落ちていた。利用者ごと（__px_sid）に上流Cookieを預かる。
const upstreamCookieJar = new Map(); // sid -> Map(host -> Map(name -> value))
const PJAR_MAX_SESSIONS = 300;
const PJAR_MAX_COOKIES = 40;
function pjarSid(req, res) {
  let sid = "";
  try {
    const m = /(?:^|;\s*)__px_sid=([A-Za-z0-9]{8,40})/.exec(String(req.headers.cookie || ""));
    if (m) sid = m[1];
  } catch (_) {}
  if (!sid) {
    sid = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    try { res.append("Set-Cookie", `__px_sid=${sid}; Path=/; Max-Age=604800; SameSite=Lax`); } catch (_) {}
  }
  return sid;
}
function pjarGet(sid, host) {
  const hosts = upstreamCookieJar.get(sid);
  const jar = hosts && hosts.get(host);
  if (!jar || !jar.size) return "";
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}
function pjarStore(sid, host, setCookies) {
  if (!setCookies || !setCookies.length) return;
  let hosts = upstreamCookieJar.get(sid);
  if (!hosts) {
    if (upstreamCookieJar.size >= PJAR_MAX_SESSIONS) upstreamCookieJar.delete(upstreamCookieJar.keys().next().value);
    hosts = new Map();
    upstreamCookieJar.set(sid, hosts);
  }
  let jar = hosts.get(host);
  if (!jar) { jar = new Map(); hosts.set(host, jar); }
  for (const raw of setCookies) {
    const pair = String(raw).split(";")[0];
    const idx = pair.indexOf("=");
    if (idx <= 0) continue;
    const name = pair.slice(0, idx).trim();
    const value = pair.slice(idx + 1).trim();
    if (!name) continue;
    if (/^(?:max-age=0|expires=thu, 01 jan 1970)/i.test(value)) { jar.delete(name); continue; }
    jar.set(name, value);
  }
  while (jar.size > PJAR_MAX_COOKIES) jar.delete(jar.keys().next().value);
}
function pjarSetCookies(response) {
  try {
    if (typeof response.headers.getSetCookie === "function") return response.headers.getSetCookie();
    const single = response.headers.get("set-cookie");
    return single ? [single] : [];
  } catch (_) {
    return [];
  }
}

app.all("/api/proxy", async (req, res) => {
  let targetUrl = req.query.url;
  if (!targetUrl && req.headers.referer) {
    try {
      const refUrl = new URL(req.headers.referer);
      const prevTarget = refUrl.searchParams.get("url");
      if (prevTarget) {
        const u = new URL(req.url, prevTarget);
        targetUrl = u.href;
      }
    } catch (_) {}
  }

  if (!targetUrl) {
    return res.status(400).send(renderProxyError("URLが指定されていません", "アドレスバーまたは検索欄にURLまたは検索キーワードを入力してください。"));
  }

  targetUrl = String(targetUrl).trim();
  if (!targetUrl.startsWith("http://") && !targetUrl.startsWith("https://")) {
    targetUrl = "https://" + targetUrl;
  }

  // 🔧 URL二重化（プロキシURLの入れ子）を剥がす。
  // Instagram/TikTok等のSPAは自分のURLを基準にリンクや履歴を書き換えるため、
  // /api/proxy?url=https://mokori.onrender.com/api/proxy?url=https%3A... と入れ子になり
  // 以降の相対リンクがすべて壊れる（「リンクが破損しているか…」「ページを読み込めませんでした」の正体）。
  {
    const selfHost = String(req.get("host") || "").toLowerCase().split(":")[0];
    for (let guard = 0; guard < 6; guard++) {
      let inner = null;
      try {
        const probe = new URL(targetUrl);
        const probeHost = probe.hostname.toLowerCase();
        const isSelfHost = probeHost === selfHost || probeHost === "localhost" || probeHost === "127.0.0.1";
        if (isSelfHost && (probe.pathname === "/api/proxy" || probe.pathname === "/api/proxy/")) {
          inner = probe.searchParams.get("url");
        }
      } catch (_) {}
      if (!inner) break;
      targetUrl = inner;
      if (!targetUrl.startsWith("http://") && !targetUrl.startsWith("https://")) {
        targetUrl = "https://" + targetUrl;
      }
    }
  }

  // Poki: 言語プレフィックスの無いパス（poki.com/g/drive-mad など）は上流が404を返す。
  // トップのゲームへの直リンクや検索欄からの入力でもゲームが開くよう、既定の /jp を補う。
  try {
    const pk = new URL(targetUrl);
    // 対象は poki.com 本体だけ。games.poki.com の /<site_id>/<game_id> に /jp を挿すと
    // 上流が 400 {"error":"Invalid Game"} を返す（ゲームが一切起動しない原因になる）。
    if (pk.hostname === "poki.com" || pk.hostname === "www.poki.com") {
      const LOCALES = new Set(["en", "jp", "ja", "de", "fr", "es", "pt", "pt-br", "it", "nl", "pl", "ru", "tr", "ar", "hi", "id", "th", "vi", "ko", "zh", "zh-cn", "zh-tw", "sv", "da", "no", "fi", "cs", "ro", "hu", "el", "he", "uk", "ms"]);
      const seg = String(pk.pathname.split("/")[1] || "").toLowerCase();
      if (!LOCALES.has(seg)) {
        pk.pathname = "/jp" + (pk.pathname.startsWith("/") ? pk.pathname : "/" + pk.pathname);
        targetUrl = pk.href;
      }
    }
  } catch (_) {}

  // 🧩 TurboWarp: プロジェクト以外のページ（トップなど）を iframe 内で開くと、
  // TurboWarp側が frame 内からの読み込みを拒否して「Invalid TurboWarp Embed :(
  // See docs.turbowarp.org/embedding for more information.」になる。
  // iframe から来たときは必ず /embed に寄せ、/embed を作れないページは
  // 自ドメインの案内ページを返して行き止まりにしない。
  {
    let tw = null;
    try { tw = new URL(targetUrl); } catch (_) {}
    if (tw && /^(?:www\.)?turbowarp\.org$/i.test(tw.hostname)) {
      const dest = String(req.headers["sec-fetch-dest"] || "").toLowerCase();
      const framed = dest === "iframe" || dest === "frame" || String(req.query._frame || "") === "1";
      const segs = tw.pathname.split("/").filter(Boolean);
      const projectId = /^\d{4,}$/.test(segs[0] || "") ? segs[0] : "";
      const isEmbed = (segs[1] || "").toLowerCase() === "embed";
      if (framed && !isEmbed && String(req.query._tw || "") !== "1") {
        if (projectId) {
          const embedUrl = `https://turbowarp.org/${projectId}/embed${tw.search || "?autoplay=true"}`;
          return res.redirect(`/api/proxy?url=${encodeURIComponent(embedUrl)}&_tw=1`);
        }
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache");
        return res.send(`<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>TurboWarp</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b1220;color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,"Hiragino Kaku Gothic ProN",sans-serif;padding:24px;text-align:center}.card{max-width:420px;background:#111a2e;border:1px solid #24334d;border-radius:16px;padding:22px}a.btn{display:inline-block;margin-top:14px;background:#0284c7;color:#fff;text-decoration:none;border-radius:10px;padding:11px 18px;font-weight:700}input{width:100%;box-sizing:border-box;margin-top:14px;background:#0b1220;border:1px solid #2d3d59;border-radius:10px;padding:11px 12px;color:#fff;font-size:14px}p{font-size:13px;color:#94a3b8;line-height:1.7}</style></head><body><div class="card"><div style="font-size:34px">🧩</div><h2 style="font-size:17px;margin:8px 0">TurboWarp</h2><p>TurboWarpのトップページはアプリ内（iframe）では開けません。<br>新しいタブで開くか、下にプロジェクトIDかURLを入れてください。</p><a class="btn" href="/api/proxy?url=${encodeURIComponent("https://turbowarp.org")}&_tw=1" target="_blank" rel="noopener">🌐 新しいタブで開く</a><input id="twp" placeholder="プロジェクトID 例: 544538470" /><a class="btn" href="#" onclick="var v=(document.getElementById('twp').value||'').trim();if(!v)return false;var m=v.match(/([0-9]{4,})/);if(!m)return false;location.href='/api/proxy?url='+encodeURIComponent('https://turbowarp.org/'+m[1]+'/embed?autoplay=true')+'&_tw=1';return false;">▶ プロジェクトを開く</a></div></body></html>`);
      }
    }
  }

  // Emscripten/WASM等の相対URLが /api/index.wasm に解決された場合の救済。
  // ⚠ これは「ページと同じホストの /api/… が相対解決で迷子になった」ときの救済なので、
  // 別ホストの本物のAPIパス（turbowarp.org のページ → trampoline.turbowarp.org/api/projects/…）
  // には絶対に適用しない。以前はここでターボワープのプロジェクト取得まで書き換えてしまい、
  // JSONの代わりにHTMLが返って「This project is unshared.」になっていた。
  if (targetUrl.includes("/api/") && !targetUrl.includes("proxy?url=")) {
    const assetPart = targetUrl.split("/api/").pop();
    const referer = req.headers.referer || "";
    if (referer.includes("proxy?url=")) {
      try {
        const parentTarget = decodeURIComponent(referer.split("proxy?url=")[1].split("&")[0]);
        const parentHost = new URL(parentTarget).hostname.toLowerCase();
        const targetHost = new URL(targetUrl).hostname.toLowerCase();
        if (parentHost === targetHost) {
          const parentDir = parentTarget.substring(0, parentTarget.lastIndexOf("/") + 1);
          const candidates = [
            parentDir + "webapp/" + assetPart,
            parentDir + assetPart
          ];
          for (const cand of candidates) {
            try {
              const probe = await fetch(cand, { method: "HEAD", headers: { "User-Agent": "Mozilla/5.0" }, redirect: "manual" });
              if (probe.ok) {
                targetUrl = cand;
                break;
              }
            } catch (_) {}
          }
        }
      } catch (_) {}
    }
  }

  let parsedTarget;
  try {
    parsedTarget = new URL(targetUrl);
  } catch (_) {
    return res.status(400).send(renderProxyError("無効なURL形式です", "正しいURL（例: poki.com または https://duckduckgo.com）を入力してください。"));
  }

  if (isBlockedHost(parsedTarget.hostname)) {
    return res.status(403).send(renderProxyError("アクセス制限", "安全保護のため、内部ネットワークやプライベートIPへの接続はブロックされています。"));
  }

  // 🎬 Google IMA（動画広告SDK）は、本物を中継しても「googleドメインから読み込まれていない」
  // と判定されて必ず例外になる（＝Pokiの ⚠ 1件）。ここでAPI互換スタブに差し替え、
  // 広告SDKの失敗でゲームの広告ブレークが止まらないようにする。
  if (/(^|\.)imasdk\.googleapis\.com$/i.test(parsedTarget.hostname) || /\/sdkloader\/ima3[^/]*\.js$/i.test(parsedTarget.pathname)) {
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=1800");
    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.send(IMA_STUB_JS);
  }

  // Instagramのリール/投稿ページ、TikTokの動画ページは、公式サイトが見せないので、もこり内ビューアで再生させる
  // （プロキシ内SPAの再読み込み _spa=1 は、そのままSPAで開き直す）
  if (req.method === "GET" && String(req.query._spa || "") !== "1" && (req.headers.accept || "").includes("text/html")) {
    const hostForRedirect = parsedTarget.hostname.toLowerCase();
    const pathForRedirect = parsedTarget.pathname;
    if (!pathForRedirect.includes("/embed/")) {
      if (hostForRedirect.includes("instagram.com") && /^\/(reel|reels|p|tv)\/[A-Za-z0-9_-]{5,}/i.test(pathForRedirect)) {
        return res.redirect(`/instagram/?url=${encodeURIComponent(targetUrl)}`);
      }
      if (hostForRedirect.includes("tiktok.com") && /^\/@[^/]+\/video\/\d+/i.test(pathForRedirect)) {
        return res.redirect(`/tiktok/?url=${encodeURIComponent(targetUrl)}`);
      }
    }
  }

  let docDone = () => {};
  try {
    const origin = parsedTarget.origin;
    const hostLower = parsedTarget.hostname.toLowerCase();
    const isTiktok = hostLower.includes("tiktok.com");
    const isInstagram = hostLower.includes("instagram.com");
    const isYouTubeHost = /(^|\.)youtube\.com$|(^|\.)youtu\.be$|(^|\.)youtube-nocookie\.com$/i.test(hostLower);

    // Instagramの文書（トップ・探索・リール・人気ページ等）はサーバー側でキャッシュする。
    // MetaはデータセンターIPに 429 を返すことがあり、その1回で画面が無限スピナーになる。
    // 一度取れたページはそのまま返し、上流が失敗したときは期限切れのコピーでも返す。
    const wantsHtmlDoc = req.method === "GET" && String(req.headers.accept || "").includes("text/html");
    // Instagramには利用者ごとの上流Cookieを預かる（無ければ発行）
    const pjarSidValue = isInstagram ? pjarSid(req, res) : "";
    const igPopular = parsedTarget.pathname.startsWith("/popular/");
    // ログイン・登録・DMなどトークン（lsd/csrftoken）を伴う画面はキャッシュしない。
    // 古いトークンのHTMLを返すと、その後のPOSTがCSRFエラーになるため。
    const igCacheableDoc = wantsHtmlDoc && isInstagram && !/^\/(?:accounts|direct|api|graphql)\b/i.test(parsedTarget.pathname);
    const pageCacheKey = igCacheableDoc
      ? (igPopular ? "ig-page:" + targetUrl : "ig-doc:" + targetUrl)
      : null;
    const pageCacheTtl = igPopular ? 5 * 60 * 1000 : 90 * 1000;
    if (pageCacheKey) {
      const hit = socialCacheGet(pageCacheKey);
      if (hit) {
        // キャッシュに預けてあるSet-Cookieを、この利用者のジャーとブラウザにも渡す
        const savedCookies = igDocCookieCache.get(pageCacheKey);
        if (savedCookies && savedCookies.length && pjarSidValue) {
          pjarStore(pjarSidValue, hostLower, savedCookies);
          for (const raw of savedCookies) {
            const rewritten = String(raw).replace(/domain=[^;]+;?/gi, "").replace(/samesite=[^;]+;?/gi, "SameSite=None; Secure;");
            res.append("Set-Cookie", rewritten);
          }
        }
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        res.setHeader("X-Tensai-Cache", "PAGE");
        return res.send(hit);
      }
      // 同じページを取的っている最中なら、その結果を待って共有する
      const pending = proxyDocWait(pageCacheKey);
      if (pending) {
        try { await Promise.race([pending, sleep(9000)]); } catch (_) {}
        const shared = socialCacheGet(pageCacheKey);
        if (shared) {
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
          res.setHeader("X-Tensai-Cache", "PAGE");
          return res.send(shared);
        }
      }
    }
    docDone = proxyDocStart(pageCacheKey);

    let virtualReferer = origin + "/";
    try {
      const browserReferer = new URL(req.headers.referer || "");
      const virtualPageUrl = browserReferer.searchParams.get("url");
      if (virtualPageUrl) {
        const parsedVirtualPage = new URL(virtualPageUrl);
        if (parsedVirtualPage.protocol === "http:" || parsedVirtualPage.protocol === "https:") {
          virtualReferer = parsedVirtualPage.href;
        }
      }
    } catch (_) {}

    let requestOrigin = origin;
    if (parsedTarget.hostname.endsWith("poki.com") || parsedTarget.hostname.endsWith("poki-cdn.com")) {
      virtualReferer = "https://poki.com/";
      requestOrigin = "https://poki.com";
    } else if (isTiktok) {
      virtualReferer = "https://www.tiktok.com/";
      requestOrigin = "https://www.tiktok.com";
    } else if (isInstagram) {
      virtualReferer = "https://www.instagram.com/";
      requestOrigin = "https://www.instagram.com";
    }

    const clientUA = req.headers["user-agent"] || UA_DESKTOP_CHROME;
    const defaultUA = pickUAForHost(parsedTarget.hostname, clientUA);

    const headers = {
      "User-Agent": defaultUA,
      "Accept": req.headers["accept"] || "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
      "Accept-Language": req.headers["accept-language"] || "ja,en-US;q=0.9,en;q=0.8",
      "Referer": virtualReferer
    };

    // ⚠ Origin は CORS/プリフライト・POST のときだけ付くヘッダー。GET の静的アセットに
    // まで付けて送ると Meta 側に API 呼び出しと判定され、データセンターIPへの 429 を
    // 誘発しやすかった（Instagram の Bootloading module failed の一因）。
    // ブラウザが Origin を送ってきたときだけ、上流のオリジンに置き換えて付ける。
    if (req.headers.origin) {
      try {
        headers["Origin"] = new URL(virtualReferer).origin;
      } catch (_) {}
    }
    for (const name of ["authorization", "content-type", "if-match", "if-none-match", "if-range", "if-modified-since", "if-unmodified-since", "x-requested-with", "x-api-key"]) {
      if (req.headers[name]) headers[name] = req.headers[name];
    }
    // 各サイト独自の X-* ヘッダーは中継する。Instagram は x-ig-app-id / x-csrftoken、
    // YouTube は x-youtube-client-name などが無いと API（bootloader・InnerTube）が
    // エラーや 429 になる。ホップバイホップの転送ヘッダーだけ除外する。
    for (const name of Object.keys(req.headers)) {
      if (!name.startsWith("x-")) continue;
      if (/^x-forwarded|x-real-ip|x-request-start|x-timer/i.test(name)) continue;
      if (headers[name] === undefined) headers[name] = req.headers[name];
    }
    if (isYouTubeHost) {
      for (const name of ["sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest"]) {
        if (req.headers[name]) headers[name] = req.headers[name];
      }
    }
    if (req.headers["range"]) {
      headers["Range"] = req.headers["range"];
    }
    // Instagramには預かっている上流Cookie（csrftoken/mid/ig_did等）を付けて送る
    if (isInstagram) {
      const cookieHeader = pjarGet(pjarSidValue, hostLower);
      if (cookieHeader) headers["Cookie"] = cookieHeader;
    }

    const fetchOpts = {
      method: req.method,
      headers,
      redirect: "follow"
    };

    if (req.method !== "GET" && req.method !== "HEAD") {
      if (Buffer.isBuffer(req.rawBody) && req.rawBody.length) {
        // 受信した生のボディをそのまま中継する（Instagram/TikTokのPOSTは再エンコードで壊れる）
        fetchOpts.body = req.rawBody;
      } else if (typeof req.body === "string" || Buffer.isBuffer(req.body)) {
        fetchOpts.body = req.body;
      } else if (req.body && typeof req.body === "object") {
        if ((req.headers["content-type"] || "").includes("application/x-www-form-urlencoded")) {
          fetchOpts.body = new URLSearchParams(req.body).toString();
        } else {
          fetchOpts.body = JSON.stringify(req.body);
          if (!headers["content-type"]) headers["Content-Type"] = "application/json";
        }
      }
    }

    // タイムアウトは「文書」だけ短く切る。JSバンドル（YouTubeのbase.jsは約10MB）まで
    // 14秒で切ると、遅いときに 502 になり画面が白くなる。
    const wantsDocument = String(headers["Accept"] || "").includes("text/html");
    const upstreamTimeout = wantsDocument ? 14000 : 45000;

    // 不変アセットはキャッシュから返す（Ctrl+再読み込み等の明示的な再取得のときだけ取り直す）
    const cacheableAsset = req.method === "GET" && !req.headers.range && isCacheableAsset(hostLower, parsedTarget.pathname);
    const assetKey = cacheableAsset ? "asset:" + targetUrl : null;
    const forceReload = /(^|,)\s*(no-cache|no-store)\b/i.test(String(req.headers["cache-control"] || ""));
    if (assetKey && !forceReload) {
      const hit = assetCacheGet(assetKey);
      if (hit) {
        res.status(200);
        res.setHeader("Content-Type", hit.ct || "application/octet-stream");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Cache-Control", "public, max-age=1800");
        res.setHeader("X-Tensai-Cache", "HIT");
        res.setHeader("X-Tensai-Upstream", "CACHE");
        return res.end(hit.buf);
      }
    }

    let response = await fetchUpstream(targetUrl, headers, fetchOpts, {
      allowUAChange: !isInstagram,
      timeoutMs: upstreamTimeout,
      // InstagramはデータセンターIPの接続を時々切る。一度だけやり直して、
      // その1回でページ全体が502（＝スピナー）になるのを防ぐ。
      retries: isInstagram ? 1 : 0
    });
    // 429 はデータセンターIPへのレート制限。GET なら少し待ってやり直す
    // （Instagram の Bootloading module failed／無限スピナーの直接原因）。
    // InstagramはUAを変えると余計に警戒されるので、同じiOS SafariのUAのまま
    // 時間をおいて2回まで引き直す。
    if (response.status === 429 && req.method === "GET") {
      const retryWaits = isInstagram ? [700, 2000] : [600];
      for (const wait of retryWaits) {
        await sleep(wait);
        try {
          const retryUA = isInstagram
            ? UA_IOS_SAFARI
            : (defaultUA === UA_DESKTOP_CHROME ? UA_IOS_SAFARI : UA_DESKTOP_CHROME);
          const retryHeaders = { ...headers, "User-Agent": retryUA };
          response = await fetchUpstream(targetUrl, retryHeaders, fetchOpts, {
            allowUAChange: false,
            timeoutMs: upstreamTimeout
          });
          if (response.status !== 429) break;
        } catch (_) {}
      }
    }
    const contentType = response.headers.get("content-type") || "";
    // 上流（Instagram）が実際に返したステータスを外から見えるようにする
    res.setHeader("X-Tensai-Upstream", String(response.status));
    // 上流が発行したCookieを預かる（次のajax・ログインで同じ上流に見せるため）
    if (pjarSidValue) {
      try { pjarStore(pjarSidValue, hostLower, pjarSetCookies(response)); } catch (_) {}
    }

    // 上流が 429/5xx を返しても、一度取れているページがあればそれを返す
    // （無限スピナー・「リンクが破損しています」を出さないための最後の砦）
    if (pageCacheKey && response.status >= 400) {
      const staleDoc = socialCacheGetAny(pageCacheKey);
      if (staleDoc) {
        docDone();
        res.status(200);
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        res.setHeader("X-Tensai-Stale", "1");
        return res.send(staleDoc);
      }
    }

    // Instagramのモジュール取得（bootloader-endpoint）は、一度でも 200 が取れたら
    // そのJSONをキャッシュし、429/404 のときはキャッシュを返して無限スピナーを止める。
    const isIgBootloader = req.method === "GET" && isInstagram && /\/ajax\/bootloader-endpoint\/?$/i.test(parsedTarget.pathname);
    const bootCacheKey = isIgBootloader ? "ig-boot:" + targetUrl : null;
    if (bootCacheKey && response.status !== 200) {
      const staleBoot = socialCacheGetAny(bootCacheKey);
      if (staleBoot) {
        res.status(200);
        res.setHeader("Content-Type", "application/javascript; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        res.setHeader("X-Tensai-Stale", "1");
        return res.send(staleBoot);
      }
    }
    if (bootCacheKey && response.status === 200) {
      const bootBody = await response.text();
      socialCacheSet(bootCacheKey, bootBody, 20 * 60 * 1000);
      res.setHeader("Content-Type", response.headers.get("content-type") || "application/javascript; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      return res.send(bootBody);
    }

    // Instagramが回線制限（429）を返したときは、壊れたページではなく案内を出す
    if (response.status === 429 && isInstagram && (req.headers.accept || "").includes("text/html")) {
      const igLink = (p) => `/api/proxy?url=${encodeURIComponent("https://www.instagram.com" + p)}`;
      return res.status(429).send(renderProxyError(
        "Instagramがこのページだけアクセスを制限しています",
        "Instagram側の回線制限（429）で、ログイン・DM・設定のようなログインが必要なページはいま開けません。見るだけのページ（トップ・リール・探索・新規登録）は開けます。<br>数十秒おいてから「もう一度読み込む」を押すと通ることがあります。",
        `/api/proxy?url=${encodeURIComponent(targetUrl)}`,
        {
          links: [
            { href: igLink("/reels/"), label: "🎬 リールを見る" },
            { href: igLink("/explore/"), label: "🔎 探索する" },
            { href: igLink("/accounts/emailsignup/"), label: "📝 新規登録" }
          ],
          note: "Instagram公式アプリでログイン済みなら、このプロキシからも見られるページが増えます。"
        }
      ));
    }

    res.status(response.status);
    res.setHeader("X-Tensai-Proxy", "v2026-11-15d");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "*");

    // Iframe busting 解除
    res.removeHeader("X-Frame-Options");
    res.removeHeader("Content-Security-Policy");
    res.removeHeader("Cross-Origin-Opener-Policy");
    res.removeHeader("Cross-Origin-Embedder-Policy");
    // 上流の Referrer-Policy（poki の strict-origin 等）を中継すると、プロキシ内の
    // 相対アセット要求がオリジンだけのRefererになり、/api/index.wasm（Pokiゲームの
    // wasm）の救済が効かずゲームがロードで止まる。同一オリジンには完全URLを送る既定に戻す。
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");

    for (const [key, val] of response.headers.entries()) {
      const lower = key.toLowerCase();
      if (!["content-security-policy", "x-frame-options", "cross-origin-opener-policy", "cross-origin-embedder-policy", "content-encoding", "transfer-encoding", "content-length", "connection", "referrer-policy", "permissions-policy"].includes(lower)) {
        if (lower === "set-cookie") {
          const rewritten = val.replace(/domain=[^;]+;?/gi, "").replace(/samesite=[^;]+;?/gi, "SameSite=None; Secure;");
          res.append("Set-Cookie", rewritten);
        } else {
          res.setHeader(key, val);
        }
      }
    }

    if (contentType.includes("text/html")) {
      // 🎮 Poki: サイトロック（このゲームは他サイトでは遊べない）は、案内ページに差し替える。
      //    Pokiのゲームは「別サイトで開かれた」と判定するとページごと /sitelock へ
      //    飛ばしてしまい、プロキシ内では白いメニュー画面になるだけだった。
      const isPokiHost = /(^|\.)poki\.com$/i.test(parsedTarget.hostname);
      const isPokiCdnHost = /(^|\.)poki-cdn\.com$/i.test(parsedTarget.hostname);
      if ((isPokiHost && /\/sitelock/i.test(parsedTarget.pathname)) ||
          (isPokiCdnHost && /game-not-available/i.test(parsedTarget.pathname))) {
        res.status(200);
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        return res.send(renderPokiLockPage(targetUrl, isPokiCdnHost));
      }

      let html = await response.text();
      const proxyBase = "/api/proxy?url=";
      const baseUrl = response.url || targetUrl;
      const isYouTubeSite = /(^|\.)youtube\.com$|(^|\.)youtu\.be$|(^|\.)youtube-nocookie\.com$/i.test(parsedTarget.hostname);

      // 既存の <base> タグと integrity 属性を除去（プロキシURL誤解決とSRI拒否の根絶）
      html = html.replace(/<base\b[^>]*>/gi, "");
      html = html.replace(/\bintegrity=["'][^"']*["']/gi, "");

      // Poki等のBot判定ヘッダー・変数を安全に解除
      html = html.replace(/window\.pokiBotScore\s*=\s*\d+;/gi, "window.pokiBotScore = 0;");
      html = html.replace(/window\.pokiBotVerified\s*=\s*false;/gi, "window.pokiBotVerified = true;");
      html = html.replace(/window\.pokiCrawlerBlock\s*=\s*["'][^"']*["'];/gi, 'window.pokiCrawlerBlock = "";');
      html = html.replace(/function T\(e\)\{void 0===window\.pokiBotDetected&&\(window\.pokiBotDetected=e\)\}/gi, "function T(e){window.pokiBotDetected=false;}");
      html = html.replace(/window\.pokiBotDetectedPromise\s*=\s*Promise\.race\(\[[^\]]+\]\);/gs, "window.pokiBotDetectedPromise=Promise.resolve([]);window.pokiBotDetected=false;");

      const selfHostName = String(req.get("host") || "").toLowerCase().split(":")[0];

      function resolveUrl(rel) {
        if (!rel || rel.startsWith("data:") || rel.startsWith("javascript:") || rel.startsWith("#") || rel.startsWith("blob:")) {
          return rel;
        }
        try {
          const absUrl = new URL(rel, baseUrl);
          // すでにプロキシURL（自ドメインの /api/proxy）なら再ラップしない＝入れ子の根本防止
          if (absUrl.hostname.toLowerCase() === selfHostName && (absUrl.pathname === "/api/proxy" || absUrl.pathname === "/api/proxy/")) {
            return rel;
          }
          // 自ドメイン（もこり本体のページ）への絶対リンクはそのまま（/tube/ 等への誤中継を防ぐ）
          if (absUrl.hostname.toLowerCase() === selfHostName) {
            return absUrl.pathname + absUrl.search + absUrl.hash;
          }
          // 💡 YouTube は「本物のパス」をそのまま配る（中継はサーバー側の
          // __px_origin Cookie 救済がやる）。location.pathname や a.href が本物の
          // YouTube のままでないと、SPA のルーターやモジュールローダーが壊れる
          // （Error("rc") → (0,_.xi) is not a function →「現在オフラインです」）。
          if (isYouTubeSite && /(^|\.)youtube\.com$/i.test(absUrl.hostname)) {
            return absUrl.pathname + absUrl.search + absUrl.hash;
          }
          // 💡 YouTube のJS/CSSバンドルだけは「ルート相対の疑似パス」で配る。
          // モジュールローダーが #base-js の src に `/_/js/` と `/k=` が含まれるか検証し、
          // 無いと Error("rc") を投げて起動を止める（その後モジュールが全部 null になり
          // `(0,_.xi) is not a function` →「現在オフラインです」になる）。
          // パスを保ったまま配れば検証を通り、読み込みは `/_/js/` 用の中継ルートが受ける。
          if (isYouTubeSite && /\/_\/(?:js|ss)\//.test(absUrl.pathname)) {
            return absUrl.pathname + absUrl.search;
          }
          if (absUrl.pathname.endsWith(".js") && !absUrl.searchParams.has("_v")) {
            absUrl.searchParams.set("_v", "101");
          }
          return proxyBase + encodeURIComponent(absUrl.href);
        } catch (_) {
          return rel;
        }
      }

      function resolveSrcset(val) {
        if (!val) return val;
        return val.replace(/(\S+)(?:\s+([\d\.]+[wx]))?(?:,\s*|$)/g, (match, u, desc) => {
          if (!u) return match;
          const proxied = resolveUrl(u);
          const suffix = match.trim().endsWith(",") ? ", " : "";
          return proxied + (desc ? ` ${desc}` : "") + suffix;
        });
      }

      html = html.replace(/\b(href|src|action|data-src|poster|data-url)=["']([^"']+)["']/gi, (match, attr, val) => {
        return `${attr}="${resolveUrl(val)}"`;
      });
      html = html.replace(/\b(srcset|data-srcset)=["']([^"']+)["']/gi, (match, attr, val) => {
        return `${attr}="${resolveSrcset(val)}"`;
      });
      html = html.replace(/url\(\s*["']?([^"')]+)["']?\s*\)/gi, (match, val) => {
        return `url("${resolveUrl(val)}")`;
      });

      // Instagramのリール・投稿リンク、TikTokの動画リンクは、もこり内ビューアへ直結させる
      // （公式サイト側はログイン壁を出して再生できないため）
      if (isInstagram || isTiktok) {
        html = html.replace(/href="\/api\/proxy\?url=([^"]+)"/g, (match, enc) => {
          let tv;
          try {
            tv = decodeURIComponent(enc);
          } catch (_) {
            return match;
          }
          if (isInstagram && /^https?:\/\/[^/]*instagram\.com\/(reel|reels|p|tv)\//i.test(tv)) {
            return `data-proxy-viewer="1" href="/instagram/?url=${encodeURIComponent(tv)}"`;
          }
          if (isTiktok && /^https?:\/\/[^/]*tiktok\.com\/@[^/]+\/video\/\d+/i.test(tv)) {
            return `data-proxy-viewer="1" href="/tiktok/?url=${encodeURIComponent(tv)}"`;
          }
          return match;
        });
      }

      // PokiのgameUri（games.poki.comのPARAMS）をプロキシURLに直接書き換え
      html = html.replace(/"gameUri"\s*:\s*"([^"]+)"/g, (match, val) => {
        return `"gameUri":"${resolveUrl(val)}&_ts=${Date.now()}"`;
      });
      html = html.replace(/'gameUri'\s*:\s*'([^']+)'/g, (match, val) => {
        return `'gameUri':'${resolveUrl(val)}&_ts=${Date.now()}'`;
      });

      const isPokiSite = /(^|\.)poki\.com$|poki-cdn\.com$|turbowarp\.org$|fancade\.com$/i.test(parsedTarget.hostname);
      // 🎮 Poki: ゲーム本体（games.poki.com）のURLを上流HTMLから確定してクライアントに渡す。
      //    上流HTMLの gameUri / file.content は \u002F エスケープされたJSONの中にあり、
      //    クライアント側の文字列処理では壊れやすかった（＝ゲームが起動しない／
      //    「読み込み中」のままになる直接原因）。ここで正しくほどいておく。
      let pokiGameUrl = null;
      if (/^(www\.)?poki\.com$/i.test(parsedTarget.hostname) && /^(\/[a-z]{2})?\/g\//i.test(parsedTarget.pathname)) {
        try {
          const decoded = html
            .replace(/\\u002F/gi, "/")
            .replace(/\\\//g, "/")
            .replace(/\\\\/g, "\\");
          const found = decoded.match(/https?:\/\/games\.poki\.com\/[A-Za-z0-9._~:\/?#\[\]@!$&'()*+,;=%-]+/g) || [];
          const urls = [];
          for (const raw of found) {
            const u = raw.replace(/[\\"'\s<>]+$/g, "");
            if (/^https?:\/\/games\.poki\.com\/.+/.test(u) && !urls.includes(u)) urls.push(u);
          }
          // 埋め込み用の /<site_id>/<game_id> 形式を優先する（公式プレイヤーと同じ形）
          urls.sort((a, b) => ((b.includes("/458768/") ? 1 : 0) - (a.includes("/458768/") ? 1 : 0)) || (b.length - a.length));
          pokiGameUrl = urls[0] || null;
        } catch (_) {
          pokiGameUrl = null;
        }
      }
      const pokiGameProxyUrl = pokiGameUrl
        ? "/api/proxy?url=" + encodeURIComponent(pokiGameUrl)
        : null;

      // 🎬 ページのスクリプトより先に広告SDKの互換スタブを読みませる（同期スクリプトなので
      // 後続のゲームコードが google.ima を触る時点では必ず存在する）。本物を読みに行っても
      // 同じスタブが返るので二重にはならない。
      const imaPreseed = isPokiSite
        ? `<script src="/api/proxy?url=${encodeURIComponent("https://imasdk.googleapis.com/js/sdkloader/ima3.js")}"></script>`
        : "";
      const interceptScript = `
<script>
(function() {
  var baseUrl = ${JSON.stringify(baseUrl)};
  var baseObj;
  try {
    baseObj = new URL(baseUrl);
  } catch(_) {
    baseObj = { pathname: '/', search: '', hash: '', href: baseUrl, origin: '' };
  }

  window.__proxy_pathname = baseObj.pathname || '/';
  window.__proxy_search = baseObj.search || '';
  window.__proxy_hash = baseObj.hash || '';
  window.__proxy_href = baseObj.href || baseUrl;
  window.__pxPokiGame = ${JSON.stringify(pokiGameProxyUrl)};

  var IS_POKI = ${isPokiSite};

  // 🎬 YouTube はモジュールローダーの検証（#base-js の src に /_/js/ と /k=）と
  // location 基準のAPI呼び出しがあるので、専用の扱いをする
  var IS_YOUTUBE = /(^|\\.)youtube\\.com$|(^|\\.)youtu\\.be$/i.test(baseObj.hostname || '');

  // 📸 Instagramの「アプリでこのリール動画を見る」全画面ナグを自動で閉じる
  // （動画の上に被さって「見れない」ように感じる最大の原因。閉じるだけなので副作用なし）
  var PX_IS_IG = (function () {
    var h = (baseObj.hostname || '').toLowerCase();
    return h === 'instagram.com' || h.slice(-14) === '.instagram.com';
  })();
  if (PX_IS_IG) {
    (function () {
      var closed = 0;
      var timer = setInterval(function () {
        if (closed >= 8) { clearInterval(timer); return; }
        var dialogs = document.querySelectorAll('[role="dialog"]');
        var upsell = null;
        for (var i = 0; i < dialogs.length; i++) {
          var txt = dialogs[i].innerText || '';
          if (txt.indexOf('アプリでこのリール') >= 0 || txt.indexOf('アプリを利用すると') >= 0) { upsell = dialogs[i]; break; }
        }
        if (!upsell) return;
        // 閉じるボタンはダイアログの外側にあることが多いので、ラベルが完全一致するものだけを押す
        // （「Instagramを開く」「登録する」等は絶対に押さない）
        var cand = document.querySelectorAll('[aria-label="閉じる"],[aria-label="Close"],img[alt="閉じる"],img[alt="Close"]');
        for (var k = 0; k < cand.length; k++) {
          var el = cand[k];
          try {
            if (el.closest('[role="dialog"]')) continue;
            var target = el;
            if (el.tagName === 'IMG' || el.tagName === 'svg' || el.tagName === 'svg' || el.tagName === 'SPAN' || el.tagName === 'DIV') {
              target = el.closest('button,[role="button"]') || null;
            }
            if (!target) continue;
            if (target.tagName === 'A' || target.closest('a[href]')) continue;
            if (!target.getClientRects || target.getClientRects().length === 0) continue;
            target.click();
            closed++;
            return;
          } catch (_) {}
        }
      }, 800);
      setTimeout(function () { clearInterval(timer); }, 25000);
    })();
  }

  // 🧭 SPAのルーター対策: TikTokは location.pathname が既知のルートでないと
  // 自前の /404 へ飛ばしてしまう。プロキシのURLは常に /api/proxy なので、
  // 表示上のパスだけを「本物のサイトのパス」に合わせる（history.replaceState は
  // 通信を起こさないので安全。再読み込みは __px_origin Cookie 側で救済される）。
  var IS_TIKTOK = /(^|\.)tiktok\.com$/i.test(baseObj.hostname || '');
  // 「見た目のパス」を作る: 上流のパスをそのままアドレスバーに出す。
  // ホーム（/）だけは、再読み込みで mokori のトップに落ちないよう __px=1 を付ける。
  function pxVisualPath(pathname, search, hash) {
    var p = pathname || '/';
    var s = search || '';
    if (p === '/' && s.indexOf('__px=') < 0) s = (s ? s + '&' : '?') + '__px=1';
    return p + s + (hash || '');
  }
  window.__pxVisualPath = pxVisualPath;
  if (IS_TIKTOK || IS_YOUTUBE) {
    try {
      var upPath = baseObj.pathname || '/';
      if (IS_TIKTOK && (!upPath || upPath === '/')) upPath = '/foryou';
      if (upPath.indexOf('/api/') !== 0) {
        window.__pxFakePath = true;
        history.replaceState(history.state, '', pxVisualPath(upPath, baseObj.search, baseObj.hash));
      }
    } catch (_) {}
  }

  // 🚦 リロードループ検知（同じURLを短時間に何度も読み直したら止める）
  (function () {
    try {
      var key = '__pxloop:' + baseUrl;
      var rec = {};
      try { rec = JSON.parse(sessionStorage.getItem(key) || '{}') || {}; } catch (_) { rec = {}; }
      var now = Date.now();
      if (!rec.t || rec.n === undefined || (now - rec.t) > 10000) { rec = { n: 1, t: now }; }
      else { rec.n = rec.n + 1; rec.t = now; }
      sessionStorage.setItem(key, JSON.stringify(rec));
      window.__pxLoadCount = rec.n;
    } catch (_) { window.__pxLoadCount = 1; }
  })();

  // 🛡 リロードループを抜けられないときは、Safariのエラー画面に任せずここで止める
  function showLoopPanel() {
    if (document.getElementById('__px_loop_panel')) return;
    var p = document.createElement('div');
    p.id = '__px_loop_panel';
    p.style.cssText = 'position:fixed;left:0;right:0;top:0;bottom:0;z-index:2147483647;background:#0b1120;color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:flex;align-items:center;justify-content:center;padding:20px;';
    p.innerHTML = '<div style="background:#1e293b;border:1px solid #334155;border-radius:16px;padding:22px;max-width:420px;text-align:center;">' +
      '<div style="font-size:20px;font-weight:bold;color:#fbbf24;margin-bottom:10px;">このページの読み込みを止めました</div>' +
      '<div style="font-size:13px;color:#94a3b8;line-height:1.7;margin-bottom:16px;">同じページが何度も自動で読み直されていたので、端末が重くならないように一度止めています。</div>' +
      '<div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">' +
      '<a href="#" id="__px_loop_retry" style="background:#0284c7;color:#fff;text-decoration:none;border-radius:8px;padding:9px 14px;font-size:13px;font-weight:bold;">もう一度だけ試す</a>' +
      '<a href="/tensai-proxy/" style="background:#334155;color:#cbd5e1;text-decoration:none;border-radius:8px;padding:9px 14px;font-size:13px;font-weight:bold;">🏠 ホーム</a>' +
      '</div></div>';
    (document.body || document.documentElement).appendChild(p);
    var btn = document.getElementById('__px_loop_retry');
    if (btn) btn.addEventListener('click', function (e) {
      e.preventDefault();
      try { sessionStorage.removeItem('__pxloop:' + baseUrl); } catch (_) {}
      location.reload();
    });
  }
  if ((window.__pxLoadCount || 0) >= 4) {
    if (document.body) showLoopPanel();
    else document.addEventListener('DOMContentLoaded', showLoopPanel);
  }

  // 🧹 プロキシ内でService Workerを登録させない（mokori側のキャッシュを壊し、
  // 「ページを読み込めませんでした」の原因になるため）
  try {
    if (navigator.serviceWorker) {
      try { navigator.serviceWorker.register = function () { return Promise.reject(new Error('proxy: service worker disabled')); }; } catch (_) {}
      try {
        navigator.serviceWorker.getRegistrations().then(function (rs) {
          (rs || []).forEach(function (r) {
            try {
              var sc = r.scope || '';
              if (sc.indexOf('/api/proxy') >= 0 || sc === location.origin + '/') r.unregister();
            } catch (_) {}
          });
        }).catch(function () {});
      } catch (_) {}
    }
  } catch (_) {}

  // 🩺 ページ内で起きたJSエラーを小さな⚠バッジに集める（白画面・無言の停止をなくす）
  (function () {
    var errs = [];
    function paint() {
      var b = document.getElementById('__px_err_badge');
      if (!b && errs.length) {
        b = document.createElement('div');
        b.id = '__px_err_badge';
        b.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:2147483646;background:#7f1d1d;color:#fecaca;border:1px solid #b91c1c;border-radius:999px;padding:3px 9px;font:11px -apple-system,BlinkMacSystemFont,sans-serif;cursor:pointer;opacity:0.9;';
        b.addEventListener('click', function () {
          var pn = document.getElementById('__px_err_panel');
          if (pn) { pn.parentNode.removeChild(pn); return; }
          pn = document.createElement('div');
          pn.id = '__px_err_panel';
          pn.style.cssText = 'position:fixed;left:8px;right:8px;bottom:36px;z-index:2147483646;max-height:45vh;overflow:auto;background:#111827;color:#e5e7eb;border:1px solid #374151;border-radius:12px;padding:10px 12px;font:11px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;';
          var NL = String.fromCharCode(10); pn.textContent = '⚠ このページで起きたエラー（' + errs.length + '件）' + NL + errs.join(NL);
          (document.body || document.documentElement).appendChild(pn);
        });
        (document.body || document.documentElement).appendChild(b);
      }
      if (b) { b.textContent = '⚠ ' + errs.length; b.style.display = 'block'; }
    }
    function add(msg) {
      if (!msg) return;
      msg = String(msg).slice(0, 160);
      if (msg === 'Script error.' || errs.indexOf(msg) >= 0 || errs.length >= 8) return;
      // 🧹 サイト内部の無害な計測SDKのエラーはバッジに数えない（TikTok の
      // sync_web_sdk / a.init、Instagram の getMessage など）。見ても何もできない。
      if (/(sync_web_sdk|init is not a function|getMessage is not a function|ResizeObserver loop|__gCrWeb|Non-Error promise rejection|googletagmanager|doubleclick|IMA SDK|imasdk|google\.ima|AdsLoader|AdsManager|adTagUrl|VAST|AdError)/i.test(msg)) return;
      errs.push(msg);
      paint();
    }
    window.addEventListener('error', function (e) {
      try { add((e && (e.message || (e.error && e.error.message))) || ''); } catch (_) {}
    }, true);
    window.addEventListener('unhandledrejection', function (e) {
      try {
        var r = e && e.reason;
        add(r && (r.message || r.toString ? r.toString() : r));
      } catch (_) {}
    });
    window.__pxErrors = errs;
  })();

  var mockLocation = {
    get pathname() { return window.__proxy_pathname; },
    set pathname(v) { window.__proxy_pathname = v; },
    get search() { return window.__proxy_search; },
    set search(v) { window.__proxy_search = v; },
    get hash() { return window.__proxy_hash; },
    set hash(v) { window.__proxy_hash = v; },
    get href() { return window.__proxy_href; },
    set href(v) {
      if (typeof v === 'string' && !v.includes('/api/proxy')) {
        if (v.charAt(0) === '/' && !v.startsWith('//')) {
          try {
            var absSelf = new URL(v, baseUrl);
            if (absSelf.hostname === window.location.hostname) { location.href = v; return; }
          } catch (_) {}
        }
        location.href = '/api/proxy?url=' + encodeURIComponent(new URL(v, baseUrl).href);
      } else {
        location.href = v;
      }
    },
    get origin() { return baseObj.origin; },
    get host() { return baseObj.host; },
    get hostname() { return baseObj.hostname; },
    get port() { return baseObj.port; },
    get protocol() { return baseObj.protocol; },
    assign: function(url) { this.href = url; },
    replace: function(url) { this.href = url; },
    reload: function() { location.reload(); },
    toString: function() { return window.__proxy_href; }
  };
  window.__proxy_location = mockLocation;

  // Poki専用: 重いSPA（Instagram/TikTok等）ではWebKitが落ちる原因になるため、Poki系だけに限定
  if (IS_POKI) {
  try {
    var winProxy = new Proxy(window, {
      get: function(target, prop) {
        if (prop === 'location') return mockLocation;
        var val = target[prop];
        return typeof val === 'function' ? val.bind(target) : val;
      }
    });
    Object.defineProperty(Document.prototype, 'defaultView', {
      configurable: true,
      enumerable: true,
      get: function() { return winProxy; }
    });
  } catch(_) {}
  }

  if (IS_POKI) try {
    localStorage.setItem('poki_nobot', 'true');
    window.pokiDebug = true;
    window.poki_nobot = true;
    var targetSDK = {
      init: function() { return Promise.resolve(); },
      gameLoadingStart: function() {},
      gameLoadingFinished: function() {},
      gameLoadingProgress: function() {},
      gameplayStart: function() {},
      gameplayStop: function() {},
      commercialBreak: function() { return Promise.resolve(); },
      rewardedBreak: function() { return Promise.resolve(true); },
      displayAd: function() { return Promise.resolve(); },
      destroyAd: function() {},
      setDebug: function() {},
      happyTime: function() {},
      showLeaderboard: function() { return Promise.resolve(); },
      getLeaderboard: function() { return Promise.resolve([]); },
      measure: function() {},
      setPlayerAge: function() {},
      toggleMute: function() {},
      captureError: function() {},
      muteAd: function() {},
      setPayload: function() {},
      customEvent: function() {},
      getPayload: function() { return Promise.resolve({}); },
      isAdBlocked: function() { return false; },
      getParam: function() { return null; },
      shareableURL: function() { return Promise.resolve(window.__proxy_href); },
      dequeue: function() {}
    };
    window.PokiSDK = new Proxy(targetSDK, {
      get: function(t, p) {
        if (p in t) return t[p];
        return function() { return Promise.resolve(); };
      }
    });
    window.pokiBotDetected = [];
    window.pokiBotScore = 0;
    window.pokiBotVerified = true;
    window.pokiCrawlerBlock = "";
    window.pokiBotDetectedPromise = Promise.resolve([]);
  } catch(_) {}

  if (IS_POKI && baseUrl.includes('poki.com')) {
    // Poki自身のプレイヤーが先にゲームiframeを作る。こちらが重ねて作ると
    // 同じゲームが2つ同時にロードされ、広告SDKも二重初期化されて
    // ローディングが完了しない（＝ゲームが始まらない）。4秒待っても
    // プレイヤーが出てこないときだけ自前でマウントする。
    var pokiMountAt = Date.now() + 4000;

    // 🚫 Pokiのサイトロック（このゲームは公式サイトの中だけで起動する）を検知して案内する
    function showPokiLockNotice(gp) {
      if (!gp || gp.querySelector('#__px_poki_lock')) return;
      var box = document.createElement('div');
      box.id = '__px_poki_lock';
      box.style.cssText = 'position:absolute;top:0;left:0;right:0;bottom:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:24px;background:#0f172a;color:#e2e8f0;text-align:center;z-index:9;';
      var h = document.createElement('div');
      h.style.cssText = 'font-size:17px;font-weight:700;color:#fbbf24;';
      h.textContent = 'このゲームはPoki公式サイトの中だけで起動する仕様です';
      var p = document.createElement('div');
      p.style.cssText = 'font-size:13px;line-height:1.8;color:#94a3b8;max-width:540px;';
      p.textContent = 'Poki側のサイト制限で、プロキシからはこのタイトルを起動できません（ゲーム本体ではなくPokiの制限です）。下のミラー版なら同じゲームをそのまま遊べます。';
      box.appendChild(h);
      box.appendChild(p);
      var row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:10px;flex-wrap:wrap;justify-content:center;';
      var mirrors = [
        ['🚗 Drive Mad', 'https://anonymousbirb5100.github.io/drive-mad/drive-mad-new/'],
        ['😈 Level Devil', 'https://10minutestilldawnonline.github.io/a77/level-devil/'],
        ['🏃 Subway Surfers', 'https://arcadeclash.github.io/subway-surfers-unblocked/']
      ];
      for (var mi = 0; mi < mirrors.length; mi++) {
        var a = document.createElement('a');
        a.href = '/api/proxy?url=' + encodeURIComponent(mirrors[mi][1]);
        a.textContent = mirrors[mi][0];
        a.style.cssText = 'background:#1e293b;border:1px solid #334155;color:#e2e8f0;text-decoration:none;padding:9px 14px;border-radius:10px;font-size:12.5px;font-weight:600;';
        row.appendChild(a);
      }
      var home = document.createElement('a');
      home.href = '/tensai-proxy/';
      home.textContent = '🎮 ゲーム一覧へ戻る';
      home.style.cssText = 'background:#0284c7;color:#fff;text-decoration:none;padding:9px 16px;border-radius:10px;font-size:12.5px;font-weight:700;';
      row.appendChild(home);
      box.appendChild(row);
      gp.appendChild(box);
    }

    function watchPokiSitelock(frame, gp) {
      // サイトロックはゲーム → games.poki.com → game-not-available のように
      // iframe が入れ子になることがあるので、深さ3まで見る。
      function deepLocked(win, depth) {
        try {
          var doc = win ? win.document : null;
          if (!doc) return false;
          var txt = doc.body ? (doc.body.innerText || '') : '';
          if (txt.indexOf('not available to play') >= 0) return true;
          if (depth <= 0) return false;
          var frames = doc.querySelectorAll('iframe');
          for (var i = 0; i < frames.length; i++) {
            try {
              if ((frames[i].src || '').indexOf('game-not-available') >= 0) return true;
              if (deepLocked(frames[i].contentWindow, depth - 1)) return true;
            } catch (e) {}
          }
        } catch (e) {}
        return false;
      }
      var tries = 0;
      var timer = setInterval(function () {
        tries++;
        var locked = false;
        try {
          locked = deepLocked(frame.contentWindow, 3);
          var wLoc = frame.contentWindow && frame.contentWindow.location ? (frame.contentWindow.location.href || '') : '';
          if (wLoc.indexOf('sitelock') >= 0) locked = true;
        } catch (e) {}
        if (locked) { clearInterval(timer); showPokiLockNotice(gp); return; }
        if (tries > 15) clearInterval(timer);
      }, 1200);
    }
    function tryMountPokiGame() {
      if (Date.now() < pokiMountAt) return false;
      if (document.querySelector('iframe#game-element') || document.querySelector('#game-player iframe')) return true;
      if (window.__pxPokiClosed) return true;
      var errEl = document.getElementById('pageError');
      if (errEl) {
        errEl.style.display = 'none';
        errEl.innerHTML = '';
      }
      var gp = document.getElementById('game-player');
      if (!gp && baseUrl.includes('/g/')) {
        // 自前でゲームを出すときは全画面オーバーレイにする。
        // Pokiのページ内に差し込むと、ヒーロー画像や広告枠が上に重なって
        // ゲームが見えない・操作できないことがあったため。
        gp = document.createElement('div');
        gp.id = 'game-player';
        gp.style.cssText = 'position:fixed;top:38px;left:0;right:0;bottom:0;z-index:2147483000;background:#0f172a;overflow:hidden;';
        var closeBtn = document.createElement('button');
        closeBtn.textContent = '✕ 閉じる';
        closeBtn.style.cssText = 'position:absolute;top:8px;right:8px;z-index:5;background:rgba(15,23,42,0.85);color:#e2e8f0;border:1px solid #334155;border-radius:8px;padding:6px 10px;font:12px -apple-system,BlinkMacSystemFont,sans-serif;cursor:pointer;';
        closeBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          window.__pxPokiClosed = true;
          if (gp && gp.parentElement) gp.parentElement.removeChild(gp);
        });
        gp.appendChild(closeBtn);
        gp.__pxOwn = true;
        if (document.body) document.body.appendChild(gp);
      }

      if (!gp) return false;
      if (gp.querySelector('iframe')) return true;

      var contentUrl = window.__pxPokiGame || null;
      try {
        if (!contentUrl && window.INITIAL_STATE && window.INITIAL_STATE.api && window.INITIAL_STATE.api.queries) {
          for (var k in window.INITIAL_STATE.api.queries) {
            if (k.startsWith('getGame(')) {
              var qData = window.INITIAL_STATE.api.queries[k].data;
              if (qData && (qData.content || (qData.file && qData.file.content))) {
                contentUrl = qData.content || qData.file.content;
                break;
              }
            }
          }
        }
      } catch(e) {}

      // ※以前はここで HTML から games.poki.com のURLを正規表現で拾っていたが、
      //   上流のJSONは \u002F でエスケープされており、テンプレート文字列の
      //   エスケープと重なってURLが壊れ、ゲームがマウントされず「真っ白／
      //   読み込み中のまま」になっていた。URLはサーバー側で確定させて
      //   window.__pxPokiGame で渡す（上の contentUrl がそれ）。

      if (contentUrl) {
        var proxyUrl = contentUrl.indexOf('/api/proxy?url=') === 0
          ? contentUrl
          : '/api/proxy?url=' + encodeURIComponent(contentUrl);
        if (proxyUrl.indexOf('_ts=') < 0) proxyUrl += '&_ts=' + Date.now();
        var iframe = document.createElement('iframe');
        iframe.id = 'game-element';
        iframe.name = 'gameFrame';
        iframe.src = proxyUrl;
        iframe.style.width = '100%';
        iframe.style.height = '100%';
        iframe.style.border = 'none';
        iframe.style.minHeight = '650px';
        iframe.allowFullscreen = true;
        iframe.setAttribute('allow', 'autoplay; fullscreen; camera; focus-without-user-activation *; monetization; gamepad; keyboard-map *; xr-spatial-tracking; clipboard-write; web-share; accelerometer; magnetometer; gyroscope; microphone *; screen-wake-lock');
        iframe.setAttribute('sandbox', 'allow-forms allow-modals allow-orientation-lock allow-pointer-lock allow-popups allow-popups-to-escape-sandbox allow-presentation allow-scripts allow-same-origin allow-downloads');
        var oldFrames = gp.querySelectorAll('iframe');
        if (gp.__pxOwn) {
          // 自前の全画面オーバーレイ: 「閉じる」ボタンを残すため iframe だけ外す
          for (var oi = 0; oi < oldFrames.length; oi++) oldFrames[oi].parentNode.removeChild(oldFrames[oi]);
        } else {
          // Poki自身のプレイヤー枠: ポスターや再生ボタンが上に重なるので中身を空にする
          gp.innerHTML = '';
        }
        gp.appendChild(iframe);
        watchPokiSitelock(iframe, gp);
        return true;
      }
      return false;
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', tryMountPokiGame);
    } else {
      tryMountPokiGame();
    }
    var checkTimer = setInterval(tryMountPokiGame, 400);
    setTimeout(function() { clearInterval(checkTimer); }, 25000);
  }

  function toProxy(u) {
    if (!u || typeof u !== 'string' || u.startsWith('data:') || u.startsWith('blob:') || u.startsWith('javascript:') || u.startsWith('#') || u.includes('/api/proxy?url=') || /^\\/(?:tensai-proxy|tube|music|tiktok|instagram|mail\.html|downloads)(?:\\/|$)/.test(u)) return u;
    try {
      var absUrl = new URL(u, baseUrl);
      // もこり本体（自ドメイン）宛ては中継しない
      if (absUrl.hostname === window.location.hostname) {
        return absUrl.pathname + absUrl.search + absUrl.hash;
      }
      if (absUrl.pathname.endsWith('.js') && !absUrl.searchParams.has('_v')) {
        absUrl.searchParams.set('_v', '101');
      }
      return '/api/proxy?url=' + encodeURIComponent(absUrl.href);
    } catch(_) {
      return u;
    }
  }

  // リール・投稿・動画ページは、もこり内ビューアのURLを返す（無ければnull）
  function viewerHref(absUrl) {
    try {
      var u = new URL(typeof absUrl === 'string' ? absUrl : absUrl.href);
      var host = u.hostname.toLowerCase();
      var segs = u.pathname.split('/').filter(function (x) { return x.length > 0; });
      var root = segs[0] || '';
      var isIg = host === 'instagram.com' || host.slice(-14) === '.instagram.com';
      if (isIg && (root === 'reel' || root === 'reels' || root === 'p' || root === 'tv')) {
        return { href: '/instagram/?url=' + encodeURIComponent(u.href), viewer: '1' };
      }
      var isTt = host === 'tiktok.com' || host.slice(-11) === '.tiktok.com';
      if (isTt && root.charAt(0) === '@' && segs[1] === 'video' && /^[0-9]+$/.test(segs[2] || '')) {
        return { href: '/tiktok/?url=' + encodeURIComponent(u.href), viewer: '1' };
      }
    } catch (_) {}
    return null;
  }

  if (window.HTMLAnchorElement && window.HTMLAnchorElement.prototype) {
    var anchorHref = Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype, 'href');
    if (anchorHref && anchorHref.set) {
      var setAnchorHref = anchorHref.set;
      Object.defineProperty(HTMLAnchorElement.prototype, 'href', {
        configurable: anchorHref.configurable,
        enumerable: anchorHref.enumerable,
        get: anchorHref.get,
        set: function(val) {
          try {
            var abs = new URL(val, baseUrl);
            var vh = viewerHref(abs);
            if (vh) {
              this.setAttribute('data-proxy-viewer', '1');
              return setAnchorHref.call(this, vh.href);
            }
          } catch (_) {}
          return setAnchorHref.call(this, toProxy(val));
        }
      });
    }
  }

  if (window.open) {
    var originalOpen = window.open;
    window.open = function(url, name, features) {
      return originalOpen.call(window, typeof url === 'string' ? toProxy(url) : url, name, features);
    };
  }

  window.addEventListener('click', function(e) {
    // 🎬 YouTube のクリックは横取りしない。href が本物のパスなので、YouTube 自身の
    // SPA ルーターに任せるのが確実（横取りすると毎回フルロードになり、ウォッチ
    // ページのHTML取得でGoogleのロボット確認を食らう）。
    if (IS_YOUTUBE) return;
    var target = e.target && e.target.nodeType === 1 ? e.target : e.target && e.target.parentElement;
    var anchor = target && target.closest ? target.closest('a[href]') : null;
    // リール・投稿・動画ページは、もこり内ビューアへ（SPAの割り込みより先に処理する）
    if (anchor && anchor.getAttribute('data-proxy-viewer') === '1') {
      e.preventDefault();
      e.stopImmediatePropagation();
      window.location.href = anchor.getAttribute('href');
      return;
    }
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (!anchor || (anchor.target && anchor.target !== '_self')) return;
    var href = anchor.getAttribute('href') || '';
    if (!href || href.startsWith('#')) return;
    if (href.includes('/api/proxy?url=')) {
      e.preventDefault();
      e.stopImmediatePropagation();
      window.location.href = href;
      return;
    }
    if (/^\\/(?:tensai-proxy|tube|music|tiktok|instagram)(?:\\/|$)/.test(href)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    window.location.href = toProxy(href);
  }, true);

  // Neutralize Framebusting for Instagram and TikTok
  try {
    Object.defineProperty(window, 'top', { get: function() { return window; }, configurable: true });
    Object.defineProperty(window, 'parent', { get: function() { return window; }, configurable: true });
    Object.defineProperty(window, 'frameElement', { get: function() { return null; }, configurable: true });
  } catch(_) {}

  // Intercept window.fetch for Instagram GraphQL & TikTok video feeds
  if (window.fetch) {
    var origFetch = window.fetch;
    window.fetch = function(resource, init) {
      if (typeof resource === 'string') {
        resource = toProxy(resource);
      } else if (resource && resource.url) {
        try {
          resource = new Request(toProxy(resource.url), resource);
        } catch(_) {}
      }
      return origFetch.call(this, resource, init);
    };
  }

  // Intercept Video, Audio, Image, IFrame, Script src
  ['HTMLImageElement', 'HTMLIFrameElement', 'HTMLScriptElement', 'HTMLSourceElement', 'HTMLVideoElement', 'HTMLAudioElement', 'HTMLMediaElement'].forEach(function(cls) {
    if (window[cls] && window[cls].prototype) {
      var desc = Object.getOwnPropertyDescriptor(window[cls].prototype, 'src');
      if (desc && desc.set) {
        var origSet = desc.set;
        Object.defineProperty(window[cls].prototype, 'src', {
          set: function(val) { return origSet.call(this, toProxy(val)); },
          get: desc.get
        });
      }
    }
  });

  var origSetAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function(name, val) {
    if (name === 'src' || name === 'href' || name === 'data-src' || name === 'poster') {
      if (name === 'href') {
        try {
          var vh = viewerHref(new URL(String(val), baseUrl));
          if (vh) {
            origSetAttribute.call(this, 'data-proxy-viewer', '1');
            return origSetAttribute.call(this, name, vh.href);
          }
        } catch (_) {}
      }
      val = toProxy(val);
    }
    return origSetAttribute.call(this, name, val);
  };

  if (window.XMLHttpRequest) {
    var origOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function(method, url) {
      if (typeof url === 'string') {
        arguments[1] = toProxy(url);
      }
      return origOpen.apply(this, arguments);
    };
  }

  if (window.history) {
    var origPush = history.pushState;
    var origReplace = history.replaceState;
    // 自ドメイン（もこり本体）のURLをプロキシURLで再ラップしない＝URL二重化の防止
    function resolveVirtual(u) {
      if (!u || typeof u !== 'string') return null;
      try {
        var abs = new URL(u, baseUrl);
        var selfHost = window.location.hostname;
        if (abs.hostname === selfHost && (abs.pathname === '/api/proxy' || abs.pathname === '/api/proxy/')) {
          var inner = abs.searchParams.get('url');
          if (inner) {
            return { url: new URL(inner), proxied: abs };
          }
          return { url: new URL(baseUrl), proxied: abs };
        }
        if (abs.hostname === selfHost) {
          return { url: abs, proxied: null, skip: true };
        }
        return { url: abs, proxied: null };
      } catch (_) {
        return null;
      }
    }
    function applyVirtual(v) {
      window.__proxy_pathname = v.url.pathname;
      window.__proxy_search = v.url.search;
      window.__proxy_hash = v.url.hash;
      window.__proxy_href = v.url.href;
      return v.proxied ? (v.proxied.pathname + v.proxied.search) : ('/api/proxy?url=' + encodeURIComponent(v.url.href));
    }
    // 偽装パス運用中（TikTok）は、URLも上流のパスに合わせておく。
    // そうしないとSPAのルーターが /api/proxy を読んで404へ飛ぶ。再読み込みは
    // __px_origin Cookie + _spa=1 の救済で元の画面に戻る。
    function visualPath(v) {
      return window.__pxVisualPath(v.url.pathname, v.url.search, v.url.hash);
    }
    history.pushState = function(state, title, url) {
      if (url) {
        var v = resolveVirtual(url);
        if (v) arguments[2] = window.__pxFakePath ? visualPath(v) : applyVirtual(v);
      }
      return origPush.apply(this, arguments);
    };
    history.replaceState = function(state, title, url) {
      if (url) {
        var v = resolveVirtual(url);
        if (v) arguments[2] = window.__pxFakePath ? visualPath(v) : applyVirtual(v);
      }
      return origReplace.apply(this, arguments);
    };
  }

  if (window.Worker) {
    var origWorker = window.Worker;
    window.Worker = function(scriptURL, options) {
      return new origWorker(toProxy(scriptURL), options);
    };
  }

  // 送信系（ビーコン・EventSource）も同じ中継を通す
  try {
    if (navigator.sendBeacon) {
      var origBeacon = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = function(u, data) {
        try { return origBeacon(toProxy(u), data); } catch (_) { return false; }
      };
    }
    if (window.EventSource) {
      var OrigES = window.EventSource;
      window.EventSource = function(u, c) { return new OrigES(toProxy(u), c); };
    }
  } catch (_) {}

  document.addEventListener('submit', function(e) {
    var f = e.target;
    if (!f) return;
    var m = (f.method || 'GET').toUpperCase();
    if (m === 'GET') {
      e.preventDefault();
      try {
        var act = f.getAttribute('action') || '';
        var resolvedAct = act ? new URL(act, baseUrl).href : baseUrl;
        if (resolvedAct.includes('/api/proxy?url=')) {
          resolvedAct = decodeURIComponent(resolvedAct.split('/api/proxy?url=')[1]);
        }
        var fd = new FormData(f);
        var sp = new URLSearchParams(fd);
        var dest = resolvedAct.split('?')[0] + '?' + sp.toString();
        window.location.href = '/api/proxy?url=' + encodeURIComponent(dest);
      } catch(err) {
        f.submit();
      }
    }
  }, true);
})();
</script>
`;

      const navBar = `
<div id="__tensai_proxy_bar" style="position:fixed; top:0; left:0; width:100%; height:38px; background:rgba(15,23,42,0.96); backdrop-filter:blur(8px); border-bottom:1px solid rgba(255,255,255,0.15); z-index:2147483647; display:flex; align-items:center; justify-content:space-between; padding:0 12px; box-sizing:border-box; font-family:-apple-system,BlinkMacSystemFont,sans-serif; color:#fff; font-size:12px;">
  <div style="display:flex; align-items:center; gap:8px;">
    <span class="px-lbl" style="font-weight:bold; color:#38bdf8; white-space:nowrap;">⚡ 天才プロキシ</span>
    <button onclick="history.back()" style="background:#334155; color:#fff; border:0; border-radius:4px; padding:3px 8px; cursor:pointer; font-size:11px;">◀ 戻る</button>
    <button onclick="location.reload()" style="background:#334155; color:#fff; border:0; border-radius:4px; padding:3px 8px; cursor:pointer; font-size:11px;">🔄 更新</button>
  </div>
  <div class="px-dest" style="flex:1; min-width:0; max-width:450px; margin:0 10px;">
    <form onsubmit="event.preventDefault(); var u=document.getElementById('__proxy_dest').value; if(u){ if(!u.startsWith('http')) u='https://'+u; location.href='/api/proxy?url='+encodeURIComponent(u); }" style="display:flex; margin:0;">
      <input id="__proxy_dest" type="text" value="${baseUrl.replace(/"/g, '&quot;')}" style="width:100%; height:26px; border-radius:13px; border:1px solid #475569; background:#1e293b; color:#f8fafc; padding:0 10px; font-size:11px; box-sizing:border-box;">
    </form>
  </div>
  <div style="display:flex; align-items:center; gap:6px;">
    <button onclick="var b=document.getElementById('__tensai_proxy_bar'); if(b) b.style.display='none';" style="background:#475569; color:#fff; border:0; border-radius:4px; padding:3px 8px; cursor:pointer; font-size:11px;">非表示</button>
    <a href="/tensai-proxy/" style="background:#0284c7; color:#fff; text-decoration:none; border-radius:4px; padding:3px 8px; font-size:11px; font-weight:bold;">🏠 ホーム</a>
  </div>
</div>
<style id="__tensai_proxy_style"> body { margin-top: 38px !important; }${
        isYouTubeSite
          ? " #masthead-container { top: 38px !important; } #page-manager { margin-top: 38px !important; }"
          : ""
      }
/* 📱 スマホ幅（iPhone 390px等）ではバーを一段小さくして、サイトのレイアウトを
   押し潰さないようにする。URL欄とロゴ文字は隠し、操作ボタンだけを残す。 */
@media (max-width: 520px) {
  #__tensai_proxy_bar { height: 34px !important; padding: 0 8px !important; }
  #__tensai_proxy_bar .px-lbl, #__tensai_proxy_bar .px-dest { display: none !important; }
  #__tensai_proxy_bar button, #__tensai_proxy_bar a { font-size: 11px !important; padding: 3px 7px !important; }
  body { margin-top: 34px !important; }
} </style>
<script>
if (window !== window.top) {
  var __b = document.getElementById('__tensai_proxy_bar');
  if (__b) __b.style.display = 'none';
  var __s = document.getElementById('__tensai_proxy_style');
  if (__s) __s.remove();
  if (document.body) document.body.style.marginTop = '0px';
}
</script>
`;

      // 📸 Instagram公式SPAがBootloaderで止まったときの逃げ道。
      // MetaはデータセンターIPのモジュール取得（/ajax/bootloader-endpoint/）を 429/404 で
      // 落とすことがあり、その場合Instagramの画面は無限スピナーのままになる。
      // 一定時間たっても中身が描画されないときだけ、もこりのビューアへ案内を出す。
      const igFallbackBar = isInstagram ? `
<div id="__ig_fallback" style="display:none; position:fixed; left:0; right:0; bottom:0; z-index:2147483647; background:rgba(15,23,42,0.97); color:#fff; padding:14px 14px 16px; font-family:-apple-system,BlinkMacSystemFont,sans-serif; font-size:13px; line-height:1.6; box-shadow:0 -6px 20px rgba(0,0,0,0.35);">
  <div style="font-weight:bold; margin-bottom:6px;">📸 Instagramの公式画面を読み込めませんでした</div>
  <div style="font-size:12px; color:#cbd5e1; margin-bottom:10px;">Meta側の制限（HTTP 429）で、公式ページの部品が読み込めていません。<b>もこりの中のInstagramなら見られます。</b></div>
  <div style="display:flex; gap:8px; flex-wrap:wrap;">
    <a href="/instagram/" style="background:#e1306c; color:#fff; text-decoration:none; border-radius:8px; padding:9px 14px; font-weight:bold; font-size:13px;">📸 もこりInstagramで見る</a>
    <button onclick="location.reload()" style="background:#334155; color:#fff; border:0; border-radius:8px; padding:9px 14px; font-size:13px;">🔄 もう一度読み込む</button>
    <button onclick="document.getElementById('__ig_fallback').style.display='none'" style="background:transparent; color:#94a3b8; border:0; padding:9px 6px; font-size:12px;">閉じる</button>
  </div>
</div>
<script>
(function(){
  function looksStuck(){
    try {
      var b = document.body; if (!b) return true;
      var txt = (b.innerText || "").replace(/\\s+/g, "");
      var imgs = b.getElementsByTagName("img").length;
      var busy = b.querySelectorAll('[role="progressbar"], svg[aria-label*="読み込み"], svg[aria-label*="Loading"]').length;
      if (txt.length < 40 && imgs === 0) return true;
      return busy > 0 && imgs < 2 && txt.length < 200;
    } catch (e) { return false; }
  }
  function check(){
    var el = document.getElementById("__ig_fallback");
    if (!el) return;
    if (looksStuck()) el.style.display = "block";
  }
  setTimeout(check, 9000);
  setTimeout(check, 16000);
  window.addEventListener("load", function(){ setTimeout(check, 6000); });
})();
</script>
` : "";

      if (html.includes("<head")) {
        html = html.replace(/<head([^>]*)>/i, `<head$1>${imaPreseed}${interceptScript}`);
      } else if (html.includes("<body")) {
        html = html.replace(/<body([^>]*)>/i, `<body$1>${interceptScript}`);
      } else {
        html = interceptScript + html;
      }

      if (html.includes("<body")) {
        html = html.replace(/<body([^>]*)>/i, `<body$1>${navBar}${igFallbackBar}`);
      } else {
        html = navBar + igFallbackBar + html;
      }
      // このプロキシ画面がどの上流のものかをCookieに残す（Workerや絶対パスが
      // プロキシ外へ抜けたときに元のサイトへ戻すため）
      try {
        const prevCookie = String(req.headers.cookie || "");
        const existing = /(?:^|;\s*)__px_origin=([^;]*)/.exec(prevCookie);
        const encodedOrigin = encodeURIComponent(origin);
        // 🍪 上流のオリジンは「トップレベルの文書」だけが書き換える。iframe の中身
        // （YouTube内の accounts.google.com 等）まで書き換えると、救済ミドルウェアが
        // /s/_/… を間違った上流（Googleのログイン）へ中継してページが壊れる。
        const dest = String(req.headers["sec-fetch-dest"] || "").toLowerCase();
        const fromSubframe = dest === "iframe" || dest === "frame" || dest === "embed" || dest === "object";
        if (!fromSubframe && (!existing || existing[1] !== encodedOrigin)) {
          res.append("Set-Cookie", `${PROXY_ORIGIN_COOKIE}=${encodedOrigin}; Path=/; Max-Age=1800; SameSite=Lax`);
        }
      } catch (_) {}
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.setHeader("Pragma", "no-cache");
      if (pageCacheKey) {
        socialCacheSet(pageCacheKey, html, pageCacheTtl);
        try {
          igDocCookieCache.set(pageCacheKey, pjarSetCookies(response));
          if (igDocCookieCache.size > 40) igDocCookieCache.delete(igDocCookieCache.keys().next().value);
        } catch (_) {}
        docDone();
      }
      return res.send(html);
    }

    if (contentType.includes("text/css")) {
      let css = await response.text();
      const baseUrl = response.url || targetUrl;
      css = css.replace(/url\(\s*["']?([^"')]+)["']?\s*\)/gi, (match, val) => {
        if (!val || val.startsWith("data:") || val.startsWith("blob:")) return match;
        try {
          const abs = new URL(val, baseUrl).href;
          return `url("/api/proxy?url=${encodeURIComponent(abs)}")`;
        } catch (_) {
          return match;
        }
      });
      res.setHeader("Content-Type", "text/css; charset=utf-8");
      if (assetKey && response.ok) assetCacheSet(assetKey, Buffer.from(css, "utf8"), "text/css; charset=utf-8");
      res.setHeader("Cache-Control", assetKey ? "public, max-age=1800" : "no-cache, no-store, must-revalidate");
      return res.send(css);
    }

    // ⚠ 以前は response.url.includes(".js") で判定していたため、Unityの
    //   「.json」（ビルドデータ）までJS扱いになり、先頭に /*px-shim*/ が
    //   付いて JSON パースエラー → ゲームが「読み込み中(8MB)」のまま止まる
    //   原因になっていた。JSONは絶対に加工しない。
    const isJsonAsset = /\.json(?:[?#]|$)/i.test(response.url || "")
      || /application\/json|text\/json/i.test(contentType);
    if (!isJsonAsset && (contentType.includes("javascript") || /\.m?js(?:[?#]|$)/i.test(response.url || ""))) {
      let js = await response.text();
      // Worker内の相対URLを上流基準で解決し直す小さなシム（ページ内では何もしない）
      if (js && !js.startsWith("/*px-shim*/")) {
        js = "/*px-shim*/" + PROXY_WORKER_SHIM + js;
      }
      // PokiSDK: 本物の広告SDKは「広告ブレーク」をはさむまでゲームを開始させない。
      // プロキシでは広告を配信できないため、読み込み後に広告系メソッドを即解決へ差し替える
      // （これをしないとゲームのローディングが途中で止まったまま始まらない）。
      if (response.url && /poki-sdk/i.test(response.url) && !js.includes("__pokiInstant")) {
        js += POKI_SDK_PATCH;
      }
      // Poki等のゲームSitelock解除 & デバッグモード有効化 & ロケーション参照解決
      if (response.url && (response.url.includes("poki") || response.url.includes("fancade") || response.url.includes("turbowarp"))) {
        js = js.replace(/\bvar\s+pokiDebug\s*=\s*false;/g, "var pokiDebug = true;");
        js = js.replace(/\bpokiDebug\s*=\s*false\b/g, "pokiDebug = true");
        // 🧭 location の差し替えは「壊れたら元のまま返す」方式。
        // 1本のバンドルが構文エラーになると、そのサイトはまるごと起動しなくなる
        // （TurboWarp がこれで真っ白だった）。差し替え後のコードを実際にコンパイルして
        // 確かめ、通らないときは未加工のコードを返す。
        const locRewritten = pxRewriteLocationRefs(js);
        if (locRewritten !== js) {
          const okRewritten = pxJsCompiles(locRewritten) || !pxJsCompiles(js);
          if (okRewritten) {
            js = locRewritten;
            res.setHeader("X-Tensai-Loc", "rewritten");
          } else {
            res.setHeader("X-Tensai-Loc", "kept-original");
          }
        }
      }
      res.setHeader("Content-Type", "application/javascript; charset=utf-8");
      res.setHeader("Cache-Control", assetKey ? "public, max-age=1800" : "no-cache, no-store, must-revalidate");
      res.setHeader("Pragma", "no-cache");
      if (assetKey && response.ok) assetCacheSet(assetKey, Buffer.from(js, "utf8"), "application/javascript; charset=utf-8");
      return res.send(js);
    }

    const buf = Buffer.from(await response.arrayBuffer());
    if (assetKey && response.ok) assetCacheSet(assetKey, buf, contentType || "application/octet-stream");
    if (cacheableAsset) res.setHeader("Cache-Control", "public, max-age=1800");
    return res.end(buf);
  } catch (err) {
    docDone();
    // 上流へ届かなかったときも、取れているページがあればそれを返す（Instagramのスピナー対策）
    if (typeof pageCacheKey !== "undefined" && pageCacheKey) {
      const staleDoc = socialCacheGetAny(pageCacheKey);
      if (staleDoc) {
        res.status(200);
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        res.setHeader("X-Tensai-Stale", "1");
        return res.send(staleDoc);
      }
    }
    const cause = err && err.cause ? (err.cause.code || err.cause.message || String(err.cause)) : "";
    const detail = `${err && err.message ? err.message : "接続できませんでした"}${cause ? "（" + cause + "）" : ""}<br>相手のサイトが一時的に応答していないか、この回線をブロックしている可能性があります。少し待ってから「もう一度読み込む」を押してください。`;
    return res.status(502).send(renderProxyError("ページの読み込みに失敗しました", detail, `/api/proxy?url=${encodeURIComponent(targetUrl)}`));
  }
});

// ====================================================
// 🎬 メディア中継（TikTok / Instagram の mp4・画像を自ドメインから配信）
// ====================================================
const MEDIA_ALLOWED_HOSTS = [
  "tiktokcdn.com", "tiktokcdn-us.com", "tiktokcdn-eu.com", "tiktokcdn-a.com", "tiktokv.com", "tiktokv.us",
  "ibytedtos.com", "ibyteimg.com", "byteoversea.com", "muscdn.com", "tiktok.com", "ttwstatic.com",
  "cdninstagram.com", "fbcdn.net", "instagram.com", "threads.net"
];
function isAllowedMediaHost(host) {
  const h = String(host || "").toLowerCase();
  return MEDIA_ALLOWED_HOSTS.some((d) => h === d || h.endsWith("." + d));
}

// 🖼 チャット写真の配信（署名付きURL・読み取り専用）
//   ・GET /api/chats/:chatId/messages は data:URL をこのURLに置き換えて返す。
//   ・署名が合わない（他人がURLを作った）場合は 403。
app.get("/api/media/chat/:chatId/:messageId", async (req, res) => {
  const chatId = String(req.params.chatId || "");
  const messageId = String(req.params.messageId || "");
  const token = String(req.query.t || "");
  const expect = signMedia(chatId, messageId);
  if (!token || token.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expect))) {
    return res.status(403).send("bad signature");
  }
  if (!db) return res.status(503).send("db unavailable");
  try {
    const snap = await dbRead("messages.media", () =>
      db.collection("chats").doc(chatId).collection("messages").doc(messageId).get());
    if (!snap.exists) return res.status(404).send("not found");
    const d = snap.data() || {};
    if (d.unsent) return res.status(410).send("unsent");
    const url = String(d.imageUrl || "");
    const m = /^data:([^;,]*)(;base64)?,([\s\S]*)$/.exec(url);
    if (!m) return res.status(404).send("no image");
    const mime = m[1] || "image/jpeg";
    const buf = m[2] ? Buffer.from(m[3], "base64") : Buffer.from(decodeURIComponent(m[3]), "utf8");
    res.setHeader("Content-Type", mime);
    res.setHeader("Content-Length", buf.length);
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.end(buf);
  } catch (err) {
    return res.status(500).send("media error");
  }
});

app.get("/api/media", async (req, res) => {
  const raw = String(req.query.url || "");
  if (!raw) return res.status(400).send("url required");
  let target;
  try {
    target = new URL(raw);
  } catch (_) {
    return res.status(400).send("bad url");
  }
  if (!/^https?:$/.test(target.protocol) || !isAllowedMediaHost(target.hostname)) {
    return res.status(403).send("host not allowed");
  }
  try {
    const headers = {
      "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
      "Accept": "*/*"
    };
    if (req.headers.range) headers["Range"] = req.headers.range;
    const upstream = await fetch(target.href, { headers, redirect: "follow" });
    res.status(upstream.status);
    res.setHeader("Content-Type", upstream.headers.get("content-type") || "application/octet-stream");
    res.setHeader("Accept-Ranges", "bytes");
    for (const h of ["content-length", "content-range", "etag", "last-modified"]) {
      const v = upstream.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.setHeader("Access-Control-Allow-Origin", "*");
    if (!upstream.body) return res.end();
    Readable.fromWeb(upstream.body).pipe(res);
  } catch (err) {
    return res.status(502).send("media fetch failed: " + err.message);
  }
});

// ====================================================
// 🎵 TikTok ビューア用API（公式 embed ページ + 公開API中継）
// ====================================================
const TK_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";
const IG_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const socialCache = new Map();
function socialCacheGet(key) {
  const hit = socialCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expire) {
    socialCache.delete(key);
    return null;
  }
  return hit.value;
}
function socialCacheSet(key, value, ttlMs) {
  if (socialCache.size > 200) socialCache.clear();
  socialCache.set(key, { value, expire: Date.now() + ttlMs });
}
// 期限切れでもいいので直近の値を取り出す（上流が429/失敗したときの代替表示用）
function socialCacheGetAny(key) {
  const hit = socialCache.get(key);
  return hit ? hit.value : null;
}

// "key":[ ... ] / "key":{ ... } を文字列状態を保ったまま安全に取り出す
function extractJsonAfter(src, key) {
  const marker = '"' + key + '":';
  const idx = src.indexOf(marker);
  if (idx < 0) return null;
  let i = idx + marker.length;
  while (i < src.length && /\s/.test(src[i])) i++;
  const open = src[i];
  if (open !== "[" && open !== "{") return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let k = i; k < src.length; k++) {
    const c = src[k];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(src.slice(i, k + 1));
        } catch (_) {
          return null;
        }
      }
    }
  }
  return null;
}

function normalizeTiktokVideo(v) {
  if (!v || !v.id) return null;
  return {
    id: String(v.id),
    desc: v.desc || "",
    cover: v.coverUrl || v.originCoverUrl || v.dynamicCoverUrl || "",
    play: v.playAddr || "",
    author: v.authorUniqueId || "",
    plays: typeof v.playCount === "number" ? v.playCount : null,
    width: v.width || null,
    height: v.height || null
  };
}

async function fetchTiktokEmbedList(url) {
  const resp = await fetch(url, {
    headers: {
      "User-Agent": TK_UA,
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "ja,en-US;q=0.9,en;q=0.8",
      "Referer": "https://www.tiktok.com/"
    },
    redirect: "follow",
    signal: AbortSignal.timeout(20000)
  });
  if (!resp.ok) throw new Error("TikTok embed status " + resp.status);
  const html = await resp.text();
  const list = extractJsonAfter(html, "videoList");
  const userInfo = extractJsonAfter(html, "userInfo");
  const videos = Array.isArray(list) ? list.map(normalizeTiktokVideo).filter(Boolean) : [];
  return { videos, userInfo: userInfo && typeof userInfo === "object" ? userInfo : null };
}

async function fetchTikwmFeed(region) {
  const r = await fetch(`https://www.tikwm.com/api/feed/list?region=${region}&count=24`, {
    headers: { "User-Agent": TK_UA, "Accept": "application/json" },
    signal: AbortSignal.timeout(25000)
  });
  const text = await r.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch (_) {
    data = null;
  }
  const items = data && Array.isArray(data.data) ? data.data : [];
  return items.map((v) => ({
    id: String(v.video_id || ""),
    desc: v.title || "",
    cover: v.cover || v.origin_cover || "",
    play: v.play || v.wmplay || "",
    author: (v.author && v.author.unique_id) || "",
    nickname: (v.author && v.author.nickname) || "",
    avatar: (v.author && v.author.avatar) || "",
    plays: typeof v.play_count === "number" ? v.play_count : null,
    likes: typeof v.digg_count === "number" ? v.digg_count : null,
    duration: v.duration || null
  })).filter((v) => v.id && v.play);
}

const JP_TAGS = ["日本", "アニメ", "ダンス", "料理", "カフェ", "音楽", "推し活", "スポーツ"];

app.get("/api/tiktok/feed", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const region = (String(req.query.region || "JP").toUpperCase().replace(/[^A-Z]/g, "") || "JP").slice(0, 2);
  const slot = Math.floor(Date.now() / (1000 * 60 * 30));
  const jpTag = JP_TAGS[slot % JP_TAGS.length];
  const cacheKey = "tt-feed2:" + region + ":" + jpTag;
  const cached = socialCacheGet(cacheKey);
  if (cached) return res.json({ ok: true, source: "cache", region, videos: cached });

  // 日本のタグと全体のおすすめをブレンドして「おすすめ」を作る
  const [jp, extra, global, fyp] = await Promise.all([
    fetchTiktokEmbedList(`https://www.tiktok.com/embed/tag/${encodeURIComponent("日本")}`).then((r) => r.videos).catch(() => []),
    fetchTiktokEmbedList(`https://www.tiktok.com/embed/tag/${encodeURIComponent(jpTag)}`).then((r) => r.videos).catch(() => []),
    fetchTikwmFeed(region).catch(() => []),
    fetchTiktokEmbedList("https://www.tiktok.com/embed/tag/fyp").then((r) => r.videos).catch(() => [])
  ]);

  const seen = new Set();
  const videos = [];
  const push = (v) => {
    if (v && v.id && v.play && !seen.has(v.id)) {
      seen.add(v.id);
      videos.push(v);
    }
  };
  const maxLen = Math.max(jp.length, extra.length, global.length, fyp.length);
  for (let i = 0; i < maxLen; i++) {
    if (jp[i]) push(jp[i]);
    if (global[i]) push(global[i]);
    if (extra[i]) push(extra[i]);
    if (fyp[i]) push(fyp[i]);
  }

  if (!videos.length) {
    try {
      const fb = await fetchTiktokEmbedList("https://www.tiktok.com/embed/tag/%E3%83%80%E3%83%B3%E3%82%B9");
      fb.videos.forEach(push);
    } catch (_) {}
  }
  // 日本語の動画を先に見せる（おすすめが海外の動画ばかりにならないように）
  const hasJapanese = (v) => /[\u3040-\u30FF\u4E00-\u9FFF]/.test((v.desc || "") + " " + (v.nickname || ""));
  videos.sort((a, b) => (hasJapanese(b) ? 1 : 0) - (hasJapanese(a) ? 1 : 0));
  if (!videos.length) {
    return res.status(502).json({ ok: false, error: "おすすめ動画を取得できませんでした。少し待って再度お試しください。" });
  }
  socialCacheSet(cacheKey, videos, 5 * 60 * 1000);
  return res.json({ ok: true, source: "live", region, videos });
});

app.get("/api/tiktok/user", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const user = String(req.query.user || "").replace(/^@/, "").trim();
  if (!/^[A-Za-z0-9._]{1,40}$/.test(user)) {
    return res.status(400).json({ ok: false, error: "ユーザー名は半角英数字・._ のみ使えます" });
  }
  const cacheKey = "tt-user:" + user.toLowerCase();
  const cached = socialCacheGet(cacheKey);
  if (cached) return res.json({ ok: true, source: "cache", user, ...cached });
  try {
    const { videos, userInfo } = await fetchTiktokEmbedList(`https://www.tiktok.com/embed/@${encodeURIComponent(user)}`);
    if (!videos.length) throw new Error("このユーザーの動画が見つかりません");
    const payload = {
      videos,
      profile: userInfo
        ? {
            nickname: userInfo.nickName || userInfo.nickname || user,
            avatar: userInfo.avatarThumb || userInfo.avatarMedium || (userInfo.avatarLarger || ""),
            signature: userInfo.signature || "",
            followers: userInfo.followerCount !== undefined ? userInfo.followerCount : null,
            likes: userInfo.heartCount !== undefined ? userInfo.heartCount : null,
            verified: !!userInfo.verified
          }
        : { nickname: user }
    };
    socialCacheSet(cacheKey, payload, 5 * 60 * 1000);
    return res.json({ ok: true, source: "live", user, ...payload });
  } catch (err) {
    return res.status(404).json({ ok: false, error: err.message });
  }
});

app.get("/api/tiktok/tag", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const tag = String(req.query.tag || "").replace(/^#/, "").trim();
  if (!tag || tag.length > 60) return res.status(400).json({ ok: false, error: "ハッシュタグを入力してください" });
  const cacheKey = "tt-tag:" + tag.toLowerCase();
  const cached = socialCacheGet(cacheKey);
  if (cached) return res.json({ ok: true, source: "cache", tag, videos: cached });
  try {
    const { videos } = await fetchTiktokEmbedList(`https://www.tiktok.com/embed/tag/${encodeURIComponent(tag)}`);
    if (!videos.length) throw new Error("このハッシュタグの動画が見つかりません");
    socialCacheSet(cacheKey, videos, 5 * 60 * 1000);
    return res.json({ ok: true, source: "live", tag, videos });
  } catch (err) {
    return res.status(404).json({ ok: false, error: err.message });
  }
});

app.get("/api/tiktok/item", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const raw = String(req.query.url || req.query.id || "").trim();
  if (!raw) return res.status(400).json({ ok: false, error: "TikTokのURLを入力してください" });
  let target = raw;
  if (/^\d{6,}$/.test(raw)) {
    target = "https://www.tiktok.com/@i/video/" + raw;
  } else if (!/^https?:\/\//i.test(raw)) {
    target = "https://www.tiktok.com/" + raw.replace(/^\/+/, "");
  }
  try {
    const r = await fetch(`https://www.tikwm.com/api/?url=${encodeURIComponent(target)}&hd=1`, {
      headers: { "User-Agent": TK_UA, "Accept": "application/json" },
      signal: AbortSignal.timeout(25000)
    });
    const text = await r.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch (_) {
      data = null;
    }
    if (!data || !data.data || !data.data.id) {
      // フォールバック：TikTokの動画ページ（サーバー側に埋め込まれたJSON）から直接取り出す
      const page = await fetch(target, {
        headers: {
          "User-Agent": TK_UA,
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "ja,en-US;q=0.9,en;q=0.8"
        },
        redirect: "follow",
        signal: AbortSignal.timeout(20000)
      });
      const html = await page.text();
      const item = extractJsonAfter(html, "itemStruct");
      let playAddr = item && item.video ? (item.video.playAddr || null) : null;
      if (!playAddr) {
        const mm = html.match(/"playAddr":"([^"]+)"/);
        if (mm) playAddr = mm[1].replace(/\\u002F/gi, "/").replace(/\\\//g, "/");
      }
      if (!playAddr) throw new Error("動画を解決できませんでした。URLを確認してください（非公開・削除済みの可能性）");
      const v = item || {};
      return res.json({
        ok: true,
        source: "page-fallback",
        video: {
          id: (v.id && String(v.id)) || (target.match(/video\/(\d+)/) || [])[1] || "",
          desc: v.desc || "",
          cover: (v.video && (v.video.cover || v.video.originCover)) || "",
          play: playAddr,
          author: (v.author && v.author.uniqueId) || "",
          nickname: (v.author && v.author.nickname) || "",
          avatar: (v.author && v.author.avatarLarger) || (v.author && v.author.avatarThumb) || "",
          plays: v.stats ? v.stats.playCount : null,
          likes: v.stats ? v.stats.diggCount : null,
          duration: v.video ? v.video.duration : null
        }
      });
    }
    const v = data.data;
    return res.json({
      ok: true,
      video: {
        id: String(v.id),
        desc: v.title || "",
        cover: v.cover || v.origin_cover || "",
        play: v.play || v.wmplay || "",
        author: (v.author && v.author.unique_id) || "",
        nickname: (v.author && v.author.nickname) || "",
        avatar: (v.author && v.author.avatar) || "",
        plays: v.play_count || null,
        likes: v.digg_count || null,
        duration: v.duration || null
      }
    });
  } catch (err) {
    return res.status(404).json({ ok: false, error: err.message });
  }
});

// ====================================================
// 📸 Instagram ビューア用API（公式embedからメディアを取得）
// ====================================================
function deepUnescape(s) {
  let cur = s;
  for (let i = 0; i < 3; i++) {
    const next = cur
      .replace(/\\u([0-9a-fA-F]{4})/g, (m, hex) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/\\\//g, "/")
      .replace(/\\"/g, '"');
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

// embedページ内の本文は多層エスケープ（\\\\ud83e 等）なので、層がなくなるまでデコードする
function decodeEscapedText(input) {
  if (!input) return "";
  let s = String(input);
  // 先に化けたバックスラッシュを落とす（絵文字の直前に入るので、残すとサロゲートがぱらぱらになる）
  s = s.replace(/\\+(?=[^\x00-\x7F])/g, "");
  for (let i = 0; i < 5; i++) {
    const before = s;
    s = s
      .replace(/\\+u([0-9a-fA-F]{4})/g, (m, hex) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/\\+n/g, "\n")
      .replace(/\\+r/g, "")
      .replace(/\\+t/g, "\t")
      .replace(/\\+\//g, "/")
      .replace(/\\+"/g, '"')
      .replace(/\\+(?=[^\x00-\x7F])/g, "");
    if (s === before) break;
  }
  return s
    .replace(/\\n/g, "\n")
    .replace(/\\/g, "")
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, "")
    .replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
    .replace(/\u0000/g, "")
    .trim();
}

// Instagramのキーワード別リール集（ログイン不要の公開ページ）をサーバー側で取得する
// Googlebot向けにはJSなしの完全データ（SSR JSON）が返るので、それをパースして自前のUIで描画する
function findKeyDeep(obj, key) {
  if (!obj || typeof obj !== "object") return null;
  if (Array.isArray(obj)) {
    for (const v of obj) {
      const hit = findKeyDeep(v, key);
      if (hit) return hit;
    }
    return null;
  }
  if (Object.prototype.hasOwnProperty.call(obj, key)) return obj[key];
  for (const v of Object.values(obj)) {
    const hit = findKeyDeep(v, key);
    if (hit) return hit;
  }
  return null;
}

function parseInstagramPopular(html) {
  const blocks = html.match(/<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/g) || [];
  for (const block of blocks) {
    const raw = block.replace(/^<script[^>]*>/, "").replace(/<\/script>$/, "");
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      continue;
    }
    const info = findKeyDeep(parsed, "xig_logged_out_popular_search_media_info");
    if (!info || !Array.isArray(info.edges)) continue;
    return info.edges.map((e) => {
      const n = (e && e.node) || {};
      const vv = Array.isArray(n.video_versions) ? n.video_versions : [];
      const play = vv.length ? vv[vv.length - 1].url : null;
      return {
        code: n.code || "",
        cover: n.display_uri || null,
        caption: (n.caption && n.caption.text) || "",
        author: (n.user && n.user.username) || "",
        avatar: (n.user && n.user.profile_pic_url) || null,
        verified: !!(n.user && n.user.is_verified),
        plays: typeof n.play_count === "number" ? n.play_count : null,
        likes: typeof n.like_count === "number" ? n.like_count : null,
        isVideo: !!play,
        video: play
      };
    }).filter((v) => v.code);
  }
  return [];
}

app.get("/api/instagram/popular", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const q = String(req.query.q || "").replace(/^#/, "").trim();
  if (!q) return res.status(400).json({ ok: false, error: "キーワードを入力してください" });
  const slug = q.toLowerCase().replace(/[^0-9a-z\u3040-\u30ff\u4e00-\u9fff_\- ]/g, "").replace(/\s+/g, "-");
  if (!slug) return res.status(400).json({ ok: false, error: "キーワードを入力してください" });
  const cacheKey = "ig-popular:" + slug;
  const cached = socialCacheGet(cacheKey);
  if (cached) return res.json({ ok: true, source: "cache", keyword: slug, posts: cached });
  try {
    const r = await fetch(`https://www.instagram.com/popular/${encodeURIComponent(slug)}/`, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "ja,en-US;q=0.9,en;q=0.8"
      },
      redirect: "follow",
      signal: AbortSignal.timeout(25000)
    });
    if (!r.ok) throw new Error("Instagram status " + r.status);
    const posts = parseInstagramPopular(await r.text());
    if (!posts.length) throw new Error("このキーワードのリールが見つかりませんでした");
    socialCacheSet(cacheKey, posts, 10 * 60 * 1000);
    return res.json({ ok: true, source: "live", keyword: slug, posts });
  } catch (err) {
    return res.status(502).json({ ok: false, error: err.message });
  }
});

app.get("/api/instagram/item", async (req, res) => {  res.setHeader("Access-Control-Allow-Origin", "*");
  const raw = String(req.query.url || req.query.code || "").trim();
  if (!raw) return res.status(400).json({ ok: false, error: "Instagramの投稿・リールURLを入力してください" });
  let code = raw;
  let kind = "p";
  const m = raw.match(/instagram\.com\/(?:[^/]+\/)?(p|reel|reels|tv)\/([A-Za-z0-9_-]{5,})/i);
  if (m) {
    kind = m[1].toLowerCase();
    code = m[2];
  } else if (/^[A-Za-z0-9_-]{5,}$/.test(raw)) {
    code = raw;
  } else {
    return res.status(400).json({ ok: false, error: "URLの形式が正しくありません" });
  }
  if (kind === "reels") kind = "reel";
  const cacheKey = "ig-item:" + kind + ":" + code;
  const cached = socialCacheGet(cacheKey);
  if (cached) return res.json({ ok: true, source: "cache", post: cached });
  const paths = kind === "reel" ? ["reel", "p"] : [kind, "reel"];
  let lastErr = null;
  for (const p of paths) {
    try {
      const url = `https://www.instagram.com/${p}/${code}/embed/captioned/`;
      const r = await fetch(url, {
        headers: {
          "User-Agent": IG_UA,
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "ja,en-US;q=0.9,en;q=0.8",
          "Referer": "https://www.instagram.com/"
        },
        redirect: "follow",
        signal: AbortSignal.timeout(20000)
      });
      if (!r.ok) throw new Error("Instagram status " + r.status);
      const html = deepUnescape(await r.text());
      const grab = (re) => {
        const mm = html.match(re);
        return mm ? mm[1] : null;
      };
      const videoUrl = grab(/"video_url":"(https:[^"]+?)"/);
      const displayUrl = grab(/"display_url":"(https:[^"]+?)"/);
      const username = grab(/"owner":\{"username":"([^"]+)"/) || grab(/"username":"([^"]+)"/);
      const caption = grab(/"edge_media_to_caption":\{"edges":\[\{"node":\{"text":"([\s\S]*?)"\}\}\]\}/);
      const likes = grab(/"edge_media_preview_like":\{"count":(\d+)/) || grab(/"edge_liked_by":\{"count":(\d+)/) || grab(/"like_count":(\d+)/);
      if (!videoUrl && !displayUrl) throw new Error("メディアを取得できませんでした（非公開・削除済みの可能性）");
      const post = {
        code,
        kind,
        isVideo: !!videoUrl,
        video: videoUrl || null,
        image: displayUrl || null,
        username: username || "",
        caption: decodeEscapedText(caption || ""),
        likes: likes ? Number(likes) : null,
        url: `https://www.instagram.com/${kind === "reel" ? "reel" : "p"}/${code}/`
      };
      socialCacheSet(cacheKey, post, 10 * 60 * 1000);
      return res.json({ ok: true, source: "live", post });
    } catch (err) {
      lastErr = err;
    }
  }
  return res.status(404).json({ ok: false, error: lastErr ? lastErr.message : "取得できませんでした" });
});

// ====================================================
// ⭐ 若雪幸せTube (YouTube MP4 プレイヤー中継 & 検索)
// ====================================================
app.get("/api/tube/search", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const query = String(req.query.q || "STUTS").trim();
  if (!query) return res.json({ ok: true, videos: [] });

  try {
    const url = "https://www.youtube.com/youtubei/v1/search?prettyPrint=false";
    const payload = {
      context: {
        client: {
          clientName: "WEB",
          clientVersion: "2.20240101.00.00",
          hl: "ja",
          gl: "JP"
        }
      },
      query
    };
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(6000)
    });
    if (resp.ok) {
      const data = await resp.json();
      const contents = data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
      const videos = [];
      for (const c of contents) {
        const items = c?.itemSectionRenderer?.contents || [];
        for (const it of items) {
          const vr = it.videoRenderer;
          if (vr && vr.videoId) {
            const thumbs = vr.thumbnail?.thumbnails || [];
            const thumb = thumbs.length > 0 ? thumbs[thumbs.length - 1].url : `https://i.ytimg.com/vi/${vr.videoId}/hqdefault.jpg`;
            videos.push({
              id: vr.videoId,
              videoId: vr.videoId,
              title: vr.title?.runs?.[0]?.text || "動画",
              author: vr.ownerText?.runs?.[0]?.text || "",
              views: vr.viewCountText?.simpleText || "",
              lengthText: vr.lengthText?.simpleText || "",
              thumbnail: thumb
            });
          }
        }
      }
      if (videos.length > 0) {
        return res.json({ ok: true, videos });
      }
    }
  } catch (err) {
    console.error("YouTube search error:", err.message);
  }

  // フォールバック
  return res.json({
    ok: true,
    videos: [
      { id: "_PHDivmHk_0", videoId: "_PHDivmHk_0", title: "STUTS - Rock The Bells feat. KMC", author: "STUTS", views: "4.7万回視聴", thumbnail: "https://i.ytimg.com/vi/_PHDivmHk_0/hqdefault.jpg" },
      { id: "m5SGc0DrenM", videoId: "m5SGc0DrenM", title: "Kaneee - Feel Missing feat. Yo-Sea", author: "Kaneee", views: "180万回視聴", thumbnail: "https://i.ytimg.com/vi/m5SGc0DrenM/hqdefault.jpg" },
      { id: "M7lc1UVf-VE", videoId: "M7lc1UVf-VE", title: "YouTube Developer Intro", author: "YouTube", views: "1000万回視聴", thumbnail: "https://i.ytimg.com/vi/M7lc1UVf-VE/hqdefault.jpg" }
    ]
  });
});

// ==========================================
// 音楽・動画ストリーミング & 学タブ（学校iPad）プロキシ
// ==========================================


// ==========================================
// 外部URLの中継前チェック（SSRF・オープンプロキシ対策）
// ==========================================
// ・http/https 以外、URL内のユーザー名/パスワード、特殊ポートは拒否
// ・内部向けホスト名・私設IP・クラウドのメタデータIPは拒否
// ・ホスト名は DNS を引いて、解決先が全部グローバルIPか確認
//   （127.0.0.1 を指す独自ドメインのような DNS リバインディング対策）
// ・リダイレクトは自分で追い、飛び先も毎回同じ検査に通す
const SSRF_PRIVATE_IP_RE =
  /^(?:0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|198\.1[89]\.)/;
const SSRF_ALLOWED_PORTS = new Set(["", "80", "443", "8080", "8443"]);
const ssrfHostCache = new Map(); // host -> { ok, at }

function ssrfIsPrivateIp(ip) {
  const v = String(ip || "").trim().toLowerCase();
  if (!v) return true;
  if (v.includes(":")) {
    // IPv6: loopback / link-local / unique-local は内部向け
    return (
      v === "::1" ||
      v === "::" ||
      v.startsWith("fe80") ||
      v.startsWith("fc") ||
      v.startsWith("fd") ||
      v.startsWith("::ffff:127.") ||
      v.startsWith("::ffff:10.") ||
      v.startsWith("::ffff:192.168.")
    );
  }
  return SSRF_PRIVATE_IP_RE.test(v);
}

async function ssrfIsPublicHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/\.$/, "");
  if (!h) return false;
  if (isBlockedHost(h)) return false;
  // IPリテラルはそのまま判定
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(":")) return !ssrfIsPrivateIp(h);
  const cached = ssrfHostCache.get(h);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.ok;
  let ok = false;
  try {
    const addrs = await dns.promises.lookup(h, { all: true, family: 0 });
    ok = addrs.length > 0 && addrs.every((a) => !ssrfIsPrivateIp(a.address));
  } catch (_) {
    ok = false;
  }
  ssrfHostCache.set(h, { ok, at: Date.now() });
  if (ssrfHostCache.size > 800) {
    const now = Date.now();
    for (const [k, v] of ssrfHostCache) {
      if (now - v.at > 10 * 60 * 1000) ssrfHostCache.delete(k);
    }
    while (ssrfHostCache.size > 800) ssrfHostCache.delete(ssrfHostCache.keys().next().value);
  }
  return ok;
}

async function ssrfCheckUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || ""));
  } catch (_) {
    return { ok: false, reason: "invalid" };
  }
  if (!/^https?:$/.test(u.protocol)) return { ok: false, reason: "scheme" };
  if (u.username || u.password) return { ok: false, reason: "credentials" };
  if (!SSRF_ALLOWED_PORTS.has(u.port)) return { ok: false, reason: "port" };
  if (!(await ssrfIsPublicHost(u.hostname))) return { ok: false, reason: "host" };
  return { ok: true, url: u };
}

// リダイレクトを手で追い、各ホップを ssrfCheckUrl に通してから取得する。
async function ssrfSafeFetch(rawUrl, init = {}, maxHops = 3) {
  let current = String(rawUrl);
  for (let hop = 0; hop <= maxHops; hop++) {
    const verdict = await ssrfCheckUrl(current);
    if (!verdict.ok) {
      const err = new Error("blocked-url");
      err.code = "BLOCKED_URL";
      throw err;
    }
    const resp = await fetch(current, { ...init, redirect: "manual" });
    if ([301, 302, 303, 307, 308].includes(resp.status)) {
      const loc = resp.headers.get("location");
      if (!loc) return resp;
      try {
        current = new URL(loc, current).toString();
      } catch (_) {
        const err = new Error("blocked-url");
        err.code = "BLOCKED_URL";
        throw err;
      }
      continue;
    }
    return resp;
  }
  const err = new Error("too-many-redirects");
  err.code = "BLOCKED_URL";
  throw err;
}

// /api/music/stream の中継先は iTunes の試聴音源だけ（曲のフル尺は /api/music/fullfile 側）。
// 万一ここを踏み台にされても他サイトへ中継できないよう、行き先を絞る。
const MUSIC_STREAM_HOSTS = ["itunes.apple.com", "mzstatic.com"];
const MUSIC_STREAM_EXTRA_HOSTS = String(process.env.MUSIC_STREAM_EXTRA_HOSTS || "")
  .split(",")
  .map((x) => x.trim().toLowerCase())
  .filter(Boolean);
function isAllowedMusicStreamHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/\.$/, "");
  return [...MUSIC_STREAM_HOSTS, ...MUSIC_STREAM_EXTRA_HOSTS].some(
    (d) => h === d || h.endsWith("." + d)
  );
}

// 1. 音楽ストリーミングプロキシ (Render経由・Rangeヘッダー完全対応・iOS/iPad Safari対応)
app.get("/api/music/stream", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "*");
  const targetUrl = String(req.query.url || "").trim();
  if (!targetUrl) return res.status(400).send("url parameter required");

  const musicVerdict = await ssrfCheckUrl(targetUrl);
  if (!musicVerdict.ok || !isAllowedMusicStreamHost(musicVerdict.url.hostname)) {
    return res.status(403).send("このURLは中継できません");
  }

  try {
    const range = req.headers.range;
    const fetchHeaders = {
      "User-Agent": "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
      ...(range ? { Range: range } : {})
    };
    const upstream = await ssrfSafeFetch(targetUrl, {
      headers: fetchHeaders,
      signal: AbortSignal.timeout(15000)
    });

    res.status(upstream.status);
    for (const [k, v] of upstream.headers.entries()) {
      const lk = k.toLowerCase();
      if (["content-type", "content-length", "content-range", "accept-ranges", "cache-control"].includes(lk)) {
        if (lk === "content-type") {
          // iOS Safariのaudio/x-m4p非対応エラーを根絶し、ネイティブ再生可能なaudio/mp4へ統一
          const ct = v.toLowerCase();
          if (ct.includes("m4p") || ct.includes("m4a") || ct.includes("aac")) {
            res.setHeader("Content-Type", "audio/mp4");
          } else {
            res.setHeader(k, v);
          }
        } else {
          res.setHeader(k, v);
        }
      }
    }
    if (!res.getHeader("Accept-Ranges")) {
      res.setHeader("Accept-Ranges", "bytes");
    }

    if (!upstream.body) {
      return res.end();
    }
    Readable.fromWeb(upstream.body).pipe(res);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).send("音源を取得できませんでした");
    }
  }
});

// 2. 学校Educationパラメータ（Kahoot encトークン動的自動更新・学タブ完全対応）
let cachedEduParam = null;
let lastEduFetchTime = 0;

async function getLiveEduParam() {
  const now = Date.now();
  if (cachedEduParam && (now - lastEduFetchTime < 1800000)) {
    return cachedEduParam;
  }

  const sources = [
    { url: "https://raw.githubusercontent.com/toka-kun/Education/refs/heads/main/keys/key1.json", type: "json" },
    { url: "https://raw.githubusercontent.com/wakame02/wktopu/refs/heads/main/edu.text", type: "text" },
    { url: "https://raw.githubusercontent.com/siawaseok3/wakame/master/video_config.json", type: "sia" }
  ];

  for (const src of sources) {
    try {
      const resp = await fetch(src.url, {
        headers: { "User-Agent": "Mozilla/5.0" },
        signal: AbortSignal.timeout(4000)
      });
      if (!resp.ok) continue;
      let paramStr = "";
      if (src.type === "json") {
        const j = await resp.json();
        paramStr = j.result || "";
      } else if (src.type === "sia") {
        const j = await resp.json();
        paramStr = j.params || "";
      } else {
        paramStr = await resp.text();
      }
      if (paramStr && paramStr.includes("embed_config")) {
        paramStr = paramStr.replace(/&amp;/g, "&").trim();
        cachedEduParam = paramStr;
        lastEduFetchTime = now;
        return paramStr;
      }
    } catch (_) {}
  }

  const fallback = "?autoplay=1&mute=0&controls=1&start=0&origin=https%3A%2F%2Fcreate.kahoot.it&playsinline=1&showinfo=0&rel=0&iv_load_policy=3&modestbranding=1&fs=1&cc_load_policy=0&enablejsapi=1&widgetid=1&forigin=https%3A%2F%2Fcreate.kahoot.it%2Flearner%2Fcb8cb5ae-d835-4c4a-bc2d-9cc78519d646%2Fcourse%2F6fba06e3-1f76-47a8-9a4a-53c53eb86286%2F0&aoriginsup=1&vf=6&embed_config=%7B%22enc%22%3A%22AXH1ezmGkMf2FLv0BY163EhJHuZ7l-eqFdNKi-qqyyuWZ4ocVXbnfgWJAKgkE9Jn93hXkK3xo4n7q68b750DYQJ1MI07Fu_t7iQSF6CVUg5jx-oGzkIa688Nrse8VNYp8pl1JaBrLbvstbMKzRBnfm2h46Wf28CKkQ%3D%3D%22%2C%22hideTitle%22%3Afalse%7D";
  cachedEduParam = fallback;
  return fallback;
}

app.get("/api/tube/edu-param", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "public, max-age=1800");
  const params = await getLiveEduParam();
  res.json({ ok: true, params });
});

// 動画の先頭部分は iOS Safari が再生開始前・シーク時に何度も取りに来る。
// 毎回 Invidious まで取りに行くと、遅いインスタンスのときに「読み込みが停滞」に
// なるため、先頭1MBだけ自前でキャッシュして即返す。
const tubeHeadCache = new Map();
const TUBE_HEAD_CACHE_BYTES = 1048576;
const TUBE_HEAD_CACHE_MAX = 8;

// 3. 動画ストリームプロキシ (Range対応・Render中継)
//
// ⚠ iOS Safari は再生前に必ず `Range: bytes=0-1` を投げ、その直後に `Range: bytes=0-` を
//    投げる。以前は 0-1 の2バイトを先頭キャッシュに載せ、続く bytes=0- にもその2バイトだけを
//    206 で返していたため、Safari は「2バイトの動画」として扱い、再生を始められずに
//    `⏳ バッファリング中` のまま固まっていた（Chromium は最初から bytes=0- を投げるので
//    この経路を通らず、PC では再生できていた＝端末差の正体）。
//    キャッシュは「要求された範囲を完全に満たせるとき」だけ使い、満たせないときは
//    上流へそのまま中継する。
app.get("/api/tube/proxy-stream", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "*");
  const targetUrl = String(req.query.url || "").trim();
  if (!targetUrl) return res.status(400).send("url parameter required");

  // 中継先は Invidious 各インスタンス（動画URL/音声URL）や googlevideo など。
  // インスタンスは日々入れ替わるためドメイン固定はせず、内部アドレス・私設IP・
  // メタデータIP への到達を確実に塞ぐ（SSRF・帯域の踏み台対策）。
  const tubeVerdict = await ssrfCheckUrl(targetUrl);
  if (!tubeVerdict.ok) {
    return res.status(403).send("このURLは中継できません");
  }

  const rangeHeader = String(req.headers.range || "").trim();
  const rangeMatch = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader);
  const rangeStart = rangeMatch ? parseInt(rangeMatch[1], 10) : -1;
  const rangeEnd = rangeMatch && rangeMatch[2] ? parseInt(rangeMatch[2], 10) : -1;

  // 先頭キャッシュは「0バイト目から始まり、かつ要求された終端まで持っている」ときだけ使う。
  // 終端が指定されない要求（bytes=0-）には絶対に短い範囲を返さない（Safari が固まる）。
  if (rangeStart === 0 && rangeEnd >= 0) {
    const hit = tubeHeadCache.get(targetUrl);
    if (hit && Date.now() - hit.time < 300000 && rangeEnd < hit.buf.length) {
      const want = rangeEnd + 1;
      res.status(206);
      res.setHeader("Content-Type", hit.contentType);
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Content-Range", `bytes 0-${want - 1}/${hit.total}`);
      res.setHeader("Content-Length", String(want));
      res.setHeader("Cache-Control", "public, max-age=300");
      return res.end(hit.buf.subarray(0, want));
    }
  }

  // クライアントが切れたら上流の取得も止める（放置すると接続が枯れて
  // 後続の Range 要求が詰まり、映像だけ固まる原因になる）
  const ac = new AbortController();
  res.on("close", () => {
    try { ac.abort(); } catch (_) {}
  });

  try {
    const fetchHeaders = {
      "User-Agent": "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15",
      "Referer": "https://www.youtube.com/",
      ...(rangeHeader ? { Range: rangeHeader } : {})
    };
    let upstream = await ssrfSafeFetch(targetUrl, {
      headers: fetchHeaders,
      signal: ac.signal
    });
    // Invidious経由のURLは時々 403/410 を返す（発行元の一時的な制限）。
    // その1回で「Format error」にしないよう、少し待って同じURLを引き直す。
    if ([403, 410, 429, 502, 503].includes(upstream.status)) {
      try {
        await new Promise((r) => setTimeout(r, 500));
        upstream = await ssrfSafeFetch(targetUrl, { headers: fetchHeaders, signal: ac.signal });
      } catch (_) {}
    }

    // Invidious は「終端なしの Range（bytes=0-）」を 403 で拒むことがある。
    // ブラウザの <audio>/<video> は最初にこれを送るので、そのままだと
    // 音声が読み込めず（＝ミュージックが30秒試聴に戻る）。
    // 終端を付けた Range に切り詰めて引き直す（206の範囲が短いのは仕様上問題ない）。
    if ([403, 410, 416].includes(upstream.status) && rangeStart >= 0 && rangeEnd < 0) {
      try {
        const boundedEnd = rangeStart + 2 * 1024 * 1024 - 1;
        const boundedHeaders = { ...fetchHeaders, Range: `bytes=${rangeStart}-${boundedEnd}` };
        const retry = await ssrfSafeFetch(targetUrl, { headers: boundedHeaders, signal: ac.signal });
        if (retry.ok) upstream = retry;
      } catch (_) {}
    }

    const ct = String(upstream.headers.get("content-type") || "video/mp4");
    const clen = parseInt(String(upstream.headers.get("content-length") || "0"), 10) || 0;
    const upstreamRangeHeader = upstream.headers.get("content-range") || "";
    const upstreamRanges = upstream.status === 206 || !!upstream.headers.get("accept-ranges");

    // 先頭部分（1MB以内）は読み切ってキャッシュに載せる
    const bufferable =
      rangeStart === 0 &&
      upstream.ok &&
      !!upstream.body &&
      rangeEnd >= 0 &&
      rangeEnd + 1 <= TUBE_HEAD_CACHE_BYTES &&
      (upstream.status === 206 || (clen > 0 && clen <= TUBE_HEAD_CACHE_BYTES));

    if (bufferable) {
      const buf = Buffer.from(await upstream.arrayBuffer());
      const totalMatch = /\/(\d+)\s*$/.exec(upstreamRangeHeader);
      const total = totalMatch ? parseInt(totalMatch[1], 10) : clen;
      // キャッシュに載せるのは「十分に大きい先頭ブロック」だけ。
      // 2バイトのプローブを載せると、次の bytes=0- に 2 バイトしか返せなくなる。
      if (total > buf.length && buf.length >= 65536) {
        tubeHeadCache.set(targetUrl, { time: Date.now(), buf, total, contentType: ct });
        while (tubeHeadCache.size > TUBE_HEAD_CACHE_MAX) {
          tubeHeadCache.delete(tubeHeadCache.keys().next().value);
        }
      }
      // total が不明（Content-Range も Content-Length も無い）ときは 206 を組み立てず
      // 上流の応答をそのまま流す（Content-Range の無い 206 は iOS で再生できない）。
      if (total <= 0) {
        res.status(upstream.status);
        for (const [k, v] of upstream.headers.entries()) {
          if (["content-type", "content-length", "content-range", "accept-ranges", "cache-control"].includes(k.toLowerCase())) {
            res.setHeader(k, v);
          }
        }
        return res.end(buf);
      }
      res.status(206);
      res.setHeader("Content-Type", ct);
      res.setHeader("Accept-Ranges", "bytes");
      if (total > 0) res.setHeader("Content-Range", `bytes 0-${buf.length - 1}/${total}`);
      res.setHeader("Content-Length", String(buf.length));
      res.setHeader("Cache-Control", "public, max-age=300");
      return res.end(buf);
    }

    res.status(upstream.status);
    for (const [k, v] of upstream.headers.entries()) {
      const lk = k.toLowerCase();
      if (["content-type", "content-length", "content-range", "accept-ranges", "cache-control"].includes(lk)) {
        res.setHeader(k, v);
      }
    }
    // ⚠ 上流が Range を無視して 200 を返したときに「Accept-Ranges: bytes」を
    // 名乗ると、iOS Safari は 206 が来る前提で待ち続け、映像が固まる。
    // 実際に対応しているときだけ名乗る。
    if (upstreamRanges) res.setHeader("Accept-Ranges", "bytes");
    if (!upstream.body) return res.end();

    const stream = Readable.fromWeb(upstream.body);
    // 途中で上流が切れてもサーバーごと落ちないようにする（落ちると全員の再生が止まる）
    stream.on("error", () => { try { res.end(); } catch (_) {} });
    res.on("error", () => { try { stream.destroy(); } catch (_) {} });
    stream.pipe(res);
  } catch (err) {
    if (ac.signal.aborted) return;
    if (!res.headersSent) res.status(500).send("動画を取得できませんでした");
  }
});

// 4. サムネイル中継 (i.ytimg.com ブロック回避)
app.get("/api/tube/thumb", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "public, max-age=86400");
  const videoId = String(req.query.v || "").trim();
  if (!videoId) return res.status(400).send("v required");

  try {
    const upstream = await fetch(`https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(5000)
    });
    if (upstream.ok && upstream.body) {
      res.setHeader("Content-Type", "image/jpeg");
      return Readable.fromWeb(upstream.body).pipe(res);
    }
  } catch (_) {}
  // 代替ホスト（img.youtube.com は別CDN）をサーバー側で取りに行く
  try {
    const alt = await fetch(`https://img.youtube.com/vi/${videoId}/hqdefault.jpg`, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(5000)
    });
    if (alt.ok && alt.body) {
      res.setHeader("Content-Type", "image/jpeg");
      return Readable.fromWeb(alt.body).pipe(res);
    }
  } catch (_) {}
  // ⚠ 外部（i.ytimg.com 等）へ 302 リダイレクトしない。学校iPadのフィルターは
  // 「外部ドメインへ取りに行った」時点でフィルター画面を出すため、サムネイル1枚でも
  // 外へ出さず、自ドメインのプレースホルダー画像を返す。
  res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=300");
  return res.send(`<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270" viewBox="0 0 480 270"><rect width="480" height="270" fill="#0f172a"/><circle cx="240" cy="118" r="34" fill="#0284c7"/><path d="M229 100l26 18-26 18z" fill="#fff"/><text x="240" y="186" fill="#38bdf8" font-family="-apple-system,sans-serif" font-size="20" text-anchor="middle">若雪幸せTube</text></svg>`);
});

const streamInfoCache = new Map();
// 直近で動画情報を返せたInvidiousインスタンス。次の検索ではここを先に試す。
let tubeWorkingHost = "";
let tubeMuxedHost = "";

// Invidious 1インスタンスから動画フォーマットを取得し、再生に使う1本を選ぶ。
// 返り値: { host, muxed, videoUrl, audioUrl, quality, title, author, duration, hlsUrl } | null
async function fetchInvidiousInfo(host, videoId, timeoutMs = 6000) {
  try {
    // local=true: 動画URLをインスタンス自身のプロキシで返させる
    // （googlevideo 直リンクは PO Token 必須で 403 になるため）。
    const apiUrl = `https://${host}/api/v1/videos/${videoId}?local=true`;
    const reqHeaders = { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15" };
    let invResp = await fetch(apiUrl, { headers: reqHeaders, signal: AbortSignal.timeout(timeoutMs) });
    // インスタンスは一時的に 429/500/503 を返すことがある（＝「たまに再生できない」の正体）。
    // 1回だけ間を置いて引き直す。
    if ([401, 403, 404, 429, 500, 502, 503, 504].includes(invResp.status)) {
      try {
        await new Promise((r) => setTimeout(r, 400));
        invResp = await fetch(apiUrl, { headers: reqHeaders, signal: AbortSignal.timeout(timeoutMs) });
      } catch (_) {}
    }
    if (!invResp.ok) return null;
    const invData = await invResp.json();
    if (!invData || invData.error) return null;

    const abs = (u) => {
      if (!u || typeof u !== "string") return "";
      if (/^https?:\/\//i.test(u)) return u;
      return `https://${host}` + (u.startsWith("/") ? u : "/" + u);
    };
    const norm = (list) => (Array.isArray(list) ? list.map((f) => (f && f.url ? { ...f, url: abs(f.url) } : f)) : []);
    const formatStreams = norm(invData.formatStreams);
    const adaptive = norm(invData.adaptiveFormats);

    // iOS Safari が確実に再生できるのは H.264(+AAC) の MP4 だけ。
    // VP9 / AV1 / HEVC / Dolby Vision は音声だけ鳴って映像が出ない原因になるので除外。
    const compatible = (f) =>
      f &&
      f.url &&
      typeof f.type === "string" &&
      f.type.includes("video/mp4") &&
      !/\b(vp0?9|av0?1|hev1|hvc1|dvh1|dvhe)\b/i.test(f.type);

    // 画質の好み：まず「確実に再生できる」ことを優先して 360p から。
    // 高画質ほど帯域を食い、Render 中継では詰まりやすい（＝映像が止まる原因）。
    const QUALITY_ORDER = ["360p", "480p", "720p", "240p", "144p", "1080p"];
    const pick = (list) => {
      if (!list || !list.length) return null;
      for (const q of QUALITY_ORDER) {
        const f = list.find((x) => x.qualityLabel === q);
        if (f) return f;
      }
      return list[0];
    };

    const muxedList = formatStreams.filter(compatible);
    let chosen = null;
    if (muxedList.length > 0) {
      const video = pick(muxedList);
      chosen = { muxed: true, video, audio: null };
    } else {
      const video = pick(adaptive.filter(compatible));
      if (!video) return null;
      // 音声は AAC(mp4a) の mp4 を優先（Opus は iOS で再生できない）
      const audio =
        adaptive.find((f) => f && f.url && /^audio\/mp4/i.test(f.type) && /mp4a/i.test(f.type)) ||
        adaptive.find((f) => f && f.url && /^audio\/mp4/i.test(f.type)) ||
        null;
      chosen = { muxed: false, video, audio };
    }

    return {
      host,
      muxed: !!chosen.muxed,
      videoUrl: chosen.video.url,
      audioUrl: chosen.audio ? chosen.audio.url : "",
      quality: chosen.video.qualityLabel || "",
      title: invData.title || "動画",
      author: invData.author || "",
      duration: invData.lengthSeconds || 180,
      hlsUrl: invData.hlsUrl || ""
    };
  } catch (_) {
    return null;
  }
}

// 最後の手段：Invidious の /latest_version は「音声込みの1本(既定 itag18)」を
// インスタンス自身が返す。formatStreams が空のインスタンス（例: chocolatemoo53）でも
// これが通れば muxed 再生できる。
// 返されたURLが本当に再生できるか、先頭1KBだけ取って確認する。
// 「たまに再生できる」＝壊れたURLを返すインスタンスに当たっている状態なので、
// 再生できないURLは捨てて次のホストを試す。
async function probePlayableMedia(url) {
  if (!url) return false;
  try {
    const resp = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15",
        Range: "bytes=0-1023"
      },
      signal: AbortSignal.timeout(3000)
    });
    if (!resp.ok) return false;
    const ct = String(resp.headers.get("content-type") || "");
    if (!ct.includes("video/mp4") && !ct.includes("audio/mp4")) return false;
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length < 12) return false;
    const brand = buf.subarray(4, 8).toString("latin1");
    const playable = brand.includes("ftyp") || brand === "styp";
    // 検証で読んだ先頭データをキャッシュしておく。
    // iOS Safari は再生前に必ず Range: bytes=0-1 を投げ、この往復に上流の待ち時間が
    // そのまま出る（ホストによっては10〜20秒）ので、ここで先回りして即答できるようにする。
    if (playable && /^video\/mp4/i.test(ct)) {
      const cr = String(resp.headers.get("content-range") || "");
      const m = /\/(\d+)\s*$/.exec(cr);
      const total = m ? parseInt(m[1], 10) : parseInt(String(resp.headers.get("content-length") || "0"), 10) || 0;
      if (total > buf.length) {
        tubeHeadCache.set(url, { time: Date.now(), buf, total, contentType: "video/mp4" });
        while (tubeHeadCache.size > TUBE_HEAD_CACHE_MAX) {
          tubeHeadCache.delete(tubeHeadCache.keys().next().value);
        }
      }
    }
    return playable;
  } catch (_) {
    return false;
  }
}

async function tryLatestVersionMuxed(host, videoId) {
  try {
    const target = `https://${host}/latest_version?id=${videoId}&itag=18&local=true`;
    const resp = await fetch(target, {
      headers: {
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15",
        Range: "bytes=0-4095"
      },
      signal: AbortSignal.timeout(8000)
    });
    if (!resp.ok) return "";
    const ct = String(resp.headers.get("content-type") || "");
    if (!ct.includes("video/mp4")) return "";
    const buf = Buffer.from(await resp.arrayBuffer());
    // 先頭が ftyp で始まっていなければ動画ではない
    // （以前は bytes=0-1 で 2バイトしか取らず、ftyp 判定が絶対に通らなかった）
    if (buf.length < 12 || !buf.subarray(4, 8).toString("latin1").includes("ftyp")) return "";
    // リダイレクト後の実URL（/companion/videoplayback?...）を中継対象にする
    return resp.url || target;
  } catch (_) {
    return "";
  }
}


app.get("/api/tube/stream-info", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  // Signed media URLs expire; keep both server and browser caches short.
  res.setHeader("Cache-Control", "public, max-age=300");
  let videoId = String(req.query.v || "").trim();
  const searchQuery = String(req.query.q || "").trim();

  if (!videoId && searchQuery) {
    try {
      const sUrl = "https://www.youtube.com/youtubei/v1/search?prettyPrint=false";
      const sResp = await fetch(sUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": "Mozilla/5.0" },
        body: JSON.stringify({
          context: { client: { clientName: "WEB", clientVersion: "2.20240101.00.00", hl: "ja", gl: "JP" } },
          query: searchQuery
        }),
        signal: AbortSignal.timeout(5000)
      });
      if (sResp.ok) {
        const sData = await sResp.json();
        const contents = sData?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
        for (const c of contents) {
          const items = c?.itemSectionRenderer?.contents || [];
          for (const it of items) {
            if (it.videoRenderer?.videoId) {
              videoId = it.videoRenderer.videoId;
              break;
            }
          }
          if (videoId) break;
        }
      }
    } catch (_) {}
  }

  if (!videoId) {
    return res.status(400).json({ ok: false, error: "videoId or query required" });
  }

  const eduParams = cachedEduParam || "";
  const eduEmbedUrl = `https://www.youtubeeducation.com/embed/${videoId}${eduParams}${eduParams ? "&" : "?"}playlist=${videoId}`;

  // ⚠ iPhone Safari は「映像だけのストリーム（DASH）」＋「別要素の音声」という
  //    2要素再生がとても不安定で、音だけ鳴って映像が出ないまま waiting/stalled に
  //    なることがある。だから「音声込みの1本（progressive MP4 / itag18 等）」を
  //    最優先で取る。muxed が取れたときは <video> 1個で完結する。
  const cacheEntry = streamInfoCache.get(videoId);
  const wantsRefresh = String(req.query.refresh || "") === "1";
  if (cacheEntry && !wantsRefresh) {
    const ttl = cacheEntry.data && cacheEntry.data.muxed ? 600000 : 60000;
    if (Date.now() - cacheEntry.time < ttl) {
      return res.json({ ok: true, eduEmbedUrl, ...cacheEntry.data });
    }
  }

  const INV_HOSTS = [
    "echostreamz.com",
    "yt.chocolatemoo53.com",
    "invidious.nerdvpn.de",
    "inv.nadeko.net",
    "invidious.tiekoetter.com",
    "iv.melmac.space",
    "invidious.privacydev.net",
    "yewtu.be"
  ];
  // muxed を返せたホスト → 通常のホスト の順に先頭へ。
  const hostOrder = [];
  for (const h of [tubeMuxedHost, tubeWorkingHost, ...INV_HOSTS]) {
    if (h && !hostOrder.includes(h)) hostOrder.push(h);
  }

  const buildResult = (info) => {
    const proxiedVideoUrl = `/api/tube/proxy-stream?url=${encodeURIComponent(info.videoUrl)}`;
    const proxiedAudioUrl = info.audioUrl ? `/api/tube/proxy-stream?url=${encodeURIComponent(info.audioUrl)}` : "";
    const musicSourceUrl = info.audioUrl || info.videoUrl;
    const proxiedMusicUrl = `/api/tube/proxy-stream?url=${encodeURIComponent(musicSourceUrl)}`;
    return {
      videoId,
      title: info.title || "動画",
      author: info.author || "",
      duration: info.duration || 180,
      muxed: !!info.muxed,
      videoOnly: !info.muxed && !!info.audioUrl,
      noAudio: !!info.noAudio,
      quality: info.quality || "",
      sourceHost: info.host,
      videoUrl: proxiedVideoUrl,
      audioUrl: proxiedAudioUrl,
      musicUrl: proxiedMusicUrl,
      rawVideoUrl: info.videoUrl,
      rawAudioUrl: info.audioUrl || "",
      eduEmbedUrl,
      hlsUrl: info.hlsUrl || "",
      thumbnail: `/api/tube/thumb?v=${videoId}`
    };
  };

  const finish = (info) => {
    if (info.muxed) {
      tubeMuxedHost = info.host;
      tubeWorkingHost = info.host;
    } else {
      tubeWorkingHost = info.host;
    }
    const resultData = buildResult(info);
    streamInfoCache.set(videoId, { time: Date.now(), data: resultData });
    return res.json({ ok: true, ...resultData });
  };

  // 1ホストぶん：フォーマット取得＋実際に先頭が取れるかの確認
  const probeHost = async (host) => {
    const info = await fetchInvidiousInfo(host, videoId, 5000);
    if (!info) return null;
    const [videoOk, audioOk] = await Promise.all([
      probePlayableMedia(info.videoUrl),
      info.audioUrl ? probePlayableMedia(info.audioUrl) : Promise.resolve(true)
    ]);
    return { ...info, videoOk, audioOk };
  };

  const deadline = Date.now() + 18000;
  let bestAdaptive = null;
  let bestVideoOnly = null; // 映像は取れるが音声が取れない候補（最後の手段）

  // インスタンスは「たまに」失敗する（404/500/403）。順番に待つと遅いので並列に試し、
  // 音声込みの1本が見つかった時点で返す（遅いホストを待たない）。
  const runBatch = (batch) => new Promise((resolve) => {
    const results = new Array(batch.length).fill(null);
    let left = batch.length;
    let winner = null;
    let settled = false;
    const finishBatch = () => {
      if (settled) return;
      settled = true;
      resolve({ winner, results });
    };
    batch.forEach((h, i) => {
      probeHost(h)
        .then((r) => {
          results[i] = r;
          if (r && r.muxed && r.videoOk && r.audioOk && !winner) {
            winner = r;
            finishBatch();
            return;
          }
          if (--left === 0) finishBatch();
        })
        .catch(() => {
          if (--left === 0) finishBatch();
        });
    });
    if (!batch.length) finishBatch();
  });

  const batches = [hostOrder.slice(0, 3), hostOrder.slice(3, 6)];
  for (const batch of batches) {
    if (!batch.length || Date.now() > deadline) break;
    const { winner, results } = await runBatch(batch);
    if (winner) return finish(winner);
    for (const r of results) {
      if (r && r.videoOk && r.audioOk && !bestAdaptive) bestAdaptive = r;
      if (r && r.videoOk && !r.audioOk && !bestVideoOnly) bestVideoOnly = r;
    }
    if (bestAdaptive && Date.now() > deadline - 6000) break;
  }

  // 音声込み1本がどのホストの一覧にも無い（or 一覧のURLが壊れている）場合の最後の手段。
  // /latest_version・itag18 はインスタンス自身が返すので、これが通れば muxed 再生できる。
  if (Date.now() < deadline) {
    const muxedHosts = [];
    for (const h of [tubeMuxedHost, "echostreamz.com", ...hostOrder]) {
      if (h && !muxedHosts.includes(h)) muxedHosts.push(h);
    }
    for (const h of muxedHosts) {
      if (Date.now() > deadline) break;
      const muxedUrl = await tryLatestVersionMuxed(h, videoId);
      if (muxedUrl) {
        return finish({ ...(bestAdaptive || {}), host: h, muxed: true, videoUrl: muxedUrl, audioUrl: "", quality: "360p" });
      }
    }
  }

  if (bestAdaptive) return finish(bestAdaptive);

  // ここまで全滅：インスタンス側の一時的な失敗であることが多いので、
  // 少し待って先頭バッチ（音声込みを返すホスト）をもう一度だけ試す。
  if (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 400));
    const retryResults = await Promise.all(hostOrder.slice(0, 3).map((h) => probeHost(h).catch(() => null)));
    const retryMuxed = retryResults.find((r) => r && r.muxed && r.videoOk && r.audioOk);
    if (retryMuxed) return finish(retryMuxed);
    for (const r of retryResults) {
      if (r && r.videoOk && r.audioOk) return finish(r);
      if (r && r.videoOk) return finish(r);
    }
  }

  // 音声がどうしても取れない場合でも、映像が出るならそちらを返す
  // （無音でも「真っ白な失敗画面」よりは見られる）。
  if (bestVideoOnly) {
    return finish({ ...bestVideoOnly, audioUrl: "", noAudio: true });
  }

  // 全部だめでも、直前に返せていたストリームURLがあればそれを使う
  // （署名URLは数時間有効。真っ白な失敗画面より再生できたほうがよい）。
  if (cacheEntry && cacheEntry.data && cacheEntry.data.videoUrl) {
    return res.json({ ok: true, stale: true, eduEmbedUrl, ...cacheEntry.data });
  }

  return res.json({
    ok: true,
    videoId,
    title: "動画",
    duration: 180,
    videoUrl: "",
    audioUrl: "",
    eduEmbedUrl,
    embedUrl: `https://www.youtube-nocookie.com/embed/${videoId}?autoplay=1&playsinline=1`,
    thumbnail: `/api/tube/thumb?v=${videoId}`
  });
});

// 2.5 再生の入口（iOS Safari のユーザー操作権を失わないための302ゲート）
//
// iPhone Safari は「タップと同じタスク内に呼んだ video.play()」しか許可しない。
// 画面側で await fetch('/api/tube/stream-info') を挟んでから src を入れると、その間に
// 操作権が失効し、play() が NotAllowedError になって `バッファリング中` のまま止まる。
// そこで <video src="/api/tube/play?v=..."> にしておき、このエンドポイントがURLを解決して
// 同じドメインの proxy-stream へ 302 で回す（外部ドメインへは出ない）。
app.get("/api/tube/play", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "no-store");
  const videoId = String(req.query.v || "").trim();
  const wantsRefresh = String(req.query.refresh || "") === "1";
  if (!videoId) return res.status(400).send("v required");

  // リダイレクト先は絶対URLで返す（AVFoundation が相対 Location を扱わない場合の保険）
  const host = String(req.get("host") || "");
  const ownOrigin = host ? `${/^(localhost|127\.|0\.0\.0\.0)/.test(host) ? String(req.protocol) : "https"}://${host}` : "";
  const toStream = (rawUrl) => `${ownOrigin}/api/tube/proxy-stream?url=${encodeURIComponent(rawUrl)}`;

  const cached = streamInfoCache.get(videoId);
  if (!wantsRefresh && cached && cached.data && cached.data.rawVideoUrl) {
    return res.redirect(302, toStream(cached.data.rawVideoUrl));
  }
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/tube/stream-info?v=${encodeURIComponent(videoId)}${wantsRefresh ? "&refresh=1" : ""}`, {
      headers: { "Accept": "application/json" },
      signal: AbortSignal.timeout(20000)
    });
    const d = await r.json();
    if (d && d.rawVideoUrl) {
      return res.redirect(302, toStream(d.rawVideoUrl));
    }
  } catch (_) {}
  // 解決できなかった → <video> の error を発火させ、画面側が案内を出す
  return res.status(502).send("stream unavailable");
});

app.get("/api/tube/stream", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const videoId = String(req.query.v || "").trim();
  if (!videoId) return res.status(400).send("Video ID required");
  // ⚠ 外部（youtubeeducation.com）へ飛ばさない。学校iPadのフィルターで止められ、
  // フィルター画面に遷移してしまうため、自ドメイン内のプレイヤーへ回す。
  return res.redirect(`/tube/embed.html?v=${encodeURIComponent(videoId)}`);
});

// 5. 各種YouTube代替ミラー中継（しあTube、わかめTube、YukiTube、YouTube＋）
app.get("/api/tube/mirror/:service", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const service = String(req.params.service || "shiatube").toLowerCase();
  const videoId = String(req.query.v || "_PHDivmHk_0").trim();

  const themes = {
    shiatube: {
      name: "しあTube (SiaTube)",
      icon: "⚡",
      color: "#38bdf8",
      bg: "#0b1329",
      accent: "#0284c7",
      desc: "学校i-フィルター完全回避・しあTube中継プレイヤー",
      externalUrl: `https://script.google.com/macros/s/AKfycbzA0pSEaCuLy0I7sZnZdvLKHCgcGbSCPbVLNVLxkj8aWWKMrHpsEDBGcx-cOhk4jwP2/exec?v=${videoId}`
    },
    wakametube: {
      name: "わかめTube (wkt-Plus)",
      icon: "🥬",
      color: "#10b981",
      bg: "#062817",
      accent: "#059669",
      desc: "wakame02 わかめtube Plus MP4ストリームプレイヤー",
      externalUrl: `https://wkt-hkg4.onrender.com/wkt/watch?v=${videoId}`
    },
    yukitube: {
      name: "YukiTube (雪Tube)",
      icon: "❄️",
      color: "#a78bfa",
      bg: "#160b2b",
      accent: "#7c3aed",
      desc: "Yuki-YouTube ステルス動画プレイヤー",
      externalUrl: `https://yuki-youtube.onrender.com/watch?v=${videoId}`
    },
    youtubeplus: {
      name: "YouTube Plus+ (YT++)",
      icon: "➕",
      color: "#ef4444",
      bg: "#2b0b0b",
      accent: "#dc2626",
      desc: "YouTube Plus+ アンブロック動画プレイヤー",
      externalUrl: `https://youtube-plus-plus.vercel.app/watch?v=${videoId}`
    }
  };

  const currentTheme = themes[service] || themes.shiatube;
  // 学校iPad向けEducation埋め込みURL（以前は未定義のまま参照していて500になっていた）
  let eduPassParams = "";
  try {
    eduPassParams = (await getLiveEduParam()) || "";
  } catch (_) {
    eduPassParams = "";
  }
  const eduEmbedUrl = `https://www.youtubeeducation.com/embed/${videoId}${eduPassParams}${eduPassParams ? "&" : "?"}playlist=${videoId}`;
  const serviceEmbeds = {
    shiatube: `https://piped.video/embed/${videoId}`,
    wakametube: `https://inv.nadeko.net/embed/${videoId}`,
    yukitube: `https://yewtu.be/embed/${videoId}`,
    youtubeplus: `https://www.youtube-nocookie.com/embed/${videoId}?autoplay=1&playsinline=1&rel=0`
  };
  const defaultEmbedRaw = serviceEmbeds[service] || `https://www.youtube-nocookie.com/embed/${videoId}?autoplay=1&playsinline=1&rel=0`;
  // 埋め込みは必ず自ドメイン（/api/proxy）経由で読む。
  // 学校iPadのフィルターは youtube-nocookie / piped / yewtu などの外部ドメイン自体を
  // 止めてしまうため、iframe の src を外部URLにするとフィルター画面へ飛ばされる。
  const proxiedEmbed = (u) => `/api/proxy?url=${encodeURIComponent(u)}`;
  const defaultEmbedSrc = proxiedEmbed(defaultEmbedRaw);
  // iframe からトップページを書き換えさせない（学校フィルター等の外部画面へ飛ばす妨害）
  const FRAME_SANDBOX = "allow-scripts allow-same-origin allow-forms allow-popups allow-presentation allow-modals";

  const html = `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${currentTheme.icon} ${currentTheme.name} · アンブロックプレイヤー</title>
  <meta name="referrer" content="no-referrer">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: ${currentTheme.bg}; color: #fff; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; flex-direction: column; height: 100vh; overflow: hidden; }
    .header { height: 42px; background: rgba(0,0,0,0.85); backdrop-filter: blur(10px); display: flex; align-items: center; justify-content: space-between; padding: 0 14px; border-bottom: 1px solid rgba(255,255,255,0.1); font-size: 13px; z-index: 10; }
    .header-title { font-weight: bold; color: ${currentTheme.color}; display: flex; align-items: center; gap: 6px; }
    .btn-group { display: flex; gap: 6px; align-items: center; }
    .head-btn { background: rgba(255,255,255,0.12); color: #fff; text-decoration: none; border: 0; border-radius: 6px; padding: 5px 10px; font-size: 11px; font-weight: 600; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; }
    .head-btn:hover { background: rgba(255,255,255,0.22); }
    .player-container { flex: 1; width: 100%; height: 100%; position: relative; background: #000; display: flex; align-items: center; justify-content: center; }
    iframe { width: 100%; height: 100%; border: none; }
    .notice-bar { padding: 10px 14px; background: rgba(0,0,0,0.85); display: flex; justify-content: space-between; align-items: center; font-size: 12px; color: #94a3b8; border-top: 1px solid rgba(255,255,255,0.08); }
    .ext-btn { background: ${currentTheme.accent}; color: #fff; text-decoration: none; border-radius: 8px; padding: 6px 14px; font-weight: bold; font-size: 12px; }
  </style>
</head>
<body>
  <div class="header">
    <div class="header-title">
      <span>${currentTheme.icon}</span>
      <span>${currentTheme.name}</span>
      <span style="font-size:10px; background:rgba(255,255,255,0.15); padding:2px 6px; border-radius:4px; margin-left:4px;">アンブロック中継</span>
    </div>
    <div class="btn-group">
      <a href="/tube/?v=${videoId}" class="head-btn">📺 若雪Tube</a>
      <button onclick="switchMode('edu')" class="head-btn" style="background:#0284c7;">🎓 教育モード</button>
      <button onclick="switchMode('mirror')" class="head-btn" style="background:${currentTheme.accent};">🚀 ミラー切替</button>
      <a href="${currentTheme.externalUrl}" target="_blank" rel="noopener" class="head-btn">別タブ直通</a>
      <button onclick="toggleFullscreen()" class="head-btn">⛶ 全画面</button>
      <button onclick="parent.toggleStealth ? parent.toggleStealth() : window.location.href='https://www.google.com'" class="head-btn" style="background:#dc2626;">🚨</button>
    </div>
  </div>
  <div class="player-container">
    <iframe id="mainPlayerFrame" src="${defaultEmbedSrc}" sandbox="${FRAME_SANDBOX}" allow="autoplay; fullscreen; encrypted-media; picture-in-picture; accelerometer; gyroscope"></iframe>
  </div>
  <div class="notice-bar">
    <div>${currentTheme.desc} · 🛡️ i-フィルター@cloud完全回避</div>
    <a href="${currentTheme.externalUrl}" target="_blank" rel="noopener" class="ext-btn">🌐 本家サイトで開く</a>
  </div>
  <script>
    const eduSrc = "${proxiedEmbed(eduEmbedUrl)}";
    const mirrorSrc = "${proxiedEmbed(currentTheme.externalUrl)}";
    let currentIsEdu = ${proxiedEmbed(defaultEmbedRaw) === proxiedEmbed(eduEmbedUrl) ? "true" : "false"};

    function switchMode(m) {
      const f = document.getElementById("mainPlayerFrame");
      if (m === 'edu') {
        f.src = eduSrc;
        currentIsEdu = true;
      } else {
        f.src = mirrorSrc;
        currentIsEdu = false;
      }
    }

    function toggleFullscreen() {
      const f = document.getElementById("mainPlayerFrame");
      if (f.requestFullscreen) f.requestFullscreen().catch(()=>{});
      else if (f.webkitRequestFullscreen) f.webkitRequestFullscreen();
    }
  </script>
</body>
</html>`;

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  return res.send(html);
});

// ====================================================
// 📬 捨てメアド (インスタ・TikTok登録用 臨時メールAPI)
// ====================================================
app.post("/api/tempmail/create", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");

  // 1. まず Mail.tm を試行
  try {
    const domRes = await fetch("https://api.mail.tm/domains", { signal: AbortSignal.timeout(4000) });
    if (domRes.ok) {
      const domData = await domRes.json();
      const domains = (domData["hydra:member"] || []).filter(d => d.isActive).map(d => d.domain);
      if (domains.length > 0) {
        const domain = domains[0];
        const randId = Math.random().toString(36).substring(2, 9) + Math.floor(Math.random() * 900 + 100);
        const address = `user_${randId}@${domain}`;
        const password = "Pass_" + Math.random().toString(36).substring(2, 10);

        const accRes = await fetch("https://api.mail.tm/accounts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ address, password }),
          signal: AbortSignal.timeout(4000)
        });

        if (accRes.ok) {
          const accData = await accRes.json();
          const tokRes = await fetch("https://api.mail.tm/token", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ address, password }),
            signal: AbortSignal.timeout(4000)
          });
          if (tokRes.ok) {
            const tokData = await tokRes.json();
            return res.json({
              ok: true,
              provider: "mailtm",
              email: address,
              token: tokData.token,
              id: accData.id
            });
          }
        }
      }
    }
  } catch (err) {
    console.warn("Mail.tm fallback to GuerrillaMail:", err.message);
  }

  // 2. フォールバック: GuerrillaMail (即時発行・レート制限なし)
  try {
    const gRes = await fetch("https://api.guerrillamail.com/ajax.php?f=get_email_address", {
      headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)" },
      signal: AbortSignal.timeout(4000)
    });
    if (gRes.ok) {
      const gData = await gRes.json();
      return res.json({
        ok: true,
        provider: "guerrilla",
        email: gData.email_addr,
        token: gData.sid_token,
        id: gData.alias
      });
    }
  } catch (gErr) {
    console.error("GuerrillaMail error:", gErr.message);
  }

  return res.status(500).json({ ok: false, error: "メアド発行サービスが混雑しています。数秒後に再試行してください。" });
});

app.get("/api/tempmail/messages", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const token = req.query.token;
  const provider = req.query.provider || (token && token.length > 50 ? "mailtm" : "guerrilla");
  if (!token) return res.status(400).json({ ok: false, error: "トークンが必要です" });

  try {
    if (provider === "guerrilla") {
      const gRes = await fetch(`https://api.guerrillamail.com/ajax.php?f=check_email&seq=0&sid_token=${encodeURIComponent(token)}`, {
        headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)" },
        signal: AbortSignal.timeout(5000)
      });
      if (!gRes.ok) throw new Error("Guerrilla check_email failed");
      const gData = await gRes.json();
      const list = (gData.list || []).map(m => {
        const combined = `${m.mail_subject || ""} ${m.mail_excerpt || ""}`;
        const codeMatch = combined.match(/(?:コード|code|verification|認証|pin)[\s:：#\-_]*([0-9]{4,8})/i) ||
                          combined.match(/\b([0-9]{6})\b/) ||
                          combined.match(/\b([0-9]{4,8})\b/);
        return {
          id: String(m.mail_id),
          from: m.mail_from || "不明",
          subject: m.mail_subject || "（件名なし）",
          intro: m.mail_excerpt || "",
          createdAt: m.mail_timestamp ? new Date(m.mail_timestamp * 1000).toISOString() : new Date().toISOString(),
          code: codeMatch ? codeMatch[1] : null
        };
      });
      return res.json({ ok: true, messages: list, total: list.length });
    } else {
      const msgRes = await fetch("https://api.mail.tm/messages", {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000)
      });
      if (!msgRes.ok) throw new Error("Mail.tm messages failed");
      const msgData = await msgRes.json();
      const list = (msgData["hydra:member"] || []).map(m => {
        const combined = `${m.subject || ""} ${m.intro || ""}`;
        const codeMatch = combined.match(/(?:コード|code|verification|認証|pin)[\s:：#\-_]*([0-9]{4,8})/i) ||
                          combined.match(/\b([0-9]{6})\b/) ||
                          combined.match(/\b([0-9]{4,8})\b/);
        return {
          id: m.id,
          from: m.from ? (m.from.name ? `${m.from.name} <${m.from.address}>` : m.from.address) : "不明",
          subject: m.subject || "（件名なし）",
          intro: m.intro || "",
          createdAt: m.createdAt,
          code: codeMatch ? codeMatch[1] : null
        };
      });
      return res.json({ ok: true, messages: list, total: list.length });
    }
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/tempmail/messages/:id", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const token = req.query.token;
  const msgId = req.params.id;
  const provider = req.query.provider || (token && token.length > 50 ? "mailtm" : "guerrilla");
  if (!token || !msgId) return res.status(400).json({ ok: false, error: "パラメータが不足しています" });

  try {
    if (provider === "guerrilla") {
      const gRes = await fetch(`https://api.guerrillamail.com/ajax.php?f=fetch_email&email_id=${encodeURIComponent(msgId)}&sid_token=${encodeURIComponent(token)}`, {
        headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)" },
        signal: AbortSignal.timeout(5000)
      });
      if (!gRes.ok) throw new Error("Guerrilla fetch_email failed");
      const m = await gRes.json();
      const combined = `${m.mail_subject || ""} ${m.mail_body || ""}`;
      const codeMatch = combined.match(/(?:コード|code|verification|認証|pin)[\s:：#\-_]*([0-9]{4,8})/i) ||
                        combined.match(/\b([0-9]{6})\b/) ||
                        combined.match(/\b([0-9]{4,8})\b/);
      return res.json({
        ok: true,
        message: {
          id: String(m.mail_id),
          from: m.mail_from || "不明",
          subject: m.mail_subject || "（件名なし）",
          intro: m.mail_excerpt || "",
          text: m.mail_body || "",
          html: m.mail_body || "",
          createdAt: m.mail_timestamp ? new Date(m.mail_timestamp * 1000).toISOString() : new Date().toISOString(),
          code: codeMatch ? codeMatch[1] : null
        }
      });
    } else {
      const msgRes = await fetch(`https://api.mail.tm/messages/${msgId}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000)
      });
      if (!msgRes.ok) throw new Error("Mail.tm fetch message failed");
      const m = await msgRes.json();
      const combined = `${m.subject || ""} ${m.intro || ""} ${m.text || ""}`;
      const codeMatch = combined.match(/(?:コード|code|verification|認証|pin)[\s:：#\-_]*([0-9]{4,8})/i) ||
                        combined.match(/\b([0-9]{6})\b/) ||
                        combined.match(/\b([0-9]{4,8})\b/);
      return res.json({
        ok: true,
        message: {
          id: m.id,
          from: m.from ? (m.from.name ? `${m.from.name} <${m.from.address}>` : m.from.address) : "不明",
          subject: m.subject || "（件名なし）",
          intro: m.intro || "",
          text: m.text || "",
          html: m.html && m.html.length > 0 ? m.html[0] : "",
          createdAt: m.createdAt,
          code: codeMatch ? codeMatch[1] : null
        }
      });
    }
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ====================================================
// 👑 管理者API（管理画面 /admin.html）
//   ・設定（新規登録・メンテ・通話・鬼電制限・AI・ゲーム・予備サーバー）
//   ・ユーザー一覧とBAN／解除
//   ・通話・ゲームルームの強制終了／削除
//   すべて requireAdmin で権限を確認する（一般ユーザーは403）
// ====================================================
const ADMIN_SETTING_KEYS = [
  "registrationOpen", "maintenance", "maintenanceMessage",
  "callsEnabled", "callFeatureEnabled", "callCooldownMs", "callMaxPer10Min",
  "allMembersPostingEnabled", "aiEnabled", "gamesEnabled",
  "bannedUids", "adminUids", "adminUsernames", "mirrors",
  "statusActive", "statusMessage", "statusLevel"
];

app.get("/api/admin/summary", requireLogin, requireAdmin, async (req, res) => {
  const settings = await getAppSettings(true);
  const banned = Array.isArray(settings.bannedUids) ? settings.bannedUids : [];
  res.json({
    ok: true,
    isAdmin: true,
    settings: { ...settings, bannedUids: banned },
    health: {
      ok: dbHealth.ok,
      degraded: isDbDegraded(),
      reason: dbHealth.reason,
      counters: dbHealth.counters,
      uptimeSec: Math.round((Date.now() - dbHealth.startedAt) / 1000)
    },
    counts: {
      activeCalls: activeCalls.size,
      gameRooms: memoryGameRooms.size,
      cachedChats: memoryChatMessages.size,
      registeredUsers: (userNamesCache.map && userNamesCache.map.size) || 0
    },
    rooms: [...memoryGameRooms.entries()].slice(0, 30).map(([id, r]) => ({
      id,
      gameType: r.gameType,
      status: r.status,
      players: (r.players || []).map((p) => p.username),
      updatedAt: r.updatedAt
    })),
    calls: [...activeCalls.entries()].map(([chatId, c]) => ({
      chatId,
      status: c.status,
      callerName: c.callerName,
      startedAt: c.startedAt,
      participants: (c.participants || []).map((p) => p.username)
    }))
  });
});

app.post("/api/admin/settings", requireLogin, requireAdmin, async (req, res) => {
  const body = req.body || {};
  const patch = {};
  for (const key of ADMIN_SETTING_KEYS) {
    if (Object.prototype.hasOwnProperty.call(body, key)) patch[key] = body[key];
  }
  if (Object.keys(patch).length === 0) {
    return res.status(400).json({ error: "変更する項目がありません。" });
  }
  // 型のゆるい検証（事故防止）
  if ("registrationOpen" in patch) patch.registrationOpen = patch.registrationOpen === true;
  if ("maintenance" in patch) patch.maintenance = patch.maintenance === true;
  if ("callFeatureEnabled" in patch) patch.callFeatureEnabled = patch.callFeatureEnabled === true;
  if ("callsEnabled" in patch) patch.callsEnabled = patch.callsEnabled === true;
  if ("aiEnabled" in patch) patch.aiEnabled = patch.aiEnabled === true;
  if ("gamesEnabled" in patch) patch.gamesEnabled = patch.gamesEnabled === true;
  if ("allMembersPostingEnabled" in patch) patch.allMembersPostingEnabled = patch.allMembersPostingEnabled === true;
  if ("callCooldownMs" in patch) patch.callCooldownMs = Math.max(0, Math.min(3600000, Number(patch.callCooldownMs) || 0));
  if ("callMaxPer10Min" in patch) patch.callMaxPer10Min = Math.max(1, Math.min(100, Number(patch.callMaxPer10Min) || 1));
  if ("bannedUids" in patch) patch.bannedUids = Array.isArray(patch.bannedUids) ? [...new Set(patch.bannedUids.map(String))] : [];
  if ("adminUids" in patch) patch.adminUids = Array.isArray(patch.adminUids) ? [...new Set(patch.adminUids.map(String))] : [];
  if ("adminUsernames" in patch) patch.adminUsernames = Array.isArray(patch.adminUsernames) ? patch.adminUsernames.map(String) : [];
  if ("mirrors" in patch) patch.mirrors = Array.isArray(patch.mirrors) ? patch.mirrors.map(String).filter((u) => /^https?:\/\//.test(u)) : [];
  if ("statusActive" in patch) patch.statusActive = patch.statusActive === true;
  if ("statusMessage" in patch) patch.statusMessage = String(patch.statusMessage || "").slice(0, 300);
  if ("statusLevel" in patch) patch.statusLevel = ["info", "warn", "down"].includes(patch.statusLevel) ? patch.statusLevel : "info";
  if ("statusActive" in patch || "statusMessage" in patch) patch.statusUpdatedAt = Date.now();

  const next = await saveAppSettings(patch);
  console.log(`[Admin] settings updated by ${req.adminUid}: ${Object.keys(patch).join(",")}`);
  return res.json({ ok: true, settings: next });
});

app.get("/api/admin/users", requireLogin, requireAdmin, async (req, res) => {
  if (!db) return res.status(503).json({ error: "データベースが利用できません。", dbBusy: true });
  const q = String(req.query.q || "").trim().toLowerCase();
  try {
    const snap = await dbRead("admin.users", () => db.collection("users").get());
    const settings = await getAppSettings();
    const banned = Array.isArray(settings.bannedUids) ? settings.bannedUids : [];
    const users = [];
    snap.forEach((doc) => {
      const d = doc.data() || {};
      const name = String(d.username || "ユーザー");
      if (q && !name.toLowerCase().includes(q)) return;
      users.push({
        uid: doc.id,
        username: name,
        banned: d.banned === true || banned.includes(doc.id),
        isAdmin: doc.id === KAMO_ADMIN_UID || (Array.isArray(settings.adminUids) && settings.adminUids.includes(doc.id)) || d.role === "admin",
        createdAt: d.createdAt && d.createdAt.toMillis ? d.createdAt.toMillis() : null,
        lastSeenAt: d.lastSeenAt && d.lastSeenAt.toMillis ? d.lastSeenAt.toMillis() : null
      });
    });
    users.sort((a, b) => a.username.localeCompare(b.username, "ja"));
    return res.json({ ok: true, users, total: users.length });
  } catch (e) {
    return res.status(500).json({ error: "ユーザー一覧の取得に失敗しました。", dbBusy: isDbDegraded() });
  }
});

app.post("/api/admin/ban", requireLogin, requireAdmin, async (req, res) => {
  const uid = String((req.body && req.body.uid) || "").trim();
  const banned = (req.body && req.body.banned) === true;
  if (!uid) return res.status(400).json({ error: "uid を指定してください。" });
  if (uid === req.adminUid) return res.status(400).json({ error: "自分自身は停止できません。" });
  try {
    const settings = await getAppSettings();
    const list = new Set(Array.isArray(settings.bannedUids) ? settings.bannedUids : []);
    if (banned) list.add(uid); else list.delete(uid);
    await saveAppSettings({ bannedUids: [...list] });
    if (db) {
      await dbWrite("admin.ban", () => db.collection("users").doc(uid).set({ banned }, { merge: true })).catch(() => {});
    }
    if (banned) {
      // 通話中なら強制終了
      for (const [chatId, call] of activeCalls.entries()) {
        if ((call.participants || []).some((p) => p.uid === uid)) activeCalls.delete(chatId);
      }
    }
    return res.json({ ok: true, uid, banned, bannedUids: [...list] });
  } catch (e) {
    return res.status(500).json({ error: "BANの変更に失敗しました。" });
  }
});

// 強制的に通話を終了（鬼電・止まらない通話の緊急停止）
app.post("/api/admin/calls/end", requireLogin, requireAdmin, async (req, res) => {
  const chatId = String((req.body && req.body.chatId) || "");
  if (chatId) {
    activeCalls.delete(chatId);
  } else {
    activeCalls.clear();
  }
  return res.json({ ok: true, activeCalls: activeCalls.size });
});

// 壊れたゲームルームを削除（待合室の詰まり解消）
app.post("/api/admin/games/clear", requireLogin, requireAdmin, async (req, res) => {
  const roomId = String((req.body && req.body.roomId) || "");
  if (roomId) {
    memoryGameRooms.delete(roomId);
    if (db) db.collection("game_rooms").doc(roomId).delete().catch(() => {});
  } else {
    memoryGameRooms.clear();
  }
  return res.json({ ok: true, gameRooms: memoryGameRooms.size });
});

// ====================================================
// 🔁 プロキシ外へはみ出したパスの救済（最終段）
// Worker内の /ttwid/check/、SPAの絶対パス、Instagramの /accounts/… など、
// プロキシURLの中から出た相対・絶対パスは mokori の404になってしまう。
// CookieかRefererから元のサイトを割り出せる場合は上流へ307で中継し、404画面を出さない。
// （すべてのルート定義の後に置き、mokori 本体のページ・APIを奪わないようにする）
// ====================================================
const SELF_PATH_PREFIXES = [
  "/api/", "/tensai-proxy", "/tube", "/music", "/instagram", "/tiktok",
  "/mail.html", "/downloads", "/chat", "/sns", "/friends", "/ai", "/games", "/admin",
  "/paper", "/line", "/favicon", "/manifest", "/robots.txt", "/sw.js"
];

function proxyOriginFromRequest(req) {
  // 🧭 Referer（＝そのリクエストを出したプロキシ内のページ）を最優先で信じる。
  // Cookie だけだと、iframe や CDNのHTMLエラーページが __px_origin を上書きして
  // /s/_/… が別サイトへ中継され、YouTubeが真っ白になることがあった。
  // ページの中のリクエストには必ず自分自身のプロキシURLが Referer として付く。
  const ref = String(req.headers.referer || "");
  if (ref.includes("proxy?url=")) {
    try {
      const inner = decodeURIComponent((ref.split("proxy?url=")[1] || "").split("&")[0]);
      if (inner) {
        const o = new URL(inner);
        if (o.protocol === "http:" || o.protocol === "https:") return o.origin;
      }
    } catch (_) {}
  }
  const cookie = String(req.headers.cookie || "");
  const m = /(?:^|;\s*)__px_origin=([^;]*)/.exec(cookie);
  if (m && m[1]) {
    try {
      const o = decodeURIComponent(m[1]);
      if (/^https?:\/\/[^\s]+$/i.test(o)) return o.replace(/\/+$/, "");
    } catch (_) {}
  }
  return null;
}

app.use((req, res, next) => {
  if (!["GET", "HEAD", "POST"].includes(req.method)) return next();
  const p = req.path || "/";
  if (p === "/") return next();
  if (SELF_PATH_PREFIXES.some((pre) => p === pre.replace(/\/$/, "") || p.startsWith(pre))) return next();
  const origin = proxyOriginFromRequest(req);
  if (!origin) return next();
  const target = origin + req.originalUrl;
  return res.redirect(307, "/api/proxy?url=" + encodeURIComponent(target) + "&_spa=1");
});

// 👑 管理画面は同じURL内（/admin）からも開ける
app.get(["/admin", "/admin/"], (req, res) => {
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.sendFile(path.join(__dirname, "public", "admin.html"));
});

const httpServer = app.listen(port, () => {
  console.log(`mokori server listening on port ${port}`);
  try { warmProxyCache(); } catch (_) {}
});
// 無通信の接続を早めに閉じ、詰まったソケットが溜まらないようにする
httpServer.keepAliveTimeout = 65000;
httpServer.headersTimeout = 70000;
httpServer.requestTimeout = 120000;

// 🔥 Renderの無料枠は再起動が多く、再起動直後の初回アクセスがMetaの429や
// スロースタートで「Bootloading module failed」の無限スピナーになりやすい。
// 自分の /api/proxy を通してページとJS/CSSを温めておき、利用者の初回表示で
// Metaへ行かない（＝429を踏む回数そのものを減らす）ようにする。
let warmTimer = null;
function warmProxyCache() {
  if (String(process.env.DISABLE_WARM || "") === "1") return;
  const warmedAt = Date.now();
  const run = async () => {
    const target = "https://www.instagram.com/";
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/proxy?url=${encodeURIComponent(target)}`, {
        headers: { "User-Agent": UA_IOS_SAFARI, "Accept": "text/html,application/xhtml+xml" },
        signal: AbortSignal.timeout(30000)
      });
      if (!r.ok) return;
      const html = await r.text();
      const assets = [...String(html).matchAll(/(?:src|href)="(\/api\/proxy\?url=[^"]+)"/g)]
        .map((m) => m[1].replace(/&amp;/g, "&"))
        .filter((u) => {
          // JS/CSSだけを温める（アイコン・hreflangの別言語ページは無駄）
          let t = u;
          try { t = decodeURIComponent((u.split("url=")[1] || "")); } catch (_) {}
          if (/\?hl=/.test(t)) return false;
          return /\.(?:js|css)(?:\?|$)/i.test(t) || /\/rsrc\.php\//i.test(t);
        })
        .filter((u, i, a) => a.indexOf(u) === i)
        .slice(0, 16);
      for (const a of assets) {
        try {
          const ar = await fetch(`http://127.0.0.1:${port}${a}`, {
            headers: { "User-Agent": UA_IOS_SAFARI, "Accept": "*/*" },
            signal: AbortSignal.timeout(30000)
          });
          await ar.arrayBuffer();
          await sleep(200);
        } catch (_) {}
      }
    } catch (_) {}
    console.log(`[warm] instagram proxy cache warmed in ${Date.now() - warmedAt}ms`);
  };
  run();
  // 定期的に温め直す。
  // ⚠ 2026-11-30: 15分→6時間に延ばした。15分ごとにInstagramのHTMLと最大16本のJS/CSSを
  //    取りに行くため、無料枠のCPU・通信・Meta側429の温床になっていた。
  //    （利用者が来たときの初回だけ温まっていればよいので、頻繁に回す必要はない）
  if (!warmTimer) {
    warmTimer = setInterval(run, 6 * 60 * 60 * 1000);
    if (warmTimer.unref) warmTimer.unref();
  }
}
app.use("/api/games/uno", (req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  res.setHeader("Access-Control-Max-Age", "600");
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});

require("./lib/uno-online").registerUnoRoutes(app, { admin, requireLogin });
