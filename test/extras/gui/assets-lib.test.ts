// 调度台的纯函数层：地址栏路由（lib/route.js）、预设页列表（lib/presets-view.js），以及 api.js 的 `memoryNamespaces`。
import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryNamespaces, ApiError } from "../../../extras/gui/web/api.js";
import { buildPresetItems, duplicatePresetDraft, filterPresets, presetCategory, presetCounts } from "../../../extras/gui/web/lib/presets-view.js";
import { ASSET_VIEWS, formatHash, parseHash, TOOL_SECS } from "../../../extras/gui/web/lib/route.js";
import { normalizeState, pathKey } from "../../../extras/gui/web/lib/state.js";

type Self = import("../../../extras/gui/web/lib/types.js").Self;
type PresetInfo = import("../../../extras/gui/web/lib/types.js").PresetInfo;
type GuiState = import("../../../extras/gui/web/lib/types.js").GuiState;
type Entry = import("../../../extras/gui/web/lib/derive.js").Entry;
type Project = import("../../../extras/gui/web/lib/derive.js").Project;

const idle: Self = { id: "x", preset: "p", model: "m/x", phase: { tag: "idle" }, age: 0, segment: 1, segmentAge: null, context: { used: 0, window: 1000 }, messages: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

function entry(o: Partial<Entry> & { id: string }): Entry {
  const base: Entry = { id: o.id, preset: "p", name: o.id, self: { ...idle, id: o.id }, status: "idle", kind: "team", workdir: null, tools: [], memory: false, memoryNs: null, frozen: null, createdAt: 0, segmentStartedAt: null };
  return { ...base, ...o };
}

function preset(id: string, extra: Record<string, unknown> = {}): PresetInfo {
  return { id, ok: true, workdir: "", model: "m/x", tools: [], memory: false, ...extra } as PresetInfo;
}

function state(o: Partial<GuiState> = {}): GuiState {
  return { ...normalizeState({}), ...o };
}

function project(path: string, name: string): Project {
  return { key: pathKey(path), path, name } as Project;
}

// ---------- route：读 # ----------

test("route: 资产页的三种视图，没用的一律当没有", () => {
  assert.deepEqual(ASSET_VIEWS, ["presets", "memories", "tools"]);
  assert.deepEqual(TOOL_SECS, ["installed", "library", "mcp"]);
  assert.deepEqual(parseHash("#view=presets&new=1"), { proc: null, proj: null, view: "presets", id: null, isNew: true, ns: null, sec: null, dlg: null });
  assert.deepEqual(parseHash("#view=presets&id=abc"), { proc: null, proj: null, view: "presets", id: "abc", isNew: false, ns: null, sec: null, dlg: null });
  assert.deepEqual(parseHash("#view=memories&ns=proj"), { proc: null, proj: null, view: "memories", id: null, isNew: false, ns: "proj", sec: null, dlg: null });
  assert.deepEqual(parseHash("#view=tools&sec=mcp"), { proc: null, proj: null, view: "tools", id: null, isNew: false, ns: null, sec: "mcp", dlg: null });
  // 不认识的视图和分段当没有，不猜。
  assert.equal(parseHash("#view=nope").view, null);
  assert.equal(parseHash("#view=tools&sec=nope").sec, null);
  assert.equal(parseHash("").view, null);
  // 空串的 id、ns 当没有；new 只认 "1"。
  assert.equal(parseHash("#view=presets&id=&new=0").id, null);
  assert.equal(parseHash("#view=presets&new=0").isNew, false);
  assert.equal(parseHash("#view=memories&ns=").ns, null);
  // 前导 # 可有可无。
  assert.equal(parseHash("view=memories&ns=a").view, "memories");
});

test("route: 老链接 #dlg=tools、#dlg=newpreset 转成对应的页，#chief 还是总管弹窗", () => {
  const tools = parseHash("#dlg=tools");
  assert.equal(tools.view, "tools");
  assert.equal(tools.dlg, null, "转成页面以后弹窗不再开");
  assert.equal(parseHash("#dlg=tools&sec=mcp").view, "tools");
  // 新预设原来是弹窗，现在是预设页的新建态。
  const np = parseHash("#dlg=newpreset");
  assert.deepEqual(np, { proc: null, proj: null, view: "presets", id: null, isNew: true, ns: null, sec: null, dlg: null });
  assert.equal(parseHash("#dlg=newpreset&new=0").isNew, true, "老链接一律进新建态");
  // 已经有合法 view 时只认 view，dlg 原样留着。
  assert.equal(parseHash("#view=presets&dlg=newpreset").isNew, false);
  assert.equal(parseHash("#view=presets&dlg=newpreset").dlg, "newpreset");
  // 有合法 view 时 dlg 原样留着。
  assert.equal(parseHash("#view=tools&dlg=settings").dlg, "settings");
  assert.equal(parseHash("#dlg=settings").view, null);
  assert.equal(parseHash("#dlg=settings").dlg, "settings");
  assert.equal(parseHash("#chief").dlg, "chief");
  assert.equal(parseHash("#dlg=chief").dlg, "chief");
  assert.equal(parseHash("#chief").view, null);
});

test("route: 进程和项目还是 p、proj", () => {
  const h = parseHash("#p=p1&proj=E%3A%2Fwork");
  assert.equal(h.proc, "p1");
  assert.equal(h.proj, "E:/work");
  assert.equal(parseHash("#proj=E%3A%2Fwork").proc, null);
  assert.equal(parseHash("#p=").proc, null);
});

// ---------- route：写 # ----------

// 和 app.js 的 HASH_DIALOGS 一样：只留还能写进 # 的弹窗。
const HASH_DIALOGS = ["chief", "newproc", "openproj", "projects", "clean", "settings", "memory"];

function fmt(view: Parameters<typeof formatHash>[0]["view"], o: { proc?: string | null; proj?: string | null; dialog?: { name: string; props?: any } | null } = {}): string {
  return formatHash({ route: { proc: o.proc ?? null, proj: o.proj ?? null }, view, dialog: o.dialog ?? null, hashDialogs: HASH_DIALOGS });
}

test("route: 资产页的链接干净，不带进程和项目", () => {
  assert.equal(fmt({ kind: "presets" }), "#view=presets");
  assert.equal(fmt({ kind: "presets", isNew: true }), "#view=presets&new=1");
  assert.equal(fmt({ kind: "presets", id: "研究" }), "#view=presets&id=%E7%A0%94%E7%A9%B6");
  // new 优先于 id：新建时还没选中的预设。
  assert.equal(fmt({ kind: "presets", id: "a", isNew: true }), "#view=presets&new=1");
  assert.equal(fmt({ kind: "presets", id: null, isNew: false }), "#view=presets");
  assert.equal(fmt({ kind: "memories", ns: "proj" }), "#view=memories&ns=proj");
  assert.equal(fmt({ kind: "memories", ns: "" }), "#view=memories");
  assert.equal(fmt({ kind: "tools" }), "#view=tools");
  assert.equal(fmt({ kind: "tools", sec: "mcp" }), "#view=tools&sec=mcp");
  // 进程和项目不写进资产页的链接。
  assert.equal(fmt({ kind: "presets" }, { proc: "p1", proj: "E:/work" }), "#view=presets");
  // 能写 hash 的弹窗照常带上（资产页不开记忆弹窗，ns 走 view 自己的参数）；不能写的不带。
  assert.equal(fmt({ kind: "memories", ns: "a" }, { dialog: { name: "settings" } }), "#view=memories&ns=a&dlg=settings");
  assert.equal(fmt({ kind: "memories" }, { dialog: { name: "chief" } }), "#view=memories&dlg=chief");
  assert.equal(fmt({ kind: "memories", ns: "a" }, { dialog: { name: "memory", props: { ns: "b" } } }), "#view=memories&ns=a&dlg=memory");
  assert.equal(fmt({ kind: "presets" }, { dialog: { name: "confirm" } }), "#view=presets");
});

test("route: 没开资产页时和原来的写法一样", () => {
  assert.equal(fmt(null), "");
  assert.equal(fmt(null, { proc: "p1" }), "#p=p1");
  assert.equal(fmt(null, { proj: "E:/work" }), "#proj=E%3A%2Fwork");
  // p 优先于 proj。
  assert.equal(fmt(null, { proc: "p1", proj: "E:/work" }), "#p=p1");
  assert.equal(fmt(null, { proc: "p1", dialog: { name: "settings" } }), "#p=p1&dlg=settings");
  assert.equal(fmt(null, { proc: "p1", dialog: { name: "confirm" } }), "#p=p1");
  // 记忆弹窗的 ns 写在 hash 里，别的弹窗不看 props。
  assert.equal(fmt(null, { dialog: { name: "memory", props: { ns: "proj" } } }), "#dlg=memory&ns=proj");
  assert.equal(fmt(null, { dialog: { name: "settings", props: { ns: "proj" } } }), "#dlg=settings");
});

test("route: 写出来的 # 读回来是同一份", () => {
  for (const view of [{ kind: "presets", isNew: true }, { kind: "presets", id: "研究" }, { kind: "memories", ns: "proj" }, { kind: "tools", sec: "library" }] as const) {
    const h = parseHash(fmt(view));
    assert.equal(h.view, view.kind);
    assert.equal(h.dlg, null);
  }
  assert.equal(parseHash(fmt({ kind: "presets", id: "研究" })).id, "研究");
  assert.equal(parseHash(fmt({ kind: "tools", sec: "library" })).sec, "library");
  assert.equal(parseHash(fmt(null, { proc: "p1", dialog: { name: "memory", props: { ns: "proj" } } })).ns, "proj");
});

// ---------- presets-view：分类和列表 ----------

test("presets: 分类按读没读出来、有没有工作目录", () => {
  assert.equal(presetCategory(preset("a")), "general");
  assert.equal(presetCategory(preset("a", { workdir: "E:/work" })), "project");
  assert.equal(presetCategory({ id: "a", ok: false, error: "读不出来" }), "bad");
  // 只有空串算通用预设；别的空白算项目预设（写了就是写了）。
  assert.equal(presetCategory(preset("a", { workdir: " " })), "project");
});

test("presets: 列表按显示名和 ID 排，带上进程、槽位、项目名", () => {
  const presets: PresetInfo[] = [
    preset("zeta", { workdir: "E:/work/one", memory: true, memoryNs: "研究" }),
    preset("alpha", { workdir: "E:/work/two" }),
    preset("broken", { ok: false, error: "第 3 行坏了" }),
    preset("chief", { workdir: "E:/work/one" }),
    preset("general"),
  ];
  const s = state({ chief: "chief", names: { 研究: "研究助手", alpha: "甲", broken: "坏的那个" } });
  const items = buildPresetItems({
    presetList: presets,
    entries: [entry({ id: "p2", preset: "alpha", status: "running", workdir: "E:/work/two" }), entry({ id: "p1", preset: "alpha", status: "idle", workdir: "E:/work/two" }), entry({ id: "p9", preset: "zeta", status: "error" })],
    state: s,
    projects: [project("E:/work/one", "一号项目"), project("E:/work/two", "二号项目")],
  });
  // 按显示名升序：chief、general、坏的那个、甲、研究助手（中文按码元）。
  assert.deepEqual(items.map((x) => x.id), ["chief", "general", "broken", "alpha", "zeta"]);
  const byId = new Map(items.map((x) => [x.id, x]));
  // 显示名先看记忆库名，再看预设 ID。
  assert.equal(byId.get("zeta")!.name, "研究助手");
  assert.equal(byId.get("alpha")!.name, "甲");
  assert.equal(byId.get("general")!.name, "general");
  assert.equal(byId.get("general")!.category, "general");
  assert.equal(byId.get("general")!.projectName, null);
  assert.equal(byId.get("broken")!.category, "bad");
  assert.equal(byId.get("broken")!.ok, false);
  assert.equal(byId.get("broken")!.projectName, null);
  // 项目名按路径找项目，找不到取路径最后一段。
  assert.equal(byId.get("zeta")!.projectName, "一号项目");
  assert.equal(byId.get("alpha")!.projectName, "二号项目");
  assert.equal(byId.get("chief")!.projectName, "一号项目");
  // 总管标记。
  assert.equal(byId.get("chief")!.isChief, true);
  assert.equal(byId.get("alpha")!.isChief, false);
  // 引用反查：进程按出错、在跑优先再按 ID；槽位按预设 ID 找。
  assert.deepEqual(byId.get("alpha")!.procs.map((e) => e.id), ["p2", "p1"]);
  assert.deepEqual(byId.get("zeta")!.procs.map((e) => e.id), ["p9"]);
  assert.deepEqual(byId.get("general")!.procs, []);
  const withSlot = buildPresetItems({ presetList: presets, entries: [], state: state({ agents: [{ workdir: "E:/work/one", memory: "研究", preset: "zeta", name: "槽位名" }] }), projects: [] });
  assert.deepEqual(withSlot.find((x) => x.id === "zeta")!.slots.map((a) => a.memory), ["研究"]);
  assert.deepEqual(withSlot.find((x) => x.id === "alpha")!.slots, []);
});

test("presets: 列表稳定，不随进程动静跳动", () => {
  const presets: PresetInfo[] = [preset("b", { workdir: "E:/b" }), preset("a", { workdir: "E:/a" }), preset("c", { workdir: "E:/a" })];
  const quiet = buildPresetItems({ presetList: presets, entries: [], state: state({ names: { c: "同一个名字", b: "同一个名字" } }), projects: [] });
  const busy = buildPresetItems({ presetList: presets, entries: [entry({ id: "p", preset: "a", status: "error" })], state: state({ names: { c: "同一个名字", b: "同一个名字" } }), projects: [] });
  assert.deepEqual(quiet.map((x) => x.id), busy.map((x) => x.id));
  // 同名按 ID 升序。
  assert.deepEqual(quiet.filter((x) => x.name === "同一个名字").map((x) => x.id), ["b", "c"]);
});

test("presets: 计数分四类", () => {
  const items = buildPresetItems({
    presetList: [preset("a"), preset("b", { workdir: "E:/x" }), preset("c", { workdir: "E:/y" }), { id: "d", ok: false, error: "坏了" } as PresetInfo],
    entries: [],
    state: state(),
    projects: [project("E:/x", "x")],
  });
  assert.deepEqual(presetCounts(items), { all: 4, general: 1, project: 2, bad: 1 });
  assert.deepEqual(presetCounts([]), { all: 0, general: 0, project: 0, bad: 0 });
});

test("presets: 四类筛选和搜索：ID、显示名、项目名、模型、错误原因、工作目录、记忆库名", () => {
  const items = buildPresetItems({
    presetList: [
      preset("alpha", { workdir: "E:/work/one", model: "claude/haiku", memory: true, memoryNs: "笔记" }),
      preset("beta", { model: "gpt/x" }),
      { id: "gamma", ok: false, error: "第 2 行不是 key: value" } as PresetInfo,
    ],
    entries: [],
    state: state({ names: { alpha: "整理笔记", beta: "乙" } }),
    projects: [project("E:/work/one", "一号项目")],
  });
  const ids = (fw: Parameters<typeof filterPresets>[1], q = "") => filterPresets(items, fw, q).map((x) => x.id);
  // 按显示名升序：gamma、乙、整理笔记。
  assert.deepEqual(ids("all"), ["gamma", "beta", "alpha"]);
  assert.deepEqual(ids("general"), ["beta"]);
  assert.deepEqual(ids("project"), ["alpha"]);
  assert.deepEqual(ids("bad"), ["gamma"]);
  // 搜索不分大小写，空查询全中，前后空白不算。
  assert.deepEqual(ids("all", "  ALPHA "), ["alpha"]);
  assert.deepEqual(ids("all", "整理"), ["alpha"]);
  assert.deepEqual(ids("all", "一号"), ["alpha"]);
  assert.deepEqual(ids("all", "haiku"), ["alpha"]);
  // 坏掉的预设搜它的错误原因，不搜模型。
  assert.deepEqual(ids("all", "key: value"), ["gamma"]);
  // 工作目录、记忆库名。
  assert.deepEqual(ids("all", "e:/work"), ["alpha"]);
  assert.deepEqual(ids("all", "笔记"), ["alpha"]);
  // 筛选和搜索一起用。
  assert.deepEqual(ids("general", "笔记"), []);
  assert.deepEqual(ids("bad", "haiku"), []);
  assert.deepEqual(ids("bad", ""), ["gamma"]);
});

// ---------- presets-view：复制 ----------

test("presets: 复制时 ID 不重名，不分大小写，去掉 memory 工具和记忆库名", () => {
  const orig = { id: "researcher", ok: true, workdir: "E:/work", model: "claude/x", thinking: "high", tools: ["read", "memory", "bash"], memory: true, memoryNs: "研究", handoff: 80000, options: { temperature: 0.2 }, context: ["AGENTS.md"], prompt: "你是研究员。" } as Extract<PresetInfo, { ok: true }>;
  // 没占：`-copy`。
  const one = duplicatePresetDraft(orig, ["researcher"]);
  assert.equal(one.suggestId, "researcher-copy");
  // 被占了（大小写不同也算）：跳到 -2、-3。
  assert.equal(duplicatePresetDraft(orig, ["researcher", "Researcher-COPY"]).suggestId, "researcher-copy-2");
  assert.equal(duplicatePresetDraft(orig, ["researcher-copy", "researcher-copy-2"]).suggestId, "researcher-copy-3");
  assert.equal(duplicatePresetDraft(orig, new Set(["researcher-copy"])).suggestId, "researcher-copy-2");
  // 预填的内容：工作目录、模型、思考、工具（去掉 memory）、上下文、提示词、选项都留着。
  assert.deepEqual(one.tools, ["read", "bash"]);
  assert.equal(one.memory, "");
  assert.equal(one.model, "claude/x");
  assert.equal(one.thinking, "high");
  assert.equal(one.workdir, "E:/work");
  assert.equal(one.handoff, "80000");
  assert.equal(one.options, JSON.stringify({ temperature: 0.2 }));
  assert.equal(one.context, "AGENTS.md");
  assert.equal(one.prompt, "你是研究员。");
  // 没写的几项是空串，不是 "undefined"。
  const bare = duplicatePresetDraft({ id: "g", ok: true, workdir: "", model: "m/x", tools: [], memory: false } as Extract<PresetInfo, { ok: true }>, []);
  assert.equal(bare.handoff, "");
  assert.equal(bare.options, "");
  assert.equal(bare.context, "");
  assert.equal(bare.memory, "");
  assert.deepEqual(bare.tools, []);
  assert.equal(bare.thinking, undefined);
  // 复制出的草稿能直接过新建表单。
  assert.equal(bare.suggestId, "g-copy");
});

// ---------- api：记忆库名 ----------

/** 换掉全局 fetch：回这几行，记下请求的正文。 */
function mockFetch(lines: unknown[]): { restore: () => void; bodies: unknown[] } {
  const real = globalThis.fetch;
  const bodies: unknown[] = [];
  globalThis.fetch = (async (_url: any, init: any) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response(lines.map((l) => JSON.stringify(l)).join("\n") + "\n", { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { restore: () => (globalThis.fetch = real), bodies };
}

test("api: 记忆库名读 namespaces 那一行，拿到就断开", async () => {
  const m = mockFetch([{ type: "namespaces", ns: ["proj", "研究"] }]);
  try {
    assert.deepEqual(await memoryNamespaces(), ["proj", "研究"]);
    assert.deepEqual(m.bodies, [{ op: "memory" }]);
  } finally {
    m.restore();
  }
});

test("api: 服务回 error 就抛它的原因", async () => {
  const m = mockFetch([{ type: "error", message: "服务没开" }]);
  try {
    await assert.rejects(memoryNamespaces(), (e: unknown) => e instanceof ApiError && /服务没开/.test(e.message));
  } finally {
    m.restore();
  }
});

test("api: 没有 namespaces 那一行就报错，不静默给空表", async () => {
  const m = mockFetch([{ type: "ps", processes: [] }]);
  try {
    await assert.rejects(memoryNamespaces(), /服务没有回记忆库列表/);
  } finally {
    m.restore();
  }
});
