// フル尺音源リゾルバ (ちゅこミュージック / yaju&king ミュージック共用)
// 30秒のiTunesプレビューは最終フォールバックに回し、ここでフル尺(1曲まるごと)を探す。
//
// 取得ルート（2026-12 実測で生きていたもの）
//   1. Bilibili    : 検索API + playurl(DASH音声) → 自前で保存して Range 配信 ★本命
//                    データセンターIP(AWS/Render)からも検索・音声取得・206配信まで通る。
//                    日本の人気曲はファンアップロードのフル尺がほぼ揃っている。
//   2. SoundCloud  : 検索API + transcoding (progressive mp3 のみ。HLS は DRM で再生不可)
//   3. Audius      : 検索API + /stream (フル尺MP3をそのまま中継)
//   4. YouTube     : innertube で検索 → インスタンス(echostreamz等)の /latest_version 中継
//                    m4a(itag140) / 映像込みmp4(itag18) を自前の中継で Range 配信
//                    ※データセンターIPでは bot 判定でほぼ失敗するため「最後に短い予算だけ」
//   （Invidious の /api/v1/search・/api/v1/videos、googlevideo 直リンク、公開mp3変換APIは
//     データセンターIPでは全滅。詳細は下の「YouTube」節のコメント参照）
//
// 一致判定の方針（別曲・30秒クリップ・別バージョンを掴まないため）
//   - SoundCloud の policy=SNIP（試聴のみ）や 60秒未満は最初から除外
//   - 曲名の語が全部タイトルに無いものは除外
//   - 頼まれていない remix / sped up / live / cover / instrumental 等は除外
//   - 再生時間が分かっていれば大きく外れるものは除外
//   - 最後に「アーティスト名の裏付け」か「再生時間がほぼ一致(±4秒)」のどちらかを必須にする

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const os = require("os");

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const CACHE_DIR = path.join(os.tmpdir(), "chuko-music");
const MAX_FILE_BYTES = 90 * 1024 * 1024;
const MAX_CACHE_BYTES = 220 * 1024 * 1024;
const CLIENT_TTL_MS = 6 * 3600 * 1000;

let scClient = { id: "", at: 0 };
// client_id 探索を同時に何本も走らせないための共有Promise。
// 複数の曲を続けて叩いても探索は1回で済む。
let scClientPromise = null;
const inflight = new Map();

function norm(value) {
  return String(value || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\\(\\[（【「『].*?[\\)\\]）】」』]/g, " ")
    .replace(/\bfeat\.?\b|\bfeaturing\b|\bprod\.?\b|\bremix\b|\bver\.?\b|\bversion\b/g, " ")
    .replace(/[^0-9a-z\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+/g, " ")
    .trim();
}

function tokens(value) {
  return norm(value).split(" ").filter(t => t.length > 0);
}

// 検索クエリのバリエーション（括弧・feat.・余計な記号を落としてヒット率を上げる）
// 例: "STUTS - 夜を使いはたして (feat. PUNPEE)" → "STUTS 夜を使いはたして"
function queryVariants(want) {
  const clean = (s) => String(s || "")
    .replace(/[（(\[【][^）)\]】]*[）)\]】]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const artist = clean(want.artist);
  const title = clean(want.title);
  const titleNoFeat = String(want.title || "")
    .replace(/\s*[(（]?\s*(feat|ft)\.?\s+[^)）]*[)）]?\s*$/i, "")
    .trim();
  const artistNoFeat = String(want.artist || "")
    .replace(/\s*(feat|ft)\.?\s+.*$/i, "")
    .trim();
  const out = [
    [artist, title].filter(Boolean).join(" "),
    title,
    [title, artist].filter(Boolean).join(" "),
    titleNoFeat && titleNoFeat !== title ? [artist, titleNoFeat].filter(Boolean).join(" ") : "",
    artistNoFeat && artistNoFeat !== artist ? [artistNoFeat, title].filter(Boolean).join(" ") : ""
  ];
  return out.filter((q, i, a) => q && a.indexOf(q) === i);
}

// 頼まれていない別バージョンを示す語（タイトル側にのみ現れたら除外）
// カバー・歌ってみた・AI音声・ライブ・カラオケ・演奏だけ・ループ/耐久などを幅広く拾う。
// 「want（iTunesの曲名）側にも同じ語がある」場合は除外しない（例: 曲名自体が「歌うたいのバラッド」）。
const VARIANT_RE = new RegExp([
  // 別バージョン・再編集
  "remix", "re-?mix", "リミックス", "リアレンジ", "re-?arrange", "アレンジ", "arrange", "편곡",
  "sped\\s*up", "speed\\s*up", "slowed", "nightcore", "8d\\s*audio", "reverb", "リバーブ",
  "mashup", "マッシュアップ", "メドレー", "串烧", "메들리", "loop", "ループ", "1時間", "１時間", "耐久", "作業用",
  "8bit", "チップチューン", "ピッチ", "キー変更", "テンポ変更",
  // カバー・歌
  "\\bcover", "covered\\s*by", "カバー", "歌ってみた", "歌ってみ", "歌って", "歌う", "歌い方", "歌枠", "歌配信", "歌唱", "唱的", "唱见", "唱見",
  "弾いてみた", "弾き語り", "コピー演奏", "ものまね", "替え歌", "アカペラ", "a\\s*cappella", "清唱", "翻唱", "翻弹", "翻奏", "翻自", "重编", "重製", "改编", "改編",
  "踊ってみた", "踊って", "ダンス", "\\bdance\\b", "dance\\s*performance", "振付", "振り付け", "choreograph", "コレオ",
  "初音ミク", "ボカロ", "vocaloid", "utau", "voiceroid", "音声合成", "音mad", "\\bmad\\b", "鬼畜",
  // 演奏だけ・カラオケ
  "instrumental", "インスト", "\\binst\\b", "off\\s*vocal", "offvocal", "オフボーカル", "カラオケ", "karaoke", "ニコカラ", "ktv", "卡拉\\s*ok", "伴奏", "반주", "純音楽", "纯音乐", "純音樂",
  "piano", "ピアノ", "피아노", "钢琴", "吉他", "ギター", "ドラム", "ベース", "演奏", "オルガン", "リコーダー", "バイオリン", "ヴァイオリン", "チェロ", "サックス", "吹奏楽", "オーケストラ", "orchestra", "music\\s*box", "オルゴール", "簡譜", "简谱", "楽譜",
  // ライブ・現場
  "\\blive\\b", "ライブ", "現場", "现场", "演唱会", "演唱會", "直播", "音乐节", "音樂節", "フェス",
  "acoustic", "アコースティック", "bootleg", "\\bver\\b\\.?"
].join("|"), "gi");

// 再生時間が分からない時に「明らかに曲じゃない長さ」を弾く上限
const MAX_PLAUSIBLE_SEC = 900;

function variantMatches(text) {
  const out = [];
  const s = String(text || "").toLowerCase();
  let m;
  VARIANT_RE.lastIndex = 0;
  while ((m = VARIANT_RE.exec(s)) !== null) {
    out.push(m[0].toLowerCase().replace(/\s+/g, ""));
  }
  return out;
}

function hasUnrequestedVariant(trackTitle, wantTitle) {
  const wantText = String(wantTitle || "").toLowerCase();
  const words = variantMatches(trackTitle);
  if (!words.length) return false;
  return words.some(w => !wantText.replace(/\s+/g, "").includes(w));
}

function titleMatches(trackTitle, wantTitle) {
  const wantTokens = tokens(wantTitle);
  if (!wantTokens.length) return false;
  const hay = " " + tokens(trackTitle).join(" ") + " ";
  return wantTokens.every(t => hay.includes(" " + t + " "));
}

function durationTolerance(wantSec) {
  // 再アップロードでも数秒ずれることはあるので下限10秒、長い曲は4%まで許す
  return Math.max(10, Math.round(wantSec * 0.04));
}

async function jsonFetch(url, opts = {}, timeoutMs = 12000) {
  const r = await fetch(url, {
    headers: { "User-Agent": UA, "Accept": "application/json, text/plain, */*", "Accept-Language": "ja,en;q=0.8", ...(opts.headers || {}) },
    ...opts,
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!r.ok) throw new Error("HTTP " + r.status + " " + url.slice(0, 80));
  return r.json();
}

// ---------------- SoundCloud ----------------

async function discoverSoundcloudClientId() {
  const home = await fetch("https://soundcloud.com/", {
    headers: { "User-Agent": UA, "Accept": "text/html" },
    signal: AbortSignal.timeout(12000)
  });
  const html = await home.text();

  // 1) HTMLに直接埋まっていることがある（最速）
  const inline = html.match(/client_id\s*[:=]\s*["']([A-Za-z0-9]{32})["']/);
  if (inline) return inline[1];

  // 2) JSアセットは並列で取りに行き、見つかった最初のものを使う
  const scripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)]
    .map(m => m[1])
    .filter(u => u.includes("sndcdn.com/assets"))
    .slice(0, 10);

  const texts = await Promise.all(scripts.map(async (s) => {
    const u = s.startsWith("http") ? s : "https:" + s;
    try {
      const r = await fetch(u, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(8000) });
      return await r.text();
    } catch (_) {
      return "";
    }
  }));

  for (const t of texts) {
    const m = t.match(/client_id\s*[:=]\s*["']([A-Za-z0-9]{32})["']/);
    if (m) return m[1];
  }
  throw new Error("soundcloud client_id not found");
}

async function soundcloudClientId(force = false) {
  if (!force && scClient.id && Date.now() - scClient.at < CLIENT_TTL_MS) return scClient.id;
  if (scClientPromise) return scClientPromise;
  scClientPromise = discoverSoundcloudClientId()
    .then((id) => {
      scClient = { id, at: Date.now() };
      return id;
    })
    .finally(() => {
      scClientPromise = null;
    });
  return scClientPromise;
}

async function soundcloudSearch(query, limit = 15) {
  const cid = await soundcloudClientId();
  const j = await jsonFetch(`https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(query)}&client_id=${cid}&limit=${limit}&app_version=1700000000`);
  return j.collection || [];
}

async function soundcloudSearchMany(queries, limit = 15) {
  const lists = await Promise.all(queries.map(q => soundcloudSearch(q, limit).catch(() => [])));
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const t of list) {
      const id = String((t && t.id) || "");
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(t);
    }
  }
  return out;
}

// 一致してよい候補か（落とす理由を返す。null なら候補として残す）
function soundcloudRejectReason(track, want) {
  if (!track || !track.id) return "no id";
  if (track.streamable === false) return "not streamable";
  const policy = String(track.policy || "").toUpperCase();
  if (policy === "BLOCK") return "blocked";
  if (policy === "SNIP") return "snippet(30s)";      // SoundCloudの試聴のみ曲
  const durSec = Math.round((track.duration || 0) / 1000);
  if (!durSec || durSec < 60) return "too short";
  if (want.durationSec <= 0 && durSec > MAX_PLAUSIBLE_SEC) return "implausibly long";
  const title = String(track.title || "");
  if (!want.title) return "no want title";
  if (!titleMatches(title, want.title)) return "title mismatch";
  if (hasUnrequestedVariant(title, want.title)) return "other version";
  if (want.durationSec > 0) {
    const tol = durationTolerance(want.durationSec);
    if (Math.abs(durSec - want.durationSec) > tol) return "duration " + durSec + "s vs " + want.durationSec + "s";
  }
  const evidence = artistEvidence({
    title,
    extra: [
      (track.user && (track.user.username || track.user.full_name)) || "",
      track.label_name || "",
      track.genre || ""
    ].join(" "),
    wantArtist: want.artist
  });
  const nearDuration = want.durationSec > 0 && Math.abs(durSec - want.durationSec) <= durationTolerance(want.durationSec);
  // アーティスト名の裏付けが無くても、実尺がほぼ一致していれば同じ曲とみなす
  // （J-POPはアップローダー名が本名でないことが多く、以前の厳しすぎる条件で全曲30秒に落ちていた）
  // 別バージョン（remix/cover/live等）は上で除外済み。
  if (!evidence && !nearDuration) return "no artist/duration evidence";
  return null;
}

