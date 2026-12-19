// @ts-check
// 目标数据（D123）：全部进程的摘要（进程栏、铭牌、通知用）和聚焦进程的整份目标（目标条、目标页用）。
// 只管什么时候读、读到了存哪；怎么显示看 `lib/goal.js`。读失败不清掉旧的，下一次再读。
// 读的时机（gui.md 第 10 节）：
// - 摘要：打开页面读一次；任何进程的 `update` 到了重读，节流 1 秒；重连（`ps` 又来了）立刻重读。
// - 整份：聚焦换了读；聚焦进程的 `update` 到了重读，节流 1 秒；“目标”页开着时每 2 秒读。

/** `update` 触发的重读，两次之间至少隔这么久。 */
export const THROTTLE_MS = 1000;
/** “目标”页开着时的轮询间隔。 */
export const POLL_MS = 2000;

/** @typedef {import("./lib/goal.js").GoalSummary} GoalSummary */
/** @typedef {import("./lib/goal.js").GoalFile} GoalFile */
/**
 * 每次渲染以后告诉它的事：聚焦的进程（没有是 null）、“目标”页开着没有。
 * @typedef {{ id: string | null, pageOpen: boolean }} Focus
 */
/**
 * @typedef {{
 *   list: () => Promise<GoalSummary[]>,
 *   get: (process: string) => Promise<GoalFile | null>,
 *   changed: () => void,
 *   now?: () => number,
 *   later?: (fn: () => void, ms: number) => () => void,
 * }} GoalsIo
 */

/**
 * @param {GoalsIo} io
 */
