"use strict";
/**
 * ☁️ D1フォールバック層（mokori）
 * ============================================================
 * Firestore（1日5万読み取り）が上限に達したとき（gRPC code 8 /
 * RESOURCE_EXHAUSTED）でも、アプリが止まらずに動き続けるための仕組み。
 *
 * しくみ
 *  1. 普段は Firestore に読み書きしつつ、書き込み・読み込みしたドキュメントを
 *     裏で Cloudflare D1（Worker: mokori-d1-mirror）へ複製する（二重保存）。
 *  2. クォータ枯渇・障害を検知したら「D1モード」に入り、Firestoreの代わりに
 *     D1 から読み、書き込みは Firestore（成功すれば）＋D1 の両方へ行う。
 *  3. Firestoreへ書けなかった分は D1 に「保留操作」として積み、Firestoreが
 *     回復したら順番に反映する（データを落とさない）。
 *  4. 3分ごとに Firestore の生存確認をして、回復していたら自動で通常運転に戻る。
 *
 * 認証（Firebase Auth）はそのまま。DB層だけを切り替える。
 */

const MAX_QUERY_LIMIT = 500;
const MIRROR_MIN_INTERVAL_MS = 10 * 60 * 1000; // 同じドキュメントを読み直しで何度も複製しない
const OVERSIZE_LIMIT = 900 * 1000; // D1の1行上限に収める（超える写真データ等は複製しない）

