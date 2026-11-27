import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { buildPreset, loadPreset, presetFields } from "../../src/presets/load.ts";

const faux = fauxProvider({ models: [{ id: "m1", contextWindow: 123456 }, { id: "org/m2", contextWindow: 777 }] });
const models = createModels();
models.setProvider(faux.provider);
const model = faux.getModel(); // faux/m1
const modelStr = `${model.provider}/${model.id}`;

let root = "";
let work = "";
let toolsRoot = "";

before(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "tau-presets-"));
  work = path.join(root, "work");
  mkdirSync(work);
  toolsRoot = path.join(root, "tools");
  mkdirSync(toolsRoot);
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(id: string, text: string): string {
  writeFileSync(path.join(root, `${id}.md`), text, "utf8");
  return root;
}

function front(lines: string[], body: string[] = ["你是测试。"], eol = "\n"): string {
  return ["---", ...lines, "---", ...body].join(eol);
}

function valid(extra: string[] = [], eol = "\n"): string {
  return front([`workdir: ${work}`, `model: ${modelStr}`, "tools: read, bash", ...extra], ["你是测试。", "第二行"], eol);
}

test("valid preset with LF line endings", () => {
  const dir = write("lf", valid());
  assert.deepEqual(loadPreset(dir, "lf", models, toolsRoot), {
    id: "lf",
    workdir: work,
    model: modelStr,
    tools: ["read", "bash"],
    toolDefs: [],
    prompt: "你是测试。\n第二行",
    contextWindow: 123456,
    input: ["text", "image"],
  });
});

test("valid preset with CRLF line endings", () => {
  const dir = write("crlf", valid([], "\r\n"));
  assert.deepEqual(loadPreset(dir, "crlf", models, toolsRoot), {
    id: "crlf",
    workdir: work,
    model: modelStr,
    tools: ["read", "bash"],
    toolDefs: [],
    prompt: "你是测试。\n第二行",
    contextWindow: 123456,
    input: ["text", "image"],
  });
});

test("workdir value containing a colon is kept whole", () => {
  assert.ok(work.includes(":"), "temp path should contain a drive colon on Windows");
  const dir = write("colon", valid());
  assert.equal(loadPreset(dir, "colon", models, toolsRoot).workdir, work);
});

test("model id may contain a slash", () => {
  const m2 = faux.getModel("org/m2");
  assert.ok(m2);
  const dir = write("slash", front([`workdir: ${work}`, "model: faux/org/m2", "tools:"]));
  const snap = loadPreset(dir, "slash", models, toolsRoot);
  assert.equal(snap.model, "faux/org/m2");
  assert.equal(snap.contextWindow, 777);
});

test("empty tools means no tools; empty prompt allowed", () => {
  const dir = write("notools", front([`workdir: ${work}`, `model: ${modelStr}`, "tools:"], []));
  const snap = loadPreset(dir, "notools", models, toolsRoot);
  assert.deepEqual(snap.tools, []);
  assert.equal(snap.prompt, "");
});

test("duplicate tools are removed, first-seen order kept", () => {
  const dir = write("dup", front([`workdir: ${work}`, `model: ${modelStr}`, "tools: read, bash, read, memory, bash"]));
  assert.deepEqual(loadPreset(dir, "dup", models, toolsRoot).tools, ["read", "bash", "memory"]);
});

test("unknown key is an error", () => {
  const dir = write("unk", valid(["color: red"]));
  assert.throws(() => loadPreset(dir, "unk", models, toolsRoot), /color/);
});

test("duplicate key is an error", () => {
  const dir = write("dupkey", valid([`workdir: ${work}`]));
  assert.throws(() => loadPreset(dir, "dupkey", models, toolsRoot), /workdir/);
});

