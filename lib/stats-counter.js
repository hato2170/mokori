/* ============================================================
   📊 訪問者カウンター＆オンライン人数（mokori）

   ・「今見てる人」= 直近45秒以内にハートビートが来た visitorId の数（インメモリ）
   ・「累計」「今日」= 訪問（visit:true）の回数。メモリ上で数え、
     Firestore（無料枠 1日5万読み取り）へは読み込み1回・書き込みは
     45秒に1回（変化があったときだけ）に抑える。
   ・FIREBASE_SERVICE_ACCOUNT が無い環境（＝db が null）でも、
     メモリだけでエラーなく動く。
   ・日付の区切りは日本時間（Asia/Tokyo）基準。日本にはサマータイムが無いので
     UTC+9時間の固定オフセットで求める（Intl の負荷も無し）。

   保存先ドキュメント: stats/site
     { totalVisits, todayVisits, date: "YYYY-MM-DD", updatedAt }
   ============================================================ */
"use strict";

const ONLINE_WINDOW_MS = 45 * 1000;      // これ以内に来た人を「今見てる人」とする
const VISIT_COOLDOWN_MS = 60 * 1000;     // 同じ visitorId の連続カウント防止（再送・二重クリック対策）
const SAVE_INTERVAL_MS = 45 * 1000;      // Firestore への保存間隔（変化があったときだけ）
const MAX_PRESENCE = 20000;              // メモリ保護（これを超えたら古い順に捨てる）
const JST_OFFSET_MS = 9 * 60 * 60 * 1000; // Asia/Tokyo
const STATS_COLLECTION = "stats";
const STATS_DOC_ID = "site";

/** 日本時間での日付キー（YYYY-MM-DD） */
function jstDateKey(nowMs) {
  const t = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  return new Date(t + JST_OFFSET_MS).toISOString().slice(0, 10);
}

/** visitorId の形チェック（画面が作る randomUUID か、それに近い英数字） */
function isValidVisitorId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{6,64}$/.test(value);
}

/** 保存値・受信値を安全なカウントに落とす（負数・NaN・小数・巨大値を弾く） */
function sanitizeCount(value, fallback = 0) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(n, Number.MAX_SAFE_INTEGER);
}

