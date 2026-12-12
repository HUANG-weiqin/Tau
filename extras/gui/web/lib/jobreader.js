// @ts-check
// 任务查看器读输出文件的状态机：窗口（`lib/joblog.js`）加上怎么读、什么时候停。不碰 DOM，读文件的函数由调用方给。
// 所有读都排成一条队，同一时刻只有一个请求。窗口变了调 `onChange`。
import { appendTail, emptyWindow, KEEP_MAX, prependHead, READ_LIMIT, trimWindow, windowFacts } from "./joblog.js";

/** 每次 `poll` 最多连着读这么多块，免得文件写得飞快时一直占着。 */
const POLL_CHUNKS = 8;
/** 一次 `older`（一次用户动作）最多往回读这么多块：整块都并进已有的第一行（进度条的 \r）时才会读第二块。 */
export const OLDER_CHUNKS = 4;

/** @typedef {import("./joblog.js").LogWindow} LogWindow */
/** `job/read` 的回复，多一个 `exit`。 @typedef {{ data: string, offset: number, next: number, size: number, exit: number | null }} Reply */
/** @typedef {{ offset?: number, limit?: number }} Range */
/** @typedef {"loading" | "ok" | "gone" | "error"} ReadStatus */
/**
 * @typedef {{
 *   win: LogWindow,
 *   status: ReadStatus,
 *   error: string | null,
 *   exit: number | null,
 *   tailDropped: boolean,
 * }} ReaderState
 */

/**
 * 滚动事件算不算“用户往上滚到了顶”：位置变小，并且到了离顶 `edge` 以内。渲染本身（位置不变）不算。
 * 内容不到一屏高时没有滚动事件，永远不会触发；那种情形由“读前面”键管。
 * @param {number} prev 上一次的位置
 * @param {number} next 现在的位置
 * @param {number} edge
 */
export function scrolledToTop(prev, next, edge) {
  return next < prev && next <= edge;
}

/** 字符串里有几个换行。 @param {string} s */
export function countNewlines(s) {
  let n = 0;
  for (let i = s.indexOf("\n"); i >= 0; i = s.indexOf("\n", i + 1)) n++;
  return n;
}

/**
 * @param {{
 *   read: (range: Range) => Promise<Reply>,
 *   onChange: () => void,
 *   anchor?: () => "head" | "tail",
 *   ended?: () => boolean,
 *   following?: () => boolean,
 * }} io `anchor`：超过上限要丢一头时，眼前离哪头近（`head` 离开头近，丢末尾）；`ended`：任务已经结束（行的状态）；`following`：在跟到末尾，往回读不能因此丢末尾。
 */
