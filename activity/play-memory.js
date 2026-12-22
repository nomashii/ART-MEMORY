// ART MEMORY Activity: 神経衰弱（作品カードのペア当て）
//
// 使い方:
//   import { initMemory } from "./play-memory.js";
//   initMemory({
//     root: document.getElementById("memory-body"),
//     artworks: () => [{ id, title, author, imageUrl }, ...],
//     speech: (text) => { /* 志乃の吹き出しに表示 */ },
//   });
// 戻り値は後始末用の関数（タイマー停止＋DOM除去）。画面を離れる時に呼んでもよいし、
// 同じ root へ再び initMemory した場合は前回の後始末を自動で行う。
//
// CSSクラスはすべて memory- プレフィックス。見た目は style.css 側で定義する想定で、
// カードの表裏は .memory-card-inner の rotateY 反転（backface-visibility）で表現する。
// 盤面の列数は盤面要素の CSS変数 --memory-cols に入る。

const PAIR_CHOICES = [4, 6, 8];
const DEFAULT_PAIRS = 6;
const MISMATCH_DELAY_MS = 900; // 不一致の2枚を見せてから裏返すまでの時間
const TIMER_INTERVAL_MS = 500;

// root ごとの後始末関数。再初期化でタイマーが二重に走らないようにする。
const destroyers = new WeakMap();

function shuffle(list) {
  const arr = [...list];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function formatTime(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// 画像URLの検証＋Discord内プロキシ書き換え。
// javascript: 等の危険なスキームは弾き、Supabaseの画像はCSP回避のため
// app.js の proxiedImageUrl と同じく /.proxy/supabase 経由にする
// （すでに書き換え済みの相対URLはそのまま通る）。
function safeImageUrl(url) {
  if (typeof url !== "string" || !url) return null;
  try {
    const u = new URL(url);
    if (u.protocol === "data:") return /^data:image\//i.test(url) ? url : null;
    if (u.protocol !== "http:" && u.protocol !== "https:" && u.protocol !== "blob:") return null;
    if (u.hostname.endsWith(".supabase.co")) return `/.proxy/supabase${u.pathname}${u.search}`;
    return url;
  } catch {
    // 相対URL（/.proxy/... や ./assets/...）はそのまま。ただし // から始まる
    // プロトコル相対URLは外部へ飛ぶので弾く。
    if (url.startsWith("//")) return null;
    return url;
  }
}

// artworks() の戻り値を正規化する。壊れた要素・重複（同じ画像の再登録など）は除く。
function normalizeArtworks(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const list = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const title = String(item.title ?? "").trim() || "無題";
    const author = String(item.author ?? "").trim() || "作者不明";
    const imageUrl = safeImageUrl(item.imageUrl);
    const key = imageUrl || (item.id != null ? `id:${item.id}` : `title:${title}|${author}`);
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ key, title, author, imageUrl });
  }
  return list;
}

function completionComment(pairs, moves) {
  if (moves <= pairs) return "すごいです…！一度も間違えずに、全部の作品を覚えていらっしゃるのですね。";
  if (moves <= Math.ceil(pairs * 1.5)) return "お見事です。作品の場所を、よく覚えていらっしゃいましたね。";
  if (moves <= pairs * 2.5) return "全部そろいましたね。思い出しながらめくるのも、楽しいものです。";
  return "全部そろいました。ゆっくりでも、最後まで覚えていてくださって嬉しいです。";
}

