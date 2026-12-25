# ART MEMORY Activity セットアップ手順（第1段階）

Discord内で作品ギャラリーを開けるようにするための、1回だけの準備です。
秘密の値（Client Secretなど）はチャットやGitHubに貼らないでください。

## 0. 見た目だけ先に確認する（任意）

`activity/index.html` をブラウザで開くか、末尾に `?mock=1` を付けると
モックデータでギャラリーと詳細の見た目を確認できます。

## 1. Discord Developer Portal

Botと同じアプリケーションを開きます。

1. 左メニュー **Activities → Settings** で **Enable Activities** をオン
   （Entry Pointコマンド「Launch」が自動で作られます）
2. **Supported Platforms** で使うもの（Web／iOS／Android）にチェック
3. **OAuth2 → Redirects** に `https://127.0.0.1` を追加
4. **General Information** の **Application ID** を控える
   （`activity/config.js` の `discordClientId` に入れる公開情報です）
5. **OAuth2** の **Client Secret** を控える（後でSupabaseのシークレットへ。公開しない）

## 2. Cloudflare Pages（フロント配信）

1. Cloudflareアカウントを作成し、**Workers & Pages → Create → Pages → Connect to Git**
2. このリポジトリを選び、ビルド設定は「なし（静的）」、
   出力ディレクトリ／ルートは `activity` フォルダを指定
3. デプロイされたURL（`〇〇.pages.dev`）を控える

## 3. Supabase Edge Function

1. Supabaseダッシュボード → **Edge Functions** → 新規作成し、
   名前を `activity-api` にして `supabase/functions/activity-api/index.ts` の中身を貼ってデプロイ
   （Supabase CLIが使える場合は `supabase functions deploy activity-api` でも可）
2. **Edge Functions → Secrets**（または Settings → Edge Functions）に登録:
   - `DISCORD_CLIENT_ID` = Application ID
   - `DISCORD_CLIENT_SECRET` = Client Secret
   - `ALLOWED_DISCORD_USER_IDS` = 3人のDiscordユーザーIDをカンマ区切り
     （IDはDiscordの設定→詳細設定→開発者モードをオンにして、名前を右クリック→「ユーザーIDをコピー」）
3. `activity-api` の詳細で **Verify JWT** を **OFF** にする
   （フロントはSupabaseのJWTを付けずに呼ぶため、ONのままだと401になります。
   関数の中でDiscord認証＋許可リスト照合をしているので、この関数だけOFFで大丈夫です）

## 4. URL Mappings（Discord Developer Portal）

**Activities → URL Mappings** に登録します。

| Prefix | Target |
|---|---|
| `/unpkg` | `unpkg.com` |
| `/supabase` | Supabaseのホスト（例 `〇〇.supabase.co`） |
| `/` | Cloudflare Pagesのホスト（例 `〇〇.pages.dev`） |

`/unpkg` と `/supabase` は `/` より前に置いてください。
Discord内では外部URLへの直接通信がCSPで弾かれるため、
SDK・Edge Function・画像はすべてこのプロキシ経由で読み込みます。

画像（署名付きURL）が表示されない場合は、まずこの設定を確認してください。

## 5. 動作確認

1. Discordのボイスチャンネル等からアクティビティ（Launch）でART MEMORYを開く
2. 作品一覧がカード表示され、押すと詳細（画像・タグ・コメント）が見える
3. 許可リストに入っていないアカウントでは「メンバーだけが見られます」になる

うまくいかない時は、画面の表示と、SupabaseのEdge Functionsログを確認してください。
Supabase無料プランは約1週間低活動で自動一時停止するので、開けない時は
まずプロジェクトがPausedになっていないか確認してください。

## 第2段階（絞り込み・検索・お気に入り）の更新手順

Edge Functionも変更されているため、フロントの再デプロイ（mainへのマージで自動）だけでは足りません。

1. Supabaseダッシュボード → Edge Functions → `activity-api` を開く
2. `supabase/functions/activity-api/index.ts` の中身を全部コピーして貼り直し、デプロイする
3. Verify JWT が OFF のままか確認する（シークレットの再登録は不要）
4. DiscordでActivityを開き直し、タイトル検索・作者／元ネタ／キャラクター／タグの絞り込み、
   「⭐ お気に入りだけ」、詳細画面でのお気に入り追加／解除を確認する

## 作品登録の更新手順

Edge Functionも変更されているため、フロントの再デプロイ（mainへのマージで自動）だけでは足りません。

1. Supabaseダッシュボード → Edge Functions → `activity-api` を開く
2. `supabase/functions/activity-api/index.ts` の中身を全部コピーして貼り直し、デプロイする
3. Verify JWT が OFF のままか確認する（シークレットの再登録は不要）
4. DiscordでActivityを開き直し、「作品を登録」からテスト作品を1件登録する。
   作者・元ネタ・キャラクター・タグは既存のものから選ぶのが基本で、
   新規作成は「新しい○○を追加」を押した時だけ行われる。
   似た名前がある場合は候補が表示されるので、既存を使うか新規でよいか選ぶ
