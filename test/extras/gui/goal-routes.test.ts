// 目标的桥路由（extras/gui/bridge/goals.ts，D123）：/api/goal/list、get、set、end、resume、clear。
// 真的测试服务和桥，目标目录在临时目录（<home>/extras/goal），不碰 ~/.tau；续跑循环关掉，免得它替测试寄信。
import "../../home.ts";
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { sqliteMemory } from "../../../src/memory/kv.ts";
import { serve } from "../../../src/server/serve.ts";
import type { Service } from "../../../src/server/serve.ts";
import { createBridge } from "../../../extras/gui/bridge/server.ts";
import type { Bridge } from "../../../extras/gui/bridge/server.ts";
import { talk } from "../../../extras/tools/client.ts";
import { emptyGoal, goalJsonPath, goalMdPath, readGoal, updateGoal } from "../../../extras/tools/goal_store.ts";
import type { Goal } from "../../../extras/tools/goal_store.ts";

let dir = "";
let home = "";
let goals = "";
let pipe = "";
let svc: Service;
let bridge: Bridge;
let offline: Bridge;
let seq = 0;

const reply = async () => fauxAssistantMessage(fauxText("好"));

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "tau-goalroutes-"));
  home = join(dir, "bridge-home");
  goals = join(home, "extras", "goal");
  const work = join(dir, "work");
  mkdirSync(join(home, "presets"), { recursive: true });
  mkdirSync(work);
  pipe = `\\\\.\\pipe\\tau-test-goalroutes-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const faux = fauxProvider({ models: [{ id: "m", contextWindow: 200_000 }] });
  faux.setResponses(Array.from({ length: 500 }, () => reply));
  const models = createModels();
  models.setProvider(faux.provider);
  const model = `${faux.getModel().provider}/m`;
  writeFileSync(join(home, "presets", "t.md"), `---\nworkdir: ${work}\nmodel: ${model}\ntools: bash\n---\n你是测试助手。\n`);
  svc = await serve({ pipe, dbPath: join(dir, "tau.db"), presetsDir: join(home, "presets"), toolsDir: join(home, "tools"), models, memory: sqliteMemory });
  const common = { port: 0, home, goalLoop: false, copilotRefresh: async () => ({ kind: "skipped" as const, summary: "测试" }), codexRefresh: async () => ({ kind: "skipped" as const, summary: "测试" }) };
  bridge = await createBridge({ ...common, pipe });
  offline = await createBridge({ ...common, pipe: `\\\\.\\pipe\\tau-test-goalroutes-none-${process.pid}` });
});

after(async () => {
  await bridge.close();
  await offline.close();
  await svc.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
});

// ---------- 帮手 ----------

interface Res {
  status: number;
  json: any;
}

function post(b: Bridge, path: string, body: unknown): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: b.port, path, method: "POST", headers: { "Content-Type": "application/json" } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

const api = (path: string, body: unknown): Promise<Res> => post(bridge, `/api/goal/${path}`, body);

let tagN = 0;
const tag = (): string => `r${process.pid}x${tagN++}`;
const goal = (over: Partial<Goal> = {}): Goal => ({ ...emptyGoal(), text: "把测试跑通", by: "user", at: 1000, status: "run", ...over });
const put = (id: string, g: Goal): Promise<unknown> => updateGoal(id, () => g, goals);
const read = (id: string): Goal | null => readGoal(id, goals);

/** 起一个进程，等它第一轮做完。 */
async function begin(): Promise<string> {
  const id = tag();
  const ok = await talk(pipe, { op: "start", preset: "t", text: "你好", id }, (r) => {
    if (r.type === "error") throw new Error(r.message);
    return r.type === "final";
  });
  assert.ok(ok);
  return id;
}

async function userTexts(id: string): Promise<string[]> {
  const out: string[] = [];
  await talk(pipe, { op: "history", process: id }, (r) => {
    if (r.type === "message" && r.message.role === "user") out.push(typeof r.message.content === "string" ? r.message.content : r.message.content.map((b: any) => b.text ?? "").join(""));
    return r.type === "end";
  });
  return out;
}

// ---------- 读 ----------

describe("/api/goal/list 和 /api/goal/get", () => {
  test("list：每个有目标文件的进程一项摘要；坏文件跳过；新设的在前", async () => {
    const a = tag();
    const b = tag();
    const c = tag();
    await put(a, goal({ at: 100, steps: [{ text: "读代码", status: "done" }, { text: "改代码", status: "now" }, { text: "跑测试", status: "todo" }], resumes: [{ at: 1, idle: 0 }, { at: 2, idle: 1 }], idleRuns: 1 }));
    await put(b, goal({ at: 300, by: "model", status: "ended", end: { kind: "blocked", reason: "要你定", at: 400, reported: true }, cleared: true }));
    await put(c, { ...emptyGoal(), steps: [{ text: "只有清单", status: "todo" }] });
    writeFileSync(goalJsonPath("bad-one", goals), "{坏了");
    const r = await api("list", {});
    assert.equal(r.status, 200);
    const mine = (r.json.goals as any[]).filter((g) => [a, b, c].includes(g.process));
    assert.equal(r.json.goals.some((g: any) => g.process === "bad-one"), false);
    assert.deepEqual(mine.map((g) => g.process), [b, a, c], "按设定时刻，新的在前；没有目标的排最后");
    assert.deepEqual(mine.find((g) => g.process === a), {
      process: a, text: "把测试跑通", by: "user", at: 100, status: "run", cleared: false,
      stepsDone: 1, stepsTotal: 3, step: "改代码", stepN: 2, resumes: 2, idleRuns: 1,
    });
    assert.deepEqual(mine.find((g) => g.process === b), {
      process: b, text: "把测试跑通", by: "model", at: 300, status: "ended", end: { kind: "blocked", reason: "要你定", at: 400 }, cleared: true,
      stepsDone: 0, stepsTotal: 0, step: null, stepN: null, resumes: 0, idleRuns: 0,
    });
    assert.deepEqual(mine.find((g) => g.process === c), { process: c, cleared: false, stepsDone: 0, stepsTotal: 1, step: "只有清单", stepN: 1, resumes: 0, idleRuns: 0 });
  });

  test("list：目录不在是空数组", async () => {
    const empty = await createBridge({ port: 0, home: join(dir, "nowhere"), pipe, goalLoop: false, copilotRefresh: async () => ({ kind: "skipped", summary: "测试" }), codexRefresh: async () => ({ kind: "skipped", summary: "测试" }) });
    try {
      const r = await post(empty, "/api/goal/list", {});
      assert.deepEqual(r, { status: 200, json: { goals: [] } });
    } finally {
      await empty.close();
    }
  });

  test("get：整份 json；没有是 null；process 不对 400", async () => {
    const id = tag();
    const g = goal({ steps: [{ text: "读代码", status: "done", at: 5 }] });
    await put(id, g);
    const r = await api("get", { process: id });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { goal: g });
    assert.deepEqual((await api("get", { process: tag() })).json, { goal: null });
    for (const bad of [undefined, "", 7, "../x", "a/b"]) assert.equal((await api("get", { process: bad })).status, 400, JSON.stringify(bad));
  });
});

// ---------- 写 ----------

describe("/api/goal/set", () => {
  test("设目标：回 { ok, pending }；json 写好，信寄到", async () => {
    const id = await begin();
    const r = await api("set", { process: id, text: "把测试跑通" });
    assert.deepEqual(r, { status: 200, json: { ok: true, pending: true } });
    assert.equal(read(id)?.text, "把测试跑通");
    assert.equal(read(id)?.by, "user");
    assert.equal(existsSync(goalMdPath(id, goals)), true);
    for (let i = 0; i < 100 && !(await userTexts(id)).some((t) => t.startsWith("【目标】把测试跑通")); i++) await sleep(50);
    assert.ok((await userTexts(id)).some((t) => t.startsWith("【目标】把测试跑通")));
  });

  test("出错：text 不对 400（空、太长、不是字符串），进程不在 404，连不上服务 503", async () => {
    const id = await begin();
    for (const text of [undefined, "", "  ", 5, "长".repeat(601)]) assert.equal((await api("set", { process: id, text })).status, 400, JSON.stringify(text)?.slice(0, 20));
    assert.equal((await api("set", { text: "x" })).status, 400);
    assert.equal((await api("set", { process: id, text: "长".repeat(600) })).status, 200, "正好 600 字可以");
    const ghost = await api("set", { process: tag(), text: "目标" });
    assert.equal(ghost.status, 404);
    assert.match(ghost.json.error, /没有这个进程/);
    const off = await post(offline, "/api/goal/set", { process: id, text: "目标" });
    assert.equal(off.status, 503);
    assert.match(off.json.error, /连不上 tau 服务/);
  });
});

describe("/api/goal/end", () => {
  test("结束：回 { ok }；种类 user，理由原样，没写用默认的", async () => {
    const id = await begin();
    await put(id, goal());
    assert.deepEqual(await api("end", { process: id, reason: "不要了" }), { status: 200, json: { ok: true } });
    assert.deepEqual({ kind: read(id)?.end?.kind, reason: read(id)?.end?.reason }, { kind: "user", reason: "不要了" });
    const other = await begin();
    await put(other, goal());
    assert.equal((await api("end", { process: other })).status, 200);
    assert.equal(read(other)?.end?.reason, "你结束了目标。");
  });

  test("出错：没在进行 409，reason 不是字符串或太长 400，进程不在 404，连不上 503", async () => {
    const id = await begin();
    const none = await api("end", { process: id });
    assert.equal(none.status, 409);
    assert.match(none.json.error, /没有目标/);
    await put(id, goal({ status: "ended", end: { kind: "done", reason: "好了", at: 1 } }));
    assert.equal((await api("end", { process: id })).status, 409);
    assert.equal((await api("end", { process: id, reason: 5 })).status, 400);
    assert.equal((await api("end", { process: id, reason: "长".repeat(2001) })).status, 400);
    assert.equal((await api("end", { process: tag() })).status, 404);
    assert.equal((await post(offline, "/api/goal/end", { process: id })).status, 503);
  });
});

describe("/api/goal/resume", () => {
  test("接着跑：回 { ok, n, pending }；状态回到进行中，记进 resumes", async () => {
    const id = await begin();
    await put(id, goal({ status: "ended", end: { kind: "blocked", reason: "要你定", at: 9 } }));
    const r = await api("resume", { process: id });
    assert.deepEqual(r, { status: 200, json: { ok: true, n: 1, pending: false } });
    assert.equal(read(id)?.status, "run");
    assert.equal(read(id)?.resumes.length, 1);
    for (let i = 0; i < 100 && !(await userTexts(id)).some((t) => t.startsWith("【目标续跑 01】")); i++) await sleep(50);
    assert.ok((await userTexts(id)).some((t) => t.startsWith("【目标续跑 01】")));
  });

  test("出错：还在进行 409，没有目标 409，进程不在 404，连不上 503", async () => {
    const id = await begin();
    assert.equal((await api("resume", { process: id })).status, 409);
    await put(id, goal());
    const run = await api("resume", { process: id });
    assert.equal(run.status, 409);
    assert.match(run.json.error, /还在进行/);
    assert.equal((await api("resume", { process: tag() })).status, 404);
    assert.equal((await post(offline, "/api/goal/resume", { process: id })).status, 503);
  });
});

describe("/api/goal/clear", () => {
  test("收起：回 { ok, pending }；记 cleared，json 和 md 留着", async () => {
    const id = await begin();
    assert.equal((await api("set", { process: id, text: "目标" })).status, 200);
    assert.equal((await api("end", { process: id, reason: "好了" })).status, 200);
    const r = await api("clear", { process: id });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(typeof r.json.pending, "boolean");
    assert.equal(read(id)?.cleared, true);
    assert.equal(existsSync(goalJsonPath(id, goals)) && existsSync(goalMdPath(id, goals)), true);
  });

  test("出错：进行中 409，没有目标 409，进程不在 404，连不上 503", async () => {
    const id = await begin();
    assert.equal((await api("clear", { process: id })).status, 409);
    await put(id, goal());
    const run = await api("clear", { process: id });
    assert.equal(run.status, 409);
    assert.match(run.json.error, /先结束它再收起/);
    assert.equal(read(id)?.cleared, undefined);
    assert.equal((await api("clear", { process: tag() })).status, 404);
    assert.equal((await post(offline, "/api/goal/clear", { process: id })).status, 503);
  });
});
