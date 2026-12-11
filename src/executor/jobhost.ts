// 真的 JobHost：任务在磁盘上（见 src/tools/jobs.ts）。执行器只认 JobHost 接口，不直接碰磁盘。
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { jobDir, jobFiles, killJob, probe, sweepJobs, winPath } from "../tools/jobs.ts";
import type { JobHost } from "./executor.ts";

const TAIL_BYTES = 4096;
const SWEEP_AGE_MS = 7 * 24 * 3600 * 1000;

/** 输出文件的最后 `TAIL_BYTES` 字节，按 UTF-8 解码；从中间切开时丢掉开头半个字符。文件不存在是空串。 */
function readTail(file: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    let from = 0;
    if (size > len) while (from < len && (buf[from]! & 0xc0) === 0x80) from++; // 续字节：半个字符
    return buf.subarray(from).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** `home` 默认是用户目录；测试指到临时目录。 */
export function createJobHost(home: string = os.homedir()): JobHost {
  const dir = (p: { id: string; createdAt: number }) => jobDir(home, p.id, p.createdAt);
  return {
    probe: (p, n) => probe(dir(p), n),
    kill: (p, n) => killJob(dir(p), n),
    output(p, n) {
      const log = jobFiles(dir(p), n).log;
      return { log: winPath(log), tail: readTail(log) };
    },
    sweep: () => sweepJobs(path.join(home, ".tau", "extras", "shell"), Date.now() - SWEEP_AGE_MS),
  };
}
