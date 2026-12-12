// 记忆页的纯函数（extras/gui/web/lib/memory.js），读回复的部分对着真的测试服务。
import "../../home.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { sqliteMemory } from "../../../src/memory/kv.ts";
import { serve } from "../../../src/server/serve.ts";
import { createBridge } from "../../../extras/gui/bridge/server.ts";
import { afterConflict, batchDeleteOps, buildVaults, byKeyBytes, dayOf, deleteOp, editDirty, editError, editOf, filterEntries, filterVaults, interpretWrite, isLong, isTmpKey, MEMORY_VIEW_MAX_BYTES, migrateAgents, migrateOps, newEdit, overText, preview, setOp, sortEntries, utcDayOf, utf8Bytes, vaultCounts, viewBytes } from "../../../extras/gui/web/lib/memory.js";
import { MEMORY_VIEW_MAX_BYTES as KERNEL_VIEW_MAX_BYTES } from "../../../src/kernel/tools.ts";
import { utcDate } from "../../../src/memory/kv.ts";
import { tempDb } from "../../store/fixtures.ts";
import { normalizeState } from "../../../extras/gui/web/lib/state.js";
import { buildEntries } from "../../../extras/gui/web/lib/derive.js";

const E = (key: string, value = "v", version = 1, brief = `${key} 的摘要`, updated = new Date(2026, 10, 19, 12).getTime()) => ({ key, value, version, brief, updated });

test("memory: 排序按键的 UTF-8 字节序，不按 UTF-16 码元", () => {
  // U+FF5E（3 字节，EF）比 U+10000（4 字节，F0）小；UTF-16 里代理项 D800 比 FF5E 小。
  const got = sortEntries([E("\u{10000}"), E("b"), E("～"), E("a"), E("中")]).map((x) => x.key);
  assert.deepEqual(got, ["a", "b", "中", "～", "\u{10000}"]);
  assert.ok(byKeyBytes("a", "ab") < 0 && byKeyBytes("ab", "a") > 0 && byKeyBytes("a", "a") === 0);
  const input = [E("b"), E("a")];
  sortEntries(input);
  assert.equal(input[0]!.key, "b", "不改原数组");
});

test("memory: 折叠预览，多行或长的才折", () => {
  assert.equal(isLong("短"), false);
  assert.equal(isLong("一行\n两行"), true);
  assert.equal(isLong("字".repeat(80)), false);
  assert.equal(isLong("字".repeat(81)), true);
  assert.equal(preview("第一行\n第二行"), "第一行");
  assert.equal(preview("字".repeat(100)), `${"字".repeat(80)}…`);
  assert.equal(utf8Bytes("中a"), 4);
});

test("memory: 编辑状态：没改不能存，新键必须有键名且不重名", () => {
  const e = editOf(E("k", "旧", 7, "旧摘要"));
  assert.deepEqual(e, { key: "k", draft: "旧", brief: "旧摘要", base: 7, isNew: false, orig: "旧", origBrief: "旧摘要" });
  assert.equal(editDirty(e), false);
  assert.equal(editDirty({ ...e, draft: "新" }), true);
  assert.equal(editDirty({ ...e, brief: "新摘要" }), true);
  assert.equal(editDirty({ ...e, draft: "旧", brief: "旧摘要" }), false);
  assert.equal(editError(e, [E("k")]), null);
  // 改已有的键不查摘要。
  assert.equal(editError({ ...e, brief: "" }, [E("k")]), null);

  const n = newEdit();
  assert.equal(n.base, null);
  assert.equal(n.brief, "");
  assert.equal(n.origBrief, "");
  assert.match(editError(n, []) ?? "", /不能为空/);
  // 空键先报键。
  assert.equal(editError({ ...n, key: "" }, []), "键不能为空");
  // 新键的摘要不能为空，只有空白也不算。
  assert.equal(editError({ ...n, key: "j" }, [E("k")]), "摘要不能为空");
  assert.equal(editError({ ...n, key: "j", brief: "  " }, [E("k")]), "摘要不能为空");
  assert.equal(editError({ ...n, key: "j", brief: "一句话" }, [E("k")]), null);
  // 摘要为空时先报摘要，再报重名。
  assert.equal(editError({ ...n, key: "k" }, [E("k")]), "摘要不能为空");
  assert.match(editError({ ...n, key: "k", brief: "一句话" }, [E("k")]) ?? "", /已经有/);
});

