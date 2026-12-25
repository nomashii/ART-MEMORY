// ART MEMORY Activity 和風デザイン: 縁側ホーム＋登録・閲覧・詳細（検索・絞り込み・お気に入り維持）
// 登録は既存マスタ選択を基本にし、新規作成は明示操作＋似た名前の確認を挟む（表記ゆれ防止）。
// 遊びは今日の一枚・お題ルーレット・線画交換・ジグソーパズル・神経衰弱・
// スポイトクイズ・トリミング当て・絵しりとり・もしも○○だったら。
// 背景音楽は非公開Storageの署名付きURLをループ再生（音源は公開リポジトリに置かない）。
// 志乃の一言は詳細画面の吹き出しに表示する。保存済みの一言を毎回そのまま使い、
// 無い・読み込めない時はデフォルトの吹き出し文を表示する。生成はサーバー側だけで行い、
// サーバーが有効（shinoCommentEnabled）と答えた時だけ後付け生成ボタンを出す。
// 無効な間はボタンも出ず、画面から画像が外部送信されることはない。
// - Discord内: Embedded App SDKで認可コード取得 → Edge Functionで許可リスト照合＋データ取得
// - Discord外 / ?mock=1 / Client ID未設定: モックデータで見た目確認（お気に入りは画面内だけで切り替え）
import { initLineArt } from "./play-lineart.js";
import { initPuzzle } from "./play-puzzle.js";
import { initMemory } from "./play-memory.js";
import { initPaletteQuiz, initCropQuiz, initShiritori, initWhatIf, shiritoriOk, shiritoriEnds } from "./play-extra.js";
// 志乃の立ち絵: 5枚（表情違い）から開くたびにランダムに1枚選び、全画面で同じ絵を使う。
// 選ばれた1枚だけ読み込むので、残り4枚の通信は発生しない。
const shinoStanding = `./assets/shino-${1 + Math.floor(Math.random() * 5)}.svg`;
document.querySelectorAll("[data-shino-standing]").forEach((el) => { el.src = shinoStanding; });
const config = window.ART_MEMORY_CONFIG || {};
const statusEl = document.getElementById("status");
const controlsEl = document.getElementById("controls");
const galleryEl = document.getElementById("gallery");
const detailEl = document.getElementById("detail");
const detailBody = document.getElementById("detail-body");
const searchEl = document.getElementById("search");
const resultCountEl = document.getElementById("result-count");
const favoritesBtn = document.getElementById("filter-favorites");
const views = { home: document.getElementById("view-home"), register: document.getElementById("view-register"), browse: document.getElementById("view-browse"), play: document.getElementById("view-play"), "play-daily": document.getElementById("view-play-daily"), "play-roulette": document.getElementById("view-play-roulette"), "play-lineart": document.getElementById("view-play-lineart"), "play-puzzle": document.getElementById("view-play-puzzle"), "play-memory": document.getElementById("view-play-memory"), "play-palette": document.getElementById("view-play-palette"), "play-crop": document.getElementById("view-play-crop"), "play-shiritori": document.getElementById("view-play-shiritori"), "play-whatif": document.getElementById("view-play-whatif"), detail: detailEl };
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
  if (name === "play-daily" || name === "play-roulette") loadPlay();
  if (name === "play-lineart") initLineArtView();
  if (name === "play-puzzle") initPuzzleView();
  if (name === "play-memory") initMemoryView();
  if (name === "play-palette") initPaletteQuiz({ root: document.getElementById("palette-body"), artworks: proxiedArtworks, speech: setPlayComment });
  if (name === "play-crop") initCropQuiz({ root: document.getElementById("crop-body"), artworks: proxiedArtworks, speech: setPlayComment });
  if (name === "play-shiritori") initShiritori({ root: document.getElementById("shiritori-body"), api: extraPlayApi, speech: setPlayComment });
  if (name === "play-whatif") initWhatIf({ root: document.getElementById("whatif-body"), api: extraPlayApi, artworks: proxiedArtworks, characters: () => masters.characters, speech: setPlayComment });
}
document.querySelectorAll("[data-go]").forEach((el) => el.addEventListener("click", () => showView(el.dataset.go)));
// 登録フォーム: 進捗に合わせて志乃の吹き出しを変える
const regComment = document.getElementById("register-comment");
const regMessages = { "reg-image": "どのような作品を登録なされますか？", "reg-title": "題名を教えてくださいね。", "reg-author-select": "描かれた方のお名前も、大切に覚えます。", "reg-author-new": "新しい方のお名前ですね。表記を確認しましょう。", "reg-related-new": "元になった作品があれば、教えてください。", "reg-character-new": "描かれている方々のお名前ですね。", "reg-tag-new": "探しやすいよう、目印を付けましょう。", "reg-description": "作品への思いも、添えられますよ。" };
for (const [id, msg] of Object.entries(regMessages)) document.getElementById(id).addEventListener("focus", () => { regComment.textContent = msg; });
document.querySelectorAll('input[name="reg-kind"]').forEach((el) => el.addEventListener("change", () => {
  regComment.textContent = el.value === "ファンアート" && el.checked
    ? "ファンアートですね。元ネタも選べますよ。"
    : "オリジナルですね。大切に預かります。";
}));
const filterEls = {
  author: document.getElementById("filter-author"),
  related: document.getElementById("filter-related"),
  character: document.getElementById("filter-character"),
  tag: document.getElementById("filter-tag"),
};
let accessToken = null;
let artworks = [];
let favoritesOnly = false;
let currentUser = null;
let shinoCommentEnabled = false; // サーバー（Edge Function）のフラグ。初期値はOFF
let masters = { authors: [], relatedWorks: [], characters: [], tags: [] };
const pendingNew = { relatedWorks: [], characters: [], tags: [] };
let confirmedSimilarAuthor = "";
const MASTER_UI = {
  relatedWorks: { label: "元ネタ", list: "reg-related-list", pending: "reg-related-pending", input: "reg-related-new", warning: "reg-related-warning" },
  characters: { label: "キャラクター", list: "reg-character-list", pending: "reg-character-pending", input: "reg-character-new", warning: "reg-character-warning" },
  tags: { label: "タグ", list: "reg-tag-list", pending: "reg-tag-pending", input: "reg-tag-new", warning: "reg-tag-warning" },
};