function createStatsCounter(options = {}) {
  const getDb = typeof options.getDb === "function" ? options.getDb : () => null;
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const log = typeof options.log === "function" ? options.log : () => {};
  const onlineWindowMs = sanitizeCount(options.onlineWindowMs, ONLINE_WINDOW_MS) || ONLINE_WINDOW_MS;
  const visitCooldownMs = sanitizeCount(options.visitCooldownMs, VISIT_COOLDOWN_MS);
  const saveIntervalMs = sanitizeCount(options.saveIntervalMs, SAVE_INTERVAL_MS) || SAVE_INTERVAL_MS;

  const presence = new Map();   // visitorId -> 最後に見た時刻
  const lastVisitAt = new Map(); // visitorId -> 最後に訪問として数えた時刻
  let totalVisits = 0;
  let todayVisits = 0;
  let date = jstDateKey(now());
  let dirty = false;
  let loaded = false;
  let saveTimer = null;
  let saving = false;
  const state = { saves: 0, lastSaveAt: 0, lastLoadAt: 0, lastError: "", loaded: false };

  /** 日付が変わっていたら「今日」を0に戻す（累計はそのまま） */
  function rollover() {
    const key = jstDateKey(now());
    if (key === date) return false;
    date = key;
    todayVisits = 0;
    lastVisitAt.clear();
    dirty = true;
    return true;
  }

  /** 45秒より古い「今見てる人」を捨てる */
  function prune(nowMs) {
    const cutoff = nowMs - onlineWindowMs;
    for (const [id, seenAt] of presence) {
      if (seenAt < cutoff) presence.delete(id);
    }
    if (presence.size > MAX_PRESENCE) {
      const oldest = [...presence.entries()].sort((a, b) => a[1] - b[1]);
      const drop = presence.size - MAX_PRESENCE;
      for (let i = 0; i < drop; i++) presence.delete(oldest[i][0]);
    }
  }

  function snapshot() {
    rollover();
    const t = now();
    prune(t);
    return { onlineCount: presence.size, totalVisits, todayVisits, date };
  }

  /**
   * ハートビート／訪問を受け取る。
   * visit: true のときだけ累計・今日に加算する（同じ visitorId の60秒以内の連続は数えない）。
   */
  function touch(visitorId, visit) {
    rollover();
    const t = now();
    presence.set(visitorId, t);
    let counted = false;
    if (visit === true) {
      const last = lastVisitAt.get(visitorId) || 0;
      if (t - last >= visitCooldownMs) {
        lastVisitAt.set(visitorId, t);
        totalVisits += 1;
        todayVisits += 1;
        dirty = true;
        counted = true;
      }
    }
    return { ...snapshot(), counted };
  }

  /** ページを離れた人をすぐ外す（sendBeacon 用） */
  function leave(visitorId) {
    presence.delete(visitorId);
    return snapshot();
  }

  /** 起動時に1回だけ Firestore から読み込む */
  async function load() {
    rollover();
    const db = getDb();
    if (!db) {
      log("[stats] Firestore 未設定のためメモリのみで集計します");
      loaded = true;
      state.loaded = true;
      return false;
    }
    try {
      const snap = await db.collection(STATS_COLLECTION).doc(STATS_DOC_ID).get();
      const data = (snap && snap.exists && snap.data && snap.data()) || null;
      if (data) {
        totalVisits = sanitizeCount(data.totalVisits, 0);
        // 保存されていた日付が今日なら「今日」を引き継ぐ。違えば今日は0から。
        todayVisits = String(data.date || "") === date ? sanitizeCount(data.todayVisits, 0) : 0;
      }
      loaded = true;
      state.loaded = true;
      state.lastLoadAt = now();
      log(`[stats] loaded total=${totalVisits} today=${todayVisits} date=${date}`);
      return true;
    } catch (e) {
      loaded = true;
      state.loaded = true;
      state.lastLoadAt = now();
      state.lastError = "load: " + String((e && e.message) || e);
      log("[stats] load failed (メモリのみで続行): " + state.lastError);
      return false;
    }
  }

  /** Firestore へ保存（変化があったときだけ） */
  async function save(force = false) {
    rollover();
    if (!dirty && !force) return false;
    const db = getDb();
    if (!db) { dirty = false; return false; }
    if (saving) return false; // 前の保存が終わるまでは待つ（次回に回す）
    saving = true;
    const payload = {
      totalVisits,
      todayVisits,
      date,
      updatedAt: now()
    };
    dirty = false;
    try {
      await db.collection(STATS_COLLECTION).doc(STATS_DOC_ID).set(payload, { merge: true });
      state.saves += 1;
      state.lastSaveAt = now();
      state.lastError = "";
      return true;
    } catch (e) {
      dirty = true; // 失敗したら次の機会に再挑戦
      state.lastError = "save: " + String((e && e.message) || e);
      log("[stats] save failed: " + state.lastError);
      return false;
    } finally {
      saving = false;
    }
  }

  function start() {
    if (saveTimer) return;
    saveTimer = setInterval(() => { save().catch(() => {}); }, saveIntervalMs);
    if (saveTimer.unref) saveTimer.unref();
  }

  function stop() {
    if (saveTimer) { clearInterval(saveTimer); saveTimer = null; }
  }

  function status() {
    return {
      loaded: state.loaded,
      onlineCount: snapshot().onlineCount,
      totalVisits,
      todayVisits,
      date,
      saves: state.saves,
      lastSaveAt: state.lastSaveAt,
      lastLoadAt: state.lastLoadAt,
      lastError: state.lastError
    };
  }

  return { touch, leave, snapshot, load, save, start, stop, status, rollover };
}

module.exports = {
  createStatsCounter,
  jstDateKey,
  isValidVisitorId,
  sanitizeCount,
  ONLINE_WINDOW_MS,
  VISIT_COOLDOWN_MS,
  SAVE_INTERVAL_MS,
  STATS_COLLECTION,
  STATS_DOC_ID
};
