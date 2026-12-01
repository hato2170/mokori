# 通話用 TURN（Metered 無料枠）の設定メモ

もこりの音声通話は、これまで公開 STUN だけでつないでいたため、
キャリア回線・学校Wi-Fi・社内ネットワークのように NAT が厳しい回線で
「呼び出しは鳴るのに繋がらない」ことがあった。
2026-12-02 に Metered.ca の無料 TURN を組み込み、通話の通り道を増やした。

## 仕組み

- サーバー: `GET /api/calls/ice-servers`（`requireLogin` 付き）が、TURN の
  **一時クレデンシャル**入り `iceServers` を返す（実体は `lib/turn-ice.js`）。
- クライアント: `public/line_unlimited.js` が発信・着信の両方で
  `RTCPeerConnection` を作る前にこの API を呼ぶ。
- **TURN の API キーはサーバーの環境変数にだけ置く。**
  クライアントの JS・HTML には絶対に書かない（書くと誰でも無料枠を使えてしまう）。
- 環境変数が未設定、または Metered の取得に失敗したときは、
  従来の公開 STUN 4系統に自動でフォールバックする（通話は止まらない）。

## Render の環境変数（mokori01 / mokori02 の両方）

| Key | 値 |
| --- | --- |
| `METERED_TURN_DOMAIN` | `mokori-turn.metered.live` |
| `METERED_TURN_API_KEY` | Metered ダッシュボード → TURN → Credentials → 「Show API Key」の値（**このファイルには書かない**） |

- 値の取得元: https://dashboard.metered.ca/v2/turn/credentials （アカウントは `hatosan2170@gmail.com`）
- mokori02 は Blueprint 管理だが、TURN の2つは `render.yaml` に書かない
  （リポジトリにキーを置かないため）。ダッシュボード側で設定する。

## 無料枠

- Metered TURN Trial: **500MB/月・クレカ不要**・毎月1日にリセット（次の更新 2027-01-01）。
- 使い切っても STUN での通話は残る（TURN 経由の接続だけができなくなる）。
- 増やすときはダッシュボードの TURN プランから（有料）。

## 確認方法

```bash
# 単体テスト（ネットワーク不要）
node tests/turn-ice.test.js

# 本番（ログイン済みの idToken が必要）
curl -H "Authorization: Bearer <idToken>" https://mokori01.onrender.com/api/calls/ice-servers
# → "turn": true と turn:/turns: の url が返ればOK
```
