// 目标文件（D123）：`~/.tau/extras/goal/<进程 ID>.json` 是唯一的来源，`.md` 由它生成，挂在会话的 `context` 里。
// 工具、桥、`tx` 共用。只导入 node 内置模块和 extras/tools/ 里的文件，不导入 src/。
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { talk } from "./client.ts";
import { extrasDir } from "./common.ts";

// ---------- 类型 ----------

export type EndKind = "done" | "blocked" | "stuck" | "error" | "stopped" | "user";
export type StepStatus = "todo" | "now" | "done";

export interface Step {
  text: string;
  status: StepStatus;
  at?: number;
}

/**
 * json 的顶层，和 kb-extras 的键一一对应，平铺。没有目标、只有清单时，`text`、`by`、`at`、`status` 都没有；
 * 有目标时这四个键一起有。时间是毫秒数。
 */
export interface Goal {
  text?: string;
  by?: "user" | "model";
  at?: number;
  status?: "run" | "ended";
  end?: { kind: EndKind; reason: string; at: number; reported?: true };
  cleared?: true;
  steps: Step[];
  resumes: { at: number; idle: number }[];
  idleRuns: number;
  handled?: number;
}

/** 空的状态：没有目标，没有清单。 */
export const emptyGoal = (): Goal => ({ steps: [], resumes: [], idleRuns: 0 });

// ---------- 固定文字 ----------

/** 种类的中文词。界面也照这个词。 */
export const KIND_ZH: Record<EndKind, string> = { done: "完成", blocked: "需要你", stuck: "卡住", error: "出错", stopped: "被停止", user: "你结束的" };

export const GOAL_PREFIX = "【目标】";
export const RESUME_PREFIX = "【目标续跑";
export const END_PREFIX = "【目标结束";

/** 设目标的信、md 里都有的最后一句。 */
const ASK_END = "做完了，或有只能由用户定的事，用 goal_end 写理由结束。";
export const GOAL_LETTER_TAIL = "我不在电脑前。做完了，或有只能由我定的事，用 goal_end 写理由结束。";
/** 目标进行中，md 的最后一行。 */
export const MD_RULE_RUN = `规则：目标没结束，你停下会被续跑。${ASK_END}`;
/** 没有目标、只有清单时，md 的最后一行。 */
export const MD_RULE_TODO = "这是你用 todo 写的步骤。";
/** md 的最后一行，按状态写。 */
export function mdRule(g: Goal): string {
  if (g.text === undefined) return MD_RULE_TODO;
  if (g.status === "ended" && g.end !== undefined) return `目标已结束（${KIND_ZH[g.end.kind]}），不再续跑。`;
  return MD_RULE_RUN;
}

/** 续跑信的字节上限。 */
export const RESUME_MAX_BYTES = 256;
/** md 的字节上限。 */
export const MD_MAX_BYTES = 2048;

/** 设目标的信：用户的信，第一行以 `【目标】` 开头，接目标原文，最后一行是固定的话。 */
export const goalLetter = (text: string): string => `${GOAL_PREFIX}${text}\n${GOAL_LETTER_TAIL}`;

/** 给父进程的信。 */
export const endLetter = (kind: EndKind, reason: string): string => `${END_PREFIX} · ${KIND_ZH[kind]}】${reason}`;

const bytes = (s: string): number => Buffer.byteLength(s, "utf8");

/** 最多 `max` 个字符，多的换成省略号。不劈开代理对。 */
function clipChars(s: string, max: number): string {
  const a = Array.from(s);
  return a.length <= max ? s : `${a.slice(0, Math.max(0, max - 1)).join("")}…`;
}

/** 续跑信：`n` 是第几次（两位补零），`left` 是还剩几步，`next` 是下一步的文字。没有清单（或没有剩下的步）时不写“剩”那半句。不超过 256 字节，`next` 放不下就截短，再放不下就不写。 */
export function continueLetter(n: number, left: number, next?: string): string {
  const head = `${RESUME_PREFIX} ${String(n).padStart(2, "0")}】目标没结束，`;
  const plain = `${head}接着做；${ASK_END}`;
  if (next === undefined || left <= 0) return plain;
  const build = (nx: string): string => `${head}剩 ${left} 步，下一步：${nx}。接着做；${ASK_END}`;
  const chars = Array.from(next).length;
  for (let k = chars; k >= 1; k--) {
    const s = build(clipChars(next, k));
    if (bytes(s) <= RESUME_MAX_BYTES) return s;
  }
  const noNext = `${head}剩 ${left} 步。接着做；${ASK_END}`;
  return bytes(noNext) <= RESUME_MAX_BYTES ? noNext : plain;
}

