import "../home.ts";
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { findShell, jobDir, jobFiles, killClosure, killJob, probe, startJob, sweepJobs } from "../../src/tools/jobs.ts";
import type { JobState } from "../../src/tools/jobs.ts";

// 只用临时目录，不碰真的 ~/.tau，不连命名管道。命令行带随机标记的进程由测试按标记找出来，收尾时结束。
const shell = findShell();
const skip = shell === null ? "找不到 Git for Windows 的 bash.exe" : false;
const root = mkdtempSync(path.join(os.tmpdir(), "tau-jobs-"));
// sleep 接受小数：随机的小数部分既是合法的参数，又是命令行里的标记。
const marks: string[] = [];
const newMark = (): string => {
  const m = `300.${Math.floor(1e8 + Math.random() * 9e8)}`;
  marks.push(m);
  return m;
};
const started: { dir: string; n: number }[] = [];
let seq = 0;
const freshDir = (name = `t${seq++}`): string => path.join(root, name);

function start(dir: string, n: number, command: string, env: NodeJS.ProcessEnv = process.env) {
  started.push({ dir, n });
  return startJob(dir, n, command, { shell: shell ?? "", cwd: os.tmpdir(), env });
}

/**
 * 命令行里带 `mark`、还活着的进程。
 * 列得出不算活着：被结束的进程，Windows 有时还会再列一阵（量到过 1.5 秒以上），这时它的进程号已经打不开。
 */
function pidsOf(mark: string): number[] {
  const script = `Get-CimInstance Win32_Process -Filter "CommandLine like '%${mark}%'" | Where-Object { $_.ProcessId -ne $PID } | ForEach-Object { $_.ProcessId }`;
  const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true });
  return out.split(/\s+/).filter((s) => /^\d+$/.test(s)).map(Number).filter(alive);
}
const killPids = (pids: number[]): void => {
  if (pids.length > 0) spawn("taskkill", ["/F", "/T", ...pids.flatMap((p) => ["/PID", String(p)])], { windowsHide: true, stdio: "ignore" });
};
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until<T>(what: string, fn: () => T | false | undefined | null, ms = 60_000): Promise<T> {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) {
    const v = fn();
    if (v) return v;
  }
  assert.fail(`等不到：${what}`);
}
const untilState = async (dir: string, n: number, state: JobState["state"], ms?: number): Promise<JobState> =>
  until(`任务 ${n} 变成 ${state}`, () => {
    const s = probe(dir, n);
    return s.state === state && s;
  }, ms);
const idOf = (dir: string, n: number) => until("身份文件", () => /^(\d+) (\d+) (\d+)\n$/.exec(readText(jobFiles(dir, n).id) ?? ""));
const readText = (file: string): string | null => (existsSync(file) ? readFileSync(file, "utf8") : null);

before(() => mkdirSync(root, { recursive: true }));

after(async () => {
  // 测试失败时可能留下没结束的任务和孤儿。
  for (const j of started) await killJob(j.dir, j.n).catch(() => {});
  for (const m of marks) killPids(pidsOf(m));
  await sleep(500);
  await rm(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 });
});

