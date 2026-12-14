# ツリーTodo

ビルド不要。`index.html` をブラウザで開くだけで動く。データはブラウザの localStorage に保存される。

## 機能
- 大項目 › 中項目 › 小項目 …… と階層は無制限
- 項目を ▶ で開くと ＋ ボタンが出て、その下に項目を追加できる（Enterで連続追加、Escで閉じる）
- 🔗 で「前提項目」を設定：前提が全部完了するまでチェック不可（グレー＋🔒）、全部完了すると薄い緑になり「着手OK」
  - 逆方向の「この項目を待っている項目」も表示。名前クリックでその項目へジャンプ
  - 循環する関連は設定できないようにしている
- 📝 で項目ごとのメモ（自動保存）
- ダブルクリック or ✎ で名前変更、🗑 で配下ごと削除
- JSONでエクスポート／インポート

## PC・スマホ同期（任意）
同じ「合言葉」を入れた端末どうしでデータを同期する。Vercel にデプロイしている場合のみ動く（`api/sync.js`）。

### セットアップ（初回のみ）
1. Vercel のプロジェクト → **Storage** → **Upstash（Redis）** を作成してこのプロジェクトに接続
   （環境変数 `KV_REST_API_URL` / `KV_REST_API_TOKEN` が自動で入る。`UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`、通常の Redis の `REDIS_URL` でも可）
2. **Redeploy**（環境変数は再デプロイ後に反映される）

### 使い方
- 1台目：右上「同期」→「QRを出す」（合言葉は自動生成）
- 2台目：右上「同期」→「QRを読み取る」で1台目のQRをカメラで読む（標準カメラで読む・同期用リンクを開く・合言葉欄に貼り付けるでも可）
- 両方の端末にデータがあるときは「両方の項目を合わせる」を選べる。置き換えた場合も元のデータは自動でバックアップされ、同期画面から戻せる
- iPhone のホーム画面アプリは Safari と保存領域が別なので、ホーム画面アプリ内の「QRを読み取る」を使うこと
- 合言葉を知っている人は中身を読み書きできる。人に教えないこと

## 同梱ライブラリ
- `vendor/qrcode.js`：[qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) v2.0.4（MIT License, (c) Kazuhiko Arase）
- `vendor/jsQR.js`：[jsQR](https://github.com/cozmo/jsQR) v1.4.0（Apache License 2.0。全文は `vendor/jsQR.LICENSE`）