// ---------- 路径 ----------

const ID = /^[A-Za-z0-9_-]{1,64}$/;

function checkId(pid: string): string {
  if (!ID.test(pid)) throw new Error(`不是合法的进程 ID：${pid}`);
  return pid;
}

/** 目标目录。每次现算，测试改家目录能指到临时目录。 */
export const goalDir = (): string => extrasDir("goal");
// 下面的函数都带一个可选的 `dir`：桥跟着自己的 `home` 选项走（`<home>/extras/goal`），测试传临时目录。不传就是 `goalDir()`。
export const goalJsonPath = (pid: string, dir: string = goalDir()): string => path.join(dir, `${checkId(pid)}.json`);
export const goalMdPath = (pid: string, dir: string = goalDir()): string => path.join(dir, `${checkId(pid)}.md`);
const lockPath = (pid: string, dir: string): string => path.join(dir, `${checkId(pid)}.lock`);

// ---------- 读 ----------

const KINDS = new Set<string>(Object.keys(KIND_ZH));
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** 形状对就原样返回（只留认识的键），不对返回 null。 */
function parse(v: unknown): Goal | null {
  if (!isObj(v)) return null;
  if (!Array.isArray(v.steps) || !Array.isArray(v.resumes) || !isNum(v.idleRuns)) return null;
  const steps: Step[] = [];
  for (const s of v.steps) {
    if (!isObj(s) || typeof s.text !== "string" || (s.status !== "todo" && s.status !== "now" && s.status !== "done")) return null;
    if (s.at !== undefined && !isNum(s.at)) return null;
    steps.push({ text: s.text, status: s.status, ...(s.at === undefined ? {} : { at: s.at }) });
  }
  const resumes: Goal["resumes"] = [];
  for (const r of v.resumes) {
    if (!isObj(r) || !isNum(r.at) || !isNum(r.idle)) return null;
    resumes.push({ at: r.at, idle: r.idle });
  }
  const g: Goal = { steps, resumes, idleRuns: v.idleRuns };
  if (v.handled !== undefined) {
    if (!isNum(v.handled)) return null;
    g.handled = v.handled;
  }
  if (v.cleared !== undefined) {
    if (v.cleared !== true) return null;
    g.cleared = true;
  }
  const hasGoal = v.text !== undefined || v.by !== undefined || v.at !== undefined || v.status !== undefined;
  if (hasGoal) {
    if (typeof v.text !== "string" || (v.by !== "user" && v.by !== "model") || !isNum(v.at) || (v.status !== "run" && v.status !== "ended")) return null;
    g.text = v.text;
    g.by = v.by;
    g.at = v.at;
    g.status = v.status;
  }
  if (v.end !== undefined) {
    const e = v.end;
    if (!isObj(e) || typeof e.kind !== "string" || !KINDS.has(e.kind) || typeof e.reason !== "string" || !isNum(e.at)) return null;
    if (e.reported !== undefined && e.reported !== true) return null;
    g.end = { kind: e.kind as EndKind, reason: e.reason, at: e.at, ...(e.reported === true ? { reported: true as const } : {}) };
  }
  return g;
}

