/**
 * Mac App Store 应用（`mas`）的版本查询与更新。
 *
 * 为什么需要它：macOS 侧此前把 App Store 应用一律标成「系统负责」（`reason="store-managed"`），
 * 理由是「由 App Store 自己负责升级」。但 App Store 的自动更新默认是关的（系统设置 →
 * App Store → 自动更新），于是这些应用会长期停在旧版本而本插件一句「系统负责」了事。
 *
 * `mas`（Mac App Store CLI）能只读地回答两个问题，且**不需要 root**：
 *   - `mas list --json`      → 本机从 App Store 装了哪些应用、版本是多少
 *   - `mas outdated --json`  → 其中哪些有新版本、可以升到哪个版本
 * 所以扫描阶段可以接上真实结论，而不是继续说「不比较」。
 *
 * 边界（很重要）：
 *   - 这里**只读**。`mas list` / `mas outdated` 不会下载、不会安装、不会启动被检测应用。
 *   - `mas upgrade` **需要 root**（mas 7.0 的 help 原文：「Requires root privileges to
 *     update apps」），它内部用 `/usr/bin/sudo` 提权自己。后台进程没有终端，sudo 读不到
 *     密码就会失败（实测：`sudo: a terminal is required to read the password`）。
 *     执行侧的提权方式见 `runMasUpgrade` —— 由本插件用 `sudo -n` 显式提权，
 *     这样 sudoers 规则可控、可审计，而不是让 mas 自己去撞密码提示。
 *
 * 输出格式（实测 mas 7.0.0）：`--json` 打印的是 **NDJSON**（每行一个 JSON 对象），
 * 不是数组。`/opt/homebrew/bin/mas` 是 zsh 包装脚本，但 `list|outdated` 分支在带
 * `--json` 时透传原始 NDJSON（实测与直接调 libexec 二进制逐字节一致），所以这里按行解析。
 *
 * 所有命令都是绝对路径 + 参数数组，不经 shell。
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

import { runProcess } from "./proc.js";
import { isNewer, looksLikeVersion } from "./version.js";

/** mas 读取类命令（list / outdated）不需要 root，但要走 App Store 的私有 API，给足时间。 */
const READ_TIMEOUT_MS = 120000;

/** 单个 App Store 应用的更新可能包含几个 GB 的下载（Xcode），给 2 小时。 */
const UPGRADE_TIMEOUT_MS = 2 * 60 * 60 * 1000;

/**
 * 找到 `mas` 可执行文件。
 *
 * 与 engine.js 的 findBrew 同一套候选顺序：环境变量 → Homebrew 标准前缀 → PATH。
 * 找不到返回 null —— 调用方据此降级为「不比较 App Store 应用」，不报错、不中断扫描。
 *
 * @param {Record<string,string>} [env]
 * @returns {string|null}
 */
export function findMas(env = process.env) {
  const candidates = [];
  if (env.HOMEBREW_PREFIX) candidates.push(join(env.HOMEBREW_PREFIX, "bin", "mas"));
  candidates.push("/opt/homebrew/bin/mas", "/usr/local/bin/mas");
  const pathValue = env.PATH || env.Path || "";
  for (const entry of String(pathValue).split(":")) {
    const dir = entry.trim();
    if (dir.startsWith("/")) candidates.push(join(dir, "mas"));
  }
  for (const file of candidates) {
    try {
      if (existsSync(file)) return file;
    } catch {
      /* 不可访问的候选路径 */
    }
  }
  return null;
}

/**
 * 解析 mas 的 `--json` 输出（NDJSON：每行一个对象）。
 *
 * 为什么要容错：mas 7.0 的 `--json` 是**逐行** JSON，一旦某一行被截断（超时被杀、
 * 输出管道被包装脚本的 jq 打断）整个 `JSON.parse` 就会抛错，结果是「一个都读不到」。
 * 这里按行解析并跳过坏行 —— 宁可少读一个应用，也不要把整批都判成「读不到」。
 *
 * @param {string} text
 * @returns {Array<object>}
 */
export function parseMasNdjson(text) {
  const out = [];
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === "object") out.push(obj);
    } catch {
      /* 坏行跳过，不影响其它行 */
    }
  }
  return out;
}

/**
 * `mas list --json` → Map(bundleID → { adamID, bundleID, version, name })。
 *
 * 键用 bundleID 而不是 adamID：本插件枚举 `.app` 时读的是 `CFBundleIdentifier`，
 * 而 `mas list` 的每条记录都带 `bundleID`，两者实测 8/8 完全对上。
 *
 * @param {string} text `mas list --json` 的 stdout
 * @returns {Map<string,{adamID:string,bundleID:string,version:string,name:string}>}
 */
