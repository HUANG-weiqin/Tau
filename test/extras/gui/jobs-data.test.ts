import assert from "node:assert/strict";
import { test } from "node:test";
import { commandFirstLine, ENDED_MAX, jobElapsed, jobOutputText, jobStatus, pageRows } from "../../../extras/gui/web/lib/jobs.js";
import type { JobRow } from "../../../extras/gui/web/lib/jobs.js";
import { createJobReader, countNewlines, scrolledToTop, OLDER_CHUNKS } from "../../../extras/gui/web/lib/jobreader.js";
import { windowFacts, windowLines } from "../../../extras/gui/web/lib/joblog.js";
import { createJobsData } from "../../../extras/gui/web/jobsdata.js";

type Self = import("../../../extras/gui/web/lib/types.js").Self;

function row(o: Partial<JobRow> = {}): JobRow {
  return { n: 1, state: "ended", command: "x", age: null, outcome: null, ms: null, size: 10, mtime: 5, hasFile: true, callSeq: null, callId: null, ...o };
}

test("任务视图的小函数：时长、输出的时间、状态块、任务页的行", () => {
  const at = { now: 10_000, seenAt: 4000, waitingSince: 7000 };
  assert.equal(jobElapsed(row({ state: "released", age: 5000 }), at), 11_000, "投影的时长加上收到以后又过的");
  assert.equal(jobElapsed(row({ state: "stopping", age: 5000 }), { ...at, seenAt: null }), 5000);
  assert.equal(jobElapsed(row({ state: "waiting" }), at), 3000);
  assert.equal(jobElapsed(row({ state: "waiting" }), { ...at, waitingSince: null }), null);
  assert.equal(jobElapsed(row({ state: "waiting" }), { ...at, startedAt: 9000 }), 1000, "有进程进入这个阶段的时刻就用它，不用调用所在消息的时间");
  assert.equal(jobElapsed(row({ state: "waiting" }), { ...at, startedAt: null }), 3000, "没有（老服务）退回消息的时间");
  assert.equal(jobElapsed(row({ state: "waiting" }), { ...at, startedAt: 12_000 }), 0, "不出负数");
  assert.equal(jobElapsed(row({ state: "ended", ms: 1234 }), at), 1234);
  assert.equal(jobElapsed(row({ state: "ended" }), at), null);

  assert.equal(jobOutputText(row({ size: 0 }), 100), "还没有输出");
  assert.equal(jobOutputText(row(), 2000), "刚刚有输出");
  assert.equal(jobOutputText(row(), 30_000), "30 秒前有输出");
  assert.equal(jobOutputText(row({ hasFile: false, size: null }), 1), "");
  assert.equal(jobOutputText(row(), null), "");

  assert.deepEqual(jobStatus(row({ state: "waiting" })), { kind: "run", text: "运行中 · 等待中" });
  assert.deepEqual(jobStatus(row({ state: "released" })), { kind: "run", text: "运行中 · 已放手" });
  assert.deepEqual(jobStatus(row({ state: "stopping" })), { kind: "run", text: "结束中" });
  assert.deepEqual(jobStatus(row({ outcome: { status: "exited", code: 0 } })), { kind: "ok", text: "已结束 · 退出码 0" });
  assert.deepEqual(jobStatus(row({ outcome: { status: "exited", code: 2 } })), { kind: "bad", text: "已结束 · 退出码 2" });
  assert.deepEqual(jobStatus(row({ outcome: { status: "stopped" } })), { kind: "kd", text: "被结束" });
  assert.deepEqual(jobStatus(row({ outcome: { status: "lost" } })), { kind: "lost", text: "没留下退出码" });
  assert.deepEqual(jobStatus(row()), { kind: "end", text: "已结束" });

  const rows = [row({ n: 3, state: "released" }), row({ n: 2, hasFile: false }), row({ n: 1 })];
  assert.deepEqual(pageRows(rows, true).map((r) => r.n), [3, 1], "文件清掉的已结束任务不列");
  assert.deepEqual(pageRows(rows, false).map((r) => r.n), [3], "清单没读到时不列已结束的");
  assert.equal(ENDED_MAX, 30);
  assert.equal(commandFirstLine("npm run dev \\\n  --port 1"), "npm run dev");
  assert.equal(commandFirstLine(null), "");
});

// ---- 读输出文件的状态机：用一个假文件 ----

