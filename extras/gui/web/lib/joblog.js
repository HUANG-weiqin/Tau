// @ts-check
// 任务查看器的输出窗口：页面里只留输出文件的一段连续字节。纯函数，返回新对象，不改入参，不碰 DOM。
// 字节偏移全来自桥的回复（`job/read` 的 `offset`、`next`、`size`），这里不量字符串的字节数。
// 字节数的显示用 `lib/format.js` 的 `formatBytes`。

/** 一次读多少字节（桥的上限）。 */
export const READ_LIMIT = 256 * 1024;
/** 页面里最多留多少字节。 */
export const KEEP_MAX = 2 * 1024 * 1024;
/** 一行最多显示多少字。 */
export const LINE_MAX = 2000;
/** 小地图的行宽按这么多列封顶。 */
export const MAP_COLS = 120;

/** @typedef {{ offset: number, next: number, text: string }} Chunk */
/** 块按偏移排好、首尾相接。`size` 是最近一次读到的文件总大小，没读过是 null。 @typedef {{ chunks: readonly Chunk[], size: number | null }} LogWindow */
/** `job/read` 的回复。 @typedef {{ data: string, offset: number, next: number, size: number }} ReadReply */

/** @returns {LogWindow} */
export function emptyWindow() {
  return { chunks: [], size: null };
}

/** @param {LogWindow} w */
function bounds(w) {
  const a = w.chunks[0];
  const z = w.chunks[w.chunks.length - 1];
  return { start: a ? a.offset : 0, end: z ? z.next : 0 };
}

/**
 * 接一块到末尾。必须正好接在现有末尾（空窗口收任何一块）；接不上原样返回，`ok` 是 false。
 * 空块（`offset === next`）不进列表，只更新 `size`。
 * @param {LogWindow} w
 * @param {ReadReply} r
 * @returns {{ window: LogWindow, ok: boolean }}
 */
export function appendTail(w, r) {
  if (w.chunks.length > 0 && r.offset !== bounds(w).end) return { window: w, ok: false };
  const chunks = r.next > r.offset ? [...w.chunks, { offset: r.offset, next: r.next, text: r.data }] : w.chunks;
  return { window: { chunks, size: r.size }, ok: true };
}

/**
 * 接一块到开头。必须正好接在现有开头前面（`r.next` 等于现有开头）；接不上原样返回，`ok` 是 false。空窗口收任何一块。
 * @param {LogWindow} w
 * @param {ReadReply} r
 * @returns {{ window: LogWindow, ok: boolean }}
 */
export function prependHead(w, r) {
  if (w.chunks.length > 0 && r.next !== bounds(w).start) return { window: w, ok: false };
  const chunks = r.next > r.offset ? [{ offset: r.offset, next: r.next, text: r.data }, ...w.chunks] : w.chunks;
  return { window: { chunks, size: r.size }, ok: true };
}

/**
 * 总字节超过上限时整块丢掉离锚点最远的一头：锚在头就丢尾，锚在尾就丢头。至少留一块。
 * @param {LogWindow} w
 * @param {"head" | "tail"} anchor
 * @param {number} [max]
 * @returns {LogWindow}
 */
export function trimWindow(w, anchor, max = KEEP_MAX) {
  let chunks = w.chunks;
  const total = () => (chunks.length === 0 ? 0 : /** @type {Chunk} */ (chunks[chunks.length - 1]).next - /** @type {Chunk} */ (chunks[0]).offset);
  while (chunks.length > 1 && total() > max) chunks = anchor === "head" ? chunks.slice(0, -1) : chunks.slice(1);
  return chunks === w.chunks ? w : { chunks, size: w.size };
}

/**
 * 窗口的事实。`before` 是前面还没读的字节数，`after` 是后面还没读的（`size` 未知是 null）。
 * @param {LogWindow} w
 * @returns {{ start: number, end: number, size: number | null, fromStart: boolean, atEnd: boolean, before: number, after: number | null }}
 */
export function windowFacts(w) {
  const { start, end } = bounds(w);
  return { start, end, size: w.size, fromStart: start === 0, atEnd: w.size !== null && end >= w.size, before: start, after: w.size === null ? null : Math.max(0, w.size - end) };
}

// 控制序列：先整段去掉 OSC、CSI，再按 ECMA-48 去其余的 ESC 序列（ESC，零个或多个中间字节 0x20–0x2F，一个终止字节 0x30–0x7E，所以 `ESC ( B` 整个去掉）；窗口末尾被切开的半截序列也去掉；最后去 C0 里除了制表符、换行、回车以外的。
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ESC2 = /\x1b[\x20-\x2f]*[\x30-\x7e]/g;
const CUT = /\x1b(?:\][^\x07\x1b]*\x1b?|\[[0-?]*[ -/]*|[\x20-\x2f]+)?$/;
const C0 = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

/**
 * 去掉终端控制序列和多余的控制字符（保留制表符、换行、回车）。
 * @param {string} s
 */
export function stripControl(s) {
  return s.replace(OSC, "").replace(CSI, "").replace(CUT, "").replace(ESC2, "").replace(C0, "");
}

/**
 * 一段文字变成行：去控制序列；`\r\n` 和 `\n` 是换行；行里不跟 `\n` 的 `\r` 是回到行首重写，只留最后一个 `\r` 后面的内容；
 * 末尾没有换行的半行也算一行，以换行结尾不多出空行；超过 `LINE_MAX` 字的行截断，`more` 是各行被截掉的字数。
 * @param {string} text
 * @returns {{ lines: string[], more: number[] }}
 */