function distinctiveTitle(title) {
  const t = String(title || "").trim();
  if (!t) return false;
  if (/[^\x00-\x7F]/.test(t)) return true;          // 日本語・韓国語などは十分に特徴的
  return tokens(t).length >= 2 || t.replace(/\s+/g, "").length >= 10;
}

function artistEvidence({ title, extra, wantArtist }) {
  const wantArtistTokens = tokens(wantArtist);
  if (!wantArtistTokens.length) return true; // アーティスト不明ならタイトル一致だけで判断
  const hay = " " + tokens(title + " " + extra).join(" ") + " ";
  return wantArtistTokens.every(t => hay.includes(" " + t + " "));
}

function soundcloudScore(track, want) {
  let score = 0;
  const durSec = Math.round((track.duration || 0) / 1000);
  if (norm(track.title) === norm(want.title)) score += 3;
  const evidence = artistEvidence({
    title: String(track.title || ""),
    extra: [
      (track.user && (track.user.username || track.user.full_name)) || "",
      track.label_name || ""
    ].join(" "),
    wantArtist: want.artist
  });
  if (evidence && tokens(want.artist).length) score += 3;
  if (want.durationSec > 0) {
    const diff = Math.abs(durSec - want.durationSec);
    if (diff <= 4) score += 2;
    else if (diff <= 10) score += 1;
  }
  if (track.user && track.user.verified) score += 1;
  return score;
}

function pickBest(candidates, want, scoreFn, rejectFn) {
  let best = null;
  let rejected = 0;
  for (const t of candidates) {
    const why = rejectFn(t, want);
    if (why) { rejected++; continue; }
    const score = scoreFn(t, want);
    if (!best || score > best.score) best = { track: t, score };
  }
  return { best, rejected, total: candidates.length };
}

async function soundcloudPick(want) {
  const q1 = [want.artist, want.title].filter(Boolean).join(" ").trim();
  const q2 = [want.title, want.artist].filter(Boolean).join(" ").trim();
  const q3 = [want.artist, want.title].filter(Boolean).join(" - ");
  const q4 = want.title || "";

  const first = await soundcloudSearchMany([q1, q2, want.title].filter((q, i, a) => q && a.indexOf(q) === i));
  let pass = pickBest(first, want, soundcloudScore, soundcloudRejectReason);

  if (!pass.best) {
    const second = await soundcloudSearchMany([q3, q4].filter((q, i, a) => q && a.indexOf(q) === i));
    const more = pickBest(second, want, soundcloudScore, soundcloudRejectReason);
    if (more.best) pass = { best: more.best, rejected: pass.rejected + more.rejected, total: pass.total + more.total };
    else pass.total += more.total, pass.rejected += more.rejected;
  }

  // ここまで残った候補は「曲名一致 + アーティスト裏付け or 再生時間一致」を満たしている。
  // 点は候補同士の並べ替え用なので、下限は低めでよい。
  if (!pass.best || pass.best.score < 3) {
    return { track: null, total: pass.total, rejected: pass.rejected };
  }
  return { track: pass.best.track, total: pass.total, rejected: pass.rejected, score: pass.best.score };
}

async function soundcloudMedia(trackId) {
  const cid = await soundcloudClientId();
  const track = await jsonFetch(`https://api-v2.soundcloud.com/tracks/${trackId}?client_id=${cid}`);
  const trs = (track.media && track.media.transcodings) || [];
  if (!trs.length) throw new Error("no transcodings");

  // SoundCloudのHLS（aac_160k等）は cbc/ctr-encrypted-hls ＝ DRM暗号化されており、
  // 連結してもブラウザは「音源形式エラー(4)」で再生できない。素のprogressive（mp3）だけを使う。
  const progressive = trs.find(t => t.format && t.format.protocol === "progressive");
  if (!progressive) throw new Error("soundcloud: DRM暗号化ストリームのみ（再生不可）");
  const chosen = progressive;
  const protocol = (chosen.format && chosen.format.protocol) || "hls";
  const u = chosen.url + (chosen.url.includes("?") ? "&" : "?") + "client_id=" + cid;
  const media = await jsonFetch(u);
  if (!media.url) throw new Error("no media url");
  return {
    protocol,
    mediaUrl: media.url,
    durationSec: Math.round((track.duration || 0) / 1000),
    title: track.title
  };
}

async function downloadDirect(url, destPath) {
  const r = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(45000) });
  if (!r.ok) throw new Error("stream HTTP " + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX_FILE_BYTES) throw new Error("too large");
  if (buf.length < 10000) throw new Error("too small");
  await fsp.mkdir(CACHE_DIR, { recursive: true });
  await fsp.writeFile(destPath + ".part", buf);
  await fsp.rename(destPath + ".part", destPath);
  return { size: buf.length };
}

async function downloadHls(mediaUrl, destPath) {
  const plRes = await fetch(mediaUrl, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15000) });
  if (!plRes.ok) throw new Error("playlist HTTP " + plRes.status);
  const playlist = await plRes.text();
  const base = mediaUrl.slice(0, mediaUrl.lastIndexOf("/") + 1);
  const resolve = (u) => (u.startsWith("http") ? u : base + u);
  const lines = playlist.split(/\r?\n/).map(l => l.trim()).filter(Boolean);

  let initUrl = "";
  const segments = [];
  for (const line of lines) {
    if (line.startsWith("#EXT-X-MAP")) {
      const m = line.match(/URI="([^"]+)"/);
      if (m) initUrl = resolve(m[1]);
    } else if (!line.startsWith("#")) {
      segments.push(resolve(line));
    }
  }
  if (!segments.length) throw new Error("playlist has no segments");

  await fsp.mkdir(CACHE_DIR, { recursive: true });
  const tmp = destPath + ".part";
  const out = fs.createWriteStream(tmp);
  let total = 0;
  const writeBuf = (buf) => new Promise((res, rej) => {
    if (!out.write(buf)) out.once("drain", res);
    else res();
  });
  const fetched = async (u) => {
    const r = await fetch(u, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error("segment HTTP " + r.status);
    return Buffer.from(await r.arrayBuffer());
  };

  try {
    if (initUrl) {
      const buf = await fetched(initUrl);
      total += buf.length;
      await writeBuf(buf);
    }
    const CONC = 4;
    for (let i = 0; i < segments.length; i += CONC) {
      const chunk = segments.slice(i, i + CONC);
      const bufs = await Promise.all(chunk.map(fetched));
      for (const buf of bufs) {
        total += buf.length;
        if (total > MAX_FILE_BYTES) throw new Error("too large");
        await writeBuf(buf);
      }
    }
  } finally {
    await new Promise(r => out.end(r));
  }
  await fsp.rename(tmp, destPath);
  return { size: total, segments: segments.length };
}

async function soundcloudFile(trackId) {
  const key = "sc-" + trackId;
  for (const ext of [".m4a", ".mp3"]) {
    const dest = path.join(CACHE_DIR, key + ext);
    try {
      const st = await fsp.stat(dest);
      if (st.size > 0) {
        fsp.utimes(dest, new Date(), new Date()).catch(() => {});
        return { path: dest, size: st.size, cached: true };
      }
    } catch (_) {}
  }
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    const media = await soundcloudMedia(trackId);
    const dest = path.join(CACHE_DIR, key + (media.protocol === "progressive" ? ".mp3" : ".m4a"));
    const info = media.protocol === "progressive"
      ? await downloadDirect(media.mediaUrl, dest)
      : await downloadHls(media.mediaUrl, dest);
    await trimCache();
    return { path: dest, size: info.size, durationSec: media.durationSec, cached: false };
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

async function trimCache() {
  try {
    const names = await fsp.readdir(CACHE_DIR);
    const files = [];
    for (const n of names) {
      if (!n.endsWith(".m4a") && !n.endsWith(".mp3")) continue;
      const p = path.join(CACHE_DIR, n);
      const st = await fsp.stat(p);
      files.push({ p, size: st.size, at: st.atimeMs });
    }
    files.sort((a, b) => a.at - b.at);
    let total = files.reduce((s, f) => s + f.size, 0);
    for (const f of files) {
      if (total <= MAX_CACHE_BYTES) break;
      await fsp.unlink(f.p).catch(() => {});
      total -= f.size;
    }
  } catch (_) {}
}

// ---------------- YouTube ----------------
//
// 2026-12 実測（データセンターIP = Render / 自宅回線の両方で確認）:
//   - Invidious の /api/v1/search と /api/v1/videos はほぼ全滅。
//     api を有効にしているインスタンスが1つしか残っておらず、そこも 403。
//     （mokori01 の Tube が「真っ白/無音」になるのと同じ原因）
//   - 生きているのは「インスタンス自身の中継」= /latest_version?id=&itag=140&local=true。
//     echostreamz.com は itag140（m4a 128kbps）を 206 audio/mp4 で返し、
//     先頭・中間・末尾すべて Range で取れる＝曲の最後までシークできることを確認。
//   - 検索は YouTube の innertube（youtubei/v1/search）を直に叩く。検索は PO Token 不要
//     （動画情報が要る /player とは別）なので、データセンターIPでも通る。
//   - /player を直に叩くと "Sign in to confirm you're not a bot"（LOGIN_REQUIRED）。
//     googlevideo の直リンクも同じ理由で 403 になるため使わない。
//
// よって取得は「innertubeで検索 → インスタンスの /latest_version 中継」の2段。
// インスタンスが落ちても曲ごとに次の候補動画へ回れるよう、候補は最大3本試す。
const YT_HOSTS = [
  "echostreamz.com",
  "yt.chocolatemoo53.com",
  "invidious.f5.si",
  "inv.nadeko.net",
  "yewtu.be",
  "invidious.tiekoetter.com",
  "invidious.nerdvpn.de",
  "iv.melmac.space"
];
let ytWorkingHost = "";
function ytHostOrder() {
  return ytWorkingHost
    ? [ytWorkingHost, ...YT_HOSTS.filter(h => h !== ytWorkingHost)]
    : [...YT_HOSTS];
}
const ytSearchCache = new Map();
const ytAudioCache = new Map();
// 解決結果の使い回し（同じ曲を何度も鳴らすたびに取得元を叩くとBilibiliの412に当たるため）
const resolveCache = new Map();

// ---- 検索 (innertube) ----

// youtubei の clientVersion は放置すると弾かれるので、トップページから拾えたら使う。
const YT_CLIENT_VERSION_FALLBACK = "2.20241202.01.00";
let ytClientVersionCache = { value: "", at: 0 };

async function ytClientVersion() {
  if (ytClientVersionCache.value && Date.now() - ytClientVersionCache.at < 6 * 3600 * 1000) {
    return ytClientVersionCache.value;
  }
  try {
    const r = await fetch("https://www.youtube.com/", {
      headers: { "User-Agent": UA, "Accept-Language": "ja,en;q=0.8" },
      signal: AbortSignal.timeout(8000)
    });
    const html = await r.text();
    const m = html.match(/"INNERTUBE_CLIENT_VERSION":"([0-9.]+)"/) || html.match(/"clientVersion":"([0-9.]+)"/);
    if (m && m[1]) {
      ytClientVersionCache = { value: m[1], at: Date.now() };
      return m[1];
    }
  } catch (_) {}
  return YT_CLIENT_VERSION_FALLBACK;
}

function parseLengthText(text) {
  const m = /^(\d+):(\d{1,2})(?::(\d{1,2}))?$/.exec(String(text || "").trim());
  if (!m) return 0;
  return m[3]
    ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
    : Number(m[1]) * 60 + Number(m[2]);
}

// youtubei/v1/search の応答から動画一覧を取り出す（順番は検索結果の順）。
function collectVideoRenderers(root) {
  const out = [];
  const seen = new Set();
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== "object") continue;
    if (Array.isArray(cur)) {
      // 配列は後ろから積んで元の順を保つ
      for (let i = cur.length - 1; i >= 0; i--) stack.push(cur[i]);
      continue;
    }
    const v = cur.videoRenderer;
    if (v && v.videoId && !seen.has(v.videoId)) {
      seen.add(v.videoId);
      const title = v.title && Array.isArray(v.title.runs)
        ? v.title.runs.map(x => x.text || "").join("")
        : "";
      const author = v.ownerText && v.ownerText.runs && v.ownerText.runs[0]
        ? String(v.ownerText.runs[0].text || "")
        : "";
      out.push({
        videoId: v.videoId,
        title,
        author,
        lengthSeconds: parseLengthText(v.lengthText && v.lengthText.simpleText)
      });
    }
    const keys = Object.keys(cur);
    for (let i = keys.length - 1; i >= 0; i--) {
      const child = cur[keys[i]];
      if (child && typeof child === "object") stack.push(child);
    }
  }
  return out;
}