// 超时只防挂死。单独跑要两分多钟（结束进程的压力测试占一大半，每次结束约 1 秒），机器忙时再慢两三倍。
describe("jobs", { skip, timeout: 600_000 }, () => {
  for (const mode of ["kill", "exit"]) {
    test(`1. 父进程死了（${mode === "kill" ? "被强杀" : "自己 process.exit"}），任务还在，跑完退出码是对的`, async () => {
      const dir = freshDir();
      started.push({ dir, n: 1 });
      const helper = spawn(process.execPath, [path.join(import.meta.dirname, "jobs-helper.ts"), dir, "1", "sleep 3; exit 7", mode], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
      const gone = new Promise<void>((done) => helper.on("exit", () => done()));
      await new Promise<void>((ok, bad) => {
        helper.stdout.once("data", () => ok());
        helper.on("exit", () => bad(new Error("帮手没有打印 started 就退出了")));
      });
      assert.deepEqual(probe(dir, 1), { state: "running" });
      if (mode === "kill") spawn("taskkill", ["/F", "/PID", String(helper.pid)], { windowsHide: true, stdio: "ignore" });
      await gone;
      // 机器忙时杀帮手要好几秒，3 秒的命令可能已经跑完：只要求不是“没留下退出码”。它活过了父进程，由下面的退出码 7 证明。
      assert.notEqual(probe(dir, 1).state, "lost", "父进程死了，任务不能跟着死");
      const done = await untilState(dir, 1, "exited");
      assert.equal(done.state === "exited" && done.code, 7);
    });
  }

  test("2. 退出码的读法：空的、半截的、多行的都当没有", () => {
    const cases: [string | null, JobState["state"], number?][] = [
      ["", "lost"],
      ["12", "lost"],
      ["12\n", "exited", 12],
      ["-1\n", "exited", -1],
      ["abc\n", "lost"],
      ["1\n2\n", "lost"],
      [null, "lost"],
    ];
    for (const withLock of [false, true]) {
      const dir = freshDir();
      mkdirSync(dir, { recursive: true });
      const f = jobFiles(dir, 1);
      if (withLock) writeFileSync(f.lock, ""); // 锁文件在，但没人占着
      for (const [text, state, code] of cases) {
        rmSync(f.exit, { force: true });
        if (text !== null) writeFileSync(f.exit, text);
        const s = probe(dir, 1);
        assert.equal(s.state, state, JSON.stringify([text, withLock]));
        if (s.state === "exited") assert.equal(s.code, code);
      }
    }
  });

  test("3. 同编号的旧文件：在跑时不读旧退出码，跑完是新的", async () => {
    const dir = freshDir();
    mkdirSync(dir, { recursive: true });
    const f = jobFiles(dir, 5);
    writeFileSync(f.exit, "9\n");
    writeFileSync(f.id, "1 2 3\n");
    start(dir, 5, "sleep 2; exit 3");
    assert.deepEqual(probe(dir, 5), { state: "running" });
    assert.equal(existsSync(f.exit), false, "旧退出码已删");
    const done = await untilState(dir, 5, "exited");
    assert.equal(done.state === "exited" && done.code, 3);
  });

  test("4. 同编号的旧任务还活着：启动失败，旧任务不受影响", async () => {
    const dir = freshDir();
    start(dir, 5, "echo first; sleep 3; exit 5");
    await until("第一行输出", () => readText(jobFiles(dir, 5).log) === "first\n");
    const before = readText(jobFiles(dir, 5).id);
    assert.throws(() => start(dir, 5, "echo second; exit 6"), /还在运行/);
    assert.deepEqual(probe(dir, 5), { state: "running" });
    assert.equal(readText(jobFiles(dir, 5).id), before, "身份没被动");
    const done = await untilState(dir, 5, "exited");
    assert.equal(done.state === "exited" && done.code, 5);
    assert.equal(readText(jobFiles(dir, 5).log), "first\n", "输出没被截断");
  });

  test("5. 孤儿不占锁：只杀包装脚本，判定是没留下退出码", async () => {
    const dir = freshDir();
    const m = newMark();
    start(dir, 1, `sleep ${m} & wait`);
    const id = await idOf(dir, 1);
    await until("孤儿的前身（sleep）起来", () => pidsOf(m).length > 0);
    assert.deepEqual(probe(dir, 1), { state: "running" });
    spawn("taskkill", ["/F", "/PID", id[2] ?? ""], { windowsHide: true, stdio: "ignore" }); // 不带 /T
    await untilState(dir, 1, "lost", 30_000);
    assert.ok(pidsOf(m).length > 0, "孤儿还活着，所以这个测试测的是“孤儿不占锁”");
    assert.deepEqual(probe(dir, 1), { state: "lost" });
    killPids(pidsOf(m));
  });

  // 整棵树被杀、正好落在包装脚本 fork 子 shell 的那一刻：包装脚本死了，半生的子 shell 攥着继承来的锁不放。
  // 这里用测试自己独占打开锁文件来冒充它（和 startJob 同样的 O_EXLOCK 打开方式）。
  async function stuckHolder(n: number) {
    const dir = freshDir();
    const m = newMark();
    start(dir, n, `sleep ${m}`);
    const id = await idOf(dir, n);
    spawn("taskkill", ["/F", "/T", "/PID", id[2] ?? ""], { windowsHide: true, stdio: "ignore" });
    await until("锁放开", () => {
      try {
        closeSync(openSync(jobFiles(dir, n).lock, "r"));
        return true;
      } catch {
        return false;
      }
    }, 30_000);
    const fd = openSync(jobFiles(dir, n).lock, constants.O_RDWR | constants.O_CREAT | 0x10000000);
    return { dir, fd, m };
  }

  test("11. 包装脚本确定不在了、锁被别的东西攥着：判定是没留下退出码，不是在跑", async () => {
    const { dir, fd } = await stuckHolder(7);
    try {
      assert.throws(() => openSync(jobFiles(dir, 7).lock, "r"), "冒充的持锁者确实占着锁");
      assert.deepEqual(probe(dir, 7), { state: "lost" });
    } finally {
      closeSync(fd);
    }
  });

  test("12. 同样的局面，退出码文件有效：判定是已退出，码对", async () => {
    const { dir, fd } = await stuckHolder(8);
    try {
      writeFileSync(jobFiles(dir, 8).exit, "5\n");
      const s = probe(dir, 8);
      assert.equal(s.state === "exited" && s.code, 5);
    } finally {
      closeSync(fd);
    }
  });

  test("13. 同样的局面，killJob 很快返回：不等身份，不扫进程组", async () => {
    const { dir, fd } = await stuckHolder(9);
    try {
      const t0 = Date.now();
      await killJob(dir, 9);
      assert.ok(Date.now() - t0 < 2000, `用了 ${Date.now() - t0} 毫秒`);
    } finally {
      closeSync(fd);
    }
  });

  test("14. 身份还没写、锁占着：仍是在跑（不能因为读不出身份就下结论）", () => {
    const dir = freshDir();
    mkdirSync(dir, { recursive: true });
    const fd = openSync(jobFiles(dir, 10).lock, constants.O_RDWR | constants.O_CREAT | 0x10000000);
    try {
      assert.deepEqual(probe(dir, 10), { state: "running" });
    } finally {
      closeSync(fd);
    }
  });

  // 包装脚本死了、进程号被别的进程复用、锁又被半生的子 shell 占着：只有 Windows 进程号对得上，msys 进程号对不上，
  // 那不是它。killJob 不能对这棵无关的进程树 taskkill /T。
  test("15. 身份里的 Windows 进程号是无关的活进程、msys 进程号对不上：killJob 不杀它", async () => {
    const dir = freshDir();
    mkdirSync(dir, { recursive: true });
    const m = newMark();
    const other = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)", m], { stdio: "ignore", windowsHide: true });
    const f = jobFiles(dir, 15);
    writeFileSync(f.id, `999999 ${other.pid} 1\n`);
    const fd = openSync(f.lock, constants.O_RDWR | constants.O_CREAT | 0x10000000);
    try {
      await killJob(dir, 15);
      await sleep(500);
      assert.ok(alive(other.pid ?? 0), "无关的进程还活着");
    } finally {
      closeSync(fd);
      other.kill();
    }
  });

  test("6. 锁没被占着时不乱杀：身份里的进程号是无关的活进程", async () => {
    const dir = freshDir();
    mkdirSync(dir, { recursive: true });
    const m = newMark();
    const other = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", m], { stdio: "ignore", windowsHide: true });
    try {
      const f = jobFiles(dir, 2);
      writeFileSync(f.id, `${other.pid} ${other.pid} 1\n`);
      await killJob(dir, 2);
      writeFileSync(f.lock, "");
      await killJob(dir, 2);
      assert.ok(alive(other.pid ?? 0), "无关的进程还活着");
    } finally {
      other.kill();
    }
  });

  test("6b. 锁说不清（锁文件被 ACL 拒绝读取，打开报 EPERM）：probe 当在跑，killJob 和 sweepJobs 不动", async () => {
    const dir = freshDir();
    mkdirSync(dir, { recursive: true });
    const lock = jobFiles(dir, 2).lock;
    writeFileSync(lock, "");
    // 打开目录在 Windows 上成功，路径不存在是 ENOENT；能稳定造出“别的错”的只有 ACL：拒绝当前用户读。
    execFileSync("icacls", [lock, "/inheritance:r", "/deny", `${process.env.USERNAME}:(RX,RD,GR)`], { stdio: "ignore" });
    const m = newMark();
    const other = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", m], { stdio: "ignore", windowsHide: true });
    try {
      writeFileSync(jobFiles(dir, 2).id, `${other.pid} ${other.pid} 1\n`);
      writeFileSync(jobFiles(dir, 2).exit, "3\n");
      assert.deepEqual(probe(dir, 2), { state: "running" });
      await killJob(dir, 2);
      assert.ok(alive(other.pid ?? 0), "无关的进程还活着");
      sweepJobs(path.dirname(dir), Date.now() + 10_000);
      assert.ok(existsSync(jobFiles(dir, 2).exit), "说不清就不删");
    } finally {
      other.kill();
      execFileSync("icacls", [lock, "/reset"], { stdio: "ignore" });
    }
  });

  describe("7. 杀干净", () => {
    const command = (m: string): string => `sleep ${m} & sleep ${m} & node -e "setInterval(()=>{},1000)" ${m} & wait`;
    // 正好在结束那一刻创建的原生进程会漏掉（kb-tools 的“结束进程”，bash 工具也一样）。启动途中结束的测试只用 msys 程序。
    // 命令不停地起原生进程，像 npm 那样中间套一层 cmd：结束的那一刻总有新进程正在出生。
    const spawner = (dir: string, m: string): string => {
      const file = path.join(dir, `spawner-${m}.js`);
      const worker = bashPathOf(path.join(dir, `worker-${m}.js`));
      mkdirSync(dir, { recursive: true });
      writeFileSync(worker, "setTimeout(() => {}, 60000);\n");
      writeFileSync(file, `const { spawn } = require("node:child_process");
let n = 0;
const t = setInterval(() => {
  spawn("cmd.exe", ["/d", "/s", "/c", "node ${worker} " + process.argv[2]], { stdio: "ignore", windowsHide: true });
  if (++n >= 50) clearInterval(t);
}, 20);
`);
      return `node ${bashPathOf(file)} ${m}`;
    };
    const bashPathOf = (p: string): string => p.replace(/\\/g, "/");

    // 系统记的创建时间比 Node 的时钟快十几毫秒：刚起的进程，创建时间看上去比“现在”还晚。起点不能因此被当成别人的进程。
    test("killClosure：刚起的进程马上当起点，照样杀掉；它的子孙也一个不剩", async () => {
      for (let round = 0; round < 3; round++) {
        const m = newMark();
        const kids = `const {spawn}=require('node:child_process');for(let i=0;i<3;i++)spawn(process.execPath,['-e','setInterval(()=>{},1000)','${m}'],{stdio:'ignore'});setInterval(()=>{},1000)`;
        const parent = spawn(process.execPath, ["-e", kids, m], { stdio: "ignore", windowsHide: true });
        if (round > 0) await until("子进程都起来", () => pidsOf(m).length >= 4);
        await killClosure([String(parent.pid)], Date.now());
        assert.equal(alive(parent.pid ?? 0), false, `第 ${round} 轮：起点还活着`);
        await sleep(1000);
        const left = pidsOf(m);
        killPids(left);
        assert.deepEqual(left, [], `第 ${round} 轮漏网`);
      }
    });

    test("命令不停地起新的原生进程，随机时刻结束：一个不剩", async () => {
      // 四轮：实现时在草稿目录里另外量过四种真实命令各 30 轮，都是 0（D117 的“漏网的测量”）。
      for (let round = 0; round < 4; round++) {
        const dir = freshDir();
        const m = newMark();
        start(dir, 1, spawner(dir, m));
        await sleep(200 + Math.random() * 800);
        await killJob(dir, 1);
        await sleep(2000);
        const left = pidsOf(m);
        killPids(left);
        assert.deepEqual(left, [], `第 ${round} 轮漏网`);
      }
    });

    test("等命令的进程都起来以后结束", async () => {
      const dir = freshDir();
      const m = newMark();
      start(dir, 1, command(m));
      await until("三个进程都起来", () => pidsOf(m).length >= 3);
      await killJob(dir, 1);
      await untilState(dir, 1, "lost", 10_000);
      assert.deepEqual(pidsOf(m), []);
      await killJob(dir, 1); // 可以重复调
    });

    test("刚启动就结束，不等身份写好", async () => {
      // 命令里有原生 node，每一次都必须一个不剩：杀到不再有子孙为止。
      for (const delay of [0, 30, 120]) {
        for (let attempt = 0; attempt < 3; attempt++) {
          const dir = freshDir();
          const m = newMark();
          start(dir, 1, command(m));
          await sleep(delay);
          await killJob(dir, 1);
          await untilState(dir, 1, "lost", 10_000);
          const id = /^\d+ (\d+) \d+\n$/.exec(readText(jobFiles(dir, 1).id) ?? "")?.[1];
          if (id !== undefined) assert.equal(alive(Number(id)), false, "包装脚本已死");
          await sleep(1500); // 命令要是后起来，这时早该起来了
          const left = pidsOf(m);
          killPids(left);
          assert.deepEqual(left, [], `延迟 ${delay} 毫秒，第 ${attempt} 次：漏网`);
        }
      }
    });
  });

  test("8. 非 UTF-8 的 LANG 加中文路径", async () => {
    const dir = freshDir("任务 目录 测试");
    start(dir, 4, "exit 4", { ...process.env, LANG: "zh_CN.GBK" });
    const done = await untilState(dir, 4, "exited");
    assert.equal(done.state === "exited" && done.code, 4);
    assert.match(readText(jobFiles(dir, 4).id) ?? "", /^\d+ \d+ \d+\n$/);
    assert.equal(readText(jobFiles(dir, 4).exit), "4\n");
  });

  test("9. 输出和退出时刻", async () => {
    const dir = freshDir();
    const t0 = Date.now();
    start(dir, 1, "echo hi; exit 0");
    const done = await untilState(dir, 1, "exited");
    assert.equal(readText(jobFiles(dir, 1).log), "hi\n");
    assert.ok(done.state === "exited" && done.code === 0 && done.at >= t0 - 2000 && done.at <= Date.now() + 2000, JSON.stringify(done));
  });

  test("10. 什么文件都没有", async () => {
    const empty = freshDir();
    mkdirSync(empty, { recursive: true });
    assert.deepEqual(probe(empty, 3), { state: "lost" });
    await killJob(empty, 3);
    assert.deepEqual(probe(freshDir(), 3), { state: "lost" }, "目录也不存在");
    await killJob(freshDir(), 3);
  });

  test("11. 清理：只删旧的而且没在跑的；空目录也删", async () => {
    const shellRoot = freshDir("shell");
    const old = new Date(Date.now() - 2 * 3600_000);
    const aged = (dir: string, n: number): void => {
      for (const file of Object.values(jobFiles(dir, n))) {
        try {
          utimesSync(file, old, old);
        } catch {
          // 被占着的锁文件改不了时间也没关系：别的文件够旧，任务就算旧
        }
      }
    };
    const dirOld = path.join(shellRoot, "old.1");
    mkdirSync(dirOld, { recursive: true });
    for (const file of Object.values(jobFiles(dirOld, 1))) writeFileSync(file, "x");
    aged(dirOld, 1);
    const dirBusy = path.join(shellRoot, "busy.1");
    start(dirBusy, 1, "sleep 600");
    await idOf(dirBusy, 1);
    aged(dirBusy, 1);
    const dirNew = path.join(shellRoot, "new.1");
    mkdirSync(dirNew, { recursive: true });
    for (const file of Object.values(jobFiles(dirNew, 1))) writeFileSync(file, "x");

    const cutoff = Date.now() - 3600_000;
    sweepJobs(shellRoot, cutoff);
    assert.equal(existsSync(dirOld), false, "旧的、没在跑的：连目录一起删");
    assert.ok(existsSync(jobFiles(dirBusy, 1).log) && existsSync(jobFiles(dirBusy, 1).lock), "在跑的不动");
    assert.ok(existsSync(jobFiles(dirNew, 1).log), "新的不动");

    await killJob(dirBusy, 1);
    await untilState(dirBusy, 1, "lost", 10_000);
    sweepJobs(shellRoot, Date.now() + 10_000); // 现在什么都算旧
    assert.deepEqual([existsSync(dirBusy), existsSync(dirNew), existsSync(shellRoot)], [false, false, true]);
    sweepJobs(path.join(shellRoot, "不存在"), Date.now()); // 出错不抛
  });

  test("12. 验锁：正常启动不抛“锁不起作用”", async () => {
    assert.equal(jobDir("C:\\h", "p-1", 5), path.join("C:\\h", ".tau", "extras", "shell", "p-1.5"));
    const dir = freshDir();
    const child = start(dir, 1, "exit 0");
    assert.ok(child.pid);
    const done = await untilState(dir, 1, "exited");
    assert.equal(done.state === "exited" && done.code, 0);
  });
});
