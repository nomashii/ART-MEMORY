# ART MEMORY Supabaseセットアップ手順（移行・第1段階）

ART MEMORYのデータを、将来Discord Activityと共有できるようSupabaseへ移す準備です。
この段階ではBotの動きは今まで通り（JSON保存のまま）で、Supabase側の入れ物だけ先に用意します。

> **大事な注意**
> - service role キーは全データに触れる強いキーです。**チャット・GitHub・スクリーンショットに貼らないでください。** 置き場所はBotフォルダの `.env` だけです。
> - `.env` は `.gitignore` で除外済みなので、GitHubには上がりません。

## 1. Supabaseプロジェクトを作る

1. [Supabase](https://supabase.com/dashboard) にログインする
2. 「New project」を押す
3. プロジェクト名は `art-memory` など分かりやすい名前、データベースパスワードは強めのものを設定して控えておく
4. リージョンは近い場所（Northeast Asia (Tokyo) があればそれ）を選ぶ
5. 作成が終わるまで少し待つ

※ 無料プランは2プロジェクトまでです。My-Digital-Museumと合わせて2つになります。
※ 無料プランは約1週間使わないとプロジェクトが一時停止します。その場合はダッシュボードで「Resume」を押せば戻ります。

## 2. SQLを実行する

1. 左メニューの「SQL Editor」を開く
2. 「New query」を押す
3. このリポジトリの `supabase-setup.sql` の中身を全部コピーして貼り付ける
4. 「Run」を押す
5. 成功したら、左メニューの「Table Editor」に `artworks` などのテーブルが並んでいることを確認する

このSQLは何度実行しても既存データは消えません。テーブル作成と、画像用バケット `artwork-images`（非公開）の作成まで含んでいます。

## 3. バケットを確認する

1. 左メニューの「Storage」を開く
2. `artwork-images` というバケットがあり、Publicではなく **Private** になっていることを確認する

## 4. `.env` に追記する

1. 左メニューの「Project Settings」→「API」を開く
2. 「Project URL」と「service_role」のキーをコピーする
3. Botフォルダの `.env` に、次の3行を追記する（値は自分のプロジェクトのもの）

```dotenv
SUPABASE_URL=https://xxxxxxxxxxxx.supabase.co
SUPABASE_SERVICE_ROLE_KEY=ここにservice_roleキー
DATA_BACKEND=json
```

- `DATA_BACKEND=json` の間は今まで通りJSON保存で動きます。Supabaseへ切り替えるのは後の段階です。
- キーを貼るのはこの `.env` だけです。チャットには貼らないでください。

## ここまでで完了です

Botを再起動して、いつも通り「志乃、メニューだして！」などが動けば第1段階は完了です。
次の段階（移行スクリプト）で、今のJSONデータをSupabaseへ移します。
