// 📊 訪問者カウンター＆オンライン人数のロジック検証
//   実行: node tests/stats-counter.test.js
const assert = require("assert");
const {
  createStatsCounter,
  jstDateKey,
  isValidVisitorId,
  sanitizeCount
} = require("../lib/stats-counter");

let passed = 0;
const failures = [];
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log("  ok  " + name);
  } catch (e) {
    failures.push({ name, error: e });
    console.log("  NG  " + name + " -> " + (e && e.message));
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log("  ok  " + name);
  } catch (e) {
    failures.push({ name, error: e });
    console.log("  NG  " + name + " -> " + (e && e.message));
  }
}

// 時間を自由に動かせる時計
function makeClock(startMs) {
  let t = startMs;
  return { now: () => t, advance: (ms) => { t += ms; }, set: (ms) => { t = ms; } };
}

// Firestore の代わり（stats/site の読み書きだけ記録する）
function fakeDb(initialDoc) {
  const store = { doc: initialDoc || null, writes: [], reads: 0, paths: [] };
  const db = {
    collection: (name) => ({
      doc: (id) => {
        store.paths.push(`${name}/${id}`);
        const ref = {
          get: async () => {
            store.reads += 1;
            return { exists: store.doc !== null, data: () => store.doc };
          },
          set: async (data, opts) => { store.writes.push({ data, opts }); store.doc = { ...(store.doc || {}), ...data }; }
        };
        return ref;
      }
    })
  };
  return { db, store };
}

const day = 24 * 60 * 60 * 1000;
const base = Date.parse("2026-12-14T12:00:00+09:00");