test("memory: 写操作带读到的版本号；新键 expected 是 null；保存总带摘要", () => {
  assert.deepEqual(setOp("p", editOf(E("k", "旧", 7, "旧摘要"))), { kind: "set", ns: "p", key: "k", value: "旧", brief: "旧摘要", expected: 7 });
  assert.deepEqual(setOp("p", { ...newEdit(), key: "n", draft: "x", brief: "一句话" }), { kind: "set", ns: "p", key: "n", value: "x", brief: "一句话", expected: null });
  // 只改值，摘要带原来的。
  const changed = { ...editOf(E("k", "旧", 7, "旧摘要")), draft: "新" };
  assert.deepEqual(setOp("p", changed), { kind: "set", ns: "p", key: "k", value: "新", brief: "旧摘要", expected: 7 });
  assert.deepEqual(deleteOp("p", E("k", "v", 9)), { kind: "delete", ns: "p", key: "k", expected: 9 });
});

test("memory: 读写回复：成功、冲突（带最新值和摘要，或键已被删）、超限、读不懂", () => {
  assert.deepEqual(interpretWrite({ type: "memory_written", versions: [12] }), { kind: "ok", version: 12 });
  assert.deepEqual(interpretWrite({ type: "memory_written", versions: [null] }), { kind: "ok", version: null });
  const cur = { value: "别人的", brief: "别人的摘要", updated: 1_700_000_000_000, version: 20 };
  assert.deepEqual(interpretWrite({ type: "memory_rejected", index: 0, result: { ok: false, current: cur } }), { kind: "conflict", current: cur });
  assert.deepEqual(interpretWrite({ type: "memory_rejected", index: 0, result: { ok: false, current: null } }), { kind: "conflict", current: null });
  assert.deepEqual(interpretWrite({ type: "memory_rejected", index: 0, result: { ok: false, over: "value", bytes: 5000 } }), { kind: "over", over: "value", bytes: 5000 });
  assert.deepEqual(interpretWrite({ type: "nope" }), { kind: "unknown" });
  assert.deepEqual(interpretWrite(null), { kind: "unknown" });
  assert.match(overText("key", 200), /键太长.*200/);
  assert.match(overText("value", 5000), /值太长.*5000/);
  assert.match(overText("view", 20000), /整个库.*20000/);
  // 旧服务可能发来新内核不再产生的 over（D96 删了 brief）：走兜底，不能冒充成 view 的说明。
  assert.match(overText("brief" as never, 300), /有一项超出记忆库的上限.*300/);
});

test("memory: 版本冲突：用户写的字和摘要原样留着，版本号换成别处现在的，别处的值和摘要给他对照", () => {
  const mine = { ...editOf(E("k", "旧", 7, "旧摘要")), draft: "我写的", brief: "我写的摘要" };
  const a = afterConflict(mine, { value: "别人写的", brief: "别人的摘要", updated: 1_700_000_000_000, version: 20 });
  assert.equal(a.draft, "我写的");
  assert.equal(a.brief, "我写的摘要");
  assert.equal(a.base, 20);
  assert.deepEqual(a.other, { value: "别人写的", brief: "别人的摘要" });
  assert.equal(a.orig, "旧");
  assert.equal(a.origBrief, "旧摘要");
  assert.equal(editDirty(a), true);
  // 我写的和别人写的一样：没有可存的。
  assert.equal(editDirty({ ...a, draft: "别人写的", brief: "别人的摘要" }), false);
  // 只差摘要也算改了。
  assert.equal(editDirty({ ...a, draft: "别人写的" }), true);
  // 别处把键删了：版本号回到 null，保存就是重建。
  const g = afterConflict(mine, null);
  assert.equal(g.draft, "我写的");
  assert.equal(g.brief, "我写的摘要");
  assert.equal(g.base, null);
  assert.deepEqual(g.other, { gone: true });
  assert.equal(editDirty({ ...g, draft: "旧", brief: "旧摘要" }), true);
  assert.deepEqual(setOp("p", g), { kind: "set", ns: "p", key: "k", value: "我写的", brief: "我写的摘要", expected: null });
  // 新键撞上别人刚建的同名键：成了改已有的键，再按保存不被“已经有这个键”拦住。
  const n = afterConflict({ ...newEdit(), key: "n", draft: "x", brief: "一句话" }, { value: "y", brief: "别人的摘要", updated: 1_700_000_000_000, version: 30 });
  assert.equal(n.base, 30);
  assert.equal(n.isNew, false);
  assert.equal(n.draft, "x");
  assert.equal(n.brief, "一句话");
  assert.deepEqual(n.other, { value: "y", brief: "别人的摘要" });
  assert.equal(editError(n, [E("n")]), null);
});