export function initMemory(ctx) {
  const root = ctx?.root;
  if (!root || typeof root.append !== "function") return () => {};
  destroyers.get(root)?.(); // 前回のタイマー・DOMを片付けてから作り直す

  const getArtworks = typeof ctx.artworks === "function" ? ctx.artworks : () => [];
  const speech = typeof ctx.speech === "function" ? ctx.speech : () => {};

  // ---- DOM構築（作品名などの外部データは textContent 経由のみで入れる） ----
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };

  const gameEl = el("div", "memory-game");

  const controlsEl = el("div", "memory-controls");
  controlsEl.append(el("span", "memory-pairs-label", "ペア数"));
  const pairButtons = PAIR_CHOICES.map((pairs) => {
    const btn = el("button", "memory-pair-btn", `${pairs}ペア`);
    btn.type = "button";
    btn.dataset.pairs = String(pairs);
    btn.setAttribute("aria-pressed", "false");
    btn.addEventListener("click", () => selectPairs(pairs));
    controlsEl.append(btn);
    return btn;
  });
  const startBtn = el("button", "memory-start-btn", "はじめる");
  startBtn.type = "button";
  startBtn.addEventListener("click", () => startGame());
  controlsEl.append(startBtn);

  const noteEl = el("p", "memory-note");
  noteEl.hidden = true;

  const statusEl = el("div", "memory-status");
  const movesEl = el("span", "memory-stat");
  const matchedEl = el("span", "memory-stat");
  const timeEl = el("span", "memory-stat");
  statusEl.append(movesEl, matchedEl, timeEl);

  const boardEl = el("div", "memory-board");
  boardEl.setAttribute("role", "group");
  boardEl.setAttribute("aria-label", "神経衰弱のカード");

  const messageEl = el("p", "memory-message");
  messageEl.setAttribute("aria-live", "polite");

  gameEl.append(controlsEl, noteEl, statusEl, boardEl, messageEl);
  root.replaceChildren(gameEl);

  // ---- 状態 ----
  let selectedPairs = DEFAULT_PAIRS;
  let cards = []; // { artwork, el, faceEl, faceUp, matched }
  let pairCount = 0; // 実際に盤面へ出したペア数（作品不足時は selectedPairs より小さい）
  let firstCard = null;
  let locked = false; // 不一致の判定表示中は操作を受け付けない
  let finished = false;
  let moves = 0;
  let matchedPairs = 0;
  let startedAt = null; // 最初の1枚をめくった時刻
  let elapsedSeconds = 0;
  let timerId = null;
  let flipBackId = null;
  let generation = 0; // 再開始後に古いタイマーのコールバックが盤面を触らないための世代番号
  let destroyed = false;

  function selectPairs(pairs) {
    selectedPairs = pairs;
    for (const btn of pairButtons) {
      const active = Number(btn.dataset.pairs) === pairs;
      btn.classList.toggle("memory-is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    }
  }

  function setNote(text) {
    noteEl.textContent = text || "";
    noteEl.hidden = !text;
  }

  function setMessage(text) {
    messageEl.textContent = text || "";
  }

  function renderStatus() {
    movesEl.textContent = `手数: ${moves}`;
    matchedEl.textContent = `そろったペア: ${matchedPairs} / ${pairCount}`;
    timeEl.textContent = `経過時間: ${formatTime(elapsedSeconds)}`;
  }

  function stopTimer() {
    if (timerId !== null) {
      clearInterval(timerId);
      timerId = null;
    }
  }

  function startTimer() {
    stopTimer(); // 二重に走らせない
    const gen = generation;
    timerId = setInterval(() => {
      if (destroyed || gen !== generation || startedAt === null) return;
      elapsedSeconds = (Date.now() - startedAt) / 1000;
      renderStatus();
    }, TIMER_INTERVAL_MS);
  }

  function clearFlipBack() {
    if (flipBackId !== null) {
      clearTimeout(flipBackId);
      flipBackId = null;
    }
  }

  function buildCard(artwork, index) {
    const cardEl = el("button", "memory-card");
    cardEl.type = "button";
    cardEl.setAttribute("aria-pressed", "false");
    cardEl.setAttribute("aria-label", `裏向きのカード ${index + 1}`);

    const innerEl = el("span", "memory-card-inner");

    const backEl = el("span", "memory-card-back");
    backEl.setAttribute("aria-hidden", "true");
    backEl.append(el("span", "memory-card-back-mark", "志"));

    const faceEl = el("span", "memory-card-face");
    faceEl.setAttribute("aria-hidden", "true");
    if (artwork.imageUrl) {
      const img = el("img", "memory-card-img");
      img.alt = "";
      img.draggable = false;
      img.addEventListener("error", () => {
        // 署名URL切れ等で読めなければ題名表示に切り替える
        img.replaceWith(el("span", "memory-card-no-image", artwork.title));
      });
      img.src = artwork.imageUrl;
      faceEl.append(img);
    } else {
      faceEl.append(el("span", "memory-card-no-image", artwork.title));
    }
    const captionEl = el("span", "memory-card-caption");
    captionEl.append(
      el("span", "memory-card-title", artwork.title),
      el("span", "memory-card-author", artwork.author),
    );
    faceEl.append(captionEl);

    innerEl.append(backEl, faceEl);
    cardEl.append(innerEl);

    const card = { artwork, el: cardEl, faceEl, index, faceUp: false, matched: false };
    cardEl.addEventListener("click", () => flipCard(card));
    return card;
  }

  function reveal(card) {
    card.faceUp = true;
    card.el.classList.add("memory-is-face-up");
    card.el.setAttribute("aria-pressed", "true");
    card.el.setAttribute("aria-label", `${card.artwork.title}（${card.artwork.author}）`);
    card.faceEl.setAttribute("aria-hidden", "false");
  }

  function conceal(card) {
    card.faceUp = false;
    card.el.classList.remove("memory-is-face-up");
    card.el.setAttribute("aria-pressed", "false");
    card.el.setAttribute("aria-label", `裏向きのカード ${card.index + 1}`);
    card.faceEl.setAttribute("aria-hidden", "true");
  }

  function flipCard(card) {
    // 判定中・完成後・同じカードの二重クリック・そろったカードは受け付けない
    if (destroyed || locked || finished || card.faceUp || card.matched) return;

    if (startedAt === null) {
      startedAt = Date.now();
      startTimer();
    }
    reveal(card);

    if (!firstCard) {
      firstCard = card;
      return;
    }

    const first = firstCard;
    firstCard = null;
    moves += 1;

    if (first.artwork.key === card.artwork.key) {
      for (const c of [first, card]) {
        c.matched = true;
        c.el.classList.add("memory-is-matched");
        c.el.disabled = true;
        c.el.setAttribute("aria-label", `${c.artwork.title}（${c.artwork.author}）そろいました`);
      }
      matchedPairs += 1;
      renderStatus();
      if (matchedPairs >= pairCount) finishGame();
      else setMessage(`「${card.artwork.title}」がそろいました。`);
      return;
    }

    // 不一致: 少し見せてから裏返す。その間は盤面をロックする。
    locked = true;
    renderStatus();
    const gen = generation;
    flipBackId = setTimeout(() => {
      flipBackId = null;
      if (destroyed || gen !== generation) return; // 再開始済みの盤面には触らない
      conceal(first);
      conceal(card);
      locked = false;
    }, MISMATCH_DELAY_MS);
  }

  function finishGame() {
    finished = true;
    stopTimer();
    if (startedAt !== null) elapsedSeconds = (Date.now() - startedAt) / 1000;
    renderStatus();
    boardEl.classList.add("memory-is-complete");
    startBtn.textContent = "もう一度遊ぶ";
    const text =
      `${pairCount}ペアを${moves}手・${formatTime(elapsedSeconds)}でそろえました。` +
      completionComment(pairCount, moves);
    setMessage(text);
    try {
      speech(text);
    } catch {
      // 吹き出し側の失敗でゲームを止めない
    }
  }

  function startGame() {
    generation += 1;
    stopTimer();
    clearFlipBack();

    let artworks = [];
    try {
      artworks = normalizeArtworks(getArtworks());
    } catch {
      artworks = [];
    }

    cards = [];
    firstCard = null;
    locked = false;
    finished = false;
    moves = 0;
    matchedPairs = 0;
    startedAt = null;
    elapsedSeconds = 0;
    boardEl.classList.remove("memory-is-complete");
    boardEl.replaceChildren();

    if (artworks.length === 0) {
      pairCount = 0;
      setNote("まだ作品がありません。作品が登録されると、ここで遊べるようになりますよ。");
      setMessage("");
      startBtn.textContent = "はじめる";
      renderStatus();
      return;
    }

    pairCount = Math.min(selectedPairs, artworks.length);
    if (pairCount < selectedPairs) {
      setNote(
        `作品が${artworks.length}点のため、${selectedPairs}ペアではなく${pairCount}ペアで遊びますね。`,
      );
    } else {
      setNote("");
    }

    const chosen = shuffle(artworks).slice(0, pairCount);
    const deck = shuffle(chosen.flatMap((artwork) => [artwork, artwork]));
    cards = deck.map((artwork, index) => buildCard(artwork, index));
    boardEl.dataset.pairs = String(pairCount);
    boardEl.style.setProperty("--memory-cols", String(pairCount <= 2 ? 2 : pairCount === 3 ? 3 : 4));
    boardEl.append(...cards.map((c) => c.el));

    startBtn.textContent = "最初からやり直す";
    setMessage("同じ作品のカードを2枚そろえてくださいね。");
    renderStatus();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    generation += 1;
    stopTimer();
    clearFlipBack();
    gameEl.remove();
    if (destroyers.get(root) === destroy) destroyers.delete(root);
  }

  destroyers.set(root, destroy);
  selectPairs(DEFAULT_PAIRS);
  startGame(); // 画面を開いたらすぐ遊べるように盤面を出す（作品がなければ案内のみ）

  return destroy;
}