async function ytInnertubeSearch(query, timeoutMs = 9000) {
  const clientVersion = await ytClientVersion();
  const r = await fetch("https://www.youtube.com/youtubei/v1/search?prettyPrint=false", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": UA,
      "Accept": "*/*",
      "Accept-Language": "ja,en;q=0.8",
      "Origin": "https://www.youtube.com",
      "Referer": "https://www.youtube.com/"
    },
    body: JSON.stringify({
      context: { client: { clientName: "WEB", clientVersion, hl: "ja", gl: "JP" } },
      query
    }),
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!r.ok) throw new Error("innertube search HTTP " + r.status);
  const j = await r.json();
  return collectVideoRenderers(j);
}

// 旧ルート（Invidious の検索API）。ほぼ死んでいるが、復活したとき用に残す。
async function ytInvidiousSearch(query, timeoutMs = 8000) {
  for (const host of ytHostOrder()) {
    try {
      const j = await jsonFetch(`https://${host}/api/v1/search?q=${encodeURIComponent(query)}&type=video`, {}, timeoutMs);
      const list = (Array.isArray(j) ? j : [])
        .filter(v => v && v.videoId)
        .map(v => ({
          videoId: v.videoId,
          title: v.title || "",
          author: v.author || "",
          lengthSeconds: Number(v.lengthSeconds || 0)
        }));
      if (list.length) return list;
    } catch (_) {}
  }
  return [];
}

async function ytSearch(query) {
  const key = norm(query);
  const hit = ytSearchCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.list;
  let list = [];
  try {
    list = await ytInnertubeSearch(query);
  } catch (_) {
    list = [];
  }
  if (!list.length) list = await ytInvidiousSearch(query).catch(() => []);
  if (list.length) {
    ytSearchCache.set(key, { at: Date.now(), list });
    if (ytSearchCache.size > 200) ytSearchCache.delete(ytSearchCache.keys().next().value);
  }
  return list;
}

function ytRejectReason(v, want) {
  if (!v || !v.videoId) return "no id";
  const len = v.lengthSeconds || 0;
  if (!len || len < 60) return "too short";
  if (!want.title) return "no want title";
  if (!titleMatches(v.title, want.title)) return "title mismatch";
  const full = v.title + " " + v.author;
  if (hasUnrequestedVariant(full, want.title)) return "other version";
  // 本人のチャンネル（アーティスト名がチャンネル名に入っている）なら、
  // 公式MVはアルバム版より尺が長いことがあるので尺の縛りを緩める
  const channelMatch = tokens(want.artist).length > 0 && artistEvidence({ title: "", extra: v.author, wantArtist: want.artist });
  // タイトル自体にアーティスト名が入っているアップロード（公式MV・高音質版など）は、
  // アルバム版と尺が大きく違うことがあるので許容幅を広げる
  const artistInTitle = tokens(want.artist).length > 0 && artistEvidence({ title: v.title, extra: "", wantArtist: want.artist });
  if (want.durationSec > 0) {
    const tol = (channelMatch || artistInTitle)
      ? Math.max(30, Math.round(want.durationSec * 0.25))
      : Math.max(8, Math.round(want.durationSec * 0.03));
    if (Math.abs(len - want.durationSec) > tol) return "duration " + len;
  } else if (len > MAX_PLAUSIBLE_SEC) return "implausibly long";
  const evidence = artistEvidence({ title: v.title, extra: v.author, wantArtist: want.artist });
  const nearDuration = want.durationSec > 0 && Math.abs(len - want.durationSec) <= 3;
  if (!evidence && !nearDuration) return "no artist/duration evidence";
  return null;
}

function ytScore(v, want) {
  let score = 0;
  if (norm(v.title) === norm(want.title)) score += 3;
  if (artistEvidence({ title: v.title, extra: v.author, wantArtist: want.artist }) && tokens(want.artist).length) score += 3;
  // 本人・公式チャンネル（アーティスト名がチャンネル名そのもの）を最優先に。
  // 画面側のYouTube再生では「公式MV/公式音源」を掴むほうが広告・画質の面でも良い。
  const authorMatch = tokens(want.artist).length > 0 && artistEvidence({ title: "", extra: v.author, wantArtist: want.artist });
  if (authorMatch) score += 4;
  if (want.durationSec > 0) {
    const diff = Math.abs((v.lengthSeconds || 0) - want.durationSec);
    if (diff <= 3) score += 3;
    else if (diff <= 8) score += 2;
    else if (diff <= 25) score += 1;
  }
  if (/official\s*audio|topic|official\s*(music\s*)?video|公式/i.test(v.title)) score += 2;
  if (/lyrics|歌詞/i.test(v.title)) score -= 1;
  // 10分越えの耐久・DJ MIXは曲そのものではないので後ろへ
  if ((v.lengthSeconds || 0) > MAX_PLAUSIBLE_SEC) score -= 2;
  return score;
}

async function ytPick(want) {
  const queries = [
    [want.artist, want.title].filter(Boolean).join(" "),
    [want.title, want.artist].filter(Boolean).join(" "),
    [want.title, want.artist, "audio"].filter(Boolean).join(" ")
  ].filter((q, i, a) => q && a.indexOf(q) === i);
  let all = [];
  const seen = new Set();
  for (const q of queries) {
    if (all.length >= 20) break;
    const list = await ytSearch(q);
    for (const v of list) {
      if (seen.has(v.videoId)) continue;
      seen.add(v.videoId);
      all.push(v);
    }
  }
  // 採点順に並べて上位から音声が取れるものを探す（該当動画が
  // インスタンス側で "Video unavailable" を返すこともあるため）
  const kept = [];
  for (const t of all) {
    if (ytRejectReason(t, want)) continue;
    kept.push({ track: t, score: ytScore(t, want) });
  }
  kept.sort((a, b) => b.score - a.score);
  return { best: kept[0] ? kept[0].track : null, candidates: kept.slice(0, 4), total: all.length, rejected: all.length - kept.length };
}

// ---- 音声ストリーム（インスタンスの /latest_version 中継） ----

// itag140 = m4a(AAC)音源のみ / itag18 = 映像込みmp4（音声も入っている・最後の砦）
const YT_AUDIO_ITAGS = ["140", "18"];

async function ytProbeStream(host, videoId, itag, timeoutMs = 7000) {
  // local=true でインスタンス自身の中継URLを返させる（googlevideo直リンクは PO Token 必須で 403）。
  const instUrl = `https://${host}/latest_version?id=${encodeURIComponent(videoId)}&itag=${itag}&local=true`;
  const headers = {
    "User-Agent": UA,
    "Referer": "https://www.youtube.com/",
    "Accept-Language": "ja,en;q=0.8",
    Range: "bytes=0-4095"
  };
  const r = await fetch(instUrl, { redirect: "follow", headers, signal: AbortSignal.timeout(timeoutMs) });
  if (r.status !== 200 && r.status !== 206) return null;
  const ct = String(r.headers.get("content-type") || "").toLowerCase();
  if (!/audio\/|video\/mp4/.test(ct)) return null;
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 12) return null;
  const brand = buf.subarray(4, 8).toString("latin1");
  if (!brand.includes("ftyp")) return null;
  const cr = /\/\s*(\d+)\s*$/.exec(String(r.headers.get("content-range") || ""));
  const total = cr ? parseInt(cr[1], 10) : 0;
  const mediaUrl = r.url || instUrl;

  // 先頭が取れても後半が 403 になる動画があるので、末尾も1回だけ確かめる。
  // （そのまま渡すと曲の途中で止まる）
  if (total > 0) {
    try {
      const tail = await fetch(mediaUrl, {
        headers: { ...headers, Range: `bytes=${Math.max(0, total - 2048)}-` },
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!tail.ok) return null;
      await tail.arrayBuffer().catch(() => {});
    } catch (_) {
      return null;
    }
  }
  return { url: mediaUrl, host, itag, total, contentType: ct };
}

async function ytAudioUrl(videoId) {
  const key = String(videoId || "").trim();
  if (!key) return null;
  const cached = ytAudioCache.get(key);
  if (cached && cached.exp > Date.now()) return cached;

  // インスタンスは1本ずつ順番に待つと遅い（1本7秒×6ホスト）。
  // 先頭3本・次の3本の2バッチで並列に試し、取れた時点で返す。
  const hosts = ytHostOrder().slice(0, 6);
  const batches = [hosts.slice(0, 3), hosts.slice(3, 6)];
  for (const batch of batches) {
    if (!batch.length) continue;
    const results = await Promise.all(batch.map(async (host) => {
      for (const itag of YT_AUDIO_ITAGS) {
        try {
          const got = await ytProbeStream(host, key, itag, 7000);
          if (got) return got;
        } catch (_) {}
      }
      return null;
    }));
    const win = results.find(Boolean);
    if (win) {
      ytWorkingHost = win.host;
      // itag140 は 128kbps(CBR) なので、実バイト数から曲の長さを見積もれる
      // （検索結果の尺が取れなかったときの表示用）
      const secFromBytes = win.itag === "140" && win.total > 0 ? Math.round(win.total / 16000) : 0;
      const out = { ...win, title: "", lengthSeconds: secFromBytes, exp: Date.now() + 25 * 60 * 1000 };
      ytAudioCache.set(key, out);
      if (ytAudioCache.size > 80) ytAudioCache.delete(ytAudioCache.keys().next().value);
      return out;
    }
  }
  return null;
}

// ---------------- Audius ----------------

const AUDIUS_HOSTS = ["https://discoveryprovider.audius.co", "https://discoveryprovider2.audius.co", "https://discoveryprovider3.audius.co"];

