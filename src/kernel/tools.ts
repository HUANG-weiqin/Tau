// 工具描述是纯数据：名称、说明、参数，以及它是库内还是库外的副作用（见 .knowledge/kb-tools.md）。
import type { Tool } from "@earendil-works/pi-ai";
import type { PresetSnapshot, PresetTool } from "./types.ts";

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Tool["parameters"];
  /** 库内副作用在处理输入的事务里执行；库外的由执行器执行。 */
  inStore: boolean;
}

const tool = (name: string, description: string, properties: Record<string, object> = {}, required: string[] = [], inStore = true): ToolSpec =>
  ({ name, description, parameters: { type: "object", properties, required, additionalProperties: false }, inStore });

const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });

const READ = tool("read", "读取文件。文本每行带行号；图片（png、jpeg、gif、webp）直接给你看。相对路径按工作目录解析。用 offset 和 limit 控制读多少。",
  { path: str("文件路径"), offset: int("从第几行开始，从 1 计"), limit: int("最多读多少行") }, ["path"], false);

const WRITE = tool("write", "新建文件，或整体覆盖已有文件。", { path: str("文件路径"), content: str("完整的文件内容") }, ["path", "content"], false);

const EDIT = tool("edit", "把文件里的一段原文精确替换成新文本。不加 replaceAll 时，原文在文件里必须唯一。",
  { path: str("文件路径"), old: str("要替换的原文"), new: str("新文本"), replaceAll: { type: "boolean", description: "替换所有出现的位置" } }, ["path", "old", "new"], false);

const BASH = tool("bash",
  "在工作目录里运行一条 bash 命令（Git for Windows）。先等 timeout 秒（默认 60，最长 600，0 表示不等）：这么久里跑完了，结果就是输出和退出码；没跑完，工具先返回，命令照常运行，它成了一个任务，结果里写着任务号。任务结束时你会收到通知，不用自己查。想现在就等它，用 job_wait；想结束它，用 job_stop。不要用 sleep 等任务。输出太长时只回头尾，完整输出在输出文件里，用 read 读。等的时候来了新的信，最多再等 1 秒就先返回。没有标准输入。" +
    "命令从工作目录开始运行，不用先 cd 过去。路径用正斜杠，写 /c/Users/x 或 C:/Users/x，二选一，不要混成 /c/C:/Users/x；不要用反斜杠（bash 里它是转义）。read、write、edit 两种写法都认。PowerShell 的命令（Get-ChildItem、Get-Process 这类）bash 里没有，用 powershell -NoProfile -Command '…' 调用。",
  { command: str("要运行的命令"), timeout: int("最多等几秒，没跑完就先返回（命令照常运行），0 是不等") }, ["command"], false);

const JOB_WAIT = tool("job_wait",
  "等一个任务，也就是 bash 没等完的命令。先等 timeout 秒（默认 60，最长 600，0 表示只看一眼）。结果是上次看过以后新写出的输出，加退出码；还没跑完就写“还在运行”。已经结束的任务也能问，答的是退出码和最后的输出。等的时候来了新的信，最多再等 1 秒就先返回。",
  { job: int("任务号，bash 放手时结果里写着"), timeout: int("最多等几秒，0 是只看一眼") }, ["job"], false);

const JOB_STOP = tool("job_stop", "结束一个任务：它和它启动的所有进程都被结束。结果是上次看过以后新写出的输出。已经结束的任务，答的是退出码。", { job: int("任务号") }, ["job"], false);

/** 记忆的上限，按 UTF-8 字节算。由记忆的实现检查；视图按渲染后的文本算。 */
export const MEMORY_KEY_MAX_BYTES = 128;
export const MEMORY_VALUE_MAX_BYTES = 4096;
/** 给模型看的上限：工具描述、文档、handbook 都写这个数（D96）。 */
export const MEMORY_BRIEF_MAX_BYTES = 200;
/** 摘要实际能存下的字节数（D96）。超过就按码点截到这个长度、末尾加 `…`，不拒绝写入。不参与启动检查。 */
export const MEMORY_BRIEF_STORE_MAX_BYTES = 300;
export const MEMORY_VIEW_MAX_BYTES = 32 * 1024;
/** 上下文文件视图的上界（D72），按 UTF-8 字节算，整个视图都计入：标题行、段间空行和各种说明。参与启动检查，改它要先重算（见 kb-contract）。 */
export const CONTEXT_VIEW_MAX_BYTES = 24 * 1024;

