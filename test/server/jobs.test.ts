// D117：服务认识任务。真的服务、真的 JobHost、真的命令；任务文件放在临时的 home 里，不碰 ~/.tau，不连真的管道。
// 前半部分（第 3 步）：库里的“有任务的进程”由存储层的函数和假动作造出来；后半部分（第 4 步）：真的 bash、job_wait 经执行器和服务跑起来。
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
import type { FauxResponseFactory } from "@earendil-works/pi-ai";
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

// D117 第 4 步：真的 bash、job_wait 经执行器和服务跑起来。模型是 faux，按上下文里的消息决定下一步，所以几个进程可以共用一份回复队列。
type Ctx = Parameters<FauxResponseFactory>[0];
const textOfMsg = (m: Ctx["messages"][number] | undefined): string => {
  const c = (m as { content?: unknown } | undefined)?.content;
  return typeof c === "string" ? c : Array.isArray(c) ? c.map((b: { type: string; text?: string }) => (b.type === "text" ? (b.text ?? "") : "")).join("") : "";
};
/** 最后一条用户消息之后的工具结果数，和最后一条工具结果的文字。 */
function afterUser(c: Ctx): { results: number; last: string } {
  const at = c.messages.findLastIndex((m) => m.role === "user");
  const rs = c.messages.slice(at + 1).filter((m) => m.role === "toolResult");
  return { results: rs.length, last: textOfMsg(rs.at(-1)) };
}
const lastUser = (c: Ctx): string => textOfMsg(c.messages.findLast((m) => m.role === "user"));
const call = (name: string, args: Record<string, string | number>) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const say2 = (text: string) => fauxAssistantMessage(fauxText(text));
const jobNo = (text: string): number => Number(/job 填 (\d+)/.exec(text)?.[1]);
const messagesOf = (db: DatabaseSync, id: string) => allMessages(db, id);
const roles = (db: DatabaseSync, id: string): string[] => messagesOf(db, id).map((m) => (m.role === "assistant" ? (m.content.some((c) => c.type === "toolCall") ? "assistant+call" : "assistant") : m.role === "user" && m.tau?.jobs !== undefined ? "notice" : m.role));

