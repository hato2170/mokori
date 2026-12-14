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
    ".stats-mount[data-align='start'] .mk-stats{margin:8px 14px 2px;}",
    ".mk-stats{display:flex;align-items:stretch;border-radius:16px;overflow:hidden;",
    "background:linear-gradient(135deg,rgba(255,255,255,.8),rgba(255,255,255,.42));",
    "border:1px solid rgba(255,255,255,.85);",
    "box-shadow:0 6px 18px rgba(66,66,57,.07),inset 0 1px 0 rgba(255,255,255,.95);",
    "backdrop-filter:blur(16px) saturate(180%);-webkit-backdrop-filter:blur(16px) saturate(180%);",
    "font-family:-apple-system,BlinkMacSystemFont,'Hiragino Sans','Noto Sans JP',sans-serif;}",
    ".mk-item{flex:1 1 0;min-width:0;padding:8px 4px 9px;text-align:center;display:flex;flex-direction:column;gap:3px;align-items:center;justify-content:center;}",
    ".mk-item + .mk-item{border-left:1px solid rgba(66,66,57,.08);}",
    ".mk-label{display:inline-flex;align-items:center;gap:4px;font-size:10.5px;line-height:1;color:#8b8b82;letter-spacing:.2px;white-space:nowrap;}",
    ".mk-value{display:inline-flex;align-items:baseline;gap:2px;line-height:1;white-space:nowrap;}",
    ".mk-value b{font-weight:700;font-size:15px;color:#2f2f2a;font-variant-numeric:tabular-nums;display:inline-block;}",
    ".mk-value small{font-size:9.5px;color:#9b9b92;font-weight:600;}",
    ".mk-item.online .mk-value b{color:#16a34a;}",
    ".mk-dot{position:relative;width:7px;height:7px;border-radius:50%;background:#22c55e;flex:0 0 auto;",
    "box-shadow:0 0 0 0 rgba(34,197,94,.55);animation:mkPulse 1.9s ease-out infinite;}",
    "@keyframes mkPulse{0%{box-shadow:0 0 0 0 rgba(34,197,94,.5);}70%{box-shadow:0 0 0 8px rgba(34,197,94,0);}100%{box-shadow:0 0 0 0 rgba(34,197,94,0);}}",
    ".mk-bump{animation:mkBump .5s ease;}",
    "@keyframes mkBump{0%{transform:translateY(0);opacity:1;}35%{transform:translateY(-3px);opacity:.45;}100%{transform:translateY(0);opacity:1;}}",
    "@media (max-width:360px){.mk-label{font-size:9.5px;}.mk-value b{font-size:13.5px;}.mk-item{padding:7px 3px 8px;}}",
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
    '<div class="mk-item online" title="直近45秒以内にこのサイトを見ている人">' +
      '<span class="mk-label"><span class="mk-dot" aria-hidden="true"></span>今見てる人</span>' +
      '<span class="mk-value"><b data-stat="online">–</b><small>人</small></span>' +
    "</div>" +
    '<div class="mk-item" title="これまでの訪問回数">' +
      '<span class="mk-label">👀 累計</span>' +
      '<span class="mk-value"><b data-stat="total">–</b><small>回</small></span>' +
    "</div>" +
    '<div class="mk-item" title="今日（日本時間）の訪問回数">' +
      '<span class="mk-label">📅 今日</span>' +
      '<span class="mk-value"><b data-stat="today">–</b><small>回</small></span>' +
    "</div>";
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
