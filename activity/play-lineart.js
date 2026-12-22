// ART MEMORY Activity「線画交換」画面モジュール
// 線画を投稿し、他の人がダウンロードして塗った作品を投稿し合う非同期の遊び。
// 統合側は #lineart-body を root に渡して initLineArt(ctx) を呼ぶだけ。
//   ctx = {
//     root: HTMLElement,                 // 描画先（#lineart-body）
//     authors: () => [string],           // 既存作者名の一覧
//     api: async (action, payload) => responseJson, // 認証済みAPI。エラー時はthrow（message付き）
//     speech: (text) => void,            // 志乃の吹き出し更新
//     isMock: boolean,
//   }
// API:
//   api('getLineArt', {})
//     => { lineArts: [{ id, title, author, description, imageUrl, registeredBy, createdAt,
//                        colored: [{ id, title, author, description, imageUrl, registeredBy, createdAt }] }] }
//   api('postLineArt', { kind: 'line'|'colored', parentArtworkId, title, author, description, imageDataUrl, fileName })
//     => { artwork: { id, ... }, lineArts: [...] }
//   api('removeLineArt', { artworkId })
//     => { removedArtworkId, removedColoredCount, lineArts: [...] }
//        線画交換から外すだけ（作品自体は消えず閲覧に残る）。許可リストの
//        メンバーなら誰でも外せる。既に外れている場合はエラー（その旨の文言）。
//
// CSSクラスはすべて lineart- プレフィックス（style.css 側で定義する想定）:
//   lineart, lineart-note, lineart-mock-note, lineart-notice, lineart-error,
//   lineart-loading, lineart-empty, lineart-list-count, lineart-grid, lineart-card,
//   lineart-card-img, lineart-no-image, lineart-no-image-large, lineart-card-meta,
//   lineart-card-title, lineart-card-author, lineart-card-count,
//   lineart-form-section, lineart-heading, lineart-form, lineart-field, lineart-file,
//   lineart-preview, lineart-input, lineart-select, lineart-author-new-wrap,
//   lineart-textarea, lineart-form-error, lineart-submit, lineart-retry, lineart-back,
//   lineart-detail, lineart-title, lineart-meta, lineart-detail-img, lineart-description,
//   lineart-actions, lineart-download, lineart-download-link, lineart-download-error,
//   lineart-colored-section, lineart-subheading, lineart-colored-grid,
//   lineart-colored-card, lineart-colored-link, lineart-colored-img,
//   lineart-colored-meta, lineart-colored-title, lineart-colored-author,
//   lineart-colored-description, lineart-colored-empty,
//   lineart-remove-section, lineart-remove-note, lineart-remove,
//   lineart-remove-confirm, lineart-remove-error
//
// XSS対策: 文字列はすべて textContent / プロパティ代入で描画し、innerHTML に
// ユーザー由来の値を入れない。画像URLはスキームを検証してから使う。

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const NEW_AUTHOR_VALUE = "__new";

function h(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

function cleanText(value) {
  return String(value ?? "").trim();
}

// 画像URLの検証: http(s) / data:image / blob / 相対パスだけ許可し、
// javascript: などの危険なスキームやプロトコル相対URL(//...)を弾く。
function safeImageUrl(url) {
  const value = cleanText(url);
  if (!value) return null;
  if (/^data:image\//i.test(value) || /^blob:/i.test(value)) return value;
  const scheme = value.match(/^([a-z][a-z0-9+.-]*):/i);
  if (scheme) return /^https?$/i.test(scheme[1]) ? value : null;
  if (value.startsWith("//") || value.startsWith("\\")) return null;
  return value; // 相対パス（/.proxy/... など）
}

// Edge Functionが返すSupabaseの絶対URLはDiscordのCSPで弾かれるため、
// URLマッピング(/supabase)経由のプロキシ相対URLに書き換える（app.jsと同じ扱い）。
// 統合側で変換済みの相対URLやモックのdata URLはそのまま通る。
function displayImageUrl(url) {
  const safe = safeImageUrl(url);
  if (!safe) return null;
  try {
    const u = new URL(safe);
    if (u.hostname.endsWith(".supabase.co")) return `/.proxy/supabase${u.pathname}${u.search}`;
  } catch { /* 相対URL・data URLなどはそのまま */ }
  return safe;
}

function formatDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return new Intl.DateTimeFormat("ja-JP", { year: "numeric", month: "numeric", day: "numeric" }).format(date);
  } catch {
    return "";
  }
}

