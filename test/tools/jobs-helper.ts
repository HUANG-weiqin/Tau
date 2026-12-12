// jobs.test.ts 的帮手进程：启动一个任务，打印 started；mode 为 exit 时等包装脚本写好身份再自己退出，否则一直活着，等测试把它杀掉。
// 不等身份就退出：启动器还没来得及起真正的 bash，命令就不会运行（任务报“没留下退出码”，不是错）。
import "../home.ts";
import { existsSync } from "node:fs";
import { findShell, jobFiles, startJob } from "../../src/tools/jobs.ts";

const [dir = "", n = "0", command = "", mode = ""] = process.argv.slice(2);
startJob(dir, Number(n), command, { shell: findShell() ?? "", cwd: dir, env: process.env });
process.stdout.write("started\n");
setInterval(() => {
  if (mode === "exit" && existsSync(jobFiles(dir, Number(n)).id)) process.exit();
}, 10);
