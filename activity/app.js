// ART MEMORY Activity 和風デザイン: 縁側ホーム＋閲覧・詳細（検索・絞り込み・お気に入り維持）
// 登録は画面の入口とフォーム見た目まで（実登録は次段階）、遊びは準備中、詳細の志乃コメントは定型文（AI総評は将来）
// - Discord内: Embedded App SDKで認可コード取得 → Edge Functionで許可リスト照合＋データ取得
// - Discord外 / ?mock=1 / Client ID未設定: モックデータで見た目確認（お気に入りは画面内だけで切り替え）
const config = window.ART_MEMORY_CONFIG || {};
const statusEl = document.getElementById("status");
const controlsEl = document.getElementById("controls");
const galleryEl = document.getElementById("gallery");
const detailEl = document.getElementById("detail");
const detailBody = document.getElementById("detail-body");
const searchEl = document.getElementById("search");
const resultCountEl = document.getElementById("result-count");
const favoritesBtn = document.getElementById("filter-favorites");
const views = { home: document.getElementById("view-home"), register: document.getElementById("view-register"), browse: document.getElementById("view-browse"), play: document.getElementById("view-play"), detail: detailEl };
const HOME_COMMENTS = [
  "いらっしゃいませ。今日はどの作品に会いに来られましたか？",
  "作品だけでなく、その作品を作った人のことも、きちんと覚えておりますよ。",
  "縁側で少し休んでいかれませんか。お茶と、甘いものもございます。",
  "新しい作品も、昔の作品も、ここでいつでも見返せますよ。",
];
function showView(name) {
  for (const [key, el] of Object.entries(views)) el.hidden = key !== name;
  if (name === "home") document.getElementById("home-comment").textContent = HOME_COMMENTS[Math.floor(Math.random() * HOME_COMMENTS.length)];
  if (name === "browse") renderGallery();
}
document.querySelectorAll("[data-go]").forEach((el) => el.addEventListener("click", () => showView(el.dataset.go)));
// 登録フォーム: 進捗に合わせて志乃の吹き出しを変える（実登録は次段階）
const regComment = document.getElementById("register-comment");
const regMessages = { "reg-image": "どのような作品を登録なされますか？", "reg-title": "題名を教えてくださいね。", "reg-author": "描かれた方のお名前も、大切に覚えます。", "reg-related": "元になった作品があれば、教えてください。", "reg-characters": "描かれている方々のお名前ですね。", "reg-tags": "探しやすいよう、目印を付けましょう。", "reg-description": "作品への思いも、添えられますよ。" };
for (const [id, msg] of Object.entries(regMessages)) document.getElementById(id).addEventListener("focus", () => { regComment.textContent = msg; });
document.getElementById("reg-image").addEventListener("change", (ev) => {
  const file = ev.target.files[0]; const img = document.getElementById("reg-preview");
  if (!file) { img.hidden = true; return; }
  img.src = URL.createObjectURL(file); img.hidden = false;
  regComment.textContent = "拝見しました。題名を教えてくださいね。";
});
document.getElementById("register-form").addEventListener("submit", (ev) => ev.preventDefault());
const filterEls = {
  author: document.getElementById("filter-author"),
  related: document.getElementById("filter-related"),
  character: document.getElementById("filter-character"),
  tag: document.getElementById("filter-tag"),
};
let accessToken = null;
let artworks = [];
let favoritesOnly = false;

const MOCK = [
  { id: "mock-1", seq: 1, title: "モック作品1", author: "作者A", registeredBy: "作者A", description: "見た目確認用のモックです。", imageUrl: null, tags: ["オリジナル"], characters: [], relatedWorks: [], comments: [], isFavorite: true },
  { id: "mock-2", seq: 2, title: "モック作品2", author: "作者B", registeredBy: "作者B", description: "", imageUrl: null, tags: ["ファンアート"], characters: ["キャラクターX"], relatedWorks: ["元ネタY"], comments: [{ userName: "作者A", body: "いいね！" }], isFavorite: false },
  { id: "mock-3", seq: 3, title: "夕焼けの練習", author: "作者A", registeredBy: "作者A", description: "", imageUrl: null, tags: ["オリジナル", "水彩"], characters: [], relatedWorks: [], comments: [], isFavorite: false },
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
function norm(s) { return String(s ?? "").normalize("NFKC").toLowerCase(); }

function uniqueSorted(values) {
  return [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b, "ja"));
}

function fillFilterOptions() {
  const sources = {
    author: artworks.map((a) => a.author),
    related: artworks.flatMap((a) => a.relatedWorks || []),
    character: artworks.flatMap((a) => a.characters || []),
    tag: artworks.flatMap((a) => a.tags || []),
  };
  for (const [key, el] of Object.entries(filterEls)) {
    const current = el.value;
    el.innerHTML = `<option value="">すべて</option>` +
      uniqueSorted(sources[key]).map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join("");
    el.value = [...el.options].some((o) => o.value === current) ? current : "";
  }
}

