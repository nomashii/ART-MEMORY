// ART MEMORY Activity 遊び追加: スポイトクイズ・トリミング当て・絵しりとり・もしも○○だったら
// スポイト/トリミングは画面側だけ。絵しりとり・もしも条件は api 経由で保存する。

function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
function pick(list) { return list[Math.floor(Math.random() * list.length)]; }
function withImages(artworks) { return (artworks || []).filter((a) => a && a.imageUrl); }
function choicesFor(answer, artworks, count = 4) {
  const others = shuffle(withImages(artworks).filter((a) => a.id !== answer.id));
  return shuffle([answer, ...others.slice(0, count - 1)]);
}

// ===== スポイトクイズ =====
async function extractPalette(imageUrl, count = 5) {
  const img = new Image();
  img.crossOrigin = "anonymous";
  await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = imageUrl; });
  const size = 72;
  const canvas = document.createElement("canvas");
  canvas.width = size; canvas.height = size;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, size, size);
  const data = ctx.getImageData(0, 0, size, size).data; // CORS不可なら例外→呼び出し側で案内
  const buckets = new Map();
  for (let i = 0; i < data.length; i += 16) {
    const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
    if (a < 200) continue;
    const key = `${r >> 5},${g >> 5},${b >> 5}`;
    const cur = buckets.get(key) || { n: 0, r: 0, g: 0, b: 0 };
    cur.n++; cur.r += r; cur.g += g; cur.b += b;
    buckets.set(key, cur);
  }
  const sorted = [...buckets.values()].sort((x, y) => y.n - x.n);
  const picked = [];
  for (const c of sorted) {
    const rgb = [c.r / c.n, c.g / c.n, c.b / c.n];
    // 近い色ばかりにならないよう距離を空ける
    if (picked.some((p) => Math.hypot(p[0] - rgb[0], p[1] - rgb[1], p[2] - rgb[2]) < 42)) continue;
    picked.push(rgb);
    if (picked.length >= count) break;
  }
  if (picked.length < 3) throw new Error("色を取り出せませんでした");
  return picked.map(([r, g, b]) =>
    "#" + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("").toUpperCase());
}

export function initPaletteQuiz({ root, artworks, speech }) {
  let answer = null, answered = false, score = 0, total = 0;
  async function next() {
    const list = withImages(artworks());
    answered = false;
    if (list.length < 2) { root.innerHTML = `<p class="note">出題できる作品がまだ足りません。作品が増えると遊べます。</p>`; return; }
    root.innerHTML = `<p class="note">色を取り出しています…</p>`;
    // 色が取れる作品を探す（最大5回）
    for (let attempt = 0; attempt < 5; attempt++) {
      answer = pick(list);
      try {
        const palette = await extractPalette(answer.imageUrl, 3 + Math.floor(Math.random() * 3));
        const choices = choicesFor(answer, list);
        root.innerHTML = `
          <p class="note">この配色は、どの作品のものでしょう？（${total ? `${score} / ${total} 正解` : "第1問"}）</p>
          <div class="palette quiz-palette">${palette.map((hex) => `<span style="background:${hex}" title="${hex}"></span>`).join("")}</div>
          <p class="note">${palette.join(" / ")}</p>
          <div class="quiz-choices">${choices.map((c) =>
            `<button type="button" data-choice="${esc(c.id)}">『${esc(c.title)}』（${esc(c.author)}さん）</button>`).join("")}</div>
          <div class="quiz-result"></div>`;
        speech("色だけを見て、作品を思い出せますか？");
        root.querySelectorAll("[data-choice]").forEach((btn) =>
          btn.addEventListener("click", () => judge(btn)));
        return;
      } catch { /* 次の作品で試す */ }
    }
    root.innerHTML = `<p class="note">色を取り出せませんでした。画面を開き直して、もう一度お試しください。</p>`;
  }
  function judge(btn) {
    if (answered) return;
    answered = true; total++;
    const correct = btn.dataset.choice === String(answer.id);
    if (correct) score++;
    root.querySelectorAll("[data-choice]").forEach((b) => {
      b.disabled = true;
      if (b.dataset.choice === String(answer.id)) b.classList.add("active");
    });
    root.querySelector(".quiz-result").innerHTML = `
      <p>${correct ? "正解です。配色で覚えていらっしゃるのですね。" : "惜しいです。"}正解は『${esc(answer.title)}』（${esc(answer.author)}さん）でした。</p>
      <img class="daily-img" src="${esc(answer.imageUrl)}" alt="${esc(answer.title)}">
      <button type="button" data-next>次の問題へ</button>`;
    speech(correct ? "正解です。この配色、覚えておきますね。" : "この配色は、この作品のものでした。");
    root.querySelector("[data-next]").addEventListener("click", next);
  }
  next();
}

