// @ts-check
// 记忆页的纯函数：排序、折叠预览、编辑状态、写回复的判读、版本冲突的处理、批量操作的写法、库的汇总。
// 协议的格式见 .knowledge/kb-service.md 的“读写记忆”。值只能是字符串。
import { byAttention } from "./derive.js";
import { pathKey } from "./state.js";
/** @typedef {import("./derive.js").Entry} ProcEntry */
/** @typedef {import("./types.js").AgentSlot} AgentSlot */
/** @typedef {import("./types.js").GuiState} GuiState */
/** @typedef {import("./types.js").PresetInfo} PresetInfo */

/**
 * `updated` 是毫秒数，`brief` 是模型写这一条时给的一句话摘要。
 * @typedef {{ key: string, value: string, brief: string, updated: number, version: number }} Entry
 * 一次编辑：`base` 是写入时带的版本号（新键、或别处把它删了以后是 null），`orig`、`origBrief` 是开始编辑时的值和摘要，
 * `other` 是写冲突后重读到的别处的值和摘要（`gone` 为真表示别处把它删了）。
 * @typedef {{ key: string, draft: string, brief: string, base: number | null, isNew: boolean, orig: string, origBrief: string, other?: { value: string, brief: string } | { gone: true } }} Edit
 */

const enc = new TextEncoder();

