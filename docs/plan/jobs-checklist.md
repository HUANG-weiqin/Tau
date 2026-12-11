# 任务执行清单（D117）

`updated: 2026-12-11` · **当前：第 0 步进行中。分支 `d117-jobs`。**

按顺序做。每一步结束时，测试全部通过。设计和理由只写在 [D117](../../.knowledge/kb-decisions.md#d117-任务命令从出生就是任务内核记住它结果走运行循环回来)，本清单只列任务和验收，不复述设计。界面长什么样，定稿以后写进[界面设计稿](../design/gui.md)。

标着“要用户点头”的，做到那里先问用户，同意了再做。

分工：主 Agent 指挥和设计；写代码派 Sonnet；清点、搜索、统计、批量改文档派 Haiku；审阅派 Opus，只报会让实现做错的问题。

## 每一步都要做的收尾

1. 运行完成门槛：`npm test`、`npm run typecheck`、`git diff --check`。
2. 运行 `npm run loc`，对照 D117 里暂定的预算。
3. 先写崩溃和竞态的最小反例测试，再写代码。
4. 这一步定下的选择写进 D117；实现的细节等第 6 步一起写进 kb 页。
5. 勾选本清单，更新顶部的“当前”。每一步单独提交，不推送，不合进 `main`。

所有测试都用临时目录和测试管道，不碰真的 `~/.tau`，不连 `\\.\pipe\tau`。

## 第 0 步：设计和原型

- [x] 量基线：本机库加 17 个评测库，数字在 D117 的“来由”。
- [x] D117 草案。
- [x] 牵连清单：见本页末尾。
- [x] 前端现状清点：实时输出的链路是通的，缺的是显示和读取，见本页末尾。
- [ ] 原型一：Windows 上重启以后怎样认任务的死活；退出码文件怎样写才读不到半截；只凭磁盘上的文件怎样把任务杀干净。结果写进 D117 的“原型”。
- [ ] 界面实样：`docs/design/mock/jobs/`。**要用户点头。**
- [ ] D117 定稿：补上原型的结论；固定文字（放手的一段、通知、被打断的调用）和工具描述定稿。

**验收**：D117 里没有“由原型定”的句子；实样用户点过头。

## 第 1 步：纯函数层

这一步只加不删：新规则没有输入喂它，旧行为不变，测试照旧全过。

- [ ] 类型：`Job`、`Notice`、`JobOutcome`、`Process.jobs`、`Turn.notices`、`Input` 的 `jobResult`、工具结果的 `job`、`tau` 的两个键。执行器里现有的 `Job`（一次领到的副作用）改名，给内核的 `Job` 让出名字。
- [ ] `decide` 的 9 条规则。先写测试：每条规则一个用例；“调用的结果先到”和“`jobResult` 先到”两个顺序；通知不催；被停下的进程不被叫醒；步数用完时通知留到 `endTurn`。
- [ ] 随机序列测试加上 `jobResult` 和带 `job` 的工具结果。守住两条：`jobs` 里编号不重复；一个任务最多做成一条通知。
- [ ] 通知是段末的用户消息，和信一样带到新段，有字节上限：写一个测试守住它。换段阈值的证明里加的那一句，第 6 步写进 kb-kernel。
- [ ] `observe`：加 `self.jobs`。`self.bgJobs` 先留着，第 3 步删。
- [ ] 代码量预算按 D117 暂定的 4960 改 `scripts/loc.ts`；AGENTS.md 和 kb 页里的数字第 6 步一起改。
- [ ] 简略视图和用户原话块：按 `tau.jobs` 认通知。旧通知的正则留着，注明只为库里的旧段。

**验收**：新测试全过；旧测试一条不改也全过。

## 第 2 步：磁盘和工具

依赖原型一的结论。

- [ ] 先写反例测试：杀掉父进程以后查任务的状态；读退出码文件永远读不到半截；目录里有同编号的旧文件；到时间和命令结束撞在同一刻；结束任务以后没有漏网的进程；非 UTF-8 的 `LANG` 加中文路径。
- [ ] `src/tools/jobs.ts`：启动、等、结束、查磁盘、看着。新的包装脚本。
- [ ] `bash` 改写：启动加等；跑完回输出和退出码；没跑完放手；被催；任务数到上限时拒绝。
- [ ] `job_wait`、`job_stop` 两个工具。
- [ ] 7 天清理改用新规则。
- [ ] 核实并测试：命令的环境要不要加 `PYTHONUNBUFFERED=1`。输出写进文件不是终端，Python 这类程序会攒到退出才写，界面和模型都看不到。结论写进 D117。
- [ ] 删掉 `notify.ts`、claim 文件、`BG_WRAPPER` 里抢 claim 的部分。

**验收**：反例测试全过；`bash.test.ts` 里转后台、claim、通知脚本的用例换成任务的用例；测试结束时没有残留进程。

## 第 3 步：执行器和服务

- [ ] 先写崩溃注入测试：任务放手以后、`jobResult` 提交之前、提交之后各杀一次；`bash` 等到一半杀服务，命令成为任务，结果作为通知回来；每个任务恰好汇报一次。
- [ ] 执行器：看着的任务表、汇报的事务、结束任务。
- [ ] 服务：每次 `handleNext` 之后对齐看着的任务；启动对账；协议的 `job_stop`；`remove` 的新拒绝条件。
- [ ] 服务测试（模型用 faux）：
  - 放手的任务结束，通知叫醒正常结束的进程。
  - `job_wait` 让这一轮不结束，回信在命令的结果之后才寄出。
  - 连锁的回归：三条命令，第一条放手，它的通知在第二条等的时候到，第二条不被催。
  - 人的信照旧催（D104）。
  - 停止以后任务照跑，结束时通知只记进段，不叫醒。
- [ ] 删掉 `self.bgJobs` 和从段里文字推任务的代码；`args.ts` 里“转后台的结果不加注”的特例。
- [ ] 上层跟着做最小的改动，让测试过：`tx` 和界面读 `self.jobs`。

**验收**：崩溃注入和服务测试全过；`src/` 里搜不到 `claim` 文件、`notify`、`转入后台`、`后台任务`（旧通知的那条正则除外）。

## 第 4 步：上层

- [ ] `tx`：`ps` 的任务数；`wait`、`result` 的结束判断；列任务；结束任务。帮助文字。
- [ ] `history` 工具：按 `tau.jobs` 写通知的行。
- [ ] 手册的 bash 一节重写：等用 `job_wait`，不要 `sleep`；结束用 `job_stop`；不等也会收到通知。
- [ ] 桥：任务列表取自投影和输出文件；按偏移续读一个任务的输出；结束任务。`bg.ts` 扫 claim 的代码删掉。

**验收**：`test/extras/` 全过；`extras/` 里搜不到靠文字认任务的代码。

## 第 5 步：界面

依赖第 0 步的实样点头。先把定稿的样子写进[界面设计稿](../design/gui.md)，再写代码。

- [ ] 消息流里的命令条：正在等的、放手了还在跑的、结束的，三种都直接看得到输出。
- [ ] 任务坞：在跑的任务常驻在写信框上方。
- [ ] 任务查看器：完整输出，能往回翻，能跟着滚，能搜，能结束任务。
- [ ] 详情栏的“任务”页取代“后台”页；结束的任务留着。
- [ ] 通知卡片，能跳回启动它的那条调用。
- [ ] 进程栏和铭牌上的任务数。

**验收**：界面测试全过；对着真服务走一遍：起一个慢命令、放手、点开看、结束它。

## 第 6 步：文档和契约

- [ ] 按本页末尾的清单改文档：AGENTS.md（用词、规则、契约摘要、预算）、kb-tools、kb-kernel、kb-executor、kb-store、kb-service、kb-extras、kb-gui、kb-overview、kb-ops、kb-contract、INDEX、设计稿。
- [ ] kb-contract：不变量 2、5 各加一句；契约清单按 D117 的“契约范围”改；改契约的记录加第十六次。
- [ ] 重算启动检查：用现有的预设和库里全部进程的快照。查 `~/.tau/tools/` 里有没有叫 `job_wait`、`job_stop` 的工具定义。
- [ ] 推导测试：文档提交以后出新题。受试者用什么模型，**要用户点头**（用 opencode-go 的额度）。

**验收**：文档里搜不到还在讲 claim、`notify.ts`、“转后台”的现状描述（决策记录里的历史除外）；推导测试的结果写进 D117。

## 第 7 步：验收和上线

- [ ] 评测台跑和基线同样的任务，量 D117“验收”里的五个数。**要用户点头**（用额度）。
- [ ] 浸泡：真服务上跑一批命令，中途杀服务、重启服务，核对每个任务恰好汇报一次。
- [ ] 升级步骤写进 kb-ops：升级前确认没有任务在跑；旧的 claim 文件和幽灵 log 怎样清。
- [ ] 合进 `main`，重启服务。**要用户点头。**

## 牵连清单

2026-12-11 清点。代码和测试 40 个文件、79 处；文档 18 个文件、99 段。

**代码**

| 文件 | 现在做什么 | 这次怎么办 |
|---|---|---|
| `src/tools/bash.ts` | 包装脚本、claim、转后台的固定段、催、预览、清理 | 第 2 步改写 |
| `src/tools/notify.ts` | 跑完寄信 | 第 2 步删 |
| `src/tools/args.ts` | 转后台的结果不加注 | 第 3 步删特例 |
| `src/kernel/observe.ts` | 用两条正则从段里推 `bgJobs` | 第 1 步加 `self.jobs`，第 3 步删旧的 |
| `src/kernel/brief.ts`、`src/kernel/users.ts` | 靠正则认完成信 | 第 1 步改认 `tau.jobs`，旧正则只留给旧段 |
| `src/kernel/tools.ts` | bash 的工具描述 | 第 2 步重写，加两个工具 |
| `src/kernel/decide.ts` | `hurried` | 不动 |
| `src/store/instore.ts` | `self` 的文字 | 第 3 步改成任务 |
| `src/executor/executor.ts`、`actions.ts` | 催的开关、预览 | 第 3 步加看任务 |
| `src/server/serve.ts` | `pump` 里催 | 第 3 步加对齐、对账、`job_stop` |
| `extras/gui/bridge/bg.ts`、`server.ts` | 扫 claim 列后台 log，只给末尾 8 KB | 第 4 步重写 |
| `extras/gui/web/ui/inspector.js`、`css/inspector.css` | “后台”页 | 第 5 步换成“任务”页 |
| `extras/gui/web/lib/messages.js`、`lib/derive.js`、`ui/messages.js`、`ui/chief.js` | 靠前缀认完成信；命令条 | 第 5 步 |
| `extras/tools/history.ts` | 靠正则认完成信 | 第 4 步 |
| `extras/tx/cmds.ts`、`help.ts` | 读 `self.bgJobs` | 第 3 步最小改动，第 4 步补命令 |

**测试**：`test/tools/bash.test.ts`（27 个相关用例）、`test/kernel/observe.test.ts`、`hurried.test.ts`、`segment-brief.test.ts`、`test/store/executor.test.ts`、`inputs.test.ts`、`test/server/protocol.test.ts`、`test/tools/args.test.ts`、`test/extras/gui/bridge.test.ts`、`lib.test.ts`、`image.test.ts`、`test/extras/tx.test.ts`、`test/extras/tools/history.test.ts`。

**文档**：AGENTS.md（规则 3 处）；kb-tools（18 段，最多）；kb-kernel（9 段）；kb-executor（8 段）；kb-extras（7 段）；kb-contract（6 段）；kb-service（7 段）；kb-gui（5 段）；kb-store（2 段）；kb-ops（2 段）；kb-overview（3 段）；INDEX（2 行）；`docs/design/gui.md`（3 处）；`docs/design/mvp.md`（3 处）；`docs/plan/gui-checklist.md`（3 处）；`extras/handbook/handbook.md`（1 节）。决策记录里 D88、D90、D91、D94、D95、D104 是历史，不改，只在 D117 里写明被取代的部分。

## 前端现状

2026-12-11 清点，读代码得出，没有在浏览器里实跑。

- 正在跑的命令的实时输出，从 bash 到页面每一环都接着（`watch` 的 `text`，`kind` 是 `output`）。
- 它只画在聚焦进程的消息流里、那条正在等的 bash 调用下面，收起时 24 行。一转后台，这条调用的结果是“成功”，预览就消失，卡片显示成完成。
- 输出一个字节都没到时只有“运行中”和计时。命令写的是文件，不是终端，很多程序会攒着不写。
- “后台”页在详情栏第三个选项卡：只给最后 8 KB，10 秒刷一次，没有打开完整输出的入口。任务跑完、claim 一删，这一项就从列表里消失。
- 转后台那条调用里的输出文件路径是纯文字，不能点。完成信和启动它的调用之间没有关联。
- 桥没有读输出文件的端点，更没有按偏移续读。
