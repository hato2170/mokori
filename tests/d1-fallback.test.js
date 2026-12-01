"use strict";
/**
 * lib/d1-fallback.js の動作確認（ネットワーク不要）
 *   実行: node tests/d1-fallback.test.js
 *
 * ・Firestore（firebase-admin）と D1 Worker をメモリ上で再現して、
 *   「通常時はFirestore＋D1へ二重保存」「上限時はD1から読む」「復旧後に保留分を反映」
 *   が本当に動くかを確認する。
 */

const assert = require("assert");
const path = require("path");

// ------------------------------------------------------------
// firebase-admin のモック
// ------------------------------------------------------------
class FakeTimestamp {
  constructor(seconds = 0, nanoseconds = 0) {
    this._seconds = seconds;
    this._nanoseconds = nanoseconds;
  }
  toMillis() { return this._seconds * 1000 + Math.round(this._nanoseconds / 1e6); }
  toDate() { return new Date(this.toMillis()); }
  static now() { return new FakeTimestamp(Math.floor(Date.now() / 1000), 0); }
  static fromMillis(ms) { return new FakeTimestamp(Math.floor(ms / 1000), (ms % 1000) * 1e6); }
}
// firebase-admin 13 の FieldValue は「中身のない Transform クラス」なので、それを再現する
class ServerTimestampTransform {
  constructor() {}
  toString() { return "ServerTimestampTransform"; }
}
class ArrayUnionTransform {
  constructor(elements) { this.elements = elements; }
}
class ArrayRemoveTransform {
  constructor(elements) { this.elements = elements; }
}
class NumericIncrementTransform {
  constructor(operand) { this.operand = operand; }
}
class DeleteTransform {
  constructor() {}
}
const FieldValue = {
  serverTimestamp: () => new ServerTimestampTransform(),
  arrayUnion: (...values) => new ArrayUnionTransform(values),
  arrayRemove: (...values) => new ArrayRemoveTransform(values),
  increment: (n) => new NumericIncrementTransform(n),
  delete: () => new DeleteTransform()
};
const admin = { firestore: { Timestamp: FakeTimestamp, FieldValue } };

// ------------------------------------------------------------
// Firestore（rawDb）のモック
// ------------------------------------------------------------
function makeSnapshot(collectionPath, id, data) {
  const ref = { id, path: `${collectionPath}/${id}`, parent: { id: collectionPath.split("/").pop() } };
  return {
    exists: data !== undefined && data !== null,
    id,
    ref,
    data: () => (data === undefined ? undefined : data),
    get: (f) => (data ? data[f] : undefined)
  };
}

