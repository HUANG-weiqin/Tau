// D117 任务的浸泡测试：真服务一边跑一批 bash 命令，一边被随机硬杀（只杀服务，不带 /T，命令活下来）、重启。
// 预言机是磁盘上的两个 log，不是“发了哪些信”：信可能因为模型调用被中断而没变成命令。
// 每条启动过的命令：只启动一次，一定跑完，结束的汇报恰好一次（工具结果带 ended，或者一条通知），退出码对。
// 环境变量 TAU_SOAK=<倍数>：信的总数和硬杀次数乘上去，手动长跑用。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { loadProcesses, openDb } from "../../src/store/db.ts";
import { bashPath, killJob, probe } from "../../src/tools/jobs.ts";
import { allMessages, effectRows, mailbox, rng } from "../store/fixtures.ts";
import "../home.ts";
import { assertStoreInvariants } from "../store/invariants.ts";
import { alive, checkRecovery, exchange, hardKill, launch, ready, setChildTemp } from "./harness.ts";
import type { Child } from "./harness.ts";

const SEED = 20261212;
const SOAK = Math.max(1, Number(process.env.TAU_SOAK ?? 1) || 1);
const KILLS = Math.round(3 * SOAK);
const PROCESSES = 3;
const FINAL_LETTERS = 2;
const CHILD_JOBS = join(import.meta.dirname, "child-jobs.ts");
const WHERE = `种子 ${SEED}，轮数 ${KILLS} 次硬杀（TAU_SOAK=${SOAK}）`;

interface Proc {
  idx: number;
  id: string;
  name: string;
  next: number;
  counter: number;
  random: () => number;
}

/** 父进程发出的一封信。`receipt`：服务回了回执，也就是它已经写进库。 */
interface Sent {
  process: string;
  text: string;
  receipt: boolean;
}

/** 上一轮没有正常结束时，decide 在下一条消息前面加一段说明（kb-kernel 的常量）。它不是原文，先去掉。 */
const NOTE = /^（(上一轮被停止|上一轮的步数用完了|上一轮出错，没有做完：)/;

const idOf = (command: string): string => /echo (\d+) >>/.exec(command)?.[1] ?? `?${command}`;

