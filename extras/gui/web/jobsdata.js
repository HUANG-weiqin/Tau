// @ts-check
// 聚焦进程的任务数据：磁盘上的清单（`job/list`）和在跑任务的末尾预览（`job/read` 的最后一截）。
// 只管什么时候读、读到了存哪；怎么显示看 `lib/jobs.js` 的任务表和 `ui/jobs.js`。
// 状态都在这里，对象换了才通知调用方重画；读失败不清掉旧的，下一次再读。
import { jobsCreatedAt } from "./lib/jobs.js";

/** 轮询的间隔。 */
export const POLL_MS = 2000;
/** 阶段刚变成等工具时，任务文件可能还没建好：过这么久补读一次。 */
export const KICK_MS = 500;
/** 末尾预览读多少字节。几行够了。 */
export const TAIL_BYTES = 4096;

/** @typedef {import("./lib/jobs.js").DiskJob} DiskJob */
/**
 * 每次渲染以后告诉它的事：聚焦的进程的投影（没有聚焦进程是 null）、“任务”页开着没有、查看器开着没有、
 * 等着的那条命令的实时输出是不是还没来（空的时候要读文件末尾）。
 * @typedef {{ self: import("./lib/types.js").Self | null, pageOpen: boolean, viewing: boolean, liveEmpty: boolean }} Focus
 */
/**
 * @typedef {{
 *   list: (process: string, createdAt: number) => Promise<DiskJob[]>,
 *   read: (process: string, createdAt: number, n: number, range: { offset: number }) => Promise<{ data: string }>,
 *   ps: () => Promise<{ now: number, self: { id: string, age: number } }[]>,
 *   changed: () => void,
 *   later?: (fn: () => void, ms: number) => () => void,
 * }} JobsIo
 */

/**
 * @param {JobsIo} io
 */
