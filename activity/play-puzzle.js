// ART MEMORY Activity 遊び: ジグソーパズル
// 作品画像を background-position で分割し、クリック2枚選択／ドラッグ＆ドロップで
// ピースを交換して元の絵に戻す。保存はしない画面内だけの遊び。
//
// 使い方（統合側）:
//   import { initPuzzle } from "./play-puzzle.js";
//   const puzzle = initPuzzle({
//     root: document.getElementById("puzzle-body"),
//     artworks: () => artworks,          // [{ id, title, author, imageUrl }]
//     speech: (text) => { /* 志乃の吹き出しを更新 */ },
//   });
//   // 作品一覧が後から読み込まれたら puzzle.refresh() で選択肢を更新できる。
//
// title / author などの外部由来テキストは innerHTML を使わず textContent で入れる。

const SIZES = [3, 4, 5];
const DEFAULT_SIZE = 3;

// 画像URLとして使ってよい形かを確認する（javascript: などを弾く）。
// 相対URL（/.proxy/... など）と http/https/blob/data:image を許可する。
function safeImageUrl(url) {
  if (typeof url !== "string") return null;
  const value = url.trim();
  if (!value || /[\s"'\\<>]/.test(value)) return null;
  try {
    const parsed = new URL(value, "https://art-memory.invalid/");
    if (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "blob:") {
      return value;
    }
    if (parsed.protocol === "data:" && /^data:image\//i.test(value)) return value;
  } catch {
    return null;
  }
  return null;
}

// Fisher-Yates シャッフル。完成状態（恒等置換）には絶対にならないようにする。
function shuffledOrder(total) {
  const order = Array.from({ length: total }, (_, i) => i);
  // 完成状態でなく、かつ半分以上のピースが元の場所からずれている並びを狙う。
  const minDisplaced = Math.ceil(total / 2);
  for (let attempt = 0; attempt < 100; attempt++) {
    for (let i = total - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    const displaced = order.filter((piece, pos) => piece !== pos).length;
    if (displaced >= minDisplaced) return order;
  }
  // まず起きないが、念のため全ピースがずれる回転で確定させる。
  return order.map((_, i) => (i + 1) % total);
}

export function initPuzzle(ctx) {
  const root = ctx?.root;
  if (!root) throw new TypeError("initPuzzle: ctx.root が必要です");
  const doc = root.ownerDocument || globalThis.document;
  const getArtworks = typeof ctx.artworks === "function" ? ctx.artworks : () => [];
  const speech = typeof ctx.speech === "function" ? ctx.speech : () => {};

  let candidates = []; // 画像あり作品だけ [{ id, title, author, imageUrl }]
  let current = null; // 現在のパズルの作品
  let size = DEFAULT_SIZE;
  let order = []; // order[場所] = その場所にあるピースの元の番号
  let selectedPos = -1;
  let moves = 0;
  let completed = false;
  let imageToken = 0; // 画像の縦横比取得が古い作品の結果で上書きしないための印

  function el(tag, className, text) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  // ---- 画面の骨組み（テキストはすべて textContent 経由） ----
  root.classList.add("puzzle");
  root.replaceChildren();

  const controls = el("div", "puzzle-controls");

  const artworkField = el("label", "puzzle-field");
  artworkField.append(el("span", "puzzle-field-label", "作品"));
  const artworkSelect = el("select", "puzzle-select");
  artworkSelect.setAttribute("aria-label", "パズルにする作品");
  artworkField.append(artworkSelect);

  const sizeField = el("label", "puzzle-field");
  sizeField.append(el("span", "puzzle-field-label", "ピース数"));
  const sizeSelect = el("select", "puzzle-select");
  sizeSelect.setAttribute("aria-label", "ピース数");
  for (const n of SIZES) {
    const option = el("option", "", `${n}×${n}（${n * n}ピース）`);
    option.value = String(n);
    sizeSelect.append(option);
  }
  sizeSelect.value = String(DEFAULT_SIZE);
  sizeField.append(sizeSelect);

  const actions = el("div", "puzzle-actions");
  const startButton = el("button", "puzzle-button puzzle-button-primary", "シャッフルして始める");
  startButton.type = "button";
  const randomButton = el("button", "puzzle-button", "ランダムな作品");
  randomButton.type = "button";
  const previewButton = el("button", "puzzle-button", "お手本を隠す");
  previewButton.type = "button";
  previewButton.setAttribute("aria-pressed", "false");
  actions.append(startButton, randomButton, previewButton);

  controls.append(artworkField, sizeField, actions);

  const emptyBox = el("div", "puzzle-empty");
  const emptyText = el(
    "p",
    "note puzzle-note",
    "パズルにできる作品がまだありません。画像のある作品が登録されると、ここで遊べるようになります。",
  );
  const refreshButton = el("button", "puzzle-button", "作品一覧を更新");
  refreshButton.type = "button";
  emptyBox.append(emptyText, refreshButton);
  emptyBox.hidden = true;

  const info = el("div", "puzzle-info");
  const previewWrap = el("div", "puzzle-preview-wrap");
  const previewImg = el("img", "puzzle-preview");
  previewImg.alt = "お手本（完成図）";
  previewWrap.append(previewImg);
  const infoText = el("div", "puzzle-info-text");
  const titleEl = el("p", "puzzle-title");
  const authorEl = el("p", "puzzle-author");
  infoText.append(titleEl, authorEl);
  info.append(previewWrap, infoText);

  const status = el("p", "puzzle-status");
  status.setAttribute("aria-live", "polite");
  const movesEl = el("span", "puzzle-moves");
  const progressEl = el("span", "puzzle-progress");
  status.append(movesEl, progressEl);

  const board = el("div", "puzzle-board");
  board.setAttribute("role", "group");
  board.setAttribute("aria-label", "ジグソーパズルの盤面");
  // レイアウトの要だけインラインで持ち、見た目は puzzle- クラス側で調整できるようにする。
  board.style.display = "grid";
  board.style.gap = "2px";
  board.style.width = "min(100%, 560px)";
  board.style.margin = "0 auto";
  board.style.aspectRatio = "1 / 1";

  const help = el(
    "p",
    "note puzzle-help",
    "ピースを2枚クリック（タップ）するか、ドラッグ＆ドロップで入れ替えて、元の絵に戻してください。",
  );
  const message = el("p", "puzzle-message");
  message.setAttribute("role", "status");
  message.hidden = true;

  root.append(controls, emptyBox, info, status, board, help, message);

  // ---- 状態表示 ----
  function correctCount() {
    return order.filter((piece, pos) => piece === pos).length;
  }

  function renderStatus() {
    movesEl.textContent = `手数：${moves}手`;
    progressEl.textContent = order.length
      ? `　正しい場所のピース：${correctCount()} / ${order.length}`
      : "";
  }

  function showMessage(text, isComplete = false) {
    message.textContent = text;
    message.classList.toggle("puzzle-complete", isComplete);
    message.hidden = !text;
  }

  // ---- 盤面 ----
  function pieceBackground(piece) {
    const col = piece % size;
    const row = Math.floor(piece / size);
    const x = size === 1 ? 0 : (col / (size - 1)) * 100;
    const y = size === 1 ? 0 : (row / (size - 1)) * 100;
    return `${x}% ${y}%`;
  }

  function renderBoard() {
    board.style.gridTemplateColumns = `repeat(${size}, 1fr)`;
    board.style.gridTemplateRows = `repeat(${size}, 1fr)`;
    const pieces = order.map((piece, pos) => {
      const btn = el("button", "puzzle-piece");
      btn.type = "button";
      btn.draggable = !completed;
      btn.disabled = completed;
      btn.dataset.position = String(pos);
      btn.dataset.piece = String(piece);
      btn.setAttribute("aria-label", `${pos + 1}番目の場所のピース`);
      btn.setAttribute("aria-pressed", String(pos === selectedPos));
      if (pos === selectedPos) btn.classList.add("puzzle-piece-selected");
      if (piece === pos) btn.classList.add("puzzle-piece-correct");
      btn.style.backgroundImage = `url(${JSON.stringify(current.imageUrl)})`;
      btn.style.backgroundSize = `${size * 100}% ${size * 100}%`;
      btn.style.backgroundPosition = pieceBackground(piece);
      btn.style.backgroundRepeat = "no-repeat";
      btn.style.padding = "0";
      btn.style.minWidth = "0";
      btn.style.minHeight = "0";
      btn.style.cursor = completed ? "default" : "pointer";

      btn.addEventListener("click", () => onPieceClick(pos));
      btn.addEventListener("dragstart", (ev) => {
        if (completed) return;
        btn.classList.add("puzzle-piece-dragging");
        if (ev.dataTransfer) {
          ev.dataTransfer.effectAllowed = "move";
          try {
            ev.dataTransfer.setData("text/plain", String(pos));
          } catch {
            /* dataTransfer が使えない環境でもクリック交換はできる */
          }
        }
      });
      btn.addEventListener("dragend", () => {
        btn.classList.remove("puzzle-piece-dragging");
        for (const child of board.children) child.classList.remove("puzzle-piece-dragover");
      });
      btn.addEventListener("dragover", (ev) => {
        if (completed) return;
        ev.preventDefault();
        if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
      });
      btn.addEventListener("dragenter", () => {
        if (!completed) btn.classList.add("puzzle-piece-dragover");
      });
      btn.addEventListener("dragleave", () => btn.classList.remove("puzzle-piece-dragover"));
      btn.addEventListener("drop", (ev) => {
        ev.preventDefault();
        btn.classList.remove("puzzle-piece-dragover");
        const from = Number(ev.dataTransfer?.getData("text/plain"));
        if (Number.isInteger(from)) swapPieces(from, pos);
      });
      return btn;
    });
    board.replaceChildren(...pieces);
    renderStatus();
  }

  function onPieceClick(pos) {
    if (completed || !current) return;
    if (selectedPos === -1) {
      selectedPos = pos;
      renderBoard();
      return;
    }
    if (selectedPos === pos) {
      selectedPos = -1;
      renderBoard();
      return;
    }
    swapPieces(selectedPos, pos);
  }

  function swapPieces(a, b) {
    if (completed || !current) return;
    if (a === b || a < 0 || b < 0 || a >= order.length || b >= order.length) return;
    [order[a], order[b]] = [order[b], order[a]];
    moves += 1;
    selectedPos = -1;
    if (correctCount() === order.length) {
      completed = true;
      renderBoard();
      onComplete();
    } else {
      renderBoard();
    }
  }

  function onComplete() {
    const title = current.title || "無題";
    const authorPart = current.author ? `作者の${current.author}さんも、きっと喜ばれますよ。` : "";
    const praise =
      moves <= order.length
        ? "見事な手際でしたね。"
        : "最後まで諦めずに、よくぞ戻してくださいました。";
    const text = `完成です。『${title}』が元の姿に戻りましたね。${praise}${authorPart}作品も、作った方のことも、きちんと覚えておりますよ。`;
    showMessage(text, true);
    speech(text);
  }

  // 元画像の縦横比に盤面を合わせる（読み込み前・失敗時は正方形のまま遊べる）。
  function fitBoardToImage(artwork) {
    board.style.aspectRatio = "1 / 1";
    const token = ++imageToken;
    if (typeof Image === "undefined") return;
    const img = new Image();
    img.onload = () => {
      if (token !== imageToken || current !== artwork) return;
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        board.style.aspectRatio = `${img.naturalWidth} / ${img.naturalHeight}`;
      }
    };
    img.onerror = () => {
      if (token !== imageToken || current !== artwork) return;
      showMessage("画像を読み込めませんでした。別の作品を選んでみてください。");
    };
    img.src = artwork.imageUrl;
  }

  function startPuzzle(artwork) {
    current = artwork;
    order = shuffledOrder(size * size);
    selectedPos = -1;
    moves = 0;
    completed = false;
    titleEl.textContent = artwork.title || "無題";
    authorEl.textContent = artwork.author ? `作者：${artwork.author}` : "作者：不明";
    previewImg.src = artwork.imageUrl;
    showMessage("");
    fitBoardToImage(artwork);
    renderBoard();
  }

  // ---- 作品一覧 ----
  function collectCandidates() {
    let list = [];
    try {
      list = getArtworks() || [];
    } catch {
      list = [];
    }
    if (!Array.isArray(list)) return [];
    return list
      .filter((a) => a && safeImageUrl(a.imageUrl))
      .map((a) => ({
        id: a.id,
        title: String(a.title ?? ""),
        author: String(a.author ?? ""),
        imageUrl: safeImageUrl(a.imageUrl),
      }));
  }

  function renderOptions() {
    const options = candidates.map((a, i) => {
      const label = a.author ? `${a.title || "無題"}（作者：${a.author}）` : a.title || "無題";
      const option = el("option", "", label);
      option.value = String(i);
      return option;
    });
    artworkSelect.replaceChildren(...options);
  }

  function setEmptyMode(isEmpty) {
    emptyBox.hidden = !isEmpty;
    controls.hidden = isEmpty;
    info.hidden = isEmpty;
    status.hidden = isEmpty;
    board.hidden = isEmpty;
    help.hidden = isEmpty;
    if (isEmpty) {
      current = null;
      order = [];
      showMessage("");
    }
  }

  // 作品一覧を読み直す。プレイ中の作品がまだあれば盤面はそのままにする。
  function refresh() {
    candidates = collectCandidates();
    if (!candidates.length) {
      renderOptions();
      setEmptyMode(true);
      return;
    }
    setEmptyMode(false);
    renderOptions();
    const keptIndex = current
      ? candidates.findIndex((a) => a.id != null && a.id === current.id && a.imageUrl === current.imageUrl)
      : -1;
    if (keptIndex >= 0) {
      artworkSelect.value = String(keptIndex);
      current = candidates[keptIndex];
      return;
    }
    artworkSelect.value = "0";
    startPuzzle(candidates[0]);
  }

  artworkSelect.addEventListener("change", () => {
    const artwork = candidates[Number(artworkSelect.value)];
    if (artwork) startPuzzle(artwork);
  });
  sizeSelect.addEventListener("change", () => {
    const next = Number(sizeSelect.value);
    if (SIZES.includes(next)) size = next;
    if (current) startPuzzle(current);
  });
  startButton.addEventListener("click", () => {
    if (current) startPuzzle(current);
  });
  randomButton.addEventListener("click", () => {
    if (!candidates.length) return;
    let index = Math.floor(Math.random() * candidates.length);
    if (candidates.length > 1 && candidates[index] === current) {
      index = (index + 1) % candidates.length;
    }
    artworkSelect.value = String(index);
    startPuzzle(candidates[index]);
  });
  previewButton.addEventListener("click", () => {
    const hide = !previewWrap.hidden;
    previewWrap.hidden = hide;
    previewButton.textContent = hide ? "お手本を見る" : "お手本を隠す";
    previewButton.setAttribute("aria-pressed", String(hide));
  });
  refreshButton.addEventListener("click", refresh);

  refresh();

  return {
    refresh,
    destroy() {
      imageToken += 1;
      root.replaceChildren();
      root.classList.remove("puzzle");
    },
  };
}