export function parseMasList(text) {
  const out = new Map();
  for (const row of parseMasNdjson(text)) {
    const bundleID = String(row.bundleID || "").trim();
    const adamID = String(row.adamID == null ? "" : row.adamID).trim();
    if (!bundleID || !adamID) continue;
    out.set(bundleID, {
      adamID,
      bundleID,
      version: String(row.version || "").trim(),
      name: String(row.displayName || row.name || bundleID).trim(),
    });
  }
  return out;
}

/**
 * `mas outdated --json` → Map(bundleID → { adamID, version, newVersion })。
 *
 * `version` 是本机已装版本，`newVersion` 是 App Store 上的新版（实测字段名如此）。
 * 只收「真的更新」的条目：mas 偶尔会把版本相同的应用也列进来，
 * 那种行交给调用方按版本比较再过滤掉更稳妥，这里只做结构化。
 *
 * @param {string} text `mas outdated --json` 的 stdout
 * @returns {Map<string,{adamID:string,bundleID:string,version:string,newVersion:string}>}
 */
export function parseMasOutdated(text) {
  const out = new Map();
  for (const row of parseMasNdjson(text)) {
    const bundleID = String(row.bundleID || "").trim();
    const adamID = String(row.adamID == null ? "" : row.adamID).trim();
    const newVersion = String(row.newVersion || "").trim();
    if (!bundleID || !adamID || !newVersion) continue;
    out.set(bundleID, {
      adamID,
      bundleID,
      version: String(row.version || "").trim(),
      newVersion,
    });
  }
  return out;
}

/**
 * 判断一个 App Store 应用是否有新版。
 *
 * 优先用 mas outdated 直接给的 `newVersion`；它缺失时退回「mas list 的版本 vs 磁盘版本」。
 * 两者都不可比时返回 false —— **不谎报有更新**。
 *
 * @param {{installed:string, masVersion?:string, newVersion?:string}} input
 * @returns {boolean}
 */
export function masHasUpdate({ installed, masVersion, newVersion }) {
  const cur = String(installed || "").trim();
  const next = String(newVersion || "").trim();
  if (next && looksLikeVersion(cur) && looksLikeVersion(next)) return isNewer(next, cur);
  // outdated 没报它，就看 mas 记录的版本是否比磁盘版本新（同一来源内的自洽比较）
  const recorded = String(masVersion || "").trim();
  if (recorded && looksLikeVersion(cur) && looksLikeVersion(recorded)) return isNewer(recorded, cur);
  return false;
}

/**
 * 读 mas 的版本号（用于界面展示「引擎：mas 7.0.0」）。
 *
 * @param {string} masPath
 * @param {{signal?:AbortSignal}} [opts]
 * @returns {Promise<string>} 版本串；失败返回 ""
 */
export async function masVersion(masPath, opts = {}) {
  if (!masPath) return "";
  const res = await runProcess(masPath, ["version"], { timeoutMs: 30000, signal: opts.signal });
  if (!res.ok) return "";
  const line = String(res.stdout || "").trim().split(/\r?\n/)[0] || "";
  return line.trim();
}

/**
 * 扫描用：一次拿到「App Store 应用 → 是否有新版」的全部事实。
 *
 * 两条命令并发跑（互不依赖，都是纯读）。任何一条失败都**不抛错**：
 * `available` 为空表示「本次没读到 mas 的结论」，调用方据此退回旧的
 * 「系统负责」文案，绝不因为 mas 不在就中断整次扫描。
 *
 * @param {object} p
 * @param {string} p.masPath
 * @param {(level:string,text:string)=>void} [p.log]
 * @param {AbortSignal} [p.signal]
 * @param {object} [p.deps] 测试注入点：{ runImpl }
 * @returns {Promise<{available:boolean, version:string, installed:Map, outdated:Map, error:string}>}
 */
export async function checkMasUpdates({ masPath, log, signal, deps = {} }) {
  const run = deps.runImpl || runProcess;
  const empty = { available: false, version: "", installed: new Map(), outdated: new Map(), error: "" };
  if (!masPath) return { ...empty, error: "未找到 mas" };

  const versionPromise = masVersion(masPath, { signal }).catch(() => "");
  const listPromise = run(masPath, ["list", "--json"], { timeoutMs: READ_TIMEOUT_MS, signal });
  const outdatedPromise = run(masPath, ["outdated", "--json"], { timeoutMs: READ_TIMEOUT_MS, signal });

  const [version, listRes, outdatedRes] = await Promise.all([
    versionPromise,
    listPromise.catch(() => ({ ok: false, stdout: "", stderr: "执行异常" })),
    outdatedPromise.catch(() => ({ ok: false, stdout: "", stderr: "执行异常" })),
  ]);

  /* 取消优先：用户点了取消就不是 mas 坏了，别把它报成故障。 */
  if (signal && signal.aborted) return { ...empty, version, error: "已取消" };

  const installed = listRes.ok ? parseMasList(listRes.stdout) : new Map();
  const outdated = outdatedRes.ok ? parseMasOutdated(outdatedRes.stdout) : new Map();

  let error = "";
  if (!listRes.ok && !outdatedRes.ok) {
    error = `mas list 与 mas outdated 均失败（${firstLine(listRes.stderr) || firstLine(outdatedRes.stderr) || "未知原因"}）`;
  } else if (!listRes.ok) {
    error = `mas list 失败（${firstLine(listRes.stderr) || "未知原因"}）`;
  } else if (!outdatedRes.ok) {
    /* 只有 outdated 失败：仍能列出应用与已装版本，只是不知道有没有新版。 */
    error = `mas outdated 失败（${firstLine(outdatedRes.stderr) || "未知原因"}）`;
  }

  if (log) {
    if (error) log("warn", `${error}；App Store 应用本次无法判断是否有新版本`);
    else log("info", `mas ${version || ""}：${installed.size} 个 App Store 应用，其中 ${outdated.size} 个有新版本`);
  }

  return { available: true, version, installed, outdated, error };
}