// ===== トリミング当て =====
export function initCropQuiz({ root, artworks, speech }) {
  let answer = null, answered = false, score = 0, total = 0;
  function next() {
    const list = withImages(artworks());
    answered = false;
    if (list.length < 2) { root.innerHTML = `<p class="note">出題できる作品がまだ足りません。作品が増えると遊べます。</p>`; return; }
    answer = pick(list);
    const zoom = pick([280, 340, 420]); // %
    const x = Math.floor(Math.random() * 101), y = Math.floor(Math.random() * 101);
    const choices = choicesFor(answer, list);
    root.innerHTML = `
      <p class="note">この一部は、どの作品でしょう？（${total ? `${score} / ${total} 正解` : "第1問"}）</p>
      <div class="crop-view" role="img" aria-label="作品の一部を拡大したもの"
        style="background-image:url(&quot;${esc(answer.imageUrl)}&quot;);background-size:${zoom}%;background-position:${x}% ${y}%"></div>
      <div class="quiz-choices">${choices.map((c) =>
        `<button type="button" data-choice="${esc(c.id)}">『${esc(c.title)}』（${esc(c.author)}さん）</button>`).join("")}</div>
      <div class="quiz-result"></div>`;
    speech("ごく一部だけお見せします。どなたの、どの作品でしょう？");
    root.querySelectorAll("[data-choice]").forEach((btn) =>
      btn.addEventListener("click", () => judge(btn)));
  }
  function judge(btn) {
    if (answered) return;
    answered = true; total++;
    const correct = btn.dataset.choice === String(answer.id);
    if (correct) score++;
    root.querySelectorAll("[data-choice]").forEach((b) => {
      b.disabled = true;
      if (b.dataset.choice === String(answer.id)) b.classList.add("active");
    });
    root.querySelector(".quiz-result").innerHTML = `
      <p>${correct ? "正解です。細部までよく見ていらっしゃいますね。" : "惜しいです。"}正解は『${esc(answer.title)}』（${esc(answer.author)}さん）でした。</p>
      <img class="daily-img" src="${esc(answer.imageUrl)}" alt="${esc(answer.title)}">
      <button type="button" data-next>次の問題へ</button>`;
    speech(correct ? "正解です。こだわりまで覚えていらっしゃるのですね。" : "全体は、こちらです。");
    root.querySelector("[data-next]").addEventListener("click", next);
  }
  next();
}

// ===== 絵しりとり =====
// ゆるい判定: 小さい文字・長音・カタカナ/ひらがなの揺れを吸収する
export function kanaKey(ch) {
  let c = String(ch || "").normalize("NFKC");
  c = c.replace(/[ァ-ヶ]/g, (s) => String.fromCharCode(s.charCodeAt(0) - 0x60));
  const small = { "ぁ": "あ", "ぃ": "い", "ぅ": "う", "ぇ": "え", "ぉ": "お", "っ": "つ", "ゃ": "や", "ゅ": "ゆ", "ょ": "よ", "ゎ": "わ" };
  return small[c] || c;
}
export function shiritoriEnds(word) {
  const w = String(word || "").normalize("NFKC").trim().replace(/[、。！？!?・\s]+$/u, "");
  const chars = [...w];
  if (!chars.length) return { first: "", last: "" };
  let last = chars[chars.length - 1];
  if (last === "ー" && chars.length > 1) last = chars[chars.length - 2]; // 長音は直前の音で判定
  return { first: kanaKey(chars[0]), last: kanaKey(last) };
}
export function shiritoriOk(prevWord, nextWord) {
  if (!prevWord) return true;
  const prev = shiritoriEnds(prevWord), next = shiritoriEnds(nextWord);
  return !!next.first && prev.last === next.first;
}