test(`任务浸泡：随机硬杀服务、重启，每条启动过的命令只启动一次、跑完、恰好汇报一次、退出码对（种子 ${SEED}，TAU_SOAK=${SOAK}）`, { timeout: 180_000 * SOAK }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tau-soak-"));
  const work = join(dir, "work");
  const presets = join(dir, "presets");
  const logs = join(dir, "logs");
  for (const d of [work, presets, logs, join(dir, "tmp")]) mkdirSync(d);
  setChildTemp(join(dir, "tmp"));
  writeFileSync(join(presets, "k.md"), `---\nworkdir: ${work}\nmodel: faux/m\ntools: bash\n---\n你是测试助手。\n`);
  const startedLog = join(logs, "started.log");
  const finishedLog = join(logs, "finished.log");
  const pipe = `\\\\.\\pipe\\tau-test-soak-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const dbPath = join(dir, "tau.db");
  // 标记编进每条命令的 sleep 参数的小数部分：既是合法的参数，又是命令行里的标记，收尾时按它找。每次运行不同，不碰别人的进程。
  const mark = String(Math.floor(1e7 + Math.random() * 9e7));
  const shellRoot = join(homedir(), ".tau", "extras", "shell");
  const kids: Child[] = [];

  /** 任务目录里锁还占着的任务。 */
  const heldJobs = (): { dir: string; n: number }[] => {
    if (!existsSync(shellRoot)) return [];
    return readdirSync(shellRoot).flatMap((d) =>
      readdirSync(join(shellRoot, d)).flatMap((f) => {
        const m = /^(\d+)\.lock$/.exec(f);
        return m && probe(join(shellRoot, d), Number(m[1])).state === "running" ? [{ dir: join(shellRoot, d), n: Number(m[1]) }] : [];
      }),
    );
  };

  t.after(async () => {
    for (const c of kids) if (alive(c)) spawnSync("taskkill", ["/PID", String(c.proc.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    for (const j of heldJobs()) await killJob(j.dir, j.n).catch(() => {});
    const script = `Get-CimInstance Win32_Process -Filter "CommandLine like '%${mark}%'" | Where-Object { $_.ProcessId -ne $PID } | ForEach-Object { $_.ProcessId }`;
    const pids = (spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true }).stdout ?? "").split(/\s+/).filter((s) => /^\d+$/.test(s));
    if (pids.length > 0) spawnSync("taskkill", ["/F", "/T", ...pids.flatMap((p) => ["/PID", p])], { stdio: "ignore", windowsHide: true });
    await sleep(500);
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  const boot = async (): Promise<Child> => {
    const c = launch(CHILD_JOBS, [pipe, dbPath, presets]);
    kids.push(c);
    await ready(c, pipe);
    return c;
  };

  const random = rng(SEED);
  const codes = new Map<string, number>(); // 命令 id -> 它会返回的退出码
  const sent: Sent[] = [];
  const procs: Proc[] = [];

  /** 一封信：标签一行，加 1 到 2 行 CMD。每条命令：先记启动，睡一会儿，再记完成，按码退出。 */
  const compose = (p: Proc): string => {
    const lines: string[] = [];
    for (let i = 1 + Math.floor(p.random() * 2); i > 0; i--) {
      const id = `${mark}${p.idx}${String(p.counter++).padStart(6, "0")}`;
      const dur = 0.2 + p.random() * 2.8;
      const whole = Math.floor(dur);
      const tenth = Math.max(whole === 0 ? 2 : 0, Math.min(9, Math.floor((dur - whole) * 10)));
      const code = Math.floor(p.random() * 6);
      codes.set(id, code);
      const command = `echo ${id} >> '${bashPath(startedLog)}'; sleep ${whole}.${tenth}${id}; echo ${id} >> '${bashPath(finishedLog)}'; exit ${code}`;
      lines.push(`CMD ${JSON.stringify({ command, timeout: p.random() < 0.5 ? 1 : 2 })}`);
    }
    return `${p.name}-L${p.next++}\n${lines.join("\n")}`;
  };
  const post = (p: Proc): Promise<unknown> => {
    const s: Sent = { process: p.id, text: compose(p), receipt: false };
    sent.push(s);
    return exchange(pipe, { op: "send", process: p.id, text: s.text }, () => (s.receipt = true));
  };
  /** 一直给进程发信，间隔随机，不等回复：有的信到的时候它正在等 bash（催它放手）。 */
  const drive = async (p: Proc, live: { up: boolean }, pending: Promise<unknown>[]): Promise<void> => {
    while (live.up) {
      await sleep(p.random() * 1200);
      if (live.up) pending.push(post(p));
    }
  };

  const started = Date.now();
  let child = await boot();
  let pending: Promise<unknown>[] = [];
  for (let i = 0; i < PROCESSES; i++) {
    const p: Proc = { idx: i, id: "", name: `p${i}`, next: 0, counter: 0, random: rng(SEED + i + 1) };
    const s: Sent = { process: "", text: compose(p), receipt: false };
    sent.push(s);
    const got = Promise.withResolvers<void>();
    pending.push(
      exchange(pipe, { op: "start", preset: "k", text: s.text }, (id) => {
        s.process = p.id = id;
        s.receipt = true;
        got.resolve();
      }).finally(() => got.resolve()),
    );
    await got.promise;
    assert.ok(s.receipt, `${WHERE}：start ${s.text} 没有回执`);
    procs.push(p);
  }

  const kills: { delay: number; wait: number; running: string[]; pending: number; mail: number }[] = [];
  for (let k = 0; k < KILLS; k++) {
    const live = { up: true };
    const drivers = procs.map((p) => drive(p, live, pending));
    // 多数落在命令运行中；五分之一紧跟在重启之后，那时对账刚做完。
    const delay = Math.round(random() < 0.2 ? random() * 50 : 500 + random() * 2000);
    await sleep(delay);
    live.up = false;
    await hardKill(child, false); // 不带 /T：只杀服务，命令活下来
    await Promise.all(drivers);
    await Promise.all(pending);
    pending = [];
    const recovery = checkRecovery(dbPath);
    // 重启前等 0 到 2 秒，让一些命令在没人看着的时候跑完。服务不在时发信失败是正常的，只记下没有回执。
    const wait = Math.round(random() * 2000);
    pending.push(post(procs[Math.floor(random() * procs.length)]!));
    await sleep(wait);
    await Promise.all(pending);
    pending = [];
    kills.push({ delay, wait, ...recovery });
    child = await boot();
  }
  for (const [i, k] of kills.entries()) t.diagnostic(`第 ${i + 1} 次：服务就绪 ${k.delay} 毫秒后硬杀；崩溃点 running [${k.running.join(", ")}]；等 ${k.wait} 毫秒再重启；恢复后 pending ${k.pending} 行、信箱 ${k.mail} 条`);

  // 最后一次重启之后不再杀：每个进程再发几封信，然后让一切静止。
  const finals: Promise<unknown>[] = [];
  for (let i = 0; i < FINAL_LETTERS; i++) {
    for (const p of procs) {
      finals.push(post(p));
      await sleep(p.random() * 600);
    }
  }
  await Promise.all(finals);
  const quiet0 = Date.now();
  for (const end = Date.now() + 90_000; ; await sleep(100)) {
    const now = (await exchange(pipe, { op: "ps" }))?.[0];
    const calm = now?.type === "ps" && now.processes.length === procs.length && now.processes.every((v) => (v.self.jobs?.length ?? 0) === 0 && v.self.phase.tag === "idle");
    if (calm && heldJobs().length === 0) break;
    assert.ok(Date.now() < end, `${WHERE}：90 秒内没有静止：${JSON.stringify(now?.type === "ps" ? now.processes.map((v) => [v.self.phase.tag, v.self.jobs?.map((j) => j.n)]) : now)}；还占着锁的任务 ${JSON.stringify(heldJobs())}`);
  }
  t.diagnostic(`静止等待 ${Date.now() - quiet0} 毫秒`);
  await hardKill(child, false);

  // 预言机：两个 log。
  const lines = (file: string): string[] => (existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l !== "") : []);
  const startedIds = lines(startedLog);
  const finishedIds = lines(finishedLog);
  const startedSet = new Set(startedIds);
  // a. 库外副作用不自动重做：一条命令不会启动两次。
  const dup = startedIds.filter((id, i) => startedIds.indexOf(id) !== i);
  assert.deepEqual(dup, [], `${WHERE}：这些命令启动了不止一次`);
  assert.ok(startedIds.length > 0, `${WHERE}：一条命令也没有启动，这个测试什么也没证明`);
  for (const id of startedSet) assert.ok(codes.has(id), `${WHERE}：started.log 里有一条没发过的命令 ${id}`);
  // b. 没带 /T，启动了的命令都跑完。
  assert.deepEqual([...new Set(finishedIds)].sort(), [...startedSet].sort(), `${WHERE}：finished.log 和 started.log 不一致`);
  assert.equal(finishedIds.length, new Set(finishedIds).size, `${WHERE}：finished.log 里有重复`);

  const db = openDb(dbPath);
  try {
    assert.deepEqual(effectRows(db), [], WHERE);
    assert.deepEqual(mailbox(db), [], WHERE);
    const all = loadProcesses(db);
    assert.deepEqual(all.map((p) => p.id).sort(), procs.map((p) => p.id).sort(), WHERE);
    assertStoreInvariants(db);

    const ended = new Map<string, { process: string; text: string }[]>(); // 命令 id -> 带 ended 的工具结果
    const notified = new Map<string, { process: string; outcome: string; code?: number }[]>(); // 命令 id -> 通知里的项
    const owners = new Map<string, Set<string>>();
    const seenText = new Map<string, string[]>(); // 信的原文 -> 它出现的进程（每出现一次一项）
    const noticed = new Set<string>();
    let hurried = 0;
    let handedOff = 0;
    for (const p of all) {
      assert.equal(p.phase.tag, "idle", `${WHERE}：进程 ${p.id}`);
      assert.equal(p.jobs, undefined, `${WHERE}：进程 ${p.id} 还有任务`);
      const callCommand = new Map<string, string>();
      for (const m of allMessages(db, p.id)) {
        if (m.role === "assistant") {
          for (const c of m.content) {
            if (c.type !== "toolCall" || c.name !== "bash") continue;
            const command = String((c.arguments as { command?: unknown }).command);
            callCommand.set(c.id, command);
            const id = idOf(command);
            owners.set(id, (owners.get(id) ?? new Set()).add(p.id));
          }
        } else if (m.role === "toolResult") {
          const command = callCommand.get(m.toolCallId);
          if (command === undefined) continue;
          const text = m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
          if (m.tau?.job?.state === "running") {
            handedOff++;
            if (text.includes("有新的信在排队")) hurried++;
          }
          if (m.tau?.job?.state === "ended") ended.set(idOf(command), [...(ended.get(idOf(command)) ?? []), { process: p.id, text }]);
        } else if (m.role === "user") {
          if (m.tau?.jobs !== undefined && m.tau.handoff !== true) {
            // 内核写的任务通知：不是信。同一个进程里，同一个任务号只出现在一条通知里。
            for (const j of m.tau.jobs) {
              const key = `${p.id}#${j.n}`;
              assert.ok(!noticed.has(key), `${WHERE}：任务 ${key} 出现在不止一条通知里`);
              noticed.add(key);
              const id = idOf(j.command);
              notified.set(id, [...(notified.get(id) ?? []), { process: p.id, outcome: j.outcome, ...(j.code !== undefined ? { code: j.code } : {}) }]);
            }
            continue;
          }
          assert.equal(typeof m.content, "string", WHERE);
          const texts = String(m.content).split("\n\n");
          if (NOTE.test(texts[0]!)) texts.shift();
          for (const text of texts) seenText.set(text, [...(seenText.get(text) ?? []), p.id]);
        }
      }
    }

    // c. 结束的汇报恰好一次，退出码对。
    let viaResult = 0;
    let viaNotice = 0;
    for (const id of startedSet) {
      const own = owners.get(id);
      assert.ok(own?.size === 1, `${WHERE}：命令 ${id} 应该只出现在一个进程里：${JSON.stringify([...(own ?? [])])}`);
      const e = ended.get(id) ?? [];
      const n = notified.get(id) ?? [];
      assert.equal(e.length + n.length, 1, `${WHERE}：命令 ${id}（进程 ${[...own][0]}，退出码应为 ${codes.get(id)}）的结束应该汇报恰好一次，实际：工具结果带 ended ${e.length} 次，通知 ${n.length} 条 ${JSON.stringify(n)}`);
      if (e[0]) {
        viaResult++;
        const m = /\[退出码 (-?\d+)\]\s*$/.exec(e[0].text);
        assert.ok(m, `${WHERE}：命令 ${id} 的工具结果没有退出码：${e[0].text}`);
        assert.equal(Number(m[1]), codes.get(id), `${WHERE}：命令 ${id} 的工具结果退出码不对`);
      } else {
        viaNotice++;
        assert.deepEqual(n[0], { process: [...own][0], outcome: "exited", code: codes.get(id) }, `${WHERE}：命令 ${id} 的通知不对`);
      }
    }
    // d. lost（没留下退出码）只允许出现在没有启动的命令上。
    for (const [id, items] of notified) {
      for (const it of items) if (it.outcome === "lost") assert.ok(!startedSet.has(id), `${WHERE}：启动过的命令 ${id} 在进程 ${it.process} 里被报成 lost`);
    }

    // e. 有回执的信恰好在段里出现一次；没发过的信不该出现。
    const byText = new Map(sent.map((s) => [s.text, s]));
    for (const [text, where] of seenText) {
      const s = byText.get(text);
      assert.ok(s, `${WHERE}：工作段里有一条没发过的用户消息：${text}`);
      assert.deepEqual(where, [s.process], `${WHERE}：${text} 应该在进程 ${s.process} 里恰好出现一次`);
    }
    const receipted = sent.filter((s) => s.receipt);
    assert.deepEqual(receipted.filter((s) => !seenText.has(s.text)).map((s) => s.text), [], `${WHERE}：拿到回执的信丢了`);
    t.diagnostic(`发出 ${sent.length} 封信，${receipted.length} 封有回执；启动 ${startedSet.size} 条命令（工具结果直接带回 ${viaResult} 条，通知 ${viaNotice} 条）；放手 ${handedOff} 次，其中被信催的 ${hurried} 次；总耗时 ${Date.now() - started} 毫秒`);
  } finally {
    db.close();
  }
});
