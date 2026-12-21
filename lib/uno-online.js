"use strict";

const crypto = require("node:crypto");

const ROOM_COLLECTION = "sheet_sessions";
const PRIVATE_COLLECTION = "uno_private";
const COLORS = ["red", "blue", "green", "yellow"];
const WILD_COLORS = new Set(COLORS);

function createUnoDeck() {
  const deck = [];
  let id = 0;
  for (const color of COLORS) {
    deck.push({ id: `c_${id++}`, color, value: "0" });
    for (let n = 1; n <= 9; n++) {
      deck.push({ id: `c_${id++}`, color, value: String(n) });
      deck.push({ id: `c_${id++}`, color, value: String(n) });
    }
    for (const value of ["skip", "reverse", "draw2"]) {
      deck.push({ id: `c_${id++}`, color, value });
      deck.push({ id: `c_${id++}`, color, value });
    }
  }
  for (let n = 0; n < 4; n++) {
    deck.push({ id: `c_${id++}`, color: "wild", value: "wild" });
    deck.push({ id: `c_${id++}`, color: "wild", value: "wild4" });
  }
  return deck;
}

function shuffleUnoDeck(cards) {
  const deck = [...cards];
  for (let i = deck.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function normalizePlayers(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  return value.filter((item) => item && typeof item.uid === "string" && item.uid && !seen.has(item.uid) && seen.add(item.uid))
    .slice(0, 4)
    .map((item) => ({
      uid: item.uid,
      name: String(item.name || "プレイヤー").replace(/[\u0000-\u001f]/g, "").slice(0, 32) || "プレイヤー",
      cardCount: Number.isSafeInteger(item.cardCount) && item.cardCount >= 0 ? item.cardCount : 0
    }));
}

function createUnoOnlineRound(players) {
  const deck = shuffleUnoDeck(createUnoDeck());
  const hands = {};
  const nextPlayers = normalizePlayers(players).map((player) => {
    const hand = [];
    for (let i = 0; i < 7 && deck.length > 0; i++) hand.push(deck.pop());
    hands[player.uid] = hand;
    return { ...player, cardCount: hand.length };
  });
  let topCard = deck.pop() || null;
  while (topCard && topCard.color === "wild") {
    deck.unshift(topCard);
    topCard = deck.pop() || null;
  }
  return {
    room: {
      players: nextPlayers,
      deckCount: deck.length,
      discardPile: topCard ? [topCard] : [],
      topCard,
      activeColor: topCard ? topCard.color : null,
      turnIndex: 0,
      direction: 1,
      winnerName: null
    },
    privateState: { deck, hands, drewByUid: null }
  };
}

function publicRoom(room) {
  const result = { ...(room || {}) };
  delete result.deck;
  delete result.hands;
  delete result.privateState;
  return result;
}

function isUnoPlayable(card, topCard, activeColor) {
  if (!card) return false;
  if (!topCard) return true;
  if (card.color === "wild") return true;
  if (card.color === (activeColor || topCard.color)) return true;
  return card.value === topCard.value;
}

function fail(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

function cleanName(value) {
  return String(value || "プレイヤー").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 32) || "プレイヤー";
}

function validRoomId(value) {
  return typeof value === "string" && value.length <= 180 && /^uno_(?:rand|inv|pass)_[^/\\\u0000-\u001f]+$/.test(value);
}

function memberOf(room, uid) {
  const players = normalizePlayers(room && room.players);
  const members = Array.isArray(room && room.memberUids) ? room.memberUids : players.map((player) => player.uid);
  return members.includes(uid) || players.some((player) => player.uid === uid);
}

function privateStateFrom(room, privateDoc) {
  if (privateDoc && Array.isArray(privateDoc.deck) && privateDoc.hands && typeof privateDoc.hands === "object") {
    return {
      deck: privateDoc.deck,
      hands: privateDoc.hands,
      drewByUid: typeof privateDoc.drewByUid === "string" ? privateDoc.drewByUid : null
    };
  }
  if (room && Array.isArray(room.deck) && room.hands && typeof room.hands === "object") {
    return { deck: room.deck, hands: room.hands, drewByUid: null };
  }
  return null;
}

function makeView(room, privateState, uid) {
  return {
    room: publicRoom(room),
    hand: Array.isArray(privateState.hands && privateState.hands[uid]) ? privateState.hands[uid] : [],
    drewThisTurn: privateState.drewByUid === uid
  };
}

function registerUnoRoutes(app, { admin, requireLogin }) {
  if (!app || !admin || typeof requireLogin !== "function") throw new TypeError("UNO route dependencies are missing");
  let store;
  try {
    store = admin.firestore();
  } catch (_) {
    const unavailable = (_req, res) => res.status(503).json({ error: "Firebase is not configured on this server.", code: "firebase_unavailable" });
    app.get("/api/games/uno", requireLogin, unavailable);
    app.post("/api/games/uno/:roomId/join", requireLogin, unavailable);
    app.get("/api/games/uno/:roomId", requireLogin, unavailable);
    app.post("/api/games/uno/:roomId/:action", requireLogin, unavailable);
    return { migrateLegacyRooms: async () => 0 };
  }

  function refs(roomId) {
    return {
      roomRef: store.collection(ROOM_COLLECTION).doc(roomId),
      privateRef: store.collection(PRIVATE_COLLECTION).doc(roomId)
    };
  }

  function roomIdFromRequest(req) {
    if (!validRoomId(req.params.roomId)) throw fail(400, "invalid_room", "部屋番号が正しくありません。");
    return req.params.roomId;
  }

  function readRoomAndPrivate(tx, roomRef, privateRef) {
    return Promise.all([tx.get(roomRef), tx.get(privateRef)]);
  }

  async function migrateLegacyRooms() {
    const snapshot = await store.collection(ROOM_COLLECTION).where("game", "==", "uno").get();
    let migrated = 0;
    for (const item of snapshot.docs) {
      await store.runTransaction(async (tx) => {
        const roomRef = item.ref;
        const privateRef = store.collection(PRIVATE_COLLECTION).doc(item.id);
        const [roomSnap, privateSnap] = await readRoomAndPrivate(tx, roomRef, privateRef);
        if (!roomSnap.exists) return;
        const raw = roomSnap.data() || {};
        let secret = privateStateFrom(raw, privateSnap.exists ? privateSnap.data() : null);
        let room = publicRoom(raw);
        if (!secret) {
          const players = normalizePlayers(raw.players);
          if (!players.length) return;
          const round = createUnoOnlineRound(players);
          secret = round.privateState;
          room = {
            ...room,
            ...round.room,
            game: "uno",
            status: "waiting",
            memberUids: players.map((player) => player.uid),
            hostUid: raw.hostUid || players[0].uid,
            winnerName: null,
            lastAction: "UNOの非公開データをサーバーへ移しました。ホストの開始を待っています。",
            updatedAt: Date.now()
          };
        }
        room.deckCount = Array.isArray(secret.deck) ? secret.deck.length : 0;
        tx.set(privateRef, secret);
        tx.set(roomRef, room);
        migrated++;
      });
    }
    console.log(`[uno] migrated private state for ${migrated} rooms`);
  }

  const migrationTimer = setTimeout(() => {
    migrateLegacyRooms().catch((error) => console.error("[uno] room migration failed:", error && error.code || "error"));
  }, 1000);
  if (migrationTimer.unref) migrationTimer.unref();

  app.post("/api/games/uno/:roomId/join", requireLogin, async (req, res) => {
    try {
      const roomId = roomIdFromRequest(req);
      const uid = req.user && req.user.uid;
      if (!uid) throw fail(401, "login_required", "ログインしてください。");
      const name = cleanName(req.body && req.body.name);
      const isPublic = !!(req.body && req.body.isPublic);
      const { roomRef, privateRef } = refs(roomId);
      const view = await store.runTransaction(async (tx) => {
        const [roomSnap, privateSnap] = await readRoomAndPrivate(tx, roomRef, privateRef);
        if (!roomSnap.exists) {
          const round = createUnoOnlineRound([{ uid, name, cardCount: 7 }]);
          const room = {
            game: "uno",
            isPublic,
            hostUid: uid,
            status: "waiting",
            players: round.room.players,
            memberUids: [uid],
            ...round.room,
            lastAction: "対戦相手の参加を待っています...",
            updatedAt: Date.now()
          };
          tx.set(roomRef, room);
          tx.set(privateRef, round.privateState);
          return makeView(room, round.privateState, uid);
        }

        const raw = roomSnap.data() || {};
        let room = publicRoom(raw);
        let secret = privateStateFrom(raw, privateSnap.exists ? privateSnap.data() : null);
        if (!secret) throw fail(409, "room_state_missing", "この部屋のゲーム状態を読み込めません。");
        let players = normalizePlayers(room.players);
        if (players.some((player) => player.uid === uid)) {
          room.deckCount = secret.deck.length;
          tx.set(roomRef, room);
          if (!privateSnap.exists) tx.set(privateRef, secret);
          return makeView(room, secret, uid);
        }
        if (room.status !== "waiting") throw fail(409, "room_closed", "この部屋はすでに対戦中か終了しています。");
        if (players.length >= 4) throw fail(409, "room_full", "このルームはすでに満員です。");

        const deck = [...secret.deck];
        const hand = [];
        for (let i = 0; i < 7 && deck.length > 0; i++) hand.push(deck.pop());
        players = [...players, { uid, name, cardCount: hand.length }];
        secret = {
          ...secret,
          deck,
          hands: { ...(secret.hands || {}), [uid]: hand },
          drewByUid: null
        };
        room = {
          ...room,
          players,
          memberUids: [...new Set([...(Array.isArray(room.memberUids) ? room.memberUids : []), uid])],
          deckCount: deck.length,
          lastAction: `🎉 ${name} さんが参加しました！ホストの開始を待っています。`,
          updatedAt: Date.now()
        };
        tx.set(roomRef, room);
        tx.set(privateRef, secret);
        return makeView(room, secret, uid);
      });
      res.json(view);
    } catch (error) {
      res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "UNOの部屋に接続できませんでした。", code: error.code || "uno_error" });
    }
  });

    app.get("/api/games/uno", requireLogin, async (req, res) => {
    try {
      const uid = req.user && req.user.uid;
      if (!uid) throw fail(401, "login_required", "ログインしてください。");
      const snapshot = await store.collection(ROOM_COLLECTION).where("game", "==", "uno").get();
      const rooms = snapshot.docs
        .map((item) => ({ id: item.id, room: publicRoom(item.data() || {}) }))
        .filter((entry) => entry.room.isPublic === true && entry.room.status === "waiting" && normalizePlayers(entry.room.players).length < 4);
      res.setHeader("Cache-Control", "no-store");
      res.json({ rooms });
    } catch (error) {
      res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "対戦相手を探せませんでした。", code: error.code || "uno_error" });
    }
  });