test("memory: 更新日期用本地时区，写 YYYY-MM-DD", () => {
  assert.equal(dayOf(new Date(2026, 10, 19, 12).getTime()), "2026-11-19");
  assert.equal(dayOf(new Date(2026, 0, 5, 12).getTime()), "2026-01-05");
  assert.equal(dayOf(new Date(2026, 11, 31, 0, 0, 1).getTime()), "2026-12-31");
});

test("memory: 经桥读写真的服务：新键、改、冲突不覆盖、删；回复正好是 interpretWrite 读得懂的", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tau-gui-mem-"));
  mkdirSync(join(dir, "presets"));
  const pipe = `\\\\.\\pipe\\tau-test-gui-mem-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const svc = await serve({ pipe, dbPath: join(dir, "tau.db"), presetsDir: join(dir, "presets"), toolsDir: join(dir, "tools"), models: createModels(), memory: sqliteMemory });
  const bridge = await createBridge({ port: 0, home: join(dir, "home"), pipe });
  t.after(async () => {
    await bridge.close();
    await svc.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const tau = async (body: unknown): Promise<any[]> => {
    const res = await fetch(`http://127.0.0.1:${bridge.port}/api/tau`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return (await res.text()).split("\n").filter((l) => l !== "").map((l) => JSON.parse(l));
  };
  const read = async () => (await tau({ op: "memory", ns: "proj" }))[0].entries as { key: string; value: string; brief: string; updated: number; version: number }[];
  const write = async (op: unknown) => (await tau({ op: "memory_write", ops: [op] }))[0];

  // 空库。
  assert.deepEqual(await read(), []);
  // 新键。
  const made = interpretWrite(await write(setOp("proj", { ...newEdit(), key: "城市", draft: "上海", brief: "住在哪" })));
  assert.equal(made.kind, "ok");
  const [first] = await read();
  assert.deepEqual({ key: first!.key, value: first!.value, brief: first!.brief }, { key: "城市", value: "上海", brief: "住在哪" });
  assert.ok(first!.updated > 1_700_000_000_000, "updated 是服务写入时的毫秒数");
  // 我开始改（版本 v1），兄弟进程先写了。
  const mine = { ...editOf(first!), draft: "北京" };
  const sibling = interpretWrite(await write(setOp("proj", { ...editOf(first!), draft: "深圳", brief: "搬家了" })));
  assert.equal(sibling.kind, "ok");
  const clash = interpretWrite(await write(setOp("proj", mine)));
  assert.equal(clash.kind, "conflict");
  assert.equal((await read())[0]!.value, "深圳", "冲突时没有覆盖");
  if (clash.kind !== "conflict") return;
  // 带着别处现在的版本再存，才写进去。
  const again = afterConflict(mine, clash.current);
  assert.equal(again.draft, "北京");
  assert.deepEqual(again.other, { value: "深圳", brief: "搬家了" });
  assert.equal(interpretWrite(await write(setOp("proj", again))).kind, "ok");
  const [now] = await read();
  assert.equal(now!.value, "北京");
  assert.equal(now!.brief, "住在哪", "用户没动摘要，存的是他自己的，不是别处的");
  // 删：版本旧了冲突，现在的版本才删得掉；已经没有的键，冲突带 null。
  assert.equal(interpretWrite(await write(deleteOp("proj", first!))).kind, "conflict");
  assert.equal(interpretWrite(await write(deleteOp("proj", now!))).kind, "ok");
  assert.deepEqual(await read(), []);
  assert.deepEqual(interpretWrite(await write(deleteOp("proj", now!))), { kind: "conflict", current: null });
  // 新键撞上别人刚建的同名键：冲突。
  await write(setOp("proj", { ...newEdit(), key: "k", draft: "a", brief: "甲" }));
  assert.equal(interpretWrite(await write(setOp("proj", { ...newEdit(), key: "k", draft: "b", brief: "乙" }))).kind, "conflict");
  // 只改值：摘要还是原来那句，不会退回值的前缀。
  const [k] = await read();
  assert.equal(interpretWrite(await write(setOp("proj", { ...editOf(k!), draft: "a2" }))).kind, "ok");
  const [k2] = await read();
  assert.deepEqual({ value: k2!.value, brief: k2!.brief }, { value: "a2", brief: "甲" });
  // 只改摘要：值不变。
  assert.equal(interpretWrite(await write(setOp("proj", { ...editOf(k2!), brief: "丙" }))).kind, "ok");
  const [k3] = await read();
  assert.deepEqual({ value: k3!.value, brief: k3!.brief }, { value: "a2", brief: "丙" });
  // 超限。
  const big = interpretWrite(await write(setOp("proj", { ...newEdit(), key: "big", draft: "字".repeat(2000), brief: "x" })));
  assert.equal(big.kind, "over");
  if (big.kind === "over") assert.equal(big.over, "value");
});

