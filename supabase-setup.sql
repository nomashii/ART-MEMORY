-- ============================================================
-- ART MEMORY Supabaseセットアップ用SQL（移行・第1段階）
--
-- 使い方: Supabaseダッシュボード → SQL Editor → New query に
-- このファイルの中身を全部貼り付けて Run してください。
-- 何度実行しても既存データは消えません（create ... if not exists）。
--
-- 設計方針:
--   - 作品・元ネタ・キャラクター・タグ・お気に入り・コメントを
--     それぞれテーブルにし、多対多は中間テーブルで持つ
--   - IDは現在のJSONで使っているUUIDをそのまま使う
--   - 作品番号は artworks.seq（登録順の連番）で安定させる
--     （作品を削除しても他の作品の番号は詰まらない）
--   - 作者は当面、文字列のまま持つ
--   - 全テーブルでRLSを有効化し、ポリシーは作らない。
--     つまり anon / authenticated からは一切読めず、
--     Botが持つ service role キーだけが触れる
--   - 画像は非公開バケット artwork-images に保存する
-- ============================================================

-- 作品
create table if not exists public.artworks (
    id uuid primary key,
    seq bigint generated always as identity,
    title text not null,
    author text not null,
    registered_by text,
    registered_by_id text,
    description text,
    image_path text,
    created_at timestamptz not null default now()
);

-- 元ネタ
create table if not exists public.related_works (
    id uuid primary key,
    name text not null,
    aliases text[] not null default '{}',
    created_at timestamptz not null default now()
);

-- キャラクター
create table if not exists public.characters (
    id uuid primary key,
    name text not null,
    aliases text[] not null default '{}',
    created_at timestamptz not null default now()
);

-- タグ
create table if not exists public.tags (
    id uuid primary key,
    name text not null,
    created_at timestamptz not null default now()
);

-- 多対多の中間テーブル
create table if not exists public.artwork_related_works (
    artwork_id uuid not null
        references public.artworks(id) on delete cascade,
    related_work_id uuid not null
        references public.related_works(id) on delete cascade,
    primary key (artwork_id, related_work_id)
);

create table if not exists public.artwork_characters (
    artwork_id uuid not null
        references public.artworks(id) on delete cascade,
    character_id uuid not null
        references public.characters(id) on delete cascade,
    primary key (artwork_id, character_id)
);

create table if not exists public.artwork_tags (
    artwork_id uuid not null
        references public.artworks(id) on delete cascade,
    tag_id uuid not null
        references public.tags(id) on delete cascade,
    primary key (artwork_id, tag_id)
);

create table if not exists public.character_related_works (
    character_id uuid not null
        references public.characters(id) on delete cascade,
    related_work_id uuid not null
        references public.related_works(id) on delete cascade,
    primary key (character_id, related_work_id)
);

-- お気に入り（DiscordユーザーID＋作品ID）
create table if not exists public.favorites (
    user_id text not null,
    artwork_id uuid not null
        references public.artworks(id) on delete cascade,
    created_at timestamptz not null default now(),
    primary key (user_id, artwork_id)
);

-- コメント
create table if not exists public.comments (
    id uuid primary key,
    artwork_id uuid not null
        references public.artworks(id) on delete cascade,
    user_id text not null,
    user_name text,
    body text not null,
    created_at timestamptz not null default now()
);

-- 絞り込み・並び替え用の索引
create index if not exists artworks_seq_idx
    on public.artworks (seq);
create index if not exists artwork_tags_tag_idx
    on public.artwork_tags (tag_id);
create index if not exists artwork_characters_character_idx
    on public.artwork_characters (character_id);
create index if not exists artwork_related_works_related_idx
    on public.artwork_related_works (related_work_id);
create index if not exists character_related_works_related_idx
    on public.character_related_works (related_work_id);
create index if not exists comments_artwork_idx
    on public.comments (artwork_id, created_at);

-- RLSを有効化する（ポリシーは作らない＝service role以外は触れない）
alter table public.artworks enable row level security;
alter table public.related_works enable row level security;
alter table public.characters enable row level security;
alter table public.tags enable row level security;
alter table public.artwork_related_works enable row level security;
alter table public.artwork_characters enable row level security;
alter table public.artwork_tags enable row level security;
alter table public.character_related_works enable row level security;
alter table public.favorites enable row level security;
alter table public.comments enable row level security;

-- 画像用の非公開バケット（ポリシーは作らない＝service role以外は触れない）
insert into storage.buckets (id, name, public)
values ('artwork-images', 'artwork-images', false)
on conflict (id) do nothing;