describe("bash 放手、job_wait、停止（真的工具）", { skip, timeout: 240_000 }, () => {
  test("14. 完整的一圈：放手、这一轮结束、命令跑完，通知叫醒进程；self.jobs 在放手后有它、通知后没有", async (t) => {
    const env = setup(t);
    env.faux.setResponses(Array.from({ length: 20 }, () => (c: Ctx) => {
      const { results } = afterUser(c);
      if (lastUser(c).includes("任务 ")) return say2("收到通知");
      return results === 0 ? call("bash", { command: "sleep 3; echo hi", timeout: 1 }) : say2("放手了，等通知");
    }));
    const svc = await boot(env, t);
    const replies = await ask(env.pipe, { op: "start", preset: "dev", id: "p1", text: "跑一个慢命令" });
    assert.deepEqual(replies.at(-1), { type: "final", reply: "放手了，等通知", ended: "done" });
    const [job] = record(svc.db).jobs ?? [];
    assert.ok(job && job.command === "sleep 3; echo hi", JSON.stringify(record(svc.db).jobs));
    const ps = (await ask(env.pipe, { op: "ps" }))[0];
    const self = ps?.type === "ps" ? ps.processes.find((p) => p.self.id === "p1")?.self : undefined;
    assert.deepEqual(self?.jobs?.map((j) => [j.n, j.command]), [[job.n, "sleep 3; echo hi"]], "放手以后 self.jobs 有它");
    await until("通知叫醒进程、回到 idle", () => record(svc.db).jobs === undefined && record(svc.db).phase.tag === "idle" && mailboxEmpty(svc.db) && roles(svc.db, "p1").length === 6);
    assert.deepEqual(roles(svc.db, "p1"), ["user", "assistant+call", "toolResult", "assistant", "notice", "assistant"]);
    const msgs = messagesOf(svc.db, "p1");
    const result = msgs[2]!;
    assert.deepEqual(result.role === "toolResult" ? result.tau?.job : undefined, { n: job.n, state: "running", own: true });
    assert.match(textOfMsg(result as never), new RegExp(`\\[任务 ${job.n} 还在运行\\] 已经等了 1 秒。\\n输出文件：`));
    const note = msgs[4]!;
    assert.deepEqual(note.role === "user" ? note.tau?.jobs?.map(({ ms: _ms, ...j }) => j) : undefined, [{ n: job.n, command: "sleep 3; echo hi", outcome: "exited", code: 0 }]);
    assert.match(textOfMsg(note as never), new RegExp(`^（任务 ${job.n} 结束：退出码 0，用时 .*\\n命令：sleep 3; echo hi\\n输出文件：.*\\nhi\\n$`, "s"));
    assert.match(JSON.stringify(msgs[5]), /收到通知/);
    const after = (await ask(env.pipe, { op: "ps" }))[0];
    assert.ok(after?.type === "ps" && !("jobs" in after.processes.find((p) => p.self.id === "p1")!.self), "通知以后 self.jobs 没有这个键");
  });

  test("15. job_wait 让这一轮不结束：等回信的发信人在命令结束以后才收到回信，没有通知", async (t) => {
    const env = setup(t);
    writeFileSync(join(env.presets, "asker.md"), `---\nworkdir: ${env.work}\nmodel: ${env.faux.getModel().provider}/m\ntools: read\n---\n你是提问者。\n`);
    const done = join(env.work, "flag.txt");
    env.faux.setResponses(Array.from({ length: 30 }, () => (c: Ctx) => {
      if (textOfMsg(c.messages[0]).includes("提问者")) return say2("收到");
      if (!lastUser(c).includes("跑慢命令")) return say2("待命");
      const { results, last } = afterUser(c);
      if (results === 0) return call("bash", { command: "sleep 4; echo hi; echo x > flag.txt", timeout: 1 });
      if (results === 1) return call("job_wait", { job: jobNo(last), timeout: 60 });
      return say2(`命令做完了，${last.includes("hi") ? "输出是 hi" : "没有输出"}`);
    }));
    const svc = await boot(env, t);
    await ask(env.pipe, { op: "start", preset: "asker", id: "a", text: "你好" });
    await ask(env.pipe, { op: "start", preset: "dev", id: "p1", text: "待命" });
    const finalReply = ask(env.pipe, { op: "send", process: "p1", text: "跑慢命令", from: "a", reply: true });
    await until("p1 在等 job_wait", () => roles(svc.db, "p1").filter((r) => r === "assistant+call").length === 2 && record(svc.db).phase.tag === "awaitingTool");
    assert.equal(existsSync(done), false, "命令还没跑完");
    await sleep(500);
    assert.ok(!JSON.stringify(messagesOf(svc.db, "a")).includes("命令做完了"), "命令没跑完，回信不能先到");
    await finalReply;
    assert.equal(existsSync(done), true);
    await until("回信到了提问者", () => JSON.stringify(messagesOf(svc.db, "a")).includes("命令做完了"));
    assert.match(JSON.stringify(messagesOf(svc.db, "a")), /命令做完了，输出是 hi/);
    assert.deepEqual(notices(svc.db), [], "job_wait 接住了结果，没有通知");
    assert.equal(record(svc.db).jobs, undefined);
    const wait = messagesOf(svc.db, "p1").findLast((m) => m.role === "toolResult")!;
    assert.deepEqual(wait.role === "toolResult" ? wait.tau?.job : undefined, { n: wait.role === "toolResult" ? wait.tau?.job?.n : 0, state: "ended" });
    assert.match(textOfMsg(wait as never), /^hi\n\[任务 \d+ 已结束，退出码 0\]$/);
  });

  test("16. 连锁的回归：第二条命令等的时候第一条结束，第二条没有被催，通知在安全点写进段", async (t) => {
    const env = setup(t);
    env.faux.setResponses(Array.from({ length: 20 }, () => (c: Ctx) => {
      const results = c.messages.filter((m) => m.role === "toolResult").length; // 通知也是用户消息，这里数整个上下文
      // 第二条等第一条留下的记号再多等 3 秒：先后不靠两个 sleep 的差。机器忙时 bash 启动会卡几秒，靠时间差会反过来。
      if (results === 0) return call("bash", { command: "sleep 2; echo first; touch first.done", timeout: 0 });
      if (results === 1) return call("bash", { command: "while [ ! -f first.done ]; do sleep 0.2; done; sleep 3; echo second", timeout: 60 });
      return say2("都好了");
    }));
    const svc = await boot(env, t);
    const replies = await ask(env.pipe, { op: "start", preset: "dev", id: "p1", text: "连着跑两条" });
    assert.deepEqual(replies.at(-1), { type: "final", reply: "都好了", ended: "done" });
    assert.deepEqual(roles(svc.db, "p1"), ["user", "assistant+call", "toolResult", "assistant+call", "toolResult", "notice", "assistant"]);
    const msgs = messagesOf(svc.db, "p1");
    assert.equal(textOfMsg(msgs[4] as never), "second\n[退出码 0]", "第二条没有被催：没有“有新的信在排队”，也没有放手");
    assert.match(textOfMsg(msgs[5] as never), /^（任务 \d+ 结束：退出码 0/);
    assert.equal(record(svc.db).jobs, undefined);
    assert.deepEqual(notices(svc.db).length, 1);
  });

  test("17. 人的信照旧催（D104）：等 bash 时来信，约 1 秒放手，信在安全点并进段；命令照跑", async (t) => {
    const env = setup(t);
    env.faux.setResponses(Array.from({ length: 20 }, () => (c: Ctx) => {
      const { results } = afterUser(c);
      if (lastUser(c).includes("插话")) return say2("看到插话了");
      return results === 0 ? call("bash", { command: "echo go; sleep 6", timeout: 60 }) : say2("放手后继续");
    }));
    const svc = await boot(env, t);
    const first = ask(env.pipe, { op: "start", preset: "dev", id: "p1", text: "跑" });
    await until("在等 bash", () => loadProcess(svc.db, "p1")?.phase.tag === "awaitingTool");
    await sleep(300);
    const sent = Date.now();
    void ask(env.pipe, { op: "send", process: "p1", text: "插话" });
    await until("放手的结果", () => messagesOf(svc.db, "p1").some((m) => m.role === "toolResult"), 8_000);
    assert.ok(Date.now() - sent < 4_000, `用了 ${Date.now() - sent} 毫秒`);
    const result = messagesOf(svc.db, "p1").find((m) => m.role === "toolResult")!;
    assert.match(textOfMsg(result as never), /^(go\n)?有新的信在排队，没等满 timeout 就先返回了。\n\[任务 \d+ 还在运行\]/);
    assert.equal(messagesOf(svc.db, "p1")[messagesOf(svc.db, "p1").indexOf(result) + 1]?.role, "user", "信紧跟工具结果");
    await first;
    await until("命令结束的通知也到了", () => notices(svc.db).length === 1, 30_000);
  });

  test("18. 停止：等 bash 时 stop，命令被杀干净，段尾是“任务 n 被结束”的通知，进程停在 idle(stopped)", async (t) => {
    const env = setup(t);
    const mark = newMark();
    env.faux.setResponses(Array.from({ length: 10 }, () => () => call("bash", { command: `echo s > s.txt; sleep ${mark}`, timeout: 60 })));
    const svc = await boot(env, t);
    const first = ask(env.pipe, { op: "start", preset: "dev", id: "p1", text: "跑" });
    await until("命令开始执行", () => existsSync(join(env.work, "s.txt")));
    await until("命令的进程在", () => pidsOf(mark).length > 0);
    await ask(env.pipe, { op: "stop", process: "p1" });
    assert.deepEqual((await first).at(-1), { type: "final", reply: "", ended: "stopped" });
    await until("命令被杀干净", () => pidsOf(mark).length === 0, 60_000);
    await until("通知写进段", () => record(svc.db).jobs === undefined && notices(svc.db).length === 1 && mailboxEmpty(svc.db));
    assert.match(JSON.stringify(notices(svc.db)[0]), /任务 \d+ 被结束/);
    assert.deepEqual(record(svc.db).phase, { tag: "idle", ended: "stopped" });
    assert.equal(messagesOf(svc.db, "p1").at(-1)?.role, "user", "进程没有被叫醒");
  });
  test("19. 任务在模型调用期间结束、通知已排进本轮，模型这次回复正好 job_wait 它：结果只出现一处，之后没有这个任务的通知", async (t) => {
    const env = setup(t);
    const gate = Promise.withResolvers<void>();
    env.faux.setResponses(Array.from({ length: 20 }, () => async (c: Ctx) => {
      const results = c.messages.filter((m) => m.role === "toolResult").length;
      if (results === 0) return call("bash", { command: "sleep 1; echo hi", timeout: 0 });
      if (results === 1) {
        await gate.promise; // 拖住这次模型调用，让命令在它期间结束
        return call("job_wait", { job: jobNo(afterUser(c).last), timeout: 30 });
      }
      return say2("看过了");
    }));
    const svc = await boot(env, t);
    const finished = ask(env.pipe, { op: "start", preset: "dev", id: "p1", text: "跑" });
    t.after(() => gate.resolve()); // 失败时也放开，免得挂住
    await until("放手以后在等模型", () => (loadProcess(svc.db, "p1")?.jobs?.length ?? 0) === 1 && loadProcess(svc.db, "p1")?.phase.tag === "awaitingModel");
    await until("命令结束的通知排进本轮", () => {
      const p = record(svc.db);
      return p.jobs === undefined && p.phase.tag === "awaitingModel" && p.phase.turn.notices?.length === 1;
    });
    gate.resolve();
    assert.deepEqual((await finished).at(-1), { type: "final", reply: "看过了", ended: "done" });
    assert.deepEqual(roles(svc.db, "p1"), ["user", "assistant+call", "toolResult", "assistant+call", "toolResult", "assistant"], "没有通知消息");
    const msgs = messagesOf(svc.db, "p1");
    const wait = msgs[4]!;
    assert.deepEqual(wait.role === "toolResult" ? wait.tau?.job : undefined, { n: wait.role === "toolResult" ? wait.tau?.job?.n : 0, state: "ended" });
    assert.match(textOfMsg(wait as never), /^hi\n\[任务 \d+ 已结束，退出码 0\]$/);
    assert.deepEqual(notices(svc.db), []);
    assert.equal(record(svc.db).jobs, undefined);
  });

  test("20. 任务号的事实：前台跑完的 bash，结果带 tau.job ended；命令在跑时，watch 的阶段 n 和 output 事件的 n 是同一个数，输出文件在那个目录", async (t) => {
    const env = setup(t);
    env.faux.setResponses(Array.from({ length: 20 }, () => (c: Ctx) => {
      const { results } = afterUser(c);
      if (lastUser(c).includes("慢")) return results === 0 ? call("bash", { command: "echo go; sleep 3; echo end", timeout: 60 }) : say2("慢的好了");
      return results === 0 ? call("bash", { command: "echo hi", timeout: 60 }) : say2("好了");
    }));
    const svc = await boot(env, t);
    const quick = await ask(env.pipe, { op: "start", preset: "dev", id: "q", text: "跑" });
    assert.deepEqual(quick.at(-1), { type: "final", reply: "好了", ended: "done" });
    const result = messagesOf(svc.db, "q").find((m) => m.role === "toolResult")!;
    const tj = result.role === "toolResult" ? result.tau?.job : undefined;
    assert.ok(tj && typeof tj.n === "number" && tj.state === "ended", JSON.stringify(tj));

    const seen: Reply[] = [];
    await ask(env.pipe, { op: "start", preset: "dev", id: "p1", text: "待命" });
    const watching = request(env.pipe, { op: "watch", process: "p1", messages: true }, (r) => seen.push(r));
    await until("快照", () => seen.length > 0);
    const first = ask(env.pipe, { op: "send", process: "p1", text: "跑慢的" });
    t.after(() => void watching.catch(() => {}));
    const out = await until("output 事件", () => seen.find((r) => r.type === "text" && r.kind === "output"));
    const n = out.type === "text" ? out.n : -1;
    const upd = await until("等工具的 update 带 n", () => seen.find((r) => r.type === "update" && r.self.phase.tag === "awaitingTool" && r.self.phase.n === n));
    assert.ok(upd.type === "update");
    const ps = (await ask(env.pipe, { op: "ps" }))[0];
    const v = ps?.type === "ps" ? ps.processes.find((p) => p.self.id === "p1") : undefined;
    assert.ok(v && v.self.phase.tag === "awaitingTool" && v.self.phase.n === n, JSON.stringify(v?.self.phase));
    const log = join(jobDir(env.home, "p1", v.now - v.self.age), `${n}.log`);
    await until("输出文件存在", () => existsSync(log));
    assert.deepEqual((await first).at(-1), { type: "final", reply: "慢的好了", ended: "done" });
  });

  test("21. 模型用 cmd 写命令：记下的命令、通知的“命令：”行、tau.jobs 和 self.jobs 都是执行器实际跑的那条", async (t) => {
    const env = setup(t);
    env.faux.setResponses(Array.from({ length: 20 }, () => (c: Ctx) => {
      const { results } = afterUser(c);
      if (lastUser(c).includes("任务 ")) return say2("收到通知");
      return results === 0 ? call("bash", { cmd: "sleep 3; echo hi", timeout: 1 }) : say2("放手了，等通知");
    }));
    const svc = await boot(env, t);
    await ask(env.pipe, { op: "start", preset: "dev", id: "p1", text: "跑一个慢命令" });
    const [job] = record(svc.db).jobs ?? [];
    assert.equal(job?.command, "sleep 3; echo hi");
    const ps = (await ask(env.pipe, { op: "ps" }))[0];
    const self = ps?.type === "ps" ? ps.processes.find((p) => p.self.id === "p1")?.self : undefined;
    assert.deepEqual(self?.jobs?.map((j) => j.command), ["sleep 3; echo hi"]);
    await until("通知写进段", () => record(svc.db).jobs === undefined && roles(svc.db, "p1").length === 6);
    const note = messagesOf(svc.db, "p1")[4]!;
    assert.deepEqual(note.role === "user" ? note.tau?.jobs?.map((j) => j.command) : undefined, ["sleep 3; echo hi"]);
    assert.match(textOfMsg(note as never), /\n命令：sleep 3; echo hi\n/);
  });

  test("22. fork 以后任务号不撞：抄来的任务在新进程里 job_wait 答“没有任务”，新进程自己的命令编号更大", async (t) => {
    const env = setup(t);
    env.faux.setResponses(Array.from({ length: 30 }, () => (c: Ctx) => {
      const { results, last } = afterUser(c);
      const u = lastUser(c);
      if (u.includes("跑慢的")) return results === 0 ? call("bash", { command: "sleep 30", timeout: 1 }) : say2("放手了");
      if (u.includes("问旧任务")) return results === 0 ? call("job_wait", { job: Number(/\d+/.exec(u)![0]), timeout: 0 }) : say2("答：" + last);
      if (u.includes("跑新的")) return results === 0 ? call("bash", { command: "echo new", timeout: 60 }) : say2("新的好了");
      return say2("待命");
    }));
    const svc = await boot(env, t);
    await ask(env.pipe, { op: "start", preset: "dev", id: "p1", text: "跑慢的" });
    const n = record(svc.db).jobs![0]!.n;
    const forked = (await ask(env.pipe, { op: "fork", process: "p1" }))[0]!;
    assert.equal(forked.type, "receipt");
    const id = forked.type === "receipt" ? forked.process : "";
    assert.equal(loadProcess(svc.db, id)!.lastEffect, record(svc.db).lastEffect, "沿用源进程的编号");
    const asked = await ask(env.pipe, { op: "send", process: id, text: `问旧任务 ${n}` });
    assert.match((asked.at(-1) as { reply: string }).reply, new RegExp(`没有任务 ${n}`));
    await ask(env.pipe, { op: "send", process: id, text: "跑新的" });
    const result = messagesOf(svc.db, id).findLast((m) => m.role === "toolResult" && m.tau?.job !== undefined);
    assert.ok(result?.role === "toolResult" && result.tau!.job!.n > n, JSON.stringify(result));
    await ask(env.pipe, { op: "stop", process: "p1" }).catch(() => {});
  });
});
