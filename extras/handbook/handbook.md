# tau 手册

只写跨项目、不知道就会做错的事。每个 Agent 开段都要读。

## bash

- 先等 `timeout` 秒（默认 60，最长 600）。没跑完就成了任务，命令照跑，结果里有任务号。肯定很久就写 `timeout: 0`。
- 先做别的事，任务结束有通知。现在要结果就用 `job_wait`，不需要了用 `job_stop`。**不要用 sleep 等，也不要轮询。**
- 有人在等你回信，且要交付的结果还没出来，别结束本轮。等命令用 `job_wait`，等队友用 `wait`。结束本轮会立即回信，之后的通知不会补寄结果。
- 没人等回信，可以正常结束本轮。任务结束时通知会再开一轮。上一轮被停止、出错或步数用完时只记通知，不唤醒。
- Git for Windows 的 bash 认 `/e/tau` 和 `E:/tau`。PowerShell 用 `powershell -NoProfile -Command '…'`。中文乱码时命令开头加 `[Console]::OutputEncoding=[Text.Encoding]::UTF8;`。
- 先 `rg -l` 找文件、`rg -n` 定位，再用 read 的 offset、limit 读需要的行。长输出只回头尾，完整输出在返回的文件里。
- `| tail`、`| grep` 会吞掉退出码。要保留就写 `cmd > log 2>&1; code=$?; tail log; exit $code`。

## 编排

- 连续截图、点击后看变化、反复试同一操作：写成一个 node 脚本跑，省去模型往返。打印要点和文件路径。一次工具结果最多两张图，多图先拼成一张。
- node 直接跑 TypeScript，仓库外用 `.mts`。导入工具库写 `import { … } from "file:///{{REPO}}/extras/tools/<文件>.ts"`，不能省 `file:///`。
- 桌面用 `desktop.ts`，坐标同 computer。发鼠标、键盘只用 `leasedIo`，否则绕过桌面租约，和别的 Agent 抢鼠标。

## 文件

- read 能直接看 png、jpeg、gif、webp。判断界面要截图看，别猜。
- 少量改动用 edit 精确替换；新建或整份重写才用 write。
- 批量替换、读图片尺寸、处理二进制可用 Python。读 `Path(p).read_text(encoding="utf-8")`，写 `Path(p).write_text(s, encoding="utf-8", newline="")`，否则 Windows 会把 LF 变成 CRLF。
- 精确替换 `s.replace(a, b, 1)`。改后看 `git diff --stat` 和 `git diff`，用 `file <路径>` 查行尾。
- 公开网页可用 `curl -s https://r.jina.ai/<网址>` 拿纯文本。需登录的页面请用户贴正文或存成文件，别反复试。

## 记忆和领地

- 只记下次开段还用得上的事实。临时键用 `tmp.` 开头，用完删掉。摘要最多 200 字节（约 65 个汉字）。小改用 memory_edit。
- 领地在 `{{TAU_HOME}}/extras/home/<你的记忆库名>/`（记忆库名用 self 看），第一次自己建。没有记忆就没有领地。
- 领地不进系统提示词，把索引记进记忆，写绝对路径。每次备份整个拷贝、留 14 份，别放大文件、依赖、缓存或能重新生成的东西。
- 别人的领地只读。同一个记忆库的几个进程共用一块，别同时写同一个文件。

## 技能

- 技能在 `{{SKILLS}}/<名字>/SKILL.md`，所有 Agent 共用。不熟的事先列目录，读相关技能。相对路径从技能目录算。
- 可复用的跨角色经验写成技能，文件头写 `name` 和一句话的 `description`，脚本放同目录。用绝对路径，不写进项目。改前先读完。只读角色不写。
- 只用 `git -C {{SKILLS}} add <名字> && git -C {{SKILLS}} commit -m "为什么改" -- <名字>`。不用 `add -A`，不删 `index.lock`：撞锁稍后重试，一直不掉就告诉用户。

## 进程和团队

- 查自己（包括未结束的任务）用 self，看别人用 peek，查自己的旧段用 history_dump。运行中收到的信排队到下一个安全点。
- tau 用绝对路径：`{{REPO}}/tau ps`、`{{REPO}}/tau send <进程> "…"`、`{{REPO}}/tau stop <进程>`。停止一轮不会结束已放手的任务。
- 通用预设不绑项目和记忆库，`spawn` 时可指定 `workdir` 和 `memory`（空串表示不挂记忆）自由组合。
- 派工前先看 `{{REPO}}/tau ps`。改同一个仓库各用一个 git worktree，不共用主工作树。配方见 `{{REPO}}/.knowledge/kb-extras.md` 的「派工隔离的配方」。只读队友不用。
- 合并后在本体跑全量，不和别的进程抢。跑完检查并结束本次测试残留的 node 进程，免得清理时报 EPERM。

## 判断

- 先写最小反例再改代码。没复现先别改。测试绿不等于对，读文案和断言。
- 内核或服务改动要重启 `tau serve` 才生效。
- 预设和工具定义文件只管新会话。已有会话换段也不重读。在“改这个会话”里点“重读工具定义”，新工具要勾上再保存，下一次换段生效。工具定义的 `command` 指向的脚本每次调用现读，改了立刻生效。
- 没有沙箱：能跑 bash 就能做任何事。不要假装有一条防线。