async function audiusSearch(query, limit = 12) {
  let lastErr = null;
  for (const host of AUDIUS_HOSTS) {
    try {
      const j = await jsonFetch(`${host}/v1/tracks/search?query=${encodeURIComponent(query)}&app_name=chukoMusic&limit=${limit}`, {}, 10000);
      return j.data || [];
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("audius unavailable");
}

function audiusRejectReason(track, want) {
  if (!track || !track.id) return "no id";
  if (track.is_delete) return "deleted";
  if (track.is_streamable === false) return "not streamable";
  const durSec = track.duration || 0;
  if (!durSec || durSec < 60) return "too short";
  if (want.durationSec <= 0 && durSec > MAX_PLAUSIBLE_SEC) return "implausibly long";
  if (!want.title) return "no want title";
  if (!titleMatches(track.title, want.title)) return "title mismatch";
  if (hasUnrequestedVariant(String(track.title || ""), want.title)) return "other version";
  if (want.durationSec > 0 && Math.abs(durSec - want.durationSec) > durationTolerance(want.durationSec)) return "duration";
  const evidence = artistEvidence({
    title: String(track.title || ""),
    extra: (track.user && (track.user.name || track.user.handle)) || "",
    wantArtist: want.artist
  });
  const nearDuration = want.durationSec > 0 && Math.abs(durSec - want.durationSec) <= durationTolerance(want.durationSec);
  // アーティスト名の裏付けが無くても、実尺がほぼ一致していれば同じ曲とみなす
  // （J-POPはアップローダー名が本名でないことが多く、以前の厳しすぎる条件で全曲30秒に落ちていた）
  // 別バージョン（remix/cover/live等）は上で除外済み。
  if (!evidence && !nearDuration) return "no artist/duration evidence";
  return null;
}


function audiusScore(track, want) {
  let score = 0;
  const durSec = track.duration || 0;
  if (norm(track.title) === norm(want.title)) score += 3;
  const evidence = artistEvidence({
    title: String(track.title || ""),
    extra: (track.user && (track.user.name || track.user.handle)) || "",
    wantArtist: want.artist
  });
  if (evidence && tokens(want.artist).length) score += 3;
  if (want.durationSec > 0) {
    const diff = Math.abs(durSec - want.durationSec);
    if (diff <= 4) score += 2;
    else if (diff <= 10) score += 1;
  }
  return score;
}

async function audiusPick(want) {
  const queries = [
    [want.artist, want.title].filter(Boolean).join(" "),
    [want.title, want.artist].filter(Boolean).join(" ")
  ].filter((q, i, a) => q && a.indexOf(q) === i);
  let candidates = [];
  try {
    const lists = await Promise.all(queries.map(q => audiusSearch(q).catch(() => [])));
    const seen = new Set();
    for (const list of lists) {
      for (const t of list) {
        const id = String((t && t.id) || "");
        if (!id || seen.has(id)) continue;
        seen.add(id);
        candidates.push(t);
      }
    }
  } catch (_) {
    return { track: null, total: 0, rejected: 0 };
  }
  const pass = pickBest(candidates, want, audiusScore, audiusRejectReason);
  if (!pass.best || pass.best.score < 3) return { track: null, total: pass.total, rejected: pass.rejected };
  return { track: pass.best.track, total: pass.total, rejected: pass.rejected, score: pass.best.score };
}

function audiusStreamUrl(trackId) {
  return `https://discoveryprovider.audius.co/v1/tracks/${encodeURIComponent(trackId)}/stream?app_name=chukoMusic`;
}

// ---------------- Bilibili ----------------
//
// 2026-12 実測（AWSオレゴンのデータセンターIP = Renderと同系統で確認）:
//   - api.bilibili.com の検索は Cookie(buvid3) 付きなら 200 でJSONが返る（無しだと稀に 412）。
//   - x/player/playurl?fnval=16 で DASH 音声（audio/mp4 64k/132k/330kbps）のURLが取れる。
//   - そのURLは Referer + User-Agent + Origin を付ければ Range(206) で全文取得できる。
//     （ヘッダ無しだと 403。URL自体は数時間で失効するので、実体はキャッシュに保存する）
//   - 日本の人気曲は公式MV・高音質アップロードが揃っていて、曲の尺もほぼ一致する。

const BILI_HEADERS = {
  "User-Agent": UA,
  "Referer": "https://www.bilibili.com/",
  "Origin": "https://www.bilibili.com",
  "Accept": "*/*",
  "Accept-Language": "ja,en;q=0.8"
};

let biliCookie = { value: "", at: 0 };
// 412（リスクコントロール）が続く間はBilibiliを短時間スキップしてKugou等へ回す
let biliBlockedUntil = 0;

async function bilibiliCookie(force = false) {
  if (!force && biliCookie.value && Date.now() - biliCookie.at < 6 * 3600 * 1000) return biliCookie.value;
  try {
    const r = await fetch("https://www.bilibili.com/", {
      headers: { "User-Agent": UA, "Accept": "text/html,application/xhtml+xml" },
      redirect: "follow",
      signal: AbortSignal.timeout(8000)
    });
    const raw = typeof r.headers.getSetCookie === "function"
      ? r.headers.getSetCookie()
      : [r.headers.get("set-cookie") || ""];
    const parts = [];
    for (const c of raw) {
      const first = String(c || "").split(";")[0];
      if (/^(buvid3|b_nut)=/.test(first)) parts.push(first);
    }
    if (parts.length) biliCookie = { value: parts.join("; "), at: Date.now() };
  } catch (_) {}
  return biliCookie.value;
}

function biliUnescape(text) {
  return String(text || "")
    .replace(/<[^>]*>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function biliDurationSec(text) {
  // Bilibili は "4:22" / "121:3"（分:秒・秒は0詰めなし）で返す
  const m = /^(\d+):(\d{1,2})(?::(\d{1,2}))?$/.exec(String(text || "").trim());
  if (!m) return 0;
  return m[3]
    ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
    : Number(m[1]) * 60 + Number(m[2]);
}

async function biliJson(url, timeoutMs = 8000) {
  const cookie = await bilibiliCookie();
  const r = await fetch(url, {
    headers: { ...BILI_HEADERS, "Accept": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (r.status === 412) {
    // リスクコントロール。Cookieを取り直して1回だけやり直す（呼び出し側）
    biliCookie = { value: "", at: 0 };
    biliBlockedUntil = Date.now() + 90 * 1000;
    throw new Error("bilibili 412");
  }
  if (!r.ok) throw new Error("bilibili HTTP " + r.status);
  return r.json();
}

async function biliSearch(query, timeoutMs = 7000) {
  if (Date.now() < biliBlockedUntil) throw new Error("bilibili cooldown");
  const url = `https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(query)}&page=1`;
  let j = null;
  try {
    j = await biliJson(url, timeoutMs);
  } catch (e) {
    // 412（リスクコントロール）は Cookie を取り直せば通ることが多いので1回だけやり直す
    if (/412/.test(String((e && e.message) || ""))) {
      await bilibiliCookie(true);
      j = await biliJson(url, timeoutMs);
    } else {
      throw e;
    }
  }
  const list = (j && j.data && j.data.result) || [];
  const out = [];
  for (const v of list) {
    if (!v || !v.bvid) continue;
    out.push({
      bvid: v.bvid,
      title: biliUnescape(v.title),
      author: String(v.author || ""),
      durationSec: biliDurationSec(v.duration),
      play: Number(v.play || 0),
      pubdate: Number(v.pubdate || 0),
      pic: String(v.pic || "").replace(/^\/\//, "https://")
    });
  }
  return out;
}

// 頼まれていない別バージョン・曲じゃないもの（中国語タイトルの語も見る）
const BILI_BAD_RE = new RegExp([
  // カバー・歌・演奏
  "翻唱", "翻弹", "翻奏", "\\bcover", "\\bcovered", "カバー", "歌ってみた", "歌ってみ", "歌って", "歌い方", "歌枠", "歌配信", "唱的", "唱见", "唱見", "清唱", "合唱", "弹唱", "弾いて", "弾き語り", "演奏", "ピアノ", "钢琴", "純音楽", "纯音乐", "純音樂", "ギター", "吉他", "楽器", "乐器", "オルゴール",
  // カラオケ・伴奏
  "伴奏", "カラオケ", "karaoke", "\\bktv\\b", "卡拉\\s*ok", "\\binstrumental\\b", "インスト", "off\\s*vocal", "offvocal", "ニコカラ", "原曲歌手", "ガイドメロディ", "반주",
  // ライブ・現場・配信
  "\\blive\\b", "ライブ", "現場", "现场", "演唱会", "演唱會", "直播", "录播", "録画", "フェス", "音乐节", "音樂節",
  // 解説・教材・編集もの
  "谱", "譜", "教學", "教学", "教程", "教会", "教你", "学会", "讲解", "解析", "讲座", "解说", "科普", "鬼畜", "混剪", "剪辑", "舞蹈", "翻跳", "\\bmmd\\b", "音mad",
  // 長時間・メドレー・作業用
  "メドレー", "串烧", "合集", "歌单", "歌單", "精选", "推薦", "推荐", "作业用", "作業用", "\\basmr\\b", "ラジオ", "电台", "广播剧", "游戏", "实况", "光遇", "双排键", "简谱", "五线谱", "耐久", "1時間", "１時間", "loop", "ループ"
].join("|"), "i");

// アーティスト名の裏付け（簡体字/繁体字のヨレを許す）
// 例: 米津玄師 ↔ 米津玄师、安室奈美恵 ↔ 安室奈美惠
function artistEvidenceLoose({ title, extra, wantArtist }) {
  if (artistEvidence({ title, extra, wantArtist })) return true;
  const artistChars = [...new Set(tokens(wantArtist).join("").split(""))].filter(ch => /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(ch));
  if (artistChars.length < 3) return false;
  const hay = String(title || "") + " " + String(extra || "");
  const hit = artistChars.filter(ch => hay.includes(ch)).length;
  return hit / artistChars.length >= 0.6;
}

function biliRejectReason(v, want, relaxed = false) {
  if (!v || !v.bvid) return "no id";
  const dur = v.durationSec || 0;
  if (!dur || dur < 60) return "too short";
  if (dur > 900) return "implausibly long";
  if (!want.title) return "no want title";
  const full = v.title + " " + v.author;
  if (BILI_BAD_RE.test(v.title)) return "other version";
  if (!titleMatches(v.title, want.title)) return "title mismatch";
  // タイトルに「歌曲の別バージョン」を示す語があれば除外。
  // 投稿者名は、タイトルが公式MV・公式音源を名乗っているときは見ない
  // （「オススメ歌ってみた集」のようなチャンネル名でも、中身は公式MVのことがある）。
  if (hasUnrequestedVariant(v.title, want.title)) return "other version";
  const officialTitle = /official|公式|原曲|完整|官方|mv|music\s*video|hi-?res|无损|無損/i.test(v.title);
  if (!officialTitle && hasUnrequestedVariant(full, want.title)) return "other version";

  // アーティスト名の裏付けがあるか。中国語のアップロードはアーティスト名が
  // 簡体字（安室奈美惠など）で一致しないことが多いので、尺や漢字の重なりで補う。
  const evidence = artistEvidenceLoose({ title: v.title, extra: v.author, wantArtist: want.artist });
  const jpTitle = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(want.title);
  // 英字だけの曲名（Mind, Bad Boy など）は同名の別アーティスト曲が大量にあるので、
  // アーティストの裏付けが取れないものは拾わない（別の曲を鳴らすほうが不快）。
  // ただし2語以上の曲名で実尺が±3秒以内なら、まず同じ録音とみなしてよい
  // （例: "Mom & Dad" のようなコラボ曲のアップロードはアップローダー名からアーティストが分からない）
  if (!evidence && !jpTitle) {
    const tight = want.durationSec > 0 && Math.abs(dur - want.durationSec) <= 3;
    if (!(tight && tokens(want.title).length >= 2)) return "no artist evidence";
  }
  // 日本語タイトルの曲でも、アーティスト名の裏付けが全く無いものは
  // カバー・別アーティストの同名曲（例: 「ナツノセ」蝉時雨）のことが多い。
  // 尺が±5秒以内で一致しているときだけ拾う。
  if (!evidence && jpTitle && want.durationSec > 0 && Math.abs(dur - want.durationSec) > 5) {
    return "no artist evidence (duration off)";
  }
  // アーティストの裏付けが無いのに再生数も極端に少ない動画は、
  // カバーや別の曲であることが多いので拾わない（0〜数十回のアップロード）。
  // ただし他に候補が無いとき（relaxed）は拾う。
  if (!relaxed && !evidence && v.play < 500) return "low views (unverified)";
  if (want.durationSec > 0) {
    const diff = Math.abs(dur - want.durationSec);
    // 本家のMVはアルバム版より尺が長いことがある（イントロ・アウトロ）ので、
    // 「公式・MV・完整版」表記 + アーティスト名の裏付けがあるものだけ±30秒（最大12%）まで許す。
    // それ以外は±15秒。20秒以上ズレるものは大きく減点して、カバーに負けないようにする。
    const officialHint = /official|公式|原曲|完整|官方|mv|music\s*video|hi-?res|无损|無損|flac/i.test(v.title);
    const maxDiff = (officialHint && evidence) ? Math.max(30, Math.round(want.durationSec * 0.12)) : 15;
    if (diff > maxDiff) return "duration " + dur + "s vs " + want.durationSec + "s";
    // 原曲より10秒以上短いものはカバー・別編集の可能性が高い
    if (dur < want.durationSec - 12) return "shorter " + dur + "s";
  }
  return null;
}

function biliScore(v, want) {
  let score = 0;
  const t = norm(v.title), wt = norm(want.title);
  if (wt && t === wt) score += 2;
  else if (wt && t.includes(wt)) score += 1;
  // タイトルにアーティスト名が入っている（Official MV・公式アップロードなど）
  const evidence = artistEvidence({ title: v.title, extra: v.author, wantArtist: want.artist });
  if (evidence && tokens(want.artist).length) score += 4;
  // 投稿者名がアーティスト本人（または公式チャンネル）
  if (tokens(want.artist).length && artistEvidenceLoose({ title: "", extra: v.author, wantArtist: want.artist })) score += 2;
  // 公式表記（MV・Official・原曲・完整版）
  if (/official|公式|原曲|完整|官方|music\s*video|\bmv\b/i.test(v.title)) score += 2;
  // 尺の一致度（本家判定の主力）
  if (want.durationSec > 0) {
    const diff = Math.abs((v.durationSec || 0) - want.durationSec);
    if (diff <= 5) score += 6;
    else if (diff <= 10) score += 3;
    else if (diff <= 20) score += 1;
    else score -= 5;
  }
  // 再生数（本家・公式MVほど伸びている。極端に少ないのはカバーの可能性）
  if (v.play >= 500000) score += 2;
  else if (v.play >= 100000) score += 1;
  else if (v.play < 2000) score -= 2;
  if (/字幕|中字|中日|翻译|翻譯|歌詞|歌词/i.test(v.title)) score += 0;
  return score;
}

// 動画の音声ストリームURL（DASHの音声のみ・最高ビットレート）を取る
// probe=false のときは実アクセスせずにURLだけ返す（ダウンロード側で使う）
async function biliAudio(bvid, probe = true) {
  const pl = await biliJson(`https://api.bilibili.com/x/player/pagelist?bvid=${encodeURIComponent(bvid)}`, 7000);
  const cid = pl && pl.data && pl.data[0] && pl.data[0].cid;
  if (!cid) throw new Error("bilibili: no cid");
  const j = await biliJson(`https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${cid}&fnval=16&fnver=0&fourk=1`, 8000);
  const data = (j && j.data) || {};
  const auds = (data.dash && data.dash.audio) || [];
  let contentType = "audio/mp4";
  const urls = [];
  if (auds.length) {
    const best = auds.reduce((a, b) => ((b.bandwidth || 0) > (a.bandwidth || 0) ? b : a));
    contentType = best.mimeType || "audio/mp4";
    for (const u of [best.baseUrl, best.base_url].filter(Boolean)) {
      if (!urls.includes(u)) urls.push(u);
    }
    for (const u of (best.backupUrl || best.backup_url || [])) {
      if (u && !urls.includes(u)) urls.push(u);
    }
  } else if (data.durl && data.durl[0] && data.durl[0].url) {
    // DASHが無い動画は従来のmp4（音声込み）で代用
    urls.push(data.durl[0].url);
    contentType = "video/mp4";
  }
  if (!urls.length) throw new Error("bilibili: no audio stream");
  if (!probe) return { cid, url: urls[0], urls, contentType, total: 0 };

  // 実際にRangeで取れるか（ヘッダ無しだと403になるので、ここで確かめてから返す）。
  // CDNは同じURLへの連続アクセスを時々403で弾くので、backupUrlも順に試す。
  let lastErr = "";
  for (const url of urls) {
    try {
      const r = await fetch(url, {
        headers: { ...BILI_HEADERS, Range: "bytes=0-4095" },
        signal: AbortSignal.timeout(8000)
      });
      if (r.status !== 200 && r.status !== 206) { lastErr = "HTTP " + r.status; continue; }
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 12) { lastErr = "empty"; continue; }
      const cr = /\/\s*(\d+)\s*$/.exec(String(r.headers.get("content-range") || ""));
      return { cid, url, urls, contentType, total: cr ? parseInt(cr[1], 10) : 0 };
    } catch (e) {
      lastErr = errText(e);
    }
  }
  throw new Error("bilibili stream " + (lastErr || "unavailable"));
}

async function bilibiliPick(want) {
  const queries = queryVariants(want).slice(0, 3);

  const seen = new Set();
  const all = [];
  const collect = (relaxed) => {
    const kept = [];
    for (const v of all) {
      if (biliRejectReason(v, want, relaxed)) continue;
      kept.push({ track: v, score: biliScore(v, want) });
    }
    kept.sort((a, b) => b.score - a.score);
    return kept;
  };

  // 検索は1本ずつ順番に（同時に何本も叩くとBilibiliに412で止められる）。
  // 1本目だけで打ち切ると、その検索結果にたまたま少ない候補しか無いときに
  // 低スコアの動画（尺がずれたMVなど）を掴んでしまうので、
  // 「十分良い候補（スコア8以上）が出るまで」次の検索語も見る。
  let kept = [];
  const pickStartedAt = Date.now();
  for (const q of queries) {
    let list = [];
    try {
      list = await biliSearch(q);
    } catch (_) {
      if (Date.now() < biliBlockedUntil) break; // 412中はこれ以上叩かない
      continue;
    }
    for (const v of list) {
      if (seen.has(v.bvid)) continue;
      seen.add(v.bvid);
      all.push(v);
    }
    kept = collect(false);
    if (kept.length && kept[0].score >= 8) break;
    if (Date.now() - pickStartedAt > 6000) break; // 全体の締切（呼び出し側は10秒）
  }

  let strictCount = all.length - kept.length;
  if (!kept.length) {
    // 厳しい条件で1本も残らないときは、再生数だけ条件を緩めて再評価する
    kept = collect(true);
    strictCount = all.length - kept.length;
  }

  const total = all.length;
  const rejected = strictCount;
  if (!kept.length) return { track: null, total, rejected };

  // 上位4本まで、実際に音声が取れるか確かめる（1本失敗しても次へ）
  for (const cand of kept.slice(0, 4)) {
    try {
      const audio = await biliAudio(cand.track.bvid);
      return {
        track: { ...cand.track, ...audio, durationSec: cand.track.durationSec || (audio.total > 0 ? Math.round(audio.total / 32000) : 0) },
        score: cand.score,
        total,
        rejected
      };
    } catch (_) {}
  }
  return { track: null, total, rejected };
}

async function bilibiliFile(bvid) {
  const key = "bili-" + String(bvid).replace(/[^0-9A-Za-z]/g, "");
  const dest = path.join(CACHE_DIR, key + ".m4a");
  try {
    const st = await fsp.stat(dest);
    if (st.size > 10000) {
      fsp.utimes(dest, new Date(), new Date()).catch(() => {});
      return { path: dest, size: st.size, cached: true };
    }
  } catch (_) {}
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    // CDNは同じURLへの連続アクセスを時々403で弾くので、
    // backupUrlも試し、ダメならplayurlを取り直してもう一度だけやる。
    let lastErr = "";
    for (let round = 0; round < 2; round++) {
      let audio = null;
      try {
        audio = await biliAudio(bvid, false);
      } catch (e) {
        lastErr = errText(e);
      }
      if (audio) {
        for (const url of audio.urls) {
          try {
            const r = await fetch(url, {
              headers: { ...BILI_HEADERS, Range: "bytes=0-" },
              signal: AbortSignal.timeout(60000)
            });
            if (r.status !== 200 && r.status !== 206) { lastErr = "HTTP " + r.status; continue; }
            const buf = Buffer.from(await r.arrayBuffer());
            if (buf.length < 10000) { lastErr = "too small"; continue; }
            if (buf.length > MAX_FILE_BYTES) throw new Error("too large");
            await fsp.mkdir(CACHE_DIR, { recursive: true });
            await fsp.writeFile(dest + ".part", buf);
            await fsp.rename(dest + ".part", dest);
            await trimCache();
            return { path: dest, size: buf.length, cached: false };
          } catch (e) {
            lastErr = errText(e);
          }
        }
      }
      await new Promise(r => setTimeout(r, 300));
    }
    throw new Error("bilibili download " + (lastErr || "failed"));
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

// Bilibili の音声を「全体ダウンロード完了を待たず」に CDN から直接流す（Range対応）。
// 未キャッシュの曲で最初の音が届くまで 27秒かかった例があったため、体感速度を優先する。
// ・最初に biliAudio(bvid, true) で再生できる URL と全体サイズを確かめてから流す
// ・CDN は "Range: bytes=0-" を 403 で弾くことがあるので、サイズが分かるときは "bytes=0-<size-1>" に直す
// ・キャッシュ済み・ダウンロード中・取得失敗のときは false を返し、既存の bilibiliFile 経路に任せる。
async function bilibiliStreamResponse(bvid, req, res) {
  const key = "bili-" + String(bvid).replace(/[^0-9A-Za-z]/g, "");
  const dest = path.join(CACHE_DIR, key + ".m4a");
  try {
    const st = await fsp.stat(dest);
    if (st.size > 10000) {
      fsp.utimes(dest, new Date(), new Date()).catch(() => {});
      return false;
    }
  } catch (_) {}
  if (inflight.has(key)) return false;
  let audio;
  try {
    audio = await biliAudio(bvid, true);
  } catch (_) {
    return false;
  }
  if (!audio || !audio.url) return false;
  if (res.headersSent) return true;
  const { Readable } = require("stream");
  const incomingRange = req.headers.range ? String(req.headers.range).trim() : "";
  const total = Number(audio.total || 0);
  let upstreamRange = incomingRange;
  if (!incomingRange) {
    upstreamRange = total > 0 ? `bytes=0-${total - 1}` : "";
  } else if (/^bytes=0-$/.test(incomingRange) && total > 0) {
    upstreamRange = `bytes=0-${total - 1}`;
  }
  const tryUrls = [];
  for (const u of [audio.url, ...(audio.urls || [])]) {
    if (u && !tryUrls.includes(u)) tryUrls.push(u);
  }
  for (const url of tryUrls.slice(0, 4)) {
    let r;
    try {
      r = await fetch(url, {
        headers: { ...BILI_HEADERS, ...(upstreamRange ? { Range: upstreamRange } : {}) },
        signal: AbortSignal.timeout(60000)
      });
    } catch (_) { continue; }
    if (r.status !== 200 && r.status !== 206) {
      try { await r.arrayBuffer(); } catch (_2) {}
      continue;
    }
    if (!r.body) continue;
    let stream;
    try {
      stream = Readable.fromWeb(r.body);
    } catch (_) {
      try { await r.body.cancel(); } catch (_2) {}
      return false;
    }
    const upstreamType = String(r.headers.get("content-type") || "");
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Content-Type", /audio\//i.test(upstreamType) ? upstreamType : "audio/mp4");
    res.setHeader("Cache-Control", "public, max-age=3600");
    const len = r.headers.get("content-length");
    const cr = r.headers.get("content-range");
    if (incomingRange) {
      res.status(r.status === 206 ? 206 : 200);
      if (cr) res.setHeader("Content-Range", cr);
    } else {
      res.status(200);
    }
    if (len) res.setHeader("Content-Length", len);

    // 先頭から全体を読むときだけ、裏でキャッシュに保存して次回は即再生にする
    const fullFromStart = !incomingRange || /^bytes=0-$/.test(incomingRange);
    if (fullFromStart) {
      const chunks = [];
      let got = 0;
      let overflow = false;
      stream.on("data", (chunk) => {
        if (overflow) return;
        got += chunk.length;
        if (got > MAX_FILE_BYTES) { overflow = true; chunks.length = 0; return; }
        chunks.push(Buffer.from(chunk));
      });
      stream.on("end", () => {
        if (overflow || got < 10000) return;
        const buf = Buffer.concat(chunks);
        const tmp = dest + ".part." + Date.now();
        fsp.mkdir(CACHE_DIR, { recursive: true })
          .then(() => fsp.writeFile(tmp, buf))
          .then(() => fsp.rename(tmp, dest))
          .then(() => trimCache())
          .catch(() => {});
      });
    }
    stream.on("error", () => {
      try { if (!res.writableEnded) { res.end(); } } catch (_) {}
    });
    res.on("close", () => {
      try { if (!res.writableEnded) { stream.destroy(); } } catch (_) {}
    });
    stream.pipe(res);
    return true;
  }
  return false;
}

// ---------------- Kugou ----------------
//
// 2026-12 実測（AWSオレゴンのデータセンターIP = Renderと同系統で確認）:
//   - mobileservice.kugou.com/api/v3/search/song がJSONで返り、日本の曲もアルバム単位で揃う
//     （安室奈美恵 CAN YOU CELEBRATE? 373s、Kaneee の楽曲など）
//   - m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash= で 128kbps MP3 の直リンクが取れる。
//     権利の都合で url が空の曲はあるので、そのときは次の候補へ。
//   - 直リンクは sharefs.kugou.com（Range 206 確認済み）だが失効するので実体はキャッシュする。

const KUGOU_HEADERS = {
  "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  "Referer": "https://m.kugou.com/",
  "Accept": "application/json, text/plain, */*"
};

async function kugouJson(url, timeoutMs = 8000) {
  const r = await fetch(url, { headers: KUGOU_HEADERS, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error("kugou HTTP " + r.status);
  return r.json();
}

async function kugouSearch(query, limit = 20) {
  const url = `https://mobileservice.kugou.com/api/v3/search/song?keyword=${encodeURIComponent(query)}&page=1&pagesize=${limit}&showtype=1`;
  const j = await kugouJson(url);
  const list = (j && j.data && j.data.info) || [];
  return list.map(v => ({
    hash: v.hash,
    title: String(v.songname || ""),
    artist: String(v.singername || ""),
    album: String(v.album_name || ""),
    durationSec: Number(v.duration || 0),
    filesize: Number(v.filesize || 0),
    privilege: v.privilege
  })).filter(v => v.hash);
}

function kugouRejectReason(v, want) {
  if (!v || !v.hash) return "no id";
  const dur = v.durationSec || 0;
  if (!dur || dur < 60) return "too short";
  if (dur > 900) return "implausibly long";
  if (!want.title) return "no want title";
  if (BILI_BAD_RE.test(v.title)) return "other version";
  if (!titleMatches(v.title, want.title)) return "title mismatch";
  if (hasUnrequestedVariant(v.title + " " + v.artist, want.title)) return "other version";
  const evidence = artistEvidenceLoose({ title: v.title, extra: v.artist, wantArtist: want.artist });
  // Kugouはアーティスト欄が正確なので、名前が合わない曲（同名著曲のカバー・別アーティスト）は拾わない
  if (tokens(want.artist).length && !evidence) return "artist mismatch";
  if (want.durationSec > 0) {
    // カタログ音源なので尺は正確。別バージョン（TVサイズ・カバー）を掬わないよう±8秒に絞る
    const tol = Math.max(8, Math.round(want.durationSec * 0.03));
    if (Math.abs(dur - want.durationSec) > tol) return "duration " + dur + "s vs " + want.durationSec + "s";
  }
  return null;
}

function kugouScore(v, want) {
  let score = 0;
  const t = norm(v.title), wt = norm(want.title);
  if (wt && t === wt) score += 3;
  if (artistEvidenceLoose({ title: v.title, extra: v.artist, wantArtist: want.artist }) && tokens(want.artist).length) score += 3;
  if (want.album && v.album && norm(v.album) === norm(want.album)) score += 2;
  if (want.durationSec > 0) {
    const diff = Math.abs((v.durationSec || 0) - want.durationSec);
    if (diff <= 2) score += 4;
    else if (diff <= 5) score += 2;
    else if (diff <= 10) score += 1;
  }
  return score;
}

async function kugouPlay(hash) {
  const j = await kugouJson(`https://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=${encodeURIComponent(hash)}`, 8000);
  const url = j && (j.url || j.play_url);
  if (!url) throw new Error("kugou: no url (権利制限)");
  return {
    url,
    ext: String(j.extName || "mp3").toLowerCase(),
    size: Number(j.fileSize || 0),
    title: j.songName || "",
    durationSec: Number(j.timeLength || 0) || 0
  };
}

async function kugouPick(want) {
  const queries = queryVariants(want).slice(0, 2);
  const lists = await Promise.all(queries.map(q => kugouSearch(q).catch(() => [])));
  const seen = new Set();
  const all = [];
  for (const list of lists) {
    for (const v of list) {
      if (seen.has(v.hash)) continue;
      seen.add(v.hash);
      all.push(v);
    }
  }
  const kept = [];
  for (const v of all) {
    if (kugouRejectReason(v, want)) continue;
    kept.push({ track: v, score: kugouScore(v, want) });
  }
  kept.sort((a, b) => b.score - a.score);
  const total = all.length;
  const rejected = all.length - kept.length;
  for (const cand of kept.slice(0, 3)) {
    try {
      const play = await kugouPlay(cand.track.hash);
      const r = await fetch(play.url, {
        headers: { ...KUGOU_HEADERS, Range: "bytes=0-4095" },
        signal: AbortSignal.timeout(8000)
      });
      if (r.status !== 200 && r.status !== 206) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 12) continue;
      return { track: { ...cand.track, ...play }, score: cand.score, total, rejected };
    } catch (_) {}
  }
  return { track: null, total, rejected };
}

async function kugouFile(hash) {
  const key = "kugou-" + String(hash).toLowerCase().replace(/[^0-9a-z]/g, "");
  for (const ext of [".mp3", ".m4a"]) {
    const dest = path.join(CACHE_DIR, key + ext);
    try {
      const st = await fsp.stat(dest);
      if (st.size > 10000) {
        fsp.utimes(dest, new Date(), new Date()).catch(() => {});
        return { path: dest, size: st.size, cached: true };
      }
    } catch (_) {}
  }
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    const play = await kugouPlay(hash);
    const dest = path.join(CACHE_DIR, key + (play.ext === "m4a" ? ".m4a" : ".mp3"));
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await fetch(play.url, {
        headers: { ...KUGOU_HEADERS, Range: "bytes=0-" },
        signal: AbortSignal.timeout(60000)
      });
      if (r.status === 200 || r.status === 206) {
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length < 10000) throw new Error("kugou download too small");
        if (buf.length > MAX_FILE_BYTES) throw new Error("too large");
        await fsp.mkdir(CACHE_DIR, { recursive: true });
        await fsp.writeFile(dest + ".part", buf);
        await fsp.rename(dest + ".part", dest);
        await trimCache();
        return { path: dest, size: buf.length, cached: false };
      }
      await new Promise(r2 => setTimeout(r2, 300));
    }
    throw new Error("kugou download failed");
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

// ---------------- Kuwo ----------------
//
// 2026-12 実測: search.kuwo.cn/r.s（Python辞書形式のJSON）で検索でき、
// antiserver.kuwo.cn/anti.s?type=convert_url3 で 128kbps MP3 の直リンクが取れる。
// 直リンクは kw-*.kuwo.cn（Range 206 確認済み）だが失効するので実体はキャッシュする。
// カタログはKugouより薄い（J-POPの公式音源は少なめ）なので、Kugouの次の補欠として使う。

const KUWO_HEADERS = {
  "User-Agent": UA,
  "Accept": "application/json, text/plain, */*",
  "Accept-Language": "ja,en;q=0.8"
};

// Kuwo の r.s は {'key':'value'} 形式（Pythonのrepr）。JSONに直して読む。
function kuwoParse(text) {
  const s = String(text || "");
  let out = "";
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === "'") {
      out += "\"";
      i++;
      while (i < s.length) {
        const c = s[i];
        if (c === "\\") {
          const n = s[i + 1];
          if (n === "'") { out += "'"; i += 2; continue; }
          out += c + (n || "");
          i += 2;
          continue;
        }
        if (c === '"') { out += '\\"'; i++; continue; }
        if (c === "'") { out += "\""; i++; break; }
        out += c;
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return JSON.parse(out);
}

async function kuwoSearch(query, rn = 15) {
  const url = "http://search.kuwo.cn/r.s?all=" + encodeURIComponent(query) +
    "&ft=music&itemset=web_2013&client=kt&pn=0&rn=" + rn + "&rformat=json&encoding=utf8";
  const r = await fetch(url, { headers: KUWO_HEADERS, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error("kuwo HTTP " + r.status);
  const txt = await r.text();
  let j;
  try { j = JSON.parse(txt); } catch (_) { j = kuwoParse(txt); }
  const list = (j && j.abslist) || [];
  return list.map(t => ({
    rid: String(t.MUSICRID || t.DC_TARGETID || ""),
    title: String(t.SONGNAME || t.NAME || "").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim(),
    artist: String(t.ARTIST || "").replace(/&nbsp;/g, " ").trim(),
    album: String(t.ALBUM || "").replace(/&nbsp;/g, " ").trim(),
    durationSec: Number(t.DURATION || 0),
    formats: String(t.FORMATS || "")
  })).filter(t => t.rid);
}

function kuwoRejectReason(v, want) {
  if (!v || !v.rid) return "no id";
  const dur = v.durationSec || 0;
  if (!dur || dur < 60) return "too short";
  if (dur > 900) return "implausibly long";
  if (!want.title) return "no want title";
  if (BILI_BAD_RE.test(v.title)) return "other version";
  if (!titleMatches(v.title, want.title)) return "title mismatch";
  if (hasUnrequestedVariant(v.title + " " + v.artist, want.title)) return "other version";
  const evidence = artistEvidenceLoose({ title: v.title, extra: v.artist, wantArtist: want.artist });
  if (tokens(want.artist).length && !evidence) return "artist mismatch";
  if (want.durationSec > 0) {
    const tol = Math.max(8, Math.round(want.durationSec * 0.03));
    if (Math.abs(dur - want.durationSec) > tol) return "duration " + dur + "s vs " + want.durationSec + "s";
  }
  return null;
}

function kuwoScore(v, want) {
  let score = 0;
  const t = norm(v.title), wt = norm(want.title);
  if (wt && t === wt) score += 3;
  if (artistEvidenceLoose({ title: v.title, extra: v.artist, wantArtist: want.artist }) && tokens(want.artist).length) score += 3;
  if (want.album && v.album && norm(v.album) === norm(want.album)) score += 2;
  if (want.durationSec > 0) {
    const diff = Math.abs((v.durationSec || 0) - want.durationSec);
    if (diff <= 2) score += 4;
    else if (diff <= 5) score += 2;
    else if (diff <= 10) score += 1;
  }
  return score;
}

async function kuwoPlay(rid) {
  const url = `https://antiserver.kuwo.cn/anti.s?type=convert_url3&rid=${encodeURIComponent(rid)}&format=mp3&response=url`;
  const r = await fetch(url, { headers: KUWO_HEADERS, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error("kuwo convert HTTP " + r.status);
  const j = await r.json();
  const u = j && j.url;
  if (!u) throw new Error("kuwo: no url");
  return { url: u, ext: ".mp3" };
}

async function kuwoPick(want) {
  const queries = queryVariants(want).slice(0, 2);
  const lists = await Promise.all(queries.map(q => kuwoSearch(q).catch(() => [])));
  const seen = new Set();
  const all = [];
  for (const list of lists) {
    for (const v of list) {
      if (seen.has(v.rid)) continue;
      seen.add(v.rid);
      all.push(v);
    }
  }
  const kept = [];
  for (const v of all) {
    if (kuwoRejectReason(v, want)) continue;
    kept.push({ track: v, score: kuwoScore(v, want) });
  }
  kept.sort((a, b) => b.score - a.score);
  const total = all.length;
  const rejected = all.length - kept.length;
  for (const cand of kept.slice(0, 3)) {
    try {
      const play = await kuwoPlay(cand.track.rid);
      const r = await fetch(play.url, {
        headers: { ...KUWO_HEADERS, Range: "bytes=0-4095" },
        signal: AbortSignal.timeout(8000)
      });
      if (r.status !== 200 && r.status !== 206) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 12) continue;
      return { track: { ...cand.track, ...play }, score: cand.score, total, rejected };
    } catch (_) {}
  }
  return { track: null, total, rejected };
}

async function kuwoFile(rid) {
  const key = "kuwo-" + String(rid).replace(/[^0-9A-Za-z_]/g, "");
  const dest = path.join(CACHE_DIR, key + ".mp3");
  try {
    const st = await fsp.stat(dest);
    if (st.size > 10000) {
      fsp.utimes(dest, new Date(), new Date()).catch(() => {});
      return { path: dest, size: st.size, cached: true };
    }
  } catch (_) {}
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    const play = await kuwoPlay(rid);
    const r = await fetch(play.url, {
      headers: { ...KUWO_HEADERS, Range: "bytes=0-" },
      signal: AbortSignal.timeout(60000)
    });
    if (r.status !== 200 && r.status !== 206) throw new Error("kuwo download HTTP " + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 10000) throw new Error("kuwo download too small");
    if (buf.length > MAX_FILE_BYTES) throw new Error("too large");
    await fsp.mkdir(CACHE_DIR, { recursive: true });
    await fsp.writeFile(dest + ".part", buf);
    await fsp.rename(dest + ".part", dest);
    await trimCache();
    return { path: dest, size: buf.length, cached: false };
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

// ---------------- 解決 ----------------

function errText(e) {
  return String((e && e.message) || e).slice(0, 80);
}

// 期限付きでPromiseを待つ（遅い取得元に全体を引きずられないため）
function withBudget(promise, ms, fallback) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); resolve({ error: errText(e) }); }
    );
  });
}

/**
 * フル尺音源を探す。
 * @param {{artist?:string,title?:string,album?:string,durationSec?:number}} want
 * @returns {Promise<{ok:boolean, source?:string, url?:string, durationSec?:number, title?:string, matched?:string, why?:string}>}
 */
async function resolveFullUncached(want) {
  const artist = String(want.artist || "").trim();
  const title = String(want.title || "").trim();
  const durationSec = Number(want.durationSec || 0) || 0;
  if (!title && !artist) return { ok: false, why: "曲名もアーティストも無い" };
  const w = { artist, title, album: String(want.album || "").trim(), durationSec };
  const reasons = [];
  // 画面側は /api/music/full を20秒で切るので、全体の締切を自分で持つ
  const startedAt = Date.now();
  const DEADLINE_MS = 14000;
  const remaining = () => Math.max(0, DEADLINE_MS - (Date.now() - startedAt));

  // 3つの取得元を同時に走らせる（Bilibiliが本命、Kugouが次、SoundCloud/Audiusは補欠）。
  // それぞれに上限時間を切って、遅い取得元が全体を遅らせないようにする。
  // （画面側は /api/music/full を20秒で切るので、それより早く必ず返す）
  const biliJob = withBudget(bilibiliPick(w), 10000, { miss: "Bilibili: 時間切れ" });
  const kugouJob = withBudget(kugouPick(w), 9000, { miss: "Kugou: 時間切れ" });
  const kuwoJob = withBudget(kuwoPick(w), 9000, { miss: "Kuwo: 時間切れ" });
  const scJob = withBudget((async () => {
    const sc = await soundcloudPick(w);
    if (!sc.track) return { miss: `SoundCloudで一致なし(候補${sc.total}件/除外${sc.rejected}件)` };
    const playable = await soundcloudMedia(sc.track.id).then(() => true).catch(() => false);
    if (!playable) return { miss: "SoundCloud: DRM暗号化のため再生不可" };
    return { track: sc.track, score: sc.score };
  })(), 8000, { miss: "SoundCloud: 時間切れ" });
  const auJob = withBudget((async () => {
    const au = await audiusPick(w);
    if (!au.track) return { miss: `Audiusで一致なし(候補${au.total}件/除外${au.rejected}件)` };
    return { track: au.track, score: au.score };
  })(), 7000, { miss: "Audius: 時間切れ" });

  // Bilibiliが当たったら、他の取得元の完了を待たずにすぐ返す（体感速度優先）
  const bili = await biliJob;
  // ただし本家の確証が強いKugou（カタログ音源。アーティスト名と尺が一致）があれば、そちらを優先する。
  // Bilibiliはファンのアップロードなので、同じ曲名でもカバー・別編集が混じることがある。
  // Kugouの返答を待つのは最大0.9秒まで。それより遅ければBilibiliをそのまま返す。
  let kg = null;
  if (bili && bili.track) {
    const grace = await Promise.race([
      kugouJob.then((v) => ({ ready: true, value: v })),
      new Promise((resolve) => setTimeout(() => resolve({ ready: false }), 900))
    ]);
    if (grace && grace.ready) kg = grace.value;
  } else {
    kg = await kugouJob;
  }
  const kgStrong = !!(kg && kg.track && (kg.score || 0) >= 8);
  if (kgStrong) {
    return {
      ok: true,
      source: "kugou",
      url: `/api/music/fullfile?src=kugou&id=${encodeURIComponent(kg.track.hash)}`,
      durationSec: kg.track.durationSec || 0,
      title: kg.track.title,
      matched: kg.track.artist || "",
      score: kg.score
    };
  }
  if (bili && bili.track) {
    return {
      ok: true,
      source: "bilibili",
      url: `/api/music/fullfile?src=bilibili&id=${encodeURIComponent(bili.track.bvid)}`,
      durationSec: bili.track.durationSec || 0,
      title: bili.track.title,
      matched: bili.track.author || "",
      score: bili.score
    };
  }
  if (bili && bili.miss) reasons.push(bili.miss);
  if (bili && bili.error) reasons.push("Bilibili: " + bili.error);
  if (bili && !bili.track && !bili.miss && !bili.error) {
    reasons.push(`Bilibiliで一致なし(候補${bili.total}件/除外${bili.rejected}件)`);
  }

  // 2番手は Kugou（J-POPの公式音源が強い・128kbps MP3）
  if (kg && kg.track) {
    return {
      ok: true,
      source: "kugou",
      url: `/api/music/fullfile?src=kugou&id=${encodeURIComponent(kg.track.hash)}`,
      durationSec: kg.track.durationSec || 0,
      title: kg.track.title,
      matched: kg.track.artist || "",
      score: kg.score
    };
  }
  if (kg && kg.miss) reasons.push(kg.miss);
  if (kg && kg.error) reasons.push("Kugou: " + kg.error);

  // 3番手は Kuwo（カタログは薄めだが、Kugouで権利制限の曲を拾えることがある）
  const kw = await withBudget(kuwoJob, Math.max(1000, Math.min(4000, remaining())), { miss: "Kuwo: 時間切れ" });
  if (kw && kw.track) {
    return {
      ok: true,
      source: "kuwo",
      url: `/api/music/fullfile?src=kuwo&id=${encodeURIComponent(kw.track.rid)}`,
      durationSec: kw.track.durationSec || 0,
      title: kw.track.title,
      matched: kw.track.artist || "",
      score: kw.score
    };
  }
  if (kw && kw.miss) reasons.push(kw.miss);
  if (kw && kw.error) reasons.push("Kuwo: " + kw.error);

  const [sc, au] = await Promise.all([scJob, auJob]);

  if (sc && sc.track) {
    return {
      ok: true,
      source: "soundcloud",
      url: `/api/music/fullfile?src=soundcloud&id=${encodeURIComponent(sc.track.id)}`,
      durationSec: Math.round((sc.track.duration || 0) / 1000),
      title: sc.track.title,
      matched: ((sc.track.user && sc.track.user.username) || ""),
      score: sc.score
    };
  }
  if (sc && sc.miss) reasons.push(sc.miss);
  if (sc && sc.error) reasons.push("SoundCloud: " + sc.error);

  if (au && au.track) {
    return {
      ok: true,
      source: "audius",
      url: `/api/music/fullfile?src=audius&id=${encodeURIComponent(au.track.id)}`,
      durationSec: au.track.duration || 0,
      title: au.track.title,
      matched: (au.track.user && au.track.user.name) || "",
      score: au.score
    };
  }
  if (au && au.miss) reasons.push(au.miss);
  if (au && au.error) reasons.push("Audius: " + au.error);

  // 最後にYouTube（インスタンスの中継）。データセンターIPではほぼ失敗するので短い予算だけ。
  // どの取得元でもダメなら、画面側（自宅回線）が YouTube 埋め込みで鳴らせる候補を添える。
  let ytCands = null;
  const ytBudget = Math.min(6000, remaining() - 1500);
  try {
    if (ytBudget < 2000) throw new Error("時間切れ");
    const ytp = await withBudget(ytPick(w), ytBudget, { best: null, candidates: [], total: 0, rejected: 0 });
    if (ytp.best) {
      const list = (ytp.candidates && ytp.candidates.length) ? ytp.candidates : [{ track: ytp.best, score: 0 }];
      ytCands = list.map(c => ({
        videoId: c.track.videoId,
        title: c.track.title,
        author: c.track.author,
        lengthSeconds: c.track.lengthSeconds
      }));
      for (const cand of list.slice(0, 3)) {
        // YouTubeは同名の別アーティスト動画を掴みやすい（例: LEX「BAD BOY」に Lady Lex）ので、
        // チャンネル名がアーティスト名そのもの（または "〜 - Topic" 公式チャンネル）のときだけ音声を取る。
        const a = norm(cand.track.author);
        const wantA = norm(artist);
        const authorIsArtist = !!wantA && (a === wantA || a === wantA + " topic" || a.startsWith(wantA + " "));
        const durOk = !durationSec || Math.abs((cand.track.lengthSeconds || 0) - durationSec) <= 8;
        if (!authorIsArtist || !durOk) continue;
        const audio = await withBudget(ytAudioUrl(cand.track.videoId), 5000, null);
        if (audio && audio.url) {
          return {
            ok: true,
            source: "youtube",
            url: `/api/music/fullfile?src=youtube&id=${encodeURIComponent(cand.track.videoId)}`,
            durationSec: cand.track.lengthSeconds || audio.lengthSeconds || 0,
            title: cand.track.title,
            matched: cand.track.author || "",
            score: cand.score
          };
        }
      }
      reasons.push("YouTube: 音声ストリームを取得できず");
    } else {
      reasons.push(`YouTubeで一致なし(候補${ytp.total}件/除外${ytp.rejected}件)`);
    }
  } catch (e) {
    reasons.push("YouTube: " + errText(e));
  }

  if (!ytCands) {
    try {
      const found = await withBudget(ytFind(w), Math.max(1500, Math.min(5000, remaining())), null);
      if (found && found.ok) ytCands = found.candidates;
    } catch (_) {}
  }
  return { ok: false, why: reasons.join(" / "), ...(ytCands ? { ytCandidates: ytCands } : {}) };
}

/**
 * YouTube の検索結果から 1曲分の動画を選ぶ（音声の取得はしない）。
 * 画面側が YouTube 埋め込みプレーヤーで再生するときに使う。
 * @param {{artist?:string,title?:string,durationSec?:number}} want
 */
async function ytFind(want) {
  const w = {
    artist: String(want.artist || "").trim(),
    title: String(want.title || "").trim(),
    durationSec: Number(want.durationSec || 0) || 0
  };
  if (!w.title && !w.artist) return { ok: false, why: "曲名もアーティストも無い" };
  const p = await ytPick(w);
  if (!p.best) return { ok: false, why: `YouTubeで一致なし(候補${p.total}件/除外${p.rejected}件)` };
  const list = (p.candidates && p.candidates.length ? p.candidates : [{ track: p.best, score: 0 }]).map(c => ({
    videoId: c.track.videoId,
    title: c.track.title,
    author: c.track.author,
    lengthSeconds: c.track.lengthSeconds
  }));
  return {
    ok: true,
    videoId: list[0].videoId,
    title: list[0].title,
    author: list[0].author,
    lengthSeconds: list[0].lengthSeconds,
    candidates: list
  };
}

async function audiusFile(trackId) {
  const key = "au-" + trackId;
  const dest = path.join(CACHE_DIR, key + ".mp3");
  try {
    const st = await fsp.stat(dest);
    if (st.size > 0) return { path: dest, size: st.size, cached: true };
  } catch (_) {}
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    const info = await downloadDirect(audiusStreamUrl(trackId), dest);
    await trimCache();
    return { path: dest, size: info.size, cached: false };
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

// 成功した解決結果は6時間使い回す（同じ曲を何度も鳴らすたびに取得元を叩くと
// Bilibiliのレート制限(412)に当たるため）。fullfileのURLは中身が変わらない。
async function resolveFull(want) {
  const artist = String(want.artist || "").trim();
  const title = String(want.title || "").trim();
  const durationSec = Number(want.durationSec || 0) || 0;
  const ck = norm(artist) + "|" + norm(title) + "|" + durationSec;
  const hit = resolveCache.get(ck);
  if (hit && Date.now() - hit.at < 6 * 3600 * 1000) return hit.result;
  const result = await resolveFullUncached(want);
  if (result && result.ok) {
    resolveCache.set(ck, { at: Date.now(), result });
    if (resolveCache.size > 200) resolveCache.delete(resolveCache.keys().next().value);
  }
  return result;
}

// 検索の補完用: サーバー側の音源（Kugou / Bilibili）からも候補を返す。
// iTunes（Apple Music）に無い曲（配信停止中の安室奈美恵など）を検索結果に出し、
// タップしたときは /api/music/fullfile で直接フル再生できるようにする。
//
// queryOrQueries には検索語そのものに加えて、
//   - iTunes が返した正式表記のタイトル（"justyouandi" → "Just You And I"）
//   - 「Originally performed by 〜」から拾った原曲アーティスト名つきの語（"安室奈美恵 Just You and I"）
// を渡せる。どれか1つに当てはまれば候補として拾い、原曲アーティスト名の候補を上位に出す。
async function searchServerSources(queryOrQueries, limit = 8, opts = {}) {
  const rawQueries = (Array.isArray(queryOrQueries) ? queryOrQueries : [queryOrQueries])
    .map(q => String(q || "").replace(/\s+/g, " ").trim())
    .filter((q, i, a) => q && a.indexOf(q) === i)
    .slice(0, 6);
  const hints = (opts.artistHints || []).map(h => norm(h)).filter(Boolean);
  // 曲名の厳密なゲート（空白を無視した包含）。「Just You and Me」「You and I」のような別曲を弾く。
  const titleKeys = (opts.titles || [])
    .map(t => norm(t).replace(/ /g, ""))
    .filter(k => k.length >= 3)
    .sort((a, b) => b.length - a.length);

  // 検索語ごとに「必要な語数」を決める（スペース無しの連結英字も、正式表記のタイトルで救う）
  const plans = rawQueries.map(q => {
    const toks = tokens(q).filter(t => t.length >= 2);
    return { q, toks, need: Math.max(1, Math.ceil(toks.length * 0.6)) };
  }).filter(p => p.toks.length);
  if (!plans.length) return [];

  // どの検索語にどれだけ当てはまるか（0〜1）
  const matchRatio = (title, artist) => {
    const hay = norm(String(title || "") + " " + String(artist || ""));
    const hayNoSpace = hay.replace(/ /g, "");
    let best = 0;
    for (const p of plans) {
      let hit = 0;
      for (const t of p.toks) {
        if (hay.includes(" " + t + " ") || hay.startsWith(t + " ") || hay.endsWith(" " + t) || hayNoSpace.includes(t)) hit++;
      }
      if (hit >= p.need) best = Math.max(best, hit / p.toks.length);
    }
    return best;
  };

  // 原曲アーティスト名の裏付け（アーティスト欄・曲名のどちらでも、簡体字のヨレも許す）
  const hintHitOf = (item) => {
    if (!hints.length) return 0;
    const a = norm(item.artist), t = norm(item.title);
    for (const h of hints) {
      if (!h) continue;
      if (a.includes(h) || h.includes(a) || t.includes(h)) return 1;
      const chars = [...new Set(h.split("").filter(ch => /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(ch)))];
      if (chars.length >= 3) {
        const hay = a + t;
        const hit = chars.filter(ch => hay.includes(ch)).length;
        if (hit / chars.length >= 0.8) return 1;
      }
    }
    return 0;
  };

  const kgLists = await Promise.all(plans.map(p => withBudget(kugouSearch(p.q, 15).catch(() => []), 5000, [])));
  // Bilibili は連続で叩くと 412 になるので、1本目で候補が出なければ2本目だけ追加で見る
  const biLists = [];
  for (const p of plans.slice(0, 2)) {
    const rows = await withBudget(biliSearch(p.q).catch(() => []), 5500, []);
    biLists.push(rows || []);
    if (rows && rows.length) break;
  }
  const dbg = {
    queries: plans.map(p => p.q),
    kugouRows: kgLists.map(l => (Array.isArray(l) ? l.length : -1)),
    biliRows: biLists.map(l => (Array.isArray(l) ? l.length : -1))
  };

  const out = [];
  const seen = new Set();
  const perTitle = new Map();
  const queryText = rawQueries.join(" ").toLowerCase().replace(/\s+/g, "");
  const add = (item) => {
    const dur = Math.round((item.durationMs || 0) / 1000);
    if (!dur || dur < 75 || dur > 900) return; // 75秒未満はTVサイズ・試聴クリップ扱い
    if (BILI_BAD_RE.test(item.title)) return; // 翻唱・伴奏・カラオケ等は検索結果にも出さない
    // 頼まれていないライブ版・カバー・アレンジ等は検索結果にも出さない
    // （「安室奈美恵 Just You and I」で live 動画だけが出る、を防ぐ）
    const variants = variantMatches(item.title).filter(w => !queryText.includes(w));
    if (variants.length) return;
    const rel = matchRatio(item.title, item.artist);
    if (rel <= 0) return;
    const hint = hintHitOf(item);
    // 曲名の包含（空白無視）。「Just You and Me」など別の曲を落とす。
    const hayNoSpace = norm(item.title).replace(/ /g, "");
    let matchLen = 0;
    for (const k of titleKeys) if (hayNoSpace.includes(k)) matchLen = Math.max(matchLen, k.length);
    if (titleKeys.length && matchLen === 0 && !hint) return;
    const index = norm(item.title) + "|" + norm(item.artist);
    if (seen.has(index)) return;
    // 同じ曲名のカバーで埋め尽くされないよう、1タイトルあたり3件まで
    const tkey = norm(item.title);
    const cnt = perTitle.get(tkey) || 0;
    if (cnt >= 3) return;
    seen.add(index);
    perTitle.set(tkey, cnt + 1);
    out.push({ ...item, _rel: rel, _hint: hint, _matchLen: matchLen, _play: Number(item.play || 0) });
  };

  for (const list of kgLists) {
    for (const v of list) {
      add({
        id: "kg-" + v.hash,
        title: v.title,
        artist: v.artist,
        album: v.album || "",
        artwork: "",
        durationMs: (v.durationSec || 0) * 1000,
        previewUrl: "",
        source: "kugou",
        sourceId: v.hash
      });
    }
  }
  for (const list of biLists) {
    for (const v of list) {
      add({
        id: "bi-" + v.bvid,
        title: v.title,
        artist: v.author,
        album: "",
        artwork: v.pic || "",
        durationMs: (v.durationSec || 0) * 1000,
        previewUrl: "",
        source: "bilibili",
        sourceId: v.bvid,
        play: v.play || 0
      });
    }
  }

  // 原曲アーティスト名の裏付け → 検索語への一致度 → カタログ音源(Kugou)優先 → 連名でない → 曲名が短い → 再生数
  const extraArtists = (s) => (String(s || "").match(/[、,&]|feat\.?/gi) || []).length;
  out.sort((a, b) => {
    if (b._hint !== a._hint) return b._hint - a._hint;
    if (b._matchLen !== a._matchLen) return b._matchLen - a._matchLen;
    if (Math.abs(b._rel - a._rel) > 0.001) return b._rel - a._rel;
    if (a.source !== b.source) return a.source === "kugou" ? -1 : 1;
    const ea = extraArtists(a.artist), eb = extraArtists(b.artist);
    if (ea !== eb) return ea - eb;
    if (a.title.length !== b.title.length) return a.title.length - b.title.length;
    return (b._play || 0) - (a._play || 0);
  });

  // 上位は「本当に再生できるか」を確かめてから返す（Kugouは権利制限＊IP単位のレート制限で
  // url が空の曲が多く、Bilibiliも動画単位で取れないことがあるため）。
  // 取れなかったものは落とし、次の候補へ進む（8件取れるまで）。
  const probeFails = [];
  const probe = async (item) => {
    try {
      if (item.source === "kugou") {
        await kugouPlay(item.sourceId);
      } else if (item.source === "bilibili") {
        await biliAudio(item.sourceId, false);
      }
      const { _rel, _hint, _matchLen, _play, ...clean } = item;
      return clean;
    } catch (e) {
      probeFails.push(item.source + ":" + String((e && e.message) || e).slice(0, 40));
      return null;
    }
  };

  // 再生確認は4件ずつ（Bilibiliに同時に叩きすぎると 412 になる）
  const mapLimit = async (items, conc, fn) => {
    const res = new Array(items.length).fill(null);
    let idx = 0;
    const worker = async () => {
      while (idx < items.length) {
        const my = idx++;
        res[my] = await fn(items[my]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(conc, items.length) }, worker));
    return res;
  };

  const finalList = [];
  for (let start = 0; start < out.length && finalList.length < limit && start < 20; start += 10) {
    const batch = out.slice(start, start + 10);
    const got = await mapLimit(batch, 4, probe);
    for (const g of got) if (g) finalList.push(g);
  }
  dbg.candidates = out.length;
  dbg.probed = Math.min(out.length, 20);
  dbg.playable = finalList.length;
  dbg.probeFails = probeFails.slice(0, 6);
  lastSearchDebug = dbg;
  return finalList.slice(0, limit);
}

// /api/music/search?debug=1 で「なぜサーバー音源が出ないか」を見るための直近の記録
let lastSearchDebug = null;
function searchDebugInfo() {
  return lastSearchDebug;
}

module.exports = {
  resolveFull,
  bilibiliStreamResponse,
  ytFind,
  ytAudioUrl,
  soundcloudFile,
  audiusFile,
  bilibiliFile,
  bilibiliPick,
  kugouFile,
  kugouPick,
  kuwoFile,
  kuwoPick,
  kuwoParse,
  searchServerSources,
  searchDebugInfo,
  biliSearch,
  biliRejectReason,
  audiusStreamUrl,
  soundcloudSearch,
  soundcloudPick,
  soundcloudClientId,
  norm
};