// モックでもパズル・神経衰弱・線画交換を確認できるよう、仮画像（SVG）を付ける
function mockImage(label, c1, c2) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/></linearGradient></defs><rect width="600" height="600" fill="url(#g)"/><circle cx="430" cy="150" r="80" fill="rgba(255,250,240,.75)"/><path d="M0 470 Q180 360 330 450 T600 420 V600 H0 Z" fill="rgba(59,47,42,.35)"/><text x="300" y="320" font-size="44" text-anchor="middle" fill="#fffaf0" font-family="serif">${label}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
const MOCK = [
  { id: "mock-1", seq: 1, title: "モック作品1", author: "作者A", registeredBy: "作者A", description: "見た目確認用のモックです。", shinoComment: "夕焼けの色を、少しずつ重ねて描かれたのですね。その丁寧さが伝わってまいります。", imageUrl: mockImage("作品1", "#9b3d34", "#e8b4a0"), tags: ["オリジナル"], characters: [], relatedWorks: [], comments: [], isFavorite: true },
  { id: "mock-2", seq: 2, title: "モック作品2", author: "作者B", registeredBy: "作者B", description: "", imageUrl: mockImage("作品2", "#3d5a80", "#a8c5e0"), tags: ["ファンアート"], characters: ["キャラクターX"], relatedWorks: ["元ネタY"], comments: [{ userName: "作者A", body: "いいね！" }], isFavorite: false },
  { id: "mock-3", seq: 3, title: "夕焼けの練習", author: "作者A", registeredBy: "作者A", description: "", imageUrl: mockImage("夕焼け", "#b98a3e", "#f2d492"), tags: ["オリジナル", "水彩"], characters: [], relatedWorks: [], comments: [], isFavorite: false },
  { id: "mock-4", seq: 4, title: "紫陽花と縁側", author: "作者B", registeredBy: "作者B", description: "", imageUrl: mockImage("紫陽花", "#7a6aa8", "#c9bfe0"), tags: ["オリジナル"], characters: [], relatedWorks: [], comments: [], isFavorite: false },
  { id: "mock-5", seq: 5, title: "海辺の灯台", author: "作者A", registeredBy: "作者A", description: "", imageUrl: mockImage("灯台", "#2a7f7f", "#a8ddd3"), tags: ["オリジナル"], characters: [], relatedWorks: [], comments: [], isFavorite: false },
  { id: "mock-6", seq: 6, title: "春風みたいな", author: "作者B", registeredBy: "作者B", description: "", imageUrl: mockImage("春風", "#7fae6a", "#d8ecc8"), tags: ["オリジナル"], characters: [], relatedWorks: [], comments: [], isFavorite: false },
  { id: "mock-7", seq: 7, title: "月明かりのお茶会", author: "作者A", registeredBy: "作者A", description: "", imageUrl: mockImage("お茶会", "#4a4468", "#9a92c0"), tags: ["オリジナル"], characters: [], relatedWorks: [], comments: [], isFavorite: false },
  { id: "mock-8", seq: 8, title: "小さな喫茶店", author: "作者B", registeredBy: "作者B", description: "", imageUrl: mockImage("喫茶店", "#8a5a3b", "#e0c0a0"), tags: ["オリジナル"], characters: [], relatedWorks: [], comments: [], isFavorite: false },
];

const MOCK_MASTERS = {
  authors: ["作者A", "作者B"],
  relatedWorks: [{ id: "mock-related-y", name: "元ネタY", aliases: [] }],
  characters: [{ id: "mock-character-x", name: "キャラクターX", aliases: [], relatedWorkIds: ["mock-related-y"], relatedWorkNames: ["元ネタY"] }],
  tags: [
    { id: "mock-tag-original", name: "オリジナル", aliases: [] },
    { id: "mock-tag-fanart", name: "ファンアート", aliases: [] },
    { id: "mock-tag-watercolor", name: "水彩", aliases: [] },
  ],
};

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

// ===== 背景音楽（BGM） =====
// audio要素は画面の外に1つだけあるので、画面を移動しても再生が止まらない。
// 再生ボタンを押すともう一度押すまでループ再生。デフォルト音量は小さめ（25%）。
// 音源が未アップロード／Edge Function未更新の場合はボタンを無効にして案内を出す。
const bgmAudio = document.getElementById("bgm-audio");
const bgmToggle = document.getElementById("bgm-toggle");
const bgmVolume = document.getElementById("bgm-volume");
const bgmNote = document.getElementById("bgm-note");
const BGM_DEFAULT_VOLUME = 0.25;
let bgmReady = false;
bgmAudio.loop = true;
bgmAudio.volume = BGM_DEFAULT_VOLUME;
bgmVolume.value = String(Math.round(BGM_DEFAULT_VOLUME * 100));
function setBgmUi(playing) {
  bgmToggle.textContent = playing ? "♪ BGMを止める" : "♪ BGMを再生";
  bgmToggle.setAttribute("aria-pressed", String(playing));
  bgmToggle.classList.toggle("active", playing);
}
function setBgmUnavailable(message) {
  bgmReady = false;
  bgmToggle.disabled = true;
  setBgmUi(false);
  bgmNote.textContent = message;
}
function setupBgm(url) {
  if (!url) {
    setBgmUnavailable("BGMはまだ準備中です（音源のアップロード待ち）");
    return;
  }
  bgmAudio.src = proxiedImageUrl(url);
  bgmReady = true;
  bgmToggle.disabled = false;
  bgmNote.textContent = "";
  setBgmUi(false);
}
async function refreshBgmUrl() {
  if (!accessToken) return false;
  try {
    const res = await fetch(config.apiBase, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accessToken, action: "getBgm" }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.bgmUrl) { setupBgm(data.bgmUrl); return true; }
  } catch { /* 案内表示に落とす */ }
  return false;
}
bgmVolume.addEventListener("input", () => { bgmAudio.volume = Number(bgmVolume.value) / 100; });
bgmToggle.addEventListener("click", async () => {
  if (!bgmReady) return;
  if (!bgmAudio.paused) { bgmAudio.pause(); setBgmUi(false); return; }
  try {
    await bgmAudio.play();
    setBgmUi(true);
    bgmNote.textContent = "";
  } catch {
    // 署名付きURLの期限切れなど。新しいURLを取り直して一度だけ再試行する
    if (await refreshBgmUrl()) {
      try { await bgmAudio.play(); setBgmUi(true); return; } catch { /* 下の案内へ */ }
    }
    setBgmUnavailable("BGMを再生できませんでした。画面を開き直してみてください");
  }
});
bgmAudio.addEventListener("error", () => {
  if (bgmReady) setBgmUnavailable("BGMを読み込めませんでした（音源のアップロードを確認してください）");
});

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


