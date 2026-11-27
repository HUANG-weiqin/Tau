// D112：预设、项目与记忆库正交。spawn 的 memory 参数、通用预设继承工作目录、声明动作的命名空间回退、self 的文字。
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import type { JsonObject } from "@earendil-works/pi-ai";
import type { Message, PresetSnapshot, PresetTool, Process } from "../../src/kernel/types.ts";
import { loadProcess, saveProcess, tx } from "../../src/store/db.ts";
import { startProcess } from "../../src/store/inputs.ts";
import { envFor, runDeclared, runInStore, spawnId } from "../../src/store/instore.ts";
import type { ReadPreset } from "../../src/store/instore.ts";
import { loadPreset } from "../../src/presets/load.ts";
import { plain, res, textOfResult } from "../plain.ts";
import { fakeMemory, PRESET, tempDb, toolCall } from "./fixtures.ts";
import type { FakeMemory } from "./fixtures.ts";

/** 预设文件里写的东西：`gen` 没写工作目录也没写记忆库，`old` 是老预设（tools 里有 memory），`lib` 挂了别的库。 */
const FILES: Record<string, { workdir?: string; tools: PresetTool[]; memory?: string }> = {
  gen: { tools: ["read"] },
  old: { workdir: "E:/work", tools: ["read", "memory"] },
  lib: { workdir: "E:/work", tools: ["read"], memory: "proj" },
};

interface ReadCall {
  id: string;
  workdir: string | undefined;
  opts: { memory?: string | null; fallbackWorkdir?: string } | undefined;
}

/** 假的读预设：和 `loadPreset` 的规则一样（参数顶掉文件、文件顶掉 fallback，记忆库归一化），记下每次调用。 */
function fakeRead(calls: ReadCall[] = []): ReadPreset {
  return (id: string, workdir?: string, opts?: { memory?: string | null; fallbackWorkdir?: string }) => {
    calls.push({ id, workdir, opts });
    const f = FILES[id];
    if (!f) throw new Error(`找不到预设：${id}`);
    const mem = opts?.memory === undefined ? f.memory : opts.memory === null ? undefined : opts.memory;
    const ns = mem ?? (f.tools.includes("memory") ? id : undefined);
    const tools: PresetTool[] = ns === undefined ? f.tools.filter((t) => t !== "memory") : f.tools.includes("memory") ? f.tools : [...f.tools, "memory"];
    return { ...PRESET, id, workdir: workdir ?? f.workdir ?? opts?.fallbackWorkdir ?? "", tools, ...(ns === undefined ? {} : { memory: ns }) };
  };
}

const PLAIN: PresetSnapshot = { ...PRESET, id: "gen", workdir: "E:/work", tools: ["read"] };
const WITH_LIB: PresetSnapshot = { ...PLAIN, id: "lib", workdir: "E:/work", tools: ["read", "memory"], memory: "proj" };
const OLD: PresetSnapshot = { ...PRESET, id: "old" };

const SEG: Message[] = [{ role: "user", content: "a", timestamp: 0 }];
const tooling = (p: Process): Process => ({ ...p, lastEffect: 1, phase: { tag: "awaitingTool", turn: { steps: 1, queued: [], hops: 0, replyTo: [] } } });

/** 建一个进程，运行中，带记忆库和预设。 */
const proc = (db: DatabaseSync, memory: FakeMemory, id: string, preset: PresetSnapshot): Process => {
  startProcess(db, memory, id, preset, "开始", 0);
  const p = tooling(loadProcess(db, id)!);
  saveProcess(db, p);
  return p;
};

const runTool = (db: DatabaseSync, memory: FakeMemory, p: Process, name: string, args: JsonObject = {}, readPreset?: ReadPreset) =>
  plain(tx(db, () => runInStore(db, memory, p, SEG, toolCall("c", name, args), 10_000, readPreset)));

/** 一次 spawn 的结果：新进程的记录。 */
function spawn(t: TestContext, parent: PresetSnapshot, args: JsonObject, readPreset?: ReadPreset) {
  const db = tempDb(t);
  const memory = fakeMemory();
  const p = proc(db, memory, "p1", parent);
  const calls: ReadCall[] = [];
  const r = runTool(db, memory, p, "spawn", args, readPreset ?? fakeRead(calls));
  assert.equal(r.isError, false, r.text);
  const child = loadProcess(db, spawnId("p1", 1, 0))!;
  return { db, memory, r, child, calls };
}

