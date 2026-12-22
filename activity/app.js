// ART MEMORY Activity 第1段階: ギャラリー最小構成
// - Discord内: Embedded App SDKで認可コード取得 → Edge Functionで許可リスト照合＋データ取得
// - Discord外 / ?mock=1 / Client ID未設定: モックデータで見た目確認
const config = window.ART_MEMORY_CONFIG || {};
const statusEl = document.getElementById("status");
const galleryEl = document.getElementById("gallery");
const detailEl = document.getElementById("detail");
const detailBody = document.getElementById("detail-body");
let accessToken = null;
let artworks = [];

const MOCK = [
  { id: "mock-1", seq: 1, title: "モック作品1", author: "作者A", registeredBy: "作者A", description: "見た目確認用のモックです。", imageUrl: null, tags: ["オリジナル"], characters: [], relatedWorks: [], comments: [] },
  { id: "mock-2", seq: 2, title: "モック作品2", author: "作者B", registeredBy: "作者B", description: "", imageUrl: null, tags: ["ファンアート"], characters: ["キャラクターX"], relatedWorks: ["元ネタY"], comments: [{ userName: "作者A", body: "いいね！" }] },
];

// Edge Functionが返すSupabaseの絶対URLはDiscordのCSPで弾かれるため、
// URLマッピング(/supabase)経由のプロキシ相対URLに書き換える
function proxiedImageUrl(url) {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.hostname.endsWith(".supabase.co")) return `/.proxy/supabase${u.pathname}${u.search}`;
  } catch { /* 相対URLなどはそのまま */ }
  return url;
}

function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

function renderGallery() {
  statusEl.hidden = true; detailEl.hidden = true; galleryEl.hidden = false;
  galleryEl.innerHTML = artworks.map((a) => `
    <button class="card" data-id="${esc(a.id)}" type="button">
      ${a.imageUrl ? `<img src="${esc(proxiedImageUrl(a.imageUrl))}" alt="">` : `<span class="no-image">NO IMAGE</span>`}
      <span class="meta"><span class="title">${esc(a.seq)}. ${esc(a.title)}</span><br>
      <span class="author">作者：${esc(a.author)}</span></span>
    </button>`).join("") || "<p>まだ作品がありません。</p>";
  galleryEl.querySelectorAll(".card").forEach((el) => el.addEventListener("click", () => showDetail(el.dataset.id)));
}

async function showDetail(id) {
  let a = artworks.find((x) => x.id === id);
  if (accessToken) {
    try {
      const res = await fetch(config.apiBase, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ accessToken, artworkId: id }) });
      if (res.ok) a = (await res.json()).artwork || a;
    } catch { /* 一覧のデータで表示を続ける */ }
  }
  if (!a) return;
  galleryEl.hidden = true; detailEl.hidden = false;
  detailBody.innerHTML = `
    <h2>${esc(a.seq)}. ${esc(a.title)}</h2>
    ${a.imageUrl ? `<img src="${esc(proxiedImageUrl(a.imageUrl))}" alt="">` : ""}
    <p>作者：${esc(a.author)}／登録者：${esc(a.registeredBy || "登録者不明")}</p>
    ${a.description ? `<p>${esc(a.description)}</p>` : ""}
    <p class="tags">${(a.tags || []).map((t) => `<span>${esc(t)}</span>`).join("")}</p>
    ${(a.characters || []).length ? `<p>キャラクター：${a.characters.map(esc).join("、")}</p>` : ""}
    ${(a.relatedWorks || []).length ? `<p>元ネタ：${a.relatedWorks.map(esc).join("、")}</p>` : ""}
    ${(a.comments || []).map((c) => `<div class="comment"><b>${esc(c.userName || "")}</b><br>${esc(c.body)}</div>`).join("")}`;
}
document.getElementById("back").addEventListener("click", renderGallery);

async function init() {
  const mock = new URLSearchParams(location.search).has("mock") || !config.discordClientId;
  if (mock) { artworks = MOCK; statusEl.textContent = "モック表示中（Discord内では実データになります）"; renderGallery(); statusEl.hidden = false; return; }
  try {
    const { DiscordSDK } = await import("/.proxy/unpkg/@discord/embedded-app-sdk@2/output/index.mjs");
    const sdk = new DiscordSDK(config.discordClientId);
    await sdk.ready();
    const { code } = await sdk.commands.authorize({ client_id: config.discordClientId, response_type: "code", state: "", prompt: "none", scope: ["identify"] });
    const res = await fetch(config.apiBase, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || data.message || "認証に失敗しました");
    accessToken = data.accessToken;
    await sdk.commands.authenticate({ access_token: accessToken });
    artworks = data.artworks || [];
    renderGallery();
  } catch (e) {
    statusEl.textContent = `開けませんでした: ${e.message}（許可リストに入っているか、セットアップ手順を確認してください）`;
  }
}
init();