/** 键的 UTF-8 字节序，和服务给的顺序一致。 @param {string} a @param {string} b */
export function byKeyBytes(a, b) {
  const x = enc.encode(a);
  const y = enc.encode(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return /** @type {number} */ (x[i]) - /** @type {number} */ (y[i]);
  return x.length - y.length;
}

/** @param {readonly Entry[]} entries @returns {Entry[]} */
export function sortEntries(entries) {
  return [...entries].sort((a, b) => byKeyBytes(a.key, b.key));
}

/** UTF-8 字节数。 @param {string} s */
export const utf8Bytes = (s) => enc.encode(s).length;

const PREVIEW_CHARS = 80;

/** 值要不要折起来：多行，或者长。 @param {string} value */
export function isLong(value) {
  return value.includes("\n") || [...value].length > PREVIEW_CHARS;
}

/** 折起来时看到的：第一行，太长截断。 @param {string} value */
export function preview(value) {
  const first = value.split("\n")[0] ?? "";
  const chars = [...first];
  return chars.length > PREVIEW_CHARS ? `${chars.slice(0, PREVIEW_CHARS).join("")}…` : first;
}

/** 毫秒数成本地时区的 YYYY-MM-DD。 @param {number} ms */
export function dayOf(ms) {
  const d = new Date(ms);
  const p2 = (/** @type {number} */ n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

/** @param {Entry} entry @returns {Edit} */
export function editOf(entry) {
  return { key: entry.key, draft: entry.value, brief: entry.brief, base: entry.version, isNew: false, orig: entry.value, origBrief: entry.brief };
}

/** @returns {Edit} */
export function newEdit() {
  return { key: "", draft: "", brief: "", base: null, isNew: true, orig: "", origBrief: "" };
}

/**
 * 这次编辑有没有要保存的东西。摘要改了也算。
 * @param {Edit} e
 */
export function editDirty(e) {
  if (e.other) return "gone" in e.other ? true : e.draft !== e.other.value || e.brief !== e.other.brief;
  return e.isNew ? true : e.draft !== e.orig || e.brief !== e.origBrief;
}

/**
 * 保存前能在页面上查出来的错。没有错是 null。
 * 键、值、摘要的字节上限由服务查，这里不抄一份。
 * @param {Edit} e @param {readonly Entry[]} entries
 * @returns {string | null}
 */
export function editError(e, entries) {
  if (e.key === "") return "键不能为空";
  if (e.isNew && e.brief.trim() === "") return "摘要不能为空";
  if (e.isNew && entries.some((x) => x.key === e.key)) return "已经有这个键了，去改它";
  return null;
}

/** 保存总是带 `brief`：不带，服务会用值的前 200 字节，把模型写的摘要冲掉。 @param {string} ns @param {Edit} e */
export function setOp(ns, e) {
  return { kind: "set", ns, key: e.key, value: e.draft, brief: e.brief, expected: e.base };
}

/** @param {string} ns @param {Entry} entry */
export function deleteOp(ns, entry) {
  return { kind: "delete", ns, key: entry.key, expected: entry.version };
}

/**
 * 读 `memory_write` 的回复。
 * @param {any} reply
 * @returns {{ kind: "ok", version: number | null } | { kind: "conflict", current: { value: string, brief: string, updated: number, version: number } | null } | { kind: "over", over: "key" | "value" | "view", bytes: number } | { kind: "unknown" }}
 */
export function interpretWrite(reply) {
  if (reply && reply.type === "memory_written") return { kind: "ok", version: reply.versions?.[0] ?? null };
  if (reply && reply.type === "memory_rejected" && reply.result) {
    const r = reply.result;
    if ("current" in r) return { kind: "conflict", current: r.current ?? null };
    if (typeof r.over === "string") return { kind: "over", over: r.over, bytes: r.bytes };
  }
  return { kind: "unknown" };
}

/**
 * 写冲突以后的编辑：用户写的值和摘要原样留着，版本号换成别处现在的，把别处现在的值和摘要放进 `other` 给他对照。
 * 版本号换了，再按保存就是他决定覆盖；别处把键删了（`current` 为 null），保存就重建它。
 * 新键撞上别处刚建的同名键时，它就成了改已有的键，不再按“新键”查重。
 * @param {Edit} e @param {{ value: string, brief: string, updated: number, version: number } | null} current
 * @returns {Edit}
 */
export function afterConflict(e, current) {
  return { ...e, isNew: current ? false : e.isNew, base: current ? current.version : null, other: current ? { value: current.value, brief: current.brief } : { gone: true } };
}

/** 超出上限的说明。上限的数在服务那边，页面只说哪一项、多少字节。 @param {"key" | "value" | "view"} over @param {number} bytes */
export function overText(over, bytes) {
  if (over === "key") return `键太长，${bytes} 字节，超出记忆库的上限`;
  if (over === "value") return `值太长，${bytes} 字节，超出记忆库的上限`;
  if (over === "view") return `写进去以后整个库有 ${bytes} 字节，超出记忆库的上限。先删掉一些，或者把值写短`;
  return `有一项超出记忆库的上限（${bytes} 字节）`;
}

/* ------------------------------------------------------------------ 视图大小、筛选、批量操作 */

/** 渲染后的索引视图的字节上限，和内核 `src/kernel/tools.ts` 的 `MEMORY_VIEW_MAX_BYTES` 一样（有测试对齐）。 */
export const MEMORY_VIEW_MAX_BYTES = 32768;

/** UTC 的 `YYYY-MM-DD`，内核渲染视图用的日期（不是本地日期）。 @param {number} ms */
export function utcDayOf(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/** 视图里的一行，和内核 `src/memory/kv.ts` 的 `render` 一样：键和摘要写成 JSON，所以换行和竖线不会多出一行。 @param {Entry} e */
function viewLine(e) {
  return `${JSON.stringify(e.key)} | ${utcDayOf(e.updated)} | ${utf8Bytes(e.value)} B | ${JSON.stringify(e.brief)}`;
}

/**
 * 渲染后的索引视图有多少字节。算法和内核 `view(ns)` 一样：按键的字节序，一行一个键，`"\n"` 连接。空库是 0。
 * 内核按这个数拒绝写入，页面用它提前说还剩多少。
 * @param {readonly Entry[]} entries
 */
export function viewBytes(entries) {
  return utf8Bytes(sortEntries(entries).map(viewLine).join("\n"));
}

/** 临时记忆的键：以 `tmp.` 开头的。 @param {string} key */
export function isTmpKey(key) {
  return key.startsWith("tmp.");
}

/** `all` 全要，`long` 长期记忆，`tmp` 临时的。 @typedef {"all" | "long" | "tmp"} EntryFilter */

/**
 * 筛选和搜索。搜索不分大小写，匹配键、摘要和值；空查询全中。
 * @param {readonly Entry[]} entries
 * @param {string} query
 * @param {EntryFilter} kind
 * @returns {Entry[]}
 */
export function filterEntries(entries, query, kind) {
  const q = query.trim().toLowerCase();
  return entries.filter((e) => {
    if (kind === "long" && isTmpKey(e.key)) return false;
    if (kind === "tmp" && !isTmpKey(e.key)) return false;
    if (q === "") return true;
    return e.key.toLowerCase().includes(q) || e.brief.toLowerCase().includes(q) || e.value.toLowerCase().includes(q);
  });
}

/**
 * 一次删掉一批键。整批在一个事务里，有一个版本对不上就整批回滚。
 * @param {string} ns
 * @param {readonly Entry[]} entries
 */
export function batchDeleteOps(ns, entries) {
  return entries.map((e) => deleteOp(ns, e));
}

/**
 * 把一批键搬到另一个库，整批一个事务：目标库有同名键（`expected: null`）就整个回滚。
 * `move` 为真再把源库的删掉（搬家），为假源库留着（复制）。
 * @param {string} fromNs
 * @param {string} toNs
 * @param {readonly Entry[]} entries
 * @param {boolean} move
 */
export function migrateOps(fromNs, toNs, entries, move) {
  /** @type {any[]} */
  const ops = entries.map((e) => ({ kind: "set", ns: toNs, key: e.key, value: e.value, brief: e.brief, expected: null }));
  if (move) ops.push(...entries.map((e) => deleteOp(fromNs, e)));
  return ops;
}

/**
 * 搬家以后把项目槽位里的旧库名换成新的。
 * 同一组 `(工作目录, 记忆库)` 只留一条：这个项目原本就有新库的槽位时，保留原来那条，不产生重复键。
 * @param {readonly AgentSlot[]} agents
 * @param {string} fromNs
 * @param {string} toNs
 * @returns {AgentSlot[]}
 */
export function migrateAgents(agents, fromNs, toNs) {
  /** @type {Set<string>} */
  const have = new Set(agents.filter((a) => a.memory === toNs).map((a) => `${pathKey(a.workdir)}\u0000${toNs}`));
  /** @type {AgentSlot[]} */
  const out = [];
  for (const a of agents) {
    if (a.memory !== fromNs) {
      out.push(a);
      continue;
    }
    const key = `${pathKey(a.workdir)}\u0000${toNs}`;
    // 这个项目已经有新库的槽位：旧的那条丢掉，保留原有的（`have` 里的那条）。
    if (have.has(key)) continue;
    have.add(key);
    out.push({ ...a, memory: toNs });
  }
  return out;
}

/* ------------------------------------------------------------------ 记忆库列表 */

/**
 * 记忆库列表里的一行。`hasData` 是服务说这个库有键（会话刚建的空库还没有）；
 * `mounted` 是还有东西用它：进程、长期 Agent 槽位或预设。都不是的就是孤儿库，可以清掉。
 * @typedef {{
 *   ns: string, name: string, hasData: boolean, mounted: boolean,
 *   procs: ProcEntry[], slots: AgentSlot[], presetIds: string[], workdirs: string[],
 * }} VaultSummary
 */

/** @param {readonly PresetInfo[] | Record<string, PresetInfo>} v @returns {PresetInfo[]} */
function presetArray(v) {
  if (Array.isArray(v)) return /** @type {PresetInfo[]} */ (v);
  return Object.values(/** @type {Record<string, PresetInfo>} */ (v));
}

/** @param {string} a @param {string} b @returns {number} */
function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 记忆库列表：五个来源的库名合起来去重。
 * 1. 服务回的有键的库；2. 进程挂着的；3. 长期 Agent 槽位的；4. 预设默认的；5. 这一回刚建的空库。
 * 按名字升序，同名按库名升序：不随挂载态跳动，列表稳定。
 * @param {{
 *   namespaces: readonly string[],
 *   entries: readonly ProcEntry[],
 *   presets: readonly PresetInfo[] | Record<string, PresetInfo>,
 *   state: GuiState,
 *   extraNs?: readonly string[],
 * }} o
 * @returns {VaultSummary[]}
 */
export function buildVaults(o) {
  const presets = presetArray(o.presets);
  const withData = new Set(o.namespaces.filter((ns) => ns !== ""));
  /** @type {Set<string>} */
  const all = new Set(withData);
  for (const e of o.entries) if (e.memoryNs !== null && e.memoryNs !== "") all.add(e.memoryNs);
  for (const a of o.state.agents) if (a.memory !== "") all.add(a.memory);
  for (const p of presets) if (p.ok && p.memoryNs !== undefined && p.memoryNs !== "") all.add(p.memoryNs);
  for (const ns of o.extraNs ?? []) if (ns !== "") all.add(ns);

  const vaults = [...all].map((ns) => {
    const procs = o.entries.filter((e) => e.memoryNs === ns).sort(byAttention);
    const slots = o.state.agents.filter((a) => a.memory === ns);
    const presetIds = [...new Set(presets.filter((p) => p.ok && p.memoryNs === ns).map((p) => p.id))].sort(cmp);
    /** @type {string[]} */
    const workdirs = [];
    const seen = new Set();
    /** @param {string | null} path */
    const add = (path) => {
      if (path === null || path === "") return;
      const k = pathKey(path);
      if (seen.has(k)) return;
      seen.add(k);
      workdirs.push(path);
    };
    for (const e of procs) add(e.workdir);
    for (const s of slots) add(s.workdir);
    return {
      ns,
      name: o.state.names[ns] ?? slots[0]?.name ?? ns,
      hasData: withData.has(ns),
      mounted: procs.length > 0 || slots.length > 0 || presetIds.length > 0,
      procs,
      slots,
      presetIds,
      workdirs,
    };
  });
  return vaults.sort((a, b) => cmp(a.name, b.name) || cmp(a.ns, b.ns));
}

/**
 * 列表的计数。`orphan` 是没人用的库（既没挂进程，也没有槽位和预设）。
 * @param {readonly VaultSummary[]} vaults
 * @returns {{ all: number, mounted: number, orphan: number }}
 */
export function vaultCounts(vaults) {
  const mounted = vaults.filter((v) => v.mounted).length;
  return { all: vaults.length, mounted, orphan: vaults.length - mounted };
}

/** `all` 全要，`mounted` 还有东西用的，`orphan` 没人用的。 @typedef {"all" | "mounted" | "orphan"} VaultFilter */

/**
 * 筛选和搜索。搜索不分大小写，匹配库名、显示名、工作目录和预设 ID；空查询全中。
 * @param {readonly VaultSummary[]} vaults
 * @param {VaultFilter} filter
 * @param {string} query
 * @returns {VaultSummary[]}
 */
export function filterVaults(vaults, filter, query) {
  const q = query.trim().toLowerCase();
  return vaults.filter((v) => {
    if (filter === "mounted" && !v.mounted) return false;
    if (filter === "orphan" && v.mounted) return false;
    if (q === "") return true;
    return [v.ns, v.name, ...v.workdirs, ...v.presetIds].some((s) => s.toLowerCase().includes(q));
  });
}