export function textLines(text) {
  const t = stripControl(text).replace(/\r\n/g, "\n");
  if (t === "") return { lines: [], more: [] };
  const parts = t.split("\n");
  if (parts[parts.length - 1] === "") parts.pop();
  /** @type {string[]} */
  const lines = [];
  /** @type {number[]} */
  const more = [];
  for (const p of parts) {
    let s = p.replace(/\r+$/, "");
    const k = s.lastIndexOf("\r");
    if (k >= 0) s = s.slice(k + 1);
    let cut = 0;
    if (s.length > LINE_MAX) {
      const chars = Array.from(s);
      if (chars.length > LINE_MAX) {
        cut = chars.length - LINE_MAX;
        s = chars.slice(0, LINE_MAX).join("");
      }
    }
    lines.push(s);
    more.push(cut);
  }
  return { lines, more };
}

/**
 * 窗口变成行：先把各块的文字连起来再处理，块边界切开的行、`\r\n`、控制序列都不会错。
 * @param {LogWindow} w
 */
export function windowLines(w) {
  let hit = linesCache.get(w);
  if (!hit) {
    hit = textLines(w.chunks.map((c) => c.text).join(""));
    linesCache.set(w, hit);
  }
  return hit;
}

/** 窗口对象不变就不重算（窗口只读，每次读进新块都是新对象）。 @type {WeakMap<LogWindow, { lines: string[], more: number[] }>} */
const linesCache = new WeakMap();

/**
 * 最后 `n` 行非空行（命令条、任务卡的预览用）。
 * @param {string} text
 * @param {number} n
 * @returns {string[]}
 */
export function lastLines(text, n) {
  if (n <= 0) return [];
  return textLines(text).lines.filter((l) => l.trim() !== "").slice(-n);
}

/**
 * 在行里按子串找，不分大小写；一行里多处都返回。空查询返回空数组。
 * @param {readonly string[]} lines
 * @param {string} query
 * @returns {{ line: number, start: number, end: number }[]}
 */
export function searchLines(lines, query) {
  if (query === "") return [];
  const q = query.toLowerCase();
  /** @type {{ line: number, start: number, end: number }[]} */
  const hits = [];
  lines.forEach((l, line) => {
    const low = l.toLowerCase();
    for (let i = low.indexOf(q); i >= 0; i = low.indexOf(q, i + q.length)) hits.push({ line, start: i, end: i + q.length });
  });
  return hits;
}

const ERROR_LINE = /error|ERR!|failed|✖|Traceback|panic/i;

/**
 * 出错行的行号：含 error、ERR!、failed、✖、Traceback、panic（不分大小写）。
 * @param {readonly string[]} lines
 * @returns {number[]}
 */
export function errorLines(lines) {
  return lines.flatMap((l, i) => (ERROR_LINE.test(l) ? [i] : []));
}

/** 按码点数的字数。只有带代理对的行才拆开数，几万行时不分配数组。 @param {string} s */
function cols(s) {
  return /[\ud800-\udbff]/.test(s) ? Array.from(s).length : s.length;
}

/**
 * 小地图：每个像素行一项。`width` 是这一格里最长行宽占 `MAP_COLS` 列的比例（0 到 1）。
 * 行数比 `height` 多就合并（第 i 格盖住第 `floor(i*L/H)` 到 `floor((i+1)*L/H)` 行），不多就一行一格（返回的长度是行数，不补齐）。
 * @param {readonly string[]} lines
 * @param {number} height
 * @param {{ errors?: readonly number[], hits?: readonly { line: number }[] }} [marks]
 * @returns {{ width: number, error: boolean, hit: boolean }[]}
 */
export function minimap(lines, height, marks = {}) {
  const L = lines.length;
  const H = Math.floor(height);
  if (L === 0 || !(H > 0)) return [];
  const errs = new Set(marks.errors ?? []);
  const hitSet = new Set((marks.hits ?? []).map((h) => h.line));
  const cells = Math.min(L, H);
  /** @type {{ width: number, error: boolean, hit: boolean }[]} */
  const out = [];
  for (let i = 0; i < cells; i++) {
    const from = L <= H ? i : Math.floor((i * L) / H);
    const to = L <= H ? i + 1 : Math.floor(((i + 1) * L) / H);
    let w = 0;
    let error = false;
    let hit = false;
    for (let k = from; k < to; k++) {
      w = Math.max(w, cols(lines[k] ?? ""));
      if (errs.has(k)) error = true;
      if (hitSet.has(k)) hit = true;
    }
    out.push({ width: Math.min(1, w / MAP_COLS), error, hit });
  }
  return out;
}

/**
 * 虚拟滚动：每行一样高。返回要画的行 `[start, end)` 和上下的垫高（像素）。`scrollTop` 超出范围先夹回。
 * @param {{ scrollTop: number, viewport: number, rowHeight: number, total: number, overscan?: number }} a
 * @returns {{ start: number, end: number, padTop: number, padBottom: number }}
 */
export function virtualRange(a) {
  const { rowHeight: rh, total } = a;
  if (!(total > 0) || !(rh > 0)) return { start: 0, end: 0, padTop: 0, padBottom: 0 };
  const over = a.overscan ?? 5;
  const top = Math.min(Math.max(0, a.scrollTop), Math.max(0, total * rh - a.viewport));
  const start = Math.max(0, Math.floor(top / rh) - over);
  const end = Math.min(total, Math.ceil((top + a.viewport) / rh) + over);
  return { start, end, padTop: start * rh, padBottom: (total - end) * rh };
}