function makeRawDb() {
  const store = new Map(); // path -> data
  const db = {
    store,
    failWith: null,
    writes: 0,
    collection(collectionPath) {
      const coll = {
        path: collectionPath,
        doc(id) {
          const docPath = `${collectionPath}/${id}`;
          return {
            id,
            path: docPath,
            parent: { id: collectionPath.split("/").pop() },
            get: async () => {
              if (db.failWith) throw db.failWith;
              return makeSnapshot(collectionPath, id, store.get(docPath));
            },
            set: async (data, opts) => {
              if (db.failWith) throw db.failWith;
              db.writes++;
              if (opts && opts.merge) store.set(docPath, { ...(store.get(docPath) || {}), ...data });
              else store.set(docPath, { ...data });
              return { writeTime: FakeTimestamp.now() };
            },
            update: async (patch) => {
              if (db.failWith) throw db.failWith;
              db.writes++;
              const cur = { ...(store.get(docPath) || {}) };
              for (const [k, v] of Object.entries(patch)) {
                if (v instanceof ArrayUnionTransform) {
                  const prev = Array.isArray(cur[k]) ? cur[k] : [];
                  const add = v.elements || [];
                  cur[k] = prev.concat(add.filter((x) => !prev.includes(x)));
                } else if (v instanceof ServerTimestampTransform) {
                  cur[k] = FakeTimestamp.now();
                } else if (v instanceof NumericIncrementTransform) {
                  cur[k] = (Number(cur[k]) || 0) + Number(v.operand || 0);
                } else {
                  cur[k] = v;
                }
              }
              store.set(docPath, cur);
              return { writeTime: FakeTimestamp.now() };
            },
            delete: async () => {
              if (db.failWith) throw db.failWith;
              db.writes++;
              store.delete(docPath);
            },
            collection: (name) => db.collection(`${collectionPath}/${id}/${name}`)
          };
        },
        add: async (data) => {
          const id = "auto" + Math.random().toString(36).slice(2, 10);
          await coll.doc(id).set(data);
          return { id, path: `${collectionPath}/${id}` };
        },
        get: () => coll.query({}),
        where: (field, op, value) => coll.query({ where: [{ field, op, value }] }),
        orderBy: (field, dir) => coll.query({ orderBy: [{ field, dir }] }),
        limit: (n) => coll.query({ limit: n })
      };
      coll.query = (c) => ({
        where: (field, op, value) => coll.query({ ...c, where: [...(c.where || []), { field, op, value }] }),
        orderBy: (field, dir) => coll.query({ ...c, orderBy: [...(c.orderBy || []), { field, dir }] }),
        limit: (n) => coll.query({ ...c, limit: n }),
        startAfter: (v) => coll.query({ ...c, startAfter: v }),
        get: async () => {
          if (db.failWith) throw db.failWith;
          const prefix = collectionPath + "/";
          let rows = [];
          for (const [p, data] of store.entries()) {
            if (!p.startsWith(prefix)) continue;
            const rest = p.slice(prefix.length);
            if (rest.includes("/")) continue;
            rows.push({ id: rest, data });
          }
          for (const w of c.where || []) {
            rows = rows.filter((r) => {
              const v = r.data[w.field];
              if (w.op === "==") return v === w.value;
              if (w.op === "array-contains") return Array.isArray(v) && v.includes(w.value);
              if (w.op === ">") return v > w.value;
              if (w.op === "<") return v < w.value;
              return true;
            });
          }
          if (c.orderBy && c.orderBy.length) {
            const o = c.orderBy[0];
            rows.sort((a, b) => {
              const av = a.data[o.field];
              const bv = b.data[o.field];
              const am = av && av.toMillis ? av.toMillis() : av;
              const bm = bv && bv.toMillis ? bv.toMillis() : bv;
              if (am === bm) return 0;
              const r = am > bm ? 1 : -1;
              return (o.dir || "asc") === "desc" ? -r : r;
            });
          }
          if (c.limit) rows = rows.slice(0, c.limit);
          const docs = rows.map((r) => makeSnapshot(collectionPath, r.id, r.data));
          return { empty: docs.length === 0, size: docs.length, docs, forEach: (cb) => docs.forEach(cb) };
        }
      });
      return coll;
    },
    batch() {
      const ops = [];
      return {
        set(ref, data, opts) { ops.push({ type: "set", ref, data, opts }); return this; },
        update(ref, patch) { ops.push({ type: "update", ref, patch }); return this; },
        delete(ref) { ops.push({ type: "delete", ref }); return this; },
        async commit() {
          if (db.failWith) throw db.failWith;
          for (const op of ops) {
            const data = db.store.get(op.ref.path) || {};
            if (op.type === "set") db.store.set(op.ref.path, op.opts && op.opts.merge ? { ...data, ...op.data } : { ...op.data });
            else if (op.type === "update") db.store.set(op.ref.path, { ...data, ...op.patch });
            else db.store.delete(op.ref.path);
            db.writes++;
          }
          return [];
        }
      };
    },
    async runTransaction(fn) {
      if (db.failWith) throw db.failWith;
      const ops = [];
      const tx = {
        get: async (ref) => makeSnapshot("", ref.id, db.store.get(ref.path)),
        set: (ref, data) => { ops.push({ type: "set", ref, data }); },
        update: (ref, patch) => { ops.push({ type: "update", ref, patch }); },
        delete: (ref) => { ops.push({ type: "delete", ref }); }
      };
      const result = await fn(tx);
      for (const op of ops) {
        if (op.type === "set") db.store.set(op.ref.path, { ...op.data });
        else if (op.type === "update") db.store.set(op.ref.path, { ...(db.store.get(op.ref.path) || {}), ...op.patch });
        else db.store.delete(op.ref.path);
      }
      db.writes++;
      return result;
    },
    getAll: async () => []
  };
  return db;
}