/** 一个假的输出文件；按 `job/read` 的规矩切成字符边界（字节偏移，UTF-8）。 */
function fakeFile(initial: string) {
  let buf = Buffer.from(initial, "utf8");
  let exit: number | null = null;
  let gone = false;
  const calls: { offset?: number; limit?: number }[] = [];
  const isCont = (b: number) => (b & 0xc0) === 0x80;
  const read = async (range: { offset?: number; limit?: number }) => {
    calls.push(range);
    if (gone) throw Object.assign(new Error("没有这个任务的输出文件"), { status: 404 });
    const size = buf.length;
    const off = range.offset ?? 0;
    const limit = Math.min(Math.max(range.limit ?? 256 * 1024, 4), 256 * 1024);
    const start = Math.min(off < 0 ? Math.max(0, size + off) : off, size);
    let a = 0;
    if (start > 0) while (a < 3 && start + a < size && isCont(buf[start + a]!)) a++;
    let e = Math.min(a + limit, size - start);
    while (e < size - start && isCont(buf[start + e]!)) e--;
    return { data: buf.subarray(start + a, start + e).toString("utf8"), offset: start + a, next: start + e, size, exit };
  };
  return {
    read,
    calls,
    append(s: string) {
      buf = Buffer.concat([buf, Buffer.from(s, "utf8")]);
    },
    set(s: string) {
      buf = Buffer.from(s, "utf8");
    },
    finish(code: number) {
      exit = code;
    },
    remove() {
      gone = true;
    },
  };
}

const lines = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `line ${from + i}\n`).join("");

test("读输出：先读末尾一块，往后接，退出码有了又读到末尾就停", async () => {
  const f = fakeFile("a\nb\n");
  let changed = 0;
  const r = createJobReader({ read: f.read, onChange: () => changed++ });
  assert.equal(r.get().status, "loading");
  await r.open();
  assert.equal(r.get().status, "ok");
  assert.deepEqual(f.calls[0], { offset: -256 * 1024 });
  assert.deepEqual(windowLines(r.get().win).lines, ["a", "b"]);
  assert.equal(r.done(), false, "没有退出码，也没说结束，还要读");
  f.append("c\n");
  await r.poll();
  assert.deepEqual(windowLines(r.get().win).lines, ["a", "b", "c"]);
  assert.deepEqual(f.calls[1], { offset: 4 }, "从窗口的末尾接着读");
  assert.equal(r.done(), false);
  f.finish(0);
  await r.poll();
  assert.equal(r.done(), true, "退出码有了，读到了末尾");
  assert.ok(changed >= 3);
});

test("读输出：任务结束了但没有退出码，结束以后再读一遍才停", async () => {
  const f = fakeFile("x\n");
  let ended = false;
  const r = createJobReader({ read: f.read, onChange: () => {}, ended: () => ended });
  await r.open();
  ended = true;
  assert.equal(r.done(), false, "刚结束，最后几个字节可能还没读");
  f.append("last\n");
  await r.poll();
  assert.deepEqual(windowLines(r.get().win).lines, ["x", "last"]);
  assert.equal(r.done(), true);
});

test("读输出：打开时只读末尾一块，往上翻前一块，位置不跳（行数补偿），第一块之前接上整个文件", async () => {
  const text = lines(40000);
  const f = fakeFile(text);
  const r = createJobReader({ read: f.read, onChange: () => {} });
  await r.open();
  const w0 = windowFacts(r.get().win);
  assert.equal(w0.fromStart, false);
  assert.equal(w0.end, Buffer.byteLength(text));
  assert.ok(w0.before > 0);
  const firstLine0 = windowLines(r.get().win).lines[0]!;
  await r.older();
  const sh = r.takeShift();
  assert.ok(sh > 0, "前面多了几行");
  assert.equal(r.takeShift(), 0, "取了清零");
  const w1 = windowFacts(r.get().win);
  assert.equal(w1.end, w0.end);
  assert.ok(w1.start < w0.start);
  // 原来的第一行（可能是半行）现在在 sh 的位置上
  const ls = windowLines(r.get().win).lines;
  assert.ok(ls[sh]!.endsWith(firstLine0) || firstLine0.endsWith(ls[sh]!) || ls[sh] === firstLine0);
  for (let i = 0; i < 20 && !windowFacts(r.get().win).fromStart; i++) await r.older();
  assert.equal(windowFacts(r.get().win).fromStart, true);
  assert.equal(windowLines(r.get().win).lines.length, 40000);
  assert.equal(windowLines(r.get().win).lines[0], "line 0");
});