for (const key of ["model", "tools"]) {
  test(`missing key ${key} is an error`, () => {
    const all: Record<string, string> = { workdir: `workdir: ${work}`, model: `model: ${modelStr}`, tools: "tools: read" };
    const lines = Object.entries(all).filter(([k]) => k !== key).map(([, v]) => v);
    const dir = write(`miss-${key}`, front(lines));
    assert.throws(() => loadPreset(dir, `miss-${key}`, models, toolsRoot), new RegExp(`缺少字段：${key}`));
  });
}

test("bad tool name is an error", () => {
  const dir = write("badtool", front([`workdir: ${work}`, `model: ${modelStr}`, "tools: read, sudo"]));
  assert.throws(() => loadPreset(dir, "badtool", models, toolsRoot), /sudo/);
});

test("model without a slash is an error", () => {
  const dir = write("noslash", front([`workdir: ${work}`, "model: m1", "tools:"]));
  assert.throws(() => loadPreset(dir, "noslash", models, toolsRoot), /<provider>\/<model-id>/);
});

test("model not in catalog is an error", () => {
  const dir = write("nomodel", front([`workdir: ${work}`, "model: faux/nope", "tools:"]));
  assert.throws(() => loadPreset(dir, "nomodel", models, toolsRoot), /模型目录里没有 faux\/nope/);
});

test("missing workdir directory is an error", () => {
  const dir = write("nodir", front([`workdir: ${path.join(work, "nope")}`, `model: ${modelStr}`, "tools:"]));
  assert.throws(() => loadPreset(dir, "nodir", models, toolsRoot), /工作目录不存在/);
});

test("workdir 参数顶掉文件里的那个：别的字段照旧", () => {
  const dir = write("over", valid(["context: AGENTS.md"]));
  const other = path.join(root, "over-work");
  mkdirSync(other);
  const base = loadPreset(dir, "over", models, toolsRoot);
  assert.deepEqual(loadPreset(dir, "over", models, toolsRoot, other), { ...base, workdir: other });
});

test("workdir 参数自己也要过同样的检查：不存在、相对路径、空串", () => {
  const dir = write("over-bad", valid());
  assert.throws(() => loadPreset(dir, "over-bad", models, toolsRoot, path.join(work, "nope")), /工作目录不存在/);
  assert.throws(() => loadPreset(dir, "over-bad", models, toolsRoot, "relative/dir"), /工作目录必须是绝对路径/);
  assert.throws(() => loadPreset(dir, "over-bad", models, toolsRoot, ""), /工作目录必须是绝对路径/);
});

test("给了 workdir 就不再看文件里的那个：文件里的指向不存在的目录也能读出", () => {
  const dir = write("over-gone", front([`workdir: ${path.join(work, "nope")}`, `model: ${modelStr}`, "tools: read"]));
  assert.throws(() => loadPreset(dir, "over-gone", models, toolsRoot), /工作目录不存在/);
  assert.equal(loadPreset(dir, "over-gone", models, toolsRoot, work).workdir, work);
});

test("missing file is an error naming the preset", () => {
  assert.throws(() => loadPreset(root, "ghost", models, toolsRoot), /ghost/);
});

test("id must match the file name exactly (case variants rejected)", () => {
  write("assistant", valid());
  assert.equal(loadPreset(root, "assistant", models, toolsRoot).id, "assistant");
  assert.throws(() => loadPreset(root, "Assistant", models, toolsRoot), /找不到预设：Assistant。现有的预设：(.*、)?assistant(、|$)/, "找不到时列出现有的预设，大小写仍须相同（D109）");
});