// ------------------------------------------------------------
// D1 Worker のモック（work/d1mirror/worker.js と同じ振る舞いの簡易版）
// ------------------------------------------------------------
function makeWorker() {
  const docs = new Map(); // key -> {coll, id, data, deleted}
  const pending = [];
  const calls = [];
  const key = (coll, id) => coll + "|" + id;
  function json(obj, status = 200) {
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => obj
    };
  }
  async function fetchImpl(url, opts) {
    const p = String(url).replace(/^https?:\/\/[^/]+/, "");
    const body = opts && opts.body ? JSON.parse(opts.body) : {};
    calls.push({ path: p, body });
    if (p === "/docs/get") {
      const d = docs.get(key(body.collection, body.id));
      return json({ ok: true, doc: d ? { id: d.id, data: d.data, deleted: d.deleted } : null });
    }
    if (p === "/docs/put") {
      for (const d of body.docs) docs.set(key(d.collection, d.id), { coll: d.collection, id: d.id, data: d.data, deleted: false });
      return json({ ok: true, written: body.docs.length });
    }
    if (p === "/docs/patch") {
      const k = key(body.collection, body.id);
      const cur = docs.get(k) || { coll: body.collection, id: body.id, data: {}, deleted: false };
      const next = { ...cur.data };
      for (const [field, v] of Object.entries(body.patch || {})) {
        if (v && typeof v === "object" && v.__op === "arrayUnion") {
          const prev = Array.isArray(next[field]) ? next[field] : [];
          next[field] = prev.concat((v.values || []).filter((x) => !prev.includes(x)));
        } else {
          next[field] = v;
        }
      }
      docs.set(k, { coll: body.collection, id: body.id, data: next, deleted: false });
      return json({ ok: true, doc: { id: body.id, data: next } });
    }
    if (p === "/docs/delete") {
      const k = key(body.collection, body.id);
      const cur = docs.get(k) || { coll: body.collection, id: body.id };
      docs.set(k, { ...cur, data: {}, deleted: true });
      return json({ ok: true });
    }
    if (p === "/docs/query") {
      let rows = [...docs.values()].filter((d) => d.coll === body.collection && !d.deleted);
      for (const w of body.where || []) {
        rows = rows.filter((r) => {
          const v = r.data[w.field];
          if (w.op === "eq") return v === w.value;
          if (w.op === "arrayContains") return Array.isArray(v) && v.includes(w.value);
          if (w.op === "gt") return v > w.value;
          if (w.op === "lt") return v < w.value;
          return true;
        });
      }
      if (body.orderBy && body.orderBy.field) {
        const f = body.orderBy.field;
        rows.sort((a, b) => {
          let av = a.data[f];
          let bv = b.data[f];
          // Worker と同じく、{"__ts": ミリ秒} と素の数値の両方で並べる
          if (av && av.__ts !== undefined) av = av.__ts;
          if (bv && bv.__ts !== undefined) bv = bv.__ts;
          if (av === bv) return 0;
          const r = av > bv ? 1 : -1;
          return (body.orderBy.dir || "asc") === "desc" ? -r : r;
        });
      }
      rows = rows.slice(0, body.limit || 100);
      return json({ ok: true, docs: rows.map((r) => ({ id: r.id, data: r.data })) });
    }
    if (p === "/pending/add") {
      for (const op of body.ops) pending.push(op);
      return json({ ok: true, added: body.ops.length });
    }
    if (p === "/pending/list") {
      return json({ ok: true, ops: pending.map((op, i) => ({ seq: i + 1, coll: op.collection, id: op.id, op: op.op, data: JSON.stringify(op.data) })) });
    }
    if (p === "/pending/ack") {
      const seqs = new Set(body.seqs || []);
      for (let i = pending.length - 1; i >= 0; i--) if (seqs.has(i + 1)) pending.splice(i, 1);
      return json({ ok: true, acked: body.seqs.length });
    }
    if (p === "/health") return json({ ok: true, docs: docs.size });
    return json({ ok: false, error: "not_found" }, 404);
  }
  return { fetchImpl, docs, pending, calls };
}

