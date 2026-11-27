// 预设的列出和新建、删除。读预设不自己解析：经管道问服务的 `check`，读得出、能不能启动、错误文字都和 `start` 一致。
// 这里只写文件，不导入 src/。
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import path from "node:path";
import { CATALOG } from "../../tools/catalog.ts";
import { applyBlock, splitPrompt, stateOf } from "./agentsmd.ts";
import type { AgentsMdState } from "./agentsmd.ts";
import { installTool, readDef } from "./tools.ts";
import { HttpError, isAbsoluteWinPath, isObject } from "./util.ts";

const THINKING = ["minimal", "low", "medium", "high", "xhigh", "max"];
const CHECK_TIMEOUT_MS = 10_000;
/** 上下文文件的个数和每项的长度上限，同内核读预设时的写法（D72）。路径对不对由服务的 `check` 说了算，这里只保证写得成一行。 */
const CONTEXT_MAX_ITEMS = 8;
const CONTEXT_MAX_CHARS = 260;

export interface PresetOk {
  id: string;
  ok: true;
  /** 预设文件里写的工作目录。通用预设没写这一行，是空串（D112）。 */
  workdir: string;
  model: string;
  tools: string[];
  /** 带记忆就成了长期 Agent：`memoryNs` 有值。 */
  memory: boolean;
  /** 记忆库名（D112）：文件里写的 `memory`，没写时开了 memory 工具的老预设按预设 ID。没有记忆就没有这个键。 */
  memoryNs?: string;
  thinking?: string;
  handoff?: number;
  options?: Record<string, unknown>;
  /** 预设里写的上下文文件，原样（D72）。 */
  context?: string[];
  /** 提示词里用户写的部分，改预设时要显示。不含 D58 留下的旧拼接块。 */
  prompt: string;
  /** 提示词里有没有旧拼接块：`none` 没有，`legacy` 有。 */
  agentsMd: AgentsMdState;
}
export type PresetInfo = PresetOk | { id: string; ok: false; error: string };

/** 问服务一次 `check`。回 `check` 行，或者 `error` 的原文。连不上抛 503。 */
function check(pipe: string, id: string): Promise<{ snapshot: any; error: string | null } | { fail: string }> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(pipe);
    let buf = "";
    let done = false;
    const finish = (f: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      f();
    };
    const timer = setTimeout(() => finish(() => reject(new HttpError(504, "tau 服务没有回应 check"))), CHECK_TIMEOUT_MS);
    socket.once("connect", () => socket.write(`${JSON.stringify({ op: "check", preset: id })}\n`));
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      let r: any;
      try {
        r = JSON.parse(buf.slice(0, nl));
      } catch {
        return finish(() => reject(new HttpError(502, "tau 服务回的不是 JSON")));
      }
      if (r.type === "check") finish(() => resolve({ snapshot: r.snapshot, error: typeof r.error === "string" ? r.error : null }));
      else if (r.type === "error") finish(() => resolve({ fail: String(r.message) }));
      else finish(() => reject(new HttpError(502, "tau 服务回了意外的内容")));
    });
    socket.on("error", () => finish(() => reject(new HttpError(503, "连不上 tau 服务，先运行 tau serve"))));
    socket.on("close", () => finish(() => reject(new HttpError(503, "tau 服务在回复前断开了"))));
  });
}

type Checked = Awaited<ReturnType<typeof check>>;

/** 一个预设此刻读成什么。读不出或者装不下，都是 `ok: false`，文字和 `start` 的一样。 */
export async function presetInfo(pipe: string, id: string): Promise<PresetInfo> {
  return infoOf(id, await check(pipe, id));
}

function infoOf(id: string, r: Checked): PresetInfo {
  if ("fail" in r) return { id, ok: false, error: r.fail };
  if (r.error !== null) return { id, ok: false, error: r.error };
  const s = r.snapshot;
  const tools: string[] = [...s.tools, ...s.toolDefs.map((d: { name: string }) => d.name)];
  // 记忆库（D112）：快照里写了就用它，没写时开了 memory 工具的老预设按预设 ID。
  const memoryNs: string | undefined = typeof s.memory === "string" && s.memory !== "" ? s.memory : tools.includes("memory") ? id : undefined;
  const { user, block } = splitPrompt(s.prompt);
  return {
    id,
    ok: true,
    workdir: typeof s.workdir === "string" ? s.workdir : "",
    model: s.model,
    tools,
    memory: memoryNs !== undefined,
    ...(memoryNs === undefined ? {} : { memoryNs }),
    prompt: user,
    agentsMd: stateOf(block),
    ...(s.thinking === undefined ? {} : { thinking: s.thinking }),
    ...(s.handoff === undefined ? {} : { handoff: s.handoff }),
    ...(s.options === undefined ? {} : { options: s.options }),
    ...(Array.isArray(s.context) ? { context: s.context } : {}),
  };
}

