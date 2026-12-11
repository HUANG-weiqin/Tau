// D117 第 3 步：服务认识任务。真的服务、真的 JobHost、真的命令；任务文件放在临时的 home 里，不碰 ~/.tau，不连真的管道。
// 库里的“有任务的进程”由存储层的函数和假动作造出来（和第 1 步之前的 bash 没有关系：旧的 bash 还不放手出任务）。
import { after, describe, test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { DatabaseSync } from "node:sqlite";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { request } from "../../src/cli/main.ts";
import { createExecutor } from "../../src/executor/executor.ts";
import type { Actions } from "../../src/executor/executor.ts";
import { sqliteMemory } from "../../src/memory/kv.ts";
import { loadPreset } from "../../src/presets/load.ts";
import type { Reply, Request } from "../../src/protocol.ts";
import "../home.ts";
import { serve } from "../../src/server/serve.ts";
import { loadProcess, openDb, putMail } from "../../src/store/db.ts";
import { handleNext, send, startProcess } from "../../src/store/inputs.ts";
import { bashPath, findShell, jobDir, killJob, startJob } from "../../src/tools/jobs.ts";
import { allMessages, fakeMemory, say, toolCall, use } from "../store/fixtures.ts";
import { res } from "../plain.ts";

const shell = findShell();
const skip = shell === null ? "找不到 Git for Windows 的 bash.exe" : false;
const started: { dir: string; n: number }[] = [];
const marks: string[] = [];
const newMark = (): string => {
  const m = `300.${Math.floor(1e8 + Math.random() * 9e8)}`;
  marks.push(m);
  return m;
};

function pidsOf(mark: string): number[] {
  const script = `Get-CimInstance Win32_Process -Filter "CommandLine like '%${mark}%'" | Where-Object { $_.ProcessId -ne $PID } | ForEach-Object { $_.ProcessId }`;
  const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true });
  return out.split(/\s+/).filter((s) => /^\d+$/.test(s)).map(Number);
}

after(async () => {
  // 测试失败时可能留下没结束的任务：按目录结束，再按命令行里的随机标记扫。
  for (const j of started) await killJob(j.dir, j.n).catch(() => {});
  for (const m of marks) {
    const pids = pidsOf(m);
    if (pids.length > 0) spawn("taskkill", ["/F", "/T", ...pids.flatMap((p) => ["/PID", String(p)])], { windowsHide: true, stdio: "ignore" });
  }
  await sleep(500);
});

async function until<T>(what: string, fn: () => T | false | undefined | null, ms = 60_000): Promise<T> {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(50)) {
    const v = fn();
    if (v) return v;
  }
  assert.fail(`等不到：${what}`);
}

interface Env {
  dir: string;
  home: string;
  work: string;
  presets: string;
  tools: string;
  dbPath: string;
  pipe: string;
  faux: ReturnType<typeof fauxProvider>;
  models: ReturnType<typeof createModels>;
}

