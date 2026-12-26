# RailwayでBotを常時稼働させる手順

パソコンを開いていない間も志乃が返答できるよう、Bot本体（`index.js`）を
Railwayへ置くための手順です。Discord Activity（画面側）は今まで通り
Cloudflareで動き、作品データは今まで通りSupabaseにあります。
Railwayへ移すのはBotの常時接続だけです。

> 秘密情報（トークン・APIキー・事前知識の本文）は、このリポジトリにも
> チャットにも書かないでください。登録先はRailwayのVariablesだけです。

## 事前に知っておくこと

- Railway Freeプランは月5ドル分の利用枠があり、枠を使い切ると
  翌周期までサービスが停止します（勝手に課金される形ではありません）。
  止まっている間は、今まで通りパソコンで `node index.js` を動かせば
  返答できます。
- Railwayのファイルシステムは再デプロイで消えます。そのため
  `DATA_BACKEND=supabase` が必須です。設定し忘れると、空のJSONデータで
  起動して作品が見えなくなります（Supabase側のデータ自体は消えません）。
- ローカルのBotとRailwayのBotを同時に動かすと二重に返信します。
  テストの前に、必ずパソコン側のBotを止めてください。

## 手順

1. この変更をmainへマージする。
2. ブラウザでRailwayにGitHubアカウントでログインし、
   「New Project」→「Deploy from GitHub repo」から
   このリポジトリ（ART-MEMORY）を選ぶ。
   - 起動コマンドは `railway.toml` に書いてあるので設定不要です。
   - Webサーバーではないので、ドメイン（ポート公開）の設定も不要です。
3. サービスの「Variables」タブで、下の変数を登録する。
   値はパソコンの `.env` と同じものを、自分で入力する
   （チャットやGitHubへ貼らない）。
4. 変数を登録したら再デプロイし、「Deployments」のログで
   Botがログインできたことを確認する。
5. パソコン側のBotを止める（ターミナルで Ctrl+C）。
6. スマホのDiscordから志乃へ話しかけ、返答が来ることを確認する。
   あわせてActivityが開けること、作品閲覧ができることも確認する。
7. 数日後、Railwayの「Usage」画面で月5ドル枠の消費ペースを見る。
   枠を超えそうなら、Hobbyプラン（月5ドル）にするか、
   パソコン運用へ戻すかを判断する。

## Variablesに登録するもの

必須:

| 変数名 | 内容 |
| --- | --- |
| `DISCORD_TOKEN` | Botのトークン（`.env` と同じ値） |
| `DATA_BACKEND` | `supabase` と入力する |
| `SUPABASE_URL` | Supabase（ART MEMORY側）のURL |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabaseのサービスロールキー |
| `GEMINI_API_KEY` | AI雑談用のGemini APIキー |
| `SHINO_BACKGROUND_TEXT` | 非公開ファイル `shino-background.txt` の中身全文 |

`SHINO_BACKGROUND_TEXT` について:

- パソコンにある `shino-background.txt` を開き、中身をそのまま
  値の欄へ複数行で貼り付けてください。
- ファイルが無い環境ではこの環境変数が読まれます。
  ローカルにファイルがある場合はファイルが優先されるので、
  パソコン運用は今まで通り変わりません。
- 1行で登録したい場合は、改行の代わりに `\n` と書いても読めます。
- 事前知識を書き換えたら、Railway側のこの変数も更新して再デプロイ
  してください（ローカルのファイルだけ直してもRailwayには反映されません）。

任意（`.env` に書いている場合だけ、同じ値を登録する）:

| 変数名 | 内容 |
| --- | --- |
| `GEMINI_MODEL` | 使うGeminiモデル名 |
| `SHINO_CONTEXT_ENABLED` | 直近の会話を読むかどうか |
| `SHINO_CONTEXT_MESSAGES` | 直近の会話を読む件数 |

`SHINO_BACKGROUND_PATH` はRailwayでは不要です（ファイルが無いため）。

## 困ったとき

- 返答が二重に来る: パソコン側のBotが止まっていません。
  どちらか一方だけを動かしてください。
- 作品が見えない: `DATA_BACKEND=supabase` と
  `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` の登録漏れを
  疑ってください。ログにも警告が出ます。
- 事前知識が効いていない気がする:
  `SHINO_BACKGROUND_TEXT` の登録漏れを疑ってください。
  未登録でもBot自体は事前知識なしで動きます。
- Railwayが止まった（枠切れ等）: パソコンでBotフォルダの
  ターミナルから `node index.js` を実行すれば、その間は
  今まで通り返答できます。Railway側が復活したら、
  二重返信を避けるためパソコン側を止めてください。