// ===== 作品登録（表記ゆれ防止） =====
// Bot側と同じ考え方: 正規化（NFKC・空白・大小文字）で完全一致する名前は既存を使い、
// かな揺れ・部分一致で似ている名前は候補を提示して確認する。自動統合はしない。
function normalizeName(value) {
  return String(value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}
function cleanName(value) {
  return String(value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ");
}
function normalizeKana(value) {
  return normalizeName(value).replace(/[ァ-ヶ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60));
}
function namesOf(item) {
  return [item.name, ...(item.aliases || [])].filter(Boolean);
}
function exactMaster(name, items) {
  const target = normalizeName(name);
  return items.find((item) => namesOf(item).some((n) => normalizeName(n) === target)) || null;
}
function similarMasters(name, items) {
  const target = normalizeKana(name);
  if (!target) return [];
  const exact = exactMaster(name, items);
  return items.filter((item) => item !== exact && namesOf(item).some((n) => {
    const candidate = normalizeKana(n);
    return candidate === target || candidate.includes(target) || target.includes(candidate);
  })).slice(0, 5);
}
function deriveMastersFromArtworks() {
  const byName = (names) => uniqueSorted(names).map((name) => ({ id: `name:${name}`, name, aliases: [] }));
  return {
    authors: uniqueSorted(artworks.map((a) => a.author)),
    relatedWorks: byName(artworks.flatMap((a) => a.relatedWorks || [])),
    characters: byName(artworks.flatMap((a) => a.characters || [])),
    tags: byName(artworks.flatMap((a) => a.tags || [])),
  };
}
function checkedMasterIds(kind) {
  return [...document.querySelectorAll(`#${MASTER_UI[kind].list} input[type="checkbox"]:checked`)].map((el) => el.value);
}
function renderPending(kind) {
  const el = document.getElementById(MASTER_UI[kind].pending);
  el.innerHTML = pendingNew[kind].map((item, i) =>
    `<span class="pending-chip">新しい${MASTER_UI[kind].label}：${esc(item.name)}<button type="button" data-remove-pending="${kind}:${i}">取り消す</button></span>`).join("");
  el.querySelectorAll("[data-remove-pending]").forEach((btn) => btn.addEventListener("click", () => {
    pendingNew[kind].splice(Number(btn.dataset.removePending.split(":")[1]), 1);
    renderPending(kind);
  }));
}
function masterLabel(kind, item) {
  const notes = [];
  if (kind === "characters" && (item.relatedWorkNames || []).length) notes.push(`元ネタ：${item.relatedWorkNames.join("、")}`);
  if ((item.aliases || []).length) notes.push(`別名：${item.aliases.join("、")}`);
  return `${esc(item.name)}${notes.length ? `<small>${esc(notes.join("／"))}</small>` : ""}`;
}
function renderMasterOptions() {
  const authorSelect = document.getElementById("reg-author-select");
  const currentAuthor = authorSelect.value;
  authorSelect.innerHTML = `<option value="">作者を選んでください</option>` +
    masters.authors.map((name) => `<option value="${esc(name)}">${esc(name)}</option>`).join("") +
    `<option value="__new">新しい作者を登録する</option>`;
  authorSelect.value = [...authorSelect.options].some((o) => o.value === currentAuthor) ? currentAuthor : "";
  document.getElementById("reg-author-new-wrap").hidden = authorSelect.value !== "__new";
  for (const kind of Object.keys(MASTER_UI)) {
    const checked = new Set(checkedMasterIds(kind));
    let items = [...(masters[kind] || [])].sort((a, b) => a.name.localeCompare(b.name, "ja"));
    if (kind === "tags") items = items.filter((item) => !["オリジナル", "ファンアート"].includes(item.name));
    document.getElementById(MASTER_UI[kind].list).innerHTML = items.length
      ? items.map((item) => `<label><input type="checkbox" value="${esc(item.id)}" ${checked.has(item.id) ? "checked" : ""}><span>${masterLabel(kind, item)}</span></label>`).join("")
      : `<p class="note">登録済みの${MASTER_UI[kind].label}はまだありません。</p>`;
    renderPending(kind);
  }
}
function showSimilarWarning(kind, name, exact, similars) {
  const ui = MASTER_UI[kind];
  const box = document.getElementById(ui.warning);
  const candidates = exact ? [exact] : similars;
  box.innerHTML = `<p>${exact
    ? `「${esc(name)}」は、すでに登録されている${ui.label}「${esc(exact.name)}」と同じ表記です。新しい${ui.label}は作らず、既存のものを使いましょう。`
    : `「${esc(name)}」に似た${ui.label}が見つかりました。表記ゆれではないか、確認してください。`}</p>
    <div class="warning-actions">
      ${candidates.map((item) => `<button type="button" data-use-existing="${esc(item.id)}">既存の「${esc(item.name)}」を使う</button>`).join("")}
      ${exact ? "" : `<button type="button" data-create-anyway="1">似ていても「${esc(name)}」を新規作成する</button>`}
      <button type="button" data-cancel-new="1">やめる</button>
    </div>`;
  box.hidden = false;
  regComment.textContent = "似た名前がございます。どちらになさいますか？";
  box.querySelectorAll("[data-use-existing]").forEach((btn) => btn.addEventListener("click", () => {
    const checkbox = document.querySelector(`#${ui.list} input[value="${CSS.escape(btn.dataset.useExisting)}"]`);
    if (checkbox) checkbox.checked = true;
    document.getElementById(ui.input).value = "";
    box.hidden = true;
    regComment.textContent = "既存のものを使いますね。ありがとうございます。";
  }));
  const anyway = box.querySelector("[data-create-anyway]");
  if (anyway) anyway.addEventListener("click", () => {
    pendingNew[kind].push({ name, confirmSimilar: true });
    document.getElementById(ui.input).value = "";
    box.hidden = true;
    renderPending(kind);
    regComment.textContent = `新しい${ui.label}として覚えますね。`;
  });
  box.querySelector("[data-cancel-new]").addEventListener("click", () => { box.hidden = true; });
}
function addNewMaster(kind) {
  const ui = MASTER_UI[kind];
  const input = document.getElementById(ui.input);
  const name = cleanName(input.value);
  const box = document.getElementById(ui.warning);
  box.hidden = true;
  if (!name) { regComment.textContent = `新しい${ui.label}のお名前を教えてください。`; input.focus(); return; }
  if (pendingNew[kind].some((item) => normalizeName(item.name) === normalizeName(name))) {
    regComment.textContent = `「${name}」は、すでに新しい${ui.label}として選ばれていますよ。`;
    return;
  }
  const exact = exactMaster(name, masters[kind] || []);
  const similars = similarMasters(name, masters[kind] || []);
  if (exact || similars.length) { showSimilarWarning(kind, name, exact, similars); return; }
  pendingNew[kind].push({ name, confirmSimilar: false });
  input.value = "";
  renderPending(kind);
  regComment.textContent = `新しい${ui.label}として覚えますね。`;
}
document.querySelectorAll("[data-add-master]").forEach((btn) =>
  btn.addEventListener("click", () => addNewMaster(btn.dataset.addMaster)));
for (const kind of Object.keys(MASTER_UI)) {
  document.getElementById(MASTER_UI[kind].input).addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); addNewMaster(kind); }
  });
}
// 作者: 既存プルダウンが基本。新規名は似た既存作者を確認する
function authorCandidates(name) {
  const items = masters.authors.map((author) => ({ id: author, name: author, aliases: [] }));
  return { exact: exactMaster(name, items), similars: similarMasters(name, items) };
}
function checkAuthorWarning() {
  const select = document.getElementById("reg-author-select");
  const input = document.getElementById("reg-author-new");
  const box = document.getElementById("reg-author-warning");
  document.getElementById("reg-author-new-wrap").hidden = select.value !== "__new";
  if (select.value !== "__new") { box.hidden = true; return true; }
  const name = cleanName(input.value);
  if (!name) { box.hidden = true; return false; }
  const { exact, similars } = authorCandidates(name);
  if (!exact && (!similars.length || confirmedSimilarAuthor === name)) { box.hidden = true; return true; }
  box.innerHTML = `<p>${exact
    ? `「${esc(name)}」は、すでに登録されている作者「${esc(exact.name)}」と同じ表記です。既存の作者を選んでください。`
    : `「${esc(name)}」に似た作者が見つかりました。表記ゆれではないか、確認してください。`}</p>
    <div class="warning-actions">
      ${(exact ? [exact] : similars).map((item) => `<button type="button" data-use-author="${esc(item.name)}">既存の「${esc(item.name)}」を使う</button>`).join("")}
      ${exact ? "" : `<button type="button" data-confirm-author="1">似ていても「${esc(name)}」で登録する</button>`}
    </div>`;
  box.hidden = false;
  regComment.textContent = "似たお名前がございます。確認をお願いできますか？";
  box.querySelectorAll("[data-use-author]").forEach((btn) => btn.addEventListener("click", () => {
    select.value = btn.dataset.useAuthor;
    input.value = "";
    confirmedSimilarAuthor = "";
    checkAuthorWarning();
    regComment.textContent = "既存のお名前を使いますね。";
  }));
  const confirm = box.querySelector("[data-confirm-author]");
  if (confirm) confirm.addEventListener("click", () => {
    confirmedSimilarAuthor = name;
    box.hidden = true;
    regComment.textContent = "承知しました。そのお名前で覚えますね。";
  });
  return false;
}
document.getElementById("reg-author-select").addEventListener("change", checkAuthorWarning);
document.getElementById("reg-author-new").addEventListener("input", () => {
  if (confirmedSimilarAuthor !== cleanName(document.getElementById("reg-author-new").value)) confirmedSimilarAuthor = "";
  checkAuthorWarning();
});
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
document.getElementById("reg-image").addEventListener("change", (ev) => {
  const file = ev.target.files[0];
  const img = document.getElementById("reg-preview");
  const error = document.getElementById("reg-error");
  error.hidden = true;
  if (!file) { img.hidden = true; return; }
  if (!["image/png", "image/jpeg", "image/gif", "image/webp"].includes(file.type) || file.size > MAX_IMAGE_BYTES) {
    ev.target.value = "";
    img.hidden = true;
    error.textContent = "画像はPNG・JPEG・GIF・WebPで、10MB以下のものを選んでください。";
    error.hidden = false;
    regComment.textContent = "その画像は預かれませんでした。別のものをお願いできますか？";
    return;
  }
  img.src = URL.createObjectURL(file); img.hidden = false;
  regComment.textContent = "拝見しました。題名を教えてくださいね。";
});
function selectedMasterPayload(kind) {
  const ids = [];
  const newItems = [...pendingNew[kind]];
  for (const id of checkedMasterIds(kind)) {
    if (id.startsWith("name:")) newItems.push({ name: id.slice(5), confirmSimilar: true });
    else ids.push(id);
  }
  return { ids, newItems };
}
function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",", 2)[1] || "");
    reader.onerror = () => reject(new Error("画像を読み込めませんでした"));
    reader.readAsDataURL(file);
  });
}
// 登録の再送で作品が重複しないよう、同じ内容の送信では同じ作品IDを使い回す。
// サーバー側は、そのIDの作品が既にあれば新規登録せず既存の作品を返す。
let pendingRegisterAttempt = null;
function newUuid() {
  if (crypto?.randomUUID) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}
