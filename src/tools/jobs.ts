import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { closeSync, constants, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import os from "node:os";

// 任务 = 磁盘上的四个文件（D117）。死活主要看锁；进程号只用来判死，不用来判活：进程号会被复用，“在”不可信，
// 但系统说“没有这个进程号”（ESRCH）是确定的。包装脚本确定不在了，锁就不再算数（可能是半生的子 shell 攥着继承来的锁）。结束只凭磁盘。
//   <n>.log   输出（标准输出、标准错误共用一个句柄）
//   <n>.lock  锁：独占打开，当包装脚本的标准输入传进去；包装脚本活着，别人就打不开（EBUSY）
//   <n>.id    身份：包装脚本在命令开始前写 "<msys 进程号=进程组号> <Windows 进程号> <启动毫秒>\n"
//   <n>.exit  退出码：命令结束后写 "<码>\n"，完整匹配才算

// libuv 的 UV_FS_O_EXLOCK：Windows 上共享模式 0，别人打不开。Node 没有导出这个常量。
// 它哪天失效，锁就不再独占：startJob 每次当场验一次。
const O_EXLOCK = 0x10000000;
const EXIT_RE = /^-?\d+\n$/;
const ID_RE = /^(\d+) (\d+) (\d+)\n$/;
const ID_WAIT_MS = 8000;
export const winPath = (p: string): string => path.resolve(p).replace(/\//g, "\\");
export const bashPath = (p: string): string => path.resolve(p).replace(/\\/g, "/");

let shell: string | null | undefined;

// Git for Windows 的 bin\bash.exe 会把 /mingw64/bin 和 /usr/bin 放进 PATH，所以 `-c` 就够用；`-l` 每次多花约 0.8 秒。
// git.exe 在 <根>\cmd、<根>\bin 或 <根>\mingw64\bin。不用 System32 或 WindowsApps 里的 bash.exe，那是 WSL。
export function findShell(): string | null {
  if (shell !== undefined) return shell;
  const gitDirs = (process.env.PATH ?? "").split(path.delimiter).filter((d) => d !== "" && existsSync(path.join(d, "git.exe")));
  const roots = gitDirs.flatMap((d) => [d, path.dirname(d), path.dirname(path.dirname(d))]);
  shell = roots.map((root) => path.join(root, "bin", "bash.exe")).find((p) => existsSync(p)) ?? null;
  return shell;
}

// 运行辅助程序，返回它的 stdout；出错也不抛出。
export const capture = (file: string, args: string[]): Promise<string> =>
  new Promise((done) => execFile(file, args, { windowsHide: true }, (_e, stdout) => done(String(stdout))));

const killTrees = (pids: string[]) => pids.length > 0 && capture("taskkill", ["/F", "/T", ...pids.flatMap((p) => ["/PID", p])]);

// 杀到不再有子孙为止（kb-decisions D117“结束进程的办法换掉”）。“先列再杀”之间命令会起新进程，taskkill /T 又不比创建时间，会杀到别人的孤儿。
// 办法：先冻住、等不再有新的、再一起杀。冻住的进程起不了新进程，也没死。node 进程一死，系统会连它的直接子进程一起杀，
// 那些子进程要是还没被我们看见，它们的子进程就成了找不到的孤儿，所以不能边找边杀。
// 一个 PowerShell 进程做完。脚本原样经 -Command 传（命令行里看得见在做什么；脚本里不许有双引号，免得转义），进程号和 t0 经环境变量传。
const KILL_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$startedAt = Get-Date
# 起点最晚的创建时间：t0 加 50 毫秒。t0 是 Node 的时钟读的，它比系统记创建时间的时钟慢十几毫秒（一个时钟节拍），不加这段，刚起的进程会被误拒。
$rootBornLimit = [long]$env:TAU_KILL_T0 + 500000

# 冻住用的系统函数。Add-Type 在受限语言模式下用不了：这时 $freezer 为空，不冻，照样找（退化模式，可能漏）。
$quote = [string][char]34
$freezer = Add-Type -Name N -Namespace TauKill -PassThru -MemberDefinition ('[DllImport(' + $quote + 'ntdll.dll' + $quote + ')] public static extern int NtSuspendProcess(IntPtr h);')

# 钉住的进程：进程号 -> @{ Process = 进程对象; Born = 创建时间 }。
$pinned = @{}

# 钉住一批候选（进程号 -> 进程表里的创建时间，起点是空），马上冻住，返回钉住了几个。
function Pin($candidates) {
  $count = 0
  if ($candidates.Count -eq 0) { return 0 }
  foreach ($process in @(Get-Process -Id @($candidates.Keys))) {
    # 先读 Handle：句柄开着，这个进程号不会被别人拿去。再读创建时间。打不开的（已经退出、没权限）不认：
    # 没有句柄的进程对象以后会按进程号重新去找，那个号可能已经是别人的。
    $handle = $null
    $born = $null
    try { $handle = $process.Handle; $born = $process.StartTime.ToFileTimeUtc() } catch { continue }
    if ($null -eq $handle -or $null -eq $born) { continue }
    $expected = $candidates[$process.Id]
    if ($expected -eq $null) {
      # 起点：创建得比 t0 晚的（留了 50 毫秒的时钟误差），那个号已经是别人的了。
      if ($born -gt $rootBornLimit) { continue }
    } else {
      # 子孙：创建时间和进程表里的差超过 10 毫秒（100000 个 100 纳秒），说明进程号被复用了。
      $difference = $born - $expected
      if ($difference -gt 100000 -or $difference -lt -100000) { continue }
    }
    if ($freezer) { $null = $freezer::NtSuspendProcess($handle) }
    $pinned[$process.Id] = @{ Process = $process; Born = $born }
    $count++
  }
  return $count
}

$roots = @{}
foreach ($id in $env:TAU_KILL_PIDS.Split(' ')) { if ($id) { $roots[[int]$id] = $null } }
$null = Pin $roots

$round = 0
while (((Get-Date) - $startedAt).TotalSeconds -lt 10) {
  # 拍表之前集合是不是已经全死了：全死了、而且这张表里没有新的，才算完。
  $allDeadBefore = $true
  foreach ($entry in @($pinned.Values)) { if (-not $entry.Process.HasExited) { $allDeadBefore = $false } }

  $table = @(Get-CimInstance -Query 'SELECT ProcessId,ParentProcessId,CreationDate FROM Win32_Process')
  $added = 0
  do {
    # 同一张表上反复加：父进程在集合里、创建时间不早于父进程的，是子孙。
    $candidates = @{}
    foreach ($row in $table) {
      $id = [int]$row.ProcessId
      $parent = $pinned[[int]$row.ParentProcessId]
      if ($pinned.ContainsKey($id) -or -not $parent -or -not $row.CreationDate) { continue }
      $born = $row.CreationDate.ToFileTimeUtc()
      if ($born -ge $parent.Born) { $candidates[$id] = $born }
    }
    $found = Pin $candidates
    $added += $found
  } while ($found -gt 0)
  $round++

  if ($added -eq 0 -and $allDeadBefore) { exit 0 }

  # 这张表里没有新的：集合就是全部，一起杀。退化模式（没冻住）等不到“没有新的”，第 3 轮起直接杀。
  if ($added -eq 0 -or (-not $freezer -and $round -ge 3)) {
    $alive = @($pinned.Values | ForEach-Object { $_.Process } | Where-Object { -not $_.HasExited })
    if ($alive.Count -gt 0) {
      Stop-Process -InputObject $alive -Force
      # 不用 Wait-Process：杀 100 个要 2 秒。轮询 HasExited 只要十几毫秒。
      for ($wait = 0; $wait -lt 250 -and @($alive | Where-Object { -not $_.HasExited }).Count -gt 0; $wait++) { Start-Sleep -Milliseconds 10 }
    }
  }
}
exit 1
`;
const POWERSHELL = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

/**
 * 杀掉 Windows 进程 `roots` 和它们的所有子孙，直到不再有。`t0`（`Date.now()`）是确知这些进程号还是它们的那一刻：创建时间比它晚的起点不认。哪步失败都不抛：
 * PowerShell 起不来、出错或超时，退回 `taskkill /F /T`。
 */
export async function killClosure(roots: string[], t0: number): Promise<void> {
  if (roots.length === 0) return;
  const filetime = String((BigInt(t0) + 11644473600000n) * 10000n);
  const env = { ...process.env, TAU_KILL_PIDS: roots.join(" "), TAU_KILL_T0: filetime };
  const ok = await new Promise<boolean>((done) =>
    execFile(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", KILL_SCRIPT], { windowsHide: true, timeout: 15_000, env, cwd: os.tmpdir() }, (e) => done(e === null)),
  );
  if (!ok) await killTrees(roots);
}

/** 进程组 `pgid` 现在的成员，用 msys 的 ps 列出，返回 Windows 进程号。ps 的列：PID PPID PGID WINPID…，行首可有状态字母。 */
export async function groupMembers(exe: string, pgid: string): Promise<string[]> {
  const ps = await capture(path.join(exe, "..", "..", "usr", "bin", "ps.exe"), ["-l"]);
  return [...ps.matchAll(/^[^\d\n]*\d+\s+\d+\s+(\d+)\s+(\d+)/gm)].filter((m) => m[1] === pgid).map((m) => m[2] ?? "");
}

/** 一个进程的任务目录。目录名带 createdAt：进程 ID 会被新进程复用。 */
export const jobDir = (home: string, process: string, createdAt: number): string => path.join(home, ".tau", "extras", "shell", `${process}.${createdAt}`);

export const jobFiles = (dir: string, n: number): { log: string; lock: string; id: string; exit: string } => ({
  log: path.join(dir, `${n}.log`),
  lock: path.join(dir, `${n}.lock`),
  id: path.join(dir, `${n}.id`),
  exit: path.join(dir, `${n}.exit`),
});

export type JobState = { state: "running" } | { state: "exited"; code: number; at: number } | { state: "lost" };

/** 锁的三态：held 占着（EBUSY）；free 没占着（打开成功，或没有锁文件）；unknown 说不清（句柄用光、权限之类）。 */
type Lock = "held" | "free" | "unknown";
function lockState(lock: string): Lock {
  try {
    closeSync(openSync(lock, "r"));
    return "free";
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "EBUSY" ? "held" : code === "ENOENT" ? "free" : "unknown";
  }
}

function readExit(file: string): { code: number; at: number } | null {
  try {
    const text = readFileSync(file, "utf8");
    return EXIT_RE.test(text) ? { code: Number(text), at: statSync(file).mtimeMs } : null; // 空的、半截的都当没有
  } catch {
    return null;
  }
}

/** 包装脚本确定不在了：身份文件读得出，而且系统说没有这个进程号（ESRCH）。读不出身份、EPERM、进程号还在，都是 false。 */
export function wrapperGone(idFile: string): boolean {
  const id = readId(idFile);
  if (id === null) return false;
  try {
    process.kill(Number(id.winpid), 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function readId(file: string): { pgid: string; winpid: string } | null {
  try {
    const m = ID_RE.exec(readFileSync(file, "utf8"));
    return m ? { pgid: m[1] ?? "", winpid: m[2] ?? "" } : null;
  } catch {
    return null;
  }
}

/**
 * 判定，顺序固定：锁被占着（而且包装脚本没有确定不在）是在跑；否则退出码文件完整有效是已退出；否则是没留下退出码。不抛错。
 * 先看锁：启动时服务占着锁清旧文件，别人看不到清到一半的样子；同编号的旧退出码也读不到。
 * 包装脚本先写退出码、后退出，所以锁一空闲，退出码一定写完了。包装脚本确定不在了（wrapperGone）时不看锁：
 * 它死时退出码要么已写完，要么永远不会有；锁这时还占着，只可能是半生的子 shell 攥着，或者读不出来。
 */
export function probe(dir: string, n: number): JobState {
  const f = jobFiles(dir, n);
  // 说不清也当在跑：不下结论，下次判定自己纠正。锁不空闲时才用进程号：包装脚本已确定不在，就不再信这把锁。
  const lock = lockState(f.lock);
  if (lock !== "free" && !wrapperGone(f.id)) return { state: "running" };
  const exit = readExit(f.exit);
  return exit ? { state: "exited", ...exit } : { state: "lost" };
}

// 包装脚本（`bash -c` 的参数）。命令和路径经环境变量传入，不拼进脚本。
// 1. 碰任何路径之前先设 LC_ALL=C.UTF-8（原值记在 _o，没设过记 "@"）：非 UTF-8 的 LANG（zh_CN.GBK）下，msys 把环境变量里的中文路径转坏，身份写不进，命令不跑。
// 2. 用内建命令写身份（不起进程）；写不进就不执行命令。export -n 让命令看不到这几个变量。
// 3. 命令在子 shell 里跑：先还原 LC_ALL（命令看到的和服务的环境一样），标准输入接 /dev/null（不让命令的进程继承锁）。
// 4. 结束后重设 LC_ALL，用内建 echo 写退出码，exit 同一个码。
const WRAPPER = [
  "_o=${LC_ALL-@}; LC_ALL=C.UTF-8",
  "read _w < /proc/$$/winpid; read -a _s < /proc/$$/stat",
  'echo "$$ $_w ${_s[21]}" > "$TAU_JOB_ID" || exit 1',
  "export -n TAU_JOB_ID TAU_JOB_EXIT TAU_JOB_COMMAND",
  '( if [ "$_o" = @ ]; then unset LC_ALL; else LC_ALL=$_o; fi; eval "$TAU_JOB_COMMAND" ) </dev/null',
  "_c=$?",
  "LC_ALL=C.UTF-8",
  'echo $_c > "$TAU_JOB_EXIT"',
  "exit $_c",
].join("; ");

const noFile = (file: string, e: unknown): Error =>
  new Error(`无法建任务文件 ${winPath(file)}：${e instanceof Error ? e.message : String(e)}。这是这台机器的问题（多半是磁盘满了或没有写权限），换命令也一样，不要再试；结束这一轮，告诉用户。`);

/**
 * 启动任务 n。顺序：建目录；独占打开锁（同编号的旧任务还活着就抛错，不碰任何文件）；当场验锁；
 * 删旧的身份和退出码（删不掉就抛错：留着旧退出码比不启动更糟）；截断输出；启动；关掉自己手里的两个句柄。
 * 自己的锁句柄开到启动之后，这期间别的 probe 看到的是在跑，不会看到清到一半的样子。
 * 不 detached：启动器随服务死，真正的 bash 和命令照常活着，锁还占着，这就够了。
 * 返回子进程；它的 exit 事件只当提醒，定论是 probe。
 */
export function startJob(dir: string, n: number, command: string, opts: { shell: string; cwd: string; env: NodeJS.ProcessEnv }): ChildProcess {
  const f = jobFiles(dir, n);
  try {
    mkdirSync(dir, { recursive: true });
  } catch (e) {
    throw noFile(dir, e);
  }
  let lockFd: number;
  try {
    lockFd = openSync(f.lock, constants.O_RDWR | constants.O_CREAT | O_EXLOCK);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EBUSY") throw new Error(`任务 ${n} 还在运行，同一个编号不能再启动`);
    throw noFile(f.lock, e);
  }
  let logFd: number | undefined;
  try {
    try {
      closeSync(openSync(f.lock, "r"));
      throw new Error("文件锁没有起作用（自己占着锁时，别人仍能打开它）。命令没有启动，这是 tau 的问题，不要再试；结束这一轮，告诉用户");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EBUSY") throw e;
    }
    for (const old of [f.exit, f.id]) {
      try {
        rmSync(old, { force: true });
      } catch (e) {
        throw noFile(old, e);
      }
    }
    try {
      logFd = openSync(f.log, "w"); // 不能用 "a"：msys 写不了只追加的句柄，echo 静默失败。
    } catch (e) {
      throw noFile(f.log, e);
    }
    const env = { ...opts.env, TAU_JOB_ID: bashPath(f.id), TAU_JOB_EXIT: bashPath(f.exit), TAU_JOB_COMMAND: command };
    const child = spawn(opts.shell, ["-c", WRAPPER], { cwd: opts.cwd, env, stdio: [lockFd, logFd, logFd], windowsHide: true });
    child.on("error", () => {});
    child.unref();
    return child;
  } finally {
    closeSync(lockFd);
    if (logFd !== undefined) closeSync(logFd);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * 结束任务 n，只凭磁盘。锁没被占着就什么都不做：任务本来就死了，身份里的进程号可能已是别人的。
 * 占着但身份还没写好，等它（启动最多卡约 5 秒）。包装脚本确定不在了也什么都不做。
 * 杀谁只听 msys 的进程表：这个进程组现在的成员，连它们的子孙一起杀（killClosure），再列一遍，还有成员就再来，最多三遍
 * （bash fork 出的子进程再 exec msys 程序时，进程链会断，但还在组里）。包装脚本是组长，自己也在表里。
 * 不直接杀身份里的 Windows 进程号：只有这个号对得上，可能是复用了它的别人，杀错别人的进程树是最坏的结局。可以重复调。
 */
export async function killJob(dir: string, n: number): Promise<void> {
  const f = jobFiles(dir, n);
  let id = readId(f.id);
  for (const t0 = Date.now(); lockState(f.lock) === "held" && id === null && Date.now() - t0 < ID_WAIT_MS; ) {
    await sleep(50);
    id = readId(f.id);
  }
  if (id === null || lockState(f.lock) !== "held" || wrapperGone(f.id)) return; // 只有锁确定占着、包装脚本没有确定不在才杀
  const exe = findShell();
  if (exe === null) return;
  await killGroup(exe, id.pgid);
}

/** 杀进程组 `pgid` 的成员和它们的子孙：列、杀、再列，还有成员就再来，最多三遍。t0 取在列表之前：列表之后才出生的号不认。 */
export async function killGroup(exe: string, pgid: string): Promise<void> {
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now();
    const members = await groupMembers(exe, pgid);
    if (members.length === 0) return;
    await killClosure(members, t0);
  }
}

/** 清理 `root`（<home>\.tau\extras\shell）：删掉所有文件都比 `before` 旧、而且锁没被占着的任务的文件；目录空了就删。出错不抛。 */
export function sweepJobs(root: string, before: number): void {
  try {
    for (const d of readdirSync(root, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const dir = path.join(root, d.name);
      try {
        const tasks = new Map<string, { newest: number; names: string[] }>();
        for (const name of readdirSync(dir)) {
          const key = name.split(".")[0] ?? name;
          const t = tasks.get(key) ?? { newest: 0, names: [] };
          t.newest = Math.max(t.newest, statSync(path.join(dir, name)).mtimeMs);
          t.names.push(name);
          tasks.set(key, t);
        }
        for (const [key, t] of tasks) {
          if (t.newest >= before || lockState(path.join(dir, `${key}.lock`)) !== "free") continue;
          for (const name of t.names) rmSync(path.join(dir, name), { force: true });
        }
        if (readdirSync(dir).length === 0) rmdirSync(dir);
      } catch {
        // 别的调用同时在清，或文件被占着：留着，下次再清。
      }
    }
  } catch {
    // 目录不存在：不管。
  }
}