(async function main() {
  console.log("📊 stats-counter");

  // ---- 純粋関数 ----
  check("jstDateKey: JST 23:59:59 は同じ日", () => {
    assert.strictEqual(jstDateKey(Date.parse("2026-12-14T23:59:59+09:00")), "2026-12-14");
  });
  check("jstDateKey: JST 00:00:00 は翌日", () => {
    assert.strictEqual(jstDateKey(Date.parse("2026-12-15T00:00:00+09:00")), "2026-12-15");
  });
  check("jstDateKey: UTC 15:00 = JST 翌日0時", () => {
    assert.strictEqual(jstDateKey(Date.parse("2026-12-14T15:00:00Z")), "2026-12-15");
  });
  check("isValidVisitorId: 正常なIDを通す", () => {
    assert.strictEqual(isValidVisitorId("9f1c2ab3-4d5e-6f70-8192-a3b4c5d6e7f8"), true);
    assert.strictEqual(isValidVisitorId("abcdef123456"), true);
  });
  check("isValidVisitorId: 短すぎ・記号・非文字列を弾く", () => {
    assert.strictEqual(isValidVisitorId("abc"), false);
    assert.strictEqual(isValidVisitorId("abc def ghi"), false);
    assert.strictEqual(isValidVisitorId("<script>"), false);
    assert.strictEqual(isValidVisitorId(123456789), false);
    assert.strictEqual(isValidVisitorId(null), false);
    assert.strictEqual(isValidVisitorId("a".repeat(65)), false);
  });
  check("sanitizeCount: 負数・NaN・小数を丸める", () => {
    assert.strictEqual(sanitizeCount(-5, 0), 0);
    assert.strictEqual(sanitizeCount("abc", 3), 3);
    assert.strictEqual(sanitizeCount("42", 0), 42);
    assert.strictEqual(sanitizeCount(3.9, 0), 3);
  });

  // ---- オンライン人数 ----
  check("オンライン人数: 3人来たら3人", () => {
    const clock = makeClock(base);
    const s = createStatsCounter({ now: clock.now });
    s.touch("visitor-aaa111", false);
    s.touch("visitor-bbb222", false);
    s.touch("visitor-ccc333", false);
    assert.strictEqual(s.snapshot().onlineCount, 3);
  });
  check("オンライン人数: 45秒を過ぎた人は数えない", () => {
    const clock = makeClock(base);
    const s = createStatsCounter({ now: clock.now });
    s.touch("visitor-aaa111", false);
    s.touch("visitor-bbb222", false);
    clock.advance(30 * 1000);
    s.touch("visitor-ccc333", false); // ここだけ新しい
    clock.advance(16 * 1000);         // 最初の2人は46秒前
    const snap = s.snapshot();
    assert.strictEqual(snap.onlineCount, 1);
  });
  check("オンライン人数: 同じ人がハートビートを送っても1人", () => {
    const clock = makeClock(base);
    const s = createStatsCounter({ now: clock.now });
    s.touch("visitor-aaa111", false);
    clock.advance(20 * 1000);
    s.touch("visitor-aaa111", false);
    assert.strictEqual(s.snapshot().onlineCount, 1);
  });
  check("leave: 離脱した人はすぐ減る", () => {
    const clock = makeClock(base);
    const s = createStatsCounter({ now: clock.now });
    s.touch("visitor-aaa111", false);
    s.touch("visitor-bbb222", false);
    const after = s.leave("visitor-aaa111");
    assert.strictEqual(after.onlineCount, 1);
    assert.strictEqual(s.snapshot().onlineCount, 1);
  });

  // ---- 訪問カウント ----
  check("visit:true で累計と今日が増える", () => {
    const clock = makeClock(base);
    const s = createStatsCounter({ now: clock.now });
    const r = s.touch("visitor-aaa111", true);
    assert.strictEqual(r.totalVisits, 1);
    assert.strictEqual(r.todayVisits, 1);
    assert.strictEqual(r.counted, true);
  });
  check("visit:false（ハートビート）では増えない", () => {
    const clock = makeClock(base);
    const s = createStatsCounter({ now: clock.now });
    s.touch("visitor-aaa111", true);
    clock.advance(20 * 1000);
    const r = s.touch("visitor-aaa111", false);
    assert.strictEqual(r.totalVisits, 1);
    assert.strictEqual(r.todayVisits, 1);
  });
  check("同じIDの60秒以内の再送は二重カウントしない", () => {
    const clock = makeClock(base);
    const s = createStatsCounter({ now: clock.now });
    s.touch("visitor-aaa111", true);
    clock.advance(10 * 1000);
    const again = s.touch("visitor-aaa111", true);
    assert.strictEqual(again.totalVisits, 1);
    assert.strictEqual(again.counted, false);
    clock.advance(55 * 1000); // 合計65秒後
    const later = s.touch("visitor-aaa111", true);
    assert.strictEqual(later.totalVisits, 2);
  });
  check("別のIDなら同じ時刻でも増える", () => {
    const clock = makeClock(base);
    const s = createStatsCounter({ now: clock.now });
    s.touch("visitor-aaa111", true);
    const r = s.touch("visitor-bbb222", true);
    assert.strictEqual(r.totalVisits, 2);
    assert.strictEqual(r.todayVisits, 2);
  });

  // ---- 日付の切り替わり（JST） ----
  check("日付が変わると今日は0・累計は残る", () => {
    const clock = makeClock(Date.parse("2026-12-14T23:58:00+09:00"));
    const s = createStatsCounter({ now: clock.now });
    s.touch("visitor-aaa111", true);
    s.touch("visitor-bbb222", true);
    assert.strictEqual(s.snapshot().todayVisits, 2);
    clock.advance(3 * 60 * 1000); // 翌日 00:01
    const snap = s.snapshot();
    assert.strictEqual(snap.date, "2026-12-15");
    assert.strictEqual(snap.todayVisits, 0);
    assert.strictEqual(snap.totalVisits, 2);
    // 翌日も同じIDで数えられる（クールダウンもリセット）
    const r = s.touch("visitor-aaa111", true);
    assert.strictEqual(r.todayVisits, 1);
    assert.strictEqual(r.totalVisits, 3);
  });

  // ---- Firestore読み書き ----
  await checkAsync("起動時読み込み: 今日の値なら引き継ぐ", async () => {
    const clock = makeClock(base);
    const { db, store } = fakeDb({ totalVisits: 120, todayVisits: 7, date: "2026-12-14" });
    const s = createStatsCounter({ getDb: () => db, now: clock.now });
    const ok = await s.load();
    assert.strictEqual(ok, true);
    assert.strictEqual(store.reads, 1);
    assert.strictEqual(store.paths[0], "stats/site");
    const snap = s.snapshot();
    assert.strictEqual(snap.totalVisits, 120);
    assert.strictEqual(snap.todayVisits, 7);
  });
  await checkAsync("起動時読み込み: 前の日の値なら今日は0", async () => {
    const clock = makeClock(base);
    const { db } = fakeDb({ totalVisits: 120, todayVisits: 40, date: "2026-12-13" });
    const s = createStatsCounter({ getDb: () => db, now: clock.now });
    await s.load();
    const snap = s.snapshot();
    assert.strictEqual(snap.totalVisits, 120);
    assert.strictEqual(snap.todayVisits, 0);
  });
  await checkAsync("起動時読み込み: ドキュメントが無くても落ちない", async () => {
    const clock = makeClock(base);
    const { db } = fakeDb(null);
    const s = createStatsCounter({ getDb: () => db, now: clock.now });
    await s.load();
    const snap = s.snapshot();
    assert.strictEqual(snap.totalVisits, 0);
    assert.strictEqual(snap.todayVisits, 0);
  });
  await checkAsync("保存: 変化が無ければ書き込まない", async () => {
    const clock = makeClock(base);
    const { db, store } = fakeDb(null);
    const s = createStatsCounter({ getDb: () => db, now: clock.now });
    await s.load();
    const wrote = await s.save();
    assert.strictEqual(wrote, false);
    assert.strictEqual(store.writes.length, 0);
  });
  await checkAsync("保存: 訪問があれば1回書いて中身が合う", async () => {
    const clock = makeClock(base);
    const { db, store } = fakeDb({ totalVisits: 10, todayVisits: 3, date: "2026-12-14" });
    const s = createStatsCounter({ getDb: () => db, now: clock.now });
    await s.load();
    s.touch("visitor-aaa111", true);
    s.touch("visitor-bbb222", true);
    const wrote = await s.save();
    assert.strictEqual(wrote, true);
    assert.strictEqual(store.writes.length, 1);
    const w = store.writes[0];
    assert.strictEqual(w.data.totalVisits, 12);
    assert.strictEqual(w.data.todayVisits, 5);
    assert.strictEqual(w.data.date, "2026-12-14");
    assert.deepStrictEqual(w.opts, { merge: true });
    // 2回目は変化なしなので書かない
    const second = await s.save();
    assert.strictEqual(second, false);
    assert.strictEqual(store.writes.length, 1);
  });
  await checkAsync("保存: 失敗してもメモリの値は消えない（次の機会に再挑戦）", async () => {
    const clock = makeClock(base);
    const { db } = fakeDb(null);
    const failing = { collection: () => ({ doc: () => ({ get: async () => ({ exists: false, data: () => null }), set: async () => { throw new Error("boom"); } }) }) };
    const s = createStatsCounter({ getDb: () => failing, now: clock.now });
    await s.load();
    s.touch("visitor-aaa111", true);
    const ok = await s.save();
    assert.strictEqual(ok, false);
    assert.strictEqual(s.snapshot().totalVisits, 1);
    // 復旧したら（dbを差し替えられるよう getDb 経由）保存できる
    let current = failing;
    const s2 = createStatsCounter({ getDb: () => current, now: clock.now });
    await s2.load();
    s2.touch("visitor-aaa111", true);
    await s2.save();
    current = db;
    const retried = await s2.save(true);
    assert.strictEqual(retried, true);
  });

  await checkAsync("Firestore未設定（db=null）でも全機能が動く", async () => {
    const clock = makeClock(base);
    const s = createStatsCounter({ getDb: () => null, now: clock.now });
    assert.strictEqual(await s.load(), false);
    const r = s.touch("visitor-aaa111", true);
    assert.strictEqual(r.totalVisits, 1);
    assert.strictEqual(r.onlineCount, 1);
    assert.strictEqual(s.leave("visitor-aaa111").onlineCount, 0);
    assert.strictEqual(await s.save(), false);
    assert.strictEqual(s.snapshot().totalVisits, 1);
  });

  // ---- status ----
  check("status: 画面・監視用の値を返す", () => {
    const clock = makeClock(base);
    const s = createStatsCounter({ getDb: () => null, now: clock.now });
    s.touch("visitor-aaa111", true);
    const st = s.status();
    assert.strictEqual(st.totalVisits, 1);
    assert.strictEqual(st.todayVisits, 1);
    assert.strictEqual(st.onlineCount, 1);
    assert.strictEqual(st.date, "2026-12-14");
    assert.strictEqual(st.saves, 0);
  });

  console.log("");
  if (failures.length) {
    console.log(`❌ ${failures.length} 件失敗 / ${passed} 件成功`);
    for (const f of failures) console.log("  - " + f.name + ": " + (f.error && f.error.stack));
    process.exit(1);
  }
  console.log(`✅ すべて成功（${passed} 件）`);
})();