function registerAttemptId(payload, file) {
  const fingerprint = JSON.stringify({ payload, file: [file.name, file.size, file.lastModified || 0] });
  if (!pendingRegisterAttempt || pendingRegisterAttempt.fingerprint !== fingerprint) {
    pendingRegisterAttempt = { fingerprint, artworkId: newUuid() };
  }
  return pendingRegisterAttempt.artworkId;
}
function isValidMasters(value) {
  return !!value && Array.isArray(value.authors) &&
    ["relatedWorks", "characters", "tags"].every((kind) =>
      Array.isArray(value[kind]) && value[kind].every((item) => item && item.id && item.name));
}
function resetRegisterForm() {
  pendingRegisterAttempt = null;
  document.getElementById("register-form").reset();
  document.getElementById("reg-preview").hidden = true;
  for (const kind of Object.keys(pendingNew)) pendingNew[kind] = [];
  confirmedSimilarAuthor = "";
  document.querySelectorAll(".similar-warning").forEach((el) => { el.hidden = true; });
  document.getElementById("reg-error").hidden = true;
  renderMasterOptions();
}
function mockRegister(payload, file) {
  const seq = Math.max(0, ...artworks.map((a) => a.seq || 0)) + 1;
  const addMasters = (kind, selectedIds, newItems) => {
    const names = selectedIds.map((id) => masters[kind].find((item) => item.id === id)?.name).filter(Boolean);
    for (const item of newItems) {
      const existing = exactMaster(item.name, masters[kind]);
      if (existing) { names.push(existing.name); continue; }
      const created = { id: `mock-${kind}-${Date.now()}-${names.length}`, name: item.name, aliases: [] };
      masters[kind].push(created);
      names.push(created.name);
    }
    return [...new Set(names)];
  };
  const relatedWorks = addMasters("relatedWorks", payload.relatedWorkIds, payload.newRelatedWorks);
  const characters = addMasters("characters", payload.characterIds, payload.newCharacters);
  const tags = addMasters("tags", payload.tagIds, payload.newTags);
  if (!tags.includes(payload.kind)) tags.push(payload.kind);
  if (!masters.authors.includes(payload.authorName)) masters.authors.push(payload.authorName);
  const artwork = {
    id: `mock-artwork-${Date.now()}`, seq, title: payload.title, author: payload.authorName,
    registeredBy: "モック表示", description: payload.description,
    imageUrl: URL.createObjectURL(file), tags, characters, relatedWorks, comments: [], isFavorite: false, shinoComment: null,
  };
  artworks.push(artwork);
  return artwork;
}
document.getElementById("register-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const error = document.getElementById("reg-error");
  const submit = document.getElementById("reg-submit");
  error.hidden = true;
  const file = document.getElementById("reg-image").files[0];
  const title = cleanName(document.getElementById("reg-title").value);
  const kind = document.querySelector('input[name="reg-kind"]:checked').value;
  const authorSelect = document.getElementById("reg-author-select");
  const authorName = authorSelect.value === "__new"
    ? cleanName(document.getElementById("reg-author-new").value)
    : authorSelect.value;
  const fail = (message) => {
    error.textContent = message;
    error.hidden = false;
    regComment.textContent = "少し確認をお願いできますか？";
  };
  if (!file) return fail("画像を選んでください。");
  if (!title) return fail("タイトルを入力してください。");
  if (!authorName) return fail("作者を選んでください。");
  if (authorSelect.value === "__new" && !checkAuthorWarning()) {
    return fail("似た作者名の確認が済んでいません。既存の作者を使うか、新規でよいか選んでください。");
  }
  for (const masterKind of Object.keys(MASTER_UI)) {
    const pendingName = cleanName(document.getElementById(MASTER_UI[masterKind].input).value);
    if (pendingName) return fail(`新しい${MASTER_UI[masterKind].label}「${pendingName}」は、まだ追加されていません。「新しい${MASTER_UI[masterKind].label}を追加」を押して、似た名前がないか確認してください。`);
  }
  const related = selectedMasterPayload("relatedWorks");
  const characters = selectedMasterPayload("characters");
  const tags = selectedMasterPayload("tags");
  const payload = {
    kind, title, authorName,
    author: authorSelect.value === "__new"
      ? { newName: authorName, confirmSimilar: confirmedSimilarAuthor === authorName }
      : { existingName: authorName },
    description: document.getElementById("reg-description").value.trim(),
    relatedWorkIds: related.ids, newRelatedWorks: related.newItems,
    characterIds: characters.ids, newCharacters: characters.newItems,
    tagIds: tags.ids, newTags: tags.newItems,
  };
  submit.disabled = true;
  submit.textContent = "登録しています…";
  regComment.textContent = "大切に預かりますね。少しお待ちください。";
  try {
    let artwork;
    if (!accessToken) {
      artwork = mockRegister(payload, file);
      statusEl.textContent = "モック表示のため、実データには保存していません。";
      statusEl.hidden = false;
    } else {
      payload.clientArtworkId = registerAttemptId(payload, file);
      const image = { name: file.name, type: file.type, dataBase64: await readFileAsBase64(file) };
      const res = await fetch(config.apiBase, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accessToken, action: "registerArtwork", artwork: payload, image }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const candidates = (data.candidates || []).map((c) => `${c.type}「${c.name}」`).join("、");
        throw new Error((data.error || data.message || "登録に失敗しました") + (candidates ? `（似た候補：${candidates}）` : ""));
      }
      // 登録対応前のEdge Functionは registerArtwork を知らず、作品一覧を200で返す。
      // その場合 data.artwork が無いので、undefined の .id を読まずに理由を出す。
      // この形のレスポンスではサーバー側で登録処理自体が動いていない。
      if (!data?.artwork?.id) {
        throw new Error("登録結果を受け取れませんでした。サーバー側（SupabaseのEdge Function「activity-api」）が登録対応版に更新されていない可能性があります。貼り直し・再デプロイを確認し、作品一覧に増えていないことを見てから、同じ内容でもう一度登録してください。同じ内容の再送では作品は重複しません。");
      }
      artwork = data.artwork;
      if (typeof data.shinoCommentEnabled === "boolean") shinoCommentEnabled = data.shinoCommentEnabled;
      if (isValidMasters(data.masters)) masters = data.masters;
      const existingIndex = artworks.findIndex((a) => a?.id === artwork.id);
      if (existingIndex >= 0) artworks[existingIndex] = artwork; else artworks.push(artwork);
      artworks.sort((a, b) => (a.seq || 0) - (b.seq || 0));
    }
    fillFilterOptions();
    resetRegisterForm();
    regComment.textContent = "作品を登録しました。大切に預かりますね。";
    await showDetail(artwork.id);
  } catch (e) {
    fail(e?.message || "登録に失敗しました。作品一覧に増えていないことを確認してから、もう一度お試しください。");
  } finally {
    submit.disabled = false;
    submit.textContent = "登録する";
  }
});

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
      if (res.ok) {
        const data = await res.json();
        a = data.artwork || a;
        if (typeof data.shinoCommentEnabled === "boolean") shinoCommentEnabled = data.shinoCommentEnabled;
      }
    } catch { /* 一覧のデータで表示を続ける */ }
  }
  if (!a) return;
  showView("detail");
  const renderDetail = () => {
    // 吹き出し: 一度決まった一言（保存済み）を以降も同じ文で出す。
    // 一言が無い・読み込めなかった時はデフォルト文に戻す。
    document.getElementById("detail-comment").textContent =
      (typeof a.shinoComment === "string" && a.shinoComment.trim())
        ? a.shinoComment
        : "この作品のことも、作った方のことも、きちんと覚えておりますよ。";
    detailBody.innerHTML = `
    <h2>${esc(a.seq)}. ${esc(a.title)}</h2>
    <button id="favorite-toggle" type="button">${a.isFavorite ? "⭐ お気に入りから外す" : "☆ お気に入りに追加"}</button>
    ${a.imageUrl ? `<img src="${esc(proxiedImageUrl(a.imageUrl))}" alt="">` : ""}
    <p>作者：${esc(a.author)}／登録者：${esc(a.registeredBy || "登録者不明")}</p>
    ${a.description ? `<p>${esc(a.description)}</p>` : ""}
    ${a.shinoComment ? ""
      : shinoCommentEnabled ? `<div class="shino-comment"><h3>志乃の一言</h3>
          <p class="note">まだ一言がありません。お願いすると、志乃が作品を見て短い一言を残します（作品画像がGeminiへ送られます）。</p>
          <button id="shino-comment-generate" type="button">志乃の一言をお願いする</button>
          <p id="shino-comment-error" class="note" hidden></p></div>` : ""}
    <p class="tags">${(a.tags || []).map((t) => `<span>${esc(t)}</span>`).join("")}</p>
    ${(a.characters || []).length ? `<p>キャラクター：${a.characters.map(esc).join("、")}</p>` : ""}
    ${(a.relatedWorks || []).length ? `<p>元ネタ：${a.relatedWorks.map(esc).join("、")}</p>` : ""}
    ${(a.comments || []).map((c) => `<div class="comment"><b>${esc(c.userName || "")}</b><br>${esc(c.body)}</div>`).join("")}`;
    const shinoBtn = document.getElementById("shino-comment-generate");
    if (shinoBtn) shinoBtn.addEventListener("click", async (ev) => {
      const btn = ev.currentTarget;
      const errEl = document.getElementById("shino-comment-error");
      btn.disabled = true;
      btn.textContent = "志乃が作品を見ています…（最大1分ほどかかることがあります）";
      if (errEl) errEl.hidden = true;
      try {
        if (!accessToken) {
          // モック表示: 外部送信せず、見た目確認用の仮の一言を画面内だけで付ける
          a.shinoComment = "モック表示の一言です。色の重なりが、静かに目を引いてまいりますね。";
        } else {
          const res = await fetch(config.apiBase, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ accessToken, action: "generateShinoComment", artworkId: a.id }),
          });
          const data = await res.json().catch(() => ({}));
          if (typeof data.shinoCommentEnabled === "boolean") shinoCommentEnabled = data.shinoCommentEnabled;
          if (!res.ok || !data.shinoComment) {
            throw new Error(data.error || "今は一言を作れませんでした。作品は無事です。時間を置いて、もう一度お試しください。");
          }
          a.shinoComment = data.shinoComment;
        }
        const inList = artworks.find((x) => x.id === a.id);
        if (inList) inList.shinoComment = a.shinoComment;
        renderDetail();
      } catch (e) {
        btn.disabled = false;
        btn.textContent = "志乃の一言をお願いする";
        if (errEl) { errEl.textContent = e.message; errEl.hidden = false; }
      }
    });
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

