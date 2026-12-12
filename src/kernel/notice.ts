// 任务结果通知的文字（D117）。纯函数。
import { utf8Bytes } from "./derive.ts";
import { unreachable } from "./types.ts";
import type { Notice } from "./types.ts";

/** 通知里输出的最后几行最多多少字节（D117）：`decide` 不信执行器给的长度。 */
export const NOTICE_TAIL_MAX_BYTES = 4096;

/** 时长的写法：47 秒、3 分 12 秒、2 小时 5 分。负数当 0。 */
function spanText(ms: number): string {
  const s = Math.floor(Math.max(0, ms) / 1000);
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
  return `${Math.floor(s / 3600)} 小时 ${Math.floor(s / 60) % 60} 分`;
}

/** 输出的最后几行：整段（含开头的 `…` 行）最多 `max` 字节，不切断码点；切过就从下一个换行之后开始，开头加一行 `…`。 */
export function tailOf(tail: string, max = NOTICE_TAIL_MAX_BYTES): string {
  if (utf8Bytes(tail) <= max) return tail;
  const mark = "…\n";
  let bytes = utf8Bytes(mark);
  let from = tail.length;
  for (const ch of [...tail].reverse()) {
    bytes += utf8Bytes(ch);
    if (bytes > max) break;
    from -= ch.length;
  }
  const kept = tail.slice(from);
  const nl = kept.indexOf("\n");
  return mark + (nl < 0 ? kept : kept.slice(nl + 1));
}

/** “没留下退出码”的统一说法：通知、bash、job_wait、job_stop 都用它。`lost` 随时会报，不一定有过重启，所以两种原因都写。 */
export const LOST_TEXT = "没有留下退出码：运行它的 shell 在命令结束前就没了（被结束，或者机器重启），结果不明";

/** 通知里输出文件路径最多多少字节，超了截掉加 `…`。 */
export const NOTICE_LOG_MAX_BYTES = 400;
/** 一条消息里全部通知的输出合计最多多少字节：k 个通知，每个最多 `min(NOTICE_TAIL_MAX_BYTES, 这个 / k)`。 */
export const NOTICES_TAIL_BYTES = 8192;

/** 任务结果通知的一段（D117）：括号里一行结论，命令，输出文件，输出的最后几行（最多 `tailMax` 字节，0 表示不附）。用时取执行器报的 `ms`。 */
export function noticeText(x: Notice, tailMax = NOTICE_TAIL_MAX_BYTES): string {
  const o = x.outcome;
  let head: string;
  let tail = "";
  switch (o.status) {
    case "exited":
      head = `（任务 ${x.n} 结束：退出码 ${o.code}，用时 ${spanText(o.ms)}）`;
      tail = o.tail;
      break;
    case "stopped":
      head = `（任务 ${x.n} 被结束，用时 ${spanText(o.ms)}）`;
      tail = o.tail;
      break;
    case "lost":
      head = `（任务 ${x.n} ${LOST_TEXT}）`;
      break;
    default:
      return unreachable(o);
  }
  return `${head}\n命令：${x.command}\n输出文件：${x.log}${tail === "" || tailMax <= 0 ? "" : `\n${tailOf(tail, tailMax)}`}`;
}