module.exports.create = function createD1Fallback({ rawDb, admin }) {
  const Timestamp = admin.firestore.Timestamp;
  const FieldValue = admin.firestore.FieldValue;
  const FieldValueClass = admin.firestore.FieldValue;

  const urlBase = String(process.env.D1_MIRROR_URL || "").replace(/\/+$/, "");
  const secret = String(process.env.D1_MIRROR_SECRET || "");
  const configured = Boolean(urlBase && secret);

  const state = {
    active: false,
    reason: "",
    since: 0,
    forcedUntil: 0,
    lastProbeAt: 0,
    lastProbeOkAt: 0,
    lastProbeError: "",
    lastFirestoreFailAt: 0,
    lastFirestoreOkAt: 0
  };

  const stats = {
    calls: 0,
    errors: 0,
    lastError: "",
    lastErrorAt: 0,
    mirroredDocs: 0,
    mirrorQueue: 0,
    d1Reads: 0,
    d1Writes: 0,
    pendingAdded: 0,
    pendingReplayed: 0,
    skippedOversize: 0,
    firestoreWritesSkipped: 0
  };

  // ------------------------------------------------------------
  // 値のエンコード / デコード（Timestamp・FieldValue を JSON 化する）
  // ------------------------------------------------------------
  function isTimestamp(v) {
    return Boolean(v) && typeof v === "object" && typeof v.toMillis === "function" && typeof v._seconds === "number";
  }
  function isFieldValue(v) {
    return fieldValueKind(v) !== null;
  }
  // firebase-admin 13 (@google-cloud/firestore 7) の FieldValue は
  // ServerTimestampTransform / ArrayUnionTransform ... という中身のないクラス。
  // 古い版では _methodName を持っていたので、両方に対応する。
  function fieldValueKind(v) {
    if (!v || typeof v !== "object") return null;
    let name = "";
    try {
      if (FieldValueClass && typeof FieldValueClass === "function" && v instanceof FieldValueClass) {
        name = String((v.constructor && v.constructor.name) || "");
      }
    } catch (_) {}
    if (!name) {
      const cn = String((v.constructor && v.constructor.name) || "");
      if (/Transform|FieldValue/.test(cn)) name = cn;
    }
    const method = typeof v._methodName === "string" ? v._methodName : "";
    if (!name && !method) return null;
    if (/serverTimestamp/i.test(method) || /ServerTimestamp/i.test(name)) return "serverTimestamp";
    if (/arrayUnion/i.test(method) || /ArrayUnion/i.test(name)) return "arrayUnion";
    if (/arrayRemove/i.test(method) || /ArrayRemove/i.test(name)) return "arrayRemove";
    if (/increment/i.test(method) || /Increment/i.test(name)) return "increment";
    if (/delete/i.test(method) || /Delete/i.test(name)) return "delete";
    return "unknown";
  }
  function fieldValueElements(v) {
    const raw = v._elements || v._operand || v.elements || v.operand;
    if (Array.isArray(raw)) return raw;
    if (raw === undefined || raw === null) return [];
    return [raw];
  }
  function encodeValue(v, depth = 0) {
    if (v === null || v === undefined) return null;
    if (depth > 12) return null;
    if (isTimestamp(v)) return { __ts: v.toMillis() };
    if (v instanceof Date) return { __ts: v.getTime() };
    if (isFieldValue(v)) {
      const kind = fieldValueKind(v);
      if (kind === "serverTimestamp") return { __ts: Date.now() };
      if (kind === "delete") return { __op: "delete" };
      if (kind === "arrayUnion" || kind === "arrayRemove") {
        return { __op: kind, values: fieldValueElements(v).map((x) => encodeValue(x, depth + 1)) };
      }
      if (kind === "increment") {
        const operands = fieldValueElements(v);
        return { __op: "increment", value: Number(operands[0] || 0) };
      }
      stats.unknownFieldValues = (stats.unknownFieldValues || 0) + 1;
      console.warn("[D1] 未対応のFieldValueを複製から除外しました");
      return { __op: "set", value: null };
    }
    if (typeof v === "bigint") return Number(v);
    if (Array.isArray(v)) return v.map((x) => encodeValue(x, depth + 1));
    if (typeof v === "object") {
      const out = {};
      for (const [k, val] of Object.entries(v)) out[k] = encodeValue(val, depth + 1);
      return out;
    }
    return v;
  }
  function decodeValue(v, depth = 0) {
    if (v === null || typeof v !== "object" || depth > 12) return v;
    if (Array.isArray(v)) return v.map((x) => decodeValue(x, depth + 1));
    if (typeof v.__ts === "number") {
      const sec = Math.floor(v.__ts / 1000);
      const nano = Math.round((v.__ts % 1000) * 1e6);
      try { return new Timestamp(sec, nano); } catch (_) { return { _seconds: sec, _nanoseconds: nano, toMillis: () => v.__ts, toDate: () => new Date(v.__ts) }; }
    }
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = decodeValue(val, depth + 1);
    return out;
  }
  function encodeDoc(data) {
    return encodeValue(data && typeof data === "object" ? data : {});
  }

  // set(..., {merge:true}) はFirestoreと同じく「入れ子のオブジェクトも統合」する
  function deepMerge(base, patch) {
    const out = base && typeof base === "object" && !Array.isArray(base) ? { ...base } : {};
    for (const [k, v] of Object.entries(patch || {})) {
      if (v && typeof v === "object" && !Array.isArray(v) && !("__ts" in v) && !("__op" in v) && out[k] && typeof out[k] === "object" && !Array.isArray(out[k])) {
        out[k] = deepMerge(out[k], v);
      } else {
        out[k] = v;
      }
    }
    return out;
  }
  function decodeDoc(data) {
    return decodeValue(data && typeof data === "object" ? data : {});
  }
  function patchToFirestore(patch) {
    // D1に積んだ保留操作（__op付き）をFirestoreのFieldValueへ戻す
    const out = {};
    for (const [k, v] of Object.entries(patch || {})) {
      if (v && typeof v === "object" && typeof v.__op === "string") {
        if (v.__op === "arrayUnion") out[k] = FieldValue.arrayUnion(...(v.values || []));
        else if (v.__op === "arrayRemove") out[k] = FieldValue.arrayRemove(...(v.values || []));
        else if (v.__op === "increment") out[k] = FieldValue.increment(Number(v.value || 0));
        else if (v.__op === "delete") out[k] = FieldValue.delete();
        else if (v.__op === "set") out[k] = decodeValue(v.value);
        else out[k] = decodeValue(v);
      } else if (v && typeof v === "object" && !Array.isArray(v)) {
        // ネストしたオブジェクト（readStatus など）はそのまま渡す
        const nested = {};
        let hasOp = false;
        for (const [k2, v2] of Object.entries(v)) {
          if (v2 && typeof v2 === "object" && typeof v2.__op === "string") hasOp = true;
          nested[k2] = decodeValue(v2);
        }
        out[k] = hasOp ? nested : decodeValue(v);
      } else {
        out[k] = decodeValue(v);
      }
    }
    return out;
  }

  // ------------------------------------------------------------
  // Worker 呼び出し
  // ------------------------------------------------------------
  async function call(path, body, opts = {}) {
    if (!configured) return null;
    const timeoutMs = opts.timeoutMs || 6000;
    stats.calls++;
    try {
      const res = await fetch(urlBase + path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + secret
        },
        body: JSON.stringify(body || {}),
        signal: AbortSignal.timeout(timeoutMs)
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json || json.ok === false) {
        throw new Error(`${path} HTTP ${res.status} ${(json && (json.error || json.message)) || ""}`.trim());
      }
      return json;
    } catch (e) {
      stats.errors++;
      stats.lastError = String((e && e.message) || e).slice(0, 200);
      stats.lastErrorAt = Date.now();
      if (!opts.silent) console.warn("[D1]", stats.lastError);
      return null;
    }
  }

  // 通常運転時の複製キューを全部送り切る（テストや終了時に使う）
  async function flushWrites() {
    try { await writeChain; } catch (_) {}
    if (readQueue.size) await flushReadQueue();
  }

  async function d1Get(collection, id) {
    const r = await call("/docs/get", { collection, id }, { silent: true });
    // Workerに届かない場合は「無い」ではなく「使えない」ので例外にする（呼び出し側がFirestoreへ戻る）
    if (!r) throw new Error("d1_unavailable");
    if (!r.doc || r.doc.deleted) return null;
    return { id: r.doc.id, data: decodeDoc(r.doc.data), updatedAt: r.doc.updatedAt };
  }

  async function d1Query(collection, { where = [], orderBy = null, limit = 100 } = {}) {
    const encodedWhere = [];
    for (const w of where) {
      let field = w.field;
      let value = w.value;
      if (isTimestamp(value) || value instanceof Date) {
        field = field + ".__ts";
        value = isTimestamp(value) ? value.toMillis() : value.getTime();
      } else {
        value = encodeValue(value);
      }
      if (Array.isArray(value)) value = value.map((v) => (v && v.__ts ? v.__ts : v));
      encodedWhere.push({ field, op: mapOp(w.op), value });
    }
    let encodedOrder = null;
    if (orderBy && orderBy.field) {
      encodedOrder = { field: orderBy.field, dir: orderBy.dir || "asc", cast: orderBy.cast || null };
    }
    const r = await call("/docs/query", {
      collection,
      where: encodedWhere,
      orderBy: encodedOrder,
      limit: Math.min(MAX_QUERY_LIMIT, Math.max(1, Number(limit) || 100))
    }, { silent: true });
    if (!r || !Array.isArray(r.docs)) throw new Error("d1_unavailable");
    stats.d1Reads++;
    return r.docs.map((d) => ({ id: d.id, data: decodeDoc(d.data) }));
  }

  function mapOp(op) {
    const s = String(op || "==");
    if (s === "==") return "eq";
    if (s === "!=") return "ne";
    if (s === "<") return "lt";
    if (s === "<=") return "lte";
    if (s === ">") return "gt";
    if (s === ">=") return "gte";
    if (s === "array-contains") return "arrayContains";
    if (s === "array-contains-any") return "arrayContainsAny";
    if (s === "in") return "in";
    if (s === "not-in") return "notIn";
    return "eq";
  }

  function splitPath(path) {
    const parts = String(path || "").split("/").filter(Boolean);
    if (parts.length < 2) return null;
    return { collection: parts.slice(0, -1).join("/"), id: parts[parts.length - 1] };
  }

  // 通常運転時のD1複製は「ユーザーの応答を待たせない」ように順番に流す
  let writeChain = Promise.resolve();
  let writeChainLen = 0;
  function queueWrite(fn) {
    if (writeChainLen > 300) {
      stats.mirrorDropped = (stats.mirrorDropped || 0) + 1;
      return;
    }
    writeChainLen++;
    writeChain = writeChain.then(() => fn()).catch(() => {}).finally(() => { writeChainLen--; });
  }

  async function d1Set(path, data, { merge = false, pending = true } = {}) {
    const p = splitPath(path);
    if (!p) return false;
    const encoded = encodeDoc(data);
    let text;
    try { text = JSON.stringify(encoded); } catch (_) { return false; }
    if (text.length > OVERSIZE_LIMIT) {
      stats.skippedOversize++;
      console.warn("[D1] skip oversize doc", path, text.length);
      return false;
    }
    let payload = encoded;
    if (merge) {
      const cur = await d1Get(p.collection, p.id);
      payload = deepMerge(cur ? cur.data : {}, encoded);
    }
    const r = await call("/docs/put", { docs: [{ collection: p.collection, id: p.id, data: payload }] }, { silent: true });
    if (!r) return false;
    stats.d1Writes++;
    if (pending) await d1PendingAdd([{ collection: p.collection, id: p.id, op: "set", data: payload }]);
    return true;
  }

  async function d1Patch(path, patch, { pending = true } = {}) {
    const p = splitPath(path);
    if (!p) return false;
    const encoded = encodeDoc(patch);
    const r = await call("/docs/patch", { collection: p.collection, id: p.id, patch: encoded }, { silent: true });
    if (!r) return false;
    stats.d1Writes++;
    if (pending) await d1PendingAdd([{ collection: p.collection, id: p.id, op: "patch", data: encoded }]);
    return true;
  }

  async function d1Delete(path, { pending = true } = {}) {
    const p = splitPath(path);
    if (!p) return false;
    const r = await call("/docs/delete", { collection: p.collection, id: p.id }, { silent: true });
    if (!r) return false;
    stats.d1Writes++;
    if (pending) await d1PendingAdd([{ collection: p.collection, id: p.id, op: "delete", data: {} }]);
    return true;
  }

  async function d1PendingAdd(ops) {
    if (!ops.length) return;
    const r = await call("/pending/add", { ops }, { silent: true });
    if (r) stats.pendingAdded += ops.length;
  }

  // ------------------------------------------------------------
  // 読み取りの「読みながら複製」（D1を新しいまま保つ）
  // ------------------------------------------------------------
  const recentlyMirrored = new Map(); // path -> 時刻
  const readQueue = new Map();        // path -> {data, at}
  let readFlushTimer = null;

  function queueMirror(path, data, at = Date.now()) {
    const key = path;
    const last = recentlyMirrored.get(key) || 0;
    if (at - last < MIRROR_MIN_INTERVAL_MS) return;
    if (recentlyMirrored.size > 6000) recentlyMirrored.clear();
    recentlyMirrored.set(key, at);
    const p = splitPath(path);
    if (!p) return;
    readQueue.set(key, { collection: p.collection, id: p.id, data: encodeDoc(data), at });
    stats.mirrorQueue = readQueue.size;
    if (!readFlushTimer) {
      readFlushTimer = setTimeout(() => { readFlushTimer = null; flushReadQueue(); }, 1500);
      if (readFlushTimer.unref) readFlushTimer.unref();
    }
  }

  async function flushReadQueue() {
    if (!configured || readQueue.size === 0) return;
    const entries = [...readQueue.values()].slice(0, 200);
    readQueue.clear();
    stats.mirrorQueue = 0;
    try { JSON.stringify(entries).length; } catch (_) { return; }
    const docs = entries.filter((e) => {
      try { return JSON.stringify(e.data).length <= OVERSIZE_LIMIT; } catch (_) { return false; }
    });
    if (!docs.length) return;
    const r = await call("/docs/put", { docs }, { silent: true });
    if (r) stats.mirroredDocs += docs.length;
  }

  // ------------------------------------------------------------
  // 状態の切り替え
  // ------------------------------------------------------------
  function activate(reason) {
    if (!configured) return;
    if (state.active) return;
    state.active = true;
    state.reason = String(reason || "unknown");
    state.since = Date.now();
    console.warn(`[D1] fallback ON (${state.reason}) — Firestore の代わりに D1 から読み書きします`);
  }
  function deactivate(reason) {
    if (!state.active) return;
    state.active = false;
    state.reason = "";
    console.log(`[D1] fallback OFF (${reason || "recovered"})`);
  }
  function isActive() {
    return configured && (state.active || Date.now() < state.forcedUntil);
  }
  function force(seconds) {
    const ms = Math.max(0, Number(seconds) || 0) * 1000;
    state.forcedUntil = Date.now() + ms;
    if (ms > 0) {
      state.reason = "forced";
      state.since = state.since || Date.now();
    } else {
      state.reason = state.active ? state.reason : "";
      state.since = state.active ? state.since : 0;
    }
    return status();
  }

  function status() {
    return {
      d1Configured: configured,
      d1FallbackActive: isActive(),
      d1FallbackReason: isActive() ? (state.reason || (Date.now() < state.forcedUntil ? "forced" : "")) : "",
      d1FallbackSince: state.since || 0,
      d1ForcedUntil: state.forcedUntil || 0,
      d1LastProbeOkAt: state.lastProbeOkAt || 0,
      d1LastProbeError: state.lastProbeError || "",
      d1Stats: { ...stats, mirrorQueue: readQueue.size }
    };
  }

  // ------------------------------------------------------------
  // Worker の状態（/health は GET）
  // ------------------------------------------------------------
  async function workerHealth() {
    if (!configured) return null;
    try {
      const res = await fetch(urlBase + "/health", {
        headers: { authorization: "Bearer " + secret },
        signal: AbortSignal.timeout(8000)
      });
      return await res.json().catch(() => null);
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e).slice(0, 200) };
    }
  }

  // ------------------------------------------------------------
  // Firestore の生存確認（本物の読み取りを1回だけ行う）
  // ------------------------------------------------------------
  let firestoreHealthy = null;
  async function probeFirestore() {
    state.lastProbeAt = Date.now();
    try {
      const snap = await rawDb.collection("settings").doc("global").get();
      firestoreHealthy = true;
      state.lastProbeOkAt = Date.now();
      state.lastProbeError = "";
      state.lastFirestoreOkAt = Date.now();
      return true;
    } catch (e) {
      firestoreHealthy = false;
      state.lastProbeError = String((e && e.message) || e).slice(0, 200);
      const kind = classify(e);
      if (kind === "quota") activate("quota");
      return false;
    }
  }

  function classify(error) {
    const msg = String((error && (error.message || error.details)) || error || "");
    const code = error && (typeof error.code !== "undefined" ? error.code : null);
    if (code === 8 || code === "resource-exhausted" || /RESOURCE_EXHAUSTED|Quota exceeded|quota/i.test(msg)) return "quota";
    return "other";
  }

  // ------------------------------------------------------------
  // 保留操作の反映（復旧後）
  // ------------------------------------------------------------
  async function flushPending(limitRounds = 6) {
    if (!configured) return { ok: false, replayed: 0 };
    let replayed = 0;
    for (let round = 0; round < limitRounds; round++) {
      const r = await call("/pending/list", { limit: 200 }, { silent: true });
      const ops = (r && Array.isArray(r.ops)) ? r.ops : [];
      if (!ops.length) break;
      const acked = [];
      for (const op of ops) {
        try {
          const ref = rawDb.collection(op.coll).doc(op.id);
          const data = op.data ? JSON.parse(op.data) : {};
          if (op.op === "set") {
            await ref.set(decodeDoc(data));
          } else if (op.op === "patch") {
            await ref.update(patchToFirestore(data));
          } else if (op.op === "delete") {
            await ref.delete();
          }
          acked.push(op.seq);
          replayed++;
        } catch (e) {
          // まだ書けない（クォータ等）ならここで止める
          if (classify(e) === "quota" || /not-found|NOT_FOUND/i.test(String(e && e.message))) {
            if (/not-found|NOT_FOUND/i.test(String(e && e.message))) { acked.push(op.seq); continue; }
            await call("/pending/ack", { seqs: acked }, { silent: true });
            return { ok: false, replayed, stopped: "firestore_unavailable" };
          }
          acked.push(op.seq);
        }
      }
      await call("/pending/ack", { seqs: acked }, { silent: true });
      stats.pendingReplayed += acked.length;
      if (ops.length < 200) break;
    }
    return { ok: true, replayed };
  }

  // ------------------------------------------------------------
  // 初期バックフィル／全体再同期（Firestore → D1）
  // ------------------------------------------------------------
  async function backfill({ collections = ["users", "usernames", "chats", "settings", "friendships", "friendRequests", "voom_posts", "game_rooms", "polls", "notes", "events", "albums", "friends"], messages = true, maxChats = 200, maxMessagesPerChat = 1000 } = {}) {
    if (!configured) return { ok: false, error: "D1_MIRROR_URL / D1_MIRROR_SECRET が未設定です" };
    const out = { ok: true, collections: {}, messages: 0, chats: 0, startedAt: Date.now() };

    async function pushDocs(collection, docs) {
      for (let i = 0; i < docs.length; i += 100) {
        const chunk = docs.slice(i, i + 100);
        const r = await call("/docs/put", { docs: chunk }, { silent: false, timeoutMs: 15000 });
        if (!r) throw new Error("D1への保存に失敗しました: " + collection);
      }
      recentlyMirrored.set(collection, Date.now());
    }

    for (const coll of collections) {
      try {
        const snap = await rawDb.collection(coll).limit(1000).get();
        const docs = [];
        snap.forEach((d) => {
          docs.push({ collection: coll, id: d.id, data: encodeDoc(d.data() || {}) });
        });
        await pushDocs(coll, docs);
        out.collections[coll] = docs.length;
        if (coll === "chats") {
          // チャットごとのメッセージ（サブコレクション）も複製する
          if (messages) {
            let chatCount = 0;
            for (const chatId of snap.docs.map((d) => d.id)) {
              if (chatCount >= maxChats) break;
              chatCount++;
              let msgs = [];
              try {
                const mSnap = await rawDb.collection("chats").doc(chatId).collection("messages")
                  .orderBy("createdAt", "desc").limit(maxMessagesPerChat).get();
                msgs = mSnap.docs.map((d) => ({ collection: `chats/${chatId}/messages`, id: d.id, data: encodeDoc(d.data() || {}) }));
              } catch (e) {
                out.warnings = out.warnings || [];
                out.warnings.push(`messages:${chatId}: ${String(e.message || e).slice(0, 120)}`);
              }
              if (msgs.length) await pushDocs(`chats/${chatId}/messages`, msgs);
              out.messages += msgs.length;
            }
          }
          // friendships / friends サブコレクション
          try {
            const fSnap = await rawDb.collection("friendships").limit(500).get();
            let fCount = 0;
            for (const fDoc of fSnap.docs) {
              const sub = await rawDb.collection("friendships").doc(fDoc.id).collection("friends").limit(500).get();
              const docs2 = sub.docs.map((d) => ({ collection: `friendships/${fDoc.id}/friends`, id: d.id, data: encodeDoc(d.data() || {}) }));
              if (docs2.length) await pushDocs(`friendships/${fDoc.id}/friends`, docs2);
              fCount += docs2.length;
            }
            out.collections["friendships/*/friends"] = fCount;
          } catch (e) {
            out.warnings = out.warnings || [];
            out.warnings.push("friendships: " + String(e.message || e).slice(0, 120));
          }
        }
      } catch (e) {
        out.ok = false;
        out.warnings = out.warnings || [];
        out.warnings.push(`${coll}: ${String(e.message || e).slice(0, 160)}`);
      }
    }
    out.finishedAt = Date.now();
    out.elapsedMs = out.finishedAt - out.startedAt;
    return out;
  }

  // ------------------------------------------------------------
  // Firestore 互換の読み取り専用スナップショット
  // ------------------------------------------------------------
  function makeSnapshot(collectionPath, id, data) {
    const ref = makeRef(collectionPath, id);
    return {
      exists: data !== undefined && data !== null,
      id,
      ref,
      data: () => (data === undefined ? undefined : data),
      get: (field) => (data ? data[field] : undefined),
      metadata: { fromCache: true }
    };
  }

  function makeRef(collectionPath, id) {
    const parts = String(collectionPath || "").split("/");
    const parent = { id: parts[parts.length - 1] || "", path: collectionPath };
    return {
      id,
      path: `${collectionPath}/${id}`,
      parent,
      get: () => docGetRaw(`${collectionPath}/${id}`),
      set: (data, opts) => docSetRaw(`${collectionPath}/${id}`, data, opts),
      update: (patch) => docUpdateRaw(`${collectionPath}/${id}`, patch),
      delete: () => docDeleteRaw(`${collectionPath}/${id}`),
      collection: (name) => collectionShim(`${collectionPath}/${id}/${name}`)
    };
  }

  function makeQuerySnapshot(collectionPath, docs) {
    const snapDocs = docs.map((d) => makeSnapshot(collectionPath, d.id, d.data));
    return {
      empty: snapDocs.length === 0,
      size: snapDocs.length,
      docs: snapDocs,
      forEach: (cb) => snapDocs.forEach(cb)
    };
  }

  // ------------------------------------------------------------
  // 実処理（D1 or Firestore）
  // ------------------------------------------------------------
  async function docGetRaw(path) {
    const p = splitPath(path);
    if (!p) return makeSnapshot("", "", null);
    if (isActive()) {
      try {
        const doc = await d1Get(p.collection, p.id);
        return makeSnapshot(p.collection, p.id, doc ? doc.data : null);
      } catch (e) {
        stats.errors++;
        stats.lastError = "d1 read: " + String(e.message || e);
        // D1が落ちているときは素直にFirestoreを試す
      }
    }
    try {
      const snap = await rawDb.collection(p.collection).doc(p.id).get();
      state.lastFirestoreOkAt = Date.now();
      if (snap.exists) queueMirror(snap.ref.path, snap.data() || {});
      return snap;
    } catch (e) {
      state.lastFirestoreFailAt = Date.now();
      if (classify(e) === "quota") {
        activate("quota");
        const doc = await d1Get(p.collection, p.id).catch(() => null);
        return makeSnapshot(p.collection, p.id, doc ? doc.data : null);
      }
      throw e;
    }
  }

  async function queryRaw(path, constraints) {
    const collectionPath = String(path || "");
    // d1Query は {where, orderBy, limit} の形を期待する（orderBy は先頭1つ）
    const d1Constraints = {
      where: constraints.where || [],
      orderBy: (constraints.orderBy && constraints.orderBy[0]) || null,
      limit: constraints.limit || 100
    };
    if (isActive()) {
      try {
        const docs = await d1Query(collectionPath, d1Constraints);
        return makeQuerySnapshot(collectionPath, docs);
      } catch (e) {
        stats.errors++;
        stats.lastError = "d1 query: " + String(e.message || e);
      }
    }
    try {
      let q = rawDb.collection(collectionPath);
      for (const w of constraints.where || []) q = q.where(w.field, w.op, w.value);
      for (const o of constraints.orderBy || []) q = q.orderBy(o.field, o.dir || "asc");
      if (constraints.limit) q = q.limit(constraints.limit);
      if (constraints.startAfter) q = q.startAfter(unwrap(constraints.startAfter));
      const snap = await q.get();
      state.lastFirestoreOkAt = Date.now();
      if (snap && snap.docs) {
        for (const d of snap.docs) queueMirror(d.ref ? d.ref.path : `${collectionPath}/${d.id}`, d.data() || {});
      }
      return snap;
    } catch (e) {
      state.lastFirestoreFailAt = Date.now();
      if (classify(e) === "quota") {
        activate("quota");
        const docs = await d1Query(collectionPath, d1Constraints).catch(() => []);
        return makeQuerySnapshot(collectionPath, docs);
      }
      throw e;
    }
  }

  async function docSetRaw(path, data, opts) {
    const p = splitPath(path);
    const merge = Boolean(opts && opts.merge);
    if (isActive()) {
      // 読みはD1。書きは両方（Firestoreが受け付ければ保留は積まない）
      let firestoreOk = false;
      try {
        await rawDb.collection(p.collection).doc(p.id).set(data, opts || {});
        firestoreOk = true;
        state.lastFirestoreOkAt = Date.now();
      } catch (e) {
        state.lastFirestoreFailAt = Date.now();
        stats.firestoreWritesSkipped++;
      }
      await d1Set(path, data, { merge, pending: !firestoreOk }).catch(() => {});
      recentlyMirrored.set(path, Date.now());
      return { writeTime: Timestamp.now(), reason: firestoreOk ? "ok" : "d1-only" };
    }
    const res = await rawDb.collection(p.collection).doc(p.id).set(data, opts || {});
    state.lastFirestoreOkAt = Date.now();
    queueWrite(() => d1Set(path, data, { merge, pending: false }));
    recentlyMirrored.set(path, Date.now());
    return res;
  }

  async function docUpdateRaw(path, patch) {
    const p = splitPath(path);
    if (isActive()) {
      let firestoreOk = false;
      try {
        await rawDb.collection(p.collection).doc(p.id).update(patch);
        firestoreOk = true;
        state.lastFirestoreOkAt = Date.now();
      } catch (e) {
        state.lastFirestoreFailAt = Date.now();
        stats.firestoreWritesSkipped++;
      }
      await d1Patch(path, patch, { pending: !firestoreOk }).catch(() => {});
      recentlyMirrored.set(path, Date.now());
      return { writeTime: Timestamp.now() };
    }
    const res = await rawDb.collection(p.collection).doc(p.id).update(patch);
    state.lastFirestoreOkAt = Date.now();
    queueWrite(() => d1Patch(path, patch, { pending: false }));
    recentlyMirrored.set(path, Date.now());
    return res;
  }

  async function docDeleteRaw(path) {
    const p = splitPath(path);
    if (isActive()) {
      let firestoreOk = false;
      try {
        await rawDb.collection(p.collection).doc(p.id).delete();
        firestoreOk = true;
      } catch (e) {
        stats.firestoreWritesSkipped++;
      }
      await d1Delete(path, { pending: !firestoreOk }).catch(() => {});
      return { writeTime: Timestamp.now() };
    }
    const res = await rawDb.collection(p.collection).doc(p.id).delete();
    queueWrite(() => d1Delete(path, { pending: false }));
    return res;
  }

  async function docAddRaw(path, data) {
    const p = splitPath(path);
    const id = generateId();
    await docSetRaw(`${path}/${id}`, data, {});
    return makeRef(path, id);
  }

  function generateId() {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let out = "";
    const bytes = require("crypto").randomBytes(20);
    for (let i = 0; i < 20; i++) out += chars[bytes[i] % chars.length];
    return out;
  }

  // ------------------------------------------------------------
  // Firestore 互換シム（collection / doc / query / batch / transaction）
  // ------------------------------------------------------------
  function unwrap(x) {
    return (x && x.__raw) ? x.__raw : x;
  }

  function collectionShim(collectionPath) {
    const shim = {
      __raw: rawDb.collection(collectionPath),
      id: collectionPath.split("/").pop(),
      path: collectionPath,
      doc: (id) => docShim(`${collectionPath}/${id}`, id, collectionPath),
      add: (data) => docAddRaw(collectionPath, data),
      get: () => queryRaw(collectionPath, {}),
      where: (field, op, value) => queryShim(collectionPath, { where: [{ field, op, value }] }),
      orderBy: (field, dir) => queryShim(collectionPath, { orderBy: [{ field, dir }] }),
      limit: (n) => queryShim(collectionPath, { limit: n }),
      count: () => rawDb.collection(collectionPath).count(),
      listDocuments: () => rawDb.collection(collectionPath).listDocuments(),
      parent: null
    };
    return shim;
  }

  function queryShim(collectionPath, base) {
    const constraints = {
      where: [...(base.where || [])],
      orderBy: [...(base.orderBy || [])],
      limit: base.limit || null,
      startAfter: base.startAfter || null
    };
    const q = {
      __constraints: constraints,
      where: (field, op, value) => queryShim(collectionPath, { ...constraints, where: [...constraints.where, { field, op, value }] }),
      orderBy: (field, dir) => queryShim(collectionPath, { ...constraints, orderBy: [...constraints.orderBy, { field, dir }] }),
      limit: (n) => queryShim(collectionPath, { ...constraints, limit: n }),
      startAfter: (v) => queryShim(collectionPath, { ...constraints, startAfter: v }),
      startAt: (v) => queryShim(collectionPath, { ...constraints, startAfter: v }),
      get: () => queryRaw(collectionPath, normalizeConstraints(constraints)),
      count: () => rawDb.collection(collectionPath).count()
    };
    return q;
  }

  function normalizeConstraints(c) {
    const out = { where: [], orderBy: [], limit: c.limit || null, startAfter: null };
    for (const w of c.where || []) out.where.push(w);
    for (const o of c.orderBy || []) out.orderBy.push({ field: o.field, dir: o.dir || "asc", cast: null });
    if (c.startAfter) {
      // startAfter は「その値より後ろ」= 並び順の続き。D1では比較条件に置き換える
      const anchor = c.startAfter;
      const orderField = (out.orderBy[0] && out.orderBy[0].field) || null;
      let value;
      if (anchor && typeof anchor.data === "function") {
        const data = anchor.data() || {};
        value = orderField ? data[orderField] : null;
      } else {
        value = anchor;
      }
      if (orderField && value !== undefined && value !== null) {
        const desc = (out.orderBy[0].dir || "asc") === "desc";
        out.where.push({ field: orderField, op: desc ? "<" : ">", value });
        out.startAfter = null;
        if (isTimestamp(value)) out.orderBy[0].cast = "ts";
      }
    }
    return out;
  }

  function docShim(path, id, collectionPath) {
    return {
      __raw: rawDb.collection(collectionPath).doc(id),
      id,
      path,
      parent: { id: collectionPath.split("/").pop(), path: collectionPath },
      get: () => docGetRaw(path),
      set: (data, opts) => docSetRaw(path, data, opts),
      update: (patch, ...rest) => docUpdateRaw(path, patch, ...rest),
      delete: () => docDeleteRaw(path),
      collection: (name) => collectionShim(`${path}/${name}`),
      isEqual: (other) => String(other && other.path) === String(path)
    };
  }

  function batchShim() {
    const raw = isActive() ? null : rawDb.batch();
    const ops = [];
    return {
      set: (ref, data, opts) => {
        ops.push({ type: "set", ref, data, opts });
        if (raw) raw.set(unwrap(ref), data, opts || {});
        return this;
      },
      update: (ref, patch) => {
        ops.push({ type: "update", ref, patch });
        if (raw) raw.update(unwrap(ref), patch);
        return this;
      },
      delete: (ref) => {
        ops.push({ type: "delete", ref });
        if (raw) raw.delete(unwrap(ref));
        return this;
      },
      commit: async () => {
        if (raw) {
          const res = await raw.commit();
          for (const op of ops) {
            const path = op.ref && (op.ref.path || (op.ref.__raw && op.ref.__raw.path));
            if (!path) continue;
            if (op.type === "set") await d1Set(path, op.data, { merge: Boolean(op.opts && op.opts.merge), pending: false }).catch(() => {});
            else if (op.type === "update") await d1Patch(path, op.patch, { pending: false }).catch(() => {});
            else await d1Delete(path, { pending: false }).catch(() => {});
            recentlyMirrored.set(path, Date.now());
          }
          return res;
        }
        // D1モード: 1件ずつ順に反映する（件数が少ないので十分）
        for (const op of ops) {
          const path = op.ref && (op.ref.path || (op.ref.__raw && op.ref.__raw.path));
          if (!path) continue;
          if (op.type === "set") await docSetRaw(path, op.data, op.opts || {});
          else if (op.type === "update") await docUpdateRaw(path, op.patch);
          else await docDeleteRaw(path);
        }
        return [];
      }
    };
  }

  function runTransactionShim(fn) {
    if (!isActive()) {
      return rawDb.runTransaction((tx) => fn({
        get: (ref) => tx.get(unwrap(ref)),
        set: (ref, data, opts) => tx.set(unwrap(ref), data, opts || {}),
        update: (ref, patch) => tx.update(unwrap(ref), patch),
        delete: (ref) => tx.delete(unwrap(ref))
      }));
    }
    // D1モードでは「順番に読んで書く」だけで近い動きにする（同時実行は滅多にない）
    const tx = {
      get: (ref) => docGetRaw(ref && ref.path ? ref.path : String(ref)),
      set: (ref, data, opts) => docSetRaw(ref && ref.path ? ref.path : String(ref), data, opts || {}),
      update: (ref, patch) => docUpdateRaw(ref && ref.path ? ref.path : String(ref), patch),
      delete: (ref) => docDeleteRaw(ref && ref.path ? ref.path : String(ref))
    };
    return Promise.resolve().then(() => fn(tx));
  }

  const dbShim = {
    collection: (path) => collectionShim(path),
    doc: (path) => {
      const p = splitPath(path);
      if (!p) return null;
      return docShim(path, p.id, p.collection);
    },
    batch: () => batchShim(),
    runTransaction: (fn) => runTransactionShim(fn),
    getAll: (...refs) => rawDb.getAll(...refs.map(unwrap)),
    settings: rawDb.settings ? rawDb.settings.bind(rawDb) : () => {},
    terminate: () => rawDb.terminate()
  };

  return {
    db: dbShim,
    rawDb,
    configured,
    isActive,
    activate,
    deactivate,
    force,
    status,
    workerHealth,
    probeFirestore,
    flushPending,
    backfill,
    stats,
    state,
    // テスト用（本番コードからは使わない）
    flushReadQueue,
    flushWrites,
    encodeDoc,
    decodeDoc,
    patchToFirestore
  };
};