export function initShiritori({ root, api, speech }) {
  let entries = [], previewUrl = "";
  root.innerHTML = `<p class="note">読み込んでいます…</p>`;
  async function load() {
    try {
      const data = await api("getShiritori");
      entries = data.entries || [];
      render();
    } catch (e) {
      root.innerHTML = `<p class="reg-error">${esc(e.message || "読み込めませんでした")}</p>
        <p class="note">SQLの実行とEdge Functionの貼り直しが済んでいるか確認してください。</p>`;
    }
  }
  function render() {
    const last = entries[entries.length - 1];
    const need = last ? shiritoriEnds(last.word).last : "";
    root.innerHTML = `
      <p class="note">制限時間なしの絵しりとりです。${last
        ? `今は「${esc(need)}」から始まる言葉の番です（ゆるく判定します）。`
        : "最初の言葉から始めましょう。"}</p>
      <div class="shiritori-log">${entries.length ? entries.map((e, i) => `
        <figure class="shiritori-item">
          ${e.imageUrl ? `<img src="${esc(e.imageUrl)}" alt="${esc(e.word)}">` : `<div class="lineart-no-image">NO IMAGE</div>`}
          <figcaption>${i + 1}. 「${esc(e.word)}」${e.createdByName ? `<span class="prompt-by">（${esc(e.createdByName)}）</span>` : ""}</figcaption>
        </figure>${i < entries.length - 1 ? `<span class="shiritori-arrow" aria-hidden="true">→</span>` : ""}`).join("")
        : `<p class="note">まだ始まっていません。</p>`}</div>
      <form class="lineart-form" id="shiritori-form">
        <label>言葉（必須）<input type="text" id="shiritori-word" maxlength="50" placeholder="${need ? `「${esc(need)}」から始まる言葉` : "例：りんご"}" required></label>
        <label>絵（必須）<input type="file" id="shiritori-image" accept="image/png,image/jpeg,image/gif,image/webp" required></label>
        <img id="shiritori-preview" class="lineart-preview" alt="" hidden>
        <p class="reg-error" id="shiritori-error" role="alert" hidden></p>
        <button type="submit" id="shiritori-submit">しりとりに投稿する</button>
      </form>`;
    const fileInput = root.querySelector("#shiritori-image");
    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      const img = root.querySelector("#shiritori-preview");
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      if (file) { previewUrl = URL.createObjectURL(file); img.src = previewUrl; img.hidden = false; }
      else img.hidden = true;
    });
    root.querySelector("#shiritori-form").addEventListener("submit", submit);
  }
  async function submit(ev) {
    ev.preventDefault();
    const word = root.querySelector("#shiritori-word").value.trim();
    const file = root.querySelector("#shiritori-image").files?.[0];
    const err = root.querySelector("#shiritori-error");
    const showErr = (m) => { err.textContent = m; err.hidden = false; };
    err.hidden = true;
    const last = entries[entries.length - 1];
    if (last && !shiritoriOk(last.word, word)) {
      showErr(`「${shiritoriEnds(last.word).last}」から始まる言葉にしてください（今の言葉は「${word}」です）。`);
      return;
    }
    if (shiritoriEnds(word).last === "ん") {
      showErr("「ん」で終わると続かなくなってしまいます。別の言葉にしましょう。");
      return;
    }
    if (!file) { showErr("絵を選んでください。"); return; }
    if (file.size > 10 * 1024 * 1024) { showErr("画像は10MB以下にしてください。"); return; }
    const btn = root.querySelector("#shiritori-submit");
    btn.disabled = true;
    try {
      const imageDataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const data = await api("postShiritori", { word, imageDataUrl, fileName: file.name });
      entries = data.entries || entries;
      speech(`「${word}」ですね。次は「${shiritoriEnds(word).last}」からです。`);
      render();
    } catch (e) {
      btn.disabled = false;
      showErr(e.message || "投稿に失敗しました。");
    }
  }
  load();
}

