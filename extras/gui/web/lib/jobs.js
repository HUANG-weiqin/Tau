// @ts-check
// 任务（D117）的纯函数：认通知、认放手的结果，一律看内核写在消息上的 `tau`，不看文字前缀。
// 库里旧段的完成通知（带 `[后台任务 …]` 前缀的用户的信）是另一回事：只为旧段，由 `lib/messages.js` 的 `bgName` 认。

/**
 * 任务结束的通知（内核写的用户消息，不是信）带的 `tau.jobs`；不是通知返回 null。
 * 换段后的第一条也会带着 `jobs`（旧段的通知并进来），它不是通知，所以排除。
 * @param {any} m
 * @returns {{ n: number, command: string, outcome: string, code?: number, ms?: number }[] | null}
 */
export function noticeJobs(m) {
  if (m?.role !== "user" || m.tau?.handoff === true) return null;
  const jobs = m.tau?.jobs;
  return Array.isArray(jobs) && jobs.length > 0 ? jobs : null;
}

/**
 * 工具结果带的 `tau.job`：`running` 是 bash 放了手（命令成了任务 n），`ended` 是这个结果结束了任务 n（job_wait 接住的，或 bash 等到了结束）。没有或不合格返回 null。
 * @param {any} m
 * @returns {{ n: number, state: "running" | "ended" } | null}
 */
export function resultJob(m) {
  const j = m?.role === "toolResult" ? m.tau?.job : null;
  if (!j || !Number.isSafeInteger(j.n) || (j.state !== "running" && j.state !== "ended")) return null;
  return { n: j.n, state: j.state };
}

/**
 * 正在等的那次工具调用的副作用编号：进程在等工具时，是投影阶段的 `n`（D117）；别的阶段、旧服务没给 `n` 时 null。
 * 等的是 bash 时它就是这条命令的任务号，输出在 `<n>.log`。不在这里猜调用是不是 bash：编号进程内唯一，
 * 不是 bash 就没有这个文件，桥的 `job/read` 回 404。按名字猜会和内核解析工具名的规则走岔。
 * @param {{ phase?: { tag?: string, n?: number, [k: string]: unknown } } | null | undefined} self 投影的 `self`
 * @returns {number | null}
 */
export function waitingJob(self) {
  const ph = self?.phase;
  return ph?.tag === "awaitingTool" && Number.isSafeInteger(ph.n) ? /** @type {number} */ (ph.n) : null;
}

/**
 * 进程的 `createdAt`，也就是任务目录名 `<进程 ID>.<createdAt>` 里的那一段：投影的 `now - self.age`，整数，精确。算不出来返回 null。
 * @param {{ now?: number, self?: { age?: number } }} projection
 * @returns {number | null}
 */
export function jobsCreatedAt(projection) {
  const t = (projection?.now ?? NaN) - (projection?.self?.age ?? NaN);
  return Number.isSafeInteger(t) && t >= 0 ? t : null;
}