// ---------- 视图大小：对着真的内核算 ----------

type MemEntry = { key: string; value: string; brief: string; updated: number; version: number };

test("memory: 视图上限和内核一致（页面提前算的数和内核拒绝的数一样）", () => {
  assert.equal(MEMORY_VIEW_MAX_BYTES, KERNEL_VIEW_MAX_BYTES);
  assert.equal(MEMORY_VIEW_MAX_BYTES, 32768);
});

test("memory: utcDayOf 和内核的视图日期一样，都按 UTC", () => {
  const now = Date.UTC(2026, 10, 19, 23, 30);
  assert.equal(utcDayOf(now), "2026-11-19");
  assert.equal(utcDayOf(now), utcDate(now));
  // 本地日期在 UTC 前后一天的时段，仍写 UTC 的那一天。
  assert.equal(utcDayOf(Date.UTC(2026, 0, 1, 0, 0, 0)), "2026-01-01");
  assert.equal(utcDayOf(0), "1970-01-01");
});

test("memory: viewBytes 和真库的 view(ns) 字节数一致：空库、中文、换行、引号、顺序打乱", (t) => {
  const memory = sqliteMemory(tempDb(t));
  const ns = "proj";
  const bytes = (entries: MemEntry[]) => Buffer.byteLength(memory.view(ns), "utf8") === viewBytes(entries);
  // 空库两边都是 0。
  assert.equal(memory.view(ns), "");
  assert.equal(viewBytes([]), 0);
  assert.equal(viewBytes(memory.entries(ns)), 0);

  const now = Date.UTC(2026, 10, 19, 23, 30);
  const rows: [string, string, string][] = [
    ["a", "短", "短摘要"],
    ["中文键", "带换行的\n值", "摘要\n也有换行"],
    ['带"引号"的键', '竖线|和"引号"', '摘要"一"'],
    ["tmp.x", "", "空的临时"],
    ["～全角", "字".repeat(100), "很长的值"],
    ["\u{10000}", "x", "四个字节的字符"],
  ];
  for (const [key, value, brief] of rows) {
    assert.equal(memory.set(ns, key, { value, brief, now }, null).ok, true);
    // 每加一个键都跟着变。
    assert.equal(viewBytes(memory.entries(ns)), Buffer.byteLength(memory.view(ns), "utf8"));
  }
  const entries = memory.entries(ns);
  assert.ok(bytes(entries));
  // 顺序打乱也一样：视图按键的字节序，不按传进来的顺序。
  assert.equal(viewBytes([...entries].reverse()), Buffer.byteLength(memory.view(ns), "utf8"));
  assert.equal(viewBytes(sortEntries([...entries])), Buffer.byteLength(memory.view(ns), "utf8"));
  // 视图里只写值的字节数，不写值本身：换成长短一样、位数不变的值，视图一个字节都不变。
  const one = entries.find((e) => e.key === "a")!;
  const before = viewBytes(entries);
  const swap = (value: string) => viewBytes([...entries.filter((e) => e.key !== "a"), { ...one, value }]);
  assert.equal(swap("更长"), before);
  // 字节数从 1 位变 2 位，视图多一个字符。
  assert.equal(swap("x".repeat(10)), before + 1);
});