/** 读 json。没有、坏了、形状不对都返回 null，不抛。 */
export function readGoal(pid: string, dir: string = goalDir()): Goal | null {
  const file = goalJsonPath(pid, dir);
  try {
    return parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

// ---------- 生成 md ----------

/** 把 md 控制在 2 KiB 以内。放不下时：做完的步骤只写个数；再放不下，逐步截短目标原文、理由和步骤，写明全文在 json 里。 */
export function renderGoalMd(g: Goal, jsonPath: string): string {
  const build = (collapse: boolean, cap: number): string => {
    const clipped = { any: false };
    const cl = (s: string, max: number): string => {
      const r = clipChars(s, max);
      if (r !== s) clipped.any = true;
      return r;
    };
    const lines: string[] = [];
    if (g.text !== undefined) {
      lines.push("# 目标", cl(g.text, cap), "", `设定者：${g.by === "model" ? "模型" : "用户"}`);
      if (g.status === "ended" && g.end !== undefined) lines.push(`状态：已结束 · ${KIND_ZH[g.end.kind]}`, `理由：${cl(g.end.reason, cap)}`);
      else lines.push("状态：进行中");
    }
    if (g.steps.length > 0) {
      lines.push(...(g.text === undefined ? [] : [""]), g.text === undefined ? "## 你的步骤清单" : "## 步骤");
      const stepCap = Math.min(80, cap);
      const doneN = g.steps.filter((s) => s.status === "done").length;
      if (collapse && doneN > 0) lines.push(`已做完 ${doneN} 步。`);
      for (const s of g.steps) {
        if (collapse && s.status === "done") continue;
        lines.push(`- [${s.status === "done" ? "x" : s.status === "now" ? ">" : " "}] ${cl(s.text, stepCap)}`);
      }
    }
    if (clipped.any) lines.push("", `（有内容被截短，全文在 ${jsonPath}）`);
    lines.push("", mdRule(g));
    return `${lines.join("\n")}\n`;
  };
  const whole = build(false, Infinity);
  if (bytes(whole) <= MD_MAX_BYTES) return whole;
  const collapsed = build(true, Infinity);
  if (bytes(collapsed) <= MD_MAX_BYTES) return collapsed;
  for (let cap = 400; ; cap = Math.floor(cap * 0.8)) {
    const s = build(true, cap);
    if (bytes(s) <= MD_MAX_BYTES || cap <= 2) return s;
  }
}

// ---------- 写 ----------

/** 写临时文件再改名：读的人要么看到旧的，要么看到新的。 */
function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** 锁超过这么久没动，算失效。 */
export const LOCK_STALE_MS = 10_000;
/** 抢不到锁，最多等这么久。 */
export const LOCK_WAIT_MS = 5_000;

// 失效锁有一个很小的竞态：两个等锁的人同时看到锁过期，后删的可能删掉先删的人刚抢到的新锁，两人同时写。
// 只有上一个持锁者崩溃留下锁、又恰好两人同时撞上才会发生；写是临时文件加改名，最坏丢一次更新，json 不会坏。不处理。
async function takeLock(file: string): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    try {
      const h = await open(file, "wx");
      await h.close();
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    try {
      if (Date.now() - statSync(file).mtimeMs > LOCK_STALE_MS) rmSync(file, { force: true });
    } catch {
      // 锁刚被放掉：直接重抢。
    }
    if (Date.now() - t0 > LOCK_WAIT_MS) throw new Error(`目标文件被锁住，等了 ${LOCK_WAIT_MS / 1000} 秒还没拿到：${file}`);
    await sleep(10 + Math.floor(Math.random() * 20));
  }
}

/**
 * 带锁的读改写。`fn` 拿到现在的值（没有或坏了是 null），返回新值；返回 null 就删掉 json 和 md。
 * 写 json，再生成 md，最后放锁。返回 `fn` 给的新值。
 */
export async function updateGoal(pid: string, fn: (cur: Goal | null) => Goal | null, dir: string = goalDir()): Promise<Goal | null> {
  const lock = lockPath(pid, dir);
  mkdirSync(dir, { recursive: true });
  await takeLock(lock);
  try {
    const next = fn(readGoal(pid, dir));
    if (next === null) {
      rmSync(goalJsonPath(pid, dir), { force: true });
      rmSync(goalMdPath(pid, dir), { force: true });
    } else {
      writeAtomic(goalJsonPath(pid, dir), `${JSON.stringify(next, null, 2)}\n`);
      writeAtomic(goalMdPath(pid, dir), renderGoalMd(next, goalJsonPath(pid, dir)));
    }
    return next;
  } finally {
    rmSync(lock, { force: true });
  }
}

// ---------- 挂进会话 ----------

/** Windows 路径比较：不分大小写，正反斜杠一样。 */
export const samePath = (a: string, b: string): boolean => normKey(a) === normKey(b);
const normKey = (p: string): string => path.win32.normalize(p).replace(/\//g, "\\").toLowerCase();

/** 读进程现在要用的 `context`：有待换配置就以它为底（和 `reconfigure` 造新快照的底一致）。 */
async function readContext(pipe: string, pid: string): Promise<string[]> {
  let row: any;
  let error: string | undefined;
  await talk(pipe, { op: "inspect", process: pid }, (r) => {
    if (r.type === "error") error = String(r.message);
    else if (r.type === "process") row = r;
    return r.type === "inspected" || r.type === "error";
  });
  if (error !== undefined) throw new Error(error);
  if (row === undefined) throw new Error(`没有这个进程：${pid}`);
  const snap = row.process.next ?? row.process.preset;
  return Array.isArray(snap?.context) ? [...snap.context] : [];
}

/** 写回 `context`。返回回执的 `pending`；新数组为空时写 null（删掉这个键）。 */
async function writeContext(pipe: string, pid: string, context: string[]): Promise<boolean> {
  let pending = false;
  let error: string | undefined;
  await talk(pipe, { op: "reconfigure", process: pid, fields: { context: context.length === 0 ? null : context } }, (r) => {
    if (r.type === "error") error = String(r.message);
    else if (r.type === "reconfigured") pending = r.pending === true;
    return r.type === "reconfigured" || r.type === "error";
  });
  if (error !== undefined) throw new Error(error);
  return pending;
}

/** 会话 `context` 最多几项：src/presets/load.ts 的 CONTEXT_ITEMS_MAX（extras 不能导入 src，写死）。 */
const CONTEXT_ITEMS_MAX = 8;

export interface AttachResult {
  /** 有没有发 `reconfigure`。没变就没发。 */
  changed: boolean;
  /** 回执的 `pending`：true 是进了待换配置，换段时生效。 */
  pending: boolean;
}

/** 把 md 放到 `context` 第一个：已有就挪到第一个，已经在第一个就什么都不发。 */
export async function attachGoal(pipe: string, pid: string, mdPath: string): Promise<AttachResult> {
  const cur = await readContext(pipe, pid);
  if (cur.length > 0 && samePath(cur[0]!, mdPath)) return { changed: false, pending: false };
  if (cur.length >= CONTEXT_ITEMS_MAX && !cur.some((p) => samePath(p, mdPath))) throw new Error(`上下文文件已经有 ${CONTEXT_ITEMS_MAX} 个，挂不上目标文件。先在“改这个会话”里去掉一个，再设目标。`);
  const next = [mdPath, ...cur.filter((p) => !samePath(p, mdPath))];
  return { changed: true, pending: await writeContext(pipe, pid, next) };
}

/** 从 `context` 里拿掉 md；不在就什么都不发。 */
export async function detachGoal(pipe: string, pid: string, mdPath: string): Promise<AttachResult> {
  const cur = await readContext(pipe, pid);
  const next = cur.filter((p) => !samePath(p, mdPath));
  if (next.length === cur.length) return { changed: false, pending: false };
  return { changed: true, pending: await writeContext(pipe, pid, next) };
}

/** 拿掉 `context` 里在目标目录下、但不是这个进程的目标文件（`fork` 带来的）。 */
export async function detachForeign(pipe: string, pid: string, goals: string = goalDir()): Promise<AttachResult> {
  const cur = await readContext(pipe, pid);
  const dir = normKey(goals);
  const mine = normKey(goalMdPath(pid, goals));
  const foreign = (p: string): boolean => {
    const k = normKey(p);
    return k !== mine && path.win32.dirname(k) === dir && k.endsWith(".md");
  };
  const next = cur.filter((p) => !foreign(p));
  if (next.length === cur.length) return { changed: false, pending: false };
  return { changed: true, pending: await writeContext(pipe, pid, next) };
}

// ---------- 告诉父进程 ----------

/**
 * 目标结束了、`end.reported` 还没有：`inspect` 读 `parent`，有就以 `pid` 的名义寄 `endLetter` 给它，拿到回执再记 `reported`。没有父进程、或服务回了 error（父进程不在了）也直接记；连不上服务不记，下次再试。
 * 先寄后记：崩溃在两步之间会多寄一封。谁结束目标谁调；模型调 `goal_end` 时由桥在那一轮结束时调。返回有没有处理。
 */
export async function reportEnd(pipe: string, pid: string, dir: string = goalDir()): Promise<boolean> {
  const g = readGoal(pid, dir);
  if (g === null || g.status !== "ended" || g.end === undefined || g.end.reported === true) return false;
  const { kind, reason, at } = g.end;
  let parent: string | undefined;
  let error: string | undefined;
  const done = await talk(pipe, { op: "inspect", process: pid }, (r) => {
    if (r.type === "error") error = String(r.message);
    else if (r.type === "process") parent = typeof r.process?.parent === "string" ? r.process.parent : undefined;
    return r.type === "inspected" || r.type === "error";
  });
  if (error !== undefined) throw new Error(error);
  // 服务先关了连接：没读完，不能当成没有父进程。
  if (!done) throw new Error("读进程记录被中断");
  if (parent !== undefined) {
    let failed: string | undefined;
    let got = false;
    await talk(pipe, { op: "send", process: parent, text: endLetter(kind, reason), from: pid }, (r) => {
      if (r.type === "error") failed = String(r.message);
      if (r.type === "receipt") got = true;
      return r.type === "receipt" || r.type === "error";
    });
    // 服务回了 error（父进程已被删之类）：重试没用，照常记。连不上服务由 `talk` 抛 ConnectError，不记，下次再试。
    if (failed === undefined && !got) throw new Error("没有拿到回执");
  }
  // 这次结束已经被人重设或收起了：不记。
  await updateGoal(pid, (cur) => (cur !== null && cur.end !== undefined && cur.end.at === at && cur.end.reported !== true ? { ...cur, end: { ...cur.end, reported: true } } : cur), dir);
  return true;
}
