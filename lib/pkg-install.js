/**
 * pkg 型 cask 的直装：自己下载 + 校验 sha256 + `sudo -n installer -pkg` 安装。
 *
 * 为什么需要它：`brew install --cask <token>` 对 pkg 型 cask 会调
 * `/usr/bin/sudo /usr/sbin/installer -pkg`（Homebrew 的 `cask/artifact/pkg.rb`
 * 里就是 `sudo: true, sudo_as_root: true`）。后台进程没有终端，sudo 读不到密码，
 * 于是插件只能把这类应用标成「需手动」。
 *
 * 与 brew 走同一条命令、但由本插件**自己**执行，好处有三：
 *   1. 提权方式可控：用 `sudo -n`（non-interactive），需要密码时**立刻失败**
 *      而不是挂起等输入 —— 所以「没配免密」能被识别并给出明确指引；
 *   2. 完整性有硬保证：cask 目录里带**官方 sha256**，下载后先校验再安装，
 *      不一致就拒绝安装（比「官网直下」那种无校验的路径可靠得多）；
 *   3. 失败可回退：安装前把旧 .app 备份到临时目录，installer 失败就还原。
 *
 * **不**使用 `sudo -S` 从 stdin 喂密码：管理员密码不该经管道传给子进程。
 *
 * 边界：这里只处理「一个 cask 的 artifacts 里有 pkg」的情形。pkg 可能直接是
 * URL 指向的文件（uuremote 的 `.pkg`），也可能藏在 `.dmg` 里（awesun 的
 * `AweSun.pkg` 在 `AweSun_*.dmg` 内）—— 后者需要先挂载 dmg 再取出 pkg。
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, stat, readdir, cp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { runProcess } from "./proc.js";

/** 单个安装包下载超时：大 pkg（几百 MB）可能很慢，给 2 小时。 */
const DOWNLOAD_TIMEOUT_MS = 2 * 60 * 60 * 1000;
/** installer 本身的超时。 */
const INSTALL_TIMEOUT_MS = 30 * 60 * 1000;
/** hdiutil 挂载/卸载的短超时。 */
const HDIUTIL_TIMEOUT_MS = 120000;

/**
 * 从 cask 的 artifacts 里取出 pkg 文件名（相对 staged 目录）。
 *
 * Homebrew 的写法是 `{ pkg: ["AweSun.pkg"] }`，也可能是单个字符串。
 *
 * @param {Array<object>} artifacts `brew info --json=v2 --cask` 的 artifacts
 * @returns {string} pkg 文件名；没有则 ""
 */
export function pkgNameFromArtifacts(artifacts) {
  for (const art of Array.isArray(artifacts) ? artifacts : []) {
    if (!art || typeof art !== "object") continue;
    const raw = Array.isArray(art.pkg) ? art.pkg[0] : art.pkg;
    const name = String(raw == null ? "" : raw).trim();
    if (name) return name;
  }
  return "";
}

/**
 * 从 cask 的 artifacts 里取出 postflight 的「结束后要关掉的进程名」。
 *
 * 实测 awesun / uuremote 都有这一条：pkg 的 postinstall 脚本会**自己启动应用**，
 * Homebrew 装完要把它关掉（避免应用自己弹窗打断用户）。
 * 我们自己装就也得做这一步，否则装完应用会自己跳出来。
 *
 * @param {Array<object>} artifacts
 * @returns {string[]} 进程名列表（可能为空）
 */
export function postflightTerminateNames(artifacts) {
  const out = [];
  for (const art of Array.isArray(artifacts) ? artifacts : []) {
    if (!art || typeof art !== "object") continue;
    const groups = Array.isArray(art.postflight_steps) ? art.postflight_steps : [];
    for (const group of groups) {
      const steps = group && Array.isArray(group.steps) ? group.steps : [];
      for (const step of steps) {
        if (!step || step.type !== "terminate_process") continue;
        const name = String(step.name || "").trim();
        if (name) out.push(name);
      }
    }
  }
  return [...new Set(out)];
}

/**
 * 算出文件的 sha256（流式，不把整包读进内存）。
 * @param {string} file
 * @param {{signal?:AbortSignal}} [opts]
 * @returns {Promise<string>} 小写 hex；读不到返回 ""
 */
export async function sha256OfFile(file, opts = {}) {
  return new Promise((resolve) => {
    const hash = createHash("sha256");
    const stream = createReadStream(file);
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      try { stream.destroy(); } catch { /* 已关闭 */ }
      resolve(value);
    };
    if (opts.signal) {
      if (opts.signal.aborted) return done("");
      opts.signal.addEventListener("abort", () => done(""), { once: true });
    }
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", () => done(""));
    stream.on("end", () => done(hash.digest("hex")));
  });
}

/**
 * 下载一个 URL 到本地文件（curl 绝对路径，不经 shell）。
 *
 * @param {string} url
 * @param {string} dest
 * @param {{signal?:AbortSignal, runImpl?:Function}} [opts]
 * @returns {Promise<{ok:boolean, why:string}>}
 */