test("读输出：往前读的位置落在汉字中间也接得上", async () => {
  const text = "中".repeat(200_000) + "\n"; // 600 KB，每个字 3 字节
  const f = fakeFile(text);
  const r = createJobReader({ read: f.read, onChange: () => {} });
  await r.open();
  await r.older();
  await r.older();
  const w = windowFacts(r.get().win);
  assert.equal(w.end, Buffer.byteLength(text));
  assert.ok(w.start < Buffer.byteLength(text) - 2 * 256 * 1024 + 8);
  const ls = windowLines(r.get().win).lines;
  assert.ok(ls[0]!.split("").every((c) => c === "中"), "没有切坏的字");
});

test("读输出：超过 2 MiB 丢远的一头；丢末尾时停止往后读，回到末尾要重新读", async () => {
  const f = fakeFile(lines(300_000)); // 约 3.3 MB
  let anchor: "head" | "tail" = "tail";
  const r = createJobReader({ read: f.read, onChange: () => {}, anchor: () => anchor });
  await r.open();
  for (let i = 0; i < 12; i++) await r.older();
  const w = windowFacts(r.get().win);
  assert.ok(w.end - w.start <= 2 * 1024 * 1024 + 256 * 1024, "窗口不超过上限");
  assert.equal(r.get().tailDropped, true, "往前读时丢的是末尾");
  assert.equal(w.atEnd, false);
  const calls = f.calls.length;
  await r.poll();
  assert.equal(f.calls.length, calls, "末尾被丢了，不往后读");
  assert.equal(r.done(), false);
  await r.open();
  assert.equal(r.get().tailDropped, false);
  assert.equal(windowFacts(r.get().win).atEnd, true);

  // 往后追加超过上限：锚在末尾就丢开头，行数补偿是负的
  const g = fakeFile(lines(100));
  const r2 = createJobReader({ read: g.read, onChange: () => {}, anchor: () => "tail" });
  await r2.open();
  g.append(lines(250_000, 100));
  for (let i = 0; i < 4; i++) await r2.poll();
  const w2 = windowFacts(r2.get().win);
  assert.equal(w2.atEnd, true);
  assert.ok(w2.end - w2.start <= 2 * 1024 * 1024 + 256 * 1024);
  assert.equal(w2.fromStart, false);
  assert.ok(r2.takeShift() < 0);
});

test("读输出：文件被重写成更短的，清空窗口从末尾重读", async () => {
  const f = fakeFile(lines(50));
  const r = createJobReader({ read: f.read, onChange: () => {} });
  await r.open();
  f.set("new\n");
  await r.poll();
  assert.deepEqual(windowLines(r.get().win).lines, ["new"]);
  assert.equal(r.get().status, "ok");
});

test("读输出：404 是文件不在了，不再读；别的错误可以重试", async () => {
  const f = fakeFile("a\n");
  const r = createJobReader({ read: f.read, onChange: () => {} });
  await r.open();
  f.remove();
  await r.poll();
  assert.equal(r.get().status, "gone");
  assert.equal(r.done(), true);
  let n = 0;
  const bad = createJobReader({ read: async () => { if (n++ === 0) throw new Error("连不上桥"); return { data: "ok\n", offset: 0, next: 3, size: 3, exit: null }; }, onChange: () => {} });
  await bad.open();
  assert.equal(bad.get().status, "error");
  assert.equal(bad.get().error, "连不上桥");
  await bad.open();
  assert.equal(bad.get().status, "ok");
});

test("读输出：整个文件分块读完，太大返回 null", async () => {
  const text = lines(30000);
  const f = fakeFile(text);
  const r = createJobReader({ read: f.read, onChange: () => {} });
  assert.equal(await r.all(), text);
  const big = createJobReader({ read: fakeFile(lines(300_000)).read, onChange: () => {} });
  assert.equal(await big.all(), null);
  assert.equal(countNewlines("a\nb\n\nc"), 3);
});

// ---- 任务数据：什么时候读 ----

