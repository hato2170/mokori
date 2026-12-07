// リアルタイム・トレンドチャート (iTunes/Apple Music 公式RSS)
//
// 「🎵 J-POPトレンド」「🎤 HipHopトレンド」を、こちらで並べた固定リストではなく
// Apple Music (iTunes Store 日本) の実際のトップソングから作る。
//
//   J-POP        : https://itunes.apple.com/jp/rss/topsongs/limit=20/genre=27/json
//   HipHop/Rap   : https://itunes.apple.com/jp/rss/topsongs/limit=20/genre=18/json
//
// RSS には曲名・アーティスト・ジャケットしか無いので、trackId をまとめて
// lookup API に渡して duration(trackTimeMillis)・previewUrl・高解像度ジャケットを補う。
// 取得結果は1時間メモリに持つ（RSS側も1時間程度で更新される）。
// 学校iPad（i-フィルター）でも自ドメイン経由で取れるよう、取得は必ずサーバー側で行う。

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const CHARTS = {
  jpop: { rss: "https://itunes.apple.com/jp/rss/topsongs/limit=20/genre=27/json", label: "J-POP" },
  hiphop: { rss: "https://itunes.apple.com/jp/rss/topsongs/limit=20/genre=18/json", label: "HipHop/Rap" }
};

const TTL_MS = 60 * 60 * 1000;          // 1時間
const STALE_MS = 6 * 60 * 60 * 1000;    // 取得に失敗したときは6時間まで古いものでも使う
const cache = new Map();                // genre -> { at, tracks }

function upscaleArtwork(url) {
  return String(url || "").replace(/\/\d+x\d+bb\.(jpg|png|jpeg)$/i, "/600x600bb.$1");
}

async function jsonFetch(url, timeoutMs = 10000) {
  const r = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "application/json, text/plain, */*", "Accept-Language": "ja,en;q=0.8" },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!r.ok) throw new Error("HTTP " + r.status + " " + url.slice(0, 70));
  return r.json();
}

function arrayOf(v) {
  return Array.isArray(v) ? v : (v == null ? [] : [v]);
}

// RSS の entry から最低限の情報を取り出す
function parseEntries(feed) {
  const entries = arrayOf(feed && feed.entry);
  const out = [];
  for (const e of entries) {
    if (!e) continue;
    const id = String((e.id && e.id.attributes && e.id.attributes["im:id"]) || "").trim();
    if (!id) continue;
    const images = arrayOf(e["im:image"]).map(i => i && i.label).filter(Boolean);
    out.push({
      trackId: id,
      title: String((e["im:name"] && e["im:name"].label) || "").trim(),
      artist: String((e["im:artist"] && e["im:artist"].label) || "").trim(),
      album: String((e["im:collection"] && e["im:collection"]["im:name"] && e["im:collection"]["im:name"].label) || "").trim(),
      artwork: upscaleArtwork(images[images.length - 1] || "")
    });
  }
  return out;
}

// lookup で尺・試聴URL・高解像度ジャケットを補う（20件までまとめて1回）
async function enrich(entries) {
  const ids = entries.map(e => e.trackId).filter(Boolean);
  if (!ids.length) return entries;
  let results = [];
  try {
    const j = await jsonFetch("https://itunes.apple.com/lookup?id=" + ids.join(",") + "&country=jp", 12000);
    results = arrayOf(j && j.results);
  } catch (_) {
    results = [];
  }
  const byId = new Map();
  for (const r of results) {
    if (r && r.trackId) byId.set(String(r.trackId), r);
  }
  return entries.map(e => {
    const r = byId.get(e.trackId);
    if (!r) return { ...e, durationMs: 0, previewUrl: "" };
    return {
      trackId: e.trackId,
      title: String(r.trackName || e.title).trim(),
      artist: String(r.artistName || e.artist).trim(),
      album: String(r.collectionName || e.album).trim(),
      durationMs: Number(r.trackTimeMillis || 0) || 0,
      artwork: upscaleArtwork(r.artworkUrl100 || e.artwork),
      previewUrl: String(r.previewUrl || "")
    };
  });
}

async function fetchChart(genre) {
  const cfg = CHARTS[genre];
  if (!cfg) throw new Error("unknown genre");
  const j = await jsonFetch(cfg.rss, 12000);
  const entries = parseEntries(j && j.feed);
  if (!entries.length) throw new Error("empty chart");
  const full = await enrich(entries);
  // 曲名・アーティストが空のもの、同名重複は落とす
  const seen = new Set();
  const tracks = [];
  for (const t of full) {
    if (!t.title || !t.artist) continue;
    const key = (t.title + "|" + t.artist).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tracks.push({
      id: "tr-" + t.trackId,
      trackId: t.trackId,
      title: t.title,
      artist: t.artist,
      album: t.album,
      durationMs: t.durationMs,
      artwork: t.artwork,
      previewUrl: t.previewUrl
    });
  }
  return tracks;
}

/**
 * トレンドを返す（1時間キャッシュ）。
 * @param {string} genre "jpop" | "hiphop"
 * @returns {Promise<{ok:boolean, genre:string, label?:string, updatedAt?:number, cached?:boolean, tracks?:Array, why?:string}>}
 */
async function getTrends(genre) {
  const key = String(genre || "jpop").toLowerCase() === "hiphop" ? "hiphop" : "jpop";
  const hit = cache.get(key);
  const now = Date.now();
  if (hit && now - hit.at < TTL_MS) {
    return { ok: true, genre: key, label: CHARTS[key].label, updatedAt: hit.at, cached: true, tracks: hit.tracks };
  }
  try {
    const tracks = await fetchChart(key);
    cache.set(key, { at: now, tracks });
    return { ok: true, genre: key, label: CHARTS[key].label, updatedAt: now, cached: false, tracks };
  } catch (e) {
    // 取得に失敗しても、古すぎなければ前回のチャートを返す（画面を空にしない）
    if (hit && now - hit.at < STALE_MS) {
      return { ok: true, genre: key, label: CHARTS[key].label, updatedAt: hit.at, cached: true, stale: true, tracks: hit.tracks };
    }
    return { ok: false, genre: key, why: String((e && e.message) || e).slice(0, 150) };
  }
}

module.exports = { getTrends, CHARTS };