export async function downloadTo(url, dest, opts = {}) {
  const run = opts.runImpl || runProcess;
  const res = await run(
    "/usr/bin/curl",
    ["-fsSL", "--max-time", String(Math.floor(DOWNLOAD_TIMEOUT_MS / 1000)), "-o", dest, url],
    { timeoutMs: DOWNLOAD_TIMEOUT_MS, signal: opts.signal }
  );
  if (opts.signal && opts.signal.aborted) return { ok: false, why: "已取消" };
  if (res.timedOut) return { ok: false, why: "下载超时" };
  if (!res.ok) {
    const line = String(res.stderr || "").trim().split(/\r?\n/).pop() || `curl 退出码 ${res.code}`;
    return { ok: false, why: `下载失败：${line}` };
  }
  try {
    const st = await stat(dest);
    if (!st.size) return { ok: false, why: "下载到的文件是空的" };
  } catch {
    return { ok: false, why: "下载后找不到文件" };
  }
  return { ok: true, why: "" };
}

/**
 * 挂载 dmg 并返回挂载点。
 * @returns {Promise<{ok:boolean, mountPoint:string, why:string}>}
 */
export async function mountDmg(dmgPath, opts = {}) {
  const run = opts.runImpl || runProcess;
  const res = await run(
    "/usr/bin/hdiutil",
    // -nobrowse：不在 Finder 里弹窗口；-readonly：只读挂载，绝不改包内内容
    ["attach", "-nobrowse", "-readonly", "-mountrandom", tmpdir(), dmgPath],
    { timeoutMs: HDIUTIL_TIMEOUT_MS, signal: opts.signal }
  );
  if (!res.ok) {
    const line = String(res.stderr || res.stdout || "").trim().split(/\r?\n/).pop() || `hdiutil 退出码 ${res.code}`;
    return { ok: false, mountPoint: "", why: `挂载 dmg 失败：${line}` };
  }
  /* hdiutil 的 stdout 每行是「设备  <制表符>  分区类型  <制表符>  挂载点」三段
     （实测 od -c：段间是 \t，且各段自身用空格补齐对齐）。
     **必须按制表符切列取第 3 段**，不能用「最后一个以 / 开头的字段」——
     一个 dmg 有多个分区时会出现多行，只有带挂载点的那一行第 3 段才是路径。 */
  const lines = String(res.stdout || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cols = lines[i].split("\t").map((c) => c.trim());
    if (cols.length < 3) continue;
    const mountPoint = cols[cols.length - 1];
    /* 挂载点必须是绝对路径；设备节点（/dev/diskN）不是。 */
    if (mountPoint.startsWith("/") && !mountPoint.startsWith("/dev/")) {
      return { ok: true, mountPoint, why: "" };
    }
  }
  return { ok: false, mountPoint: "", why: "挂载成功但解析不出挂载点" };
}

/** 卸载 dmg（尽力而为，失败只记日志）。
 *
 * 用 `diskutil eject force`：`hdiutil detach -force` 已被 macOS 标为 deprecated
 * （实测会打印 `WARNING: 'hdiutil detach -force ...' is deprecated`）。
 */
export async function detachDmg(mountPoint, opts = {}) {
  const run = opts.runImpl || runProcess;
  const res = await run("/usr/sbin/diskutil", ["eject", "force", mountPoint], {
    timeoutMs: HDIUTIL_TIMEOUT_MS,
    signal: opts.signal,
  });
  return { ok: Boolean(res.ok), why: res.ok ? "" : String(res.stderr || "").trim().split(/\r?\n/).pop() || "" };
}

/**
 * 在目录里找指定名字的 pkg（最多向下找 3 层）。
 * @returns {Promise<string>} 绝对路径；找不到返回 ""
 */
export async function findPkgIn(dir, name, depth = 3) {
  const target = String(name || "").toLowerCase();
  const walk = async (current, level) => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return "";
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === target) return full;
    }
    if (level <= 0) return "";
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const hit = await walk(join(current, entry.name), level - 1);
      if (hit) return hit;
    }
    return "";
  };
  if (!dir || !name) return "";
  return walk(dir, depth);
}

/**
 * 探测「免密 sudo 是否已放行 installer -pkg」。
 *
 * 与 mas 同一套思路：`sudo -n` fail-fast，命令形态与真正执行一致，
 * 但 `-help` 无副作用（不会装任何东西）。
 *
 * @param {{signal?:AbortSignal, runImpl?:Function}} [opts]
 * @returns {Promise<boolean>}
 */