5. 登録後に詳細画面が開くこと、閲覧画面の一覧に増えていること、
   Botで「しの、作品一覧だして」にも出ることを確認する

登録時に「登録結果を受け取れませんでした」と出る場合は、Edge Functionが
登録対応版に更新されていない可能性があります（画面だけ先に更新されると起きます）。
上記の貼り直し・再デプロイを確認し、作品一覧に増えていないことを見てから、
同じ内容でもう一度登録してください。同じ内容の再送では作品は重複しません。

## 様々な遊び（今日の一枚＋お題ルーレット）の更新手順

新しい保存先テーブルとEdge Functionの変更があるため、2つの作業が必要です。

1. Supabaseダッシュボード → SQL Editor で、`supabase-setup.sql` の中身を全部貼って Run する
   （何度実行しても既存データは消えません。`daily_quiz_answers` と
   `prompt_words` が作られ、RLS有効・ポリシーなし・service roleへの権限付与まで行われます）
2. Supabaseダッシュボード → Edge Functions → `activity-api` を開き、
   `supabase/functions/activity-api/index.ts` の中身を全部コピーして貼り直し、デプロイする
   （Verify JWT は OFF のまま、シークレットの再登録は不要）
3. DiscordでActivityを開き直し、「様々な遊び」を確認する
   - 今日の一枚：全員に同じ作品が出題され、作者を選んで回答できる。
     回答はその日1回だけで変更できず、回答後に正解とみんなの回答が見える
   - お題ルーレット：「○○な△△」を引ける。○○・△△は誰でも足せる。
     色パレット（コピー可）・構図・ポーズ・過去作リメイクも同じ画面にある

SQLやEdge Functionの更新が済んでいない間は、遊び画面だけエラー表示になります
（閲覧・登録・Botには影響しません）。

## 背景音楽（BGM）の更新手順

音源ファイルは公開リポジトリに入れません（再配布を避けるため）。
非公開Storageに入れて、許可リストのメンバーだけに署名付きURLで渡します。

1. Supabaseダッシュボード → **Storage** → `artwork-images` バケットを開く
2. `bgm` という名前のフォルダを作り、その中に音源 `n72.mp3` をアップロードする
   （最終的な場所が `artwork-images/bgm/n72.mp3` になるようにする。
   バケットは非公開のまま。公開設定に変えない）
3. Supabaseダッシュボード → Edge Functions → `activity-api` を開き、
   `supabase/functions/activity-api/index.ts` の中身を全部コピーして貼り直し、デプロイする
   （Verify JWT は OFF のまま、シークレットの再登録は不要）
4. DiscordでActivityを開き直し、右下の「♪ BGMを再生」を押す
   - もう一度押すまでループ再生され、画面を移動しても止まらない
   - デフォルト音量は小さめ（25%）で、横のスライダーで変えられる
   - 「BGMはまだ準備中です」と出る場合は、2のアップロード先
     （`bgm/n72.mp3`）と3の貼り直しを確認する

音源を差し替える時は、同じ場所 `bgm/n72.mp3` に上書きアップロードしてください。

## 遊び追加（線画交換・ジグソーパズル・神経衰弱）の更新手順

線画交換の保存先テーブルとEdge Functionの変更があるため、2つの作業が必要です。
（ジグソーパズルと神経衰弱は画面側だけで動くので、追加作業はありません）

1. Supabaseダッシュボード → SQL Editor で、`supabase-setup.sql` の中身を全部貼って Run する
   （何度実行しても既存データは消えません。`line_art_entries` が作られ、
   RLS有効・ポリシーなし・service roleへの権限付与まで行われます）
2. Supabaseダッシュボード → Edge Functions → `activity-api` を開き、
   `supabase/functions/activity-api/index.ts` の中身を全部コピーして貼り直し、デプロイする
   （Verify JWT は OFF のまま、シークレットの再登録・Bot再起動は不要）
3. DiscordでActivityを開き直し、「様々な遊び」を確認する
   - 線画交換：線画一覧が開き、線画を投稿できる。線画を押すと詳細が開き、
     ダウンロードと、塗った作品の投稿・一覧が見られる
   - ジグソーパズル：好きな作品とピース数を選んで、ピースを入れ替えて完成できる
   - 神経衰弱：ペア数を選んで、カードをめくってペアを当てられる（手数・タイム表示）

線画・塗った作品は通常の作品としても登録されます（タグ「線画交換」「線画塗り絵」付き）。
閲覧画面での一般作品／線画の分けは今回は入れていません。
SQLやEdge Functionの更新が済んでいない間は、線画交換の画面だけエラー表示になります
（閲覧・登録・Bot・他の遊びには影響しません）。

## 遊び追加（スポイトクイズ・トリミング当て・絵しりとり・もしも○○だったら）の更新手順

絵しりとりと「もしも○○だったら」の条件の保存先テーブルとEdge Functionの変更があるため、2つの作業が必要です。
スポイトクイズとトリミング当ては画面側だけで動きます。

1. Supabaseダッシュボード → SQL Editor で、`supabase-setup.sql` の中身を全部貼って Run する
   （既存データは消えません。絵しりとり・もしも条件のテーブルが追加されます）
