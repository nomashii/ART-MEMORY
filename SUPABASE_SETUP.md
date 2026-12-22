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

- `SUPABASE_URL` は `https://〇〇.supabase.co` の形です。末尾に `/rest/v1` が
  付いた Data API のURLではありません（移行スクリプトは `/rest/v1` 付きでも
  自動で取り除いて使います）。
- `DATA_BACKEND=json` の間は今まで通りJSON保存で動きます。Supabaseへ切り替えるのは後の段階です。
- キーを貼るのはこの `.env` だけです。チャットには貼らないでください。

## ここまでで完了です

Botを再起動して、いつも通り「志乃、メニューだして！」などが動けば第1段階は完了です。
次の段階（移行スクリプト）で、今のJSONデータをSupabaseへ移します。

---

# 移行・第2段階（移行スクリプト＋件数照合）

今のJSONデータ（`data/*.json`）と画像（`uploads/`）をSupabaseへ移すスクリプト
`scripts/migrate-to-supabase.js` の使い方です。この段階でもBotはまだJSON保存のまま
（`DATA_BACKEND=json`）で、読み取りの切り替えは第3段階で行います。

## 安全の仕組み

- **既定は dry-run（読み取り専用）** です。何も変更せず、件数と関連付けの
  整合性（存在しないID参照、重複UUID、画像の欠落など）を日本語レポートで出します。
  Supabaseへも接続しません。
- エラーが1件でもあれば、`--apply` でも投入しません。レポートを見て対処を決めてください
  （勝手にJSONを直さないでください）。
- `--apply` のときだけ、`.env` の `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` で
  REST経由で投入します。キーはログに出ません。
- 既存UUIDをそのまま使い、作品番号はJSONの並び順に `seq` へ採番します。
  再実行しても重複しません（upsert）。Supabase側の行は削除しません。
  JSONに無い行が残っている場合は、投入後の件数照合で知らせます。
- 画像は非公開バケット `artwork-images` の `artworks/<作品UUID>.<拡張子>` へ
  アップロードします。参照されていない孤立画像は移行しません（警告で知らせます）。

## 手順

1. **バックアップを取る。** Botフォルダの `data/` と `uploads/` をフォルダごと
   コピーして保管します（例: `data-backup-20261221/`）。Botは止めておくのが安全です。
2. 第1段階の手順（プロジェクト作成、SQL実行、バケット確認、`.env` 追記）が
   済んでいることを確認します。dry-runだけなら済んでいなくてもできます。
3. Botフォルダで dry-run します（何も変更されません）。

   ```powershell
   node scripts/migrate-to-supabase.js
   ```

   レポートの件数が普段の感覚と合っているか、エラー・警告がないか確認します。
   レポートをファイルに残したい場合は `--report migration-report.txt` を付けます。
4. エラーが出たら、内容を確認して対処を決めます。
5. 問題なければ投入します。

   ```powershell
   node scripts/migrate-to-supabase.js --apply
   ```

6. 投入後の件数照合がすべて ✓ になっているか確認します。
   Supabaseダッシュボードの Table Editor / Storage でも件数と画像を目視確認します。
7. `data/` と `uploads/` は消さずに保管します。途中で失敗しても、原因を直して
   再実行すれば大丈夫です（upsertなので重複しません）。

## トラブルシュート: permission denied（HTTP 403）が出たら

移行スクリプトの `--apply` で
`permission denied for table artworks`（HTTP 403）が出る場合は、
プロジェクト作成時に「新しいテーブルへのAPIアクセスを自動的に許可する」を
無効にしたため、service role にテーブル権限が付いていない状態です。

対処は、SQL Editor で `supabase-setup.sql` をもう一度全部実行することです
（何度実行しても既存データは消えません）。SQLの末尾にある
`grant all on table ... to service_role;` などで権限が付きます。
実行後に `--apply` を再実行してください（upsertなので重複しません）。

## 第3段階: 読み取りをSupabaseに切り替える

移行スクリプトの `--apply` で投入が終わったら、Botの読み取りだけを
Supabaseに切り替えて確認できます。

1. `.env` の `DATA_BACKEND=json` を `DATA_BACKEND=supabase` に変える
   （`SUPABASE_URL` は `https://〇〇.supabase.co` の形。
   末尾に `/rest/v1` が付いていても自動で取り除かれます）
2. Botを再起動する。ターミナルに
   「データ読み取り: Supabase（第3段階。書き込みはJSONのままです）」
   と出れば切り替わっています
3. Discordで「志乃、メニューだして！」「しの、作品一覧だして」、
   作品詳細・ランダム表示などが従来通りか確認する

注意:

- 第3段階では書き込み（登録・編集・お気に入り・コメント等）は
  まだJSONにだけ保存されます。書き込みが起きた後は、そのセッションの
  読み取りは自動でJSONに戻ります（ターミナルに案内が出ます）。
- Botを再起動して再びSupabase読み取りにする前に、
  `node scripts/migrate-to-supabase.js --apply` を再実行して、
  JSONの最新内容をSupabaseへ反映してください。
- Supabaseに接続できないとき（プロジェクトの一時停止など）は、
  警告を出してJSON方式で読み取ります。データは壊れません。
  Supabaseダッシュボードで Resume してからBotを再起動してください。
- JSON方式に戻すときは `.env` を `DATA_BACKEND=json` に戻して
  Botを再起動するだけです。

## 第4段階: 書き込みもSupabaseに切り替える

第3段階の確認が済んだら、書き込み（作品登録・編集・削除、タグ・
キャラクター・元ネタの管理、お気に入り、コメント）もSupabaseへ
切り替えます。`.env` の設定は第3段階と同じ
（`DATA_BACKEND=supabase`）で、追加の作業はありません。

仕組み:

- 書き込みはSupabaseへ保存され、画像は非公開バケット
  `artwork-images` の `artworks/<作品UUID>.<拡張子>` へ
  アップロードされます。表示は従来通りDiscordへの添付で、
  手元に画像が無い場合はStorageから取得して `uploads/` へ控えます。
- あわせて `data/*.json` へも影写し（シャドー書き込み）します。
  JSON方式に戻すときは `.env` を `DATA_BACKEND=json` に戻して
  Botを再起動するだけです。`data/` と `uploads/` は消さないでください。
- 「しの、バックアップして」は、Supabaseから全件読み出して
  `data/backups/` へJSON形式で書き出す形になります
  （各ファイル最新10世代）。無料プランには自動バックアップが
  ないため、これが保険です。たまに実行しておくのがおすすめです。
- Supabaseに接続できないときは、警告を出してそのセッションは
  JSON方式で読み書きします。データはJSON側に保存されるので
  消えません。復旧後にBotを止めて
  `node scripts/migrate-to-supabase.js --apply` を再実行すると
  JSONの最新内容をSupabaseへ反映できます
  （ただし、その間に削除した分は移行スクリプトでは反映されません）。

確認手順:

1. Botを止める
2. GitHub Desktopで Current branch が対象ブランチなのを確認して
   切り替える（mainのままFetchしても対象ブランチは取り込まれません）
3. Fetch origin → Pull origin が出たら押す
4. Botを再起動する。ターミナルに
   「データ読み書き: Supabase（第4段階。JSONへも影写しします）」
   と出れば切り替わっています
5. Discordで、作品を1件登録 → 一覧・詳細（画像・タグ）→
   お気に入り → 「しの、バックアップして」まで確認する
6. Botを再起動しても登録した作品が残っていることを確認する