const MEMORY = [
  tool("memory_get", "读取记忆库里一个键现在的值、摘要、更新日期和版本号。系统提示词里的记忆索引是开段时的快照，每行只有摘要；要看值，或拿到最新版本号，用这个工具。", { key: str("键") }, ["key"]),
  tool("memory_set",
    "写入一个键。version 是你读到的版本号；省略 version 表示这个键现在必须不存在。版本对不上时写入失败，结果里带最新值。" +
      `键最多 ${MEMORY_KEY_MAX_BYTES} 字节，值最多 ${MEMORY_VALUE_MAX_BYTES} 字节，摘要最多 ${MEMORY_BRIEF_MAX_BYTES} 字节，整个记忆视图最多 ${MEMORY_VIEW_MAX_BYTES} 字节（按 UTF-8 算）。` +
      "摘要显示在每次开段的记忆索引里，值改了就一起改摘要。" +
      "临时的内容（只对眼下这件事有用），键用 tmp. 开头，用完自己 memory_delete，索引里的更新日期能看出哪些过期了；长期的知识不用这个前缀。",
    { key: str("键"), value: str("值"), brief: str("摘要，一句话说清这个值是什么、什么时候该读它"), version: int("读到的版本号。新键没有，不要填") }, ["key", "value", "brief"]),
  tool("memory_edit",
    "把一个键的值里的一段原文精确替换成新文本，不用重发整个值。old 必须和值逐字一致，且在值里恰好出现一次；old 只取值的正文，不要带 memory_get 输出的前两行（键、版本、摘要）。version 是你读到的版本号（先 memory_get）；brief 不传则摘要不变，值的含义变了就一起改摘要。" +
      "版本对不上或原文不唯一时不写入。",
    { key: str("键"), old: str("要替换的原文"), new: str("新文本"), version: int("读到的版本号，必填"), brief: str("摘要，值的意思变了就一起改；不写就不变") }, ["key", "old", "new", "version"]),
  tool("memory_delete", "删除一个键。version 必须是你读到的版本号，对不上时失败，结果里带最新值。", { key: str("键"), version: int("读到的版本号") }, ["key", "version"]),
];

/** 回信的三件事（设计稿 5.3）：`post` 和 `spawn` 的说明共用。 */
const REPLY_NOTES =
  "对方只在处理这封信的那一轮结束时回信一次，之后的几轮不回。" +
  "对方在同一轮里处理了你的几封信时，只回一封。" +
  "你自己结束本轮去等别的事时，等你回信的进程会立刻收到你这时的回复。";

const AGENTS = [
  tool("post", `往另一个进程的信箱寄一封信。reply 为真时，对方处理这封信的那一轮结束时，会把最终回复作为回信寄给你。${REPLY_NOTES}`,
    { to: str("收件进程的 ID"), text: str("信的正文"), reply: { type: "boolean", description: "要对方回信" } }, ["to", "text"]),
  tool("spawn", `用一个预设建新进程，你是它的父进程。text 是它收到的第一封信，它这一轮结束时会给你回信。${REPLY_NOTES}`,
    { preset: str("预设 ID"), text: str("第一封信的正文"), workdir: str("工作目录，绝对路径，必须是已有的目录。不写就用预设里的，预设也没写就用你的工作目录"), memory: str("记忆库命名空间（可选）：写了就挂该库并开启记忆工具，空串表示不挂记忆，不写按预设默认") }, ["preset", "text"]),
  tool("stop_process",
    "停止另一个进程此刻正在跑的这一轮。它不认是哪一轮：发出之前对方已经开了新一轮，停掉的就是新的那一轮。对方空闲时什么都不发生。" +
      "被停止的一轮照样给等回信的进程寄回信。",
    { process: str("进程 ID") }, ["process"]),
];

const SELF = tool("self", "查看自己：进程、阶段、工作段、上下文用量、时间，以及同一个预设下正在运行的其他进程。只读。");

const HANDOFF = tool("handoff",
  "主动换到一个新的工作段，例如一个阶段做完、上下文里堆了太多不再需要的内容时。它在这批工具结果之后生效：" +
    "之后会让你不调用工具，写一份交接说明，写完才换段，旧段的内容你之后看不到。所以换段前要先把该存的存好。同一批里的其他工具照常执行。");

type Tools = Pick<PresetSnapshot, "tools" | "toolDefs"> & { memory?: string };