// ------------------------------------------------------------
// テスト実行
// ------------------------------------------------------------
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fresh() {
  const worker = makeWorker();
  global.fetch = worker.fetchImpl;
  process.env.D1_MIRROR_URL = "https://mokori-d1-mirror.example.workers.dev";
  process.env.D1_MIRROR_SECRET = "test-secret";
  delete require.cache[require.resolve("../lib/d1-fallback")];
  const rawDb = makeRawDb();
  const d1 = require("../lib/d1-fallback").create({ rawDb, admin });
  return { d1, rawDb, worker };
}

test("通常時: Firestoreに書きつつD1にも同じ内容が複製される", async () => {
  const { d1, rawDb, worker } = fresh();
  await d1.db.collection("users").doc("u1").set({ username: "はると", createdAt: FakeTimestamp.fromMillis(1700000000000) });
  await sleep(30);
  assert.ok(rawDb.store.has("users/u1"), "Firestoreに保存される");
  const mirrored = worker.docs.get("users|u1");
  assert.ok(mirrored, "D1にも複製される");
  assert.strictEqual(mirrored.data.username, "はると");
  assert.strictEqual(mirrored.data.createdAt.__ts, 1700000000000, "Timestampはミリ秒で保存");
});

test("FieldValue（本物のTransformクラス）もサーバー時刻・配列追加として複製される", async () => {
  const { d1, rawDb, worker } = fresh();
  await d1.db.collection("chats").doc("c1").set({ createdAt: FieldValue.serverTimestamp(), readBy: ["a"] });
  await d1.flushReadQueue();
  const mirrored = worker.docs.get("chats|c1");
  assert.ok(mirrored, "D1に入る");
  assert.strictEqual(typeof mirrored.data.createdAt.__ts, "number", "serverTimestampはミリ秒で保存される（{}にならない）");
  await d1.db.collection("chats").doc("c1").update({ readBy: FieldValue.arrayUnion("b") });
  await d1.flushWrites();
  await d1.flushReadQueue();
  assert.deepStrictEqual(worker.docs.get("chats|c1").data.readBy, ["a", "b"], "arrayUnionもD1に反映される");
  assert.deepStrictEqual(rawDb.store.get("chats/c1").readBy, ["a", "b"], "Firestore側も同じ");
});

test("通常時: 読んだドキュメントもD1に写される（読みながら複製）", async () => {
  const { d1, rawDb, worker } = fresh();
  rawDb.store.set("users/u2", { username: "みく" });
  const snap = await d1.db.collection("users").doc("u2").get();
  assert.ok(snap.exists);
  await d1.flushReadQueue();
  const mirrored = worker.docs.get("users|u2");
  assert.ok(mirrored, "読んだだけのドキュメントもD1に入る");
  assert.strictEqual(mirrored.data.username, "みく");
});

