/* ============================================================
   📊 mokori 訪問者カウンター（今見てる人・累計・今日）

   - #statsMount の中に、ガラス風のカウンターを描く（index.html / chat.html 共通）
   - タブごとの visitorId を sessionStorage で作り、最初の1回だけ visit:true を送る
   - その後は20秒ごとにハートビート（visit:false）を送って「今見てる人」に数えてもらう
   - ページを離れるときは navigator.sendBeacon で /api/stats/leave を送る
   - サーバーが落ちていても画面は普通に使える（失敗は静かに次の周期でやり直す）
   ============================================================ */
(function () {
  "use strict";

  var mount = document.getElementById("statsMount");
  if (!mount) return;

  var VISITOR_KEY = "mokori_visitor_id";
  var HEARTBEAT_MS = 20 * 1000;

  // ---------- 見た目（1回だけ注入） ----------
  var CSS = [
    ".stats-mount{display:block;}",
    ".stats-mount[data-align='center'] .mk-stats{justify-content:center;}",
    ".stats-mount[data-align='start'] .mk-stats{justify-content:flex-start;padding:8px 14px 2px;}",
    ".mk-stats{display:flex;flex-wrap:wrap;gap:7px;align-items:center;font-family:-apple-system,BlinkMacSystemFont,'Hiragino Sans','Noto Sans JP',sans-serif;}",
    ".mk-pill{display:inline-flex;align-items:center;gap:6px;padding:7px 12px;border-radius:999px;",
    "background:linear-gradient(135deg,rgba(255,255,255,.78),rgba(255,255,255,.42));",
    "border:1px solid rgba(255,255,255,.8);color:#56564e;font-size:12px;line-height:1;white-space:nowrap;",
    "box-shadow:0 4px 14px rgba(66,66,57,.07),inset 0 1px 0 rgba(255,255,255,.95);",
    "backdrop-filter:blur(14px) saturate(180%);-webkit-backdrop-filter:blur(14px) saturate(180%);",
    "-webkit-backdrop-filter:blur(14px) saturate(180%);transition:transform .25s ease,box-shadow .25s ease;}",
    ".mk-pill b{font-weight:700;font-size:13px;color:#2f2f2a;font-variant-numeric:tabular-nums;display:inline-block;}",
    ".mk-pill.online{border-color:rgba(34,197,94,.38);",
    "background:linear-gradient(135deg,rgba(240,253,244,.92),rgba(255,255,255,.5));color:#15803d;}",
    ".mk-pill.online b{color:#166534;}",
    ".mk-dot{position:relative;width:8px;height:8px;border-radius:50%;background:#22c55e;flex:0 0 auto;",
    "box-shadow:0 0 0 0 rgba(34,197,94,.55);animation:mkPulse 1.9s ease-out infinite;}",
    "@keyframes mkPulse{0%{box-shadow:0 0 0 0 rgba(34,197,94,.5);}70%{box-shadow:0 0 0 9px rgba(34,197,94,0);}100%{box-shadow:0 0 0 0 rgba(34,197,94,0);}}",
    ".mk-bump{animation:mkBump .5s ease;}",
    "@keyframes mkBump{0%{transform:translateY(0);opacity:1;}35%{transform:translateY(-3px);opacity:.45;}100%{transform:translateY(0);opacity:1;}}",
    "@media (max-width:380px){.mk-pill{padding:6px 10px;font-size:11.5px;}.mk-pill b{font-size:12.5px;}}",
    "@media (prefers-reduced-motion:reduce){.mk-dot{animation:none;}.mk-bump{animation:none;}}"
  ].join("");

  var style = document.createElement("style");
  style.setAttribute("data-mokori-stats", "1");
  style.textContent = CSS;
  document.head.appendChild(style);

  // ---------- カウンターの器 ----------
  var wrap = document.createElement("div");
  wrap.className = "mk-stats";
  wrap.setAttribute("role", "status");
  wrap.setAttribute("aria-live", "polite");
  wrap.setAttribute("aria-label", "いま見ている人と訪問回数");
  wrap.innerHTML =
    '<span class="mk-pill online" title="直近45秒以内にこのサイトを見ている人">' +
      '<span class="mk-dot" aria-hidden="true"></span>今見てる人 <b data-stat="online">–</b>人' +
    "</span>" +
    '<span class="mk-pill" title="これまでの訪問回数">👀 累計 <b data-stat="total">–</b>回</span>' +
    '<span class="mk-pill" title="今日（日本時間）の訪問回数">📅 今日 <b data-stat="today">–</b>回</span>';
  mount.appendChild(wrap);

  var nums = {
    online: wrap.querySelector('[data-stat="online"]'),
    total: wrap.querySelector('[data-stat="total"]'),
    today: wrap.querySelector('[data-stat="today"]')
  };

  function setNum(el, value) {
    if (!el) return;
    var n = Number(value);
    if (!isFinite(n) || n < 0) n = 0;
    var text = n.toLocaleString("ja-JP");
    if (el.textContent === text) return;
    el.textContent = text;
    // 数字が変わったときだけ、ふわっと跳ねる（うるさくならない程度）
    el.classList.remove("mk-bump");
    // リフローさせてアニメーションをやり直す
    void el.offsetWidth;
    el.classList.add("mk-bump");
  }

  function apply(data) {
    if (!data || typeof data !== "object") return;
    setNum(nums.online, data.onlineCount);
    setNum(nums.total, data.totalVisits);
    setNum(nums.today, data.todayVisits);
  }

  // ---------- visitorId（タブ単位） ----------
  function newVisitorId() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === "function") {
        return window.crypto.randomUUID().replace(/[^A-Za-z0-9_-]/g, "");
      }
    } catch (_) {}
    var chars = "abcdefghijklmnopqrstuvwxyz0123456789";
    var out = "";
    for (var i = 0; i < 24; i++) out += chars.charAt(Math.floor(Math.random() * chars.length));
    return out;
  }

  var visitorId = "";
  var isFirstVisit = false;
  try {
    visitorId = sessionStorage.getItem(VISITOR_KEY) || "";
    if (!/^[A-Za-z0-9_-]{6,64}$/.test(visitorId)) {
      visitorId = newVisitorId();
      isFirstVisit = true;
      sessionStorage.setItem(VISITOR_KEY, visitorId);
    }
  } catch (_) {
    // プライベートモード等で sessionStorage が使えなくても、その場限りのIDで動かす
    visitorId = newVisitorId();
    isFirstVisit = true;
  }

  // ---------- 送信 ----------
  var inFlight = false;

  function post(path, body) {
    return fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
      keepalive: true
    }).then(function (res) {
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res.json();
    });
  }

  function beat(visit) {
    if (inFlight) return;
    inFlight = true;
    post("/api/stats/presence", { visitorId: visitorId, visit: visit === true })
      .then(apply)
      .catch(function () {
        // サーバーが起きていない・再デプロイ中など。次の周期でやり直す
      })
      .then(function () { inFlight = false; });
  }

  // 最初の1回だけ「訪問」として数えてもらう
  beat(isFirstVisit);
  // 表示の初期値（訪問でないタブや、POSTが詰まったとき用）
  if (!isFirstVisit) {
    fetch("/api/stats/presence", { cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { if (j) apply(j); })
      .catch(function () {});
  }

  // ハートビート（20秒ごと）
  var timer = setInterval(function () { beat(false); }, HEARTBEAT_MS);

  // タブに戻ってきたらすぐ1回（アプリ切替から戻ったときに人数が復活する）
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") beat(false);
  });
  window.addEventListener("online", function () { beat(false); });

  // ---------- 離脱 ----------
  var left = false;
  function leave() {
    if (left) return;
    left = true;
    clearInterval(timer);
    var url = "/api/stats/leave?id=" + encodeURIComponent(visitorId);
    try {
      if (navigator.sendBeacon) {
        // sendBeacon は本文の Content-Type が制限されるので、IDはURLで渡す
        if (navigator.sendBeacon(url, new Blob([], { type: "text/plain;charset=UTF-8" }))) return;
      }
    } catch (_) {}
    try {
      fetch(url, { method: "POST", cache: "no-store", keepalive: true }).catch(function () {});
    } catch (_) {}
  }

  window.addEventListener("pagehide", leave);
  window.addEventListener("beforeunload", leave);

  // 戻るボタンで復帰（bfcache）したときは、数え直しを再開する
  window.addEventListener("pageshow", function () {
    if (!left) return;
    left = false;
    clearInterval(timer);
    timer = setInterval(function () { beat(false); }, HEARTBEAT_MS);
    beat(false);
  });
})();
