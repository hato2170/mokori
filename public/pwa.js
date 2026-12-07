/* ============================================================
   mokori PWA 共通スクリプト
   - Service Worker の登録（ホーム画面アプリとして起動・オフライン表示）
   - タップ時の青いハイライト／ダブルタップ拡大を抑える（見た目は変えない）
   - ホーム画面アプリ（standalone）で入力欄をタップしたときの自動ズーム防止
   画面上に案内ポップアップ等は一切出さない。
   ============================================================ */
(function () {
  "use strict";

  var secure = location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1";

  if (secure && "serviceWorker" in navigator) {
    var register = function () {
      try {
        navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(function () {});
      } catch (_) {}
    };
    if (document.readyState === "complete") register();
    else window.addEventListener("load", register, { once: true });
  }

  var css = [
    "button,a,[onclick],label,select,textarea,input{-webkit-tap-highlight-color:transparent;}",
    "button,a,[onclick],input[type=button],input[type=submit]{touch-action:manipulation;}",
    /* standalone（ホーム画面アプリ）で入力欄をタップした時にiOSが勝手にズームするのを防ぐ。
       ブラウザ表示のときは今までどおりの文字サイズのまま。 */
    "@media (display-mode:standalone){input,textarea,select{font-size:16px;}}"
  ].join("");

  function injectCss() {
    if (document.getElementById("pwa-touch-css")) return;
    var s = document.createElement("style");
    s.id = "pwa-touch-css";
    s.appendChild(document.createTextNode(css));
    (document.head || document.documentElement).appendChild(s);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", injectCss, { once: true });
  } else {
    injectCss();
  }
})();