test("クォータ枯渇(code 8)を検知したら自動でD1モードに入る", async () => {
  const { d1, rawDb } = fresh();
  const err = new Error("8 RESOURCE_EXHAUSTED: Quota exceeded.");
  err.code = 8;
  rawDb.failWith = err;
  await d1.db.collection("users").doc("u3").get().catch(() => {});
  assert.strictEqual(d1.isActive(), true, "D1モードが有効になる");
  assert.strictEqual(d1.status().d1FallbackReason, "quota");
});

test("D1モード: Firestoreが落ちていてもD1から読める", async () => {
  const { d1, rawDb, worker } = fresh();
  // 事前にD1へ入っている状態を作る（前日までに複製されたデータ）
  worker.docs.set("users|u4", { coll: "users", id: "u4", data: { username: "ゆう" }, deleted: false });
  worker.docs.set("chats|c1", { coll: "chats", id: "c1", data: { members: ["u4"], lastMessage: { text: "やあ" } }, deleted: false });
  rawDb.failWith = Object.assign(new Error("RESOURCE_EXHAUSTED"), { code: 8 });
  d1.force(60);

  const user = await d1.db.collection("users").doc("u4").get();
  assert.ok(user.exists, "D1から取得できる");
  assert.strictEqual(user.data().username, "ゆう");

  const chats = await d1.db.collection("chats").where("members", "array-contains", "u4").get();
  assert.strictEqual(chats.size, 1, "配列内一致の検索もD1で動く");
  assert.strictEqual(chats.docs[0].id, "c1");
});

test("D1モード: 書き込みはD1に入り、Firestoreに書けなかった分は保留→復旧時に反映", async () => {
  const { d1, rawDb, worker } = fresh();
  const err = Object.assign(new Error("RESOURCE_EXHAUSTED"), { code: 8 });
  rawDb.failWith = err;
  d1.force(60);

  await d1.db.collection("chats").doc("c9").set({ members: ["u9"], lastMessage: { text: "上限中の発言" } });
  assert.ok(worker.docs.get("chats|c9"), "D1には必ず入る");
  assert.ok(!rawDb.store.has("chats/c9"), "Firestoreにはまだ入っていない");
  assert.strictEqual(worker.pending.length, 1, "保留操作が1件積まれる");

  // 復旧
  rawDb.failWith = null;
  const result = await d1.flushPending();
  assert.strictEqual(result.ok, true);
  assert.ok(rawDb.store.has("chats/c9"), "復旧後にFirestoreへ反映される");
  assert.strictEqual(rawDb.store.get("chats/c9").lastMessage.text, "上限中の発言");
  assert.strictEqual(worker.pending.length, 0, "反映済みの保留は消える");
});

test("D1モード: arrayUnion（既読）もD1とFirestoreの両方に効く", async () => {
  const { d1, rawDb, worker } = fresh();
  rawDb.store.set("chats/c2/messages/m1", { readBy: ["a"] });
  worker.docs.set("chats/c2/messages|m1", { coll: "chats/c2/messages", id: "m1", data: { readBy: ["a"] }, deleted: false });
  d1.force(60);

  await d1.db.collection("chats").doc("c2").collection("messages").doc("m1").update({
    readBy: FieldValue.arrayUnion("b")
  });
  assert.deepStrictEqual(rawDb.store.get("chats/c2/messages/m1").readBy, ["a", "b"]);
  assert.deepStrictEqual(worker.docs.get("chats/c2/messages|m1").data.readBy, ["a", "b"]);
});

test("D1モード: メッセージは時刻の新しい順に取れる", async () => {
  const { d1, worker } = fresh();
  for (let i = 1; i <= 5; i++) {
    worker.docs.set(`chats|m${i}`, { coll: "chats", id: `m${i}`, data: { createdAt: { __ts: 1700000000000 + i * 1000 }, text: "m" + i }, deleted: false });
  }
  d1.force(60);
  const snap = await d1.db.collection("chats").orderBy("createdAt", "desc").limit(3).get();
  assert.strictEqual(snap.size, 3);
  assert.deepStrictEqual(snap.docs.map((d) => d.id), ["m5", "m4", "m3"]);
  assert.strictEqual(typeof snap.docs[0].data().createdAt.toMillis, "function", "Timestampとして取り出せる");
});