// ===== もしも○○だったら =====
const DEFAULT_WHATIF = [
  "悪役だったら", "現代にいたら", "別の職業だったら", "子供の姿だったら",
  "和風の世界にいたら", "猫になっていたら", "記憶を失っていたら", "お菓子屋さんを開いたら",
];
export function initWhatIf({ root, api, artworks, characters, speech }) {
  let conditions = [], target = "", condition = "";
  root.innerHTML = `<p class="note">読み込んでいます…</p>`;
  async function load() {
    try {
      const data = await api("getWhatIf");
      conditions = data.conditions || [];
    } catch (e) {
      root.innerHTML = `<p class="reg-error">${esc(e.message || "読み込めませんでした")}</p>
        <p class="note">SQLの実行とEdge Functionの貼り直しが済んでいるか確認してください。</p>`;
      return;
    }
    render();
  }
  function targets() {
    const chars = (characters() || []).map((c) => typeof c === "string" ? c : c.name).filter(Boolean);
    const works = (artworks() || []).map((a) => `『${a.title}』の登場人物`).filter(Boolean);
    return [...new Set([...chars, ...works])];
  }
  function render() {
    root.innerHTML = `
      <p class="note">既存のキャラクターや作品に、変わった条件を付けて再創作するお題です。</p>
      <p class="roulette-result" id="whatif-result">${target && condition
        ? `もし${esc(target)}が${esc(condition)}？` : "まだ引いていません"}</p>
      <div class="lineart-actions">
        <button type="button" id="whatif-draw">対象と条件を引く</button>
        <button type="button" id="whatif-draw-condition">条件だけ引き直す</button>
      </div>
      <div class="prompt-add">
        <label>条件を足す<input type="text" id="whatif-new" maxlength="50" placeholder="例：海賊だったら"></label>
        <button type="button" id="whatif-add">条件を足す</button>
      </div>
      <p class="note">みんなが足した条件：${conditions.length}件（初期の条件と合わせて引きます。メンバーなら誰でも消せます）</p>
      <details class="prompt-manage"><summary>登録した条件を見る・消す</summary>
        ${conditions.length ? `<ul class="prompt-list">${conditions.map((c) => `
          <li><span>${esc(c.text)}${c.createdByName ? ` <span class="prompt-by">（${esc(c.createdByName)}）</span>` : ""}</span>
          <button type="button" data-whatif-delete="${esc(c.id)}" data-text="${esc(c.text)}">消す</button></li>`).join("")}</ul>`
          : `<p class="note">まだありません。</p>`}
      </details>
      <p class="reg-error" id="whatif-error" role="alert" hidden></p>`;
    const err = (m) => { const el = root.querySelector("#whatif-error"); el.textContent = m; el.hidden = false; };
    const drawCondition = () => pick([...DEFAULT_WHATIF, ...conditions.map((c) => c.text)]);
    root.querySelector("#whatif-draw").addEventListener("click", () => {
      const list = targets();
      if (!list.length) { err("対象にできるキャラクターや作品がまだありません。"); return; }
      target = pick(list); condition = drawCondition();
      speech("もしも、の世界を引いてまいりました。");
      render();
    });
    root.querySelector("#whatif-draw-condition").addEventListener("click", () => {
      if (!target) { const list = targets(); if (!list.length) { err("対象にできるキャラクターや作品がまだありません。"); return; } target = pick(list); }
      condition = drawCondition();
      render();
    });
    root.querySelector("#whatif-add").addEventListener("click", async () => {
      const input = root.querySelector("#whatif-new");
      const text = input.value.trim();
      if (!text) { err("条件を入力してください。"); return; }
      try {
        const data = await api("addWhatIfCondition", { text });
        conditions = data.conditions || conditions;
        speech(`「${text}」を覚えました。どんな姿になるのでしょうね。`);
        render();
      } catch (e) { err(e.message || "追加に失敗しました。"); }
    });
    root.querySelectorAll("[data-whatif-delete]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        if (btn.dataset.confirming !== "1") {
          btn.dataset.confirming = "1"; btn.textContent = "本当に消す"; btn.classList.add("confirm-delete");
          setTimeout(() => { if (btn.isConnected) { btn.dataset.confirming = ""; btn.textContent = "消す"; btn.classList.remove("confirm-delete"); } }, 6000);
          return;
        }
        try {
          const data = await api("deleteWhatIfCondition", { id: btn.dataset.whatifDelete, text: btn.dataset.text });
          conditions = data.conditions || conditions;
          speech(`「${btn.dataset.text}」を消しました。`);
          render();
        } catch (e) { err(e.message || "削除に失敗しました。"); }
      }));
  }
  load();
}