test("envFor：记忆视图按挂的库取；没有记忆库就是空串", () => {
  const memory = fakeMemory();
  assert.equal(memory.set("proj", "k", { value: "v", brief: "b", now: 0 }, null).ok, true);
  assert.match(envFor(memory, WITH_LIB, 9).memoryView, /k: v/);
  assert.equal(envFor(memory, PLAIN, 9).memoryView, "");
  assert.equal(envFor(memory, { ...OLD, tools: ["read"] }, 9).memoryView, "", "没有 memory 工具也没有库");
});

test("记忆工具用挂的库；没有记忆库的进程按 D64 用预设 ID（声明的动作也不看预设有没开记忆）", (t) => {
  const db = tempDb(t);
  const memory = fakeMemory();
  const r = runTool(db, memory, proc(db, memory, "p1", WITH_LIB), "memory_set", { key: "k", value: "v", brief: "b" });
  assert.equal(r.text, "已写入 k，版本 1。");
  assert.equal(memory.get("proj", "k")?.value, "v");
  assert.equal(memory.get("p1", "k"), null);
  // 没有记忆库的进程照样能声明记忆动作：写到预设 ID 的库。
  const noMem = proc(db, memory, "p2", PLAIN);
  const declared = runDeclared(db, memory, noMem, SEG, res("ok"), [{ name: "memory_set", arguments: { key: "d", value: "v" } }], 0);
  assert.equal(declared.isError, false);
  assert.match(textOfResult(declared), /^ok\n\n\[memory_set\] 已写入 d/);
  assert.equal(memory.get("gen", "d")?.value, "v");
});

test("spawn 传 memory：子进程挂这个库、补上记忆工具；workdir 还是覆写的那个", (t) => {
  const { child, calls } = spawn(t, PLAIN, { preset: "gen", text: "做", workdir: "E:/other", memory: "proj.new" });
  assert.deepEqual([child.preset.memory, child.preset.tools, child.preset.workdir], ["proj.new", ["read", "memory"], "E:/other"]);
  assert.deepEqual(calls, [{ id: "gen", workdir: "E:/other", opts: { fallbackWorkdir: "E:/work", memory: "proj.new" } }]);
});

test("spawn 传空串 memory：卸下记忆，记成 null；不传就没有 memory 这个键", (t) => {
  const off = spawn(t, WITH_LIB, { preset: "lib", text: "做", memory: "" });
  assert.deepEqual(["memory" in off.child.preset, off.child.preset.tools], [false, ["read"]]);
  assert.deepEqual(off.calls[0]?.opts, { fallbackWorkdir: "E:/work", memory: null }, "空串在服务这一层翻成 null");
  const keep = spawn(t, WITH_LIB, { preset: "lib", text: "做" });
  assert.deepEqual([keep.child.preset.memory, keep.calls[0]?.opts], ["proj", { fallbackWorkdir: "E:/work" }]);
});

test("spawn 通用预设不写 workdir：继承父进程的工作目录；父进程也没写就报错，什么都不建", (t) => {
  const inherited = spawn(t, PLAIN, { preset: "gen", text: "做" });
  assert.equal(inherited.child.preset.workdir, "E:/work");
  assert.deepEqual(inherited.calls[0]?.opts, { fallbackWorkdir: "E:/work" });

  const db = tempDb(t);
  const memory = fakeMemory();
  const p = proc(db, memory, "p1", PLAIN);
  const noDir: ReadPreset = () => {
    throw new Error("预设 gen 没有工作目录：请在预设里写 workdir，或在启动时传入 workdir");
  };
  const r = runTool(db, memory, p, "spawn", { preset: "gen", text: "做" }, noDir);
  assert.match(r.text, /^预设 gen 读不出：预设 gen 没有工作目录/);
  assert.equal(r.isError, true);
  assert.equal(loadProcess(db, spawnId("p1", 1, 0)), undefined, "没有建进程");
});