function firstLine(text) {
  return String(text || "").trim().split(/\r?\n/)[0] || "";
}

/**
 * 执行一个 App Store 应用的更新。
 *
 * 提权方式（关键设计）：mas 自己会调 `/usr/bin/sudo`，后台进程没终端 → 密码提示失败。
 * 这里改为由本插件用 `sudo -n` **显式**提权跑 mas：
 *   - `-n`（non-interactive）让 sudo 在需要密码时**立刻失败**而不是挂起等输入，
 *     于是「没配免密」这种状态能在一个明确的地方被识别并给出可操作提示；
 *   - sudoers 规则因此可以只针对这一条命令（见 README 的「免密 sudo」一节），
 *     而不是给 mas 一个宽泛的免密口子。
 *
 * **不**使用 `sudo -S` 从 stdin 喂密码：把管理员密码经管道传给子进程意味着密码要
 * 出现在进程内存/环境里，且需要用户提供明文密码。这个插件不做这件事。
 *
 * @param {object} p
 * @param {string} p.masPath
 * @param {string} p.adamID App Store 的 adamID（不是 bundleID）
 * @param {AbortSignal} [p.signal]
 * @param {object} [p.deps] 测试注入点：{ runImpl }
 * @returns {Promise<{ok:boolean, code:number|null, stdout:string, stderr:string, timedOut:boolean, needsPassword:boolean, cancelled:boolean}>}
 */
export async function runMasUpgrade({ masPath, adamID, signal, deps = {} }) {
  const run = deps.runImpl || runProcess;
  const id = String(adamID || "").trim();
  if (!masPath || !id) {
    return { ok: false, code: null, stdout: "", stderr: "缺少 mas 路径或 adamID", timedOut: false, needsPassword: false, cancelled: false };
  }
  const res = await run(
    "/usr/bin/sudo",
    ["-n", masPath, "upgrade", id],
    { timeoutMs: UPGRADE_TIMEOUT_MS, signal }
  );
  const text = `${res.stdout || ""}\n${res.stderr || ""}`;
  /* 「需要密码」与「被取消」必须和普通失败区分开：前者给 sudoers 指引，后者直接算取消。 */
  const needsPassword = /a password is required|a terminal is required to read the password|is not in the sudoers file|not allowed to run sudo/i.test(text);
  const cancelled = Boolean(signal && signal.aborted);
  return {
    ok: Boolean(res.ok) && !needsPassword && !cancelled,
    code: res.code,
    stdout: String(res.stdout || ""),
    stderr: String(res.stderr || ""),
    timedOut: Boolean(res.timedOut),
    needsPassword,
    cancelled,
  };
}

/**
 * 把 mas 的失败输出翻译成用户能照做的下一步。
 *
 * @param {{needsPassword:boolean, timedOut:boolean, cancelled:boolean, stdout:string, stderr:string, code:number|null}} r
 * @param {string} adamID
 * @returns {string}
 */
export function humanizeMasError(r, adamID) {
  if (!r) return "mas 更新失败（未知原因）";
  if (r.cancelled) return "已取消";
  if (r.needsPassword) {
    return (
      "mas upgrade 需要管理员权限，而后台进程没有终端、sudo 读不到密码。" +
      `请在终端执行：sudo mas upgrade ${adamID}；` +
      "或按 README 配置免密 sudo（只放行 mas upgrade）后重试"
    );
  }
  if (r.timedOut) return "mas upgrade 超时（可能被杀）";
  const line = firstLine(r.stderr) || firstLine(r.stdout);
  return line ? `mas upgrade 失败：${line}` : `mas upgrade 退出码 ${r.code}`;
}

export { READ_TIMEOUT_MS, UPGRADE_TIMEOUT_MS };