function metaText(item) {
  const parts = [];
  if (item.author) parts.push(`作者：${item.author}`);
  if (item.registeredBy) parts.push(`登録：${item.registeredBy}`);
  const date = formatDate(item.createdAt);
  if (date) parts.push(date);
  return parts.join(" ／ ");
}

function normalizeItem(item) {
  if (!item || typeof item !== "object") return null;
  return {
    id: String(item.id ?? ""),
    title: cleanText(item.title) || "無題",
    author: cleanText(item.author),
    description: cleanText(item.description),
    imageUrl: item.imageUrl ?? null,
    registeredBy: cleanText(item.registeredBy),
    createdAt: item.createdAt ?? null,
  };
}

function normalizeLineArts(value) {
  if (!Array.isArray(value)) return null;
  return value
    .map((item) => {
      const line = normalizeItem(item);
      if (!line || !line.id) return null;
      line.colored = (Array.isArray(item.colored) ? item.colored : [])
        .map(normalizeItem)
        .filter((colored) => colored && colored.id);
      return line;
    })
    .filter(Boolean);
}

function validateImageFile(file) {
  if (!file) return "画像を選んでください。";
  if (!IMAGE_TYPES.includes(file.type) || file.size > MAX_IMAGE_BYTES) {
    return "画像はPNG・JPEG・GIF・WebPで、10MB以下のものを選んでください。";
  }
  return "";
}

function readFileAsDataUrl(file) {
  if (typeof FileReader !== "undefined") {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("画像を読み込めませんでした。もう一度お試しください。"));
      reader.readAsDataURL(file);
    });
  }
  // FileReaderがない環境向けのフォールバック
  return file.arrayBuffer().then((buffer) => {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return `data:${file.type || "image/png"};base64,${btoa(binary)}`;
  });
}

function downloadFileName(item, blob) {
  const base = cleanText(item.title).replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").slice(0, 80) || "lineart";
  const byType = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
  let ext = byType[blob?.type] || "";
  if (!ext) {
    try {
      const match = new URL(String(item.imageUrl || ""), "https://example.invalid/").pathname.match(/\.(png|jpe?g|gif|webp)$/i);
      if (match) ext = match[1].toLowerCase().replace("jpeg", "jpg");
    } catch { /* 拡張子不明のまま */ }
  }
  return ext ? `${base}.${ext}` : base;
}