test("D1モード: batch / runTransaction も動く", async () => {
  const { d1, worker } = fresh();
  d1.force(60);
  const batch = d1.db.batch();
  batch.set(d1.db.collection("friendRequests").doc("r1"), { fromUid: "a", toUid: "b", status: "pending" });
  batch.update(d1.db.collection("friendRequests").doc("r1"), { status: "accepted" });
  await batch.commit();
  assert.strictEqual(worker.docs.get("friendRequests|r1").data.status, "accepted");

  const result = await d1.db.runTransaction(async (tx) => {
    const doc = await tx.get(d1.db.collection("friendRequests").doc("r1"));
    assert.ok(doc.exists);
    tx.set(d1.db.collection("friendships").doc("a").collection("friends").doc("b"), { uid: "b" });
    return "ok";
  });
  assert.strictEqual(result, "ok");
  assert.ok(worker.docs.get("friendships/a/friends|b"), "サブコレクションもD1に入る");
});

test("通常時に戻すとFirestoreから読む（force解除）", async () => {
  const { d1, rawDb, worker } = fresh();
  worker.docs.set("users|u5", { coll: "users", id: "u5", data: { username: "D1の古い名前" }, deleted: false });
  rawDb.store.set("users/u5", { username: "Firestoreの新しい名前" });
  d1.force(60);
  assert.strictEqual((await d1.db.collection("users").doc("u5").get()).data().username, "D1の古い名前");
  d1.force(0);
  d1.deactivate("manual");
  assert.strictEqual((await d1.db.collection("users").doc("u5").get()).data().username, "Firestoreの新しい名前");
});

test("上限に達した画面用の案内文（quota）が status に出る", async () => {
  const { d1 } = fresh();
  const err = Object.assign(new Error("RESOURCE_EXHAUSTED"), { code: 8 });
  d1.activate("quota");
  assert.strictEqual(d1.status().d1FallbackActive, true);
  assert.strictEqual(d1.status().d1Configured, true);
  assert.ok(d1.status().d1FallbackReason === "quota");
});

test("バックフィル: 既存データ（ユーザー・チャット・メッセージ）をD1へ一括複製する", async () => {
  const { d1, rawDb, worker } = fresh();
  rawDb.store.set("users/u1", { username: "はると" });
  rawDb.store.set("users/u2", { username: "みく" });
  rawDb.store.set("chats/all_members", { type: "group", members: ["u1", "u2"] });
  rawDb.store.set("chats/all_members/messages/m1", { text: "こんにちは", createdAt: FakeTimestamp.fromMillis(1700000005000) });
  const result = await d1.backfill({ messages: true });
  assert.strictEqual(result.ok, true, JSON.stringify(result.warnings || []));
  assert.strictEqual(result.collections.users, 2);
  assert.strictEqual(result.messages, 1);
  assert.ok(worker.docs.get("users|u1"));
  assert.ok(worker.docs.get("chats|all_members"));
  assert.ok(worker.docs.get("chats/all_members/messages|m1"));
});

test("D1のデータが壊れて応答しない時はFirestoreへ戻る（安全側）", async () => {
  const { d1, rawDb } = fresh();
  d1.force(60);
  global.fetch = async () => ({ ok: false, status: 500, json: async () => ({ ok: false, error: "boom" }) });
  rawDb.store.set("users/u6", { username: "Firestore側" });
  const snap = await d1.db.collection("users").doc("u6").get();
  assert.ok(snap.exists);
  assert.strictEqual(snap.data().username, "Firestore側");
});

// ------------------------------------------------------------
(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log("PASS  " + t.name);
    } catch (e) {
      failed++;
      console.log("FAIL  " + t.name);
      console.log("      " + (e && e.message));
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