// ---------- 筛选和批量操作 ----------

test("memory: tmp. 开头的键是临时记忆", () => {
  assert.equal(isTmpKey("tmp.123"), true);
  assert.equal(isTmpKey("tmp."), true);
  assert.equal(isTmpKey("tmp"), false);
  assert.equal(isTmpKey("TMP.1"), false, "大小写算不同的键");
  assert.equal(isTmpKey("x.tmp.1"), false);
  assert.equal(isTmpKey(""), false);
});

test("memory: 按长期/临时筛选，搜索键、摘要和值", () => {
  const entries = [E("城市", "上海", 1, "住在哪"), E("tmp.1", "临时", 2, "笔记"), E("Tmp.大写", "x", 3, "别的"), E("键", "带 北京 的值", 4, "摘要")];
  const keys = (q: string, kind: Parameters<typeof filterEntries>[2]) => filterEntries(entries, q, kind).map((e) => e.key);
  assert.deepEqual(keys("", "all"), ["城市", "tmp.1", "Tmp.大写", "键"]);
  assert.deepEqual(keys("", "long"), ["城市", "Tmp.大写", "键"]);
  assert.deepEqual(keys("", "tmp"), ["tmp.1"]);
  // 搜索不分大小写，前后空白不算。
  assert.deepEqual(keys("  城市 ", "all"), ["城市"]);
  assert.deepEqual(keys("上海", "all"), ["城市"], "值也搜");
  assert.deepEqual(keys("住在", "all"), ["城市"], "摘要也搜");
  assert.deepEqual(keys("TMP", "all"), ["tmp.1", "Tmp.大写"], "键不分大小写");
  assert.deepEqual(keys("北京", "long"), ["键"]);
  assert.deepEqual(keys("北京", "tmp"), []);
  // 不改原数组。
  const input = [E("tmp.1"), E("a")];
  filterEntries(input, "", "long");
  assert.deepEqual(input.map((e) => e.key), ["tmp.1", "a"]);
});

test("memory: 批量删和搬家/复制都是整批一个事务的 ops", () => {
  const entries = [E("a", "va", 3), E("b", "vb", 4, "乙")];
  assert.deepEqual(batchDeleteOps("proj", entries), [
    { kind: "delete", ns: "proj", key: "a", expected: 3 },
    { kind: "delete", ns: "proj", key: "b", expected: 4 },
  ]);
  assert.deepEqual(batchDeleteOps("proj", []), []);
  // 复制：目标库写成新键（expected: null，撞上同名键就冲突），源库不动。
  assert.deepEqual(migrateOps("a", "b", entries, false), [
    { kind: "set", ns: "b", key: "a", value: "va", brief: "a 的摘要", expected: null },
    { kind: "set", ns: "b", key: "b", value: "vb", brief: "乙", expected: null },
  ]);
  // 搬家：复制完再删源库的。
  const move = migrateOps("a", "b", entries, true);
  assert.equal(move.length, 4);
  assert.deepEqual(move.slice(2), [
    { kind: "delete", ns: "a", key: "a", expected: 3 },
    { kind: "delete", ns: "a", key: "b", expected: 4 },
  ]);
});

test("memory: 搬家时槽位跟着换库；同一项目已有新库槽位时保留原有的、不重复", () => {
  const slot = (workdir: string, memory: string, preset = "p") => ({ workdir, memory, preset });
  // 换库名：一条一条改过去。
  assert.deepEqual(migrateAgents([slot("E:/a", "old"), slot("E:/b", "old")], "old", "new"), [slot("E:/a", "new"), slot("E:/b", "new")]);
  // 这个项目本来就有新库的槽位：保留原来那条（预设也按它的），旧的那条丢掉。
  assert.deepEqual(migrateAgents([slot("E:/a", "old", "p1"), slot("E:/a", "new", "p2")], "old", "new"), [slot("E:/a", "new", "p2")]);
  // 同一个项目的两条旧槽位只会留一条：不能变成两条一模一样的 (目录, 库)。
  assert.deepEqual(migrateAgents([slot("E:/a", "old", "p1"), slot("E:/a", "old", "p2")], "old", "new"), [slot("E:/a", "new", "p1")]);
  // 路径不分大小写和斜杠方向：`E:\\A` 和 `e:/a` 是同一个项目。
  assert.deepEqual(migrateAgents([slot("E:\\A", "old", "p1"), slot("e:/a", "new", "p2")], "old", "new"), [slot("e:/a", "new", "p2")]);
  // 别的库、别的项目的槽位原样留着，顺序不变。
  const keep = [slot("E:/a", "other"), slot("E:/b", "old")];
  assert.deepEqual(migrateAgents(keep, "old", "new"), [slot("E:/a", "other"), slot("E:/b", "new")]);
  // 不改原数组。
  assert.equal(keep[1]!.memory, "old");
  assert.deepEqual(migrateAgents([], "old", "new"), []);
});

