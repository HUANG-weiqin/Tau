// 后台命令的 log 有两处：老 bg_run 留下的 extras/bg/<进程 ID>-<名字>.log（只为看还没结束的老进程）；
// bash 的任务 extras/shell/<进程 ID>.<createdAt>/<n>.log，退出码在旁边的 <n>.exit（D117）。
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import path from "node:path";

const TAIL_BYTES = 8 * 1024;
const EXIT_SCAN_BYTES = 64 * 1024;
/** 每个进程最多列最近的这么多个任务：现在每条命令都是任务，都有 log。 */
const TASKS_MAX = 20;

export interface BgLog {
  process: string;
  name: string;
  /** 相对 extras 目录的路径，界面上显示。 */
  file: string;
  size: number;
  mtime: number;
  tail: string;
  exit: number | null;
}

function readTail(file: string, size: number, bytes: number): string {
  const len = Math.min(size, bytes);
  const buf = Buffer.alloc(len);
  const fd = openSync(file, "r");
  try {
    readSync(fd, buf, 0, len, size - len);
  } finally {
    closeSync(fd);
  }
  let start = 0;
  // 从中间截断时，丢掉开头不完整的 UTF-8 字符。
  if (size > len) while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

/** 取最后一行 `[后台任务 <名字>] 退出码 N` 的 N。 */
export function parseExit(text: string): number | null {
  let exit: number | null = null;
  for (const l of text.split(/\r?\n/)) {
    const m = /^\[后台任务 .+\] 退出码 (-?\d+)\s*$/.exec(l);
    if (m) exit = Number(m[1]);
  }
  return exit;
}

/** 任务的退出码文件：完整匹配才算（D117）；没有或不完整是 null。 */
function readExitFile(file: string): number | null {
  try {
    const t = readFileSync(file, "utf8");
    return /^-?\d+\n$/.test(t) ? Number(t) : null;
  } catch {
    return null;
  }
}

/** `exit` 不给就从 log 末尾认旧的 `[后台任务 …] 退出码 N` 行（老 bg_run）。 */
function entry(process: string, name: string, file: string, shown: string, exit?: number | null): BgLog {
  const st = statSync(file);
  if (!st.isFile()) throw new Error("不是文件");
  return { process, name, file: shown, size: st.size, mtime: st.mtimeMs, tail: readTail(file, st.size, TAIL_BYTES), exit: exit !== undefined ? exit : parseExit(readTail(file, st.size, EXIT_SCAN_BYTES)) };
}

const names = (dir: string): string[] => {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
};

export function listBgLogs(home: string, processes: string[]): BgLog[] {
  const extras = path.join(home, "extras");
  const bg = names(path.join(extras, "bg"));
  const out: BgLog[] = [];
  for (const process of processes) {
    const found: [string, string, string, number | null | undefined][] = []; // 名字、文件、显示的路径、退出码（undefined 是从 log 末尾认）
    for (const f of bg.filter((n) => n.startsWith(`${process}-`) && n.endsWith(".log"))) found.push([f.slice(process.length + 1, -4), path.join(extras, "bg", f), `bg/${f}`, undefined]);
    // 进程目录名是 <进程 ID>.<createdAt>：进程 ID 会被复用，新旧进程各一个目录，都列。
    for (const d of names(path.join(extras, "shell")).filter((n) => n.startsWith(`${process}.`) && /^\d+$/.test(n.slice(process.length + 1)))) {
      const shellDir = path.join(extras, "shell", d);
      const tasks = names(shellDir).filter((n) => /^\d+\.log$/.test(n)).sort((x, y) => Number.parseInt(x) - Number.parseInt(y)).slice(-TASKS_MAX);
      for (const f of tasks) found.push([f.slice(0, -4), path.join(shellDir, f), `shell/${d}/${f}`, readExitFile(path.join(shellDir, `${f.slice(0, -4)}.exit`))]);
    }
    for (const [name, file, shown, exit] of found) {
      try {
        out.push(entry(process, name, file, shown, exit));
      } catch {
        // 读的时候文件没了：跳过。
      }
    }
  }
  return out;
}