2. Edge Functions → `activity-api` → Code で、
   `supabase/functions/activity-api/index.ts` の中身を全部コピーして貼り直し、デプロイする
   （Verify JWT は OFF のまま。シークレットの再登録・Bot再起動は不要です）
3. DiscordでActivityを開き直し、「様々な遊び」を確認する
   - スポイトクイズ：配色だけ見て作品を選べる
   - トリミング当て：一部拡大を見て作品を選べる
   - 絵しりとり：ログが表示され、言葉と絵を投稿できる
   - もしも○○だったら：対象と条件を引け、条件を足したり消したりできる

SQLやEdge Functionの更新が済んでいない間は、絵しりとりと「もしも○○だったら」の画面だけエラー表示になります
（閲覧・登録・Bot・他の遊びには影響しません）。

## 線画交換から外す機能の更新手順

線画の詳細画面の一番下から、その線画を線画交換の一覧から外せるようになります。
間違えて線画でない画像を投稿した場合などに使います（自動判定は入れていません）。
許可リストの3人なら誰でも外せます（投稿者本人でなくても可。お題削除と同じ仕様）。
外しても作品自体は消えず、閲覧には残ります。塗った作品も線画交換の一覧からは
外れますが、作品自体は閲覧に残ります。

SQLの変更は不要です。作業はEdge Functionの貼り直しだけです。

1. Supabaseダッシュボード → Edge Functions → `activity-api` を開き、
   `supabase/functions/activity-api/index.ts` の中身を全部コピーして貼り直し、デプロイする
   （Verify JWT は OFF のまま、シークレットの再登録・Bot再起動・SQL実行は不要）
2. DiscordでActivityを開き直し、「様々な遊び」→「線画交換」で確認する
   - テスト用の線画を投稿し、詳細画面の一番下の「線画交換から外す」を押す
   - 「本当に外す」に変わるので、もう一度押す（数秒待つと元に戻ります）
   - 一覧からその線画が消え、「作品を閲覧」には作品が残っていることを確認する

## 志乃の一言（Gemini）の更新手順

作品登録時に1回だけ、Geminiが作品画像と題名・紹介文・タグを見て短い
「志乃の一言」を作り、詳細画面に表示します。題名・紹介文・タグは描いた方の
意図として尊重するよう指示しています。作者名はGeminiへ送りません。
既存作品は、詳細画面の「志乃の一言をお願いする」ボタンから後付け生成できます（すでに一言がある作品は再生成しません）。
生成に失敗しても（無料枠切れなど）作品登録自体は成功します。

**大切な初期状態: この機能はデフォルトOFFです。**
メンバー全員の許可が揃うまでは有効化しないでください。
OFFの間は生成せず、作品画像が外部（Gemini）へ送信されることもありません。
詳細画面にも生成ボタンは出ません。

1. Supabaseダッシュボード → SQL Editor で、`supabase-setup.sql` の中身を全部貼って Run する
   （既存データは消えません。`artworks` に `shino_comment` カラムが追加されます。
   RLS有効・ポリシーなし・service roleへの権限付与はこれまで通りです）
2. Supabaseダッシュボード → Edge Functions → `activity-api` を開き、
   `supabase/functions/activity-api/index.ts` の中身を全部コピーして貼り直し、デプロイする
   （Verify JWT は OFF のまま。Bot再起動は不要です）
3. Edge Functions → Secrets（シークレット）に `GEMINI_API_KEY` を登録する
   （キーはチャットやGitHubに貼らないでください。Supabaseのシークレットだけに入れます）
   - 任意: モデルを変えたい場合は `GEMINI_MODEL` に画像理解できるFlash系の
     モデル名を入れる（未設定時は `gemini-3.5-flash`）
   - この時点ではまだOFFです。`SHINO_COMMENT_ENABLED` は登録しないか、
     `false` のままにしてください
4. DiscordでActivityを開き直し、登録と閲覧・詳細がこれまで通り動くことを確認する
   （OFFの間は「志乃の一言」のボタンが出ず、画像は外部送信されません）
5. **メンバー全員の許可が揃ったら**、シークレット `SHINO_COMMENT_ENABLED` に
   `true` を登録する（Edge Functionの再デプロイは不要な場合が多いですが、
   反映されない時は貼り直し・再デプロイしてください）
6. テスト用の作品を1枚登録し、詳細画面の吹き出しに「志乃の一言」が出ることを確認する。
   一言が無い作品では吹き出しにデフォルト文が出ます。生成に失敗する場合は、
   SupabaseのSecretsに `GEMINI_API_KEY` があるか（Bot側の `.env` とは別です）と、
   Edge Functions → `activity-api` → Logs の `shino comment:` 行を確認してください。
   既存作品では詳細画面のボタンから後付け生成できることも確認する
   （GIF画像はGeminiの画像入力対象外のため、一言は作られません。登録自体は成功します）

止めたい時は `SHINO_COMMENT_ENABLED` を `false` に戻す（または削除する）だけで、
生成と外部送信が止まります。保存済みの一言は詳細画面に残ります。