// ---------- 库的列表 ----------

test("memory: 库列表合并五个来源，按名字排，不随挂载态跳动", () => {
  const self = (id: string, memory: string) => ({ id, preset: "p", memory, model: "m/x", phase: { tag: "idle" as const }, age: 0 });
  const entries = buildEntries(
    {
      p1: { self: self("p1", "研究") as any, createdAt: 0, segmentStartedAt: null, seenAt: 0 },
      p2: { self: self("p2", "研究") as any, createdAt: 0, segmentStartedAt: null, seenAt: 0 },
    },
    // 快照来自 inspect：记忆库挂在会话里。
    normalizeState({ names: { 研究: "研究助手", 孤儿: "没人用的" } }),
    { p1: { workdir: "E:/w1", tools: [], memory: true, memoryNs: "研究" }, p2: { workdir: "E:/w1/sub", tools: [], memory: true, memoryNs: "研究" } },
  ).entries;
  const state = normalizeState({
    names: { 研究: "研究助手", 孤儿: "没人用的" },
    agents: [{ workdir: "E:/w2", memory: "槽库", preset: "p" }],
  });
  const presets = [
    { id: "a", ok: true as const, workdir: "", model: "m/x", tools: ["memory"], memory: true, memoryNs: "笔记" },
    { id: "b", ok: true as const, workdir: "E:/w1", model: "m/x", tools: ["memory"], memory: true, memoryNs: "研究" },
    { id: "c", ok: false as const, error: "读不出来" },
  ];
  const vaults = buildVaults({ namespaces: ["研究", "孤儿"], entries, presets, state, extraNs: ["刚建的"] });
  const ids = vaults.map((v) => v.ns);
  // 按显示名升序：槽库、笔记、刚建的、研究助手、没人用的（没有名字的用库名）。
  assert.deepEqual(ids, ["槽库", "笔记", "刚建的", "研究", "孤儿"].sort((a, b) => {
    const n = (ns: string) => vaults.find((v) => v.ns === ns)!.name;
    return n(a) < n(b) ? -1 : n(a) > n(b) ? 1 : a < b ? -1 : 1;
  }));
  const by = new Map(vaults.map((v) => [v.ns, v]));
  // 有键的库才有 hasData；刚建的空库、只有预设引用的库都没有。
  assert.equal(by.get("研究")!.hasData, true);
  assert.equal(by.get("孤儿")!.hasData, true);
  assert.equal(by.get("刚建的")!.hasData, false);
  assert.equal(by.get("笔记")!.hasData, false);
  // 显示名：记过的名字、槽位名、库名。
  assert.equal(by.get("研究")!.name, "研究助手");
  assert.equal(by.get("槽库")!.name, "槽库");
  assert.equal(by.get("刚建的")!.name, "刚建的");
  // 挂载：进程、槽位、预设任一。
  assert.equal(by.get("研究")!.mounted, true);
  assert.equal(by.get("槽库")!.mounted, true);
  assert.equal(by.get("笔记")!.mounted, true);
  assert.equal(by.get("刚建的")!.mounted, false);
  assert.equal(by.get("孤儿")!.mounted, false);
  // 进程、预设、工作目录（按路径去重）。
  assert.deepEqual(by.get("研究")!.procs.map((e) => e.id), ["p1", "p2"]);
  assert.deepEqual(by.get("研究")!.presetIds, ["b"]);
  assert.deepEqual(by.get("研究")!.workdirs, ["E:/w1", "E:/w1/sub"]);
  assert.deepEqual(by.get("槽库")!.slots.map((a) => a.workdir), ["E:/w2"]);
  assert.deepEqual(by.get("槽库")!.workdirs, ["E:/w2"]);
  assert.deepEqual(by.get("笔记")!.presetIds, ["a"]);
  assert.deepEqual(by.get("笔记")!.procs, []);
  assert.deepEqual(by.get("孤儿")!.presetIds, []);
  // 进程按出错、在跑优先再按 ID；已经空的来源不生成行；预设也能按表传。
  const withStatus = buildVaults({ namespaces: [], entries: [...entries, ...buildEntries({ p3: { self: { ...self("p3", "研究"), phase: { tag: "idle", ended: { error: "炸了" } } } as any, createdAt: 0, segmentStartedAt: null, seenAt: 0 } }, state, { p3: { workdir: "E:/w3", tools: [], memory: true, memoryNs: "研究" } }).entries], presets: {}, state, extraNs: [] });
  assert.deepEqual(withStatus.map((v) => v.ns), ["槽库", "研究"]);
  assert.deepEqual(withStatus[1]!.procs.map((e) => [e.id, e.status]), [["p3", "error"], ["p1", "fresh"], ["p2", "fresh"]]);
  assert.deepEqual(buildVaults({ namespaces: [], entries: [], presets: [], state: normalizeState({}) }), []);
});