test("self 的文字：第二行带记忆库；兄弟段按记忆库分组，不同预设的兄弟标上预设", (t) => {
  const db = tempDb(t);
  const memory = fakeMemory();
  const me = proc(db, memory, "me", WITH_LIB);
  proc(db, memory, "sib", { ...WITH_LIB, id: "other" });
  proc(db, memory, "elsewhere", { ...PLAIN, workdir: "E:/else" });
  const text = runTool(db, memory, me, "self").text;
  assert.match(text, /^进程：me，预设 lib，记忆 proj，模型 faux\/model-1，已运行/m);
  assert.match(text, /^同一个记忆库（proj）下运行中的其他进程：$/m);
  assert.match(text, /^- sib：预设 other，等工具结果/m);
  assert.doesNotMatch(text, /elsewhere/);
});

test("spawn 端到端：走真的 loadPreset——通用预设继承工作目录、显式 workdir、显式 memory、空串卸下记忆", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "tau-memory-ns-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = (name: string) => {
    const d = path.join(root, name);
    mkdirSync(d);
    return d;
  };
  const work = dir("work"), other = dir("other"), presets = dir("presets"), tools = dir("tools");
  const faux = fauxProvider({ models: [{ id: "m1", contextWindow: 200_000 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const model = `${faux.getModel().provider}/m1`;
  const write = (id: string, lines: string[]): void => writeFileSync(path.join(presets, `${id}.md`), ["---", `model: ${model}`, ...lines, "---", "通用。", ""].join("\n"), "utf8");
  write("gen", ["tools: read"]);
  write("fixed", [`workdir: ${other}`, "tools: read"]);
  const readPreset: ReadPreset = (id, workdir, opts) => loadPreset(presets, id, models, tools, workdir, opts);
  const gen: PresetSnapshot = { ...PLAIN, id: "gen", workdir: work, tools: ["read"] };
  const withLib: PresetSnapshot = { ...gen, tools: ["read", "memory"], memory: "proj.p" };

  // 通用预设不写 workdir：用父进程的工作目录。
  const inherited = spawn(t, gen, { preset: "gen", text: "做" }, readPreset);
  assert.equal(inherited.child.preset.workdir, work);
  // 显式 workdir 顶掉它。
  assert.equal(spawn(t, gen, { preset: "gen", text: "做", workdir: other }, readPreset).child.preset.workdir, other);
  // 预设自己写的 workdir 照用。
  assert.equal(spawn(t, gen, { preset: "fixed", text: "做" }, readPreset).child.preset.workdir, other);
  // 显式 memory：挂库、补上记忆工具。
  const libbed = spawn(t, gen, { preset: "gen", text: "做", memory: "proj.a" }, readPreset).child.preset;
  assert.deepEqual([libbed.memory, libbed.tools], ["proj.a", ["read", "memory"]]);
  // 空串卸下记忆。
  const off = spawn(t, withLib, { preset: "gen", text: "做", memory: "" }, readPreset).child.preset;
  assert.deepEqual(["memory" in off, off.tools], [false, ["read"]]);
  // 首尾空白按 D109 的惯例换掉，并记一句。
  const spaced = spawn(t, gen, { preset: "gen", text: "做", memory: " proj.a " }, readPreset);
  assert.deepEqual([spaced.child.preset.memory, spaced.r.text.includes('参数 memory " proj.a " 当作 proj.a')], ["proj.a", true]);
  // 预设读不出时什么都不建。
  const db = tempDb(t);
  const memory = fakeMemory();
  const bad = runTool(db, memory, proc(db, memory, "p1", gen), "spawn", { preset: "gen", text: "做", workdir: path.join(work, "nope") }, readPreset);
  assert.match(bad.text, /^预设 gen 读不出：预设 gen 的工作目录不存在：/);
  assert.equal(loadProcess(db, spawnId("p1", 1, 0)), undefined);
});

test("self 的文字：同预设一个挂库、一个不挂库时，无记忆的那个写“同一个预设（无记忆）”", (t) => {
  const db = tempDb(t);
  const memory = fakeMemory();
  const me = proc(db, memory, "me", PLAIN);
  proc(db, memory, "sib", PLAIN);
  proc(db, memory, "libbed", { ...PLAIN, workdir: "E:/else", tools: ["read", "memory"], memory: "proj" });
  const text = runTool(db, memory, me, "self").text;
  assert.match(text, /^同一个预设（无记忆）下运行中的其他进程：$/m);
  assert.match(text, /^- sib：等工具结果/m);
  assert.doesNotMatch(text, /libbed/);
});