// ===== 様々な遊び（今日の一枚＋お題ルーレット枠） =====
// 回答とお題の追加はEdge Function経由で保存する。未対応版・テーブル未作成でも
// ギャラリー自体は開けるよう、遊び画面を開いた時だけ読み込む。
// 選択・今日の一枚・お題ルーレットの各画面に吹き出しとエラー欄があるため、まとめて更新する
const playSpeeches = document.querySelectorAll(".play-speech");
const playErrors = document.querySelectorAll(".play-error");
function setPlayComment(text) { playSpeeches.forEach((el) => { el.textContent = text; }); }
function clearPlayError() { playErrors.forEach((el) => { el.hidden = true; }); }
let playData = null;
let playLoaded = false;
let currentPalette = [];
const DEFAULT_MODIFIERS = ["眠そうな", "夕焼け色の", "雨上がりの", "秘密を抱えた", "お菓子が大好きな", "星空を見上げる", "少しだけ怒った", "春風みたいな"];
const DEFAULT_SUBJECTS = ["縁側の猫", "図書館の少女", "旅する画家", "紫陽花の妖精", "放課後の教室", "海辺の灯台", "和服の剣士", "小さな喫茶店"];
const POSES = ["見上げる構図で", "振り返る瞬間を", "横顔を大きく", "背中越しに景色を入れて", "俯瞰（上から）で", "あおり（下から）で", "手を伸ばすポーズで", "座ってくつろぐ姿を", "走り出す一瞬を", "二人並んで座る姿を", "窓の光を背に受けて", "アップと引きの対比で"];
function playFail(message) {
  playErrors.forEach((el) => { el.textContent = message; el.hidden = false; });
}
function jstDateString(offsetDays = 0) {
  const now = new Date(Date.now() + 9 * 3600 * 1000 + offsetDays * 86400 * 1000);
  return now.toISOString().slice(0, 10);
}
function hashString(text) {
  let h = 2166136261;
  for (const ch of text) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
// 日付で決まる出題（全員同じ）。前日と同じ作品にならないようずらす。
function dailyIndex(dateStr, count, depth = 0) {
  if (count <= 1) return 0;
  let idx = hashString(dateStr) % count;
  if (depth < 30) {
    const prev = new Date(`${dateStr}T00:00:00Z`);
    prev.setUTCDate(prev.getUTCDate() - 1);
    if (idx === dailyIndex(prev.toISOString().slice(0, 10), count, depth + 1)) idx = (idx + 1) % count;
  }
  return idx;
}
function mockPlayData() {
  const sorted = [...artworks].sort((a, b) => (a.seq || 0) - (b.seq || 0));
  const date = jstDateString();
  const artwork = sorted.length ? sorted[dailyIndex(date, sorted.length)] : null;
  return {
    daily: artwork ? {
      date,
      artwork: { id: artwork.id, seq: artwork.seq, imageUrl: artwork.imageUrl },
      choices: uniqueSorted(artworks.map((a) => a.author)),
      myAnswer: null, answers: [], answeredCount: 0, memberCount: 3,
      correctAuthor: null, title: null, _mockAuthor: artwork.author, _mockTitle: artwork.title,
    } : null,
    prompts: { modifiers: [{ id: "mock-1", text: "月明かりの", createdByName: "モック表示" }], subjects: [{ id: "mock-2", text: "お茶会の志乃", createdByName: "モック表示" }] },
    myArtworks: artworks.filter((a) => a.author === "作者A")
      .map((a) => ({ id: a.id, seq: a.seq, title: a.title, imageUrl: a.imageUrl })),
  };
}
async function playApi(payload) {
  const res = await fetch(config.apiBase, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accessToken, ...payload }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.message || "遊びの読み込みに失敗しました");
  return data;
}
async function loadPlay(force = false) {
  if (playLoaded && !force) { renderPlay(); return; }
  clearPlayError();
  try {
    if (!accessToken) {
      if (!playData) playData = mockPlayData();
    } else {
      const data = await playApi({ action: "getPlay" });
      if (!("daily" in data) || !data.prompts) {
        throw new Error("サーバー側（SupabaseのEdge Function「activity-api」）が遊び対応版に更新されていない可能性があります。SQLの実行と貼り直し・再デプロイを確認してください。");
      }
      playData = data;
    }
    playLoaded = true;
    renderPlay();
  } catch (e) {
    document.getElementById("daily-body").innerHTML = "<p>今日の一枚を読み込めませんでした。</p>";
    playFail(e?.message || "遊びの読み込みに失敗しました");
  }
}
function promptText(word) { return typeof word === "string" ? word : (word?.text || ""); }
function renderPlay() {
  if (!playData) return;
  renderDaily();
  const m = playData.prompts?.modifiers || [], sub = playData.prompts?.subjects || [];
  document.getElementById("prompt-count").textContent =
    `みんなが足したお題：○○ ${m.length}件／△△ ${sub.length}件（初期のお題と合わせて引きます）`;
  renderPromptList();
}
function renderPromptList() {
  const box = document.getElementById("prompt-list");
  if (!box) return;
  const group = (slot, label, words) => `
    <div class="prompt-list-group"><h5>${label}</h5>
    ${words.length ? `<ul class="prompt-list">${words.map((w) => {
      const text = promptText(w), id = typeof w === "string" ? "" : (w.id || "");
      const by = typeof w === "string" ? "" : (w.createdByName || "");
      return `<li><span>${esc(text)}${by ? ` <span class="prompt-by">（${esc(by)}）</span>` : ""}</span>
        <button type="button" data-prompt-delete="${esc(slot)}" data-prompt-id="${esc(id)}" data-prompt-text="${esc(text)}">消す</button></li>`;
    }).join("")}</ul>` : `<p class="note">まだありません。</p>`}</div>`;
  box.innerHTML =
    group("modifier", "○○（様子）", playData.prompts?.modifiers || []) +
    group("subject", "△△（もの）", playData.prompts?.subjects || []);
  box.querySelectorAll("[data-prompt-delete]").forEach((btn) =>
    btn.addEventListener("click", () => deletePromptWord(btn)));
}
async function deletePromptWord(btn) {
  // 確認ステップ: 1回目で確認表示、2回目で削除
  if (btn.dataset.confirming !== "1") {
    btn.dataset.confirming = "1";
    btn.textContent = "本当に消す";
    btn.classList.add("confirm-delete");
    setPlayComment(`「${btn.dataset.promptText}」を消してよろしいですか。もう一度押すと消えます。`);
    setTimeout(() => {
      if (btn.isConnected && btn.dataset.confirming === "1") {
        btn.dataset.confirming = ""; btn.textContent = "消す"; btn.classList.remove("confirm-delete");
      }
    }, 6000);
    return;
  }
  const slot = btn.dataset.promptDelete, id = btn.dataset.promptId, text = btn.dataset.promptText;
  clearPlayError();
  btn.disabled = true;
  try {
    if (!accessToken) {
      const list = slot === "modifier" ? playData.prompts.modifiers : playData.prompts.subjects;
      const i = list.findIndex((w) => promptText(w) === text);
      if (i >= 0) list.splice(i, 1);
    } else {
      const data = await playApi({ action: "deletePromptWord", slot, id, text });
      if (!data.prompts) throw new Error("削除結果を受け取れませんでした。画面を開き直して確認してください。サーバー側（Edge Function）の貼り直しも確認してください。");
      playData.prompts = data.prompts;
    }
    setPlayComment(`「${text}」を消しました。`);
    renderPlay();
  } catch (e) {
    btn.disabled = false;
    playFail(e?.message || "お題の削除に失敗しました");
  }
}
function renderDaily() {
  const body = document.getElementById("daily-body");
  const daily = playData.daily;
  if (!daily?.artwork) {
    body.innerHTML = "<p>出題できる作品がまだありません。作品が登録されると、ここに出題されます。</p>";
    return;
  }
  const mine = daily.myAnswer;
  body.innerHTML = `
    <p class="note">${esc(daily.date)} の出題（回答 ${daily.answeredCount} / ${daily.memberCount} 人）</p>
    ${daily.artwork.imageUrl ? `<img class="daily-img" src="${esc(proxiedImageUrl(daily.artwork.imageUrl))}" alt="今日の一枚">` : `<p class="no-image">NO IMAGE</p>`}
    ${mine ? `
      <p>${mine.isCorrect ? "正解です。よく覚えていらっしゃいますね。" : "残念、不正解でした。"}正解は「${esc(daily.correctAuthor || "")}」さん${daily.title ? `の『${esc(daily.title)}』` : ""}です。</p>
      <p class="note">あなたの回答：「${esc(mine.guessedAuthor)}」（その日の回答は変更できません）</p>`
    : `<p>この作品を描かれたのは、どなたでしょう？</p>
      <div class="daily-choices">${daily.choices.map((name) =>
        `<button type="button" data-daily-choice="${esc(name)}">${esc(name)}</button>`).join("")}</div>`}
    ${daily.answers?.length ? `<h4>みんなの回答</h4><ul class="daily-answers">${daily.answers.map((a) =>
      `<li>${esc(a.userName || "メンバー")}${a.isMe ? "（あなた）" : ""}：「${esc(a.guessedAuthor)}」${a.isCorrect ? "○" : "×"}</li>`).join("")}</ul>`
    : `<p class="note">まだ誰も答えていません。</p>`}`;
  body.querySelectorAll("[data-daily-choice]").forEach((btn) =>
    btn.addEventListener("click", () => answerDaily(btn.dataset.dailyChoice, btn)));
}
async function answerDaily(guessedAuthor, btn) {
  clearPlayError();
  btn.disabled = true;
  try {
    if (!accessToken) {
      const daily = playData.daily;
      const isCorrect = guessedAuthor === daily._mockAuthor;
      daily.myAnswer = { guessedAuthor, isCorrect };
      daily.correctAuthor = daily._mockAuthor;
      daily.title = daily._mockTitle;
      daily.answers = [{ userName: "モック表示", guessedAuthor, isCorrect, isMe: true }];
      daily.answeredCount = 1;
    } else {
      const data = await playApi({ action: "answerDaily", guessedAuthor });
      if (!data.daily) throw new Error("回答結果を受け取れませんでした。画面を開き直して確認してください。");
      playData.daily = data.daily;
    }
    setPlayComment(playData.daily.myAnswer?.isCorrect
      ? "正解です。作品も、作った方のことも、よく覚えていらっしゃいますね。"
      : "惜しかったですね。また明日、別の作品でお会いしましょう。");
    renderDaily();
  } catch (e) {
    btn.disabled = false;
    playFail(e?.message || "回答に失敗しました");
  }
}
function drawFrom(list) { return list[Math.floor(Math.random() * list.length)]; }
document.getElementById("theme-draw").addEventListener("click", () => {
  const modifiers = [...DEFAULT_MODIFIERS, ...(playData?.prompts?.modifiers || []).map(promptText)];
  const subjects = [...DEFAULT_SUBJECTS, ...(playData?.prompts?.subjects || []).map(promptText)];
  document.getElementById("theme-result").textContent = `${drawFrom(modifiers)}${drawFrom(subjects)}`;
  setPlayComment("お題を引いてまいりました。どんな作品になるのでしょうね。");
});
async function addPromptWord(slot, inputId) {
  const input = document.getElementById(inputId);
  const text = cleanName(input.value);
  clearPlayError();
  if (!text) { playFail("お題の言葉を入力してください。"); input.focus(); return; }
  try {
    if (!accessToken) {
      const list = slot === "modifier" ? playData.prompts.modifiers : playData.prompts.subjects;
      if ([...DEFAULT_MODIFIERS, ...DEFAULT_SUBJECTS, ...list.map(promptText)].some((w) => normalizeName(w) === normalizeName(text))) {
        throw new Error(`「${text}」は、すでにお題に入っています。`);
      }
      list.push({ id: `mock-${Date.now()}`, text, createdByName: "モック表示" });
    } else {
      const data = await playApi({ action: "addPromptWord", slot, text });
      if (!data.prompts) throw new Error("追加結果を受け取れませんでした。画面を開き直して確認してください。");
      playData.prompts = data.prompts;
    }
    input.value = "";
    setPlayComment(`「${text}」を覚えました。次に引くのが楽しみですね。`);
    renderPlay();
  } catch (e) {
    playFail(e?.message || "お題の追加に失敗しました");
  }
}
document.getElementById("prompt-modifier-add").addEventListener("click", () => addPromptWord("modifier", "prompt-modifier"));
document.getElementById("prompt-subject-add").addEventListener("click", () => addPromptWord("subject", "prompt-subject"));
function hslToHex(h, s, l) {
  const f = (n) => {
    const k = (n + h / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    const c = l - a * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1)));
    return Math.round(255 * c).toString(16).padStart(2, "0");
  };
  return `#${f(0)}${f(8)}${f(4)}`.toUpperCase();
}
document.getElementById("palette-draw").addEventListener("click", () => {
  const base = Math.floor(Math.random() * 360);
  const offsets = [0, 35, 80, 180, 215];
  currentPalette = offsets.map((off, i) =>
    hslToHex((base + off + Math.floor(Math.random() * 21) - 10 + 360) % 360,
      0.45 + Math.random() * 0.3, [0.32, 0.5, 0.68, 0.45, 0.78][i]));
  document.getElementById("palette-result").innerHTML =
    currentPalette.map((hex) => `<span style="background:${hex}" title="${hex}"></span>`).join("");
  document.getElementById("palette-hex").textContent = currentPalette.join(" / ");
  setPlayComment("この色の組み合わせはいかがでしょう。");
});
document.getElementById("palette-copy").addEventListener("click", async () => {
  if (!currentPalette.length) { playFail("先に色を引いてください。"); return; }
  try {
    await navigator.clipboard.writeText(currentPalette.join(", "));
    setPlayComment("色コードを写しましたよ。");
  } catch {
    playFail(`コピーできませんでした。色コードはこちらです：${currentPalette.join(", ")}`);
  }
});
document.getElementById("pose-draw").addEventListener("click", () => {
  document.getElementById("pose-result").textContent = drawFrom(POSES);
  setPlayComment("構図のご提案です。無理のない範囲でどうぞ。");
});
document.getElementById("remake-draw").addEventListener("click", () => {
  const mine = playData?.myArtworks || [];
  const box = document.getElementById("remake-result");
  if (!mine.length) {
    box.innerHTML = `<p class="roulette-result">あなたの過去作品がまだ見つかりませんでした。</p>`;
    setPlayComment("作品を登録なさると、ここで引けるようになりますよ。");
    return;
  }
  const artwork = drawFrom(mine);
  box.innerHTML = `
    ${artwork.imageUrl ? `<img class="remake-img" src="${esc(proxiedImageUrl(artwork.imageUrl))}" alt="">` : ""}
    <p class="roulette-result">『${esc(artwork.title)}』を、今描き直したらどうなるでしょう？</p>`;
  setPlayComment("昔の作品も、大切な記録です。今のあなたなら、どう描かれますか？");
});