function io() {
  const log: string[] = [];
  const timers: (() => void)[] = [];
  let disk: { n: number; size: number; mtime: number; exit: number | null }[] = [{ n: 3, size: 1, mtime: 1, exit: null }];
  let reads = 0;
  return {
    log,
    timers,
    setDisk(d: typeof disk) {
      disk = d;
    },
    changed: 0,
    reads: () => reads,
    io: {
      list: async (p: string, at: number) => {
        log.push(`list ${p} ${at}`);
        return disk;
      },
      read: async (p: string, at: number, n: number, range: { offset: number }) => {
        reads++;
        log.push(`read ${p} ${at} ${n} ${range.offset}`);
        return { data: `out${n}\n` };
      },
      ps: async () => {
        log.push("ps");
        return [{ now: 100_000, self: { id: "p1", age: 40_000 } }];
      },
      changed: () => {},
      later: (fn: () => void) => {
        timers.push(fn);
        return () => {};
      },
    },
  };
}
const flush = () => new Promise<void>((r) => setImmediate(r));
function selfOf(o: Partial<Self> = {}): Self {
  return { id: "p1", preset: "p", model: "m", phase: { tag: "idle" }, age: 40_000, segment: 1, segmentAge: 1, context: { used: 1, window: 10 }, messages: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...o };
}
const focus = (self: Self | null, o: { pageOpen?: boolean; viewing?: boolean; liveEmpty?: boolean } = {}) => ({ self, pageOpen: false, viewing: false, liveEmpty: true, ...o });

test("任务数据：聚焦换了立刻读；创建时刻 now − age 来自 ps；清单变了才通知", async () => {
  const t = io();
  let changed = 0;
  const d = createJobsData({ ...t.io, changed: () => changed++ });
  d.sync(focus(selfOf()));
  await flush();
  assert.deepEqual(t.log, ["ps", "list p1 60000"]);
  assert.deepEqual(d.disk(), [{ n: 3, size: 1, mtime: 1, exit: null }]);
  assert.equal(d.createdAt("p1"), 60_000);
  const c = changed;
  await d.poll();
  assert.equal(changed, c, "没动的时候不轮询（空闲、没任务、页没开）");
  // 页打开了：立刻读，之后每轮都读；清单没变不通知
  d.sync(focus(selfOf(), { pageOpen: true }));
  await flush();
  assert.equal(t.log.at(-1), "list p1 60000");
  const n = t.log.length;
  await d.poll();
  assert.equal(t.log.length, n + 1);
  assert.equal(changed, c, "内容没变不通知");
  // 换了聚焦：旧的清单不留
  d.sync(focus(null));
  assert.equal(d.disk(), null);
});

test("任务数据：等工具的编号变了就读，0.5 秒后补读；放手的任务号集合变了就读；有放手的任务才每轮读", async () => {
  const t = io();
  const d = createJobsData(t.io);
  d.notePs([{ now: 100_000, self: { id: "p1", age: 40_000 } }]);
  d.sync(focus(selfOf({ phase: { tag: "awaitingModel", purpose: "turn", steps: 1, queued: 0 } })));
  await flush();
  const base = t.log.length;
  d.sync(focus(selfOf({ phase: { tag: "awaitingTool", steps: 1, queued: 0, n: 7 } })));
  await flush();
  assert.equal(t.log.length, base + 1, "编号出现，立刻读一次");
  assert.equal(t.timers.length, 1, "排了一次 0.5 秒后的补读");
  const before = t.log.length;
  t.timers.at(-1)!();
  await flush();
  assert.equal(t.log.length, before + 1, "0.5 秒后补读");
  // 同一个编号再渲染一次：不读
  const b2 = t.log.length;
  d.sync(focus(selfOf({ phase: { tag: "awaitingTool", steps: 1, queued: 0, n: 7 } })));
  await flush();
  assert.equal(t.log.length, b2);
  // 轮询：等工具时读
  await d.poll();
  assert.equal(t.log.length, b2 + 1);
  // 回到空闲、没有放手的任务：不再轮询
  d.sync(focus(selfOf()));
  await flush();
  const b3 = t.log.length;
  await d.poll();
  assert.equal(t.log.length, b3);
  // 有了放手的任务：读一次，之后每轮读
  const withJob = (ns: number[]) => selfOf({ jobs: ns.map((n) => ({ n, command: "c", age: 1 })) });
  d.sync(focus(withJob([3])));
  await flush();
  const b4 = t.log.length;
  assert.equal(b4, b3 + 1);
  await d.poll();
  assert.equal(t.log.length, b4 + 1);
  // 少了一个：立刻读（拿退出码）
  d.sync(focus(withJob([])));
  await flush();
  assert.equal(t.log.length, b4 + 2);
});