function filteredArtworks() {
  const q = norm(searchEl.value.trim());
  return artworks.filter((a) =>
    (!q || norm(a.title).includes(q)) &&
    (!filterEls.author.value || a.author === filterEls.author.value) &&
    (!filterEls.related.value || (a.relatedWorks || []).includes(filterEls.related.value)) &&
    (!filterEls.character.value || (a.characters || []).includes(filterEls.character.value)) &&
    (!filterEls.tag.value || (a.tags || []).includes(filterEls.tag.value)) &&
    (!favoritesOnly || a.isFavorite));
}

function renderGallery() {
  statusEl.hidden = true;
  controlsEl.hidden = false; galleryEl.hidden = false;
  const list = filteredArtworks();
  resultCountEl.textContent = `${list.length} / ${artworks.length} 件`;
  galleryEl.innerHTML = list.map((a) => `
    <button class="card" data-id="${esc(a.id)}" type="button">
      ${a.imageUrl ? `<img src="${esc(proxiedImageUrl(a.imageUrl))}" alt="">` : `<span class="no-image">NO IMAGE</span>`}
      <span class="meta"><span class="title">${a.isFavorite ? "⭐ " : ""}${esc(a.seq)}. ${esc(a.title)}</span><br>
      <span class="author">作者：${esc(a.author)}</span></span>
    </button>`).join("") || "<p>条件に合う作品がありません。</p>";
  galleryEl.querySelectorAll(".card").forEach((el) => el.addEventListener("click", () => showDetail(el.dataset.id)));
}

async function toggleFavorite(a) {
  if (accessToken) {
    const res = await fetch(config.apiBase, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accessToken, action: "toggleFavorite", artworkId: a.id }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || data.message || "お気に入りの更新に失敗しました");
    a.isFavorite = !!data.isFavorite;
  } else {
    a.isFavorite = !a.isFavorite; // モック表示では画面内だけで切り替える
  }
  const inList = artworks.find((x) => x.id === a.id);
  if (inList) inList.isFavorite = a.isFavorite;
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
  showView("detail");
  document.getElementById("detail-comment").textContent = a.description
    ? "この作品のことも、作った方のことも、きちんと覚えておりますよ。"
    : "大切に預かっている作品です。ゆっくりご覧くださいね。";
  const renderDetail = () => {
    detailBody.innerHTML = `
    <h2>${esc(a.seq)}. ${esc(a.title)}</h2>
    <button id="favorite-toggle" type="button">${a.isFavorite ? "⭐ お気に入りから外す" : "☆ お気に入りに追加"}</button>
    ${a.imageUrl ? `<img src="${esc(proxiedImageUrl(a.imageUrl))}" alt="">` : ""}
    <p>作者：${esc(a.author)}／登録者：${esc(a.registeredBy || "登録者不明")}</p>
    ${a.description ? `<p>${esc(a.description)}</p>` : ""}
    <p class="tags">${(a.tags || []).map((t) => `<span>${esc(t)}</span>`).join("")}</p>
    ${(a.characters || []).length ? `<p>キャラクター：${a.characters.map(esc).join("、")}</p>` : ""}
    ${(a.relatedWorks || []).length ? `<p>元ネタ：${a.relatedWorks.map(esc).join("、")}</p>` : ""}
    ${(a.comments || []).map((c) => `<div class="comment"><b>${esc(c.userName || "")}</b><br>${esc(c.body)}</div>`).join("")}`;
    document.getElementById("favorite-toggle").addEventListener("click", async (ev) => {
      ev.currentTarget.disabled = true;
      try { await toggleFavorite(a); renderDetail(); }
      catch (e) { ev.currentTarget.disabled = false; statusEl.hidden = false; statusEl.textContent = e.message; }
    });
  };
  renderDetail();
}
document.getElementById("back").addEventListener("click", () => showView("browse"));
searchEl.addEventListener("input", renderGallery);
Object.values(filterEls).forEach((el) => el.addEventListener("change", renderGallery));
favoritesBtn.addEventListener("click", () => {
  favoritesOnly = !favoritesOnly;
  favoritesBtn.setAttribute("aria-pressed", String(favoritesOnly));
  favoritesBtn.classList.toggle("active", favoritesOnly);
  renderGallery();
});
document.getElementById("filter-clear").addEventListener("click", () => {
  searchEl.value = "";
  Object.values(filterEls).forEach((el) => { el.value = ""; });
  favoritesOnly = false;
  favoritesBtn.setAttribute("aria-pressed", "false");
  favoritesBtn.classList.remove("active");
  renderGallery();
});

async function init() {
  const mock = new URLSearchParams(location.search).has("mock") || !config.discordClientId;
  if (mock) {
    artworks = MOCK.map((a) => ({ ...a }));
    fillFilterOptions(); showView("home");
    statusEl.textContent = "モック表示中（Discord内では実データになります）"; statusEl.hidden = false;
    return;
  }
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
    fillFilterOptions();
    showView("home");
  } catch (e) {
    statusEl.textContent = `開けませんでした: ${e.message}（許可リストに入っているか、セットアップ手順を確認してください）`;
  }
}
init();
