# ☁️ D1自動切替（Firestoreが1日5万読み取りの上限に達してもアプリを止めない）

## これは何か

もこり（mokori）は普段 Firebase Firestore にデータを保存しています。
Firestore の無料枠は **1日5万回の読み取り**で、使い切ると全部の読み込みが
`code 8 / RESOURCE_EXHAUSTED` で失敗し、ログインもトーク一覧もメッセージも
止まって見えます。

そこで、**Cloudflare D1（無料枠が別枠）に同じデータを写しておき、
上限に達したら自動で D1 側に切り替えて動き続ける**ようにしました。

```
アプリ / ブラウザ
      │  （ログイン認証は今までどおり Firebase Auth）
      ▼
 mokori01 / mokori02 (server.js)
      │            └─ lib/d1-fallback.js
      │                  ├─ 通常時: Firestore に読み書き＋D1へ複製
      │                  └─ 上限時: D1 から読み、書きは両方へ
      ▼                                   │
 Firebase Firestore                 Cloudflare D1
 (1日5万読み取り)                    Worker: mokori-d1-mirror
                                     DB: mokori-d1
```

## 動きかた

1. **二重保存（常時）**
   - Firestore へ書き込むたびに、同じ内容を D1 へも送る（`docs/put` / `docs/patch`）。
   - Firestore から**読んだ**ドキュメントも、10分に1回を上限に D1 へ写す
     （読みながら複製するので、書き込みの少ないデータも D1 が新しくなる）。

2. **自動切替**
   - `code 8` / `RESOURCE_EXHAUSTED` / `Quota exceeded` を検知すると D1モードに入る。
   - D1モードでは読み取りは全部 D1 から返す（ログイン・トーク一覧・メッセージ・
     既読・プロフィール・友達など、`db` を通るものすべて）。
   - 書き込みは **Firestore（成功すれば）＋D1（必ず）**。Firestore が拒否した分は
     D1 の「保留操作(pending)」に積む。

3. **自動復帰**
   - D1モード中は3分ごとに Firestore の生存確認（1件だけ読む）をする。
   - 回復していたら、保留操作を Firestore へ順番に反映してから通常運転に戻る。

## 環境変数（Render）

| 変数 | 例 | 説明 |
| --- | --- | --- |
| `D1_MIRROR_URL` | `https://mokori-d1-mirror.<Cloudflareのアカウント名>.workers.dev` | Worker のURL |
| `D1_MIRROR_SECRET` | （ランダムな長い文字列） | Worker と同じ共有シークレット |

未設定のときは、これまでどおり Firestore だけで動きます（何も壊れません）。

## 状態の見かた

- `GET /api/health` … `d1Configured` / `d1FallbackActive` / `d1FallbackReason` /
  `d1Stats`（複製件数・エラー数など）。`dbReason` が `quota` のときは
  `dbMessage` に「1日の読み取り上限（5万回）に達しました。D1の予備データで
  自動運転中です。」が入る。
- `GET /api/config` … `d1FallbackActive` と `quotaMessage`（画面表示用）。
- `/status.html` … 「D1予備バックアップ」の行で ON/OFF と複製件数が見える。
- `GET /api/admin/d1` … 管理者向けの詳しい状態。

## 管理用API（管理者ログインが必要）

| メソッド | パス | 説明 |
| --- | --- | --- |
| GET | `/api/admin/d1` | 状態（D1モードか・件数・エラー） |
| POST | `/api/admin/d1/backfill` | Firestore の既存データを D1 へ一括複製（初回・再同期） |
| POST | `/api/admin/d1/flush` | 保留操作を Firestore へ反映 |
| POST | `/api/admin/d1/simulate` | 疑似的にD1モードへ（`{"seconds":300}` ／ `{"off":true}` で戻す） |

## 自己診断（ログイン不要・シークレットが必要）

```bash
curl -s -X POST https://mokori01.onrender.com/api/d1/selftest \
  -H "x-d1-key: $D1_MIRROR_SECRET" -H "content-type: application/json" -d '{}'
```

D1とFirestoreの件数、D1からの読み取り時間、書き込み→読み直し→削除の確認、
現在のモードを JSON で返します（個人情報は含みません）。

オプション:

| body | 説明 |
| --- | --- |
| `{"backfill":true}` | Firestoreの既存データをD1へ一括複製（初回・再同期） |
| `{"seconds":120}` | その秒数だけ疑似的にD1モードへ入る（既定120秒） |
| `{"force":false}` | モードを切り替えずに状態だけ調べる |

## 検証用アカウントの後片付け（テスト用の名前だけ）

```bash
curl -s -X POST https://mokori01.onrender.com/api/d1/cleanup-user \
  -H "x-d1-key: $D1_MIRROR_SECRET" -H "content-type: application/json" \
  -d '{"username":"d1testxxxxx"}'
```

`d1test…` / `d1chk…` / `d1e2e…` / `test…` で始まる名前だけ消せます
（本物のアカウントに触れないようにするため）。削除範囲は「そのアカウントの
ユーザー情報・ログイン情報・自分専用ルーム（keep/ai）」だけで、
みんなのトークやメッセージは消しません。

## 注意点

- 写真データなど1件が900KBを超えるドキュメントは D1 に複製しません
  （D1の1行の上限に収まらないため）。その項目はFirestore復旧後に元に戻ります。
- D1の無料枠は「1日500万行読み取り／10万行書き込み」。通常運用では
  サーバー内のメモリキャッシュが効くので、この範囲に収まります。
- Worker のソースは `work/d1mirror/worker.js`（Cloudflare側）で、
  `repo_mokori` には含めていません（APIトークンで Worker へ直接デプロイ）。
- テスト: `node tests/d1-fallback.test.js`（FirestoreとD1をメモリで再現した13ケース、ネット不要）