export function createGoalsData(io) {
  const clock = io.now ?? Date.now;
  const later = io.later ?? ((/** @type {() => void} */ fn, /** @type {number} */ ms) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  });

  /**
   * 一条读的通道：同一时间只有一个读在飞；`request` 是节流的（两次读开始之间至少隔 `THROTTLE_MS`，读的时候又来了就读完再补一次），`now` 立刻读。
   * @param {() => Promise<void>} read
   */
  function lane(read) {
    let busy = false;
    let again = false;
    let last = -Infinity;
    /** @type {(() => void) | null} */
    let cancel = null;
    async function run() {
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      last = clock();
      try {
        await read();
      } catch {
        // 读失败：旧的留着，下一次再读。
      } finally {
        busy = false;
        if (again) {
          again = false;
          request();
        }
      }
    }
    function request() {
      if (busy) {
        again = true;
        return;
      }
      if (cancel) return;
      const wait = last + THROTTLE_MS - clock();
      if (wait <= 0) void run();
      else
        cancel = later(() => {
          cancel = null;
          void run();
        }, wait);
    }
    return {
      request,
      now() {
        cancel?.();
        cancel = null;
        void run();
      },
      stop() {
        cancel?.();
        cancel = null;
      },
    };
  }

  // ---- 全部进程的摘要 ----
  /** @type {Record<string, GoalSummary>} */
  let summaries = {};
  let listJson = "{}";
  /** 第一次读有了结果（成功或失败）。 */
  let loaded = false;
  /** 到过多少次 `update`/重连（要求重读的次数），和已经被一次读覆盖到的次数。两个相等就是“摘要不比进程的最新状态旧”。 */
  let wanted = 0;
  let covered = 0;
  const listLane = lane(async () => {
    const upto = wanted;
    let ok = false;
    try {
      const goals = await io.list();
      ok = true;
      /** @type {Record<string, GoalSummary>} */
      const next = {};
      for (const g of goals) next[g.process] = g;
      const j = JSON.stringify(next);
      if (j !== listJson) {
        listJson = j;
        summaries = next;
        io.changed();
      }
    } finally {
      const was = loaded;
      loaded = true;
      if (ok) {
        const flip = covered !== upto;
        covered = upto;
        if (flip || !was) io.changed();
      } else if (!was) io.changed();
    }
  });

  // ---- 聚焦进程的整份目标 ----
  /** @type {Focus} */
  let cur = { id: null, pageOpen: false };
  /** 聚焦换了就加一：过时的回复丢掉。 */
  let gen = 0;
  /** `undefined` 是还没读到；`null` 是读到了、没有目标文件。 @type {GoalFile | null | undefined} */
  let focusGoal = undefined;
  /** `focusGoal` 是哪个进程的。聚焦刚换、`sync` 还没跑的那一帧，旧进程的目标不能当新进程的。 @type {string | null} */
  let focusFor = null;
  let focusJson = "";
  const getLane = lane(async () => {
    const g = gen;
    const id = cur.id;
    if (id === null) return;
    const goal = await io.get(id);
    if (g !== gen) return;
    const j = JSON.stringify(goal);
    if (focusGoal === undefined || j !== focusJson) {
      focusGoal = goal;
      focusFor = id;
      focusJson = j;
      io.changed();
    }
  });

  function poll() {
    if (cur.id === null || !cur.pageOpen || (typeof document !== "undefined" && document.hidden)) return;
    getLane.now();
  }
  const onVisible = () => {
    if (typeof document !== "undefined" && !document.hidden) poll();
  };
  let timer = 0;

  return {
    /** 进程 ID → 摘要。内容没变就是同一个对象。 @returns {Readonly<Record<string, GoalSummary>>} */
    summaries: () => summaries,
    /** 第一次读摘要有了结果（成功或失败）。没读之前，目标进行中的进程会被误当成没有目标。 */
    loaded: () => loaded,
    /** 摘要是不是不比已经收到的 `update` 旧：每个 `update` 之后，要等一次在它之后开始、并且成功的读。通知拿它判断“目标还在不在进行”（lib/notify.js）。 */
    settled: () => covered === wanted,
    /** 聚焦进程的整份目标：`undefined` 还没读到，`null` 没有目标文件。聚焦换了就清掉；给了 `id` 的，读到的不是它的也是 `undefined`。 @param {string | null} [id] */
    goal: (id) => (id !== undefined && id !== focusFor ? undefined : focusGoal),
    /** 任何进程的 `update` 到了：摘要重读；是聚焦的进程，整份也重读（都节流 1 秒）。 @param {string} id */
    noteUpdate(id) {
      wanted++;
      listLane.request();
      if (id === cur.id) getLane.request();
    },
    /** 重连（`ps` 又来了）：什么都可能变了，立刻重读两份。 */
    refresh() {
      wanted++;
      listLane.now();
      if (cur.id !== null) getLane.now();
    },
    /** 自己动手改了目标（设、结束、接着跑、收起）以后：立刻重读，不等 `update`。 */
    touch() {
      wanted++;
      listLane.now();
      if (cur.id !== null) getLane.now();
    },
    /**
     * 每次渲染以后调用。聚焦换了：清掉旧的整份，立刻读新的。“目标”页刚打开：立刻读，之后每 2 秒读。
     * @param {Focus} f
     */
    sync(f) {
      const prev = cur;
      cur = { id: f.id, pageOpen: f.pageOpen };
      if (f.id !== prev.id) {
        gen++;
        getLane.stop();
        const had = focusGoal !== undefined;
        focusGoal = undefined;
        focusFor = null;
        focusJson = "";
        if (had) io.changed();
        if (f.id !== null) getLane.now();
        return;
      }
      if (f.id !== null && f.pageOpen && !prev.pageOpen) getLane.now();
    },
    poll,
    start() {
      listLane.now();
      if (timer === 0) timer = window.setInterval(poll, POLL_MS);
      document.addEventListener("visibilitychange", onVisible);
    },
    stop() {
      clearInterval(timer);
      timer = 0;
      listLane.stop();
      getLane.stop();
      document.removeEventListener("visibilitychange", onVisible);
    },
  };
}
