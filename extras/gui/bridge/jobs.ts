// 任务的输出文件（D117）：`<home>/extras/shell/<进程 ID>.<createdAt>/<n>.log`，退出码在旁边的 `<n>.exit`。
// 只看磁盘，不连服务。路径只由校验过的三样拼出：进程 ID、createdAt、任务号。
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { HttpError } from "./util.ts";

/** 一次最多读这么多字节；`limit` 省略也是它。 */
export const READ_MAX_BYTES = 256 * 1024;
/** 最小的 `limit`：UTF-8 一个字符最多 4 字节，再小一次读不出一个完整的字符，续读会原地不动。 */
const READ_MIN_BYTES = 4;
/** `job/list` 最多回最近的这么多个任务。 */
export const LIST_MAX = 200;

export interface JobEntry {
  n: number;
  size: number;
  mtime: number;
  exit: number | null;
}

export interface JobChunk {
  /** 文字，不含被切坏的 UTF-8 字符。 */
  data: string;
  /** `data` 实际开始的字节位置：请求的位置落在字符中间时比请求的大（最多 3）。 */
  offset: number;
  /** `data` 结束的字节位置，续读用它。 */
  next: number;
  /** 读的那一刻文件的大小。 */
  size: number;
  exit: number | null;
}

/** 任务的退出码文件：完整匹配 `^-?\d+\n$` 才算；没有或不完整是 null。 */
export function readExitFile(file: string): number | null {
  try {
    const t = readFileSync(file, "utf8");
    return /^-?\d+\n$/.test(t) ? Number(t) : null;
  } catch {
    return null;
  }
}

/** 进程 ID：不空，不是 `.` 和 `..`，不含 `\ / : \0`。 */
function checkProcess(v: unknown): string {
  if (typeof v !== "string" || v === "" || v === "." || v === ".." || /[\\/:\0]/.test(v)) throw new HttpError(400, "process 必须是进程 ID");
  return v;
}

function checkInt(v: unknown, name: string, min: number): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min) throw new HttpError(400, `${name} 必须是不小于 ${min} 的整数`);
  return v;
}

/** 进程的任务目录；拼出来的路径必须在 `<home>/extras/shell/` 下面。 */
function jobDir(home: string, body: Record<string, unknown>): string {
  const root = path.resolve(home, "extras", "shell");
  const dir = path.resolve(root, `${checkProcess(body.process)}.${checkInt(body.createdAt, "createdAt", 0)}`);
  if (path.dirname(dir) !== root) throw new HttpError(400, "路径不合法");
  return dir;
}

const names = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/** 一个进程的任务：按任务号排，最近的 `LIST_MAX` 个。只看磁盘，不带输出内容。 */
export function listJobs(home: string, body: Record<string, unknown>): { jobs: JobEntry[] } {
  const dir = jobDir(home, body);
  const ns = names(dir).flatMap((f) => (/^[1-9]\d*\.log$/.test(f) && Number.isSafeInteger(Number.parseInt(f)) ? [Number.parseInt(f)] : [])).sort((a, b) => a - b).slice(-LIST_MAX);
  const jobs: JobEntry[] = [];
  for (const n of ns) {
    try {
      const st = statSync(path.join(dir, `${n}.log`));
      if (st.isFile()) jobs.push({ n, size: st.size, mtime: st.mtimeMs, exit: readExitFile(path.join(dir, `${n}.exit`)) });
    } catch {
      // 读的时候文件没了（7 天清理）：跳过。
    }
  }
  return { jobs };
}

const isCont = (b: number): boolean => (b & 0xc0) === 0x80;

/**
 * 读 `<n>.log` 的一段。`offset` 省略是从头；负数是从末尾往前这么多字节（不够就从头）；超过末尾当作末尾。
 * `limit` 省略是 `READ_MAX_BYTES`，超了按它，小于 4 当 4。文件不在是 404。文件在读的时候变长是正常的：大小取读的那一刻。
 * `data` 的两头都落在字符边界上：开头在字符中间就往后挪（`offset` 回实际位置）；结尾在字符中间就往前收，
 * 文件末尾只写了半个字符也一样（`next` 回收完的位置，写全以后从它续读）。
 */
export function readJob(home: string, body: Record<string, unknown>): JobChunk {
  const dir = jobDir(home, body);
  const n = checkInt(body.n, "n", 1);
  const offset = body.offset === undefined ? 0 : checkInt(body.offset, "offset", Number.MIN_SAFE_INTEGER);
  const limit = body.limit === undefined ? READ_MAX_BYTES : Math.min(Math.max(checkInt(body.limit, "limit", 1), READ_MIN_BYTES), READ_MAX_BYTES);
  let fd: number;
  try {
    fd = openSync(path.join(dir, `${n}.log`), "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new HttpError(404, "没有这个任务的输出文件");
    throw e;
  }
  let buf: Buffer;
  let start: number;
  let size: number;
  try {
    size = fstatSync(fd).size;
    start = Math.min(offset < 0 ? Math.max(0, size + offset) : offset, size);
    // 多读几个字节：用来判断两头有没有落在字符中间。
    buf = Buffer.alloc(Math.min(size - start, limit + 6));
    let got = 0;
    while (got < buf.length) {
      const r = readSync(fd, buf, got, buf.length - got, start + got);
      if (r === 0) break;
      got += r;
    }
    buf = buf.subarray(0, got);
  } finally {
    closeSync(fd);
  }
  let a = 0;
  if (start > 0) while (a < 3 && a < buf.length && isCont(buf[a]!)) a++;
  const want = Math.min(a + limit, buf.length);
  let e = want;
  if (e < buf.length) {
    // 后面还有字节：它是续字节，说明 e 落在字符中间，退到这个字符的开头。
    if (isCont(buf[e]!)) {
      let b = e;
      while (b > a && isCont(buf[b]!)) b--;
      if (b > a) e = b;
    }
  } else if (start + e === size) {
    // 读到了文件末尾：末尾是没写全的字符就不回它。
    for (let k = 1; k <= 3 && e - k >= a; k++) {
      const c = buf[e - k]!;
      if (isCont(c)) continue;
      if ((c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : c >= 0xc0 ? 2 : 1) > k) e -= k;
      break;
    }
  }
  return { data: buf.subarray(a, e).toString("utf8"), offset: start + a, next: start + e, size, exit: readExitFile(path.join(dir, `${n}.exit`)) };
}