/** `presets/` 下每个 `.md` 一项，按 ID 排序。没有目录是空列表。 */
export async function listPresets(home: string, pipe: string): Promise<PresetInfo[]> {
  let names: string[];
  try {
    names = readdirSync(path.join(home, "presets"));
  } catch {
    return [];
  }
  const ids = names.filter((n) => n.endsWith(".md")).sort().map((n) => n.slice(0, -3));
  return Promise.all(ids.map((id) => presetInfo(pipe, id)));
}

/** 预设文件里写着工作目录的那些。通用预设（没写 `workdir`）不属于任何项目，跳过（D112）。 */
export async function presetWorkdirs(home: string, pipe: string): Promise<string[]> {
  return (await listPresets(home, pipe)).flatMap((p) => (p.ok && p.workdir !== "" ? [p.workdir] : []));
}

function line(name: string, v: unknown): string {
  if (typeof v !== "string" || v.trim() === "" || /[\r\n]/.test(v)) throw new HttpError(400, `${name} 必须是单行的非空字符串`);
  return v.trim();
}

function presetId(raw: unknown): string {
  return idName(raw, "预设 ID");
}

/** 预设 ID（也是新建预设的文件名）：只许字母、数字、点、下划线和连字符。 */
function idName(raw: unknown, what: string): string {
  if (typeof raw !== "string" || !/^[A-Za-z0-9._-]+$/.test(raw) || /^\.+$/.test(raw) || raw.endsWith(".")) throw new HttpError(400, `${what}只许字母、数字、点、下划线和连字符`);
  return raw;
}

/**
 * 记忆库名的规则和内核的 `checkPresetId` 一样（D112）：不许斜杠、冒号、任何空白和控制字符，也不许 `..`。
 * 中文预设 ID 是合法的，所以中文库名也合法。
 */
function nsName(raw: unknown): string {
  if (typeof raw !== "string" || raw === "" || /[/\\:\s\x00-\x1f\x7f]|\.\./.test(raw)) throw new HttpError(400, "记忆库名不能含空格、斜杠、冒号、.. 或控制字符");
  return raw;
}

/**
 * 可选的工作目录：不写、`null`、去掉空白是空串，都是“没给”（通用预设）；
 * 给了就要是不带换行的 Windows 绝对路径，目录还要在。
 */
function optionalWorkdir(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || /[\r\n]/.test(v)) throw new HttpError(400, "工作目录必须是单行的字符串");
  const dir = v.trim();
  if (dir === "") return null;
  if (!isAbsoluteWinPath(dir)) throw new HttpError(400, "工作目录必须是绝对路径");
  try {
    if (!statSync(dir).isDirectory()) throw new Error();
  } catch {
    throw new HttpError(400, "工作目录不存在");
  }
  return dir;
}

/** 预设文本头部 `tools:` 那一行拆开的项（去空白、跳空项）。没有头部、没有这一行是 null。 */
function toolsOf(text: string): string[] | null {
  const body = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const lines = body.split(/\r?\n/);
  const end = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  if (end < 0) return null;
  for (const l of lines.slice(1, end)) {
    const i = l.indexOf(":");
    if (i < 0 || l.slice(0, i).trim() !== "tools") continue;
    return l
      .slice(i + 1)
      .split(",")
      .map((x) => x.trim())
      .filter((x) => x !== "");
  }
  return null;
}

/** 可选的记忆库名：不写、`null`、空串都是“没有记忆”；给了就按内核的预设 ID 规则检查（中文也认）。 */
function optionalMemory(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw new HttpError(400, "记忆库名必须是字符串");
  const ns = v.trim();
  return ns === "" ? null : nsName(ns);
}

/**
 * 头部的可选字段，按写入顺序。`partial` 为真（改预设）时都可以不给，`null` 表示删掉这一行。
 * 工作目录和记忆库（D112）只在改预设时走这里：新建时 `workdir`、`memory` 单独写在头部前面。
 */