test("memory: 库的计数和筛选", () => {
  const vaults = buildVaults({
    namespaces: ["有键"],
    entries: [],
    presets: [],
    state: normalizeState({ names: { 有键: "有键的库" }, agents: [{ workdir: "E:/work-one", memory: "挂在槽位", preset: "p" }] }),
    extraNs: ["没人用"],
  });
  assert.deepEqual(vaultCounts(vaults), { all: 3, mounted: 1, orphan: 2 });
  assert.deepEqual(vaultCounts([]), { all: 0, mounted: 0, orphan: 0 });
  const ids = (f: Parameters<typeof filterVaults>[1], q = "") => filterVaults(vaults, f, q).map((v) => v.ns);
  assert.deepEqual(ids("all"), ["有键", "挂在槽位", "没人用"].sort((a, b) => {
    const n = (ns: string) => vaults.find((v) => v.ns === ns)!.name;
    return n(a) < n(b) ? -1 : n(a) > n(b) ? 1 : a < b ? -1 : 1;
  }));
  assert.deepEqual(ids("mounted"), ["挂在槽位"]);
  assert.deepEqual(ids("orphan"), ["有键", "没人用"].sort((a, b) => (a < b ? -1 : 1)));
  // 搜索库名、显示名、工作目录；不分大小写，空白不算。
  assert.deepEqual(ids("all", "没人"), ["没人用"]);
  assert.deepEqual(ids("all", " 有键的库 "), ["有键"]);
  assert.deepEqual(ids("all", "e:/WORK-one"), ["挂在槽位"]);
  assert.deepEqual(ids("all", "p"), []);
  assert.deepEqual(ids("orphan", "有键"), ["有键"]);
  assert.deepEqual(ids("mounted", "有键"), []);
});

// ---------- 经桥对着真的服务：列库、整批删、复制、搬家、回滚 ----------

