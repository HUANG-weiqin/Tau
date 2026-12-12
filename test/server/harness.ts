// 服务硬杀类测试（kill.test.ts、jobs-soak.test.ts）共用的辅助：起子进程里的真服务、发请求、杀、做恢复检查。
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import { request } from "../../src/cli/main.ts";
import { createExecutor } from "../../src/executor/executor.ts";
import type { Actions } from "../../src/executor/executor.ts";
import { effectOf } from "../../src/kernel/decide.ts";
import type { Reply, Request } from "../../src/protocol.ts";
import { loadProcess, loadSegment, openDb } from "../../src/store/db.ts";
import { effectRows, mailbox } from "../store/fixtures.ts";
import { assertStoreInvariants } from "../store/invariants.ts";

export interface Child {
  proc: ChildProcess;
  stderr: string[];
  exit: Promise<void>;
}

/** 恢复检查只做恢复：执行器一旦开始动作就是错的。 */
const refuse: Actions = {
  callModel() {
    throw new Error("恢复检查不应开始模型调用");
  },
  runTool() {
    throw new Error("恢复检查不应开始工具");
  },
};

// 子进程的临时目录：硬杀留下的 bash pgid 文件跟着测试目录一起删。
let childTemp = tmpdir();
export function setChildTemp(dir: string): void {
  childTemp = dir;
}

export function launch(script: string, args: string[], env: NodeJS.ProcessEnv = {}): Child {
  const proc = spawn(process.execPath, [script, ...args], { stdio: ["pipe", "ignore", "pipe"], windowsHide: true, env: { ...process.env, TEMP: childTemp, TMP: childTemp, ...env } });
  const stderr: string[] = [];
  proc.stderr?.setEncoding("utf8").on("data", (d: string) => stderr.push(d));
  return { proc, stderr, exit: new Promise((resolve) => proc.once("exit", () => resolve())) };
}

export function alive(c: Child): boolean {
  return c.proc.exitCode === null && c.proc.signalCode === null;
}

/** 硬杀：taskkill /F 直接结束，子进程里什么代码都不会再跑。`tree`：连进程树一起（默认）；不带时只杀服务，命令活下来。等它真的退出。 */
export async function hardKill(c: Child, tree = true): Promise<void> {
  assert.ok(alive(c), `服务自己退出了：\n${c.stderr.join("")}`);
  await new Promise((resolve) => spawn("taskkill", ["/PID", String(c.proc.pid), ...(tree ? ["/T"] : []), "/F"], { stdio: "ignore", windowsHide: true }).on("close", resolve));
  await c.exit;
}

/** 发一条请求，收下全部回复，直到服务关闭连接（最终回复之后，或者服务被杀）。连不上时返回 null。 */
export async function exchange(pipe: string, req: Request, onReceipt?: (id: string) => void): Promise<Reply[] | null> {
  const out: Reply[] = [];
  try {
    await request(pipe, req, (r) => {
      out.push(r);
      if (r.type === "receipt") onReceipt?.(r.process);
    });
  } catch {
    return null;
  }
  const error = out.find((r) => r.type === "error");
  if (error) throw new Error(`服务拒绝了 ${JSON.stringify(req)}：${JSON.stringify(error)}`);
  return out;
}

/** 等管道接受连接，并且服务能回答 ps。serve() 在回答任何请求之前已经做完启动恢复。 */
export async function ready(c: Child, pipe: string): Promise<void> {
  for (const end = Date.now() + 10_000; ; await sleep(20)) {
    assert.ok(alive(c), `服务启动时退出了：\n${c.stderr.join("")}`);
    if ((await exchange(pipe, { op: "ps" }))?.[0]?.type === "ps") return;
    assert.ok(Date.now() < end, "服务 10 秒内没有开始回答请求");
  }
}

/** 服务已死：测试自己打开库，看崩溃点，再做启动恢复，检查恢复之后、执行器开始之前的状态。返回崩溃时在运行的副作用。 */
export function checkRecovery(dbPath: string): { running: string[]; pending: number; mail: number } {
  const db = openDb(dbPath);
  try {
    assertStoreInvariants(db);
    const rows = effectRows(db);
    const running = rows
      .filter((r) => r.status === "running")
      .map((r) => {
        const p = loadProcess(db, r.id);
        const e = p && effectOf(p, loadSegment(db, p));
        return e?.kind === "runTool" ? e.call.name : "model";
      });
    createExecutor(db, refuse);
    const after = effectRows(db);
    assert.deepEqual(after.filter((r) => r.status === "running"), [], "恢复之后还有 running 行");
    assert.equal(after.length, rows.length - running.length, "恢复只删 running 行，pending 行不动");
    assertStoreInvariants(db);
    return { running, pending: after.length, mail: mailbox(db).length };
  } finally {
    db.close();
  }
}
