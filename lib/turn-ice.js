"use strict";
/**
 * ☎️ 通話用 ICE サーバー（Metered の無料 TURN）をサーバー側で取得するヘルパー。
 *
 *  ・TURN の API キーはサーバーの環境変数 METERED_TURN_DOMAIN / METERED_TURN_API_KEY
 *    にだけ置き、クライアントの JS には絶対に出さない（返すのは一時クレデンシャルだけ）。
 *  ・未設定・取得失敗のときは、従来どおり公開 STUN 4系統へフォールバックする
 *    （TURN が落ちていても通話そのものは今までどおり試せる）。
 *  ・Metered の一時クレデンシャルは有効期限が長いので、既定10分キャッシュする。
 *
 *   実行例（テスト）: node tests/turn-ice.test.js
 */

const PUBLIC_STUN_ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  { urls: "stun:stun2.l.google.com:19302" },
  { urls: "stun:stun.services.mozilla.com" }
];

const CACHE_TTL_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;

function normalizeDomain(raw) {
  return String(raw || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
}

/**
 * ICE サーバー取得関数を作る。
 * @param {object} [opts]
 * @param {object} [opts.env]        環境変数の入れ物（テスト用に差し替え可）
 * @param {Function} [opts.fetchImpl] fetch の差し替え（テスト用）
 * @param {object} [opts.log]        console 互換のロガー
 * @param {Function} [opts.now]      現在時刻（テスト用）
 * @param {number} [opts.cacheTtlMs] キャッシュの有効期間
 * @returns {() => Promise<{turn: boolean, iceServers: Array, source: string}>}
 */
function createIceServersProvider(opts = {}) {
  const env = opts.env || process.env;
  const fetchImpl = opts.fetchImpl || ((...args) => fetch(...args));
  const log = opts.log || console;
  const now = opts.now || Date.now;
  const cacheTtlMs = Number.isFinite(opts.cacheTtlMs) ? opts.cacheTtlMs : CACHE_TTL_MS;
  let cache = { at: 0, value: null };

  function fallback(reason) {
    if (reason) log.warn("[turn-ice] " + reason + " → 公開STUNへフォールバック");
    return { turn: false, iceServers: PUBLIC_STUN_ICE_SERVERS, source: "fallback" };
  }

  return async function getIceServers() {
    const domain = normalizeDomain(env.METERED_TURN_DOMAIN);
    const apiKey = String(env.METERED_TURN_API_KEY || "").trim();
    if (!domain || !apiKey) return fallback("");

    if (cache.value && now() - cache.at < cacheTtlMs) {
      return { turn: true, iceServers: cache.value, source: "cache" };
    }

    try {
      const url = `https://${domain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(apiKey)}`;
      const init = {};
      if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
        init.signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
      }
      const res = await fetchImpl(url, init);
      if (!res.ok) return fallback("Metered HTTP " + res.status);
      const list = await res.json();
      if (!Array.isArray(list) || !list.length) return fallback("Metered returned no ice servers");

      const iceServers = [...list, ...PUBLIC_STUN_ICE_SERVERS];
      cache = { at: now(), value: iceServers };
      return { turn: true, iceServers, source: "metered" };
    } catch (err) {
      return fallback("Metered 取得失敗: " + (err && err.message ? err.message : err));
    }
  };
}

module.exports = { createIceServersProvider, PUBLIC_STUN_ICE_SERVERS, normalizeDomain };
