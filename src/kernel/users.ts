// 新段第一条开头的“用户原话块”（D116）。只收用户和其他进程的原文；条目结构化存在第一条的 tau.users 里，往下带直接读它，不解析渲染出来的文字。纯函数。
import { USERS_TITLE } from "./context.ts";
import { briefOf, utf8Bytes } from "./derive.ts";
import type { Content, Message, UserEntry } from "./types.ts";

/** 整块（含标题）最多多少字节。 */
export const USERS_MAX_BYTES = 16 * 1024;
/** 单条最多多少字节，超了从中间截。 */
export const USER_ENTRY_MAX_BYTES = 4096;
/** 存进 tau.users 的条目合计最多多少字节；更旧的丢掉，只记条数。 */
export const USERS_STORE_MAX_BYTES = 64 * 1024;
/** 找不到原文、也没有图片的信，条目写这一句。 */
export const LOST_ENTRY = "（原文没能保留）";

const omitLine = (n: number): string => `（更早的原话省略了 ${n} 条）`;
const blocksOf = (m: Message): readonly Content[] => (typeof m.content === "string" ? [{ type: "text", text: m.content }] : (m.content as readonly Content[]));
const textOf = (m: Message): string => blocksOf(m).find((c) => c.type === "text")?.text ?? "";
/** 库里 D117 以前的后台任务退出信。新通知只看 tau.jobs。 */
export const isNotice = (body: string): boolean => /^\[后台任务 [0-9a-f]{6}\] 退出码 -?\d+$/.test(body.split("\n", 1)[0]!);
export const userLine = (e: UserEntry): string => `[${e.seg}:${e.i}] ${e.from === undefined ? "用户：" : `信（来自 ${e.from}）：`}${e.text}`;

/** 超长时取开头和结尾，中间写省略说明（字节数）。 */
function cutMid(s: string, n: number): string {
  if (utf8Bytes(s) <= n) return s;
  const marker = (k: number) => `（中间省略 ${k} 字节，原文用 history_dump 查）`;
  const half = Math.floor((n - utf8Bytes(marker(99999999))) / 2);
  if (half <= 0) return briefOf(s, n);
  const head = briefOf(s, half);
  const tail = [...briefOf([...s].reverse().join(""), half)].reverse().join("");
  return head + marker(utf8Bytes(s) - utf8Bytes(head) - utf8Bytes(tail)) + tail;
}

/**
 * 第 0 到 `end` 条消息（所在段号 `seq`）里用户和信的原文，旧的在前。后台任务的退出通知不算。
 * 每封信至少记一条：位置丢了（第一条被 clip 截过）或消息没有文字时，有图片写“[图片]”，否则写 `LOST_ENTRY`。
 */
export function userEntries(seg: readonly Message[], end: number, seq: number): UserEntry[] {
  const out: UserEntry[] = [];
  for (let i = 0; i < end; i++) {
    const m = seg[i]!;
    if (m.role !== "user" || m.tau?.near === true || (m.tau?.jobs !== undefined && m.tau.handoff !== true)) continue;
    const text = textOf(m);
    const image = blocksOf(m).some((c) => c.type === "image");
    const handoff = m.tau?.handoff === true;
    const letters = (m.tau?.letters ?? []).filter((l) => handoff || l.at !== undefined);
    if (letters.length === 0 && !handoff) {
      const raw = blocksOf(m).map((c) => (c.type === "text" ? c.text : "[图片]")).join("\n");
      if (!isNotice(raw)) out.push({ seg: seq, i, text: cutMid(raw, USER_ENTRY_MAX_BYTES) });
    }
    for (const l of letters) {
      // 有位置、正文却是空的、又没有图片的信（子进程出错时寄来的空回信）没有话，不记；只有位置丢了才写 LOST_ENTRY。
      const body = (l.at === undefined ? "" : text.slice(l.at[0], l.at[1])) || (image ? "[图片]" : l.at === undefined ? LOST_ENTRY : "");
      if (body === "") continue;
      if (isNotice(body)) continue;
      out.push({ seg: seq, i, ...(l.from.kind === "user" ? {} : { from: l.from.id }), text: cutMid(body, USER_ENTRY_MAX_BYTES) });
    }
  }
  return out;
}

/**
 * 要存进新段第一条的条目：上一段第一条的 tau.users 加上这一段自己的，旧的在前；合计超过 USERS_STORE_MAX_BYTES 时从旧的丢，丢掉的条数记进 omitted。
 * 上一段第一条没写块时条目也在 tau.users 里，所以不会丢。旧格式的第一条没有 tau.users：它那一段的话只在它的简略视图里。
 */
export function collectUsers(seg: readonly Message[], end: number, seq: number, budget: number) {
  const first = seg[0];
  const prev = first?.role === "user" && first.tau?.handoff === true ? first.tau : undefined;
  // 上一段的条目不可能指到本段或以后。fork 复制的首条是例外：旧段没复制，
  // 这些原话在本进程的出处是第 1 段第 0 条。只改新条目的位置，不改复制的消息。
  const older = (prev?.users ?? []).map((e) => e.seg < seq ? e : { ...e, seg: 1, i: 0 });
  const all = [...older, ...userEntries(seg, end, seq)];
  let omitted = prev?.usersOmitted ?? 0;
  let left = USERS_STORE_MAX_BYTES;
  let from = all.length;
  while (from > 0) {
    const cost = utf8Bytes(userLine(all[from - 1]!)) + 1;
    if (cost > left) break;
    left -= cost;
    from--;
  }
  omitted += from;
  const entries = all.slice(from);
  const block = usersBlock(entries, omitted, budget);
  // 以封为单位切，不按位置认：同一条消息可含多封信。刚被存储上限挤出去的也能摘录。
  const hidden = all.slice(0, from + block.from);
  return { entries, omitted, text: block.text, hidden };
}

/** 原话块只渲染 entries.slice(from)。从新往旧取，所有条目一视同仁，放不下就停。 */
export function usersBlock(entries: readonly UserEntry[], omitted: number, budget: number) {
  let left = budget - utf8Bytes(USERS_TITLE) - 1 - utf8Bytes(omitLine(9999999999)) - 1;
  let from = entries.length;
  while (from > 0) {
    const cost = utf8Bytes(userLine(entries[from - 1]!)) + 1;
    if (cost > left) break;
    left -= cost;
    from--;
  }
  const total = omitted + from;
  const text = from === entries.length ? "" : [USERS_TITLE, ...(total > 0 ? [omitLine(total)] : []), ...entries.slice(from).map(userLine)].join("\n");
  return { text, from };
}