/** 记忆库的命名空间（D112）：预设写了 `memory` 就用它；没写这个键的旧快照，开了 `memory` 工具就当预设 ID 是命名空间。空串和都没有时返回 undefined。 */
export function memoryNs(preset: Pick<PresetSnapshot, "id" | "tools" | "memory">): string | undefined {
  if (preset.memory !== undefined) return preset.memory === "" ? undefined : preset.memory;
  return preset.tools.includes("memory") ? preset.id : undefined;
}

/** 预设能用的工具，按固定顺序：read、write、edit、bash（连同 job_wait、job_stop，D117），memory 组，agents 组；`self` 和 `handoff` 总在；最后是工具定义，按预设里的顺序，都是库外工具。 */
export function toolsFor(preset: Tools): ToolSpec[] {
  const out: ToolSpec[] = [];
  for (const t of [READ, WRITE, EDIT]) if (preset.tools.includes(t.name as PresetTool)) out.push(t);
  if (preset.tools.includes("bash")) out.push(BASH, JOB_WAIT, JOB_STOP);
  // 和 `memoryNs` 同一判据：有空串的 memory 键等于没有记忆库。
  if ((preset.memory !== undefined && preset.memory !== "") || preset.tools.includes("memory")) out.push(...MEMORY);
  if (preset.tools.includes("agents")) out.push(...AGENTS);
  out.push(SELF, HANDOFF);
  for (const { name, description, parameters } of preset.toolDefs) out.push({ name, description, parameters, inStore: false });
  return out;
}

/** 写法键：去掉空白、`_`、`-`，去掉末尾的 `:数字`，转小写，去掉供应商带进来的 `functions.`、`default_api.`（或 `:`）前缀。别的前缀不去（D109）。 */
const keyOf = (s: string): string => s.replace(/[\s_-]/g, "").replace(/:\d+$/, "").toLowerCase().replace(/^(functions|defaultapi)[.:]/, "");

/**
 * 预设里有这个工具时返回它的描述。一字不差的名字永远先用；写法不同时（大小写、空白、分隔符、供应商的前缀和序号）
 * 只有恰好对上一个内置工具才照做，有歧义不猜。工具定义只去掉开头的 `functions.`、`default_api.` 和结尾的 `:数字`，再一字不差地对。`handoff` 也解析：换段的判断（`handoffRequested`）同样经过这里（D109）。
 * 不认识，或预设里没有时返回 undefined。
 */
export function findTool(preset: Tools, name: string): ToolSpec | undefined {
  const all = toolsFor(preset);
  const exact = all.find((t) => t.name === name);
  if (exact) return exact;
  const near = all.filter((t) => keyOf(t.name) === keyOf(name));
  // 工具定义的名字只含 [A-Za-z0-9_-]：去掉供应商的前缀和序号后一字不差地对上，意图就唯一（K1）。
  const bare = name.replace(/^(functions|default_api)\./, "").replace(/:\d+$/, "");
  const def = preset.toolDefs.filter((d) => d.name === bare);
  if (def.length === 1 && near.every((t) => t.name === bare)) return all.find((t) => t.name === bare);
  const [only] = near;
  return near.length === 1 && !preset.toolDefs.some((d) => d.name === only!.name) ? only : undefined;
}

/** 名字是照别的写法解析出来的，结果末尾要说一句。名字用 JSON 引号写，空白看得见。 */
export const renamed = (name: string, spec: ToolSpec): string[] => (spec.name === name ? [] : [`工具名 ${JSON.stringify(name)} 当作 ${spec.name}`]);

/** `findTool` 找不到时给模型的话：列出能用的工具，要求照抄，说清怎样结束一轮（D109）。 */
export function unknownTool(preset: Tools, name: string): string {
  const names = toolsFor(preset).map((t) => t.name);
  const shown = JSON.stringify(name);
  return `工具 ${shown} 不存在，或者预设里没有它。可用的工具：${names.join("、")}。工具名要从这里照抄，一字不差。列表外的工具都调不通，不要再调用它。${names.includes("bash") ? "grep、ls、find、python、curl 这类命令，用 bash 运行。" : ""}要结束这一轮或者提问，直接写回复，不调用工具。`;
}

const BUILTIN = toolsFor({ tools: ["read", "write", "edit", "bash", "memory", "agents"], toolDefs: [] });

/** 全部内置工具里按名字找描述，不看预设开了哪些组（`runDeclared` 可以声明未在预设列出的库内动作）。 */
export const findBuiltin = (name: string): ToolSpec | undefined => BUILTIN.find((t) => t.name === name);
