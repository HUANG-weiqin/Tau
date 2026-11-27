// D112：预设、项目与记忆库正交。快照里的记忆库命名空间是 `memory`；没这个键的旧快照靠 memory 工具回退到预设 ID。
import { test } from "node:test";
import assert from "node:assert/strict";
import { start } from "../../src/kernel/decide.ts";
import { limits } from "../../src/kernel/derive.ts";
import { observe } from "../../src/kernel/observe.ts";
import { pendingFields, sameStructure } from "../../src/kernel/snapshot.ts";
import { memoryNs, toolsFor } from "../../src/kernel/tools.ts";
import type { Phase, PresetSnapshot, Process } from "../../src/kernel/types.ts";
import { env, preset } from "./helpers.ts";

type Tools = Parameters<typeof toolsFor>[0];
const names = (p: Tools): string[] => toolsFor(p).map((t) => t.name);
const memoryTools = (p: Tools): string[] => names(p).filter((n) => n.startsWith("memory_"));

test("memoryNs：写了 memory 就用它，不看工具列；没写时开了 memory 工具的老快照按预设 ID；空串和都没有就没有记忆库", () => {
  assert.equal(memoryNs({ id: "a", tools: ["read", "memory"], memory: "proj.x" }), "proj.x");
  assert.equal(memoryNs({ id: "a", tools: [], memory: "proj.x" }), "proj.x");
  assert.equal(memoryNs({ id: "a", tools: ["read", "memory"] }), "a");
  assert.equal(memoryNs({ id: "a", tools: ["read"] }), undefined);
  assert.equal(memoryNs({ id: "a", tools: [] }), undefined);
  assert.equal(memoryNs({ id: "a", tools: ["read", "memory"], memory: "" }), undefined, "空串等于没有库");
  assert.equal(memoryNs({ id: "a", tools: ["read"], memory: "" }), undefined);
});

test("toolsFor：挂了记忆库就有 memory_* 工具，没挂就没有；老快照靠工具列", () => {
  const all = ["memory_get", "memory_set", "memory_edit", "memory_delete"];
  assert.deepEqual(memoryTools({ tools: ["read"], toolDefs: [], memory: "x" }), all);
  assert.deepEqual(memoryTools({ tools: ["read"], toolDefs: [], memory: "" }), [], "空串和 memoryNs 一样不算挂库");
  assert.deepEqual(memoryTools({ tools: [], toolDefs: [] }), []);
  assert.deepEqual(memoryTools({ tools: ["read", "memory"], toolDefs: [] }), all, "老快照：工具列说了算");
  assert.deepEqual(names({ tools: ["read"], toolDefs: [], memory: "x" }), ["read", ...all, "self", "handoff"]);
  assert.deepEqual(names({ tools: [], toolDefs: [] }), ["self", "handoff"]);
});

test("limits.memoryMax：挂了记忆库就按记忆视图的上界算，没挂是 0；老快照靠工具列也算挂了", () => {
  assert.ok(limits(preset({ tools: ["read"], memory: "x" })).memoryMax > 0);
  assert.equal(limits(preset({ tools: ["read"] })).memoryMax, 0);
  assert.ok(limits(preset({ tools: ["read", "memory"] })).memoryMax > 0);
});

test("换记忆库是结构性字段：pending.fields 里叫 memory，排在 workdir 和 context 之间", () => {
  const base = preset({ tools: ["read"] });
  assert.deepEqual(pendingFields(base, { ...base, memory: "x" }), ["memory"]);
  assert.deepEqual(pendingFields({ ...base, memory: "x" }, base), ["memory"]);
  const next: PresetSnapshot = { ...base, memory: "y", workdir: "E:/z", context: ["a.md"] };
  assert.deepEqual(pendingFields({ ...base, memory: "x" }, next), ["workdir", "memory", "context"]);
  assert.deepEqual(pendingFields({ ...base, memory: "x", thinking: "high", options: { temperature: 1 } }, { ...base, memory: "y" }), ["memory"]);
});

test("旧快照（tools 含 memory、没有 memory 键）和写了 memory 键的快照结构等价：不看键的有无，看命名空间", () => {
  const legacy = preset({ id: "p", tools: ["read", "memory"] });
  assert.equal("memory" in legacy, false);
  const explicit: PresetSnapshot = { ...legacy, memory: "p" };
  assert.deepEqual(pendingFields(legacy, explicit), []);
  assert.equal(sameStructure(legacy, explicit), true);
  assert.deepEqual(pendingFields(legacy, { ...explicit, memory: "other" }), ["memory"]);
  // 去掉 memory 工具就是卸下记忆库：工具和记忆库都算变了。
  assert.deepEqual(pendingFields(legacy, { ...legacy, tools: ["read"] }), ["tools", "memory"]);
  assert.deepEqual(pendingFields(legacy, { ...legacy, tools: ["read", "memory"] }), []);
  // 挂了库但工具列里没有 memory 的快照（不是 loadPreset 造的）也按命名空间比。
  const bare: PresetSnapshot = { ...legacy, tools: ["read"], memory: "p" };
  assert.deepEqual(pendingFields(legacy, bare), ["tools"]);
  assert.equal(memoryNs(bare), "p");
});

const busy: Phase = { tag: "awaitingModel", turn: { steps: 1, queued: [], hops: 0, replyTo: [] }, purpose: "turn" };
const proc = (id: string, pr: PresetSnapshot, phase: Phase = busy): Process => ({ ...start(id, pr, env(0)), lastEffect: 1, phase });

test("视图：挂的库写在 memory 里；没有记忆库就没有这个键", () => {
  assert.equal(observe(proc("me", preset({ id: "a", memory: "proj" })), [], [], 0).self.memory, "proj");
  assert.equal(observe(proc("me", preset({ id: "a", tools: ["read", "memory"] })), [], [], 0).self.memory, "a", "老快照：预设 ID");
  assert.equal("memory" in observe(proc("me", preset({ id: "a", tools: ["read"] })), [], [], 0).self, false);
});

test("兄弟：挂了记忆库时是同一个记忆库下不计预设的运行中进程；没挂时是同一个预设下同样没挂的", () => {
  const mine = preset({ id: "gen", tools: ["read"], memory: "proj" });
  const other = preset({ id: "other", tools: ["read"], memory: "proj" });
  const elsewhere = preset({ id: "gen", tools: ["read"], memory: "other" });
  const me = proc("me", mine);
  const v = observe(me, [], [me, proc("same-lib", other), proc("other-lib", elsewhere), proc("idle-lib", other, { tag: "idle" })], 0);
  assert.deepEqual(v.siblings.map((s) => [s.id, s.preset, s.memory]), [["same-lib", "other", "proj"]]);

  const plain = preset({ id: "gen", tools: ["read"] });
  const p2 = proc("p2", plain);
  const w = observe(p2, [], [p2, proc("same-preset", plain), proc("has-lib", mine), proc("other-preset", preset({ id: "x", tools: ["read"] }))], 0);
  assert.deepEqual(w.siblings.map((s) => [s.id, s.preset, "memory" in s]), [["same-preset", "gen", false]]);
});
