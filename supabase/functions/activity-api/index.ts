// ART MEMORY Activity用 Edge Function（第2段階）
// Discord OAuth認可コード交換 → 許可リスト照合 → 作品一覧・詳細＋署名付き画像URL、お気に入り表示・切り替え
// 秘密情報はすべてシークレット（環境変数）から読む。コードに書かない。
// 必要なシークレット:
//   DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET
//   ALLOWED_DISCORD_USER_IDS（カンマ区切り、3人のDiscordユーザーID）
// SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY はEdge Functionに自動で入る。

const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") || "").replace(/\/$/, "");
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const CLIENT_ID = Deno.env.get("DISCORD_CLIENT_ID") || "";
const CLIENT_SECRET = Deno.env.get("DISCORD_CLIENT_SECRET") || "";
const ALLOWED = new Set((Deno.env.get("ALLOWED_DISCORD_USER_IDS") || "").split(",").map((s) => s.trim()).filter(Boolean));

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function discordUser(accessToken: string) {
  const res = await fetch("https://discord.com/api/users/@me", { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) return null;
  return await res.json();
}

async function rest(path: string) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
  });
  if (!res.ok) throw new Error(`Supabase ${res.status}`);
  return await res.json();
}

async function restWrite(path: string, method: string, body?: unknown) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json", Prefer: "return=representation",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Supabase ${res.status}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function signedImageUrl(imagePath: string | null) {
  if (!imagePath) return null;
  const res = await fetch(`${SUPABASE_URL}/storage/v1/object/sign/artwork-images/${imagePath}`, {
    method: "POST",
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ expiresIn: 3600 }),
  });
  if (!res.ok) return null;
  const data = await res.json();
  return data.signedURL ? `${SUPABASE_URL}/storage/v1${data.signedURL}` : null;
}

async function buildArtworks(userId: string, onlyId?: string) {
  const [artworks, tags, characters, related, aTags, aChars, aRelated, comments, favorites] = await Promise.all([
    rest(`artworks?select=*&order=seq.asc${onlyId ? `&id=eq.${onlyId}` : ""}`),
    rest("tags?select=id,name"), rest("characters?select=id,name"), rest("related_works?select=id,name"),
    rest("artwork_tags?select=*"), rest("artwork_characters?select=*"), rest("artwork_related_works?select=*"),
    rest("comments?select=*&order=created_at.asc"),
    rest(`favorites?select=artwork_id&user_id=eq.${encodeURIComponent(userId)}`),
  ]);
  const favoriteIds = new Set(favorites.map((r: any) => r.artwork_id));
  const nameOf = (rows: any[], id: string) => rows.find((r) => r.id === id)?.name;
  return await Promise.all(artworks.map(async (a: any) => ({
    id: a.id, seq: a.seq, title: a.title, author: a.author,
    registeredBy: a.registered_by, description: a.description,
    imageUrl: await signedImageUrl(a.image_path),
    tags: aTags.filter((r: any) => r.artwork_id === a.id).map((r: any) => nameOf(tags, r.tag_id)).filter(Boolean),
    characters: aChars.filter((r: any) => r.artwork_id === a.id).map((r: any) => nameOf(characters, r.character_id)).filter(Boolean),
    relatedWorks: aRelated.filter((r: any) => r.artwork_id === a.id).map((r: any) => nameOf(related, r.related_work_id)).filter(Boolean),
    isFavorite: favoriteIds.has(a.id),
    comments: comments.filter((c: any) => c.artwork_id === a.id).map((c: any) => ({ userName: c.user_name, body: c.body })),
  })));
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  if (!CLIENT_ID || !CLIENT_SECRET || ALLOWED.size === 0) return json({ error: "サーバー設定が未完了です（シークレットを確認してください）" }, 500);
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "不正なリクエスト" }, 400); }

  let accessToken = body.accessToken as string | undefined;
  if (!accessToken && body.code) {
    const res = await fetch("https://discord.com/api/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: "authorization_code", code: body.code }),
    });
    if (!res.ok) return json({ error: "Discord認証に失敗しました" }, 401);
    accessToken = (await res.json()).access_token;
  }
  if (!accessToken) return json({ error: "認証情報がありません" }, 401);

  const user = await discordUser(accessToken);
  if (!user) return json({ error: "Discord認証に失敗しました" }, 401);
  if (!ALLOWED.has(String(user.id))) return json({ error: "このギャラリーはメンバーだけが見られます" }, 403);

  try {
    if (body.action === "toggleFavorite") {
      const artworkId = String(body.artworkId || "");
      if (!artworkId) return json({ error: "作品が指定されていません" }, 400);
      const existing = await rest(
        `favorites?select=artwork_id&user_id=eq.${encodeURIComponent(String(user.id))}&artwork_id=eq.${encodeURIComponent(artworkId)}`,
      );
      if (existing.length > 0) {
        await restWrite(
          `favorites?user_id=eq.${encodeURIComponent(String(user.id))}&artwork_id=eq.${encodeURIComponent(artworkId)}`,
          "DELETE",
        );
        return json({ artworkId, isFavorite: false });
      }
      // 作品が存在しない場合は外部キー制約で失敗する（他人のお気に入りには触れない）
      await restWrite("favorites", "POST", { user_id: String(user.id), artwork_id: artworkId });
      return json({ artworkId, isFavorite: true });
    }
    if (body.artworkId) {
      const [artwork] = await buildArtworks(String(user.id), String(body.artworkId));
      return artwork ? json({ artwork }) : json({ error: "作品が見つかりません" }, 404);
    }
    return json({ accessToken, user: { id: user.id, username: user.username }, artworks: await buildArtworks(String(user.id)) });
  } catch (e) {
    return json({ error: `データ取得に失敗しました: ${(e as Error).message}` }, 502);
  }
});
