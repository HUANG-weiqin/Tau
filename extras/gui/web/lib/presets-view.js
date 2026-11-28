// @ts-check
// 预设页的纯函数：分类、列表、计数、筛选、复制的预填内容。
import { pathKey } from "./state.js";
/** @typedef {import("./derive.js").Entry} ProcEntry */
/** @typedef {import("./derive.js").Project} Project */
/** @typedef {import("./types.js").AgentSlot} AgentSlot */
/** @typedef {import("./types.js").GuiState} GuiState */
/** @typedef {import("./types.js").PresetInfo} PresetInfo */
/** @typedef {import("./models.js").Draft} Draft */

/** 坏掉的（读不出来）、通用预设（没写工作目录）、项目预设。 @typedef {"bad" | "general" | "project"} Category */
/** @typedef {"all" | Category} PresetFilter */

/**
 * 一个预设归哪一类：读不出来的是 `bad`，没写工作目录的是通用预设，其余是项目里的。
 * @param {PresetInfo} p
 * @returns {Category}
 */
export function presetCategory(p) {
  if (!p.ok) return "bad";
  return p.workdir === "" ? "general" : "project";
}

/**
 * 预设页列表里的一行。`name` 是显示名（记过的名字优先），`projectName` 是工作目录那一栏给人看的名字。
 * `procs` 是这个预设开的进程，`slots` 是记着它的长期 Agent 槽位（D112）。
 * @typedef {{
 *   id: string, info: PresetInfo, ok: boolean, category: Category, isChief: boolean, name: string,
 *   projectName: string | null, procs: ProcEntry[], slots: AgentSlot[],
 * }} PresetItem
 */

/** 路径的最后一段。 @param {string} path */
function baseName(path) {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** @param {string} a @param {string} b @returns {number} */
function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** @param {ProcEntry} a @param {ProcEntry} b */
function byStatus(a, b) {
  const rank = (/** @type {ProcEntry} */ e) => (e.status === "error" ? 0 : e.status === "running" ? 1 : 2);
  return rank(a) - rank(b) || cmp(a.id, b.id);
}

/**
 * 预设页列表：每个预设一行，按显示名升序、同名按 ID 升序。不随进程动静跳动，列表稳定。
 * @param {{
 *   presetList: readonly PresetInfo[],
 *   entries: readonly ProcEntry[],
 *   state: Pick<GuiState, "chief" | "names" | "agents">,
 *   projects: readonly Project[],
 * }} o
 * @returns {PresetItem[]}
 */
export function buildPresetItems(o) {
  /** @param {string} workdir */
  const projectNameOf = (workdir) => {
    const key = pathKey(workdir);
    const proj = o.projects.find((p) => p.key === key || pathKey(p.path) === key);
    return proj ? proj.name : baseName(workdir);
  };
  const items = o.presetList.map((p) => /** @type {PresetItem} */ ({
    id: p.id,
    info: p,
    ok: p.ok,
    category: presetCategory(p),
    isChief: p.id === o.state.chief,
    name: p.ok && p.memoryNs !== undefined ? (o.state.names[p.memoryNs] ?? o.state.names[p.id] ?? p.id) : (o.state.names[p.id] ?? p.id),
    projectName: p.ok && p.workdir !== "" ? projectNameOf(p.workdir) : null,
    procs: o.entries.filter((e) => e.preset === p.id).sort(byStatus),
    slots: o.state.agents.filter((a) => a.preset === p.id),
  }));
  return items.sort((a, b) => cmp(a.name, b.name) || cmp(a.id, b.id));
}

/**
 * 计数。`bad` 是读不出来的预设文件，`general` 是通用预设（哪个项目都能用）。
 * @param {readonly PresetItem[]} items
 * @returns {{ all: number, general: number, project: number, bad: number }}
 */
export function presetCounts(items) {
  /** @param {Category} c */
  const n = (c) => items.filter((x) => x.category === c).length;
  return { all: items.length, general: n("general"), project: n("project"), bad: n("bad") };
}

/**
 * 筛选和搜索。搜索不分大小写，匹配 ID、显示名、项目名、模型（坏掉的预设匹配错误原因）、工作目录和记忆库名；空查询全中。
 * @param {readonly PresetItem[]} items
 * @param {PresetFilter} filter
 * @param {string} query
 * @returns {PresetItem[]}
 */
export function filterPresets(items, filter, query) {
  const q = query.trim().toLowerCase();
  return items.filter((x) => {
    if (filter !== "all" && x.category !== filter) return false;
    if (q === "") return true;
    const info = x.info;
    return [x.id, x.name, x.projectName ?? "", info.ok ? info.model : info.error, info.ok ? info.workdir : "", info.ok ? (info.memoryNs ?? "") : ""].some((s) => s.toLowerCase().includes(q));
  });
}

/**
 * 复制预设时预填新建表单的内容。故意去掉 `memory` 工具、清空记忆库名：
 * 复制出来的预设不会和原来撞同一个记忆库（D112）。
 * `suggestId` 是不重名的 ID：先 `-copy`，被占了就 `-copy-2`、`-copy-3`……
 * 不比大小写：Windows 的文件系统不分大小写，`Foo` 和 `foo` 是同一个文件。
 * @param {Extract<PresetInfo, { ok: true }>} orig
 * @param {Iterable<string>} existingIds
 * @returns {Draft & { suggestId: string }}
 */
export function duplicatePresetDraft(orig, existingIds) {
  /** @type {Set<string>} */
  const taken = new Set();
  for (const id of existingIds) taken.add(id.toLowerCase());
  let suggestId = `${orig.id}-copy`;
  for (let n = 2; taken.has(suggestId.toLowerCase()); n++) suggestId = `${orig.id}-copy-${n}`;
  return {
    suggestId,
    model: orig.model,
    thinking: orig.thinking,
    workdir: orig.workdir,
    tools: orig.tools.filter((t) => t !== "memory"),
    memory: "",
    handoff: orig.handoff !== undefined ? String(orig.handoff) : "",
    options: orig.options !== undefined ? JSON.stringify(orig.options) : "",
    context: (orig.context ?? []).join("\n"),
    prompt: orig.prompt ?? "",
  };
}