test("任务数据：末尾预览只在有人声明时读；等待中的只在实时输出还没来时读；读失败不清旧的", async () => {
  const t = io();
  const d = createJobsData(t.io);
  const s = selfOf({ jobs: [{ n: 3, command: "c", age: 1 }], phase: { tag: "awaitingTool", steps: 1, queued: 0, n: 9 } });
  d.sync(focus(s, { liveEmpty: false }));
  await flush();
  await d.poll();
  assert.equal(t.reads(), 0, "没有人声明就不读");
  const off = d.wantTails();
  await flush();
  assert.deepEqual(t.log.filter((l) => l.startsWith("read")), ["read p1 60000 3 -4096"], "实时输出在，只读放手的");
  assert.deepEqual(d.tails(), { 3: "out3\n" });
  d.sync(focus(s, { liveEmpty: true }));
  await d.poll();
  assert.ok(t.log.includes("read p1 60000 9 -4096"), "实时输出是空的，等待中的那一条也读文件末尾");
  assert.deepEqual(Object.keys(d.tails()).sort(), ["3", "9"]);
  off();
  off();
  const k = t.reads();
  await d.poll();
  assert.equal(t.reads(), k, "撤销以后不读");
});

test("任务数据：读失败不清掉旧的", async () => {
  let fail = false;
  const base = io();
  const d = createJobsData({ ...base.io, list: async (p: string, at: number) => { if (fail) throw new Error("连不上桥"); return base.io.list(p, at); } });
  d.sync(focus(selfOf(), { pageOpen: true }));
  await flush();
  assert.equal(d.disk()?.length, 1);
  fail = true;
  await d.poll();
  assert.equal(d.disk()?.length, 1, "读失败，旧的还在");
});

test("读输出：不调 older 就不往前读；渲染引起的 onChange 也不会；滚动事件只有位置变小并到顶才算", async () => {
  const f = fakeFile("a\nb\n" + "x".repeat(300 * 1024) + "\n");
  let changed = 0;
  const r = createJobReader({ read: f.read, onChange: () => changed++ });
  await r.open();
  for (let i = 0; i < 3; i++) await r.poll();
  assert.equal(windowFacts(r.get().win).fromStart, false);
  assert.ok(f.calls.every((c) => c.offset === undefined || c.offset < 0 || c.offset >= windowFacts(r.get().win).end - 1), "没有读窗口之前的内容");
  assert.equal(scrolledToTop(0, 0, 60), false, "渲染：位置没变");
  assert.equal(scrolledToTop(30, 30, 60), false);
  assert.equal(scrolledToTop(500, 40, 60), true);
  assert.equal(scrolledToTop(40, 500, 60), false, "往下滚");
  assert.equal(scrolledToTop(500, 300, 60), false, "往上滚但没到顶");
});

test("读输出：一次往回读，整块都并进第一行（只有回车的进度条）时最多读 OLDER_CHUNKS 块", async () => {
  const f = fakeFile("start\n" + "progress 1\r".repeat(300_000)); // 约 3.3 MB，没有换行
  const r = createJobReader({ read: f.read, onChange: () => {} });
  await r.open();
  const before = f.calls.length;
  await r.older();
  assert.equal(f.calls.length - before, OLDER_CHUNKS);
  assert.equal(r.get().tailDropped, false, "往回读不丢末尾");
  assert.equal(windowFacts(r.get().win).atEnd, true);
  // 读到有换行的那块就停：一块多出了行，不再接着读
  const g = fakeFile(lines(40000));
  const r2 = createJobReader({ read: g.read, onChange: () => {} });
  await r2.open();
  const b2 = g.calls.length;
  await r2.older();
  assert.equal(g.calls.length - b2, 1);
});

test("读输出：跟到末尾时，往回读不为了装下前面的块丢掉末尾", async () => {
  const f = fakeFile(lines(300_000));
  let follow = true;
  const r = createJobReader({ read: f.read, onChange: () => {}, following: () => follow });
  await r.open();
  for (let i = 0; i < 12; i++) await r.older();
  assert.equal(r.get().tailDropped, false);
  assert.equal(windowFacts(r.get().win).atEnd, true);
  follow = false;
  for (let i = 0; i < 12; i++) await r.older();
  assert.equal(r.get().tailDropped, true, "没跟着时照旧丢远的一头");
});

test("读输出：一次轮询读好几块，只通知一次；窗口对象不变时行的结果是同一个对象", async () => {
  const f = fakeFile("a\n");
  let changed = 0;
  const r = createJobReader({ read: f.read, onChange: () => changed++ });
  await r.open();
  f.append(lines(40000));
  changed = 0;
  const w0 = r.get().win;
  await r.poll();
  assert.equal(changed, 1);
  assert.notEqual(r.get().win, w0);
  assert.ok(f.calls.length > 2, "确实读了好几块");
  assert.equal(windowLines(r.get().win), windowLines(r.get().win));
});