// ===== 遊び追加: 線画交換・ジグソーパズル・神経衰弱 =====
// パズルと神経衰弱は画面側だけで動く（保存なし）。線画交換はEdge Function経由で保存する。
function proxiedArtworks() {
  return artworks.map((a) => ({ ...a, imageUrl: proxiedImageUrl(a.imageUrl) }));
}
function proxyLineArts(lineArts) {
  return (lineArts || []).map((line) => ({
    ...line,
    imageUrl: proxiedImageUrl(line.imageUrl),
    colored: (line.colored || []).map((c) => ({ ...c, imageUrl: proxiedImageUrl(c.imageUrl) })),
  }));
}
// モック表示用の線画データ（実データには保存しない）
let mockLineArts = null;
function ensureMockLineArts() {
  if (mockLineArts) return mockLineArts;
  mockLineArts = [{
    id: "mock-line-1", title: "縁側の猫（線画）", author: "作者A",
    description: "モック表示の線画です。ダウンロードして塗ってみてください。",
    imageUrl: mockImage("線画", "#f7f0dd", "#efe3c8"),
    registeredBy: "作者A", createdAt: null,
    colored: [{
      id: "mock-colored-1", title: "縁側の猫（塗り）", author: "作者B",
      description: "", imageUrl: mockImage("塗り", "#b98a3e", "#f2d492"),
      registeredBy: "作者B", createdAt: null,
    }],
  }];
  return mockLineArts;
}
async function lineArtApi(action, payload = {}) {
  if (!accessToken) {
    // モック表示: 画面内だけで完結させる
    const lines = ensureMockLineArts();
    if (action === "getLineArt") return { lineArts: JSON.parse(JSON.stringify(lines)) };
    if (action === "postLineArt") {
      const item = {
        id: `mock-lineart-${Date.now()}`, title: payload.title, author: payload.author,
        description: payload.description || "", imageUrl: payload.imageDataUrl,
        registeredBy: "モック表示", createdAt: null,
      };
      if (payload.kind === "colored") {
        const parent = lines.find((l) => l.id === payload.parentArtworkId);
        if (!parent) throw new Error("その線画が見つかりません。画面を開き直してください。");
        parent.colored.push(item);
      } else {
        lines.unshift({ ...item, colored: [] });
      }
      if (!masters.authors.includes(payload.author)) masters.authors.push(payload.author);
      return { artwork: item, lineArts: JSON.parse(JSON.stringify(lines)) };
    }
    if (action === "removeLineArt") {
      // モックでも確認ステップからの流れを確認できるようにする（実データには触れない）
      const i = lines.findIndex((l) => l.id === payload.artworkId);
      if (i < 0) throw new Error("その線画は、すでに線画交換から外れています。画面を開き直してください。");
      const [removed] = lines.splice(i, 1);
      return {
        removedArtworkId: removed.id,
        removedColoredCount: removed.colored?.length || 0,
        lineArts: JSON.parse(JSON.stringify(lines)),
      };
    }
    throw new Error("不明な操作です");
  }
  const data = await playApi({ action, ...payload });
  if (!Array.isArray(data.lineArts)) {
    throw new Error("線画交換の結果を受け取れませんでした。サーバー側（SupabaseのEdge Function「activity-api」）が線画交換対応版に更新されていない可能性があります。SQLの実行と貼り直し・再デプロイを確認してください。");
  }
  return { ...data, lineArts: proxyLineArts(data.lineArts) };
}
function initLineArtView() {
  initLineArt({
    root: document.getElementById("lineart-body"),
    authors: () => [...masters.authors],
    api: lineArtApi,
    speech: setPlayComment,
    isMock: !accessToken,
  });
}
function initPuzzleView() {
  initPuzzle({
    root: document.getElementById("puzzle-body"),
    artworks: proxiedArtworks,
    speech: setPlayComment,
  });
}
function initMemoryView() {
  initMemory({
    root: document.getElementById("memory-body"),
    artworks: proxiedArtworks,
    speech: setPlayComment,
  });
}