export function initLineArt(ctx) {
  const root = ctx?.root;
  if (!root) throw new Error("initLineArt: ctx.root が必要です");
  const api = typeof ctx.api === "function" ? ctx.api : async () => { throw new Error("APIが設定されていません"); };
  const say = (text) => { try { ctx.speech?.(text); } catch { /* 吹き出し更新の失敗で画面を止めない */ } };
  const authorNames = () => {
    try {
      const list = ctx.authors?.();
      return Array.isArray(list) ? [...new Set(list.map(cleanText).filter(Boolean))] : [];
    } catch {
      return [];
    }
  };

  const state = {
    lineArts: [],
    selectedId: null, // null = 一覧、id = 詳細
    loading: true,
    loadError: "",
    notice: "",
    submitting: false,
    removing: false,
  };
  let loadSeq = 0; // 古い読み込み結果で新しい画面を上書きしないための世代番号

  const selected = () => state.lineArts.find((item) => item.id === state.selectedId) || null;

  async function load({ keepNotice = false } = {}) {
    const seq = ++loadSeq;
    state.loading = true;
    state.loadError = "";
    if (!keepNotice) state.notice = "";
    render();
    try {
      const data = await api("getLineArt", {});
      const lineArts = normalizeLineArts(data?.lineArts);
      if (!lineArts) {
        throw new Error("線画交換のデータを受け取れませんでした。サーバー側（Edge Function「activity-api」）が線画交換対応版に更新されているか確認してください。");
      }
      if (seq !== loadSeq) return;
      state.lineArts = lineArts;
      if (state.selectedId && !selected()) state.selectedId = null;
    } catch (e) {
      if (seq !== loadSeq) return;
      state.loadError = e?.message || "線画交換の読み込みに失敗しました。";
    } finally {
      if (seq === loadSeq) {
        state.loading = false;
        render();
      }
    }
  }

  // ===== 投稿フォーム（線画／塗った作品で共通） =====
  function buildForm({ kind, heading, submitLabel, parent }) {
    const section = h("section", "lineart-form-section");
    section.append(h("h3", "lineart-heading", heading));

    const form = h("form", "lineart-form");
    form.noValidate = true;

    const fileField = h("label", "lineart-field", "画像（必須）");
    const fileInput = h("input", "lineart-file");
    fileInput.type = "file";
    fileInput.accept = IMAGE_TYPES.join(",");
    fileField.append(fileInput);
    const preview = h("img", "lineart-preview");
    preview.alt = "";
    preview.hidden = true;

    const titleField = h("label", "lineart-field", "タイトル（必須）");
    const titleInput = h("input", "lineart-input");
    titleInput.type = "text";
    titleInput.maxLength = 200;
    titleInput.placeholder = kind === "line" ? "線画のタイトル" : "塗った作品のタイトル";
    titleField.append(titleInput);

    const authorField = h("label", "lineart-field", "作者（必須）");
    const authorSelect = h("select", "lineart-select");
    const placeholder = h("option", "", "作者を選んでください");
    placeholder.value = "";
    authorSelect.append(placeholder);
    for (const name of authorNames()) {
      const option = h("option", "", name);
      option.value = name;
      authorSelect.append(option);
    }
    const newOption = h("option", "", "新しい作者を登録する");
    newOption.value = NEW_AUTHOR_VALUE;
    authorSelect.append(newOption);
    authorField.append(authorSelect);

    const authorNewWrap = h("div", "lineart-author-new-wrap");
    const authorNewField = h("label", "lineart-field", "新しい作者名");
    const authorNewInput = h("input", "lineart-input");
    authorNewInput.type = "text";
    authorNewInput.maxLength = 100;
    authorNewInput.placeholder = "新しい作者名";
    authorNewField.append(authorNewInput);
    authorNewWrap.append(authorNewField);

    const syncAuthorNew = () => { authorNewWrap.hidden = authorSelect.value !== NEW_AUTHOR_VALUE; };
    if (authorNames().length === 0) authorSelect.value = NEW_AUTHOR_VALUE;
    syncAuthorNew();
    authorSelect.addEventListener("change", syncAuthorNew);

    const descField = h("label", "lineart-field", "紹介文（任意）");
    const descInput = h("textarea", "lineart-textarea");
    descInput.rows = 3;
    descInput.maxLength = 2000;
    descInput.placeholder = kind === "line"
      ? "塗る人への一言など（例：自由に塗ってください）"
      : "塗り方のこだわりなど";
    descField.append(descInput);

    const error = h("p", "lineart-error lineart-form-error");
    error.setAttribute("role", "alert");
    error.hidden = true;

    const submit = h("button", "lineart-submit", submitLabel);
    submit.type = "submit";

    form.append(fileField, preview, titleField, authorField, authorNewWrap, descField, error, submit);
    section.append(form);

    let previewUrl = null;
    const clearPreview = () => {
      if (previewUrl) { try { URL.revokeObjectURL(previewUrl); } catch { /* 無視 */ } previewUrl = null; }
      preview.hidden = true;
      preview.removeAttribute?.("src");
    };
    const showError = (message) => { error.textContent = message; error.hidden = !message; };

    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0] || null;
      showError("");
      clearPreview();
      if (!file) return;
      const problem = validateImageFile(file);
      if (problem) {
        fileInput.value = "";
        showError(problem);
        say("その画像は預かれませんでした。別のものをお願いできますか？");
        return;
      }
      try {
        previewUrl = URL.createObjectURL(file);
        preview.src = previewUrl;
        preview.hidden = false;
      } catch {
        // プレビューが作れない環境では、送信時の読み込みに任せる
        readFileAsDataUrl(file).then((dataUrl) => { preview.src = dataUrl; preview.hidden = false; }).catch(() => {});
      }
      say(kind === "line" ? "拝見しました。どんな線画か、教えてくださいね。" : "拝見しました。素敵な色合いですね。");
    });

    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (state.submitting) return;
      showError("");

      const file = fileInput.files?.[0] || null;
      const title = cleanText(titleInput.value);
      const author = authorSelect.value === NEW_AUTHOR_VALUE
        ? cleanText(authorNewInput.value)
        : cleanText(authorSelect.value);
      const description = cleanText(descInput.value);

      const fileProblem = validateImageFile(file);
      if (fileProblem) { showError(fileProblem); fileInput.focus?.(); return; }
      if (!title) { showError("タイトルを入力してください。"); titleInput.focus?.(); return; }
      if (title.length > 200) { showError("タイトルは200文字以内で入力してください。"); titleInput.focus?.(); return; }
      if (!author) {
        showError(authorSelect.value === NEW_AUTHOR_VALUE ? "新しい作者名を入力してください。" : "作者を選んでください。");
        (authorSelect.value === NEW_AUTHOR_VALUE ? authorNewInput : authorSelect).focus?.();
        return;
      }
      if (author.length > 100) { showError("作者名は100文字以内で入力してください。"); return; }
      if (description.length > 2000) { showError("紹介文は2000文字以内で入力してください。"); descInput.focus?.(); return; }

      state.submitting = true;
      submit.disabled = true;
      const originalLabel = submit.textContent;
      submit.textContent = "投稿しています…";
      try {
        const imageDataUrl = await readFileAsDataUrl(file);
        const data = await api("postLineArt", {
          kind,
          parentArtworkId: kind === "colored" ? parent.id : null,
          title,
          author,
          description,
          imageDataUrl,
          fileName: file.name || "image",
        });
        const lineArts = normalizeLineArts(data?.lineArts);
        if (lineArts) {
          state.lineArts = lineArts;
        } else {
          // 一覧が返らない場合は取り直す（投稿自体は成功しているので失敗してもエラー扱いにしない）
          try {
            const refreshed = await api("getLineArt", {});
            const refreshedArts = normalizeLineArts(refreshed?.lineArts);
            if (refreshedArts) state.lineArts = refreshedArts;
          } catch { /* 次回表示時に取り直される */ }
        }
        if (kind === "colored") {
          state.selectedId = parent.id;
          if (!selected()) state.selectedId = null;
          state.notice = `「${title}」を投稿しました。ありがとうございます。`;
          say("塗った作品、預かりました。線画と並べて大切にいたしますね。");
        } else {
          state.selectedId = null;
          state.notice = `線画「${title}」を投稿しました。誰かが塗ってくれるのが楽しみですね。`;
          say("線画を預かりました。どんな色が付くのか、楽しみですね。");
        }
        state.loadError = "";
        clearPreview();
        render();
      } catch (e) {
        // 入力内容は残したまま、エラーだけ表示して再送できるようにする
        showError(e?.message || "投稿に失敗しました。もう一度お試しください。");
        say("うまく預かれませんでした。もう一度お願いできますか？");
      } finally {
        state.submitting = false;
        submit.disabled = false;
        submit.textContent = originalLabel;
      }
    });

    return section;
  }

  // ===== 一覧画面 =====
  function renderList(container) {
    container.append(h("p", "lineart-note",
      "線画を置いて、みんなで塗り合う場所です。気になる線画を選ぶと、ダウンロードして塗った作品を投稿できます。"));
    if (ctx.isMock) container.append(h("p", "lineart-note lineart-mock-note", "モック表示中です（見た目確認用）。"));

    if (state.lineArts.length) {
      container.append(h("p", "lineart-list-count", `線画 ${state.lineArts.length}点`));
      const grid = h("div", "lineart-grid");
      for (const item of state.lineArts) {
        const card = h("button", "lineart-card");
        card.type = "button";
        card.setAttribute("aria-label", `線画「${item.title}」を開く`);
        const url = displayImageUrl(item.imageUrl);
        if (url) {
          const img = h("img", "lineart-card-img");
          img.src = url;
          img.alt = "";
          card.append(img);
        } else {
          card.append(h("span", "lineart-no-image", "NO IMAGE"));
        }
        const meta = h("span", "lineart-card-meta");
        meta.append(
          h("span", "lineart-card-title", item.title),
          h("span", "lineart-card-author", item.author ? `作者：${item.author}` : "作者：不明"),
          h("span", "lineart-card-count", `塗った作品 ${item.colored.length}点`),
        );
        card.append(meta);
        card.addEventListener("click", () => {
          state.selectedId = item.id;
          state.notice = "";
          say(`「${item.title}」ですね。ダウンロードして、色を付けてみてください。`);
          render();
        });
        grid.append(card);
      }
      container.append(grid);
    } else {
      container.append(h("p", "lineart-empty", "まだ線画がありません。最初の線画を置いてみませんか？"));
    }

    container.append(buildForm({
      kind: "line",
      heading: "線画を投稿する",
      submitLabel: "線画を投稿する",
      parent: null,
    }));
  }

  // ===== 線画交換から外す（詳細画面） =====
  // 間違えて投稿した線画などを一覧から外すためのもの。作品自体は消えず、
  // 閲覧には残る（塗った作品も同様）。誤爆防止に、お題削除と同じ
  // 2回押し確認（数秒で元に戻る）にする。
  function buildRemoveSection(item) {
    const section = h("section", "lineart-remove-section");
    const note = h("p", "lineart-note lineart-remove-note",
      "間違えて投稿した場合は、この線画を線画交換から外せます。" +
      "作品自体は消えず、閲覧には残ります。塗った作品も線画交換の一覧からは外れますが、作品自体は閲覧に残ります。");
    const button = h("button", "lineart-remove", "線画交換から外す");
    button.type = "button";
    const error = h("p", "lineart-error lineart-remove-error");
    error.setAttribute("role", "alert");
    error.hidden = true;
    section.append(note, button, error);

    let confirming = false;
    let confirmTimer = null;
    const resetConfirm = () => {
      confirming = false;
      if (confirmTimer) { clearTimeout(confirmTimer); confirmTimer = null; }
      button.textContent = "線画交換から外す";
      button.classList.remove("lineart-remove-confirm");
    };

    button.addEventListener("click", async () => {
      if (state.removing) return;
      error.hidden = true;
      if (!confirming) {
        confirming = true;
        button.textContent = "本当に外す";
        button.classList.add("lineart-remove-confirm");
        say(`「${item.title}」を線画交換から外してよろしいですか。もう一度押すと外れます。作品自体は閲覧に残りますよ。`);
        confirmTimer = setTimeout(() => { if (button.isConnected) resetConfirm(); }, 6000);
        return;
      }
      resetConfirm();
      state.removing = true;
      button.disabled = true;
      button.textContent = "外しています…";
      try {
        const data = await api("removeLineArt", { artworkId: item.id });
        const lineArts = normalizeLineArts(data?.lineArts);
        if (lineArts) {
          state.lineArts = lineArts;
        } else {
          // 一覧が返らない場合は取り直す。それも失敗したら、手元の表示からだけ外す
          // （外すこと自体は成功しているので、エラー扱いにしない）
          try {
            const refreshed = await api("getLineArt", {});
            const refreshedArts = normalizeLineArts(refreshed?.lineArts);
            state.lineArts = refreshedArts || state.lineArts.filter((line) => line.id !== item.id);
          } catch {
            state.lineArts = state.lineArts.filter((line) => line.id !== item.id);
          }
        }
        state.selectedId = null;
        state.loadError = "";
        state.notice = `「${item.title}」を線画交換から外しました。作品自体は閲覧に残っています。`;
        say("線画交換から外しました。作品自体は閲覧に大切に残しておりますね。");
        render();
      } catch (e) {
        const message = e?.message || "線画交換から外せませんでした。もう一度お試しください。";
        if (/すでに線画交換から外れ/.test(message)) {
          // 他のメンバーが先に外していた場合: 一覧に戻して、その旨を知らせる
          state.lineArts = state.lineArts.filter((line) => line.id !== item.id);
          state.selectedId = null;
          state.notice = `「${item.title}」は、すでに線画交換から外れていました。作品自体は閲覧に残っています。`;
          say("その線画は、すでに線画交換から外れておりました。");
          render();
          return;
        }
        error.textContent = message;
        error.hidden = false;
        button.disabled = false;
        button.textContent = "線画交換から外す";
        say("うまく外せませんでした。もう一度お願いできますか？");
      } finally {
        state.removing = false;
      }
    });
    return section;
  }

  // ===== 詳細画面 =====
  function renderDetail(container, item) {
    const back = h("button", "lineart-back", "← 線画一覧へ戻る");
    back.type = "button";
    back.addEventListener("click", () => {
      state.selectedId = null;
      state.notice = "";
      say("他にも気になる線画はございますか？");
      render();
    });
    container.append(back);

    const detail = h("div", "lineart-detail");
    detail.append(h("h3", "lineart-title", item.title));
    const meta = metaText(item);
    if (meta) detail.append(h("p", "lineart-meta", meta));

    const url = displayImageUrl(item.imageUrl);
    if (url) {
      const img = h("img", "lineart-detail-img");
      img.src = url;
      img.alt = `線画「${item.title}」`;
      detail.append(img);
    } else {
      detail.append(h("span", "lineart-no-image lineart-no-image-large", "NO IMAGE"));
    }
    if (item.description) detail.append(h("p", "lineart-description", item.description));

    const actions = h("div", "lineart-actions");
    const downloadBtn = h("button", "lineart-download", "線画をダウンロード");
    downloadBtn.type = "button";
    downloadBtn.disabled = !url;
    const fallbackLink = h("a", "lineart-download-link", "新しいタブで画像を開く");
    const originalUrl = safeImageUrl(item.imageUrl);
    if (originalUrl) {
      fallbackLink.href = originalUrl;
      fallbackLink.target = "_blank";
      fallbackLink.rel = "noopener noreferrer";
    }
    fallbackLink.hidden = true;
    actions.append(downloadBtn, fallbackLink);
    detail.append(actions);

    const downloadError = h("p", "lineart-error lineart-download-error");
    downloadError.setAttribute("role", "alert");
    downloadError.hidden = true;
    detail.append(downloadError);

    downloadBtn.addEventListener("click", async () => {
      if (!url || downloadBtn.disabled) return;
      downloadBtn.disabled = true;
      downloadError.hidden = true;
      fallbackLink.hidden = true;
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        const objectUrl = URL.createObjectURL(blob);
        const anchor = h("a", "");
        anchor.href = objectUrl;
        anchor.download = downloadFileName(item, blob);
        if (document.body) document.body.append(anchor);
        anchor.click();
        anchor.remove?.();
        setTimeout(() => { try { URL.revokeObjectURL(objectUrl); } catch { /* 無視 */ } }, 1000);
        say("保存できました。どんな色になるのか、楽しみにしておりますね。");
      } catch {
        downloadError.textContent = originalUrl
          ? "ダウンロードできませんでした。下のリンクから新しいタブで画像を開いて、保存してみてください。"
          : "ダウンロードできませんでした。時間をおいて、もう一度お試しください。";
        downloadError.hidden = false;
        fallbackLink.hidden = !originalUrl;
        say("うまく保存できませんでした。リンクから開いてみてくださいね。");
      } finally {
        downloadBtn.disabled = false;
      }
    });
    container.append(detail);

    const coloredSection = h("section", "lineart-colored-section");
    coloredSection.append(h("h4", "lineart-subheading", `塗った作品（${item.colored.length}点）`));
    if (item.colored.length) {
      const grid = h("div", "lineart-colored-grid");
      for (const colored of item.colored) {
        const card = h("article", "lineart-colored-card");
        const coloredUrl = displayImageUrl(colored.imageUrl);
        if (coloredUrl) {
          const img = h("img", "lineart-colored-img");
          img.src = coloredUrl;
          img.alt = `塗った作品「${colored.title}」`;
          const original = safeImageUrl(colored.imageUrl);
          if (original) {
            const link = h("a", "lineart-colored-link");
            link.href = original;
            link.target = "_blank";
            link.rel = "noopener noreferrer";
            link.setAttribute("aria-label", `「${colored.title}」を新しいタブで開く`);
            link.append(img);
            card.append(link);
          } else {
            card.append(img);
          }
        } else {
          card.append(h("span", "lineart-no-image", "NO IMAGE"));
        }
        const coloredMeta = h("div", "lineart-colored-meta");
        coloredMeta.append(h("span", "lineart-colored-title", colored.title));
        const coloredMetaText = metaText(colored);
        if (coloredMetaText) coloredMeta.append(h("span", "lineart-colored-author", coloredMetaText));
        if (colored.description) coloredMeta.append(h("p", "lineart-colored-description", colored.description));
        card.append(coloredMeta);
        grid.append(card);
      }
      coloredSection.append(grid);
    } else {
      coloredSection.append(h("p", "lineart-empty lineart-colored-empty",
        "まだ塗った作品がありません。最初の色を付けてみませんか？"));
    }
    container.append(coloredSection);

    container.append(buildForm({
      kind: "colored",
      heading: "塗った作品を投稿する",
      submitLabel: "塗った作品を投稿する",
      parent: item,
    }));

    container.append(buildRemoveSection(item));
  }

  function render() {
    const container = h("div", "lineart");
    if (state.notice) {
      const notice = h("p", "lineart-notice", state.notice);
      notice.setAttribute("role", "status");
      container.append(notice);
    }
    if (state.loading) {
      container.append(h("p", "lineart-loading", "線画を読み込んでいます…"));
    } else if (state.loadError) {
      const error = h("p", "lineart-error", state.loadError);
      error.setAttribute("role", "alert");
      const retry = h("button", "lineart-retry", "もう一度読み込む");
      retry.type = "button";
      retry.addEventListener("click", () => load());
      container.append(error, retry);
    } else {
      const item = selected();
      if (item) renderDetail(container, item);
      else renderList(container);
    }
    root.textContent = "";
    root.append(container);
  }

  say("線画交換です。線画を置いて、みんなで塗り合いましょう。");
  load();

  // 統合側が画面を開き直した時に取り直せるよう、最小限のハンドルを返す
  return {
    refresh: () => load(),
    showList: () => { state.selectedId = null; render(); },
  };
}