function headFields(body: Record<string, unknown>, partial: boolean): [string, string | null][] {
  const out: [string, string | null][] = [];
  if (partial && body.workdir !== undefined) out.push(["workdir", optionalWorkdir(body.workdir)]);
  if (partial && body.memory !== undefined) out.push(["memory", optionalMemory(body.memory)]);
  if (!partial || body.model !== undefined) {
    const model = line("model", body.model);
    if (!/^[^/\s]+\/\S+$/.test(model)) throw new HttpError(400, "模型格式应为 <provider>/<model-id>");
    out.push(["model", model]);
  }
  if (!partial || body.tools !== undefined) {
    const tools = body.tools;
    if (!Array.isArray(tools) || tools.some((t) => typeof t !== "string" || !/^[A-Za-z0-9._-]+$/.test(t))) throw new HttpError(400, "tools 必须是名字的数组");
    out.push(["tools", tools.join(", ")]);
  }
  if (body.thinking !== undefined && !(partial && body.thinking === null)) {
    if (typeof body.thinking !== "string" || !THINKING.includes(body.thinking)) throw new HttpError(400, `thinking 只能是 ${THINKING.join(", ")}`);
    out.push(["thinking", body.thinking]);
  } else if (partial && body.thinking === null) out.push(["thinking", null]);
  if (body.handoff !== undefined && !(partial && body.handoff === null)) {
    const n = body.handoff;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || String(n).length > 15) throw new HttpError(400, "handoff 必须是正整数（token）");
    out.push(["handoff", String(n)]);
  } else if (partial && body.handoff === null) out.push(["handoff", null]);
  if (body.options !== undefined && !(partial && body.options === null)) {
    if (!isObject(body.options)) throw new HttpError(400, "options 必须是对象");
    out.push(["options", JSON.stringify(body.options)]);
  } else if (partial && body.options === null) out.push(["options", null]);
  if (body.context !== undefined && !(partial && body.context === null)) {
    const items = contextItems(body.context);
    // 空数组和没写一样：新建不写这一行，改预设删掉它。
    if (items.length > 0) out.push(["context", items.join(", ")]);
    else if (partial) out.push(["context", null]);
  } else if (partial && body.context === null) out.push(["context", null]);
  return out;
}

/** `context` 的值：字符串数组。去空白、跳空项、重复的去掉（保留第一次的）；写在一行里用逗号分隔，所以项里不能有逗号。 */
function contextItems(v: unknown): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new HttpError(400, "context 必须是路径的数组");
  const items = [...new Set((v as string[]).map((x) => x.trim()).filter((x) => x !== ""))];
  if (items.length > CONTEXT_MAX_ITEMS) throw new HttpError(400, `context 最多 ${CONTEXT_MAX_ITEMS} 项`);
  if (items.some((x) => x.length > CONTEXT_MAX_CHARS || /[\u0000-\u001f\u007f,]/.test(x))) throw new HttpError(400, `context 的每一项最长 ${CONTEXT_MAX_CHARS} 个字符，不能有逗号和控制字符`);
  return items;
}

/** 请求里的 `agentsMd`：只接受 `false`，去掉旧的拼接块；没给是不动。 */
function dropBlock(v: unknown): boolean {
  if (v === undefined) return false;
  if (v !== false) throw new HttpError(400, "agentsMd 只接受 false（去掉旧的拼接块）");
  return true;
}

/**
 * 预设引用了工具库里的工具、而 `tools/` 下还没有它：先装上，不然预设起不来。
 * 已经有的不动，包括用户改过内容的：那是他的版本（要用库里的，去工具定义页点更新）。
 */
function ensureLibraryTools(home: string, tools: unknown): void {
  if (!Array.isArray(tools)) return;
  const dir = path.join(home, "tools");
  for (const e of CATALOG) if (tools.includes(e.name) && readDef(dir, e.name) === null) installTool(home, { name: e.name });
}

/**
 * 新建预设。`workdir` 和 `memory` 都可以不给（D112）：不写工作目录的预设是通用的，所有项目都能用。
 * 给了工作目录就要是存在的 Windows 绝对路径。
 */