export function createJobsData(io) {
  /** 进程 ID → 创建时刻（`now − self.age`，服务的时钟，精确）。进程 ID 会被复用，删了就忘。 @type {Map<string, number>} */
  const created = new Map();
  /** @type {Focus & { id: string | null, tag: string | undefined, n: number | null, ns: string, tailNs: number[], active: boolean } | null} */
  let cur = null;
  /** 聚焦的进程换了就加一：过时的回复丢掉。 */
  let gen = 0;
  /** @type {DiskJob[] | null} */
  let disk = null;
  /** @type {Record<number, string>} */
  let tails = {};
  /** 有几处要显示末尾预览。 */
  let tailWants = 0;
  let diskBusy = false;
  let diskAgain = false;
  let tailBusy = false;
  /** @type {Promise<void> | null} */
  let asking = null;
  /** 取消补读的定时器。 @type {() => void} */
  let cancelKick = () => {};
  let timer = 0;
  const later = io.later ?? ((/** @type {() => void} */ fn, /** @type {number} */ ms) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  });

  /** @param {{ now: number, self: { id: string, age: number } }[]} projections */
  function notePs(projections) {
    for (const p of projections) {
      const at = jobsCreatedAt(p);
      if (at !== null) created.set(p.self.id, at);
    }
  }

  /**
   * @param {string} id
   * @returns {Promise<number | null>}
   */
  async function createdAt(id) {
    const known = created.get(id);
    if (known !== undefined) return known;
    // `update` 不带 `now`，算不出精确的创建时刻：向服务要一份 `ps`。
    asking ??= io.ps().then(notePs).finally(() => {
      asking = null;
    });
    await asking;
    return created.get(id) ?? null;
  }

  async function readDisk() {
    const g = gen;
    const id = cur?.id ?? null;
    if (id === null) return;
    if (diskBusy) {
      diskAgain = true;
      return;
    }
    diskBusy = true;
    try {
      const at = await createdAt(id);
      if (g !== gen || at === null) return;
      const jobs = await io.list(id, at);
      if (g !== gen) return;
      if (JSON.stringify(jobs) !== JSON.stringify(disk)) {
        disk = jobs;
        io.changed();
      }
    } catch {
      // 读失败不清掉旧的，下一次再读。
    } finally {
      diskBusy = false;
      if (diskAgain) {
        diskAgain = false;
        void readDisk();
      }
    }
  }

  async function readTails() {
    const g = gen;
    const id = cur?.id ?? null;
    const want = cur?.tailNs ?? [];
    if (id === null || tailWants === 0 || tailBusy) return;
    tailBusy = true;
    try {
      const at = await createdAt(id);
      if (g !== gen || at === null) return;
      /** @type {Record<number, string>} */
      const next = {};
      await Promise.all(
        want.map(async (n) => {
          try {
            next[n] = (await io.read(id, at, n, { offset: -TAIL_BYTES })).data;
          } catch {
            // 没读到（文件还没建、不是 bash 的调用）：保留旧的。
            const old = tails[n];
            if (old !== undefined) next[n] = old;
          }
        }),
      );
      if (g !== gen) return;
      const same = Object.keys(next).length === Object.keys(tails).length && Object.entries(next).every(([k, v]) => tails[Number(k)] === v);
      if (!same) {
        tails = next;
        io.changed();
      }
    } finally {
      tailBusy = false;
    }
  }

  function poll() {
    if (!cur || cur.id === null || !cur.active || (typeof document !== "undefined" && document.hidden)) return Promise.resolve();
    return Promise.all([readDisk(), readTails()]).then(() => {});
  }

  const onVisible = () => {
    if (typeof document !== "undefined" && !document.hidden) void poll();
  };

  return {
    notePs,
    /** @param {string} id */
    forget(id) {
      created.delete(id);
    },
    /**
     * 每次渲染以后调用。读取的时机（docs/design/gui.md 第 10 节）：
     * 立刻读：聚焦换了；等工具的调用编号变了；放手的任务号集合变了（少了多半是结束了，要拿退出码）；“任务”页或查看器刚打开。
     * 等工具时文件可能还没建好，0.5 秒后补读一次。之后每 2 秒读：等工具、有放手的任务、页或查看器开着，三者有一个就读。
     * @param {Focus} f
     */
    sync(f) {
      const self = f.self;
      const id = self?.id ?? null;
      const ph = self?.phase;
      const tag = ph?.tag;
      const n = ph && ph.tag === "awaitingTool" && Number.isSafeInteger(ph.n) ? /** @type {number} */ (ph.n) : null;
      const released = (self?.jobs ?? []).map((j) => j.n);
      const ns = released.join(",");
      const prev = cur;
      cur = { ...f, id, tag, n, ns, tailNs: n !== null && f.liveEmpty ? [...released, n] : released, active: tag === "awaitingTool" || released.length > 0 || f.pageOpen || f.viewing };
      if (id !== (prev?.id ?? null)) {
        gen++;
        disk = null;
        tails = {};
        cancelKick();
        if (prev !== null || id !== null) io.changed();
        if (id !== null) {
          void readDisk();
          void readTails();
          if (n !== null) cancelKick = later(() => void readDisk(), KICK_MS);
        }
        return;
      }
      if (id === null || !prev) return;
      const opened = (f.pageOpen && !prev.pageOpen) || (f.viewing && !prev.viewing);
      if (n !== prev.n || ns !== prev.ns || opened) {
        void readDisk();
        void readTails();
      }
      if (n !== null && n !== prev.n) {
        cancelKick();
        cancelKick = later(() => void readDisk(), KICK_MS);
      }
    },
    /** 磁盘上的任务清单；还没读到是 null。 */
    disk: () => disk,
    /** 任务号 → 输出文件的末尾一截（原文，没去控制序列）。 @returns {Readonly<Record<number, string>>} */
    tails: () => tails,
    /** 聚焦的进程的创建时刻；算不出是 null。 @param {string} id */
    createdAt: (id) => created.get(id) ?? null,
    /**
     * 声明有一处要显示末尾预览，回的函数撤销声明。没有声明就不读预览。
     * @returns {() => void}
     */
    wantTails() {
      tailWants++;
      if (tailWants === 1) void readTails();
      let done = false;
      return () => {
        if (done) return;
        done = true;
        tailWants--;
      };
    },
    poll,
    start() {
      if (timer === 0) timer = window.setInterval(() => void poll(), POLL_MS);
      document.addEventListener("visibilitychange", onVisible);
    },
    stop() {
      clearInterval(timer);
      timer = 0;
      cancelKick();
      document.removeEventListener("visibilitychange", onVisible);
    },
  };
}