-- service role（Bot）への権限付与
-- プロジェクト作成時に「新しいテーブルへのAPIアクセスを自動的に許可する」を
-- 無効にした場合、テーブルへの権限が自動で付かず、service role でも
-- permission denied（HTTP 403）になるため、明示的に付与する。
-- RLSポリシーは作らないので、anon / authenticated からは引き続き触れない。
-- 何度実行しても安全。
grant all on table
    public.artworks,
    public.related_works,
    public.characters,
    public.tags,
    public.artwork_related_works,
    public.artwork_characters,
    public.artwork_tags,
    public.character_related_works,
    public.favorites,
    public.comments
to service_role;

-- artworks.seq（identity）のシーケンス等
grant usage, select on all sequences in schema public to service_role;

-- 将来作るテーブル・シーケンスにも自動で付与する
alter default privileges in schema public
    grant all on tables to service_role;
alter default privileges in schema public
    grant usage, select on sequences to service_role;

-- ============================================================
-- 様々な遊び（今日の一枚＋お題ルーレット）用テーブル
-- このファイル全体を再実行しても既存データは消えません。
-- ============================================================

-- 今日の一枚の回答（1人1日1回、変更不可）
create table if not exists public.daily_quiz_answers (
    quiz_date date not null,
    user_id text not null,
    user_name text,
    artwork_id uuid not null
        references public.artworks(id) on delete cascade,
    guessed_author text not null,
    is_correct boolean not null,
    created_at timestamptz not null default now(),
    primary key (quiz_date, user_id)
);

-- お題ルーレットの言葉（○○な△△の2枠、誰でも追加できる）
create table if not exists public.prompt_words (
    id uuid primary key,
    slot text not null check (slot in ('modifier', 'subject')),
    text text not null,
    created_by_id text,
    created_by_name text,
    created_at timestamptz not null default now()
);
create unique index if not exists prompt_words_slot_text_idx
    on public.prompt_words (slot, lower(text));

alter table public.daily_quiz_answers enable row level security;
alter table public.prompt_words enable row level security;

grant all on table
    public.daily_quiz_answers,
    public.prompt_words
to service_role;

-- ============================================================
-- 線画交換用テーブル
-- 線画・塗った作品は通常の作品（artworks）として保存し、
-- このテーブルで「線画」か「塗った作品（親の線画つき）」かを記録する。
-- 閲覧画面での一般作品／線画の分けは今回は入れない。
-- ============================================================
create table if not exists public.line_art_entries (
    artwork_id uuid primary key
        references public.artworks(id) on delete cascade,
    kind text not null check (kind in ('line', 'colored')),
    parent_artwork_id uuid
        references public.artworks(id) on delete cascade,
    created_by_id text,
    created_at timestamptz not null default now(),
    check (
        (kind = 'line' and parent_artwork_id is null)
        or (kind = 'colored' and parent_artwork_id is not null)
    )
);
create index if not exists line_art_entries_parent_idx
    on public.line_art_entries (parent_artwork_id, created_at);
create index if not exists line_art_entries_kind_idx
    on public.line_art_entries (kind, created_at);

alter table public.line_art_entries enable row level security;

grant all on table public.line_art_entries to service_role;

-- ============================================================
-- 遊び追加（絵しりとり・もしも○○だったら）用テーブル
-- このファイル全体を再実行しても既存データは消えません。
-- スポイトクイズ・トリミング当ては画面側だけで動くため保存先はありません。
-- ============================================================

-- 絵しりとりのログ（非同期・制限時間なし。画像は非公開Storageの shiritori/ 配下）
create table if not exists public.shiritori_entries (
    id uuid primary key,
    word text not null,
    image_path text,
    created_by_id text,
    created_by_name text,
    created_at timestamptz not null default now()
);
create index if not exists shiritori_entries_created_idx
    on public.shiritori_entries (created_at);

-- もしも○○だったらの条件（誰でも追加・削除できる）
create table if not exists public.whatif_conditions (
    id uuid primary key,
    text text not null,
    created_by_id text,
    created_by_name text,
    created_at timestamptz not null default now()
);
create unique index if not exists whatif_conditions_text_idx
    on public.whatif_conditions (lower(text));

alter table public.shiritori_entries enable row level security;
alter table public.whatif_conditions enable row level security;

grant all on table
    public.shiritori_entries,
    public.whatif_conditions
to service_role;

-- ============================================================
-- 志乃の一言（Activity詳細）用カラム
-- 登録時に1回だけ生成して保存する。既存作品は null のまま（後付け生成可）。
-- このファイル全体を再実行しても既存データは消えません（冪等）。
-- RLSは有効のままポリシーは作らず、service role への権限だけを明示します。
-- ============================================================
alter table public.artworks
    add column if not exists shino_comment text;
alter table public.artworks
    add column if not exists shino_comment_created_at timestamptz;

alter table public.artworks enable row level security;

grant all on table public.artworks to service_role;