export function createPreset(home: string, body: Record<string, unknown>): void {
  const id = presetId(body.id);
  const workdir = optionalWorkdir(body.workdir);
  const memory = optionalMemory(body.memory);
  const fields = headFields(body, false);
  if (typeof body.prompt !== "string") throw new HttpError(400, "prompt 必须是字符串");
  ensureLibraryTools(home, body.tools);
  const head = [...(workdir === null ? [] : [`workdir: ${workdir}`]), ...(memory === null ? [] : [`memory: ${memory}`]), ...fields.map(([k, v]) => `${k}: ${v}`)];
  const dir = path.join(home, "presets");
  mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(path.join(dir, `${id}.md`), `---\n${head.join("\n")}\n---\n${body.prompt.trim()}\n`, { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new HttpError(409, `预设已经存在：${id}`);
    throw e;
  }
}

/**
 * 在预设文本上改头部的几行：已有的原位替换，`null` 删掉，没有的追加到头部末尾；别的行、换行符、BOM 原样。
 * `prompt` 给了就换掉用户写的部分（旧拼接块留着）；`drop` 为真去掉旧拼接块。文本没有头部就抛 400。
 */
export function patchPreset(text: string, fields: [string, string | null][], prompt: string | undefined, drop = false): string {
  const bom = text.startsWith("\uFEFF");
  const body = bom ? text.slice(1) : text;
  const eol = /^[^\n]*\r\n/.test(body) ? "\r\n" : "\n";
  const lines = body.split(/\r?\n/);
  const end = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  if (end < 0) throw new HttpError(400, "预设文件的头部读不懂，请在编辑器里改");
  const head = lines.slice(1, end);
  for (const [key, value] of fields) {
    const i = head.findIndex((l) => l.slice(0, Math.max(0, l.indexOf(":"))).trim() === key);
    if (i >= 0) {
      if (value === null) head.splice(i, 1);
      else head[i] = `${key}: ${value}`;
    } else if (value !== null) head.push(`${key}: ${value}`);
  }
  const rest = applyBlock(lines.slice(end + 1), drop, prompt);
  return (bom ? "\uFEFF" : "") + ["---", ...head, "---", ...rest].join(eol);
}

function writeAtomic(file: string, data: string | Buffer): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, file);
}

let updating: Promise<unknown> = Promise.resolve();

/**
 * 改预设：只换收到的字段（model、workdir、memory、thinking、tools、handoff、options、context、prompt）和 `agentsMd: false`。
 * 工作目录给 `null` 或空串就删掉那一行（变成通用预设），记忆库给 `null` 或空串就卸下记忆。写临时文件再改名，
 * 写完立刻 check；读不出或起不来，改回旧文件，错误原文抛 422。预设 ID 不能改。
 * 一次只改一个，免得两次改动互相覆盖。
 */
export function updatePreset(home: string, pipe: string, body: Record<string, unknown>): Promise<PresetOk> {
  const run = updating.then(() => doUpdate(home, pipe, body));
  updating = run.catch(() => {});
  return run;
}

async function doUpdate(home: string, pipe: string, body: Record<string, unknown>): Promise<PresetOk> {
  const id = presetId(body.id);
  const fields = headFields(body, true);
  if (body.prompt !== undefined && typeof body.prompt !== "string") throw new HttpError(400, "prompt 必须是字符串");
  if (body.tools !== undefined) ensureLibraryTools(home, body.tools);
  const drop = dropBlock(body.agentsMd);
  if (fields.length === 0 && body.prompt === undefined && body.agentsMd === undefined) throw new HttpError(400, "没有要改的字段");
  const file = path.join(home, "presets", `${id}.md`);
  let old: Buffer;
  try {
    old = readFileSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new HttpError(404, `没有这个预设：${id}`);
    throw e;
  }
  // 记忆库给 `null`（或空串）是“卸下记忆”，又没给 `tools`：原文件 `tools:` 一行里的 memory 也一起去掉。
  // 只删 `memory:` 行会读回“按预设 ID 算库名”，那不是卸下记忆；显式传了 tools 就按传的写。
  if (body.tools === undefined && body.memory !== undefined && optionalMemory(body.memory) === null) {
    const items = toolsOf(old.toString("utf8"));
    if (items !== null) fields.push(["tools", items.filter((t) => t !== "memory").join(", ")]);
  }
  writeAtomic(file, patchPreset(old.toString("utf8"), fields, body.prompt as string | undefined, drop));
  let info: PresetInfo | undefined;
  try {
    info = infoOf(id, await check(pipe, id));
  } finally {
    if (info === undefined || !info.ok) writeAtomic(file, old);
  }
  if (!info.ok) throw new HttpError(422, info.error);
  return info;
}

/** 删 `presets/<ID>.md`。记忆库不动。 */
export function deletePreset(home: string, body: Record<string, unknown>): void {
  const id = presetId(body.id);
  try {
    unlinkSync(path.join(home, "presets", `${id}.md`));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new HttpError(404, `没有这个预设：${id}`);
    throw e;
  }
}