// 絵しりとり・もしも条件の保存（Edge Function経由）。モックは画面内だけ。
let mockShiritori = null;
let mockWhatIf = null;
async function extraPlayApi(action, payload = {}) {
  if (!accessToken) {
    if (!mockShiritori) {
      mockShiritori = [{
        id: "mock-shiritori-1", word: "りんご", imageUrl: mockImage("りんご", "#9b3d34", "#e8b4a0"),
        createdByName: "モック表示", createdAt: null,
      }];
    }
    if (!mockWhatIf) mockWhatIf = [{ id: "mock-whatif-1", text: "縁側でお茶をしていたら", createdByName: "モック表示" }];
    if (action === "getShiritori") return { entries: JSON.parse(JSON.stringify(mockShiritori)) };
    if (action === "postShiritori") {
      const last = mockShiritori[mockShiritori.length - 1];
      if (last && !shiritoriOk(last.word, payload.word)) {
        throw new Error(`「${shiritoriEnds(last.word).last}」から始まる言葉にしてください。`);
      }
      mockShiritori.push({
        id: `mock-shiritori-${Date.now()}`, word: payload.word, imageUrl: payload.imageDataUrl,
        createdByName: "モック表示", createdAt: null,
      });
      return { entries: JSON.parse(JSON.stringify(mockShiritori)) };
    }
    if (action === "getWhatIf") return { conditions: JSON.parse(JSON.stringify(mockWhatIf)) };
    if (action === "addWhatIfCondition") {
      if (mockWhatIf.some((c) => normalizeName(c.text) === normalizeName(payload.text))) {
        throw new Error(`「${payload.text}」は、すでに条件に入っています。`);
      }
      mockWhatIf.push({ id: `mock-whatif-${Date.now()}`, text: payload.text, createdByName: "モック表示" });
      return { conditions: JSON.parse(JSON.stringify(mockWhatIf)) };
    }
    if (action === "deleteWhatIfCondition") {
      mockWhatIf = mockWhatIf.filter((c) => c.id !== payload.id);
      return { conditions: JSON.parse(JSON.stringify(mockWhatIf)) };
    }
    throw new Error("不明な操作です");
  }
  const data = await playApi({ action, ...payload });
  if ((action === "getShiritori" || action === "postShiritori") && !Array.isArray(data.entries)) {
    throw new Error("絵しりとりの結果を受け取れませんでした。サーバー側（SupabaseのEdge Function「activity-api」）が対応版に更新されていない可能性があります。SQLの実行と貼り直し・再デプロイを確認してください。");
  }
  if (action.includes("WhatIf") && !Array.isArray(data.conditions)) {
    throw new Error("もしも条件の結果を受け取れませんでした。サーバー側（SupabaseのEdge Function「activity-api」）が対応版に更新されていない可能性があります。SQLの実行と貼り直し・再デプロイを確認してください。");
  }
  if (Array.isArray(data.entries)) {
    data.entries = data.entries.map((e) => ({ ...e, imageUrl: proxiedImageUrl(e.imageUrl) }));
  }
  return data;
}

async function init() {
  const mock = new URLSearchParams(location.search).has("mock") || !config.discordClientId;
  if (mock) {
    artworks = MOCK.map((a) => ({ ...a }));
    masters = JSON.parse(JSON.stringify(MOCK_MASTERS));
    shinoCommentEnabled = true; // モックでは見た目確認のため有効表示（外部送信はしない）
    fillFilterOptions(); renderMasterOptions(); showView("home");
    statusEl.textContent = "モック表示中（Discord内では実データになります）"; statusEl.hidden = false;
    setBgmUnavailable("モック表示ではBGMは流れません");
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
    currentUser = data.user || null;
    masters = data.masters || deriveMastersFromArtworks();
    shinoCommentEnabled = data.shinoCommentEnabled === true;
    setupBgm(data.bgmUrl || null);
    fillFilterOptions(); renderMasterOptions();
    showView("home");
  } catch (e) {
    setBgmUnavailable("BGMはまだ準備中です");
    statusEl.textContent = `開けませんでした: ${e.message}（許可リストに入っているか、セットアップ手順を確認してください）`;
  }
}
init();
