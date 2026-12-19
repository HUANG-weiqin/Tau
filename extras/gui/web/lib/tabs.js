// @ts-check
// 详情栏的选项卡编号。聚焦进程四页：概况、目标、改动、任务；聚焦项目三页：概况、分支、任务。
// `app.tab` 是页的序号（从 0 起），换聚焦的种类时按页的意思换算，不按序号照搬。

/** 进程的四页。 */
export const PROC_TAB = /** @type {const} */ ({ overview: 0, goal: 1, changes: 2, jobs: 3 });
/** 项目的三页。 */
export const PROJ_TAB = /** @type {const} */ ({ overview: 0, branches: 1, jobs: 2 });

/** 这种聚焦最大的页序号。 @param {"process" | "project" | "none"} kind */
export const tabMax = (kind) => (kind === "process" ? PROC_TAB.jobs : PROJ_TAB.jobs);

/**
 * 换了聚焦的种类时，页跟着意思走：任务还是任务，改动对分支，目标对概况。
 * @param {number} tab
 * @param {"process" | "project" | "none"} from
 * @param {"process" | "project" | "none"} to
 */
export function carryTab(tab, from, to) {
  if (from === to || to === "none" || from === "none") return Math.max(0, Math.min(tabMax(to), tab));
  if (to === "process") return [PROC_TAB.overview, PROC_TAB.changes, PROC_TAB.jobs][Math.max(0, Math.min(2, tab))] ?? 0;
  return [PROJ_TAB.overview, PROJ_TAB.overview, PROJ_TAB.branches, PROJ_TAB.jobs][Math.max(0, Math.min(3, tab))] ?? 0;
}