function setup(t: TestContext): Env {
  const dir = mkdtempSync(join(tmpdir(), "tau-jobs-svc-"));
  const [home, work, presets] = ["home", "work", "presets"].map((d) => join(dir, d)) as [string, string, string];
  for (const d of [home, work, presets]) mkdirSync(d);
  const faux = fauxProvider({ models: [{ id: "m", contextWindow: 200_000 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  writeFileSync(join(presets, "dev.md"), `---\nworkdir: ${work}\nmodel: ${faux.getModel().provider}/m\ntools: bash\n---\n你是测试助手。\n`);
  return { dir, home, work, presets, tools: join(dir, "tools"), dbPath: join(dir, "tau.db"), pipe: `\\\\.\\pipe\\tau-test-jobs-${process.pid}-${Math.random().toString(16).slice(2)}`, faux, models };
}

/** 在库里造进程 p1，它有任务 2（`command`，真的在 home 里起）。`stopped`：它是被停止时等着 bash，所以任务标着 stopping，进程停在 idle(stopped)；否则是放手以后 idle(done)。 */
async function seed(env: Env, command: string, stopped = false): Promise<{ dir: string }> {
  const db = openDb(env.dbPath);
  const memory = fakeMemory();
  const preset = loadPreset(env.presets, "dev", env.models, env.tools);
  startProcess(db, memory, "p1", preset, "开始", Date.now());
  if (stopped) {
    handleNext(db, memory, Date.now());
    putMail(db, "p1", { kind: "modelResult", n: 1, outcome: { status: "ok", message: use(toolCall("c1", "bash", { command })) } });
    handleNext(db, memory, Date.now());
    send(db, "p1", { kind: "stop" });
    handleNext(db, memory, Date.now());
  } else {
    const replies = [use(toolCall("c1", "bash", { command })), say("放手了")];
    const actions: Actions = {
      callModel: async () => replies.shift()!,
      runTool: async (job) => ({ ...res("[任务还在运行]"), job: { n: job.effect.n, state: "running", seen: 0 } }),
    };
    const exec = createExecutor(db, actions);
    for (;;) {
      if (handleNext(db, memory, Date.now())) continue;
      const run = exec.startNext();
      if (!run) break;
      await run;
    }
  }
  const p = loadProcess(db, "p1")!;
  assert.deepEqual(p.jobs?.map((j) => [j.n, j.stopping === true]), [[2, stopped]]);
  assert.equal(p.phase.tag, "idle");
  db.close();
  const dir = jobDir(env.home, p.id, p.createdAt);
  started.push({ dir, n: 2 });
  startJob(dir, 2, command, { shell: shell ?? "", cwd: env.work, env: process.env });
  return { dir };
}

async function ask(pipe: string, req: Request): Promise<Reply[]> {
  const out: Reply[] = [];
  await request(pipe, req, (r) => out.push(r));
  return out;
}

/** 起服务。收尾：先关服务（库），再删临时目录；顺序反了，删不掉还开着的库，rmSync 的重试会卡住事件循环。 */
async function boot(env: Env, t: TestContext) {
  const svc = await serve({ pipe: env.pipe, dbPath: env.dbPath, presetsDir: env.presets, toolsDir: env.tools, models: env.models, memory: sqliteMemory, home: env.home });
  t.after(async () => {
    await svc.close();
    rmSync(env.dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 });
  });
  return svc;
}
const record = (db: DatabaseSync) => loadProcess(db, "p1")!;
const notices = (db: DatabaseSync) => allMessages(db, "p1").filter((m) => m.role === "user" && m.tau?.jobs !== undefined);
const mailboxEmpty = (db: DatabaseSync) => db.prepare("SELECT 1 FROM mailbox LIMIT 1").get() === undefined;

describe("服务和任务", { skip, timeout: 240_000 }, () => {
  test("9. 启动对账：任务已退出，通知叫醒上一轮 done 的进程", async (t) => {
    const env = setup(t);
    await seed(env, "echo hi; exit 3");
    env.faux.setResponses([fauxAssistantMessage(fauxText("收到通知"))]);
    const svc = await boot(env, t);
    await until("进程被叫醒、回到 idle", () => record(svc.db).jobs === undefined && record(svc.db).phase.tag === "idle" && mailboxEmpty(svc.db));
    const notes = notices(svc.db);
    assert.equal(notes.length, 1);
    const note = notes[0]!;
    assert.match(JSON.stringify(note), /任务 2 结束：退出码 3/);
    assert.ok(note.role === "user" && note.tau?.jobs?.length === 1);
    const j = note.role === "user" ? note.tau?.jobs?.[0] : undefined;
    assert.ok(j && j.n === 2 && j.outcome === "exited" && j.code === 3 && typeof j.ms === "number" && j.ms >= 0 && j.ms < 60_000, JSON.stringify(j));
    assert.deepEqual(record(svc.db).phase, { tag: "idle", ended: "done" });
    assert.match(JSON.stringify(allMessages(svc.db, "p1").at(-1)), /收到通知/); // 被叫醒：模型答了一句
  });

  test("10. 进程上一轮是 stopped：通知只记进段，不叫醒", async (t) => {
    const env = setup(t);
    const mark = newMark();
    await seed(env, `sleep ${mark}`, true);
    const svc = await boot(env, t);
    await until("通知写进段", () => record(svc.db).jobs === undefined && notices(svc.db).length === 1);
    assert.match(JSON.stringify(notices(svc.db)[0]), /任务 2 被结束/);
    assert.deepEqual(record(svc.db).phase, { tag: "idle", ended: "stopped" });
    assert.equal(allMessages(svc.db, "p1").at(-1)?.role, "user"); // 没有模型回复
    await until("命令被杀干净", () => pidsOf(mark).length === 0);
  });

  test("11. job_stop：任务的进程被杀干净，段里有“被结束”的通知", async (t) => {
    const env = setup(t);
    const mark = newMark();
    await seed(env, `sleep ${mark}`);
    env.faux.setResponses([fauxAssistantMessage(fauxText("知道了"))]);
    const svc = await boot(env, t);
    await until("命令在跑", () => pidsOf(mark).length > 0);
    assert.equal(record(svc.db).jobs?.length, 1);
    const replies = await ask(env.pipe, { op: "job_stop", process: "p1", job: 2 });
    assert.deepEqual(replies, [{ type: "receipt", process: "p1" }]);
    await until("通知写进段", () => record(svc.db).jobs === undefined && notices(svc.db).length === 1 && mailboxEmpty(svc.db) && record(svc.db).phase.tag === "idle");
    assert.match(JSON.stringify(notices(svc.db)[0]), /任务 2 被结束/);
    await until("命令被杀干净", () => pidsOf(mark).length === 0); // 锁放开时包装脚本已死，它的子进程可能还在被杀
    const missing = await ask(env.pipe, { op: "job_stop", process: "nope", job: 2 });
    assert.equal(missing[0]?.type, "error");
  });

  test("12. remove：有任务时拒绝；任务结束、通知处理以后能删", async (t) => {
    const env = setup(t);
    const mark = newMark();
    await seed(env, `sleep ${mark}`);
    env.faux.setResponses([fauxAssistantMessage(fauxText("知道了"))]);
    const svc = await boot(env, t);
    const refused = await ask(env.pipe, { op: "remove", process: "p1" });
    assert.equal(refused[0]?.type, "error");
    assert.match(refused[0]?.type === "error" ? refused[0].message : "", /1 个任务.*2.*先结束/);
    assert.ok(loadProcess(svc.db, "p1"));
    await ask(env.pipe, { op: "job_stop", process: "p1", job: 2 });
    await until("通知处理完", () => record(svc.db).jobs === undefined && mailboxEmpty(svc.db) && record(svc.db).phase.tag === "idle");
    assert.deepEqual(await ask(env.pipe, { op: "remove", process: "p1" }), [{ type: "receipt", process: "p1" }]);
    assert.equal(loadProcess(svc.db, "p1"), undefined);
  });

  test("13. 运行中到的通知不催正在等的调用；通知在下一个安全点写进段", async (t) => {
    const env = setup(t);
    const flag = join(env.dir, "go");
    await seed(env, `while [ ! -f ${bashPath(flag)} ]; do sleep 0.2; done; exit 0`);
    env.faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 6" })], { stopReason: "toolUse" }), fauxAssistantMessage(fauxText("收到"))]);
    const svc = await boot(env, t);
    const sent = ask(env.pipe, { op: "send", process: "p1", text: "跑个慢的" });
    await until("在等 bash", () => record(svc.db).phase.tag === "awaitingTool");
    writeFileSync(flag, "");
    await until("通知排进本轮", () => {
      const p = record(svc.db);
      return p.phase.tag === "awaitingTool" && p.phase.turn.notices?.length === 1;
    });
    const final = (await sent).at(-1);
    assert.deepEqual(final, { type: "final", reply: "收到", ended: "done" });
    const msgs = allMessages(svc.db, "p1");
    const result = msgs.findLast((m) => m.role === "toolResult")!;
    const text = JSON.stringify(result);
    assert.ok(!text.includes("有新的信在排队") && !text.includes("转入后台"), text); // 没有被催
    assert.match(text, /退出码 0/);
    const at = msgs.indexOf(result);
    assert.match(JSON.stringify(msgs[at + 1]), /任务 2 结束：退出码 0/); // 下一个安全点
    assert.equal(record(svc.db).jobs, undefined);
    assert.ok(existsSync(flag));
  });
});