export async function probePasswordlessInstaller(opts = {}) {
  const run = opts.runImpl || runProcess;
  try {
    const res = await run("/usr/bin/sudo", ["-n", "/usr/sbin/installer", "-help"], {
      timeoutMs: 20000,
      signal: opts.signal,
    });
    if (!res.ok) return false;
    const text = `${res.stdout || ""}\n${res.stderr || ""}`;
    if (/a password is required|not allowed to run sudo|is not in the sudoers file/i.test(text)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * 用 `sudo -n installer -pkg <pkg> -target /` 安装一个 pkg。
 *
 * 参数与 Homebrew 的 `cask/artifact/pkg.rb` 完全一致（`-pkg <path> -target /`），
 * 只多了 `-n` 让 sudo 在需要密码时立刻失败。
 *
 * @param {string} pkgPath
 * @param {{signal?:AbortSignal, runImpl?:Function}} [opts]
 * @returns {Promise<{ok:boolean, needsPassword:boolean, cancelled:boolean, timedOut:boolean, text:string}>}
 */
export async function runInstallerPkg(pkgPath, opts = {}) {
  const run = opts.runImpl || runProcess;
  const res = await run("/usr/bin/sudo", ["-n", "/usr/sbin/installer", "-pkg", pkgPath, "-target", "/"], {
    timeoutMs: INSTALL_TIMEOUT_MS,
    signal: opts.signal,
  });
  const text = `${res.stdout || ""}\n${res.stderr || ""}`;
  const needsPassword = /a password is required|a terminal is required to read the password|is not in the sudoers file|not allowed to run sudo/i.test(text);
  const cancelled = Boolean(opts.signal && opts.signal.aborted);
  return {
    ok: Boolean(res.ok) && !needsPassword && !cancelled,
    needsPassword,
    cancelled,
    timedOut: Boolean(res.timedOut),
    text,
  };
}

/**
 * 把 installer 的失败输出翻译成用户能照做的下一步。
 * @param {{needsPassword:boolean, cancelled:boolean, timedOut:boolean, text:string}} r
 * @param {string} token
 * @returns {string}
 */
export function humanizeInstallerError(r, token) {
  if (!r) return "pkg 安装失败（未知原因）";
  if (r.cancelled) return "已取消";
  if (r.needsPassword) {
    return (
      "pkg 安装需要管理员权限，而后台进程没有终端、sudo 读不到密码。" +
      "请在终端执行：brew install --cask --force " + token + "；" +
      "或按 README 配置免密 sudo（只放行 installer -pkg）后重试"
    );
  }
  if (r.timedOut) return "pkg 安装超时（可能被杀）";
  const line = String(r.text || "").trim().split(/\r?\n/).filter(Boolean).pop() || "";
  return line ? `pkg 安装失败：${line}` : "pkg 安装失败";
}

/**
 * 结束后关掉 pkg 的 postinstall 自己启动的应用（对应 cask 的 postflight_steps）。
 *
 * 为什么需要：awesun / uuremote 的 pkg postinstall 会自己拉起应用，
 * Homebrew 装完都要把它关掉。我们自己装就也得做，否则装完应用会自己跳出来。
 * 用 `pkill -x <name>`（按进程名精确匹配），尽力而为 —— 失败只记日志。
 *
 * @param {string[]} names
 * @param {{signal?:AbortSignal, runImpl?:Function}} [opts]
 * @returns {Promise<void>}
 */
export async function terminateProcesses(names, opts = {}) {
  const run = opts.runImpl || runProcess;
  for (const name of Array.isArray(names) ? names : []) {
    const clean = String(name || "").trim();
    if (!clean) continue;
    try {
      await run("/usr/bin/pkill", ["-x", clean], { timeoutMs: 15000, signal: opts.signal });
    } catch {
      /* 关不掉不影响安装结果 */
    }
  }
}

/**
 * 备份即将被 pkg 覆盖的 .app（失败可回退）。
 *
 * pkg 的安装行为由包内脚本决定，可能「先删旧 app 再装新的」——中途失败会留下
 * 一个没有应用的空目录。这里在安装前把现有 .app 拷到临时目录，安装失败时还原。
 *
 * 必须用 `cp(..., { recursive: true })`：`.app` 是目录，而 `copyFile` 对目录会
 * 直接报 `ENOTSUP: operation not supported on socket`（实测）。
 *
 * @param {string[]} appPaths
 * @param {string} backupDir
 * @returns {Promise<Array<{path:string, backup:string}>>}
 */
export async function backupApps(appPaths, backupDir) {
  const out = [];
  for (const p of Array.isArray(appPaths) ? appPaths : []) {
    if (!p || !existsSync(p)) continue;
    const backup = join(backupDir, String(p).split("/").filter(Boolean).pop() || "app");
    try {
      await cp(p, backup, { recursive: true });
      out.push({ path: p, backup });
    } catch {
      /* 备份失败不阻断安装：只是失去回退能力 */
    }
  }
  return out;
}

export { DOWNLOAD_TIMEOUT_MS, INSTALL_TIMEOUT_MS, HDIUTIL_TIMEOUT_MS };
