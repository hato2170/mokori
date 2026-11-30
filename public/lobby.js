/* ====================================================
   🛋 待合室（ロビー）
   ・部屋一覧 / 作成 / 参加 / 準備OK / ホスト開始 / 退出 / 再戦
   ・状態はサーバー（/api/games/rooms）が持つので、全員が同じものを見る
   ==================================================== */
(function () {
  const GAME_LABELS = {
    othello: "⚫⚪ オセロ",
    uno: "🎴 UNO",
    daifugo: "🃏 大富豪",
    drawquiz: "🎨 お絵描きクイズ",
    shogi: "♟️ 将棋"
  };
  let lobbyTimer = null;
  let lobbyRoomId = null;
  let lobbyRoom = null;
  let lobbyGameType = null;
  let lobbyLaunched = false;
  let lobbyStarting = false;

  function myUid() {
    return (window.currentUser && window.currentUser.uid) || "";
  }
  function myName() {
    const u = window.currentUser;
    return (u && (u.displayName || u.username)) || "プレイヤー";
  }
  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  // ---------- 部屋一覧 ----------
  async function refreshLobbyList() {
    const box = document.getElementById("lobbyRoomList");
    if (!box) return;
    try {
      const res = await window.api("/api/games/lobby");
      const rooms = (res && res.rooms) || [];
      if (!rooms.length) {
        box.innerHTML = '<div style="padding:6px 0;">いま待っている部屋はありません。右上の「＋ 部屋を作る」からどうぞ。</div>';
        return;
      }
      box.innerHTML = "";
      rooms.forEach((room) => {
        const row = document.createElement("div");
        row.style.cssText = "display:flex;align-items:center;gap:8px;padding:9px 0;border-top:1px solid #1e293b;";
        const info = document.createElement("div");
        info.style.cssText = "flex:1;min-width:0;";
        const players = (room.players || []).map((p) => esc(p.username) + (p.ready ? "✅" : "")).join("・") || "なし";
        info.innerHTML =
          '<div style="color:#f8fafc;font-size:13px;font-weight:600;">' + esc(GAME_LABELS[room.gameType] || room.gameType) +
          ' <span style="color:#64748b;font-weight:400;">' + (room.players || []).length + "/" + room.maxPlayers + "人</span></div>" +
          '<div style="color:#94a3b8;font-size:11.5px;margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' +
          (room.status === "playing" ? "対戦中｜" : "待機中｜") + players + '</div>';
        row.appendChild(info);
        const btn = document.createElement("button");
        btn.style.cssText = "background:" + (room.status === "playing" ? "#334155" : "#16a34a") + ";border:0;color:#fff;padding:7px 14px;border-radius:9px;font-size:12px;font-weight:700;";
        btn.textContent = room.status === "playing" ? "対戦中" : "参加";
        btn.disabled = room.status === "playing";
        if (!btn.disabled) btn.addEventListener("click", () => joinLobbyRoom(room.roomId, room.gameType));
        row.appendChild(btn);
        box.appendChild(row);
      });
    } catch (e) {
      box.innerHTML = '<div style="padding:6px 0;color:#f87171;">一覧を取れませんでした。自動で再試行します。</div>';
    }
  }

  function startLobbyPolling() {
    if (lobbyTimer) clearInterval(lobbyTimer);
    refreshLobbyList();
    lobbyTimer = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      refreshLobbyList();
    }, 4000);
  }
  window.startGameLobby = startLobbyPolling;

  // ---------- 部屋作成 ----------
  window.openLobbyCreate = function () {
    const old = document.getElementById("lobbyCreateModal");
    if (old) old.remove();
    const box = document.createElement("div");
    box.id = "lobbyCreateModal";
    box.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:10050;display:flex;align-items:center;justify-content:center;padding:20px;";
    const card = document.createElement("div");
    card.style.cssText = "width:100%;max-width:340px;background:#0f172a;border:1px solid #24344f;border-radius:16px;padding:16px;color:#f8fafc;";
    card.innerHTML = '<div style="font-weight:700;font-size:15px;margin-bottom:10px;">＋ 部屋を作る</div><div style="color:#94a3b8;font-size:12px;margin-bottom:10px;">遊ぶゲームを選んでください。作った人がホストになります。</div>';
    Object.keys(GAME_LABELS).forEach((type) => {
      const b = document.createElement("button");
      b.textContent = GAME_LABELS[type];
      b.style.cssText = "display:block;width:100%;text-align:left;padding:12px;margin-bottom:8px;border:1px solid #24344f;border-radius:11px;background:#16213a;color:#f8fafc;font-size:14px;";
      b.addEventListener("click", () => createLobbyRoom(type));
      card.appendChild(b);
    });
    const close = document.createElement("button");
    close.textContent = "閉じる";
    close.style.cssText = "width:100%;padding:11px;border:0;border-radius:11px;background:#334155;color:#fff;font-size:13px;margin-top:6px;";
    close.addEventListener("click", () => box.remove());
    card.appendChild(close);
    box.appendChild(card);
    box.addEventListener("click", (e) => { if (e.target === box) box.remove(); });
    document.body.appendChild(box);
  };

  async function createLobbyRoom(gameType) {
    const m = document.getElementById("lobbyCreateModal");
    if (m) m.remove();
    try {
      const res = await window.api("/api/games/rooms", {
        method: "POST",
        body: JSON.stringify({ gameType, username: myName() })
      });
      if (res && res.roomId) {
        await joinLobbyRoom(res.roomId, gameType);
      }
    } catch (e) {
      if (window.showToast) window.showToast("部屋を作れませんでした: " + e.message);
    }
  }

  // ---------- 部屋に入る（待合室） ----------
  async function joinLobbyRoom(roomId, gameType) {
    try {
      const res = await window.api(`/api/games/rooms/${roomId}/join`, {
        method: "POST",
        body: JSON.stringify({ gameType: gameType || "othello", username: myName() })
      });
      lobbyRoomId = roomId;
      lobbyGameType = (res.room && res.room.gameType) || gameType || "othello";
      lobbyRoom = res.room;
      lobbyLaunched = false;
      showLobbyRoom(res.room);
      startRoomPolling();
    } catch (e) {
      if (window.showToast) window.showToast(e.message || "参加できませんでした");
      refreshLobbyList();
    }
  }
  window.joinLobbyRoom = joinLobbyRoom;

  function startRoomPolling() {
    stopRoomPolling();
    lobbyTimer = setInterval(async () => {
      if (!lobbyRoomId) return;
      try {
        const res = await window.api(`/api/games/rooms/${lobbyRoomId}`);
        const room = res && res.room;
        if (!room) { leaveLobby(); return; }
        lobbyRoom = room;
        renderLobbyRoom(room);
        if (room.status === "playing" && !lobbyLaunched) {
          lobbyLaunched = true;
          stopRoomPolling();
          closeLobbyRoomModal();
          window.openGameHub(lobbyGameType, lobbyRoomId);
        }
      } catch (e) {}
    }, 1500);
  }
  function stopRoomPolling() {
    if (lobbyTimer) { clearInterval(lobbyTimer); lobbyTimer = null; }
  }

  function showLobbyRoom(room) {
    closeLobbyRoomModal();
    const wrap = document.createElement("div");
    wrap.id = "lobbyRoomModal";
    wrap.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.72);z-index:10060;display:flex;align-items:flex-start;justify-content:center;padding:24px 16px;overflow-y:auto;";
    const card = document.createElement("div");
    card.id = "lobbyRoomCard";
    card.style.cssText = "width:100%;max-width:380px;background:#0f172a;border:1px solid #24344f;border-radius:18px;padding:16px;color:#f8fafc;";
    wrap.appendChild(card);
    document.body.appendChild(wrap);
    renderLobbyRoom(room);
  }

  function renderLobbyRoom(room) {
    const card = document.getElementById("lobbyRoomCard");
    if (!card || !room) return;
    const isHost = room.hostUid === myUid();
    const players = room.players || [];
    const allReady = players.filter((p) => p.uid !== room.hostUid).every((p) => room.ready && room.ready[p.uid] === true);
    const myReady = !!(room.ready && room.ready[myUid()]);

    card.innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">' +
      '<div style="font-weight:700;font-size:16px;">' + esc(GAME_LABELS[room.gameType] || room.gameType) + ' 待合室</div>' +
      '<button id="lobbyCloseBtn" style="background:#1e293b;border:1px solid #334155;color:#94a3b8;padding:6px 12px;border-radius:8px;font-size:12px;">退出</button>' +
      '</div>' +
      '<div style="color:#94a3b8;font-size:12px;margin-bottom:10px;">' +
      (room.status === "playing" ? "対戦中" : "メンバーがそろったらホストが開始します") +
      '（' + players.length + "/" + (room.maxPlayers || 4) + '人）・第' + (room.round || 1) + '戦</div>' +
      '<div id="lobbyPlayers" style="margin-bottom:12px;"></div>' +
      '<div style="display:flex;gap:8px;">' +
      '<button id="lobbyReadyBtn" style="flex:1;padding:13px;border:0;border-radius:12px;font-size:14px;font-weight:700;background:' + (myReady ? "#334155" : "#16a34a") + ';color:#fff;">' + (myReady ? "準備OKを取り消す" : "準備OK") + '</button>' +
      (isHost ? '<button id="lobbyStartBtn" style="flex:1;padding:13px;border:0;border-radius:12px;font-size:14px;font-weight:700;background:' + (allReady && players.length >= 2 ? "#2563eb" : "#1e293b") + ';color:#fff;"' + (allReady && players.length >= 2 ? "" : " disabled") + '>開始</button>' : "") +
      '</div>' +
      '<div id="lobbyHint" style="color:#64748b;font-size:11.5px;margin-top:10px;line-height:1.6;"></div>';

    const list = card.querySelector("#lobbyPlayers");
    players.forEach((p) => {
      const row = document.createElement("div");
      row.style.cssText = "display:flex;align-items:center;gap:8px;padding:8px 0;border-top:1px solid #1e293b;";
      const ready = room.ready && room.ready[p.uid] === true;
      row.innerHTML = '<div style="flex:1;font-size:13px;">' + esc(p.username) + (p.uid === room.hostUid ? ' <span style="color:#fbbf24;font-size:11px;">ホスト</span>' : "") + (p.uid === myUid() ? ' <span style="color:#60a5fa;font-size:11px;">あなた</span>' : "") + '</div>' +
        '<div style="font-size:12px;color:' + (ready || p.uid === room.hostUid ? "#4ade80" : "#94a3b8") + ';">' + (ready || p.uid === room.hostUid ? "✅ 準備OK" : "⏳ 待機中") + '</div>';
      list.appendChild(row);
    });

    card.querySelector("#lobbyCloseBtn").addEventListener("click", leaveLobby);
    card.querySelector("#lobbyReadyBtn").addEventListener("click", async () => {
      try {
        await window.api(`/api/games/rooms/${lobbyRoomId}/ready`, { method: "POST", body: JSON.stringify({ ready: !myReady }) });
      } catch (e) { if (window.showToast) window.showToast(e.message); }
    });
    const startBtn = card.querySelector("#lobbyStartBtn");
    if (startBtn) {
      startBtn.addEventListener("click", async () => {
        if (lobbyStarting) return;
        lobbyStarting = true;
        try {
          await window.api(`/api/games/rooms/${lobbyRoomId}/start`, { method: "POST" });
        } catch (e) {
          if (window.showToast) window.showToast(e.message);
        } finally {
          lobbyStarting = false;
        }
      });
    }
    const hint = card.querySelector("#lobbyHint");
    if (hint) {
      hint.textContent = players.length < 2
        ? "まだ1人です。トークに招待を送るか、友達に部屋を教えてね。"
        : (allReady ? "全員準備OK！ホストは開始できます。" : "ホスト以外は「準備OK」を押してね。");
    }
  }

  function closeLobbyRoomModal() {
    const m = document.getElementById("lobbyRoomModal");
    if (m) m.remove();
  }

  async function leaveLobby() {
    const roomId = lobbyRoomId;
    stopRoomPolling();
    lobbyRoomId = null;
    lobbyRoom = null;
    closeLobbyRoomModal();
    if (roomId) {
      try { await window.api(`/api/games/rooms/${roomId}/leave`, { method: "POST" }); } catch (_) {}
    }
    refreshLobbyList();
  }
  window.leaveGameLobby = leaveLobby;

  // 再戦（対戦終了後に同じメンバーで待合室へ）
  window.rematchGameRoom = async function (roomId) {
    try {
      await window.api(`/api/games/rooms/${roomId}/rematch`, { method: "POST" });
      joinLobbyRoom(roomId, lobbyGameType);
    } catch (e) {
      if (window.showToast) window.showToast(e.message || "再戦できませんでした");
    }
  };

  // ゲーム広場を開いたら一覧を自動更新
  document.addEventListener("DOMContentLoaded", () => {
    const hub = document.getElementById("gameHubModal");
    if (hub && window.MutationObserver) {
      const mo = new MutationObserver(() => {
        if (!hub.classList.contains("hidden")) startLobbyPolling();
      });
      mo.observe(hub, { attributes: true, attributeFilter: ["class"] });
    }
  });
})();