test("目录里没有预设文件时，找不到的话不带列表", () => {
  const empty = mkdtempSync(path.join(os.tmpdir(), "tau-presets-empty-"));
  try {
    assert.throws(() => loadPreset(empty, "ghost", models, toolsRoot), (e: Error) => e.message === "找不到预设：ghost");
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

for (const [name, line] of [
  ["empty", "workdir:"],
  ["dot", "workdir: ."],
  ["relative", "workdir: relative/dir"],
  ["drive-less slash", "workdir: /foo"],
  ["drive-less backslash", "workdir: \\foo"],
] as const) {
  test(`workdir that is ${name} must be absolute`, () => {
    const id = `rel-${name.replaceAll(" ", "-")}`;
    const dir = write(id, front([line, `model: ${modelStr}`, "tools:"]));
    assert.throws(() => loadPreset(dir, id, models, toolsRoot), /工作目录必须是绝对路径/);
  });
}

test("UTF-8 BOM is ignored", () => {
  const body = Buffer.from(valid(), "utf8");
  writeFileSync(path.join(root, "bom.md"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]));
  writeFileSync(path.join(root, "nobom.md"), body);
  const withBom = loadPreset(root, "bom", models, toolsRoot);
  const without = loadPreset(root, "nobom", models, toolsRoot);
  assert.deepEqual({ ...withBom, id: "" }, { ...without, id: "" });
  assert.equal(withBom.id, "bom");
});

test("bad preset ids are rejected", () => {
  // 空白和控制字符也拒绝：ID 会进信头、`self` 的文字和路径。
  for (const id of ["../x", "a/b", "a\\b", "a:b", "", "a b", " a", "a ", "a\tb", "a\nb", "a\u0001b", "a\u007fb"]) {
    assert.throws(() => loadPreset(root, id, models, toolsRoot), /预设 ID 不合法/, id);
  }
});

test("missing opening --- is an error", () => {
  const dir = write("noopen", `workdir: ${work}\nmodel: ${modelStr}\ntools:\n---\n正文`);
  assert.throws(() => loadPreset(dir, "noopen", models, toolsRoot), /开头的 ---/);
});

test("missing closing --- is an error", () => {
  const dir = write("noclose", `---\nworkdir: ${work}\nmodel: ${modelStr}\ntools:\n正文`);
  assert.throws(() => loadPreset(dir, "noclose", models, toolsRoot), /结束的 ---/);
});

test("thinking is optional: absent means the snapshot has no thinking key", () => {
  const snap = loadPreset(write("nothink", valid()), "nothink", models, toolsRoot);
  assert.equal("thinking" in snap, false);
});

for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
  test(`thinking ${level} is frozen into the snapshot`, () => {
    const snap = loadPreset(write(`think-${level}`, valid([`thinking: ${level}`])), `think-${level}`, models, toolsRoot);
    assert.equal(snap.thinking, level);
  });
}

for (const bad of ["", "off", "none", "High", "ultra"]) {
  test(`thinking "${bad}" is an error that names the allowed values`, () => {
    const id = `badthink-${bad || "empty"}`;
    assert.throws(() => loadPreset(write(id, valid([`thinking: ${bad}`])), id, models, toolsRoot), /thinking.*minimal, low, medium, high, xhigh, max/);
  });
}

test("duplicate thinking is an error", () => {
  assert.throws(() => loadPreset(write("dupthink", valid(["thinking: low", "thinking: high"])), "dupthink", models, toolsRoot), /thinking/);
});

test("handoff is optional: absent means the snapshot has no handoff key", () => {
  const snap = loadPreset(write("nohandoff", valid()), "nohandoff", models, toolsRoot);
  assert.equal("handoff" in snap, false);
});

test("handoff is frozen into the snapshot as a number", () => {
  const snap = loadPreset(write("handoff-ok", valid(["handoff: 50000"])), "handoff-ok", models, toolsRoot);
  assert.equal(snap.handoff, 50000);
  // 比算出的阈值大也照样冻结：取较小的是阈值函数的事。
  assert.equal(loadPreset(write("handoff-big", valid(["handoff: 99999999"])), "handoff-big", models, toolsRoot).handoff, 99999999);
});

for (const bad of ["", "0", "-1", "1.5", "abc", "1e3", "1_000", "0x10", "+5", "007", "99999999999999999"]) {
  test(`handoff "${bad}" is an error`, () => {
    const id = `badhandoff-${bad || "empty"}`;
    assert.throws(() => loadPreset(write(id, valid([`handoff: ${bad}`])), id, models, toolsRoot), /handoff 必须是正整数/);
  });
}

test("duplicate handoff is an error", () => {
  assert.throws(() => loadPreset(write("duphandoff", valid(["handoff: 1000", "handoff: 2000"])), "duphandoff", models, toolsRoot), /handoff/);
});

test("agents is a known tool, kept in order", () => {
  const dir = write("agents", front([`workdir: ${work}`, `model: ${modelStr}`, "tools: read, agents, memory"]));
  assert.deepEqual(loadPreset(dir, "agents", models, toolsRoot).tools, ["read", "agents", "memory"]);
});

// 工具定义（设计稿 5.5）：预设的 tools 里不是内置工具的名字，都按工具定义读，冻结进快照的 toolDefs。

function putDef(name: string, extra: object = {}): void {
  writeFileSync(path.join(toolsRoot, `${name}.json`), JSON.stringify({ description: `工具 ${name}`, parameters: { type: "object" }, command: `echo ${name}`, ...extra }), "utf8");
}

test("tools 里的工具定义名读进 toolDefs，按写的顺序，和内置工具混写、去重", () => {
  putDef("zeta");
  putDef("alpha", { timeout: 5, output: "content" });
  const dir = write("defs", front([`workdir: ${work}`, `model: ${modelStr}`, "tools: zeta, read, alpha, memory, zeta"]));
  const snap = loadPreset(dir, "defs", models, toolsRoot);
  assert.deepEqual(snap.tools, ["read", "memory"], "内置工具不含工具定义的名字");
  assert.deepEqual(snap.toolDefs.map((d) => [d.name, d.timeout, d.output]), [["zeta", 120, "text"], ["alpha", 5, "content"]]);
});

test("没用工具定义时 toolDefs 是空数组；工具定义目录不存在也不要紧", () => {
  const dir = write("nodefs", valid());
  assert.deepEqual(loadPreset(dir, "nodefs", models, toolsRoot).toolDefs, []);
  assert.deepEqual(loadPreset(dir, "nodefs", models, path.join(root, "no-such-tools")).toolDefs, []);
});

test("工具定义读不出、格式不对、重名、超过大小上限：读预设失败", () => {
  putDef("badfmt", { extra: 1 });
  putDef("fat", { description: "字".repeat(6000) });
  const cases: [string, RegExp][] = [
    ["ghost", /找不到工具定义：ghost/],
    ["badfmt", /未知字段：extra/],
    ["self", /重名/],
    ["fat", /上限 16384 字节/],
    ["bad name", /工具名不合法/],
  ];
  for (const [tool, message] of cases) {
    const id = `def-${tool.replace(" ", "-")}`;
    const dir = write(id, front([`workdir: ${work}`, `model: ${modelStr}`, `tools: read, ${tool}`]));
    assert.throws(() => loadPreset(dir, id, models, toolsRoot), message, tool);
  }
});

test("一个预设用到的定义加起来超过 64 KiB：读预设失败", () => {
  for (const n of ["m1", "m2", "m3", "m4", "m5"]) putDef(n, { description: "a".repeat(15_000) });
  const dir = write("many", front([`workdir: ${work}`, `model: ${modelStr}`, "tools: m1, m2, m3, m4, m5"]));
  assert.throws(() => loadPreset(dir, "many", models, toolsRoot), /共 \d+ 字节，上限 65536 字节/);
  const three = write("three", front([`workdir: ${work}`, `model: ${modelStr}`, "tools: m1, m2, m3"]));
  assert.equal(loadPreset(three, "three", models, toolsRoot).toolDefs.length, 3);
});

// options（D64 第 11 组）

function opts(id: string, json: string): ReturnType<typeof loadPreset> {
  return loadPreset(write(id, valid([`options: ${json}`])), id, models, toolsRoot);
}

test("options 没写：快照没有这个键；{} 等于不写", () => {
  assert.equal("options" in loadPreset(write("noopt", valid()), "noopt", models, toolsRoot), false);
  assert.equal("options" in opts("emptyopt", "{}"), false);
});

const GOOD: [string, unknown][] = [
  ["temperature", 0.7],
  ["temperature", 0],
  ["cacheRetention", "none"],
  ["cacheRetention", "short"],
  ["cacheRetention", "long"],
  ["transport", "sse"],
  ["transport", "websocket"],
  ["transport", "websocket-cached"],
  ["transport", "auto"],
  ["timeoutMs", 30000],
  ["websocketConnectTimeoutMs", 5000],
  ["maxRetryDelayMs", 0],
  ["maxRetryDelayMs", 1000],
  ["metadata", { user_id: "u" }],
  ["thinkingBudgets", { low: 1000, high: 8000 }],
  ["samplingParams", { top_p: 0.9, service_tier: "priority" }],
];
for (const [key, value] of GOOD) {
  test(`options ${key} = ${JSON.stringify(value)} 冻结进快照`, () => {
    const snap = opts(`good-${key}`, JSON.stringify({ [key]: value }));
    assert.deepEqual(snap.options, { [key]: value });
  });
}

const BAD: [string, unknown][] = [
  ["temperature", "hot"],
  ["temperature", null],
  ["cacheRetention", "forever"],
  ["cacheRetention", 1],
  ["transport", "grpc"],
  ["timeoutMs", 0],
  ["timeoutMs", 1.5],
  ["timeoutMs", "5"],
  ["websocketConnectTimeoutMs", -1],
  ["maxRetryDelayMs", -1],
  ["maxRetryDelayMs", 0.5],
  ["metadata", []],
  ["metadata", "x"],
  ["metadata", null],
  ["thinkingBudgets", { xhigh: 1000 }],
  ["thinkingBudgets", { low: 0 }],
  ["thinkingBudgets", { low: "1" }],
  ["thinkingBudgets", []],
  ["samplingParams", []],
  ["samplingParams", "x"],
];
for (const [key, value] of BAD) {
  test(`options ${key} = ${JSON.stringify(value)} 被拒绝并报键名`, () => {
    assert.throws(() => opts(`bad-${key}`, JSON.stringify({ [key]: value })), new RegExp(`options.*${key}`));
  });
}

const REJECT: [string, string][] = [
  ["signal", "内核管"],
  ["sessionId", "内核管"],
  ["maxTokens", "内核管"],
  ["maxRetries", "内核管"],
  ["reasoning", "内核管"],
  ["toolChoice", "一轮的语义"],
  ["deferred", "一轮的语义"],
  ["apiKey", "凭据"],
  ["headers", "凭据"],
  ["env", "凭据"],
  ["fetch", "函数"],
  ["onPayload", "函数"],
  ["onResponse", "函数"],
  ["onProviderStreamEvent", "函数"],
  ["serviceTier", "不转发"],
  ["unknownKey", "不转发"],
];
for (const [key, why] of REJECT) {
  test(`options ${key} 被拒绝：报键名和类别 ${why}`, () => {
    assert.throws(() => opts(`rej-${key}`, JSON.stringify({ [key]: 1 })), new RegExp(`options.*${key}.*${why}`));
  });
}

const SAMPLING_RESERVED = ["model", "messages", "input", "instructions", "system", "tools", "tool_choice", "stream", "stream_options", "n", "max_tokens", "max_completion_tokens", "max_output_tokens", "previous_response_id", "store", "prompt_cache_key", "reasoning", "reasoning_effort", "thinking"];
for (const k of SAMPLING_RESERVED) {
  test(`options.samplingParams 不许有保留键 ${k}`, () => {
    assert.throws(() => opts(`sp-${k}`, JSON.stringify({ samplingParams: { [k]: 1 } })), new RegExp(`samplingParams.*${k}`));
  });
}

test("options 不是一个 JSON 对象就报错", () => {
  for (const [i, bad] of ["[]", "null", "3", '"x"', "{oops", ""].entries()) {
    assert.throws(() => opts(`notobj${i}`, bad), /options/);
  }
});

test("options 超过 4096 字节报错；刚好 4096 字节可以", () => {
  const over = JSON.stringify({ metadata: { v: "x".repeat(4100) } });
  assert.throws(() => opts("big", over), /options.*4096/);
  const fill = (n: number) => JSON.stringify({ metadata: { v: "x".repeat(n) } });
  const exact = fill(4096 - Buffer.byteLength(fill(0)));
  assert.equal(Buffer.byteLength(exact), 4096);
  assert.ok(opts("exact", exact).options);
  assert.throws(() => opts("exact1", fill(4096 - Buffer.byteLength(fill(0)) + 1)), /4096/);
  // 按字节算，不按字符：多字节字符。
  assert.throws(() => opts("big-cjk", JSON.stringify({ metadata: { v: "中".repeat(1400) } })), /4096/);
});

test("duplicate options 报错", () => {
  assert.throws(() => loadPreset(write("dupopt", valid(["options: {}", "options: {}"])), "dupopt", models, toolsRoot), /options/);
});

// D112：预设、项目与记忆库正交。workdir 和 memory 都可以不写，由 start、spawn、fork 给。

/** 通用预设：不写 workdir，也不写 memory。`lines` 里可以再补。 */
function generic(id: string, lines: string[] = ["tools: read"]): string {
  return write(id, front([`model: ${modelStr}`, ...lines]));
}

test("通用预设：没有 workdir 时默认报错；allowNoWorkdir 得空串；给了 workdir 就当临时进程", () => {
  const dir = generic("gen");
  assert.throws(() => loadPreset(dir, "gen", models, toolsRoot), /^Error: 预设 gen 没有工作目录：请在预设里写 workdir，或在启动时传入 workdir$/);
  const checked = loadPreset(dir, "gen", models, toolsRoot, undefined, { allowNoWorkdir: true });
  assert.deepEqual([checked.workdir, checked.tools, "memory" in checked], ["", ["read"], false]);
  const started = loadPreset(dir, "gen", models, toolsRoot, work);
  assert.deepEqual([started.workdir, "memory" in started], [work, false]);
});

test("通用预设：fallbackWorkdir 是文件里没写这一行时才用的默认值；文件写了就听文件的", () => {
  const dir = generic("gen-fb");
  assert.equal(loadPreset(dir, "gen-fb", models, toolsRoot, undefined, { fallbackWorkdir: work }).workdir, work);
  write("gen-own", front([`workdir: ${work}`, `model: ${modelStr}`, "tools: read"]));
  const other = path.join(root, "gen-own-work");
  mkdirSync(other);
  assert.equal(loadPreset(root, "gen-own", models, toolsRoot, undefined, { fallbackWorkdir: other }).workdir, work);
  // 显式写的空行是空串，不拿 fallback 顶：它要过“必须是绝对路径”的检查。
  write("gen-empty", front([`workdir:`, `model: ${modelStr}`, "tools: read"]));
  assert.throws(() => loadPreset(root, "gen-empty", models, toolsRoot, undefined, { fallbackWorkdir: work }), /工作目录必须是绝对路径：。要写盘符路径/);
});

test("memory：不写就没有记忆库和 memory 工具；写了就挂这个库，工具自动补上", () => {
  const dir = generic("mem-none");
  assert.equal("memory" in loadPreset(dir, "mem-none", models, toolsRoot, work), false);
  write("mem-lib", front([`workdir: ${work}`, `model: ${modelStr}`, "tools: read", "memory: proj.x"]));
  const s = loadPreset(root, "mem-lib", models, toolsRoot);
  assert.deepEqual([s.memory, s.tools], ["proj.x", ["read", "memory"]]);
  // 工具里写了 memory 也只是一个工具：库还是 memory 行的。
  write("mem-lib2", front([`workdir: ${work}`, `model: ${modelStr}`, "tools: memory, read", "memory: proj.x"]));
  assert.deepEqual([loadPreset(root, "mem-lib2", models, toolsRoot).memory, loadPreset(root, "mem-lib2", models, toolsRoot).tools], ["proj.x", ["memory", "read"]]);
});

test("memory：空行、不合法（斜杠、冒号、..）都报预设 ID 不合法", () => {
  for (const bad of ["", "a/b", "a\\b", "a:b", "..", "x/../y"]) {
    const id = `membad-${bad === "" ? "empty" : bad.replace(/[^a-z0-9]/g, "")}`;
    write(id, front([`workdir: ${work}`, `model: ${modelStr}`, "tools: read", `memory: ${bad}`]));
    assert.throws(() => loadPreset(root, id, models, toolsRoot), /预设 ID 不合法/, bad);
  }
});

test("旧预设（tools 含 memory）：默认记忆库是预设 ID；opts.memory 可以换库，null 卸下记忆", () => {
  const id = "old-mem";
  write(id, front([`workdir: ${work}`, `model: ${modelStr}`, "tools: read, memory"]));
  const plain = loadPreset(root, id, models, toolsRoot);
  assert.deepEqual([plain.memory, plain.tools], [id, ["read", "memory"]]);
  const moved = loadPreset(root, id, models, toolsRoot, undefined, { memory: "proj.b" });
  assert.deepEqual([moved.memory, moved.tools], ["proj.b", ["read", "memory"]]);
  const off = loadPreset(root, id, models, toolsRoot, undefined, { memory: null });
  assert.deepEqual(["memory" in off, off.tools], [false, ["read"]]);
  // 没开 memory 工具的预设也能挂库：工具跟着补上。
  const on = loadPreset(root, id, models, toolsRoot, undefined, { memory: "proj.c" });
  assert.deepEqual([on.memory, on.tools], ["proj.c", ["read", "memory"]]);
});

test("memory 覆写的值也要过检查；workdir 和 memory 一起给时都用覆写值", () => {
  const id = "mem-over";
  write(id, front([`workdir: ${work}`, `model: ${modelStr}`, "tools: read"]));
  assert.throws(() => loadPreset(root, id, models, toolsRoot, undefined, { memory: "a/b" }), /预设 ID 不合法：a\/b/);
  const other = path.join(root, "mem-over-work");
  mkdirSync(other);
  const s = loadPreset(root, id, models, toolsRoot, other, { memory: "proj.d" });
  assert.deepEqual([s.workdir, s.memory, s.tools], [other, "proj.d", ["read", "memory"]]);
});

test("presetFields：没工作目录时不写 workdir；有记忆库写 memory，没有就不写", () => {
  write("pf-gen", front([`model: ${modelStr}`, "tools: read"]));
  const gen = loadPreset(root, "pf-gen", models, toolsRoot, work);
  const bare = presetFields(gen);
  assert.deepEqual(Object.keys(bare).sort(), ["model", "prompt", "tools", "workdir"]);
  assert.deepEqual(buildPreset("pf-gen", bare, models, toolsRoot, { allowNoWorkdir: true }), gen);
  write("pf-mem", front([`workdir: ${work}`, `model: ${modelStr}`, "tools: read", "memory: proj.e"]));
  const withLib = loadPreset(root, "pf-mem", models, toolsRoot);
  assert.equal(presetFields(withLib).memory, "proj.e");
  assert.deepEqual(buildPreset("pf-mem", presetFields(withLib), models, toolsRoot), withLib);
  assert.equal("memory" in presetFields(loadPreset(root, "pf-gen", models, toolsRoot, work)), false);
});
