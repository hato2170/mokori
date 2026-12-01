"use strict";
/**
 * lib/turn-ice.js の動作確認（ネットワーク不要・fetch を差し替えて検証）
 *   実行: node tests/turn-ice.test.js
 *
 * ・環境変数が未設定なら公開 STUN 4系統へフォールバックする
 * ・Metered が返した turn/turns 入り iceServers をそのまま返し、公開 STUN も足す
 * ・API キーは URL の中だけに使い、戻り値（クライアントへ返る形）には含めない
 * ・取得失敗（HTTPエラー・例外・空配列）はフォールバックし、通話を止めない
 * ・2回目はキャッシュを使い、Metered を毎回叩かない
 */
const assert = require("assert");
const { createIceServersProvider, PUBLIC_STUN_ICE_SERVERS } = require("../lib/turn-ice");

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
const quiet = { warn() {}, log() {} };

const METERED_LIST = [
  { urls: "stun:stun.relay.metered.ca:80" },
  { urls: "turn:global.relay.metered.ca:80", username: "u1", credential: "c1" },
  { urls: "turn:global.relay.metered.ca:443?transport=tcp", username: "u1", credential: "c1" },
  { urls: "turns:global.relay.metered.ca:443?transport=tcp", username: "u1", credential: "c1" }
];

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test("環境変数が無ければ公開STUN4系統（turn:false）", async () => {
  let called = 0;
  const get = createIceServersProvider({ env: {}, fetchImpl: async () => { called++; return jsonResponse(200, METERED_LIST); }, log: quiet });
  const r = await get();
  assert.strictEqual(r.turn, false);
  assert.strictEqual(r.source, "fallback");
  assert.deepStrictEqual(r.iceServers, PUBLIC_STUN_ICE_SERVERS);
  assert.strictEqual(called, 0, "未設定なら Metered を叩かない");
});

test("ドメインだけ設定（キー無し）でもフォールバック", async () => {
  const r = await createIceServersProvider({ env: { METERED_TURN_DOMAIN: "x.metered.live" }, fetchImpl: async () => jsonResponse(200, METERED_LIST), log: quiet })();
  assert.strictEqual(r.turn, false);
});

test("Metered 成功時は turn/turns を返し、公開STUNも後ろに残す", async () => {
  const env = { METERED_TURN_DOMAIN: "https://x.metered.live/", METERED_TURN_API_KEY: "secret-key" };
  const urls = [];
  const r = await createIceServersProvider({
    env,
    fetchImpl: async (url) => { urls.push(url); return jsonResponse(200, METERED_LIST); },
    log: quiet
  })();
  assert.strictEqual(r.turn, true);
  assert.strictEqual(r.source, "metered");
  assert.strictEqual(urls[0], "https://x.metered.live/api/v1/turn/credentials?apiKey=secret-key");
  assert.strictEqual(r.iceServers.length, METERED_LIST.length + PUBLIC_STUN_ICE_SERVERS.length);
  assert.ok(r.iceServers.some((s) => String(s.urls).startsWith("turn:")));
  assert.ok(r.iceServers.some((s) => String(s.urls).startsWith("turns:")));
  // クライアントへ返る値に API キーそのものが混ざっていない
  assert.ok(!JSON.stringify(r).includes("secret-key"));
});

test("HTTPエラーはフォールバック", async () => {
  const r = await createIceServersProvider({
    env: { METERED_TURN_DOMAIN: "x.metered.live", METERED_TURN_API_KEY: "k" },
    fetchImpl: async () => jsonResponse(401, { error: "Invalid API Key" }),
    log: quiet
  })();
  assert.strictEqual(r.turn, false);
  assert.deepStrictEqual(r.iceServers, PUBLIC_STUN_ICE_SERVERS);
});

test("例外・空配列・オブジェクト応答もフォールバック", async () => {
  const env = { METERED_TURN_DOMAIN: "x.metered.live", METERED_TURN_API_KEY: "k" };
  const thrower = createIceServersProvider({ env, fetchImpl: async () => { throw new Error("fetch failed"); }, log: quiet });
  assert.strictEqual((await thrower()).turn, false);
  const empty = createIceServersProvider({ env, fetchImpl: async () => jsonResponse(200, []), log: quiet });
  assert.strictEqual((await empty()).turn, false);
  const obj = createIceServersProvider({ env, fetchImpl: async () => jsonResponse(200, { error: "ng" }), log: quiet });
  assert.strictEqual((await obj()).turn, false);
});

test("キャッシュ（10分）内は再取得しない。期限が切れたら取り直す", async () => {
  let called = 0;
  let t = 1000;
  const get = createIceServersProvider({
    env: { METERED_TURN_DOMAIN: "x.metered.live", METERED_TURN_API_KEY: "k" },
    fetchImpl: async () => { called++; return jsonResponse(200, METERED_LIST); },
    log: quiet,
    now: () => t
  });
  const a = await get();
  t += 60 * 1000;
  const b = await get();
  assert.strictEqual(called, 1);
  assert.strictEqual(b.source, "cache");
  assert.deepStrictEqual(a.iceServers, b.iceServers);
  t += 11 * 60 * 1000;
  await get();
  assert.strictEqual(called, 2);
});

test("失敗しても、その後に成功すれば TURN 付きへ戻る", async () => {
  let ok = false;
  const get = createIceServersProvider({
    env: { METERED_TURN_DOMAIN: "x.metered.live", METERED_TURN_API_KEY: "k" },
    fetchImpl: async () => (ok ? jsonResponse(200, METERED_LIST) : jsonResponse(500, {})),
    log: quiet
  });
  assert.strictEqual((await get()).turn, false);
  ok = true;
  assert.strictEqual((await get()).turn, true);
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log("ok   - " + t.name);
    } catch (e) {
      failed++;
      console.log("FAIL - " + t.name);
      console.log("       " + (e && e.message));
    }
  }
  console.log(failed === 0 ? `\n${tests.length} tests passed` : `\n${failed} / ${tests.length} tests failed`);
  process.exit(failed === 0 ? 0 : 1);
})();