test("memory: 经桥列库、整批删 tmp.*、清空一个库、复制、搬家、重名整批回滚", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tau-gui-mem-batch-"));
  mkdirSync(join(dir, "presets"));
  const pipe = `\\\\.\\pipe\\tau-test-gui-mem-batch-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const svc = await serve({ pipe, dbPath: join(dir, "tau.db"), presetsDir: join(dir, "presets"), toolsDir: join(dir, "tools"), models: createModels(), memory: sqliteMemory });
  const bridge = await createBridge({ port: 0, home: join(dir, "home"), pipe });
  t.after(async () => {
    await bridge.close();
    await svc.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const tau = async (body: unknown): Promise<any[]> => {
    const res = await fetch(`http://127.0.0.1:${bridge.port}/api/tau`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return (await res.text()).split("\n").filter((l) => l !== "").map((l) => JSON.parse(l));
  };
  const namespaces = async (): Promise<string[]> => {
    const [line] = await tau({ op: "memory" });
    assert.equal(line.type, "namespaces");
    return line.ns as string[];
  };
  const read = async (ns: string): Promise<MemEntry[]> => {
    const [line] = await tau({ op: "memory", ns });
    assert.equal(line.type, "memory");
    return line.entries as MemEntry[];
  };
  const write = async (ops: unknown[]) => (await tau({ op: "memory_write", ops }))[0];
  const put = async (ns: string, key: string, value: string, brief: string) => {
    const r = await write([setOp(ns, { ...newEdit(), key, draft: value, brief })]);
    assert.equal(r.type, "memory_written", `写 ${ns}/${key} 没成功：${JSON.stringify(r)}`);
  };
  const update = async (ns: string, key: string, value: string, brief: string) => {
    const cur = (await read(ns)).find((e) => e.key === key);
    assert.ok(cur, `没有 ${ns}/${key}`);
    const r = await write([setOp(ns, { ...editOf(cur), draft: value, brief })]);
    assert.equal(r.type, "memory_written", `改 ${ns}/${key} 没成功：${JSON.stringify(r)}`);
  };
  const values = (entries: MemEntry[]) => Object.fromEntries(entries.map((e) => [e.key, e.value]));

  // 一个键都没有时列表是空的。
  assert.deepEqual(await namespaces(), []);

  await put("a", "k1", "一", "第一条");
  await put("a", "k2", "二", "第二条");
  await put("a", "tmp.1", "临时", "临时笔记");
  await put("a", "tmp.2", "也临时", "临时笔记二");
  assert.deepEqual(await namespaces(), ["a"]);
  // 空库不在列表里。
  assert.deepEqual(await read("b"), []);
  assert.deepEqual(await namespaces(), ["a"]);

  // 整批删 tmp.*：一个事务，版本号都对得上。
  const before = await read("a");
  const tmps = filterEntries(before, "", "tmp");
  assert.deepEqual(tmps.map((e) => e.key), ["tmp.1", "tmp.2"]);
  assert.equal((await write(batchDeleteOps("a", tmps))).type, "memory_written");
  assert.deepEqual(Object.keys(values(await read("a"))), ["k1", "k2"]);
  // 版本号旧了就整批回滚：一个都不删。
  const stale = await write(batchDeleteOps("a", tmps));
  assert.equal(stale.type, "memory_rejected");
  assert.deepEqual(Object.keys(values(await read("a"))), ["k1", "k2"]);

  // 复制到 b：b 拿到同样的键值，a 不动。
  assert.equal((await write(migrateOps("a", "b", await read("a"), false))).type, "memory_written");
  assert.deepEqual(values(await read("b")), { k1: "一", k2: "二" });
  assert.deepEqual(values(await read("a")), { k1: "一", k2: "二" });
  assert.deepEqual(await namespaces(), ["a", "b"]);

  // 搬家 b → c：b 空了，从列表里消失。
  assert.equal((await write(migrateOps("b", "c", await read("b"), true))).type, "memory_written");
  assert.deepEqual(values(await read("c")), { k1: "一", k2: "二" });
  assert.deepEqual(await read("b"), []);
  assert.deepEqual(await namespaces(), ["a", "c"]);

  // 目标库有重名键：整批回滚，源库和目标库都不动。
  await update("a", "k1", "新的", "改过了");
  assert.deepEqual(values(await read("a")), { k1: "新的", k2: "二" });
  const clash = await write(migrateOps("a", "c", await read("a"), true));
  assert.equal(clash.type, "memory_rejected");
  assert.equal(clash.index, 0, "撞在第 0 条");
  assert.deepEqual(values(await read("c")), { k1: "一", k2: "二" }, "目标库原样");
  assert.deepEqual(values(await read("a")), { k1: "新的", k2: "二" }, "源库完好，没被删");

  // 清空一个库：整批删完，库从列表里消失。
  assert.equal((await write(batchDeleteOps("a", await read("a")))).type, "memory_written");
  assert.deepEqual(await read("a"), []);
  assert.deepEqual(await namespaces(), ["c"]);
  assert.equal((await write(batchDeleteOps("c", await read("c")))).type, "memory_written");
  assert.deepEqual(await namespaces(), []);
});