export function createJobReader(io) {
  /** @type {ReaderState} */
  let st = { win: emptyWindow(), status: "loading", error: null, exit: null, tailDropped: false };
  /** 窗口开头加了或丢了多少行，调用方取走它来保持眼前的位置不跳。 */
  let shift = 0;
  /** 往前读失败过一次（接不上）：再失败就不试了。 */
  let headTried = false;
  let noHead = false;
  /** 结束以后又读过一遍，读到了末尾。 */
  let final = false;
  let epoch = 0;
  let queue = Promise.resolve();

  /** @param {Partial<ReaderState>} p */
  function set(p) {
    st = { ...st, ...p };
    io.onChange();
  }

  /** @param {unknown} e */
  function fail(e) {
    const status = e && typeof e === "object" && "status" in e ? /** @type {{ status?: number }} */ (e).status : undefined;
    if (status === 404) set({ status: "gone", error: null });
    else set({ status: st.win.chunks.length > 0 ? st.status : "error", error: e instanceof Error ? e.message : String(e) });
  }

  /**
   * 收一块新读到的东西进窗口，超过上限丢远的一头。
   * @param {LogWindow} w
   * @param {"tail" | "head"} where 加在哪头
   * @param {boolean} dropped 末尾已经被丢过
   */
  function settle(w, where, dropped) {
    const before = w.chunks;
    // 往前读的时候人就在开头；往后接的时候看眼前离哪头近。
    const anchor = where === "head" ? "head" : io.anchor ? io.anchor() : "tail";
    const next = trimWindow(w, anchor);
    const n = before.length - next.chunks.length;
    let tailDropped = dropped;
    if (n > 0) {
      if (anchor === "tail") {
        for (const c of before.slice(0, n)) shift -= countNewlines(c.text);
      } else {
        tailDropped = true;
      }
    }
    return { win: next, tailDropped };
  }

  /** @template T @param {() => Promise<T>} fn @returns {Promise<T | undefined>} */
  function enqueue(fn) {
    const run = queue.then(fn, fn);
    queue = run.then(
      () => {},
      () => {},
    );
    return run.catch(() => undefined);
  }

  async function openNow() {
    const my = ++epoch;
    try {
      const r = await io.read({ offset: -READ_LIMIT });
      if (my !== epoch) return;
      const res = appendTail(emptyWindow(), r);
      shift = 0;
      headTried = false;
      noHead = false;
      final = false;
      set({ win: res.window, status: "ok", error: null, exit: r.exit, tailDropped: false });
    } catch (e) {
      if (my === epoch) fail(e);
    }
  }

  async function pollNow() {
    if (st.status !== "ok" || st.tailDropped) return;
    const wasEnded = io.ended ? io.ended() : false;
    // 一次轮询只 set 一次：块在局部攒着，读完（或出错）再一起交出去，界面只重算一回。
    let win = st.win;
    let exit = st.exit;
    /** @type {boolean} */
    let dropped = st.tailDropped;
    /** @type {boolean} */
    let changed = false;
    const flush = () => {
      if (changed) set({ win, exit, tailDropped: dropped });
    };
    for (let i = 0; i < POLL_CHUNKS; i++) {
      const f = windowFacts(win);
      let r;
      try {
        r = await io.read({ offset: f.end });
      } catch (e) {
        flush();
        fail(e);
        return;
      }
      const res = appendTail(win, r);
      if (!res.ok) {
        // 文件被重写了（比窗口还短，或不在原处）：从末尾重来。
        await openNow();
        return;
      }
      const s = settle(res.window, "tail", dropped);
      win = s.win;
      dropped = s.tailDropped;
      exit = r.exit;
      changed = true;
      if (dropped || r.next >= r.size || r.next === f.end) break;
    }
    flush();
    if (wasEnded && windowFacts(st.win).atEnd) final = true;
  }

  /** 读前一块。回新多出的行数；没读成（到头了、出错、接不上）回 -1。 */
  async function olderNow() {
    const f = windowFacts(st.win);
    if (st.status !== "ok" || f.fromStart || noHead) return -1;
    const off = Math.max(0, f.start - READ_LIMIT);
    try {
      let r = await io.read({ offset: off, limit: Math.max(4, f.start - off) });
      // 请求的位置落在字符中间时，回复从后面一个字符开始，按 limit 又多读了几个字节：从那个位置重读到正好接上。
      if (r.offset !== off) r = await io.read({ offset: r.offset, limit: Math.max(4, f.start - r.offset) });
      const res = prependHead(st.win, r);
      if (!res.ok) {
        if (headTried) noHead = true;
        else {
          headTried = true;
          await openNow();
        }
        return -1;
      }
      const s = settle(res.window, "head", st.tailDropped);
      // 在跟到末尾：往回读不能丢末尾。要丢就不读了。
      if (io.following?.() === true && s.tailDropped && !st.tailDropped) return -1;
      const added = countNewlines(r.data);
      shift += added;
      set({ win: s.win, exit: r.exit, tailDropped: s.tailDropped });
      return added;
    } catch (e) {
      fail(e);
      return -1;
    }
  }

  /** 一次用户动作的往回读：一块不多出行才读下一块，最多 `OLDER_CHUNKS` 块。 */
  async function olderRun() {
    for (let i = 0; i < OLDER_CHUNKS; i++) if ((await olderNow()) !== 0) return;
  }

  return {
    /** @returns {Readonly<ReaderState>} */
    get: () => st,
    /** 读末尾一块。清掉窗口重来也用它。 */
    open: () => enqueue(openNow),
    /** 从窗口末尾接着往后读。 */
    poll: () => enqueue(pollNow),
    /** 读前一块（整块都并进已有的第一行时再读，最多 `OLDER_CHUNKS` 块）。只在用户往上滚到顶、按 Home、点“读前面”时调，不要在渲染里调。 */
    older: () => enqueue(olderRun),
    /** 取走窗口开头多了或少了几行（正数是多了），取了清零。 */
    takeShift() {
      const s = shift;
      shift = 0;
      return s;
    },
    /** 不用再读了：读到了末尾，并且退出码已经有了、或任务结束以后又读过一遍。 */
    done() {
      const f = windowFacts(st.win);
      return st.status === "gone" || (st.status === "ok" && !st.tailDropped && f.atEnd && (st.exit !== null || final));
    },
    /**
     * 整个文件的原文，分块读完，不进窗口。比 `KEEP_MAX` 大返回 null。
     * @returns {Promise<string | null>}
     */
    all() {
      return /** @type {Promise<string | null>} */ (
        enqueue(async () => {
          let text = "";
          let at = 0;
          for (;;) {
            const r = await io.read({ offset: at });
            if (r.size > KEEP_MAX) return null;
            if (r.offset !== at) return null;
            text += r.data;
            at = r.next;
            if (r.next >= r.size || r.next === r.offset) return text;
          }
        }).then((v) => (v === undefined ? null : v))
      );
    },
  };
}