app.get("/api/games/uno/:roomId", requireLogin, async (req, res) => {
    try {
      const roomId = roomIdFromRequest(req);
      const uid = req.user && req.user.uid;
      const { roomRef, privateRef } = refs(roomId);
      const [roomSnap, privateSnap] = await Promise.all([roomRef.get(), privateRef.get()]);
      if (!roomSnap.exists) throw fail(404, "room_missing", "ルームが削除されました。");
      const room = roomSnap.data() || {};
      if (!uid || !memberOf(room, uid)) throw fail(403, "not_a_member", "このルームには参加していません。");
      const secret = privateStateFrom(room, privateSnap.exists ? privateSnap.data() : null);
      if (!secret) throw fail(409, "room_state_missing", "この部屋のゲーム状態を読み込めません。");
      res.json(makeView(room, secret, uid));
    } catch (error) {
      res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "UNOの状態を読み込めませんでした。", code: error.code || "uno_error" });
    }
  });

  app.post("/api/games/uno/:roomId/:action", requireLogin, async (req, res) => {
    try {
      const roomId = roomIdFromRequest(req);
      const uid = req.user && req.user.uid;
      if (!uid) throw fail(401, "login_required", "ログインしてください。");
      const action = req.params.action;
      const { roomRef, privateRef } = refs(roomId);
      const view = await store.runTransaction(async (tx) => {
        const [roomSnap, privateSnap] = await readRoomAndPrivate(tx, roomRef, privateRef);
        if (!roomSnap.exists) throw fail(404, "room_missing", "ルームが削除されました。");
        const raw = roomSnap.data() || {};
        let room = publicRoom(raw);
        let secret = privateStateFrom(raw, privateSnap.exists ? privateSnap.data() : null);
        if (!secret) throw fail(409, "room_state_missing", "この部屋のゲーム状態を読み込めません。");
        if (!memberOf(room, uid)) throw fail(403, "not_a_member", "このルームには参加していません。");
        const players = normalizePlayers(room.players);
        const currentIndex = Number.isInteger(room.turnIndex) ? room.turnIndex : 0;
        const currentPlayer = players[currentIndex];

        if (action === "start") {
          if ((room.hostUid || players[0] && players[0].uid) !== uid) throw fail(403, "host_required", "ホストだけが対戦を開始できます。");
          if (room.status !== "waiting" || players.length < 2) throw fail(409, "cannot_start", "2人以上の待機中ルームで開始できます。");
          room = { ...room, status: "playing", lastAction: "🎮 ホストが対戦を開始しました！", updatedAt: Date.now() };
        } else if (action === "play") {
          if (room.status !== "playing" || !currentPlayer || currentPlayer.uid !== uid) throw fail(409, "not_your_turn", "今はあなたの番ではありません。");
          const cardIndex = req.body && req.body.cardIndex;
          const hand = Array.isArray(secret.hands && secret.hands[uid]) ? [...secret.hands[uid]] : [];
          if (!Number.isSafeInteger(cardIndex) || cardIndex < 0 || cardIndex >= hand.length) throw fail(400, "invalid_card", "カードの指定が正しくありません。");
          const card = hand[cardIndex];
          if (!isUnoPlayable(card, room.topCard, room.activeColor)) throw fail(409, "unplayable_card", "そのカードは出せません。");
          const chosen = req.body && req.body.chosenWildColor;
          if (card.color === "wild" && !WILD_COLORS.has(chosen)) throw fail(400, "invalid_color", "ワイルドカードの色を選んでください。");
          hand.splice(cardIndex, 1);
          secret.hands = { ...(secret.hands || {}), [uid]: hand };
          const updatedPlayers = players.map((player) => player.uid === uid ? { ...player, cardCount: hand.length } : player);
          const pIndex = updatedPlayers.findIndex((player) => player.uid === uid);
          const name = updatedPlayers[pIndex] && updatedPlayers[pIndex].name || "プレイヤー";
          const activeColor = card.color === "wild" ? chosen : card.color;
          let discardPile = [...(Array.isArray(room.discardPile) ? room.discardPile : [])];
          if (room.topCard) discardPile.push(room.topCard);
          room = { ...room, players: updatedPlayers, topCard: card, activeColor, discardPile, updatedAt: Date.now() };
          secret.drewByUid = null;

          if (hand.length === 0) {
            room.status = "finished";
            room.winnerName = name;
            room.lastAction = `🎉 ${name}の勝利！手札がゼロになりました！`;
          } else {
            let direction = room.direction === -1 ? -1 : 1;
            let skipNext = false;
            let drawCount = 0;
            let actionMessage = `${name}がカードを出しました！`;
            if (card.value === "reverse") {
              if (updatedPlayers.length === 2) skipNext = true;
              else { direction = -direction; actionMessage += "【回り順逆転！】"; }
            } else if (card.value === "skip") { skipNext = true; actionMessage += "【スキップ発動！】"; }
            else if (card.value === "draw2") { skipNext = true; drawCount = 2; actionMessage += "【次の人が2枚ドロー＆スキップ！】"; }
            else if (card.value === "wild4") { skipNext = true; drawCount = 4; actionMessage += "【次の人が4枚ドロー＆スキップ！】"; }
            let nextIndex = (currentIndex + direction + updatedPlayers.length) % updatedPlayers.length;
            if (drawCount) {
              let deck = [...secret.deck];
              if (!deck.length && room.discardPile.length) {
                deck = shuffleUnoDeck(room.discardPile);
                room.discardPile = [];
              }
              const target = updatedPlayers[nextIndex];
              const targetHand = [...(secret.hands[target.uid] || [])];
              for (let i = 0; i < drawCount && deck.length; i++) targetHand.push(deck.pop());
              secret.hands[target.uid] = targetHand;
              secret.deck = deck;
              updatedPlayers[nextIndex] = { ...target, cardCount: targetHand.length };
              room.players = updatedPlayers;
              room.deckCount = deck.length;
            }
            if (skipNext) nextIndex = (nextIndex + direction + updatedPlayers.length) % updatedPlayers.length;
            room.turnIndex = nextIndex;
            room.direction = direction;
            room.lastAction = hand.length === 1 ? `📢 ${name}「UNO！」残り1枚！` : actionMessage;
          }
        } else if (action === "draw") {
          if (room.status !== "playing" || !currentPlayer || currentPlayer.uid !== uid) throw fail(409, "not_your_turn", "今はあなたの番ではありません。");
          if (secret.drewByUid === uid) throw fail(409, "already_drew", "すでに山札を引いています。パスするかカードを出してください。");
          let deck = [...secret.deck];
          let discardPile = [...(Array.isArray(room.discardPile) ? room.discardPile : [])];
          if (!deck.length && discardPile.length) { deck = shuffleUnoDeck(discardPile); discardPile = []; }
          if (!deck.length) throw fail(409, "deck_empty", "山札がありません。");
          const hand = [...(secret.hands[uid] || []), deck.pop()];
          secret = { ...secret, deck, hands: { ...secret.hands, [uid]: hand }, drewByUid: uid };
          room = {
            ...room,
            discardPile,
            deckCount: deck.length,
            players: players.map((player) => player.uid === uid ? { ...player, cardCount: hand.length } : player),
            lastAction: `${currentPlayer.name || "プレイヤー"}が山札を1枚引きました`,
            updatedAt: Date.now()
          };
        } else if (action === "pass") {
          if (room.status !== "playing" || !currentPlayer || currentPlayer.uid !== uid) throw fail(409, "not_your_turn", "今はあなたの番ではありません。");
          if (secret.drewByUid !== uid) throw fail(409, "draw_first", "パスする前に山札を1枚引いてください。");
          const direction = room.direction === -1 ? -1 : 1;
          room = {
            ...room,
            turnIndex: (currentIndex + direction + players.length) % players.length,
            lastAction: `${currentPlayer.name || "プレイヤー"}がパスしました`,
            updatedAt: Date.now()
          };
          secret.drewByUid = null;
        } else if (action === "restart") {
          if ((room.hostUid || players[0] && players[0].uid) !== uid) throw fail(403, "host_required", "ホストだけが再戦を開始できます。");
          if (room.status !== "finished" || players.length < 2) throw fail(409, "cannot_restart", "終了した2人以上の部屋で再戦できます。");
          const round = createUnoOnlineRound(players);
          room = {
            ...room,
            ...round.room,
            status: "playing",
            memberUids: players.map((player) => player.uid),
            lastAction: "🎮 ホストが新しい対戦を始めました！",
            updatedAt: Date.now()
          };
          secret = round.privateState;
        } else if (action === "leave") {
          const remaining = players.filter((player) => player.uid !== uid);
          if (!remaining.length) {
            tx.delete(roomRef);
            tx.delete(privateRef);
            return null;
          }
          const round = createUnoOnlineRound(remaining);
          room = {
            ...room,
            ...round.room,
            hostUid: (room.hostUid || players[0] && players[0].uid) === uid ? remaining[0].uid : room.hostUid,
            memberUids: remaining.map((player) => player.uid),
            status: "waiting",
            lastAction: "参加者が退出しました。ホストの開始を待っています。",
            updatedAt: Date.now()
          };
          secret = round.privateState;
        } else {
          throw fail(404, "unknown_action", "UNOの操作が正しくありません。");
        }

        room.deckCount = Array.isArray(secret.deck) ? secret.deck.length : Number(room.deckCount) || 0;
        tx.set(roomRef, publicRoom(room));
        tx.set(privateRef, secret);
        return makeView(room, secret, uid);
      });
      res.json(view || { left: true });
    } catch (error) {
      res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "UNOの操作に失敗しました。", code: error.code || "uno_error" });
    }
  });

  return { migrateLegacyRooms };
}

module.exports = {
  registerUnoRoutes,
  createUnoDeck,
  shuffleUnoDeck,
  createUnoOnlineRound,
  publicRoom,
  isUnoPlayable
};
