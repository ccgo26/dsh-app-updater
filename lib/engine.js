/**
 * 更新引擎：扫描 → 排队 → 逐个「下载官网全量安装包 → 校验 → 静默安装 → 复核版本」。
 *
 * 设计取舍：
 *  - 检测只用 winget 的公开子命令（list / upgrade），不需要启动任何被检测的软件；
 *  - 更新优先走 winget download：它把**官网原始安装包**完整下载到本地（不是增量补丁），
 *    我们再自己用清单里的静默参数执行，做到「全量包 + 可留档 + 可回退」；
 *  - download 失败时退回 winget upgrade（同样是官网全量包，只是安装过程交给 winget）；
 *  - 每步都写日志，失败原因原样透出，不吞错误。
 */

import { mkdir, readdir, stat, readFile, writeFile, rm, rename, copyFile, mkdtemp, cp } from "node:fs/promises";
import { createReadStream, existsSync, lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, basename, isAbsolute } from "node:path";
import { homedir, tmpdir } from "node:os";

import { runProcess, outputText } from "./proc.js";
import { elevationAvailable, isElevated, runElevated } from "./elevate.js";
import {
  findWinget,
  runWinget,
  parseInstalledList,
  parseUpgradeList,
  parseWingetVersion,
  isWingetUnavailable,
} from "./winget.js";
import { readRegistryApps, normalizeName } from "./registry.js";
import { compareVersions, isNewer, looksLikeVersion } from "./version.js";
import { detectEnvironment, describeEnvironment, engineFor, ENGINE_BREW, ENGINE_WINGET } from "./platform.js";
import { scanAppBundles, fetchCaskCatalog, parseCaskCatalog, buildMacosItems, createCaskMatcher, applicationDirs, mainVersionOf, splitCaskVersion, isBuildOnlyVersion, sameCaskVersion, caskMainIsNewer, readCatalogCacheMeta, catalogCachePath } from "./macos.js";
// 修坑：版本归一统一由 macos.js 的 mainVersionOf 提供，engine.js 不再自带一份重复实现。
import { downloadFile, planSegments, DEFAULT_THREADS, isHttpUrl, canMultipart, describeDownload } from "./multipart.js";
import { checkAppUpdateSources } from "./appcast.js";
import { findMas, checkMasUpdates, runMasUpgrade, humanizeMasError, parseMasList } from "./mas.js";
import {
  pkgNameFromArtifacts,
  postflightTerminateNames,
  sha256OfFile,
  downloadTo,
  mountDmg,
  detachDmg,
  findPkgIn,
  probePasswordlessInstaller,
  runInstallerPkg,
  humanizeInstallerError,
  terminateProcesses,
  backupApps,
} from "./pkg-install.js";
import { applySourceFailure } from "./source-failures.js";

const INSTALLER_EXT = /\.(exe|msi|msix|appx|msixbundle|pkg|dmg)$/i;
// 修坑：下载目录磁盘配额（4 GiB），新一轮更新开始时按 mtime 从旧清理。
const MAX_DOWNLOAD_BYTES = 4 * 1024 * 1024 * 1024;
const DOWNLOAD_ARTIFACT = /\.(exe|msi|msix|msixbundle|appx|pkg|dmg|ya?ml)$/i;
/* 磁盘配额只删「本插件自己产出的」文件：moveIntoDownloadDir 会给每个回迁文件写一个
   同名 .dsh-app-updater 侧车标记，pruneDownloadDir 只认带标记的文件。
   否则用户把 downloadDir 指到 ~/Downloads 时，按扩展名清理会删掉用户自己的安装包。 */
const OWNED_SIDECAR = ".dsh-app-updater";
// 修坑：下载阶段并发度（安装/兜底/复核仍严格串行）。
const DOWNLOAD_CONCURRENCY = 3;
/* 1.5.0：单次下载的连接数上限（用户可在设置里调，16 是实测最优的默认值）。 */
const MAX_DOWNLOAD_THREADS = 64;

/** 线程数归一：非数值/越界一律回到默认 16，并夹到 [1, 64]。 */
export function clampThreads(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_THREADS;
  return Math.max(1, Math.min(Math.round(n), MAX_DOWNLOAD_THREADS));
}

/** 当前环境（进程级缓存：同一次运行里平台/架构不会变）。 */
let cachedEnv = null;
export function currentEnvironment() {
  if (!cachedEnv) cachedEnv = detectEnvironment();
  return cachedEnv;
}

/* ------------------------------------------------------------------ *
 * 清单解析（只取我们需要的字段，不引第三方 YAML 库）
 * ------------------------------------------------------------------ */

/**
 * 从 winget download 落盘的 merged manifest 里提取安装信息。
 * 只做「按缩进扫描」的定向提取：InstallerType / Silent 参数 / Scope / InstallerUrl。
 */
export function parseInstallerManifest(yamlText) {
  const text = String(yamlText || "").replace(/\r\n?/g, "\n");
  const info = {
    installerType: "",
    installerUrl: "",
    silent: "",
    silentWithProgress: "",
    scope: "",
    elevation: "",
    productCode: "",
  };
  /* 逐个 installer 块收集，供「按可运行架构挑包」使用（见 pickInstallerBlock）。
     winget 的 merged manifest 里一个包可以有多个 - Architecture: 块（x64/x86/arm64），
     各自带自己的 InstallerUrl 与 InstallerSha256。 */
  info.installers = [];
  let block = null;
  const lines = text.split("\n");
  let inInstallers = false;
  let inSwitches = false;
  let switchIndent = -1;
  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+$/, "");
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();
    if (/^Installers:\s*$/.test(trimmed)) {
      inInstallers = true;
      inSwitches = false;
      continue;
    }
    if (inInstallers && indent === 0 && /^[A-Za-z]/.test(trimmed)) {
      // 回到顶层键：Installers 段结束
      inInstallers = false;
      inSwitches = false;
    }
    if (!inInstallers) continue;

    if (/^InstallerSwitches:\s*$/.test(trimmed)) {
      inSwitches = true;
      switchIndent = indent;
      continue;
    }
    if (inSwitches && indent <= switchIndent && !/^InstallerSwitches:/.test(trimmed)) {
      inSwitches = false;
    }

    if (inSwitches) {
      const m = trimmed.match(/^(SilentWithProgress|Silent|Log|InstallLocation):\s*(.+)$/);
      if (m) {
        const value = stripQuotes(m[2]);
        if (m[1] === "Silent") info.silent = value;
        else if (m[1] === "SilentWithProgress") info.silentWithProgress = value;
      }
      continue;
    }

    // YAML 列表项（`- Architecture: x64`）标志着新 Installer 块开始：先清掉上一块
    // 的架构，防止「块里没有 Architecture 键时拿别块的架构去配对哈希」。
    if (/^-\s+\w/.test(trimmed)) {
      info._lastArch = "";
      if (inInstallers) {
        block = { arch: "", url: "", sha256: "", scope: "", installerType: "", switches: {} };
        info.installers.push(block);
      }
    }
    const kv = trimmed.match(/^(?:-\s+)?(InstallerType|InstallerUrl|Scope|ElevationRequirement|ProductCode|Architecture|InstallerSha256|Custom):\s*(.+)$/);
    if (kv) {
      const value = stripQuotes(kv[2]);
      switch (kv[1]) {
        case "InstallerType":
          if (block) block.installerType = value;
          if (!info.installerType) info.installerType = value;
          break;
        case "InstallerUrl":
          if (block) block.url = value;
          if (!info.installerUrl) info.installerUrl = value;
          break;
        case "Architecture":
          // merged 清单里每个 Installer 块各带 Architecture + InstallerSha256。
          // 配对收集，最后由 pickInstallerSha256 用实际架构或落盘文件名选定；
          // 配对不出来时宁可不做校验，也绝不拿「别的架构的哈希」把正确文件判成篡改。
          info._lastArch = value;
          if (block) block.arch = value;
          break;
        case "InstallerSha256": {
          const map = (info.sha256ByArch ||= {});
          map[String(info._lastArch || "any").toLowerCase()] = value.toLowerCase();
          if (block) block.sha256 = value.toLowerCase();
          break;
        }
        case "Custom":
          // 清单里的 Custom 开关（如夸克的 /CURRENTUSER 与 /ALLUSERS）决定 user/machine 范围。
          if (block && !block.switches.custom) block.switches.custom = value;
          break;
        case "Scope":
          if (block && !block.scope) block.scope = value;
          if (!info.scope) info.scope = value;
          break;
        case "ElevationRequirement":
          if (!info.elevation) info.elevation = value;
          break;
        case "ProductCode":
          if (!info.productCode) info.productCode = value;
          break;
        default:
          break;
      }
    }
  }
  return info;
}

function stripQuotes(value) {
  let v = String(value || "").trim();
  if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) {
    v = v.slice(1, -1);
  }
  return v;
}

/** 流式 SHA-256（安装包常有几百 MB～GB，绝不整读进内存）。失败返回 null。 */
export function sha256File(path) {
  return new Promise((resolve) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("error", () => resolve(null));
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

/**
 * 从按架构收集的哈希里挑出「本次落盘这个文件」对应的声明哈希。
 *
 * @param {{sha256ByArch?: Record<string,string>}} info 清单解析结果
 * @param {string} arch 本机/请求的架构（x64 / arm64 …）
 * @param {string} fileName 实际下载到的文件名（merged 清单常把架构写进文件名）
 * @returns {string|null} 期望哈希；无法可靠配对时 null（调用方据此跳过校验）
 */
export function pickInstallerSha256(info, arch, fileName) {
  const map = info && info.sha256ByArch;
  if (!map) return null;
  const keys = Object.keys(map);
  if (!keys.length) return null;
  const wanted = String(arch || "").toLowerCase();
  if (wanted && map[wanted]) return map[wanted];
  // 文件名里带架构标记时用它配对。注意软件官网的命名习惯并不统一：
  // Git 用 `-64-bit`，Node 用 `-x64`，VS Code 用 `arm64` —— 所以每个 arch 键
  // 都带一组别名来匹配，而不是只做 `name.includes(key)`。
  //
  // 分「强/弱」两轮：`win32` 是**平台**名（Win32 API）而不是架构标记，Electron 系
  // 的文件名把两者拼在一起（`App-win32-x64.exe` = 平台 win32 + 架构 x64）。若按
  // 对象键顺序先试 x86，`win32` 会抢先命中 → 拿 x86 的哈希去校验 x64 的包 →
  // 误报「哈希与清单声明不一致」→ 拒绝安装并白跑一次 winget 兜底。
  // 所以强别名先全部试一遍，弱别名（只有 win32）只在没有更强线索时兜底。
  const STRONG_ALIASES = {
    x64: ["x64", "64-bit", "64bit", "win64", "amd64"],
    arm64: ["arm64", "aarch64", "winarm"],
    x86: ["x86", "32-bit", "32bit", "ia32"],
  };
  const WEAK_ALIASES = { x86: ["win32"] };
  const name = String(fileName || "").toLowerCase();
  const pick = (aliasTable) => {
    for (const k of keys) {
      if (k === "any") continue;
      const probes = aliasTable[k] || (aliasTable === WEAK_ALIASES ? [] : [k]);
      if (probes.some((p) => name.includes(p))) return map[k];
    }
    return null;
  };
  const strong = pick(STRONG_ALIASES);
  if (strong) return strong;
  const weak = pick(WEAK_ALIASES);
  if (weak) return weak;
  // 只有一份哈希（绝大多数单架构包）时可以直接用它
  if (keys.length === 1) return map[keys[0]];
  return null;
}

/** 校验已下载的安装包；返回 {ok, skipped, expected, actual, error}。 */
export async function verifyInstallerHash(installerPath, info, arch, log) {
  const expected = pickInstallerSha256(info, arch, basename(installerPath));
  if (!expected) {
    if (log) log("info", "清单里没有可配对的 InstallerSha256，跳过本地复核（winget 下载时已校验过一次）");
    return { ok: true, skipped: true };
  }
  if (!/^[0-9a-f]{64}$/.test(expected)) return { ok: true, skipped: true };
  const actual = await sha256File(installerPath);
  if (!actual) {
    return { ok: false, error: `安装包无法读取，无法校验哈希：${installerPath}` };
  }
  if (actual !== expected) {
    return {
      ok: false,
      expected,
      actual,
      error: `安装包哈希与清单声明不一致（可能被替换或下载损坏）\n  期望 ${expected}\n  实际 ${actual}`,
    };
  }
  if (log) log("info", `安装包哈希复核通过（SHA-256 ${actual.slice(0, 16)}…）`);
  return { ok: true, expected, actual };
}

/** 根据安装包类型给出静默安装参数（清单没写时的兜底）。 */
export function defaultSilentArgs(installerType, filePath) {
  const type = String(installerType || "").toLowerCase();
  const ext = String(filePath || "").toLowerCase();
  if (type === "msi" || ext.endsWith(".msi")) return ["/qn", "/norestart"];
  if (type === "inno" || type === "innosetup") return ["/SP-", "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"];
  if (type === "nullsoft" || type === "nsis") return ["/S"];
  if (type === "burn" || type === "wix") return ["/quiet", "/norestart"];
  if (type === "msix" || type === "appx") return [];
  // 未知 exe：优先 Inno 参数（国内/开源软件最常见），失败时由上层改用 winget upgrade
  return ["/S"];
}

/** 把清单里的 Silent 字符串切成参数数组（保留引号内的整体）。 */
export function splitSwitchArgs(silent) {
  const text = String(silent || "").trim();
  if (!text) return [];
  const out = [];
  let current = "";
  let quote = null;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === " ") {
      if (current) {
        out.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) out.push(current);
  return out;
}

/**
 * 决定用什么参数跑安装包。
 *
 * 顺序很重要：清单里声明的 Silent 参数优先（那是发布方自己给的、与安装包
 * 完全匹配的一组开关）；没有清单时才按安装包类型猜。
 *
 * 注意：清单里的 `/LOG="<LOGPATH>"` 是占位符模板，不能原样传，所以这里只
 * 取 Silent / SilentWithProgress 两项，占位符再单独剔除。
 */
export function resolveInstallArgs(info, installerPath) {
  const declared = (info && (info.silent || info.silentWithProgress)) || "";
  // 占位符模板（<LOGPATH> / <INSTALLPATH>）不能原样传给安装包：删掉占位符，
  // 再把因此变空值的开关（形如 /LOG=）整条剔除。
  const cleaned = String(declared).replace(/<[A-Za-z_]+>/g, "").replace(/\s+/g, " ").trim();
  const declaredArgs = splitSwitchArgs(cleaned).filter((a) => {
    if (!a) return false;
    if (/^\/?[A-Za-z]+=$/.test(a)) return false; // /LOG= 这类空值开关
    return true;
  });
  if (declaredArgs.length) return declaredArgs;
  return defaultSilentArgs(info && info.installerType, installerPath);
}

/* ------------------------------------------------------------------ *
 * 扫描
 * ------------------------------------------------------------------ */

export function resolveDownloadDir(settings) {
  const custom = String((settings && settings.downloadDir) || "").trim();
  if (custom && isAbsolute(custom)) return custom;
  return join(homedir(), "Downloads", "DSH App Updater");
}

function isStoreId(id) {
  return /^(MSIX|MSSTORE)\\/i.test(String(id || ""));
}

/**
 * 包名里显式写死的架构标记（winget 的 VCRedist / .NET Runtime 这类多架构包
 * 用 ID 后缀区分：Microsoft.VCRedist.2015+.arm64 / .x64 / .x86）。
 * 返回该条目专属的架构；没有标记返回 ""（通用包）。
 *
 * 注意：这**只**适用于「同一个应用按架构拆成多个独立 ID」的少数情况。
 * 绝大多数应用（抖音、企业微信…）只有一个 ID，安装程序是 32 位但同样能装在
 * x64 机器上 —— 那种情况不能用这个函数判死，见 chooseCompatibleArch。
 */
export function idArchSuffix(id) {
  const s = String(id || "");
  const m = s.match(/[.](arm64|x64|x86|win32|ia32|amd64|aarch64)$/i);
  if (!m) return "";
  const a = m[1].toLowerCase();
  if (a === "win32" || a === "ia32" || a === "x86") return "x86";
  if (a === "amd64" || a === "x64") return "x64";
  return "arm64";
}

/**
 * 本机架构与该条目是否相容。winget 的 upgrade 列表会把所有架构的变体都列出来
 * （实测 x64 机器上 Microsoft.VCRedist.2015+.arm64 也被判为「可升级」），
 * 但 --architecture x64 下载必然报「软件目录里找不到该包」，兜底同样失败；
 * 微软文档也明确 ARM64 VC++ 不能装在 x64 机器上。
 * 这类条目应在扫描阶段标成「架构不匹配、需手动」，不进入一键更新队列。
 */
export function archMismatchFor(id, env) {
  const wanted = idArchSuffix(id);
  if (!wanted || !env || !env.arch) return false;
  return !archIsRunnable(wanted, env.arch);
}

/**
 * 这个架构的安装包能不能装在本机架构上。
 *
 * Windows 的向下兼容是硬事实：x64 的 Windows 能跑 32 位（x86）安装包和程序，
 * 反过来不行。旧实现用「等于」判定，于是 x64 机器上的 32 位包（抖音、企业微信
 * 的清单里只有 x86）被判成「架构不适用」，直接不列出、不更新 —— 用户看着
 * 「本该有更新却报错」。
 *
 * 正确判据：
 *  - 本机 x64  → 兼容 x64 / x86（以及不标架构的通用包）
 *  - 本机 x86  → 只兼容 x86
 *  - 本机 arm64 → 兼容 arm64 / x86（Windows on ARM 有 x86 模拟）；x64 在
 *    Windows 11 ARM 上有模拟但清单里标 x64 的包通常也能装，这里保守放行 x86 与 arm64，
 *    x64 交给 winget 自己按 --architecture 匹配后的结果判断。
 */
export function archIsRunnable(pkgArch, machineArch) {
  const a = String(pkgArch || "").toLowerCase();
  const m = String(machineArch || "").toLowerCase();
  if (!a || !m) return true;
  if (a === m) return true;
  if (m === "x64") return a === "x86";
  if (m === "arm64") return a === "x86" || a === "x64";
  return false; // 本机 x86 装不了 x64 / arm64 包
}

/**
 * 安装包文件名里的架构标注（winget download 落盘名形如
 * `Node.js (LTS)_26.14.0_Machine_X64_wix_zh-CN.msi`）。
 * 返回 "" 表示未标注（通用包，放行）。
 */
export function installerArchOf(name) {
  const text = String(name || "");
  const m = text.match(/(?:^|[._\-\s])(x64|arm64|aarch64|amd64|x86|arm|neutral)(?=[._\-\s]|\.[a-z]+$|$)/i);
  if (!m) return "";
  const a = m[1].toLowerCase();
  if (a === "neutral") return "";
  if (a === "amd64" || a === "x64") return "x64";
  if (a === "x86" || a === "win32" || a === "ia32") return "x86";
  return "arm64";
}

/** 安装包架构是否与本机冲突（未标注一律放行；x86 包在 x64 / ARM64 上可运行）。 */
export function installerArchMismatchFor(name, env) {
  const arch = installerArchOf(name);
  if (!arch || !env || !env.arch) return false;
  return !archIsRunnable(arch, env.arch);
}

/**
 * 从「候选安装包」里挑出本机能跑的那一份。
 *
 * 为什么要挑而不是直接 --architecture x64：
 *  winget 的 --architecture 是**严格匹配**，清单里只有 x86 时会直接报
 *  「找不到适用的安装程序」(0x8A150010)，而那个 x86 包其实装得进 x64 机器。
 *  抖音 / 企业微信的清单就是这种结构，于是每次都失败。
 *
 * 挑选顺序：完全一致 → 可运行的降级（x64 机器上的 x86）→ 通用（不标架构）。
 *
 * @param {string[]} candidates 清单里出现的架构（"x64" / "x86" / "arm64" / "" 表示未标注）
 * @param {string} machineArch 本机架构
 * @returns {string|null} 该传给 --architecture 的值；null = 不要带这个参数（交给 winget 自动挑）
 */
export function chooseCompatibleArch(candidates, machineArch) {
  const list = (Array.isArray(candidates) ? candidates : [])
    .map((c) => String(c || "").toLowerCase())
    .filter(Boolean);
  const machine = String(machineArch || "").toLowerCase();
  if (!machine) return null;
  // 架构全都没有标注（通用包）：不带 --architecture，让 winget 自己选
  if (!list.length) return null;
  if (list.includes(machine)) return machine;
  // 向下兼容：x64 机器吃 x86；ARM64 机器吃 x86（模拟）
  if (machine === "x64" && list.includes("x86")) return "x86";
  if (machine === "arm64" && list.includes("x86")) return "x86";
  if (machine === "arm64" && list.includes("x64")) return "x64";
  // 清单里只有本机跑不了的架构（如 x86 机器上的 x64 包）：保持严格匹配，让它如实报错
  return machine;
}

/**
 * 从清单的多个 installer 块里挑出「本机能装」的那一个。
 *
 * 动机同 chooseCompatibleArch，但这里直接拿到 URL 与 SHA-256，可以绕开
 * winget 的严格匹配：清单里只有 x86 时，winget --architecture x64 必然报
 * 0x8A150010，而那个 x86 包其实装得进 x64 机器。
 *
 * @param {{installers?: Array<{arch:string,url:string,sha256:string}>}} info 解析后的清单
 * @param {string} machineArch 本机架构
 * @param {string} [wantScope] 优先匹配的 scope（"user" / "machine"）
 * @returns {{arch:string,url:string,sha256:string,scope:string,installerType:string}|null}
 */
export function pickInstallerBlock(info, machineArch, wantScope) {
  const list = (info && Array.isArray(info.installers) ? info.installers : []).filter((b) => b && b.url);
  if (!list.length) return null;
  const machine = String(machineArch || "").toLowerCase();
  const rank = (b) => {
    const a = String(b.arch || "").toLowerCase();
    // 完全一致最强，其次是能跑的降级，未标注（通用包）最弱但可用
    if (!a) return 2;
    if (a === machine) return 0;
    return archIsRunnable(a, machine) ? 1 : 99;
  };
  const usable = list.filter((b) => rank(b) < 99);
  if (!usable.length) return null;
  usable.sort((x, y) => {
    const d = rank(x) - rank(y);
    if (d !== 0) return d;
    // 同架构多 scope 时优先用户指定的那一份
    if (wantScope) {
      const sx = String(x.scope || "").toLowerCase() === wantScope ? 0 : 1;
      const sy = String(y.scope || "").toLowerCase() === wantScope ? 0 : 1;
      if (sx !== sy) return sx - sy;
    }
    return 0;
  });
  return usable[0];
}

/**
 * 清单里的所有架构（含未标注 → 记为 ""）。用于决定 --architecture 传什么。
 */
export function manifestArches(info) {
  const set = new Set();
  for (const b of (info && Array.isArray(info.installers) ? info.installers : [])) {
    set.add(String((b && b.arch) || "").toLowerCase());
  }
  return [...set];
}

/**
 * 执行一次完整扫描。
 * @param {{ settings: object, log: (level: string, text: string) => void, signal?: AbortSignal }} ctx
 */
export async function scanApps({ settings, log, signal, sourceFailures = {} }) {
  const startedAt = Date.now();
  const warnings = [];
  const env = currentEnvironment();

  log("info", `运行环境：${describeEnvironment(env)}（引擎：${engineFor(env.family)}）`);

  if (env.family === "macos") {
    return scanMacos({ settings, log, signal, env, startedAt, warnings });
  }
  if (env.family !== "windows") {
    log("warn", `当前系统 ${env.platform} 没有可用的更新引擎，本插件支持 Windows 与 macOS`);
    return {
      env,
      engine: { id: engineFor(env.family), available: false, version: "", path: "" },
      scannedAt: Date.now(),
      startedAt,
      stats: { total: 0, upgradable: 0, unsupported: 0 },
      items: [],
      warnings: [`当前系统 ${env.platform} 暂不支持（本插件面向 Windows 与 macOS）`],
      catalogMeta: null,
    };
  }

  const wingetPath = findWinget();

  /** @type {Map<string, any>} */
  const byId = new Map();
  /** @type {Map<string, string>} id → available */
  const availableById = new Map();

  let wingetInfo = { available: false, version: "", path: wingetPath || "" };
  if (wingetPath) {
    const ver = await runWinget(wingetPath, ["--version"], { timeoutMs: 20000 });
    const version = parseWingetVersion(ver.stdout);
    wingetInfo = { available: ver.ok && !!version, version, path: wingetPath };
    if (!wingetInfo.available) warnings.push("winget 无法执行，仅使用注册表检测（无法判断是否有新版本）");
  } else {
    warnings.push("未找到 winget.exe，仅使用注册表检测（无法判断是否有新版本）");
  }

  if (wingetInfo.available) {
    log("info", "正在读取 winget 已安装清单…");
    const listRes = await runWinget(
      wingetPath,
      ["list", "--accept-source-agreements", "--disable-interactivity"],
      { timeoutMs: 240000, signal }
    );
    // 取消必须向上抛，绝不能把「被 kill 剩下的半截 stdout」解析成清单去覆盖上一次完整结果
    if (signal && signal.aborted) throw new Error("扫描已取消");
    if (!listRes.ok && isWingetUnavailable(listRes)) {
      warnings.push(`winget list 失败：${firstLine(outputText(listRes)) || "未知错误"}`);
      wingetInfo.available = false;
    } else if (!listRes.ok) {
      // 超时被杀：stdout 是半截的。如实警告并降级到注册表源，而不是静默当成「就这么几个应用」。
      warnings.push(`winget list ${listRes.error === "timeout" ? "超时" : `异常退出（exit ${listRes.code}）`}：本次已安装清单可能不完整`);
    } else {
      const installed = parseInstalledList(listRes.stdout);
      log("info", `winget 报告 ${installed.length} 个已安装条目`);
      for (const item of installed) {
        if (!item.id) continue;
        byId.set(item.id, {
          id: item.id,
          name: item.name || item.id,
          version: item.version || "",
          available: "",
          publisher: "",
          source: /^(MSIX|MSSTORE)\\/i.test(item.id) ? "msstore" : "winget",
          installLocation: "",
          hasUpdate: false,
          updateSupported: false,
          reason: null,
          kind: null,
        });
      }

      log("info", "正在向软件目录查询可用更新…");
      const upRes = await runWinget(
        wingetPath,
        ["upgrade", "--include-unknown", "--accept-source-agreements", "--disable-interactivity"],
        { timeoutMs: 240000, signal }
      );
      if (signal && signal.aborted) throw new Error("扫描已取消");
      // 只有 ok 才解析。原来的 `upRes.ok || upRes.stdout` 把超时/被杀残留的半截 stdout
      // 字符串真值当成功 → 解析出残缺清单 → hasUpdate 全 false → 用户看到「无更新」。
      // macOS 路径在 1.3.4 修过同款 bug（见 scanMacos），这次补上 Windows 侧。
      if (upRes.ok) {
        const upgradable = parseUpgradeList(upRes.stdout);
        log("info", `软件目录报告 ${upgradable.length} 个可更新条目`);
        for (const item of upgradable) {
          if (!item.id) continue;
          if (item.available) availableById.set(item.id, item.available);
          const existing = byId.get(item.id);
          if (existing) {
            existing.available = item.available || "";
            if (!existing.version && item.version) existing.version = item.version;
          } else {
            byId.set(item.id, {
              id: item.id,
              name: item.name || item.id,
              version: item.version || "",
              available: item.available || "",
              publisher: "",
              source: "winget",
              installLocation: "",
              hasUpdate: false,
              updateSupported: false,
              reason: null,
              kind: null,
            });
          }
        }
      } else {
        warnings.push(`查询可用更新失败（${upRes.error === "timeout" ? "超时" : `exit ${upRes.code}`}），本次只能显示已安装清单，可能漏报可更新应用`);
      }
    }
  }

  // 注册表兜底：补齐 winget 目录未收录的应用，并给 winget 条目补上发布者/安装位置
  // 用 `!== false` 而不是真值判断：缺字段时按默认「开启」处理，与 969/1085 行一致。
  // 真值判断会让「键不存在」被当成「用户关掉了」，静默丢掉整个注册表源。
  if (settings.includeRegistryOnly !== false) {
    if (signal && signal.aborted) throw new Error("扫描已取消");
    log("info", "正在读取注册表已安装应用…");
    const reg = await readRegistryApps(process.env, signal);
    if (!reg.ok) {
      warnings.push(`注册表读取失败：${reg.error || "未知错误"}`);
    } else {
      log("info", `注册表报告 ${reg.apps.length} 个应用`);
      const nameIndex = new Map();
      for (const app of byId.values()) nameIndex.set(normalizeName(app.name), app);
      for (const r of reg.apps) {
        const key = normalizeName(r.name);
        const matched = key ? nameIndex.get(key) : null;
        if (matched) {
          if (!matched.publisher && r.publisher) matched.publisher = r.publisher;
          if (!matched.installLocation && r.location) matched.installLocation = r.location;
          if (!matched.version && r.version) matched.version = r.version;
          continue;
        }
        const id = `reg:${r.key || key || r.name}`;
        if (byId.has(id)) continue;
        byId.set(id, {
          id,
          name: r.name,
          version: r.version || "",
          available: "",
          publisher: r.publisher || "",
          source: "registry",
          installLocation: r.location || "",
          hasUpdate: false,
          updateSupported: false,
          reason: null,
          kind: null,
        });
      }
    }
  }

  // 汇总判定
  const items = [];
  // 修坑：Windows 侧也统计 manual（目录里有新版但本插件判为不可一键更新）。
  // item.available 在 !hasUpdate 时会被清空，只能用汇总时的局部 available 计数。
  let manualCount = 0;
  /* 1.4.4：架构不匹配单独计数。这类行 hasUpdate=true 且 reason="arch-mismatch"，
     但 winget 的 download/upgrade 都注定拿不到适用安装包（x64 机上的 .arm64 变体），
     属于「目录里有新版、本机装不了」，不是「装得上但有风险」。混进 manual 会让
     用户以为点一下能好，混进 upgradable 更会制造必然失败。 */
  let archMismatchCount = 0;
  for (const app of byId.values()) {
    if (!settings.includeStoreApps && app.source === "msstore") continue;
    if (settings.includeRegistryOnly === false && app.source === "registry") continue;
    const available = app.available || availableById.get(app.id) || "";
    let hasUpdate = false;
    let reason = null;
    let updateSupported = false;

    if (isStoreId(app.id) || app.source === "msstore") {
      reason = "store-managed";
    } else if (archMismatchFor(app.id, env)) {
      /* ID 里写死的架构与本机不符（x64 机上的 .arm64 变体）。
         1.4.6 收紧口径：这类条目不属于本机，既不能有可用版本，也不能算「有新版本」。
         以前保留 hasUpdate=true + available，只会让界面出现一行
         「架构不匹配 / 可升级到 14.52.37029.0」——自相矛盾的展示。 */
      reason = "arch-mismatch";
      hasUpdate = false;
      updateSupported = false;
      archMismatchCount += 1;
      app.archNote = `该包只有 ${idArchSuffix(app.id)} 版本，本机是 ${env.arch}：不列出可用版本`;
    } else if (!available) {
      reason = app.source === "registry" ? "not-in-catalog" : null;
    } else if (!looksLikeVersion(app.version)) {
      // winget 显示 Unknown：无法确认是否真的更新，按可更新处理但不静默判定
      hasUpdate = true;
      updateSupported = true;
    } else if (isNewer(available, app.version)) {
      hasUpdate = true;
      updateSupported = true;
    } else {
      hasUpdate = false;
    }

    if (hasUpdate && !updateSupported && !reason) reason = "unknown-version";
    // 有 available 但没被判为可更新、且不是「商店托管」→ 需手动处理（store-managed/not-in-catalog 不计）。
    // 架构不匹配不算「需手动」：本机根本没有它需要的架构，不是「你可以自己动手升」。
    if (!hasUpdate && available && reason !== "store-managed" && reason !== "arch-mismatch") manualCount += 1;
    /* 1.4.1：命中「官网下载源 403」记录的行，从「可一键更新」降级为「需手动」。
       目录里确实有新版（hasUpdate 保留），但 winget 两条通道都拿不到安装包 ——
       不降级的话用户点「全部更新」必然得到「成功 0 / 1（1 个失败）」。 */
    const built = {
      ...app,
      available: hasUpdate ? available : "",
      hasUpdate,
      updateSupported,
      reason: hasUpdate && updateSupported ? null : reason,
    };
    const applied = applySourceFailure(built, sourceFailures);
    if (applied.changed) manualCount += 1;
    items.push(applied.item);
  }

  items.sort((a, b) => {
    if (a.hasUpdate !== b.hasUpdate) return a.hasUpdate ? -1 : 1;
    if (a.updateSupported !== b.updateSupported) return a.updateSupported ? -1 : 1;
    return String(a.name).localeCompare(String(b.name), "zh-Hans-CN");
  });

  const stats = {
    total: items.length,
    upgradable: items.filter((i) => i.hasUpdate && i.updateSupported).length,
    // 修坑：补 manual 口径，让「可更新 + 需手动 + 不支持」与 total 自洽（与 macOS 对齐）。
    manual: manualCount,
    // 1.4.4：架构不匹配的行单独计数，前端状态栏据此说明「另有 N 个架构不匹配」。
    // 它们同时计入 manual（口径保持自洽），但 main 统计里单列一份供展示。
    archMismatch: archMismatchCount,
    // 1.4.1：带 latestNewer 的「需手动」行不再重复计入「未收录」（前端分段互斥）。
    unsupported: items.filter((i) => i.hasUpdate && !i.updateSupported && !(i.latestNewer && i.latestVersion)).length,
  };

  /* 1.4.4：可更新条数与实际能一键更新的条数不是一回事时，日志里点明差额来源，
     免得用户看到「2 个可更新」却只成功 0/1 时不知道该怪谁。 */
  const archNote = stats.archMismatch > 0 ? `（已排除 ${stats.archMismatch} 个架构不适用本机的条目）` : "";
  log("success", `扫描完成：${stats.total} 个应用，${stats.upgradable} 个可更新${archNote}`);

  return {
    env,
    engine: {
      id: ENGINE_WINGET,
      available: Boolean(wingetInfo.available),
      version: wingetInfo.version || "",
      path: wingetInfo.path || "",
    },
    winget: wingetInfo,
    scannedAt: Date.now(),
    startedAt,
    stats,
    items,
    warnings,
    catalogMeta: null,
  };
}

/* ------------------------------------------------------------------ *
 * 提权、复核与「自带更新服务」
 * ------------------------------------------------------------------ */

/**
 * winget 的 --ignore-security-hash 是否可用。
 * 微软官方限制（winget-cli #3640）：需要管理员设置 InstallerHashOverride 已开启，
 * 且**不能在管理员会话里**使用；本插件的 winget upgrade 兜底走提权上下文，
 * 所以只有主流程的非提权 winget download 能用这条逃生通道。
 * 用 winget settings export 读实际设置，不猜、不改用户配置。
 */
async function wingetHashOverrideAvailable() {
  try {
    const exe = findWinget();
    if (!exe) return false;
    const elevated = await isElevated();
    if (elevated) return false;
    const res = await runWinget(exe, ["settings", "export"], { timeoutMs: 20000 });
    if (!res.ok) return false;
    const m = String(res.stdout || "").match(/"InstallerHashOverride"s*:s*(true|false)/i);
    return !!m && m[1].toLowerCase() === "true";
  } catch {
    return false;
  }
}

/**
 * winget 报「清单里没有可用安装包」一类错误（本机架构没有对应安装包）。
 * 中文输出是「找不到适用的安装程序」，英文是 “No applicable installer found”。
 *
 * 这类失败必须退回「不限架构」再来一次：虎牙直播（Huya.Huya）的清单里只有
 * 一个不标架构的通用 exe，带上 `--architecture x64` 就永远找不到。
 */
export function isArchNotFoundError(text) {
  const raw = String(text || "");
  if (!raw) return false;
  return /architecture|架构|applicable installer|not applicable|找不到适用|没有适用/i.test(raw);
}

/**
 * 安装器打到 stdout 的「过程行」识别。
 *
 * 实测样本（腾讯 QQ 的 Hummer/nullsoft 安装器）：
 *   licensenew_QQ_2052.rtf
 *   arkHTTPClient.dll
 *   HummerSetup.dll
 *   [28564:4116:1204/224158:17062671:INFO:hummer_setup.cpp(44)] Install version : 9.9.38.55173
 * 这些是被拼接在一起的「安装清单文件名」与 INFO 级日志，不是错误。
 */
export function isInstallerNoise(line) {
  const t = String(line || "").trim();
  if (!t) return true;
  // 纯文件名 / DLL / RTF 列表
  if (/^[\w.\-]+\.(dll|rtf|exe|msi|txt|log|yaml|json|cfg|ini)$/i.test(t)) return true;
  // 多个文件名粘在一起（安装器把资源列表直接打到一行）
  if (/^[\w.\-]+\.(dll|rtf|exe)([\w.\-]+\.(dll|rtf|exe))+$/i.test(t)) return true;
  // 带 [pid:tid:date/...:LEVEL:file(line)] 前缀的日志行
  if (/^\[\d+:\d+:\d+\/\d+:[^\]]*\]/.test(t)) return true;
  // 安装器常见的「我在干活」提示
  if (/^(Install version|Installing|Extracting|Unpacking|Setup|Checking|正在安装|正在解压|版本)\b/i.test(t) && !/fail|error|错误|失败/i.test(t)) return true;
  return false;
}

/** 明确表示失败的安装器输出行（中英）。挑不到返回 ""。 */
export function pickInstallerFailureLine(text) {
  const raw = String(text || "").replace(/\r\n?/g, "\n");
  const FAIL = /(?:^|\s)(?:error|failed|failure|fatal|abort|cannot|unable|denied|invalid|corrupt|错误|失败|无法|拒绝|损坏|中止)/i;
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    if (isInstallerNoise(t)) continue;
    if (FAIL.test(t)) return t.slice(0, 200);
  }
  return "";
}

/** 安装器退出码 → 人话。输出为空时兜底；MSI 的真实原因在它自己的日志里。 */
export function explainInstallerExitCode(code, text) {
  /* 1.5.0 修坑：静默安装器常把**自己的过程日志**吐到 stdout
     （QQ 的 nullsoft 安装器打印 licensenew_QQ_2052.rtf / HummerSetup.dll /
     "Install version : 9.9.38.55173"）。旧实现取首行当错误原因，于是界面上出现
     「更新失败：licensenew_QQ_2052.rtfarkHTTPClient.dll…」这种完全看不出所以然的串。
     现在先挑真正的失败行；挑不到就不用安装器输出，改用退出码映射。 */
  const failure = pickInstallerFailureLine(text);
  if (failure) return failure;
  /* 已有退出码映射兜底：不再把安装器的过程行当错误原因。 */
  const map = {
    /* 提权副本里 NSIS / burn 常静默退出 1（典型：插件在 DSH 自身进程里
       安装自身，安装器覆盖不了正在运行的文件；或机器级包无管理员令牌）。
       旧实现没有 1 的映射，用户只看到干巴巴的「安装程序退出码 1」。 */
    1: "安装程序返回 1（静默安装被中止：常见于应用正在运行无法覆盖自身、或安装包需要交互/管理员权限；可先关闭相关应用后重试，自更新类应用建议用「重启应用」完成升级）",
    2: "安装程序返回 2（安装器报告失败，详见 winget 输出或 MSI 日志）",
    1603: "安装程序返回 1603（安装失败：常见原因是权限不足、文件被占用或已装其它版本；MSI 详情见日志）",
    1619: "安装程序返回 1619（安装包无法打开）",
    1620: "安装程序返回 1620（安装包损坏或不可读）",
    1625: "安装程序返回 1625（被系统策略禁止）",
    1638: "安装程序返回 1638（已安装其它版本）",
    1730: "安装程序返回 1730（卸载/安装需要管理员权限）",
  };
  return map[code] || `安装程序退出码 ${code}`;
}

/**
 * 判断一次更新是否真的生效。
 *
 * 只看安装器退出码是不够的：机器级安装包在没有管理员令牌时会**静默退出 0**
 * 却什么都没装（实测 Logitech G HUB 2026.6.981214 → 目标 2026.7.992920，
 * 退出码 0，Program Files 里的文件与 winget 报的版本都没有变化）。
 * 所以拿「安装前版本 / 安装后版本 / 目标版本」三个值判断，判不出来才算失败。
 *
 * @returns {{changed: boolean, reason: string}}
 */
export function evaluateUpdateResult({ before, after, target }) {
  const a = String(after == null ? "" : after).trim();
  const b = String(before == null ? "" : before).trim();
  const t = String(target == null ? "" : target).trim();
  // winget 读不到已装版本（虎牙直播的卸载信息里就没有版本号）→ 无法复核：
  // 既不能判生效也不能判失败，交给调用方按「已安装、未复核」处理。
  if (!looksLikeVersion(a)) {
    return {
      changed: false,
      unverifiable: true,
      reason: a ? `winget 读不到已装版本（显示为 ${a}）` : "安装后读不到版本",
    };
  }
  // 达到或超过目标版本 → 生效
  if (t && !isNewer(t, a)) {
    return { changed: true, reason: `版本已是 ${a}（目标 ${t}）` };
  }
  // 目标版本未知时，只能看它是否真的变新了
  if (b && looksLikeVersion(b) && isNewer(a, b)) {
    return { changed: true, reason: `版本从 ${b} 升到 ${a}` };
  }
  if (t) return { changed: false, reason: `版本没有变化（仍为 ${a}，目标 ${t}）` };
  return { changed: false, reason: `版本没有变化（仍为 ${a}）` };
}

/** 可取消的等待。 */
function delay(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    if (signal) signal.addEventListener("abort", finish, { once: true });
  });
}

/** 提权跑 winget：winget 自己的安装动作同样需要管理员令牌才能装机器级包。 */
async function runWingetElevated(wingetPath, args, opts = {}) {
  const res = await runElevated(wingetPath, args, { timeoutMs: opts.timeoutMs, signal: opts.signal });
  return {
    ok: res.ok,
    code: res.code,
    stdout: res.stdout || "",
    stderr: "",
    error: res.spawnError ? "spawn" : res.timedOut ? "timeout" : null,
  };
}

/**
 * 本轮的「目标版本」表：复核「到底升没升上去」的依据。
 * 用一次 `winget upgrade --include-unknown` 拿全量（含已装版本为 Unknown 的应用）。
 */
async function fetchUpgradeTargets(wingetPath, ctx, signal) {
  const map = new Map();
  if (!wingetPath) return map;
  try {
    const res = await ctx.runWinget(
      wingetPath,
      ["upgrade", "--include-unknown", "--accept-source-agreements", "--disable-interactivity"],
      { timeoutMs: 240000, signal }
    );
    if (res.ok) {
      for (const row of parseUpgradeList(res.stdout)) {
        const key = String(row.id || "").toLowerCase();
        if (key && row.available) map.set(key, row.available);
      }
    }
  } catch {
    // 拿不到目标版本时退化为「只看版本有没有变化」
  }
  return map;
}

/**
 * 自带更新服务的软件：winget 目录里给的是**企业版**安装包，与本机的消费版
 * 安装技术不匹配，winget 会直接拒绝（0x8A15008E「安装技术与当前安装的版本
 * 不同，请卸载包并安装较新版本」）。这类软件交给它自己的更新服务。
 */
const SELF_UPDATERS = new Map([
  ["microsoft.edge", "edgeupdate"],
  ["microsoft.edgewebview2runtime", "edgeupdate"],
  ["microsoft.edgewebview", "edgeupdate"],
]);

/**
 * 「就地自更新」类应用：本插件就跑在这个进程里，安装器覆盖不了正在运行的
 * 自身文件。它们没有独立的自带更新服务（SELF_UPDATERS 是 Edge 那种），
 * 也不能靠提权硬装——现场 DeepSeek Harness 的 NSIS 包必然退出码 1。
 * 统一走「保留安装包 + 提示重启宿主」分支。
 */
const SELF_UPDATE_IDS = new Set(["deepseek.deepseekharnessdesktop"]);

/**
 * 少数软件的更新不由安装包完成，而是由它自己的常驻更新器在**应用启动时**应用
 * （实测 Logitech G HUB：更新包早就下载好躺在 %ProgramData%\LGHUB\next.json 指向的
 * depots 里，安装器 `--silent` 和 winget upgrade 都退出 0 什么都不做，只有启动
 * G HUB 本体后 current.json 才跳到新版本）。
 *
 * 插件承诺「不需要打开被检测的软件」，所以这里只给提示，不替用户启动 app。
 */
const UPDATE_HINTS = new Map([
  [
    "deepseek.deepseekharnessdesktop",
    "插件运行在 DeepSeek Harness 进程内，安装器无法在宿主运行时覆盖自身文件：安装会退出 1。请在 DSH「设置 → 重启应用」完成升级，或退出 DSH 后手动运行下载的安装包",
  ],
  [
    "logitech.ghub",
    "G HUB 的更新由它自己的更新器在「启动 G HUB」时应用：安装包与 winget 都可能退出 0 而不生效，手动打开一次 G HUB 即可完成升级（插件不会替你启动软件）",
  ],
  [
    "microsoft.edge",
    "Edge 由 EdgeUpdate 服务维护；该服务不可用时插件会退回安装官网全量包（企业版 MSI，提权执行）",
  ],
]);

/** 这条应用有没有「安装之外的更新方式」提示。 */
export function updateHintFor(id) {
  return UPDATE_HINTS.get(String(id || "").toLowerCase()) || "";
}

/** 定位 Microsoft Edge 自带的更新服务。 */
export function findEdgeUpdate(env = process.env) {
  const roots = [
    env["ProgramFiles(x86)"],
    env.ProgramFiles,
    "C:\\Program Files (x86)",
    "C:\\Program Files",
  ].filter(Boolean);
  for (const root of roots) {
    const file = join(root, "Microsoft", "EdgeUpdate", "MicrosoftEdgeUpdate.exe");
    try {
      if (existsSync(file)) return file;
    } catch {
      // 受保护目录读不到时继续找下一个
    }
  }
  return null;
}

/**
 * 触发自带更新服务（目前只有 Edge）。
 * 它的退出码不代表版本已经就位（只是把任务交给服务），所以交给 verifyInstalled 轮询确认。
 */
async function runSelfUpdater(kind, log, signal, ctx) {
  if (kind !== "edgeupdate") return { ok: false, error: "未知的自带更新方式" };
  const exe = findEdgeUpdate();
  if (!exe) return { ok: false, error: "未找到 MicrosoftEdgeUpdate.exe（Edge 自带更新服务）" };
  log("info", "改用 Edge 自带更新服务（winget 目录里是企业版 MSI，与本机消费版 Edge 的安装技术不匹配）");
  const res = await ctx.run(exe, ["/ua"], { timeoutMs: 30 * 60 * 1000, signal });
  if (res.spawnError) return { ok: false, error: res.spawnError };
  if (res.timedOut) return { ok: false, error: "Edge 自带更新服务超时" };
  return { ok: true, note: "已交给 Microsoft Edge 更新服务，等待版本就位" };
}

/**
 * 安装后复核：读已装版本，与目标/安装前版本比对，必要时轮询等待
 * （Edge 这类自带更新服务不是同步生效的）。
 */
async function verifyInstalled({ wingetPath, id, before, target, signal, log, attempts = 1, delayMs = 15000, maxTotalMs = 5 * 60 * 1000 }) {
  let version = "";
  let verdict = { changed: false, reason: "尚未复核" };
  const rounds = Math.max(1, attempts);
  // 修坑：固定间隔轮询改成「首轮立即 + 递增退避 + 总时限」。原来固定 15s 要么早放弃、
  // 要么白等到超时；现在 delayMs 可为数值或函数 (i)=>ms，数值按 base*1.5^i 递增（封顶 30s），
  // 累计等待超过 maxTotalMs 提前退出。返回对象形状不变。
  const base = typeof delayMs === "function" ? 0 : Number(delayMs) || 0;
  const STEP_CAP_MS = 30000;
  const delayFor = (i) => {
    if (typeof delayMs === "function") return Math.max(0, Number(delayMs(i)) || 0);
    return Math.min(base * Math.pow(1.5, i), STEP_CAP_MS);
  };
  let waited = 0;
  for (let i = 0; i < rounds; i += 1) {
    if (signal && signal.aborted) break;
    version = await readInstalledVersion(wingetPath, id, signal);
    verdict = evaluateUpdateResult({ before, after: version, target });
    if (verdict.changed || verdict.unverifiable) return { ...verdict, version };
    if (i + 1 < rounds) {
      const step = delayFor(i);
      // 总时限：累计已等待 + 本次间隔会超限就提前退出，不再空等
      if (waited + step > maxTotalMs) {
        if (log) log("info", `${id}：复核已等待 ${Math.round(waited / 1000)}s，达到总时限 ${Math.round(maxTotalMs / 1000)}s，停止轮询`);
        break;
      }
      if (log && i === 0) {
        log("info", `${id}：暂未读到新版本（${version || "未知"}），继续等待…`);
      }
      await delay(step, signal);
      waited += step;
    }
  }
  return { ...verdict, version };
}

function firstLine(text) {
  const line = String(text || "").trim().split("\n")[0] || "";
  return line.slice(0, 200);
}

/**
 * 从 brew 的失败输出里挑出**真正的错误行**。
 *
 * 为什么不能用 `firstLine(outputText(res))`：outputText 是 stdout + stderr 拼接，
 * 首行通常是 `==> Installing Cask awesun` 这种**过程行**，而真正的失败原因在 stderr
 * 更靠后的位置。实测：AweSun / UURemote 更新失败，界面只显示
 * 「==> Installing Cask awesun」——用户完全看不出为什么失败。
 *
 * 挑选顺序：Error: / Warning: 开头的行 → 含失败关键词的行 → stderr 最后一行
 * → 实在没有才退回首行。始终取第一条命中的（最贴近根因）。
 */
export function brewErrorLine(res) {
  const stderr = String((res && res.stderr) || "").trim();
  const stdout = String((res && res.stdout) || "").trim();
  const KEY = /(Error:|Failed|failed|cannot|Cannot|not found|No such|Permission denied|denied|aborted|curl:|downloading|checksum|SHA|already)/i;
  const scan = (text) => {
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      if (!line) continue;
      // 过程行（==> / Downloading / Fetching / Installing 之类）不算错误
      if (/^(==>|->|Warning: Cask)/.test(line)) continue;
      if (KEY.test(line)) return line.slice(0, 300);
    }
    return "";
  };
  const fromErr = scan(stderr);
  if (fromErr) return fromErr;
  const fromOut = scan(stdout);
  if (fromOut) return fromOut;
  // 都没有：用 stderr 最后一行（通常是 ruby 抛出的那句话）
  const lastErr = stderr.split("\n").map((l) => l.trim()).filter(Boolean).pop() || "";
  if (lastErr) return lastErr.slice(0, 300);
  /* stdout 里也挑不出错误行：取**最后一行非过程行**（brew 失败时常把说明写在尾部），
     全都只有过程行时返回空串 —— 让调用方拼上「退出码 N」，
     绝不能把 `==> Installing Cask xxx` 这种过程行当成失败原因展示给用户。 */
  const tail = stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^(==>|->|\u{1F37A}|\u2714)/u.test(l))
    .pop();
  return tail ? tail.slice(0, 300) : "";
}

/* ------------------------------------------------------------------ *
 * 1.3.18：把 Homebrew 的「应用源文件不存在」英文报错翻成中文可操作说明。
 *
 * 原文（Homebrew cask/artifact/moved.rb 的 move_back）：
 *   Error: thunder: It seems the App source '/Applications/Thunder.app' is not there.
 * 触发条件：brew upgrade 卸载旧版时要备份 cask 声明的 .app，但磁盘上那个 app
 * 已经被用户删除 / 移走，只剩 Homebrew 的记账。这时升级必然失败，且不是网络、
 * 不是权限、不是插件坏了 —— 用户真正需要的是「清掉残留记账」或「重装」。
 *
 * 只匹配这一条特定句式，其它错误逐字透传给 brewErrorLine 的调用方，不做泛化翻译。
 * @returns {string} 命中返回中文说明；未命中返回空串
 */
export function humanizeMissingAppError(text) {
  const raw = String(text || "");
  const m = raw.match(/It seems the App source ['"]([^'"]+)['"] is not there/i);
  if (!m) return "";
  const path = m[1];
  /* brew 的错误行形如 `Error: thunder: It seems ...`，token 就在冒号之间；
     提取出来让两条命令可以直接复制执行，不留 `<token>` 占位符。 */
  const tokenMatch = raw.match(/(?:Error:\s*)?([A-Za-z0-9@._+-]+)\s*:\s*It seems/i);
  const token = tokenMatch ? tokenMatch[1] : "<token>";
  return (
    `应用文件已不在磁盘（${path}），Homebrew 里还留着旧的安装记录，因此无法升级。` +
    `本插件已在扫描时尝试自动清理该残留记录；若仍出现，请在终端执行 ` +
    `\`brew uninstall --cask ${token}\` 清理，或 \`brew install --cask --force ${token}\` 重新安装。`
  );
}

/** 统一的 brew 失败文案出口：先做已知错误的语义化，其余原样保留。 */
export function humanizeBrewError(text) {
  const raw = String(text || "");
  return humanizeMissingAppError(raw) || raw;
}

/* ------------------------------------------------------------------ *
 * 更新
 * ------------------------------------------------------------------ */

/** 目录快照，用于在 winget download 后找出新增文件。 */
async function snapshotDir(dir) {
  const map = new Map();
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isFile()) continue;
      try {
        const st = await stat(join(dir, e.name));
        map.set(e.name, st.mtimeMs);
      } catch {
        /* 文件在扫描间隙被删掉 */
      }
    }
  } catch {
    /* 目录不存在 */
  }
  return map;
}

/** 把私有目录里下载好的文件搬回共享下载目录；目标已存在则加后缀，绝不覆盖。 */
async function moveIntoDownloadDir(src, dir, log) {
  try {
    let target = join(dir, basename(src));
    if (existsSync(target)) {
      // 修坑：同名文件可能来自其它并发下载或用户手动放置，加时间戳后缀，绝不覆盖。
      const name = basename(src);
      const dot = name.lastIndexOf(".");
      const stem = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : "";
      target = join(dir, `${stem}-${Date.now()}-${process.pid}${ext}`);
    }
    try {
      await rename(src, target);
    } catch (e) {
      // 修坑：跨卷时 rename 抛 EXDEV，退回 copyFile + rm，保证回迁不失败。
      if (e && e.code === "EXDEV") {
        await copyFile(src, target);
        await rm(src, { force: true });
      } else {
        throw e;
      }
    }
    /* 落一个侧车标记，供磁盘配额清理识别「这是本插件产出的文件」。
       标记写失败不阻断下载（最坏情况只是这个文件不被自动清理）。 */
    try {
      await writeFile(`${target}${OWNED_SIDECAR}`, JSON.stringify({ createdAt: Date.now(), source: "dsh-app-updater" }), "utf8");
    } catch {
      /* 忽略 */
    }
    return target;
  } catch (e) {
    if (log) log("warn", `安装包回迁下载目录失败：${basename(src)}（${String((e && e.message) || e)}）`);
    return "";
  }
}

/** 只对「超时 / 网络抖动」类下载失败重试；明确的业务失败（无此包 / 无适用安装程序）不重试。 */
export function isRetryableDownloadError(res, text) {
  const raw = String(text || "");
  if (isArchNotFoundError(raw)) return false;
  /* 1.4.1：发布方 CDN 的 403 是确定的源级失败（换 UA / 重试 / 兜底都会复现），
     旧正则里 `HTTP [45]\d\d` 会把它当网络抖动再白跑 2 次 winget download。 */
  if (/0x80190193|Forbidden \(403\)|HTTP 403|403 Forbidden|官网下载源拒绝访问/i.test(raw)) return false;
  if (/not found|找不到|No package found|No available upgrade|No newer package|hash does not match|哈希不匹配|DownloadCommandProhibited|requires administrator|需要管理员|Access is denied|被拒绝访问/i.test(raw)) return false;
  if (res && (res.error === "timeout" || res.timedOut || res.error === "spawn")) return true;
  return /timeout|timed out|超时|connection|连接|network|网络|unable to|could not|failed to|download.*fail|下载失败|HTTP [45]\d\d|TLS|SSL|DNS|reset|refused|中断|0x8007|0x8a15/i.test(raw);
}

/**
 * 下载目录磁盘配额清理：只删本插件产出的安装包/清单，按 mtime 从旧到删，
 * 直到总大小 ≤ maxBytes。失败静默但写 warn 日志（不能因为清理失败阻断更新）。
 */
async function pruneDownloadDir(dir, maxBytes, log) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const files = [];
    let total = 0;
    for (const e of entries) {
      if (!e.isFile() || !DOWNLOAD_ARTIFACT.test(e.name)) continue;
      // 只认「有本插件侧车标记」的文件：绝不误删用户放在同一目录里的 .exe/.dmg/.yaml
      const sidecar = join(dir, `${e.name}${OWNED_SIDECAR}`);
      if (!existsSync(sidecar)) continue;
      try {
        const st = await stat(join(dir, e.name));
        files.push({ name: e.name, size: st.size, mtime: st.mtimeMs, sidecar });
        total += st.size;
      } catch { /* 文件在扫描间隙被删掉 */ }
    }
    if (total <= maxBytes) return;
    files.sort((a, b) => a.mtime - b.mtime); // 旧 → 新
    for (const f of files) {
      if (total <= maxBytes) break;
      try {
        await rm(join(dir, f.name), { force: true });
        await rm(f.sidecar, { force: true });
        total -= f.size;
        if (log) log("info", `下载目录超过配额，已清理本插件旧安装包：${f.name}`);
      } catch (e) {
        if (log) log("warn", `清理旧安装包失败：${f.name}（${String((e && e.message) || e)}）`);
      }
    }
  } catch (e) {
    if (log) log("warn", `下载目录配额清理跳过：${String((e && e.message) || e)}`);
  }
}

/* ------------------------------------------------------------------ *
 * 官网安装包「探测」：用 winget show 拿 URL + SHA-256 + 安装器类型
 *
 * 为什么要这一步：真正搬字节的动作我们自己做（多线程），但「这个 id 在本机
 * 架构下有没有可用安装包、官网 URL 是什么、声明哈希是什么」仍然必须问 winget
 * 的清单 —— 这是安全边界，不能靠猜 URL。
 * ------------------------------------------------------------------ */

/**
 * 从 winget show 的输出里读出安装包信息。
 * 兼容中英双语标签：安装程序 URL / Installer Url，安装程序 SHA256 / Installer SHA256…
 *
 * @param {string} text winget show 的完整输出
 * @returns {{url:string, sha256:string, installerType:string, archNotFound:boolean}}
 */
export function parseWingetShow(text) {
  const raw = String(text || "").replace(/\r\n?/g, "\n");
  const out = { url: "", sha256: "", installerType: "", archNotFound: false };
  /* winget 在「没有适用安装程序」时不是报错退出，而是把这句话印在「安装：」段里
     （实测 Douyin / WeCom 加 --architecture x64 时 exit=0 却只有这一行）。 */
  if (/找不到适用的安装程序|No applicable installer|No applicable installers/i.test(raw)) {
    out.archNotFound = true;
  }
  const url = raw.match(/(?:安装程序 URL|Installer Url|InstallerUrl)\s*[:：]\s*(\S+)/i);
  if (url) out.url = url[1].trim();
  const sha = raw.match(/(?:安装程序 SHA256|Installer SHA256|InstallerSha256)\s*[:：]\s*([0-9a-fA-F]{64})/i);
  if (sha) out.sha256 = sha[1].toLowerCase();
  const type = raw.match(/(?:安装程序类型|Installer Type|InstallerType)\s*[:：]\s*(\S+)/i);
  if (type) out.installerType = type[1].trim().toLowerCase();
  return out;
}

/**
 * 探测某个架构下 winget 清单里能不能拿到安装包。
 * @returns {Promise<{ok:boolean, url:string, sha256:string, installerType:string, archNotFound:boolean, error?:string}>}
 */
async function probeInstaller(wingetPath, id, archFlag, signal) {
  const args = ["show", "--id", id, "--exact", "--accept-source-agreements", "--disable-interactivity"];
  if (archFlag) args.push("--architecture", archFlag);
  const res = await runWinget(wingetPath, args, { timeoutMs: 120000, signal });
  const text = outputText(res);
  const parsed = parseWingetShow(text);
  if (parsed.url) return { ok: true, ...parsed };
  if (parsed.archNotFound) return { ok: false, ...parsed, error: "该架构下没有适用安装包" };
  return { ok: false, ...parsed, error: firstLine(text) || `winget show 退出码 ${res.code}` };
}

/**
 * 挑一个「本机能装」的架构并拿到安装包信息。
 *
 * 顺序：本机原生架构 → 向下兼容的 x86（x64 / ARM64 机器都能跑 32 位）→ 不限架构。
 * 这样抖音 / 企业微信这种清单里只有 32 位包的软件，在 x64 机器上也能正常更新，
 * 而不是被 --architecture x64 的严格匹配挡死在 0x8A150010。
 */
async function probeInstallerWithFallback(wingetPath, id, env, matchArch, signal, log) {
  const native = String(env && env.wingetArch ? env.wingetArch : "").toLowerCase();
  const order = [];
  if (matchArch && native) {
    order.push(native);
    if (native === "x64" || native === "arm64") order.push("x86");
    if (native === "arm64") order.push("x64");
  }
  order.push(""); // 不限架构：交给 winget 自己挑（清单里没有 Architecture 键的通用包只能这样）

  const seen = new Set();
  let lastError = "";
  for (const arch of order) {
    const key = arch || "(any)";
    if (seen.has(key)) continue;
    seen.add(key);
    const r = await probeInstaller(wingetPath, id, arch, signal);
    if (r.ok) {
      if (arch && native && arch !== native) {
        log("warn", `${id}：清单里没有 ${native} 原生安装包，改用可运行的 ${arch} 包（${env.archLabel} 向下兼容）`);
      }
      return { ...r, chosenArch: arch };
    }
    lastError = r.error || lastError;
    if (signal && signal.aborted) break;
  }
  return { ok: false, error: lastError || "清单里没有可用安装包", archUnavailable: true };
}

/**
 * 用多线程把官网安装包下到私有目录，并生成安装所需的信息。
 *
 * 与 winget download 的差别只在「谁搬字节」：URL 与 SHA-256 都来自 winget 的清单
 * （probeInstaller），落盘后仍由 verifyInstallerHash 按同一 SHA-256 复核，
 * 所以安全边界没有变化，只是把单/双连接换成了 16 连发。
 *
 * 另外落一份最小清单（.yaml）到下载目录：里面的 Silent 开关供 runInstaller 决定
 * 静默参数（例如夸克的 Custom: /CURRENTUSER → 用户级安装），与 winget download
 * 生成的那份同构，界面上的「安装包 + 对应清单」语义保持不变。
 *
 * @returns {Promise<object|null>} 成功返回与 downloadInstaller 相同形状；失败/不适用返回 null
 */
async function downloadViaMultiThread(wingetPath, id, dir, log, signal, opts) {
  const { probe, env, threads, workDir } = opts;
  const url = probe.url;
  const safeName = (() => {
    try {
      const base = decodeURIComponent(basename(new URL(url).pathname)) || `${id}.exe`;
      return base.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").slice(0, 180);
    } catch {
      return `${String(id).replace(/[^A-Za-z0-9._-]+/g, "_")}.exe`;
    }
  })();

  await mkdir(workDir, { recursive: true });
  const dlPath = join(workDir, safeName);
  log("info", `下载官网全量安装包：${id}（${probe.chosenArch || env.wingetArch || "自动"}）`);

  const startedAt = Date.now();
  let lastLogAt = startedAt;
  let seen = 0;
  let totalBytes = 0;
  /* 1.5.1：字节进度同时喂给日志（5 秒一条）和界面进度条（每个 chunk 都推，
     由引擎侧节流）。这样下载阶段进度条是按真实字节走的，不再一格一格跳。 */
  const reportBytes = opts.onBytes || null;
  const r = await downloadFile(url, dlPath, {
    threads,
    signal,
    log,
    onSize: (n) => {
      totalBytes = n;
      if (reportBytes) reportBytes({ loaded: seen, total: totalBytes, done: false });
    },
    onBytes: (n) => {
      seen += n;
      const now = Date.now();
      // 每 5 秒报一次速率，让运行日志能看出是「在动」还是「卡住」
      if (now - lastLogAt >= 5000) {
        const kbps = Math.round(seen / 1024 / ((now - startedAt) / 1000));
        log("info", `${id}：已下载 ${Math.round(seen / 1024 / 1024)} MB（${kbps} KB/s，${threads} 连接）`);
        lastLogAt = now;
      }
      if (reportBytes) reportBytes({ loaded: seen, total: totalBytes, done: false });
    },
  });
  if (reportBytes) reportBytes({ loaded: seen, total: totalBytes || r.bytes || seen, done: true });

  if (!r.ok) {
    log("warn", `${id}：多线程下载失败（${r.error || "未知"}）`);
    return null;
  }

  /* 复核：清单声明的 SHA-256 必须对上。对不上就判失败（不执行安装），
     与 winget download 自带的哈希校验同等严格 —— 发布方换包的情况交给
     verifyInstallerHash 的 stale 分支，由上层按「陈旧清单」处理。 */
  const declared = String(probe.sha256 || "").toLowerCase();
  let hashOk = true;
  let hashStale = false;
  if (/^[0-9a-f]{64}$/.test(declared)) {
    const actual = await sha256File(dlPath);
    if (!actual) {
      return { ok: false, error: "下载完成但安装包无法读取（无法校验哈希）" };
    }
    if (actual !== declared) {
      hashStale = true;
      hashOk = false;
      log("warn", `${id}：清单声明的 SHA-256 与官网当前包不一致（发布方替换了安装包），按陈旧清单继续`);
    } else {
      log("info", `安装包哈希复核通过（SHA-256 ${actual.slice(0, 16)}…）`);
    }
  } else {
    log("info", "清单里没有 InstallerSha256，跳过本地复核（URL 来自 winget 清单）");
  }

  // 生成与 winget download 同构的最小清单，供 resolveInstallArgs 读静默参数
  const info = {
    installerType: probe.installerType || "",
    installerUrl: url,
    silent: "",
    silentWithProgress: "",
    scope: "",
    elevation: "",
    productCode: "",
    installers: [],
    sha256ByArch: {},
  };
  const manifestPath = join(workDir, `${safeName.replace(INSTALLER_EXT, "")}.yaml`);
  const arch = probe.chosenArch || env.wingetArch || "";
  const yaml = [
    "# 由 dsh-app-updater 生成：URL 与 SHA-256 取自 winget 清单，用于多线程下载后的安装决策",
    "PackageIdentifier: " + id,
    "InstallerType: " + (probe.installerType || "exe"),
    "Installers:",
    "- Architecture: " + (arch || "x64"),
    "  InstallerUrl: " + url,
    ...(declared ? ["  InstallerSha256: " + declared.toUpperCase()] : []),
    "  Scope: " + (String(probe.scope || "").toLowerCase() === "machine" ? "machine" : "user"),
    "",
  ].join("\n");
  try {
    await writeFile(manifestPath, yaml, "utf8");
    const parsed = parseInstallerManifest(yaml);
    Object.assign(info, parsed);
  } catch (e) {
    log("warn", `${id}：清单写入失败（${String((e && e.message) || e)}），将按安装包类型猜静默参数`);
  }

  const movedInstaller = await moveIntoDownloadDir(dlPath, dir, log);
  if (!movedInstaller) return { ok: false, error: "下载完成但安装包回迁失败" };
  const movedManifest = existsSync(manifestPath) ? await moveIntoDownloadDir(manifestPath, dir, log) : null;

  const mb = Math.round(r.bytes / 1024 / 1024);
  const secs = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
  log("success", `${id}：${describeDownload(r, threads)}下载完成，${mb} MB / ${secs}s`);

  return {
    ok: true,
    installer: movedInstaller,
    manifest: movedManifest,
    info,
    hashOverrideUsed: false,
    /* 清单哈希是陈旧的（发布方换包）：上层据此按 stale 处理，不拦执行。 */
    staleManifestHash: hashStale && !hashOk,
    downloadMode: r.mode,
    downloadThreads: r.threads || threads,
  };
}

/**
 * 下载官网全量安装包。
 * @returns {Promise<{ok:boolean, installer?:string, manifest?:string, info?:object, error?:string}>}
 */
async function downloadInstaller(wingetPath, id, dir, log, signal, opts = {}) {
  await mkdir(dir, { recursive: true });
  // 修坑：每次下载用独立私有子目录，目录 diff 只在私有目录内进行 —— 并发下载时不会再
  // 把「别的任务刚落盘的安装包 / 用户自己放进共享下载目录的文件」错认成自己的安装包。
  const safeId = String(id).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "app";
  const workDir = join(dir, `.dsh-dl-${safeId}-${Date.now()}-${process.pid}`);
  const env = opts.env || currentEnvironment();
  const threads = Math.max(1, Number(opts.threads) || DEFAULT_THREADS);
  const wantMulti = opts.useMultiThread !== false && threads > 1;

  /* 1.5.0：先探测再下载。
     旧实现直接 winget download --architecture x64，而 winget 的 --architecture 是
     严格匹配：清单里只有 x86 包就报 0x8A150010，那个 x86 包其实装得进 x64 机器
     （抖音 / 企业微信）。现在先用 winget show 按「原生 → 向下兼容 x86 → 不限」试着
     拿 URL，拿到就用它；拿不到才退回原来的 winget download 路径。 */
  let probe = null;
  if (opts.useWingetDownload !== false) {
    probe = await probeInstallerWithFallback(wingetPath, id, env, opts.matchArch !== false, signal, log);
    if (probe && probe.ok && isHttpUrl(probe.url)) {
      const multi = await downloadViaMultiThread(wingetPath, id, dir, log, signal, {
        ...opts,
        probe,
        env,
        threads,
        workDir,
        useMultiThread: wantMulti,
        onBytes: opts.onBytes,
      });
      if (multi) return multi;
      log("warn", `${id}：多线程下载未完成，改用 winget download`);
    } else if (probe && probe.archUnavailable) {
      /* 所有候选架构都探测不到安装包：如实报「没有适用安装包」，不再白跑一次
         winget download + winget upgrade 兜底（老行为要等两轮才出结果）。 */
      return {
        ok: false,
        error: `软件目录里没有适用于 ${env.archLabel} 的安装包（已尝试 ${env.wingetArch || "自动"} 与向下兼容的 x86）`,
        archUnavailable: true,
      };
    }
  }

  const archFlag = opts.matchArch === false ? "" : env.wingetArch || "";

  // 单次下载：重建私有目录（清掉上次失败可能留下的半个文件）→ 跑 winget → 返回输出与快照。
  // ignoreHash：发布方在清单发布后替换了安装包（Chrome 实测），winget 1.29 的
  // --ignore-security-hash 可跳过清单哈希校验拿到官网当前包；下载后仍会由
  // verifyInstallerHash 用清单 SHA-256 复核，复核不通过就不执行，安全边界不降低。
  const runDownload = async (flag, ignoreHash = false) => {
    await rm(workDir, { recursive: true, force: true });
    await mkdir(workDir, { recursive: true });
    const before = await snapshotDir(workDir);
    const args = [
      "download",
      "--id",
      id,
      "--download-directory",
      workDir,
      "--accept-package-agreements",
      "--accept-source-agreements",
      "--disable-interactivity",
    ];
    if (ignoreHash) args.push("--ignore-security-hash");
    if (flag) args.push("--architecture", flag);
    const res = await runWinget(wingetPath, args, { timeoutMs: 30 * 60 * 1000, signal });
    return { before, res, text: outputText(res) };
  };

  try {
    if (archFlag) log("info", `按本机架构选择安装包：${env.archLabel}（--architecture ${archFlag}）`);
    else log("info", `未指定架构，交给 winget 自动匹配（${env.archLabel}）`);
    log("info", `下载官网全量安装包：${id}`);

    let currentFlag = archFlag;
  let hashOverrideUsed = false;
  let { before, res, text } = await runDownload(currentFlag);

    /* 1.4.6：指定架构失败时**不再**退回「自动匹配」。
       自动匹配会让 winget 挑清单里的任意架构（历史上真的把 ARM64 包装到 x64 机器上），
       与「只更新适用于本机架构的版本」冲突。按失败处理，让上层如实报告。 */
    if (!res.ok && currentFlag && isArchNotFoundError(text)) {
      return {
        ok: false,
        error: `软件目录里没有适用于 ${env.archLabel} 的安装包（已按 --architecture ${archFlag} 严格匹配，不会用其它架构替代）`,
        archUnavailable: true,
      };
    }

    // 修坑：网络抖动/超时最多重试 2 次（间隔 1s / 3s）；明确「无此 id / 无适用安装程序」不重试。
    // 只加在 winget download，brew 路径不重试。
    for (let attempt = 0; attempt < 2 && !res.ok && !(signal && signal.aborted) && isRetryableDownloadError(res, text); attempt += 1) {
      const waitMs = attempt === 0 ? 1000 : 3000;
      log("warn", `${id}：下载疑似网络错误（${firstLine(text) || res.error || "未知"}），${waitMs / 1000}s 后重试（第 ${attempt + 2} 次）`);
      await delay(waitMs, signal);
      if (signal && signal.aborted) break;
      ({ before, res, text } = await runDownload(currentFlag));
    }

    /* 1.3.17 修坑：哈希不符不是网络错误，旧逻辑直接判死并白跑一次 winget
       upgrade 兜底（同样按清单校验 → 同样失败，Chrome 因此耗时 122s）。
       发布方替换安装包后（固定 URL 原地换包），用 winget 1.29 的
       --ignore-security-hash 重下可拿到官网当前包。该开关要求管理员设置
       InstallerHashOverride 已开启且当前不是管理员会话；不满足时如实提示，
       不再把同一句错误重复两遍。 */
    if (!res.ok && !signal.aborted && /hash does not match|哈希不匹配|Installer hash|安装包哈希与清单/i.test(text)) {
      const hashOverrideReady = await wingetHashOverrideAvailable();
      if (!hashOverrideReady) {
        log("warn", `${id}：清单 SHA-256 已过期；winget --ignore-security-hash 需要管理员设置 InstallerHashOverride 且不能在管理员会话下使用，请执行 winget settings --enable InstallerHashOverride 或等待清单更新`);
        return { ok: false, error: classifyWingetError(text) + "（winget 的哈希覆盖开关不可用：需要 InstallerHashOverride 且非管理员会话）" };
      }
      log("warn", `${id}：清单哈希与官网当前包不一致，改用 winget --ignore-security-hash 重新下载`);
      ({ before, res, text } = await runDownload(currentFlag, true));
      if (res.ok) hashOverrideUsed = true;
    }

    if (!res.ok) {
      const err = classifyWingetError(text) || `winget download 退出码 ${res.code}`;
      return { ok: false, error: err };
    }

    // 首选：从 winget 双语「安装程序已下载:」输出定位（中英都要认，原来只认英文会
    // 掉到不可靠的目录 diff，进而误报「没找到安装包」触发重复下载）。
    let installer = null;
    const m = text.match(/(?:Installer downloaded|安装程序已下载)\s*[:：]\s*(.+?)\s*$/m);
    if (m) {
      const candidate = m[1].trim().replace(/^["']|["']$/g, "");
      // 修坑：只按文件名折回私有目录，绝不信任输出里的绝对目录去搬共享目录里的其它文件。
      const candidatePath = join(workDir, basename(candidate));
      try {
        if ((await stat(candidatePath)).isFile()) installer = candidatePath;
      } catch { /* 输出路径不可信，退回目录 diff */ }
    }
    if (!installer) {
      const after = await snapshotDir(workDir);
      const fresh = [];
      for (const [name, mtime] of after) {
        if (!before.has(name) || before.get(name) !== mtime) fresh.push(name);
      }
      const pick = fresh.find((n) => INSTALLER_EXT.test(n)) || fresh.find((n) => /\.ya?ml$/i.test(n));
      if (pick) installer = join(workDir, pick);
    }
    if (!installer) return { ok: false, error: "下载完成但没找到安装包文件" };

    let manifest = null;
    const manifestGuess = installer.replace(INSTALLER_EXT, ".yaml");
    try {
      const st = await stat(manifestGuess);
      if (st.isFile()) manifest = manifestGuess;
    } catch {
      const after = await snapshotDir(workDir);
      const yaml = [...after.keys()].find((n) => /\.ya?ml$/i.test(n) && n.includes(basename(installer).split("_")[0]));
      if (yaml) manifest = join(workDir, yaml);
    }

    let info = {};
    if (manifest) {
      try {
        info = parseInstallerManifest(await readFile(manifest, "utf8"));
      } catch {
        info = {};
      }
    }

    // 把安装包 + 清单搬回共享下载目录（目标已存在则加后缀，绝不覆盖其它任务/用户的文件）。
    const movedInstaller = await moveIntoDownloadDir(installer, dir, log);
    if (!movedInstaller) return { ok: false, error: "下载完成但安装包回迁失败" };
    const movedManifest = manifest ? await moveIntoDownloadDir(manifest, dir, log) : null;
    return { ok: true, installer: movedInstaller, manifest: movedManifest, info, hashOverrideUsed };
  } finally {
    // 修坑：无论成功/失败都清掉私有工作目录，不在共享下载目录里留 .dsh-dl-* 残留。
    try {
      await rm(workDir, { recursive: true, force: true });
    } catch (e) {
      log("warn", `清理下载临时目录失败：${workDir}（${String((e && e.message) || e)}）`);
    }
  }
}

/** 执行安装包（静默）。 */
async function runInstaller(installer, info, log, signal, ctx = {}) {
  const ext = String(installer).toLowerCase();
  const isMsi = ext.endsWith(".msi");
  const run = ctx.run || runProcess;
  const args = resolveInstallArgs(info, installer);
  const exe = isMsi ? join(process.env.SystemRoot || "C:\\Windows", "System32", "msiexec.exe") : installer;
  // 安装失败时唯一能说明原因的现场就是 MSI 自己的日志（Error 1925 / 1603 …），
  // 所以顺手开一份；日志路径由调用方提供一个可写目录（临时目录里没有空格）。
  const msiLog = isMsi && ctx.scratchDir
    ? join(ctx.scratchDir, `${basename(installer).replace(/[^\w.-]+/g, "_")}.msi.log`)
    : "";
  const finalArgs = isMsi ? ["/i", installer, ...args, ...(msiLog ? ["/l*v", msiLog] : [])] : args;
  log("info", `静默安装：${basename(installer)} ${finalArgs.join(" ")}`.trim());
  if (ctx.elevated) log("info", "安装步骤在管理员上下文中执行（自动提权）");
  const res = await run(exe, finalArgs, { timeoutMs: 60 * 60 * 1000, signal });
  const text = outputText(res);
  if (res.spawnError) return { ok: false, error: res.spawnError, code: null };
  if (res.timedOut) return { ok: false, error: "安装超时（60 分钟）", code: null };
  /* 1.5.1：提权副本拿不到退出码（GitHub CLI MSI 实测）。这不是失败：真装没装由
     调用方的版本复核判定，这里放行并留下 note，避免把成功装上的包报成「返回 1」。 */
  if (res.codeUnknown) {
    const failure = pickInstallerFailureLine(text);
    if (failure) return { ok: false, error: failure, code: null };
    return { ok: true, code: null, note: "安装器退出码不可读（提权副本未回传），已交由版本复核判定" };
  }
  if (res.code !== 0) {
    // 3010 = 需要重启，属成功
    if (res.code === 3010) return { ok: true, code: res.code, note: "安装完成，需重启生效" };
    /* 1.5.1：winget/提权层给出的退出码可能与 MSI 自己的结论相反
       （GitHub CLI 2.106.1 实测：包装层报 1，MSI 日志写 Installation completed
       successfully / MainEngineThread is returning 0）。MSI 日志是权威，先读它。 */
    if (msiLog && existsSync(msiLog)) {
      try {
        const log = await readFile(msiLog, "utf8");
        if (/Installation completed successfully|MainEngineThread is returning 0/i.test(log)
            && !/MainEngineThread is returning [1-9]/i.test(log)
            && !/Return value 3/i.test(log)) {
          log("info", `${basename(installer)}：包装层报退出码 ${res.code}，但 MSI 日志显示安装成功，按成功处理`);
          return { ok: true, code: 0, note: "MSI 日志确认安装成功（包装层退出码有误）" };
        }
      } catch {
        /* 读不到日志就按原退出码判 */
      }
    }
    const detail = msiLog && existsSync(msiLog) ? `；MSI 日志：${msiLog}` : "";
    return { ok: false, error: explainInstallerExitCode(res.code, text) + detail, code: res.code };
  }
  /* 1.5.0：退出码 0 也要看安装器自己的说法。
     腾讯 QQ 的安装器把 "Install version : …" 这类日志打到 stdout 后正常退出，
     但也会有「静默安装没做成却仍退 0」的情况；这里只在输出里出现明确的失败行时
     才判失败，纯过程行（isInstallerNoise）不影响结论。 */
  const failureLine = pickInstallerFailureLine(text);
  if (failureLine) {
    return { ok: false, error: failureLine, code: 0 };
  }
  return { ok: true, code: 0 };
}

/**
 * 用 winget upgrade 兜底（同样是官网全量包，安装由 winget 执行）。
 *
 * 两道修正：
 *  1) 带上 `--include-unknown`：已装版本被 winget 读成 Unknown 的应用（虎牙直播）
 *     不带它就直接「目录里没有适用的更新」；
 *  2) 带架构过滤而失败时退回不限架构再试一次（清单里只有通用 exe 的应用）。
 */
async function wingetUpgradeFallback(wingetPath, id, log, signal, opts = {}) {
  const env = opts.env || currentEnvironment();
  const run = opts.run || runWinget;
  const archFlag = opts.matchArch === false ? "" : env.wingetArch || "";

  const attempt = async (flag) => {
    log("warn", `改用 winget upgrade 兜底：${id}（${flag ? "--architecture " + flag : "不限架构"}）`);
    const args = [
      "upgrade",
      "--id",
      id,
      "--exact",
      "--silent",
      "--include-unknown",
      "--accept-package-agreements",
      "--accept-source-agreements",
      "--disable-interactivity",
      /* 兜底的本意是「换一条通道把包装上」。winget upgrade 默认仍会去处理
         包依赖；某个依赖包 / 清单源 403 会让兜底复现主流程的同一个错误。
         winget 1.29 的 --skip-dependencies 可跳过依赖（本机 --help 实测存在），
         仅用于兜底通道：主流程的「官网全量包下载」仍保持默认严格行为。
         注意：微软明确 --ignore-security-hash 需要 InstallerHashOverride 开启
         且不能在管理员会话里用，而兜底走提权上下文，所以这里不带该开关。 */
      "--skip-dependencies",
    ];
    if (flag) args.push("--architecture", flag);
    const res = await run(wingetPath, args, { timeoutMs: 60 * 60 * 1000, signal });
    return { res, text: outputText(res) };
  };

  let { res, text } = await attempt(archFlag);
  /* 1.4.3：winget 已报告「已成功安装」时不要再按架构错误重试一次（重试会把
     成功结果覆盖成第二次的「无适用更新」）。 */
  if (!res.ok && !isWingetSuccessOutput(text) && archFlag && isArchNotFoundError(text)) {
    // 1.4.6：不再交回 winget 自己挑架构 —— 那会装到别的架构包上。
    return {
      ok: false,
      error: `软件目录里没有适用于本机架构的安装包（已按 --architecture ${archFlag} 严格匹配）`,
      archUnavailable: true,
    };
  }
  /* 1.4.3：判定统一交给 wingetFallbackOutcome —— 输出说装成功了就认成功，
     不再「只认退出码」把成功文案当错误透出（现场：微信成功 0/1）。 */
  return wingetFallbackOutcome({ ok: res.ok, code: res.code, text });
}

/** 安装后复核版本。 */
async function readInstalledVersion(wingetPath, id, signal) {
  if (!wingetPath || id.startsWith("reg:")) return "";
  const res = await runWinget(
    wingetPath,
    ["list", "--id", id, "--exact", "--accept-source-agreements", "--disable-interactivity"],
    { timeoutMs: 60000, signal }
  );
  const rows = parseInstalledList(res.stdout);
  const row = rows.find((r) => r.id.toLowerCase() === id.toLowerCase()) || rows[0];
  return row ? row.version : "";
}

/* ------------------------------------------------------------------ *
 * 1.4.3：winget 兜底「成功文案」识别
 *
 * 现场（微信 Tencent.WeChat.Universal，winget 1.29.380）：官网 NSIS 包静默
 * 安装返回 1，winget upgrade 兜底其实**装成功了**，输出里写着「已成功安装」，
 * 但退出码非 0（winget 有一类「装完仍需重启/收尾」的非 0 码）。旧逻辑只认
 * exit code：非 0 就走 classifyWingetError，而它取「最后一行」当错误 → 把
 * 「已成功安装」原样拼进结果：
 *   「安装程序返回 1…；兜底失败：[winget upgrade] 已成功安装」、成功 0/1。
 * 修复：winget 自己说装成功了就认成功；成功行绝不再被当成错误原因。
 * ------------------------------------------------------------------ */

/** winget 报告安装/升级成功的文案（中英双语，覆盖 1.29 本地化输出）。 */
const WINGET_SUCCESS_LINE = /已成功安装|已成功升级|安装成功|成功安装|已安装成功|已成功更新|Successfully installed|Successfully upgraded|Successfully updated|installed successfully|Installation (?:completed|successful)/i;

/** 明确的失败行：一条输出里若同时有成功与失败，以失败为准（不凭成功文案翻盘）。 */
const WINGET_FAILURE_LINE = /安装程序失败|安装失败|升级失败|更新失败|无法安装|installer failed|failed to install|failed with exit code|failed to update|退出代码为|0x80190193|Forbidden \(403\)|hash does not match|哈希不匹配|Installer hash|0x8A1500(?:2B|10|8E|77)/i;

/**
 * 这段 winget 输出是否在报告「装成功了」。
 * 必须同时满足：含成功文案、且不含明确失败文案。
 */
export function isWingetSuccessOutput(text) {
  const raw = String(text || "");
  if (!raw.trim()) return false;
  if (!WINGET_SUCCESS_LINE.test(raw)) return false;
  return !WINGET_FAILURE_LINE.test(raw);
}

/**
 * 把一次 winget upgrade 兜底的结果判成 ok/error，纯函数、可测、不碰子进程。
 *
 * 优先级：① 输出明确成功 → 成功（退出码非 0 也认，winget 已知行为）
 *         ② 退出码 0 → 成功
 *         ③ 「装完需重启」专用码 0x8A150109 / 通用 3010 → 成功
 *         ④ 无适用更新 → 明确失败
 *         ⑤ 其余 → classifyWingetError（成功行已被剔除）
 */
export function wingetFallbackOutcome(res) {
  const src = res && typeof res === "object" ? res : { text: String(res || ""), code: null, ok: false };
  const text = String(src.text || "");
  const code = src.code;
  const unsigned = Number.isFinite(code) ? code >>> 0 : 0;

  if (isWingetSuccessOutput(text)) {
    const needReboot = /重启|重新启动|reboot|0x8A150109/i.test(text);
    return { ok: true, note: needReboot ? "已通过 winget 安装官网全量包，需重启生效" : "已通过 winget 安装官网全量包" };
  }
  if (src.ok === true) return { ok: true };
  if (unsigned === 0x8a150109 || code === 3010) return { ok: true, note: "安装完成，需重启生效" };
  if (unsigned === 0x8a15002b || /No applicable update|没有适用的更新|找不到适用的安装程序|0x8A15002B/i.test(text)) {
    return { ok: false, error: "目录里没有适用的更新" };
  }
  return { ok: false, error: classifyWingetError(text) || `winget upgrade 退出码 ${code}` };
}

export function classifyWingetError(text) {
  const raw = String(text || "");
  if (!raw.trim()) return "";
  /* 发布方 CDN / 清单源返回 403（HTTP E_HTTP_FORBIDDEN）。实测 NetEase.UURemote
     的安装包 URL 用任意 UA 都返回 403：这是官网下载源被拒绝，winget download 与
     winget upgrade 会命中同一个 URL、报同一段文本。明确写成「源级失败」，别让
     用户以为是本机权限问题。 */
  if (/0x80190193|Forbidden \(403\)|HTTP 403|403 Forbidden/i.test(raw)) {
    return "官网下载源拒绝访问（403 Forbidden）：发布方 CDN 或清单源不可用，winget download 与 winget upgrade 都会失败，需等待发布方修复或手动从官网下载";
  }
  if (/hash does not match|哈希不匹配|Installer hash/i.test(raw)) {
    return "官网安装包的哈希与软件目录记录不一致（发布方更新了安装包）：可让 winget 忽略哈希校验重试，或以管理员身份执行 winget settings --enable InstallerHashOverride 后重试";
  }
  /* 「找不到适用的安装程序 / 更新」是架构或版本不匹配，不是「包不存在」。
     旧正则 /not found|找不到/ 抢先把 0x8A150010 / 0x8A15002B 吃成
     「软件目录里找不到该包」，于是 x64 机上的 arm64 包被误报、还白跑一次兜底。 */
  if (/找不到适用|没有适用|No applicable installer|No applicable update|No available upgrade|No newer package|0x8A150010|0x8A15002B|UPDATE_NOT_APPLICABLE/i.test(raw)) {
    return "当前系统 / 架构下没有适用的安装包或更新（清单里只有其它架构的安装程序）";
  }
  if (/DownloadCommandProhibited/i.test(raw)) return "该软件的清单禁止直接下载，只能通过 winget upgrade 安装";
  if (/requires administrator|需要管理员|elevat/i.test(raw)) return "需要管理员权限（会弹出 UAC 确认）";
  if (/No package found|未找到包|找不到该包|No package found matching/i.test(raw)) return "软件目录里找不到该包";
  if (/被拒绝访问|Access is denied/i.test(raw)) return "访问被拒绝（可能需要以管理员身份运行）";
  /* 1.4.3：兜底输出可能整段都是「已成功安装」这类成功收尾行，旧实现取最后一行
     当错误原因，把它原样拼成「兜底失败：[winget upgrade] 已成功安装」。这里把成功行
     从候选里剔除；全是成功行时返回空串，由调用方按退出码给中性文案。 */
  const line = raw.split("\n").map((l) => l.trim())
    .filter((l) => l && !/^[-=]+$/.test(l) && !WINGET_SUCCESS_LINE.test(l))
    .pop() || "";
  return line.slice(0, 300);
}

/**
 * 「无解级失败」：这些错误来自软件目录 / 官网下载源，winget download 与
 * winget upgrade 共用同一份清单、同一个 URL，再跑一次必然复现，只是白等一轮。
 *
 * 哈希不符也在此列：winget 官方明确 --ignore-security-hash 需要
 * InstallerHashOverride 且不能在管理员会话里用，而兜底走提权上下文必然
 * 复现同一句「哈希不匹配」。主流程的非提权 download 会尝试哈希覆盖重下，
 * 失败后如实给可操作提示，不再白跑兜底。
 * 清单禁止下载不在：那正是只能走 winget upgrade 的场景。
 */
export function isSourceLevelFailure(text) {
  const raw = String(text || "");
  return /官网下载源拒绝访问|软件目录里找不到该包|目录里没有适用的更新|哈希与软件目录记录不一致|安装包哈希与清单|hash does not match|哈希不匹配|Installer hash|0x80190193|Forbidden \(403\)|403 Forbidden|No package found|No available upgrade/i.test(raw);
}

/**
 * 兜底错误拼接：两条独立 winget 命令常常返回同一段输出（同一分类函数 → 同一文案）。
 * 相同就只保留一份并标注「两条通道均报此错」，不同则给兜底段加来源前缀，
 * 避免用户看到「A；兜底失败：A」这种疑似代码 bug 的重复串。
 */
export function formatFallbackError(main, fallback) {
  const a = String(main || "").trim();
  const b = String(fallback || "").trim();
  if (!b) return a;
  if (!a) return "[winget upgrade] " + b;
  if (a === b) return a + "（winget download 与 winget upgrade 两条通道均报同一错误）";
  return a + "；兜底失败：[" + "winget upgrade" + "] " + b;
}

/* ------------------------------------------------------------------ *
 * 1.5.6：统一进度模型（Windows 与 macOS 共用）
 *
 * 界面只有一条进度条，却有两段完全不同的工作（下载 / 安装），而且并发度不同：
 * 下载 3 路并发、安装严格串行。早先 progress 只有 done/total，于是：
 *   - 下载阶段（通常占总时长 80% 以上）全程停在 0%，看着像卡死；
 *   - 安装阶段一格一格跳，单格里可能等几十秒；
 *   - 两者语义混同，无法表达「第 2 个正在下载 63%」。
 *
 * 1.5.1 在 Windows 分支里做了一套「两段加权」模型，但**只写在那个分支内部**——
 * macOS 分支从头到尾只发 {running,total,done,current,results}，一个 phase/percent
 * 都不带。于是 macOS 上点「全部更新」，界面永远停在 startUpdate 初始化时的
 * 「0/12 正在准备… 0%」，哪怕后台 brew fetch 已经搬到第 10 个包。
 * 实测现场：任务跑了 11 分钟，state.json 里仍是 phase=prepare / percent=0，
 * 而 brew 缓存的 .incomplete 文件一直在长大 —— 不是卡死，是进度没人报。
 *
 * 所以把模型提到两个分支之外，谁都不能再漏报。
 *
 * 分两层：
 *   - 每个应用内部：下载占 ITEM_DOWNLOAD_WEIGHT（0.45），安装占其余 0.55。
 *     下载内部再按真实字节 linear 推进（多线程总字节已知），
 *     安装内部按「当前队列第几个」推进。
 *   - 全局：percent = Σ(每个应用的完成度) / 应用数，下载与安装自然衔接。
 * ------------------------------------------------------------------ */
const ITEM_DOWNLOAD_WEIGHT = 0.45;

/**
 * 造一个进度上报器。
 * @param {{ ids: string[], onProgress: (patch: object) => void }} p
 */
export function createProgressReporter({ ids, onProgress }) {
  const queue = [...new Set((ids || []).filter(Boolean))];
  /** 每个应用的进度状态：download 0→1，install 0→1 */
  const itemProgress = new Map();
  const itemByte = new Map();
  /** 并发下载时 current 会同时有多个，界面上取「最早开始且仍在下载」的那个当标题。 */
  const bytesPerItem = new Map();
  /* 每个应用先建一条进度记录，emitProgress 才能算出正确分母。
     注意：必须放在声明之后 —— 放在函数开头会撞上 const 的暂时性死区。 */
  for (const item of queue) itemProgress.set(item, { dl: 0, inst: 0 });
  const updateStartedAt = Date.now();

  const emitProgress = (extra = {}) => {
    const totalItems = queue.length || 1;
    let sum = 0;
    for (const item of queue) {
      const st = itemProgress.get(item) || { dl: 0, inst: 0 };
      sum += ITEM_DOWNLOAD_WEIGHT * Math.min(1, Math.max(0, st.dl))
        + (1 - ITEM_DOWNLOAD_WEIGHT) * Math.min(1, Math.max(0, st.inst));
    }
    const percent = totalItems ? Math.round((sum / totalItems) * 100) : 0;
    const doneCount = queue.filter((item) => {
      const st = itemProgress.get(item);
      return st && st.inst >= 1;
    }).length;
    onProgress({
      running: true,
      total: queue.length,
      done: doneCount,
      percent,
      startedAt: updateStartedAt,
      ...extra,
    });
  };

  /**
   * 并发下载时的字节进度。
   *
   * 关键：必须报**所有在飞下载的合计**，不能只报最后上报那一条。
   * 下载是 3 路并发，若每条各报各的，界面上的「8.4 / 13.4 MB」会在
   * 253 MB 和 653 MB 之间反复横跳（实测就是这么跳的）。
   * 合计值单调递增，副行数字只会往前走。
   *
   * 节流 200ms：多线程每个 chunk 都回报，不节流会打爆 IPC 与磁盘。
   */
  const byteThrottle = new Map();
  /** 仍在下载中的 id（按开始顺序），用于挑一个稳定的标题 */
  const activeDownloads = new Set();
  const reportItemBytes = (id, loaded, total) => {
    bytesPerItem.set(id, { loaded, total });
    if (!activeDownloads.has(id)) activeDownloads.add(id);

    const now = Date.now();
    const prev = byteThrottle.get(id) || 0;
    if (now - prev < 200 && loaded < total) return;
    byteThrottle.set(id, now);

    const st = itemProgress.get(id) || { dl: 0, inst: 0 };
    /* 总字节未知（服务端没给 Content-Length）时不猜：保留已有进度，
       只把「已下载多少」如实报上去，额度等 fetch 真正结束再走满。
       用 0 或估算值冒充分母会让百分比乱跳，比不动更糟。 */
    if (total > 0) st.dl = Math.min(1, loaded / total);
    itemProgress.set(id, st);

    /* 合计：所有已开始下载的应用（完成的那些 loaded == total，自然保留贡献）。 */
    let sumLoaded = 0;
    let sumTotal = 0;
    let sumRate = 0;
    for (const [key, v] of bytesPerItem) {
      sumLoaded += v.loaded;
      sumTotal += v.total;
      const t0 = itemByte.get(key);
      if (t0) sumRate += v.loaded / Math.max(0.5, (now - t0) / 1000);
    }
    if (!itemByte.has(id)) itemByte.set(id, now);

    /* 标题用「最早开始且仍在下载」的那一个，避免并发时来回换名字。 */
    const firstActive = [...activeDownloads][0] || id;

    emitProgress({
      phase: "download",
      current: firstActive,
      bytesLoaded: sumLoaded,
      bytesTotal: sumTotal,
      speedBps: Math.round(sumRate),
    });
  };

  /** 某条下载结束时把它移出「在飞」集合，让标题切换到下一条。 */
  const finishItemDownload = (id) => {
    activeDownloads.delete(id);
    const st = itemProgress.get(id) || { dl: 0, inst: 0 };
    /* 下载完成（无论成败）都把这 45% 走满：失败的项不会进入安装阶段，
       不补满会让总进度永远差一截，看起来像没结束。 */
    st.dl = 1;
    itemProgress.set(id, st);
    const v = bytesPerItem.get(id);
    if (v) bytesPerItem.set(id, { loaded: v.total || v.loaded, total: v.total });
  };

  /** 进入安装阶段：该应用的下载权重已满，安装从 0 开始走。 */
  const beginInstall = (id) => {
    const st = itemProgress.get(id) || { dl: 1, inst: 0 };
    st.dl = 1;
    st.inst = 0;
    itemProgress.set(id, st);
  };

  /** 安装结束（无论成败）：把剩余权重走满，否则总进度永远到不了 100%。 */
  const finishInstall = (id) => {
    const st = itemProgress.get(id) || { dl: 1, inst: 0 };
    st.dl = 1;
    st.inst = 1;
    itemProgress.set(id, st);
  };

  /** 收尾：显式置 100%，避免浮点/漏项导致停在 99%。 */
  const finishAll = (extra = {}) => {
    for (const item of queue) itemProgress.set(item, { dl: 1, inst: 1 });
    onProgress({
      running: false,
      total: queue.length,
      done: queue.length,
      current: null,
      phase: "done",
      percent: 100,
      bytesLoaded: 0,
      bytesTotal: 0,
      speedBps: 0,
      ...extra,
    });
  };

  return { queue, emitProgress, reportItemBytes, finishItemDownload, beginInstall, finishInstall, finishAll, itemProgress };
}

/**
 * 串行执行一批更新。
 * @param {object} p
 * @param {string[]} p.ids
 * @param {object} p.settings
 * @param {(level: string, text: string) => void} p.log
 * @param {(patch: object) => void} p.onProgress 进度回调（写进 state.update）
 * @param {AbortSignal} p.signal
 */
export async function runUpdates({ ids, settings, log, onProgress, signal, plan = [] }) {
  const env = currentEnvironment();
  const matchArch = settings.matchSystemArch !== false;

  if (env.family === "macos") {
    // plan 必须往下传：非 Homebrew 应用要从中取 adoptToken 才能走 install --force。
    // 漏传的后果是「界面勾得动、后台一律报『无对应 cask』」—— 勾选与执行脱节。
    return runMacosUpdates({ ids, settings, log, onProgress, signal, env, plan });
  }

  const wingetPath = findWinget();
  const dir = resolveDownloadDir(settings);
  // 修坑：新一轮更新开始时按磁盘配额清理一次旧包（失败静默但写 warn）。
  await pruneDownloadDir(dir, MAX_DOWNLOAD_BYTES, log);
  const results = [];
  const requested = [...new Set(ids.filter(Boolean))];
  const planById = new Map(
    (Array.isArray(plan) ? plan : [])
      .map((item) => [String((item && item.id) || "").toLowerCase(), item])
      .filter(([key]) => key)
  );

  /*
   * 入队闸门（1.4.6）。扫描已经过滤过，但 /update 的 ids 是客户端传来的，
   * 可能来自过期页面或手写请求，所以按同一判据再判一次：
   *  - ID 标注的架构与本机不符 → 不下载、不安装、不进结果
   *  - 计划里「已装 >= 可用」→ 无需更新，不排队
   * 被挡下的条目不算失败，只在收尾统计里以 skipped 呈现。
   */
  const queue = [];
  const skipped = [];
  for (const id of requested) {
    if (archMismatchFor(id, env)) {
      skipped.push({ id, reason: "arch-mismatch" });
      log("warn", `跳过 ${id}：该包只有 ${idArchSuffix(id)} 版本，本机是 ${env.arch}，不适用`);
      continue;
    }
    const planned = planById.get(id.toLowerCase());
    if (planned && planned.version && planned.available) {
      if (!isNewer(planned.available, planned.version)) {
        skipped.push({ id, reason: "up-to-date" });
        log("info", `跳过 ${id}：已是最新（已装 ${planned.version}，可用 ${planned.available}）`);
        continue;
      }
    }
    queue.push(id);
  }
  if (skipped.length) {
    log("info", `本次队列 ${queue.length} 个，另有 ${skipped.length} 个条目按架构/版本判定无需更新`);
  }

  // 提权：机器级安装（MSI / 写 Program Files）需要管理员令牌，而进程令牌创建后无法
  // 原地提升，所以安装类命令交给提权副本执行（lib/elevate.js）。读版本、下载都不需要。
  const autoElevate = settings.autoElevate !== false;
  const elevatedNow = env.family === "windows" ? await isElevated({ signal }) : true;
  const useElevation = env.family === "windows" && autoElevate && !elevatedNow && elevationAvailable();
  const ctx = {
    run: (exe, args, o) => (useElevation ? runElevated(exe, args, o) : runProcess(exe, args, o)),
    runWinget: (exe, args, o) => (useElevation ? runWingetElevated(exe, args, o) : runWinget(exe, args, o)),
    elevated: useElevation,
    scratchDir: dir,
  };

  /* 1.5.6：进度上报器按本分支实际入队的 queue 建（架构/版本挡掉的条目不算分母）。 */
  const progress = createProgressReporter({ ids: queue, onProgress });
  progress.emitProgress({ current: null, results: [], error: null, phase: "prepare", bytesLoaded: 0, bytesTotal: 0, speedBps: 0 });
  log("info", `开始更新 ${queue.length} 个应用（${describeEnvironment(env)}，按架构匹配：${matchArch ? "是" : "否"}）`);
  if (env.family === "windows") {
    if (elevatedNow) log("info", "当前进程已具备管理员权限");
    else if (useElevation) log("info", "当前进程没有管理员权限：需要管理员的安装步骤会自动提权执行");
    else if (autoElevate) log("warn", "当前进程没有管理员权限，且找不到 powershell.exe：无法自动提权，机器级安装会失败");
    else log("warn", "当前进程没有管理员权限，且已关闭「自动提权安装」：机器级安装会失败（MSI 报 1925、安装器静默退出 0）");
  }

  // 「目标版本」表：安装后复核「到底升没升上去」的依据
  const targets = await fetchUpgradeTargets(wingetPath, ctx, signal);

  // 修坑：下载阶段并发化（原来完全串行，一个慢包拖住全部），并发度 3，用 appcast.js 同款
  // worker 模型；结果按 id 存 Map。安装/兜底/复核仍严格串行（UAC、安装互斥不能并发）。
  const dlResults = new Map();
  const consumedInstallers = new Set();

  /* 1.5.6：进度模型已提到 runUpdates 之外（createProgressReporter），两个平台共用。
     这里只做解构 —— 别再在分支内部各写一套，macOS 分支就是这么漏报的。 */
  const { emitProgress, reportItemBytes, finishItemDownload, beginInstall, finishInstall, itemProgress } = progress;

  if (wingetPath && queue.length && !signal.aborted) {
    let cursor = 0;
    let dlDone = 0;
    const worker = async () => {
      while (cursor < queue.length) {
        // 任一项被 abort 时其余 worker 尽快停下（已发出的子进程由 signal 负责 kill）。
        if (signal.aborted) return;
        const id = queue[cursor];
        cursor += 1;
        /* 下载并发度高，current 不能只写最后一个：这里先标记该项已开始，
           标题由 emitProgress 里的「进度最大者」决定。 */
        if (!itemProgress.has(id)) itemProgress.set(id, { dl: 0, inst: 0 });
        try {
          // 修坑：每次下载独立私有目录，彻底消除共享目录 diff 的并发竞态。
          const dl = await downloadInstaller(wingetPath, id, dir, log, signal, {
            env,
            matchArch,
            threads: clampThreads(settings.downloadThreads),
            useMultiThread: settings.useMultiThreadDownload !== false,
            useWingetDownload: settings.useWingetDownload !== false,
            onBytes: ({ loaded, total }) => reportItemBytes(id, loaded, total),
          });
          dlResults.set(id, dl);
        } catch (e) {
          dlResults.set(id, { ok: false, error: String((e && e.message) || e) });
        }
        dlDone += 1;
        /* 下载完成（无论成败）都把这 45% 走满：失败的项不会进入安装阶段，
           不补满会让总进度永远差一截，看起来像没结束。 */
        finishItemDownload(id);
        emitProgress({ phase: "download", current: id });
      }
    };
    log("info", `并发预下载 ${queue.length} 个安装包（并发度 ${Math.min(DOWNLOAD_CONCURRENCY, queue.length)}，每个 ${clampThreads(settings.downloadThreads)} 连接）`);
    /* 1.5.0：预下载阶段不再让界面停在 0%。downloadDone 单独计数，安装阶段的 done
       从「已下载数」起算，进度条反映真实的整体进度而不是只数安装完的。 */
    await Promise.all(Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, queue.length) }, worker));
    log("info", `预下载阶段结束：成功 ${[...dlResults.values()].filter((d) => d && d.ok).length}/${dlDone}${settings.dryRun ? "（演练模式：到此为止，不进入安装阶段）" : ""}`);
  }

  let index = 0;
  for (const id of queue) {
    if (signal.aborted) {
      results.push({ id, ok: false, error: "已取消" });
      log("warn", `已取消：${id}`);
      break;
    }
    index += 1;
    /* 进入安装阶段：该应用的下载权重已满，安装从 0 开始走。 */
    {
      beginInstall(id);
    }
    emitProgress({ phase: "install", current: id, installIndex: index, bytesLoaded: 0, bytesTotal: 0, speedBps: 0 });
    log("info", `（${index}/${queue.length}）开始处理 ${id}`);

    const startedAt = Date.now();
    const target = targets.get(id.toLowerCase()) || "";
    const before = (planById.get(id.toLowerCase()) || {}).version || "";
    // 修坑：删掉从未写入的死字段 fromCache；把 client.js 渲染的字段初始化齐，各分支尽量写全。
    let entry = { id, ok: false, error: null, installer: null, manifest: null, note: null, verified: null, hash: null, installOk: false, selfUpdater: null, dryRun: false, unverifiable: false, durationMs: 0 };

    try {
      const selfUpdater = SELF_UPDATERS.get(id.toLowerCase());
      let settled = false;

      if (!wingetPath) {
        entry.error = "未找到 winget，无法下载官网安装包";
      } else if (selfUpdater && settings.useSelfUpdater !== false && !settings.dryRun) {
        // 先让软件自带的更新服务试一次；没生效就退回官网全量安装包。
        // Edge 的实测：EdgeUpdate 服务坏掉时 /ua 直接 0x80070002，而 winget 目录里的
        // 官方安装包（企业版 MSI）在提权下能正常把 Edge 装到目标版本 —— winget 自己
        // 拒绝执行只是因为「安装技术不同」这条策略。
        entry.selfUpdater = selfUpdater;
        const r = await runSelfUpdater(selfUpdater, log, signal, ctx);
        entry.note = r.note || null;
        if (r.ok) {
          const check = await verifyInstalled({
            wingetPath,
            id,
            before,
            target,
            signal,
            log,
            attempts: 14,
            delayMs: 10000,
            maxTotalMs: 240000,
          });
          entry.verified = check.version || null;
          if (check.changed || check.unverifiable) {
            settled = true;
            entry.ok = true;
            // 修坑：自带更新服务成功且复核通过时也要把 installOk 写全（client.js 会渲染）。
            entry.installOk = true;
            if (check.unverifiable) {
              // 修坑：明确「已安装·未复核」状态，不再只靠 warn 日志。
              entry.unverifiable = true;
              entry.note = `${entry.note ? entry.note + "；" : ""}已安装·未复核：${check.reason}`;
              log("warn", `${id} 已安装·未复核，${check.reason}`);
            } else {
              entry.note = `${entry.note ? entry.note + "；" : ""}复核通过：${check.reason}`;
              log("success", `${id} 更新完成，${check.reason}`);
            }
          } else {
            log("warn", `${id}：自带更新服务没有生效（${check.reason}），改用官网全量安装包`);
          }
        } else {
          log("warn", `${id}：${r.error}，改用官网全量安装包`);
        }
      }

      if (settled) {
        // 自带更新服务已经完成并复核过
      } else if (signal.aborted) {
        // 修坑：取消是主动行为，日志用 warn、文案用「已取消」，绝不把 undefined 拼进 error 日志。
        entry.error = entry.error || "已取消";
        log("warn", `${id} 已取消`);
      } else if (entry.error || !wingetPath) {
        log("error", `${id} 更新失败：${entry.error || "未知错误"}`);
      } else {
        // 修坑：下载已在并发预下载阶段完成，这里只取结果；失败仍按原串行语义走兜底/报错。
        const dl = dlResults.get(id) || { ok: false, error: signal.aborted ? "已取消" : "未开始下载" };
        if (dl.ok) {
          if (dl.installer) consumedInstallers.add(dl.installer);
          if (dl.manifest) consumedInstallers.add(dl.manifest);
        }
        if (!dl.ok) {
          entry.error = dl.error;
        } else if (settings.dryRun) {
          // 演练模式：照常从官网下载全量安装包并落盘，但不执行安装。
          entry.installer = dl.installer;
          entry.manifest = dl.manifest || null;
          entry.ok = true;
          // 修坑：演练没有真正安装，installOk 明确为 false（client.js 渲染字段写全）。
          entry.installOk = false;
          entry.dryRun = true;
          entry.note = "演练模式：已下载官网全量安装包，未执行安装";
          log("warn", `${id}：演练模式，已下载 ${basename(dl.installer)}，跳过安装`);
        } else if (SELF_UPDATE_IDS.has(id.toLowerCase())) {
          /* 1.3.17：DeepSeek Harness 自更新。插件跑在宿主进程里，安装器覆盖不了
             正在运行的自身文件（现场退出码 1）。保留下载好的官网全量包，给出
             「重启应用」的可操作提示，不再硬装一次必然失败、也不白跑兜底。 */
          entry.installer = dl.installer;
          entry.manifest = dl.manifest || null;
          entry.selfUpdater = "host-restart";
          entry.note = "宿主应用正在运行，无法就地覆盖自身文件；安装包已保留，请在 DSH「设置 → 重启应用」完成升级，或退出 DSH 后手动运行下载的安装包。" + updateHintFor(id);
          /* 这不是「更新失败」：包已下载好，只差一次宿主重启。记 ok:true +
             installOk:false，让结果面板显示「待重启」而不是刺眼的失败。
             版本复核会读到旧版本，所以显式跳过本分支的复核。 */
          entry.ok = true;
          entry.installOk = false;
          entry.pendingRestart = true;
          log("warn", `${id}：${entry.note}`);
        } else {
          entry.installer = dl.installer;
          entry.manifest = dl.manifest || null;
          // 执行前本地复核 SHA-256：winget 下载时按清单校验过一次，但紧接着我们
          // 要（可能以**管理员**身份）执行这个文件，中途被替换/损坏就必须拦住。
          const hashCheck = await verifyInstallerHash(dl.installer, dl.info, env.wingetArch, log);
          /* 1.3.17：用 --ignore-security-hash 重下的包，清单里的 SHA-256 已经过期
             （发布方换了官网包），本地拿旧哈希复核必然不一致。此时以 winget 对
             官网当前包的校验为准，只记录 mismatch 供排障，不再拦截执行。 */
          /* 1.5.0：多线程下载路径自己会比对清单哈希；发布方换过包时它已记下 stale，
             与 --ignore-security-hash 得到的结果同等对待。 */
          const hashMismatchIsStale = (dl.hashOverrideUsed || dl.staleManifestHash) && !hashCheck.ok && !hashCheck.skipped;
          if (hashMismatchIsStale) {
            entry.hash = "stale-manifest";
            log("warn", `${id}：清单 SHA-256 已过期（发布方替换了官网安装包），已按 winget --ignore-security-hash 的官网当前包继续；本地差异仅记录`);
          } else {
            entry.hash = hashCheck.skipped ? "skipped" : hashCheck.ok ? "verified" : "mismatch";
          }
          if (!hashCheck.ok && !hashMismatchIsStale) {
            entry.error = hashCheck.error;
            log("error", `${id}：${hashCheck.error}`);
          } else if (installerArchMismatchFor(basename(dl.installer), env)) {
            /* 1.4.6：落盘的安装包架构与本机不符（发布方只提供别的架构包）→ 拒绝执行。
               宁可如实失败，也不用其它架构的包替代。 */
            entry.error = `下载到的安装包架构与本机不符（${env.archLabel}），已拒绝执行：${basename(dl.installer)}`;
            log("error", `${id}：${entry.error}`);
          } else {
            const inst = await runInstaller(dl.installer, dl.info, log, signal, ctx);
            if (inst.ok) {
              entry.ok = true;
              entry.installOk = true;
              entry.note = inst.note || null;
            } else {
              entry.error = inst.error;
            }
          }
        }

        // 修坑：设置名 hashFallbackUpgrade 名实不符 —— 它其实对「下载失败 / 安装失败 /
        // 哈希不符」任何失败都兜底，并非只针对哈希不符。为兼容保留设置名，这里注明真实语义。
        // 下载失败或安装失败 → winget upgrade 兜底（同样是官网全量包）
        /* 1.3.17 修坑：无解级失败（403 / 目录里找不到该包）不兜底。
           两条命令共用同一份清单与官网 URL，再跑一次必然复现同样的错误，
           只是白等一轮；且旧拼接会把同一句文案打印两遍，看起来像代码 bug。
           哈希不符仍允许兜底：winget upgrade 带 --ignore-security-hash 可绕开。 */
        const sourceLevel = isSourceLevelFailure(entry.error) || entry.selfUpdater === "host-restart";
        if (!entry.ok && !entry.dryRun && settings.hashFallbackUpgrade !== false && !signal.aborted && !sourceLevel) {
          log("warn", `${id}：${entry.error || "未知错误"}，尝试 winget upgrade 兜底`);
          const fb = await wingetUpgradeFallback(wingetPath, id, log, signal, { env, matchArch, run: ctx.runWinget });
          if (fb.ok) {
            entry.ok = true;
            entry.installOk = true;
            entry.error = null;
            entry.note = fb.note || "已通过 winget 安装官网全量包";
          } else {
            entry.error = formatFallbackError(entry.error, fb.error);
          }
        } else if (!entry.ok && sourceLevel) {
          log("warn", `${id}：属于软件目录/官网下载源级失败，winget upgrade 会复现同一错误，跳过无效兜底`);
        }

        // 复核：退出码 0 ≠ 装上了。机器级安装包在没有管理员令牌时会静默退出 0 却什么都没装。
        if (entry.ok && !entry.dryRun && !signal.aborted && !entry.pendingRestart) {
          const check = await verifyInstalled({
            wingetPath,
            id,
            before,
            target,
            signal,
            log,
            attempts: 8,
            delayMs: 8000,
            maxTotalMs: 180000,
          });
          entry.verified = check.version || null;
          if (check.changed) {
            entry.note = `${entry.note ? entry.note + "；" : ""}复核通过：${check.reason}`;
            log("success", `${id} 更新完成，${check.reason}`);
          } else if (check.unverifiable) {
            // 修坑：读不到已装版本时 ok 仍为 true（不改变「已安装」语义），但明确写出
            // unverifiable 字段 + 「已安装·未复核」文案，供 client.js 显示单独状态。
            entry.unverifiable = true;
            entry.note = `${entry.note ? entry.note + "；" : ""}已安装·未复核：${check.reason}`;
            log("warn", `${id} 已安装·未复核，${check.reason}`);
          } else {
            entry.ok = false;
            const hint = updateHintFor(id);
            entry.error = `安装报告成功，但没有生效：${check.reason}${hint ? `。${hint}` : ""}`;
            log("error", `${id} 更新失败：${entry.error}`);
          }
        } else if (entry.ok && entry.pendingRestart) {
          /* 自更新：包已就绪，等用户重启宿主后再装，不打「更新完成」也不打「失败」。 */
          log("info", `${id}：安装包已就绪，等待宿主重启后完成升级`);
        } else if (entry.ok && entry.dryRun) {
          // 演练模式没有真正安装，不做版本复核
        } else if (entry.ok) {
          log("success", `${id} 更新完成`);
        } else {
          // 修坑：entry.error 可能未赋值，兜底避免日志里出现 undefined。
          log("error", `${id} 更新失败：${entry.error || "未知错误"}`);
        }
      }
    } catch (err) {
      entry.ok = false;
      entry.error = String((err && err.message) || err);
      log("error", `${id} 更新异常：${entry.error}`);
    }

    entry.durationMs = Date.now() - startedAt;
    // 修坑：演练模式要留包给用户（演练本意），补 !entry.dryRun；rm 失败写 warn 不再完全静默。
    /* 自更新分支要留包给用户手动重启安装，不能被 keepInstallers=false 清掉。 */
    if (!settings.keepInstallers && !entry.dryRun && entry.selfUpdater !== "host-restart" && entry.installer) {
      try {
        await rm(entry.installer, { force: true });
      } catch (e) {
        log("warn", `清理安装包失败：${basename(entry.installer)}（${String((e && e.message) || e)}）`);
      }
      // winget download 会同时落一份 .yaml 清单，别让它留在下载目录里
      if (entry.manifest) {
        try {
          await rm(entry.manifest, { force: true });
        } catch (e) {
          log("warn", `清理清单文件失败：${basename(entry.manifest)}（${String((e && e.message) || e)}）`);
        }
      }
    }
    results.push(entry);
    /* 无论成功失败，这一格的安装权重都走满，否则总进度会永远差一截。 */
    {
      finishInstall(id);
    }
    emitProgress({ phase: "install", current: id, installIndex: index, results });
  }

  // 修坑：收尾统一清理 —— 未被任何 entry 消费的预下载包（如自带更新器成功时白下的包）、
  // .dsh-dl-* 临时目录残留、以及本次下载可能遗留的其它文件；rm 失败写 warn，不再完全静默。
  if (!settings.keepInstallers) {
    for (const dl of dlResults.values()) {
      if (!dl || !dl.ok) continue;
      for (const f of [dl.installer, dl.manifest]) {
        if (!f || consumedInstallers.has(f)) continue;
        try {
          await rm(f, { force: true });
        } catch (e) {
          log("warn", `清理未使用的下载文件失败：${basename(f)}（${String((e && e.message) || e)}）`);
        }
      }
    }
    try {
      const leftover = await readdir(dir, { withFileTypes: true });
      for (const e of leftover) {
        if (!e.isDirectory() || !e.name.startsWith(".dsh-dl-")) continue;
        try {
          await rm(join(dir, e.name), { recursive: true, force: true });
        } catch (err) {
          log("warn", `清理下载临时目录失败：${e.name}（${String((err && err.message) || err)}）`);
        }
      }
    } catch (e) {
      log("warn", `扫描下载目录临时残留失败：${String((e && e.message) || e)}`);
    }
  }

  /* 收尾统计与结果列表严格同源：total 用实际入队的 queue.length，
     ok/failed 从 results 现算，skipped 是入队前被架构/版本判据挡掉的条目。
     三者相加与界面「筛选结果」对得上，杜绝「列表 5 个可更新、结果 0/3」。 */
  const okCount = results.filter((r) => r.ok).length;
  const failCount = results.length - okCount;
  /* 收尾显式置 100%（finishAll 内部把每项权重走满，不靠浮点累加碰运气）。
     done 用 results.length 而不是 queue.length：被架构/版本挡下的 skipped 不进结果，
     两者相加才与界面「筛选结果」对得上。 */
  progress.finishAll({
    done: results.length,
    results,
    stats: { ok: okCount, failed: failCount, skipped: skipped.length, total: queue.length },
    finishedAt: Date.now(),
    error: null,
  });
  const skipNote = skipped.length ? `（另有 ${skipped.length} 个条目按架构/版本判定无需更新，未列入结果）` : "";
  if (!results.length) {
    log("info", `没有需要更新的应用${skipNote}`);
  } else {
    log(
      okCount === results.length && !skipped.length ? "success" : "warn",
      `更新结束：成功 ${okCount} / ${results.length}${failCount ? `，失败 ${failCount}` : ""}${skipNote}`
    );
  }
  return results;
}

/* ------------------------------------------------------------------ *
 * macOS：Homebrew cask 引擎
 *
 * Homebrew 自己会按当前 Mac 的架构取对应的 cask（Apple Silicon 走 arm64，
 * Intel 走 x86_64），所以这里不需要再拼下载地址；我们只负责把「已装版本 →
 * 可升级版本」读出来，并在用户确认后执行 upgrade / fetch。
 * ------------------------------------------------------------------ */

export function findBrew(env = process.env) {
  const candidates = [];
  if (env.HOMEBREW_PREFIX) candidates.push(join(env.HOMEBREW_PREFIX, "bin", "brew"));
  candidates.push("/opt/homebrew/bin/brew", "/usr/local/bin/brew", "/home/linuxbrew/.linuxbrew/bin/brew");
  const pathValue = env.PATH || env.Path || "";
  for (const entry of String(pathValue).split(":")) {
    const dir = entry.trim();
    if (dir.startsWith("/")) candidates.push(join(dir, "brew"));
  }
  for (const file of candidates) {
    try {
      if (lstatSync(file).isFile()) return file;
    } catch {
      /* 不可访问的候选路径 */
    }
  }
  return null;
}

async function runBrew(brewPath, args, opts = {}) {
  return runProcess(brewPath, args, {
    timeoutMs: opts.timeoutMs || 20 * 60 * 1000,
    signal: opts.signal,
    // 1.3.16：透传 onData —— brew 的过程行（==> Downloading / Installing / Moving…）
    // 由调用方接进运行日志。原来 macOS 更新一个应用 169 秒，界面全程停在
    // 「0/3 0%」没有任何过程可见性；proc.js 的 onData 一直在，只是这里没接。
    onData: opts.onData,
  });
}

/* ------------------------------------------------------------------ *
 * 1.5.6：brew fetch 的字节进度
 *
 * brew fetch 不吐字节数（`==> Fetching …` 之后只有 curl 自己的 \r 进度条，
 * 且被 --silent 吞掉了），但它把数据写进一个**路径可算**的缓存文件：
 *   brew --cache --cask <token>  →  <downloads>/<sha256(url)>--<basename>
 * 下载中是同名 `.incomplete`，完成后去掉后缀。
 *
 * 实测（本机 brew 7.0.21）：
 *   printf '%s' '<cask url>' | shasum -a 256
 *   → d2666caee40a59055e3653399a4aecb3d4e14d14e826d628ae67adf5bf0744c2
 *   而 brew --cache 给出的正是
 *   …/d2666caee40a59055e3653399a4aecb3d4e14d14e826d628ae67adf5bf0744c2--Firefox 162.0.dmg
 * 所以不必自己算哈希：直接问 brew 要路径，读文件大小即可。
 * ------------------------------------------------------------------ */

/**
 * 问 brew 这个 cask 的下载缓存会落在哪里。
 * @returns {Promise<string>} 绝对路径；读不到返回空串（调用方就不报字节）
 */
export async function resolveCaskCachePath(brewPath, token, opts = {}) {
  if (!brewPath || !token) return "";
  const res = await runProcess(brewPath, ["--cache", "--cask", token], {
    timeoutMs: 30000,
    signal: opts.signal,
  });
  if (!res.ok) return "";
  const line = String(res.stdout || "").trim().split(/\r?\n/).filter(Boolean).pop() || "";
  // 必须是绝对路径；brew 在 cask 不存在时会往 stdout 吐 Error，靠这个挡掉
  return line.startsWith("/") ? line : "";
}

/**
 * 读缓存文件的当前大小。下载中是 `<path>.incomplete`，完成后是 `<path>` 本身。
 * 两个都不存在时返回 0（还没开始下），**不抛异常**。
 * @returns {Promise<number>} 字节数；读不到为 0
 */
export async function caskCacheBytes(cachePath) {
  if (!cachePath) return 0;
  for (const candidate of [`${cachePath}.incomplete`, cachePath]) {
    try {
      const st = await stat(candidate);
      if (st.isFile() && st.size > 0) return st.size;
    } catch {
      /* 这个候选不存在，试下一个 */
    }
  }
  return 0;
}

/**
 * 用一次 HEAD 取安装包总长度，给进度条当分母。
 *
 * 只对 http(s) 发起；读不到（无 Content-Length、网络失败、超时）就返回 0，
 * 那时上报器不推进百分比，只报已下载字节 —— 拿 0 或估算值冒充分母
 * 会让百分比乱跳，比不动更糟。
 *
 * @returns {Promise<number>} 总字节；未知为 0
 */
export async function headContentLength(token, brewPath, opts = {}) {
  const cask = await loadCaskInfo(token, brewPath, opts);
  if (!cask) return 0;
  const rawUrls = Array.isArray(cask.url) ? cask.url : [cask.url];
  const url = rawUrls.filter((u) => typeof u === "string" && /^https?:\/\//i.test(u))[0] || "";
  if (!url) return 0;
  /* 关键：必须把 HTTP 状态码一起取回来。
     实测 bilibili 的 cask URL 对 HEAD 直接回 `403` + 238 字节的错误页 HTML，
     若照抄 Content-Length 就会把「包大小」当成 238 字节，进度条算出 80547463%。
     只有 2xx 才采信长度；其余一律当「未知」，退回「只报已下载字节」。 */
  const res = await runProcess(
    "/usr/bin/curl",
    ["-sSI", "-L", "--max-time", "10", "-o", "-", "-w", "\n__STATUS__%{http_code}", url],
    { timeoutMs: 20000, signal: opts.signal }
  );
  if (!res.ok) return 0;
  const text = String(res.stdout || "");
  const statusMatch = text.match(/__STATUS__(\d{3})\s*$/);
  const status = statusMatch ? Number(statusMatch[1]) : 0;
  if (!(status >= 200 && status < 300)) return 0;
  // 跟随重定向后可能有多段头，取最后一个 content-length（与 curl -L 的语义一致）
  const matches = [...text.matchAll(/^content-length:\s*(\d+)/gim)];
  const last = matches.length ? Number(matches[matches.length - 1][1]) : 0;
  return Number.isFinite(last) && last > 0 ? last : 0;
}

/** `brew list --cask --versions` → Map(token → version)。 */
export function parseBrewCaskVersions(text) {
  const out = new Map();
  for (const line of String(text || "").split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    out.set(parts[0], parts.slice(1).join(" "));
  }
  return out;
}

/**
 * `brew outdated --json=v2 --cask --greedy` → Map(token → 可用版本)。
 *
 * 字段形态（本机 brew 7.0.21 实测，Homebrew 在不同版本里换过键名，两个都要认）：
 * ```json
 * {"casks":[{"name":"awesun","installed_versions":["16.6.0.32198"],
 *            "current_version":"16.8.0.34767","pinned":false}]}
 * ```
 *   - 目标版本：`current_version`（字符串）→ 老版本叫 `current_versions`（数组）
 *   - 已装版本：`installed_versions`（数组）→ 老版本叫 `installed`（单值）
 *
 * 1.5.5：**不再**为读不到目标版本的条目塞一个空串进 Map。
 * 空串会被下游 `if (forced)` 当真值判掉，但 `outdated.has(token)` 却为真，
 * 于是「brew 说它过时、但读不出目标版本」会变成一条既不算更新、也不报警的幽灵状态。
 * 现在这类条目直接跳过，并通过 `skipped` 计数让调用方能如实报出来。
 */
export function parseBrewOutdated(text) {
  const out = new Map();
  let json = null;
  try {
    json = JSON.parse(String(text || "").trim() || "{}");
  } catch {
    return out;
  }
  const casks = Array.isArray(json && json.casks) ? json.casks : [];
  for (const c of casks) {
    if (!c || !c.name) continue;
    const current =
      (typeof c.current_version === "string" ? c.current_version : "") ||
      (Array.isArray(c.current_versions) && c.current_versions.length ? String(c.current_versions[0]) : "") ||
      "";
    /* 读不到目标版本不是「没有更新」，而是「这条读不懂」：跳过并留空，不写空串。 */
    if (!current.trim()) continue;
    out.set(String(c.name), current.trim());
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 1.4.2：macOS「成功 3/3 但复核版本仍是旧版」的三道防线
 *
 * 现场：插件的 cask 目录缓存（formulae.brew.sh 镜像，TTL 24h）比本机
 * Homebrew 7.0.13 的 API 缓存新。扫描把 12.36.4 / 2.191.0.55939 /
 * 5.11.3.43806934 列成「可一键更新」，但 `brew upgrade --cask` 读本机
 * 元数据只认 12.36.3 / 2.190.0.55924 / 5.9.3.42398134，于是 0.3 秒打印
 * `Warning: Not upgrading ..., the latest version is already installed` 空转退出 0。
 * 旧复核判据只比「装后磁盘版本 >= 装前版本」，`compareVersions(装后, 装前) === 0`
 * 恒为真 → 报成功，还把旧版写进 `verified` 显示成「复核版本」。
 *
 * 版本归一仍然沿用 1.3.12 的口径：mainVersionOf 等价于
 * `split(",")[0].split(/[_+]/)[0].trim()`（取逗号前主段、再砍下划线/加号后的
 * 构建号），所以 QQ 的 `7.0.0_260812_01,9.9.33` 与磁盘 `7.0.0` 可比。
 * ------------------------------------------------------------------ */

/**
 * 识别 `brew upgrade/install` 的「空转」输出：退出码 0，但什么都没装。
 * 只看 Homebrew 自己那几句固定措辞，不把普通过程行当空转。
 */
export function isBrewUpgradeNoOp(res) {
  const text = `${String((res && res.stdout) || "")}\n${String((res && res.stderr) || "")}`;
  return /Not upgrading[^\n]*already installed|the latest version is already installed|is already installed and up-to-date/i.test(text);
}

/**
 * 目录缓存里的目标版本是否已「超前」于本机 Homebrew 元数据？
 *
 * true 意味着 `brew upgrade` 拿不到这个版本、必然空转（除非本机稍后成功刷新
 * 元数据）。两边都先用 `splitCaskVersion().short` 去掉构建号尾段再比 ——
 * 否则 `2.190.0.55924` 这类串的第 4 段会被当成版本号，造成误判。
 */
export function brewMetadataStale({ target, brewVersion }) {
  const t = String(target || "").trim();
  const b = String(brewVersion || "").trim();
  if (!t || !b || !looksLikeVersion(t) || !looksLikeVersion(b)) return false;
  /* 1.5.3：纯构建号目标（5071136）与本机 brew 记录的版本没有可比性 ——
     `isNewer(5071136, 1.0.12)` 恒为真，会得出「元数据未同步」的错误结论。
     这类版本只问「是否逐字相同」：相同即不存在元数据落后。 */
  if (isBuildOnlyVersion(t)) return !sameCaskVersion(t, b);
  /* 1.5.5：原来对两个串各调一次 splitCaskVersion 取 .short，靠那套**字符串启发式**
     剥构建号。那套启发式已被证明会把主版本切短（wpsoffice 12.1.30313 → 12.1、
     钉钉 9.0.15 → 9.0，全目录 423 个 cask 受影响），于是这里跟着误判
     「元数据未同步」，把本可执行的更新提前跳过。

     这里要回答的问题很窄：「本机 brew 认的**主版本**是否落后于目录里的主版本？」
     构建号（第 4 段 / 逗号后段）差异**不算**滞后 —— 那种情况 brew upgrade
     会自己升上去，不该拦。所以保留「只比主版本」的语义，改用不依赖字符串启发式的
     做法：先剥掉「逗号后段」，再逐段比较；只有当**目录串的数字段是 brew 串的
     严格前缀扩展**、且双方前面各段全等时，才认为差异只在构建号上，不算滞后。 */
  return caskMainIsNewer(t, b);
}

/**
 * macOS 更新后的版本复核裁决（纯函数）。
 *
 * 与 Windows 侧 `evaluateUpdateResult` 对齐：既然进了更新队列，就必须判断
 * 「装后磁盘版本是否达到目标版本」，而不是只看「有没有比装前变新」。
 *
 * @param {object} input
 * @param {string} input.before  扫描时的已装版本
 * @param {string} input.after   装后磁盘的 CFBundleShortVersionString（空 = 读不到）
 * @param {string} input.now     装后 `brew list` 记录的版本
 * @param {string} input.target  本次目标版本（plan.available；空 = 未知）
 * @param {boolean} input.noOp   brew 是否输出了「已是最新」的空转提示
 * @param {string} [input.targetBuild] 纯构建号型 cask 的目标构建号（＝cask version 本身）
 * @param {string} [input.afterBundle] 装后磁盘 CFBundleVersion（纯构建号比对用）
 * @returns {{verdict:"ok"|"unverifiable"|"failed", verified:string, reason:string}}
 */
export function evaluateMacosUpdate(input = {}) {
  const before = String(input.before == null ? "" : input.before).trim();
  const after = String(input.after == null ? "" : input.after).trim();
  const now = String(input.now == null ? "" : input.now).trim();
  const target = String(input.target == null ? "" : input.target).trim();
  const noOp = Boolean(input.noOp);
  const afterBundle = String(input.afterBundle == null ? "" : input.afterBundle).trim();

  /* 1.5.3：目标版本是纯构建号（android-file-transfer = 5071136、cinebench = 2026）。
     它与磁盘的 CFBundleShortVersionString（1.0.12）**不在同一编号体系**，
     任何跨体系的 isNewer/compareVersions 都是错的 —— 这正是「更新未生效：
     装前 1.0.12，装后仍为 1.0.12，目标 5071136」这条误报的来源。
     这类目标只认两种确定性证据：
       1) brew 记录的已装版本 == 目标（Homebrew 自己确认升级完成）；
       2) 磁盘 CFBundleVersion 里含有那个构建号（1.0.507.1136 ⊃ 5071136）。
     两者都没有时才说「未能确认」，绝不拿语义版本硬比。 */
  if (isBuildOnlyVersion(target)) {
    // Homebrew 自己记的口径最权威：逐字相等即装到位
    if (now && sameCaskVersion(now, target)) {
      return {
        verdict: "ok",
        verified: after || now,
        reason: `brew 已记录 ${now}，达到目标 ${target}${after ? `（磁盘主版本 ${after}）` : ""}`,
      };
    }
    /* 磁盘 CFBundleVersion 是「1.0.507.1136」这种点分串 —— 构建号在里面是被
       点号**拆开**的：`5071136` 写作 `507.1136`。所以不能按段相等来找，
       要么整段恰好相等（1.0.5071136 这种写法），要么把点号去掉后以目标结尾
       （105071136 以 5071136 结尾）。两种写法在真实 cask 里都存在。 */
    if (afterBundle && target) {
      const bundleSegs = afterBundle.split(/[.\s,]+/).filter((x) => /^\d+$/.test(x));
      const bundleDigits = afterBundle.replace(/[^0-9]/g, "");
      const hit =
        bundleSegs.includes(target) ||
        (bundleDigits.length > target.length && bundleDigits.endsWith(target));
      if (hit) {
        return {
          verdict: "ok",
          verified: after || afterBundle,
          reason: `磁盘 CFBundleVersion ${afterBundle} 含目标构建号 ${target}`,
        };
      }
    }
    /* brew 空转、磁盘也没动：这不是「更新失败」，是「本来就没有可升的」。
       旧实现把它报成「更新未生效」并写红字，用户以为坏了。 */
    if (noOp) {
      return {
        verdict: "unverifiable",
        verified: after || now,
        reason:
          `目标版本 ${target} 是纯构建号，与磁盘主版本 ${after || "未知"} 不可比；` +
          `brew 报告「已是最新」且未记录该版本。本机元数据可能未同步，` +
          `在终端执行 brew update 后重新扫描即可`,
      };
    }
    if (now && !sameCaskVersion(now, target)) {
      return {
        verdict: "failed",
        verified: "",
        reason: `更新未生效：brew 记录仍为 ${now}，目标 ${target}`,
      };
    }
    return {
      verdict: "unverifiable",
      verified: after || "",
      reason: `已执行安装，但目标版本 ${target} 是纯构建号，磁盘主版本 ${after || "未知"} 无法与之比对，且 brew 没有记录到该版本`,
    };
  }


  // 磁盘版本读不到：既不能判生效也不能判失败，退回 brew 记录（不谎报成功）
  if (!after || !looksLikeVersion(after)) {
    if (now && looksLikeVersion(mainVersionOf(now))) {
      return { verdict: "unverifiable", verified: now, reason: `读不到磁盘 .app 的 Info.plist，仅有 brew 记录 ${now}` };
    }
    return { verdict: "unverifiable", verified: "", reason: "读不到磁盘版本，且 brew list 没有记录" };
  }

  const diskMain = mainVersionOf(after);
  const beforeMain = mainVersionOf(before);

  if (target && looksLikeVersion(target)) {
    /* cask 的 version 常是「主版本.构建号」或「主版本-哈希」拼接
       （2.191.0.55939 / 5.11.3.43806934-ecace0f7），磁盘的
       CFBundleShortVersionString 只有主版本（2.191.0 / 5.11.3）。
       直接按字符串比会把 9 个真实升级全报成失败 —— 先取 short 再比。 */
    /* 1.5.5：优先拿 brew 记录的装后版本（now）做对照 —— 它与目标 version 同一编号体系。
       磁盘 plist 只有前 3 段（4.2.1），拿它比会把 4.2.1.98 这种第 4 段真升级
       误判为「未达到目标」。磁盘兜底仍保留（brew 读不到时）。 */
    const targetShort = splitCaskVersion(target, {
      version: after,
      bundleVersion: afterBundle,
    }).short || mainVersionOf(target);
    if (looksLikeVersion(targetShort) && !isNewer(targetShort, diskMain)) {
      return { verdict: "ok", verified: after, reason: `磁盘版本 ${after} 已达到目标 ${target}` };
    }
    const unchanged = looksLikeVersion(beforeMain) && compareVersions(diskMain, beforeMain) === 0;
    return {
      verdict: "failed",
      verified: "",
      reason:
        `更新未生效：装前 ${before}，装后仍为 ${after}，目标 ${target}` +
        `${now ? `（brew 记录 ${now}）` : ""}` +
        (noOp ? "；brew 报告「已是最新」但目录里有更新，本机 Homebrew 元数据未同步，请在终端执行 brew update 后重试" : ""),
    };
  }

  // 没有目标版本（plan 未带 available）：退回 1.3.12 的兼容判据「磁盘 >= 装前」
  if (noOp) {
    return { verdict: "unverifiable", verified: "", reason: "brew 报告「已是最新」，但本次没有目标版本，无法确认是否真的生效" };
  }
  const okByDisk =
    looksLikeVersion(beforeMain) === false ||
    isNewer(diskMain, beforeMain) || // 磁盘已升到更新版本
    compareVersions(diskMain, beforeMain) === 0; // 或与安装前相同（本来就已最新）
  if (okByDisk) {
    return { verdict: "ok", verified: after, reason: `磁盘版本 ${after}（brew 记录 ${now || "无"}）` };
  }
  return {
    verdict: "failed",
    verified: "",
    reason: `磁盘仍是旧版本：装前 ${before}，装后 ${after}（Homebrew 记录 ${now}）`,
  };
}

async function scanMacos({ settings, log, signal, env, startedAt, warnings }) {
  const brewPath = findBrew();

  /* 取消检查：macOS 扫描里最慢的两步是「枚举 .app」与「cask 目录竞速」（单地址 60s），
     而这两步都不收 signal —— 旧实现点取消后要等它们跑完才响应，界面看起来像卡死。
     与 Windows 侧一致：取消一律向上抛，不当故障、不写红横幅。 */
  const throwIfAborted = () => {
    if (signal && signal.aborted) throw new Error("扫描已取消");
  };
  throwIfAborted();
  // 1.3.16：分阶段计时的起点（A/B/C 并发起跑）
  const phaseT0 = Date.now();

  /* ---------------------------------------------------------------- *
   * 1.3.16：三个互不依赖的阶段并发执行（原来严格串行相加）：
   *    A 枚举 .app（磁盘）  B brew 三连（version/list/outdated，子进程）
   *    C cask 目录竞速（网络，缓存命中时近零）
   *    冷启动时 B 可能因 brew 自动刷新自家 API 元数据耗时 20s+、C 竞速最长 60s，
   *    串行相加白等；并发后总时长 ≈ 三者最大值。热态（本机实测 1.2s）收益很小，
   *    但冷态从「相加」变「取最大」。各阶段原有的 catch/降级语义逐项保留。
   * ---------------------------------------------------------------- */

  /* A. 枚举「本机到底装了哪些应用」——不依赖 Homebrew。
     旧实现只读 `brew list --cask`，没走 Homebrew 装的应用一个都看不到，
     于是正常 Mac 上就是「未检测到任何已安装应用」。 */
  log("info", "正在枚举应用目录（/Applications 等）…");
  const appsPromise = scanAppBundles({ log });

  /* B. Homebrew：哪些 cask 已装、哪些有新版（没装 Homebrew 也继续）。 */
  const brewPhase = (async () => {
    let brewVersion = "";
    const brews = new Map();
    const outdated = new Map();
    if (!brewPath) {
      warnings.push("未找到 Homebrew：可以列出已安装应用，但无法判断/驱动更新（安装 Homebrew 后可一键升级 cask 应用）");
      log("warn", warnings[warnings.length - 1]);
      return { brewVersion, brews, outdated };
    }
    const verRes = await runBrew(brewPath, ["--version"], { timeoutMs: 60000 });
    brewVersion = firstLine(outputText(verRes)).replace(/^Homebrew\s+/i, "");
    log("info", `Homebrew ${brewVersion}（${brewPath}）· ${env.archLabel}`);

    /*
     * 注意：brew 退出码非 0 时 stdout 通常是空的（错误都在 stderr），旧实现直接把它
     * 当成「0 个已安装 cask」记日志，于是真正的故障（例如 brew 卡在 Portable Ruby
     * 升级、后台残留进程占用锁文件）被伪装成了「本机没有应用」。这里必须把失败讲出来。
     */
    const listRes = await runBrew(brewPath, ["list", "--cask", "--versions"], { signal, timeoutMs: 5 * 60 * 1000 });
    if (listRes.ok) {
      for (const [token, version] of parseBrewCaskVersions(listRes.stdout)) brews.set(token, version);
    } else if (signal && signal.aborted) {
      log("info", "已取消：跳过 Homebrew 已装列表");
    } else {
      warnings.push(
        `Homebrew 列表命令失败（${firstLine(outputText(listRes)) || `exit ${listRes.code}`}）：本次无法判断哪些应用由 Homebrew 管理、也无法判断是否有新版本。可先在终端执行 \`brew list --cask\` 检查 Homebrew 是否正常`
      );
      log("warn", warnings[warnings.length - 1]);
    }
    log("info", `Homebrew 报告 ${brews.size} 个已安装 cask`);

    const outRes = await runBrew(brewPath, ["outdated", "--json=v2", "--cask", "--greedy"], { signal, timeoutMs: 10 * 60 * 1000 });
    /*
     * 用户按「取消」时 runProcess 会 resolve 成 {ok:false, code:null} —— 那是主动取消，
     * 不是 Homebrew 坏了，必须区别对待，否则取消操作会被当成故障报出来。
     */
    if (!outRes.ok && signal && signal.aborted) {
      log("info", "已取消：跳过 Homebrew 更新检查");
    } else if (outRes.ok) {
      for (const [token, version] of parseBrewOutdated(outRes.stdout)) outdated.set(token, version);
      /* 1.5.5：Homebrew 报告了 N 个过时 cask，但其中有些条目读不出目标版本
         （字段形态变化 / 值为 null）。这类条目 parseBrewOutdated 会跳过，
         于是「brew 说有更新，界面却没体现」会变成无人可查的黑洞 —— 必须说出来。 */
      let reported = 0;
      try {
        const meta = JSON.parse(String(outRes.stdout || "").trim() || "{}");
        reported = Array.isArray(meta && meta.casks) ? meta.casks.length : 0;
      } catch { /* 解析失败走下面的 warnings 分支已覆盖 */ }
      if (reported > outdated.size) {
        const msg =
          `Homebrew 报告 ${reported} 个 cask 有新版本，但其中 ${reported - outdated.size} 个读不出目标版本` +
          `（json 字段形态不识别）：这些应用本次不作为可更新列出，可执行 brew update 后再试`;
        warnings.push(msg);
        log("warn", msg);
      }
    } else {
      /* 不用 `outRes.ok || outRes.stdout`：超时被杀时 stdout 可能只有半截内容，
         字符串真值会让「解析出 0 条」伪装成成功，于是漏报更新却不发警告。 */
      warnings.push(`Homebrew 更新检查失败（${firstLine(outputText(outRes)) || `exit ${outRes.code}`}）：本次可能漏报可更新应用`);
      log("warn", warnings[warnings.length - 1]);
    }
    log("info", `其中 ${outdated.size} 个有新版本`);
    return { brewVersion, brews, outdated };
  })();

  /* C. cask 目录：把 .app 反查到 cask token，才能知道官网最新版本。
     抓不到就降级（只显示 Homebrew 自己报告的信息），不中断扫描。 */
  const catalogPhase = (async () => {
    if (!brewPath) return null;
    const list = await fetchCaskCatalog({ log, warnings });
    return list ? parseCaskCatalog(list) : null;
  })();

  let apps, brewResult, catalog;
  try {
    [apps, brewResult, catalog] = await Promise.all([appsPromise, brewPhase, catalogPhase]);
  } finally {
    /* 取消检查放在 Promise.all 之后：三个阶段内部的取消语义各自保留
       （brew 子进程由 signal kill，枚举/竞速照旧跑完当次），与串行版行为一致。 */
  }
  throwIfAborted();
  const { brewVersion, brews, outdated } = brewResult;
  // 1.3.16：分阶段计时（并发后的墙上时钟，含等待），供效果对比与排障
  log("info", `阶段耗时：枚举+brew+目录（并发墙钟）${((Date.now() - phaseT0) / 1000).toFixed(1)}s · ${apps.length} 个 .app · ${brews.size} 个 cask`);

  /* ---------------------------------------------------------------- *
   * 3.5 非 Homebrew 应用：查应用自带的更新源（Sparkle appcast / Electron
   *     app-update.yml）。这一步是 1.3.9 新增的 —— 没有它，`brew list --cask`
   *     为空的机器上所有应用都停在「不可判断」，「可升级到」恒为 `—`。
   *
   *     只查「既不是系统组件、也不是 App Store、也不由 Homebrew 管理」的应用：
   *     前三类要么不由本插件负责，要么已经有更权威的版本来源。
   *     查询结果只用于展示，绝不把非 Homebrew 应用变成「可一键更新」。
   * ---------------------------------------------------------------- */
  let official = new Map();
  if (settings.checkOfficialSources !== false) {
    throwIfAborted();
    const appcastT0 = Date.now();
    const matcher = createCaskMatcher({ byApp: catalog ? catalog.byApp : new Map(), byToken: catalog ? catalog.byToken : new Map(), brews });
    const targets = [];
    for (const app of apps) {
      if (app.system) continue;
      if (app.appStore && settings.includeStoreApps === false) continue;
      const cask = matcher(app);
      if (cask && brews.has(cask.token)) continue; // 已由 Homebrew 管理
      targets.push({ key: app.path, path: app.path });
    }
    if (targets.length) {
      log("info", `正在查询 ${targets.length} 个非 Homebrew 应用的官网更新源…`);
      official = await checkAppUpdateSources(targets, { log, signal: signal || undefined });
      throwIfAborted();
      const newerCount = [...official.values()].length;
      if (newerCount) log("info", `${newerCount} 个应用带可读的官网更新源`);
      log("info", `阶段耗时：官网更新源 ${((Date.now() - appcastT0) / 1000).toFixed(1)}s`);
    }
  } else {
    log("info", "已关闭「查询官网更新源」：非 Homebrew 应用的状态将是「不可判断」");
  }

  /* ---------------------------------------------------------------- *
   * 3.6 App Store 应用：查 mas（Mac App Store CLI）。
   *
   * `mas list` / `mas outdated` **不需要 root**（实测），所以扫描期就能读到
   * 「App Store 应用有没有新版」，不必再一律说「系统负责」。
   *
   * `mas upgrade` 需要 root（mas 7.0 help 原文「Requires root privileges to
   * update apps」，内部调 /usr/bin/sudo）。所以这里**先探测免密 sudo 是否就绪**：
   * 没就绪时该行只能展示（reason="store-needs-sudo"），绝不标成可一键 ——
   * 否则重演「勾得动、点下去必然失败」。
   *
   * 探测命令用 `sudo -n mas upgrade --help`：与执行同一命令形态（因此 sudoers
   * 规则一旦放行 `mas upgrade`，探测与执行一起通过），但 `--help` 无副作用
   * （实测执行后 mas outdated 的结果不变）。
   *
   * mas 不存在 / 读失败都不中断扫描：App Store 应用退回旧的「系统负责」。
   * ---------------------------------------------------------------- */
  let mas = null;
  if (settings.includeStoreApps !== false && settings.useMas !== false) {
    const masPath = findMas();
    if (!masPath) {
      log("info", "未安装 mas：App Store 应用只列出，不比较版本（brew install mas 后可自动更新）");
    } else {
      try {
        const masT0 = Date.now();
        mas = await checkMasUpdates({ masPath, log, signal: signal || undefined });
        if (mas.available) {
          mas.passwordless = await probePasswordlessMas(masPath, { signal: signal || undefined });
          log(
            "info",
            `阶段耗时：mas ${((Date.now() - masT0) / 1000).toFixed(1)}s · ` +
              (mas.passwordless
                ? "免密 sudo 已就绪，App Store 应用可一键更新"
                : "未配置免密 sudo，App Store 应用的新版需在终端手动执行 mas upgrade")
          );
        }
      } catch (err) {
        mas = null;
        log("info", `mas 查询异常（${String((err && err.message) || err)}）：App Store 应用本次不比较版本`);
      }
    }
  } else if (settings.useMas === false) {
    log("info", "已关闭「App Store 自动更新」：App Store 应用只列出，不比较版本");
  }

  /* ---------------------------------------------------------------- *
   * 3.7 pkg 型 cask：探测免密 sudo 是否放行 installer -pkg。
   *
   * 1.5.0 起这类应用不再只能「需手动」：插件可以自己下载 cask 的安装包、
   * 校验 cask 目录里的**官方 sha256**、再 `sudo -n installer -pkg` 安装
   * （与 Homebrew 的 `cask/artifact/pkg.rb` 同一条命令，见 pkg-install.js）。
   *
   * 但仍然取决于免密 sudo：没配好时 installer 必然失败，所以该行仍标「需手动」。
   * 只有「确实存在 pkg 型且有新版」时才探测 —— 否则每次扫描都白问一次 sudo。
   * ---------------------------------------------------------------- */
  let pkgPasswordless = false;
  /* 候选直接从 apps + cask 目录判断（**不能**用 items —— 它要等 buildMacosItems
     才产生，而那个调用又需要本探测的结论）。只要本机有「cask 目录里带 pkg
     artifact」的应用就探测一次；探测本身是 `sudo -n installer -help`，无副作用。 */
  const hasPkgCask = Boolean(
    catalog &&
      apps.some((app) => {
        const cask = createCaskMatcher({ byApp: catalog.byApp, byToken: catalog.byToken, brews })(app);
        return Boolean(cask && cask.needsSudo);
      })
  );
  if (hasPkgCask && !(signal && signal.aborted)) {
    try {
      pkgPasswordless = await probePasswordlessInstaller({ signal: signal || undefined });
      log(
        "info",
        pkgPasswordless
          ? "免密 sudo 已放行 installer -pkg：pkg 型 cask 可一键直装"
          : "未配置免密 sudo：pkg 型 cask 需在终端手动执行 brew install --cask --force"
      );
    } catch {
      pkgPasswordless = false;
    }
  }

  /* ---------------------------------------------------------------- *
   * 4. 合并：已装应用 + Homebrew 管理状态 → 最终列表
   * ---------------------------------------------------------------- */
  const built = buildMacosItems({ apps, brews, outdated, catalog, official, mas, pkgPasswordless, settings });
  const items = built.items;
  for (const w of built.warnings) if (!warnings.includes(w)) warnings.push(w);

  /* ---------------------------------------------------------------- *
   * 4.5 1.3.18：自动清理「孤儿 cask」的 Homebrew 残留记账。
   *
   * 现场：brew list --cask 里还有 thunder 5.80.8.66675，但 /Applications/Thunder.app
   * 早已被删 / 移走，Caskroom 版本目录是空的。这类残留在扫描里已经被摘除出
   * 「可一键更新」（reason="app-missing"），但 Homebrew 自己的记账还挂着，
   * 于是 brew outdated 每次仍报它、用户手动点 brew upgrade 也仍会撞同一句
   * `It seems the App source ... is not there.`。
   *
   * 用 Homebrew 自己的 `brew uninstall --cask <token>` 清（它最清楚要删哪些收据），
   * 而不是直接 rm -rf Caskroom —— 后者会绕过 brew 的元数据一致性检查。
   *
   * **尽力而为**：Homebrew 的 purge 阶段在 `Caskroom` 父目录不可写时会走
   * `sudo -E /bin/rm`（installer.rb 的 gain_permissions_remove），后台进程没有
   * 终端给 sudo 输密码，命令可能返回 127 / Operation not permitted。本机的
   * DSH 文件沙箱也会拦掉对 /opt/homebrew 的写操作，但**宿主进程不受该沙箱**
   * （1.3.16 实测 brew upgrade 即由宿主进程发起）。所以这条路径在生产环境可用、
   * 在开发沙箱里不可验证，必须容许失败。
   *
   * 失败只写一条 info 日志，不进 warnings（界面红色横幅只留给真故障）、不抛错、
   * 不阻断扫描；列表判定已在第 4 步完成，不依赖清理结果。清理成功的行记
   * cleanedResidual:true 供界面提示，失败则界面给出可复制的
   * `brew uninstall --cask <token>` 作为兜底指引。
   * ---------------------------------------------------------------- */
  const orphans = items.filter(
    (i) => i.reason === "app-missing" && String(i.id || "").startsWith("brew:") && i.missingPaths && i.missingPaths.length
  );
  if (brewPath && orphans.length && !(signal && signal.aborted)) {
    for (const it of orphans) {
      if (signal && signal.aborted) break;
      const token = String(it.id).replace(/^brew:/, "");
      log("info", `检测到 Homebrew 残留记账（应用已不在磁盘）：${token}，尝试清理…`);
      try {
        const res = await runBrew(brewPath, ["uninstall", "--cask", token], { signal, timeoutMs: 60000 });
        if (res.ok) {
          it.cleanedResidual = true;
          log("success", `已清理 Homebrew 残留记账：${token}（下次扫描将不再列出）`);
        } else {
          const why = brewErrorLine(res) || `退出码 ${res.code}`;
          log("info", `${token} 残留记账清理未成功（${why}）；不影响本次扫描结果，可在终端执行 brew uninstall --cask ${token} 手动清理`);
        }
      } catch (e) {
        log("info", `${token} 残留记账清理异常（${String((e && e.message) || e)}）；不影响本次扫描结果`);
      }
    }
  }

  const stats = {
    total: items.length,
    upgradable: items.filter((i) => i.hasUpdate).length,
    /* 「官网有新版但本插件升不了」单独计数：以前它被混进 unsupported，
       界面上只看到「0 个可更新」，实际上有十几个应用早就该升了。 */
    manual: items.filter((i) => !i.hasUpdate && i.latestNewer).length,
    unsupported: items.filter((i) => !i.updateSupported).length,
  };
  log(
    "success",
    `扫描完成：${stats.total} 个应用，${stats.upgradable} 个可一键更新` +
      (stats.manual ? `，${stats.manual} 个官网有新版需手动升级` : "")
  );

  /*
   * 这里只是**按设计**如实说明「App Store 应用不由本插件升级」，不是故障。
   * 它以前被 push 进 warnings，而新界面把 warnings 渲染成红色告警横幅 ——
   * 于是每次正常扫描都会永久挂一条红条，把真正的故障（brew 失败 / 目录抓不到）
   * 稀释成噪音。日常说明走 info 日志，warnings 只留「本次判断依据失效」。
   */
  if (settings.includeStoreApps) {
    log("info", "App Store 应用只列出、不由本插件更新（由 App Store 自己负责升级）");
  }

  /* 1.4.2：把 cask 目录缓存的来源/新鲜度一并带出。版本判断依据的是这份缓存，
     用户必须能看见它有多旧、来自哪个源 —— 否则「目录里有新版、brew 却说已是最新」
     这种两源错位的现场完全无法自查。 */
  let catalogMeta = null;
  try {
    catalogMeta = await readCatalogCacheMeta(catalogCachePath());
  } catch {
    /* 读不到元数据不影响本次扫描结果 */
  }

  return {
    env,
    engine: { id: ENGINE_BREW, available: Boolean(brewPath), version: brewVersion, path: brewPath || "" },
    scannedAt: Date.now(),
    startedAt,
    stats,
    items,
    warnings,
    catalogMeta,
  };
}

/**
 * 按 cask token 读出磁盘上那个 `.app` 的真实版本。
 *
 * 为什么不直接用 `brew list --cask --versions`：那是 Homebrew **记录的**版本，
 * 不是磁盘上的事实。`brew install --cask --force` 的流程是
 * 「下载 → 移除旧 app → 搬入新 app」，如果中途被打断（超时、断网、用户取消），
 * brew 有可能已经把 cask 记成新版本，而 `/Applications` 里还是旧 app ——
 * 只看 brew list 就会把失败报成成功。这里用 cask 声明的 `.app` 名去磁盘上找，
 * 读 Info.plist 的 CFBundleShortVersionString 作为第二重证据。
 *
 * @returns {Promise<string>} 版本串；找不到返回 ""
 */
/**
 * 这个 cask 是否用 `.pkg` 安装器（即需要 sudo / 管理员密码）。
 *
 * 为什么重要：`brew install --cask <token>` 对 pkg 型 cask 会调用
 * `/usr/bin/sudo ... installer -pkg`，而后台进程**没有终端**，sudo 无法读密码，必然失败：
 *   sudo: a terminal is required to read the password
 * 实测本机 AweSun / UURemote 就是这种，报错还被过程行盖住，看起来像「装了一半」。
 * 与其让它跑到一半才失败，不如提前识别并明确告诉用户「这类得你自己在终端跑」。
 *
 * @returns {Promise<boolean|null>} true=需要 sudo，false=不需要，null=探测失败
 */
/** brew info --cask --json=v2 的进程内缓存：一次更新流程里同一个 cask 可能被问 3 次
    （是否需 sudo、下载源是否可达、装完后读磁盘版本），每次都重启 brew 是浪费。 */
const caskInfoCache = new Map();

/**
 * 读一个 cask 的元信息（带缓存）。
 * @returns {Promise<object|null>} cask 的 json 对象；失败为 null
 */
async function loadCaskInfo(token, brewPath, opts = {}) {
  const brew = brewPath || findBrew();
  if (!brew || !token) return null;
  if (caskInfoCache.has(token)) return caskInfoCache.get(token);
  const info = await runProcess(brew, ["info", "--cask", "--json=v2", token], {
    timeoutMs: 60000,
    signal: opts.signal,
  });
  if (!info.ok) {
    caskInfoCache.set(token, null);
    return null;
  }
  try {
    const json = JSON.parse(info.stdout);
    const cask = Array.isArray(json && json.casks) ? json.casks[0] : null;
    caskInfoCache.set(token, cask || null);
    return cask || null;
  } catch {
    caskInfoCache.set(token, null);
    return null;
  }
}

/** 清缓存：更新结束后要重新读，不能沿用「装之前」的版本信息。 */
export function clearCaskInfoCache() {
  caskInfoCache.clear();
}

export async function caskNeedsSudo(token, brewPath, opts = {}) {
  const cask = await loadCaskInfo(token, brewPath, opts);
  if (!cask) return null;
  for (const art of cask.artifacts || []) {
    if (!art || typeof art !== "object") continue;
    // artifacts 里出现 pkg / pkgutil 就说明要走 installer，需要 root
    if (art.pkg || art.pkgutil || art.installer) return true;
  }
  return false;
}

/**
 * 探测「这个 cask 的安装包能不能下得到」。
 *
 * 为什么需要：Homebrew 的 cask 把下载地址写死在 `url:` 字段里，经常直接指向
 * github.com（本机实测 balenaetcher：
 *   url: https://github.com/balena-io/etcher/releases/download/v2.1.9/…dmg
 *   而官网 etcher.balena.io 只是壳，它的下载按钮也是去问 GitHub API）。
 * 当 github.com 在本地网络不可达时，`brew install --cask --force` 会卡在
 * 「解析下载地址」这一步，最长要等 2 小时才超时，用户全程看不到任何进展。
 *
 * 这里在**动手之前**先 HEAD 一下下载地址的主机：不通就立刻返回原因，
 * 让用户知道「是网络到不了 GitHub，不是插件坏了」，而不是陪跑两小时。
 *
 * @returns {Promise<{ok:boolean, host:string, why:string}>}
 */
export async function probeCaskDownloadUrl(token, brewPath, opts = {}) {
  const cask = await loadCaskInfo(token, brewPath, opts);
  if (!cask) return { ok: true, host: "", why: "" }; // 读不到 cask 就不拦，交给 brew 自己报错
  // cask 的 url 可能是数组（多架构），取第一个 http(s) 的
  const rawUrls = Array.isArray(cask.url) ? cask.url : [cask.url];
  const url = rawUrls.filter((u) => typeof u === "string" && /^https?:\/\//i.test(u))[0] || "";
  if (!url) return { ok: true, host: "", why: "" };

  let host = "";
  try {
    host = new URL(url).host;
  } catch {
    return { ok: true, host: "", why: "" };
  }

  /* 只探「已知容易不可达」的主机，其它一律放过：
     github.com 在国内经常超时；objects.githubusercontent.com 通常可用
     （真正的大文件走它）。逐次探测成本低（并发 + 短超时），
     但没必要对所有 CDN 都打一遍 HEAD —— 那会给每次更新加无谓延迟。 */
  const NEEDS_PROBE = /^(github\.com|api\.github\.com|codeload\.github\.com)$/i;
  if (!NEEDS_PROBE.test(host)) return { ok: true, host, why: "" };

  /* 关键教训：**HEAD 不足以判断**。本机实测 github.com 首页 HEAD 返回 200/302 只用 1 秒，
     但同一个 URL 跟随重定向真正下载时，30 秒收到 0 字节 —— Releases 的大文件走的是
     `objects.githubusercontent.com`，那条链路可能完全不通。
     所以这里必须「真实跟随重定向下载一小段」：`-r 0-1048576` 取首 1MB，
     能量出速度就说明链路可用；0 字节/超时才算不可达。 */
  const timeoutS = opts.timeoutS || 10;
  const res = await runProcess(
    "/usr/bin/curl",
    [
      "-sSL",
      "--max-time", String(timeoutS),
      "-r", "0-1048576",           // 只要首 1MB，不下载整个安装包
      "-o", "/dev/null",
      "-w", "%{http_code} %{size_download} %{speed_download}",
      url,
    ],
    { timeoutMs: (timeoutS + 10) * 1000, signal: opts.signal }
  );
  const parts = String(res.stdout || "").trim().split(/\s+/);
  const code = parts[0] || "";
  const bytes = Number(parts[1] || 0);
  const speed = Number(parts[2] || 0);
  // 拿到至少 64KB 且速度 > 10KB/s，才算这条链路真的能用
  if (res.ok && /^[23]/.test(code) && bytes >= 65536 && speed >= 10240) {
    return { ok: true, host, why: "" };
  }

  /* 区分两种失败，因为用户的下一步不同：
     - 服务器已经响应（2xx/206）但只拿到很少字节 → 纯粹太慢，配代理/换网络能解决；
     - 完全没有响应（000/超时）→ 链路不通。 */
  const responded = /^[23]/.test(code);
  const why = responded
    ? `安装包托管在 ${host}，链路能通但**速度极慢**（${timeoutS} 秒只下到 ${Math.round(bytes / 1024)} KB，` +
      `${Math.round(speed / 1024)} KB/s）。按当前速度下载完需要很久，` +
      `建议给 ${host} 配代理，或改从官网手动下载。`
    : `安装包托管在 ${host}，当前网络**完全访问不到**（${res.timedOut ? "超时" : code || "连接失败"}）。` +
      `这不是插件故障；给 ${host} 配代理后再试，或改从官网手动下载。`;
  return { ok: false, host, why };
}

/**
 * 读一个已知 `.app` 路径的磁盘版本（pkg 直装后的复核用）。
 *
 * 与 readBundleVersionByToken 的区别：那个要先问 cask 声明了哪个 .app 再去标准
 * 目录找；这里调用方**已经知道**确切路径（扫描时的 installLocation），直接读。
 *
 * @param {string} appPath
 * @param {{signal?:AbortSignal}} [opts]
 * @returns {Promise<string>} 版本串；读不到返回 ""
 */
export async function readAppBundleVersion(appPath, opts = {}) {
  if (!appPath || !existsSync(appPath)) return "";
  const res = await runProcess(
    "/usr/bin/plutil",
    ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", join(appPath, "Contents", "Info.plist")],
    { timeoutMs: 15000, signal: opts.signal }
  );
  const v = res.ok ? String(res.stdout || "").trim() : "";
  return looksLikeVersion(v) ? v : "";
}

export async function readBundleVersionByToken(token, brewPath, opts = {}) {
  const brew = brewPath || findBrew();
  if (!brew || !token) return "";
  const appPath = await findCaskAppPath(token, brewPath, opts);
  if (!appPath) return "";
  const res = await runProcess(
    "/usr/bin/plutil",
    ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", join(appPath, "Contents", "Info.plist")],
    { timeoutMs: 15000, signal: opts.signal }
  );
  const v = res.ok ? res.stdout.trim() : "";
  return looksLikeVersion(v) ? v : "";
}

/**
 * 读磁盘 `CFBundleVersion`（构建号）—— 1.5.3 新增，供纯构建号型 cask 复核用。
 *
 * 为什么需要：`android-file-transfer` 的 cask version 是 `5071136`，磁盘的
 * `CFBundleShortVersionString` 只有 `1.0.12`（与构建号毫无关系），但
 * `CFBundleVersion` 是 `1.0.507.1136` —— **构建号就藏在里面**。想在不撒谎的
 * 前提下确认「装到位了」，这是唯一可用的磁盘证据。
 *
 * @returns {Promise<string>} 构建号串；读不到返回 ""
 */
export async function readBundleBuildByToken(token, brewPath, opts = {}) {
  const appPath = await findCaskAppPath(token, brewPath, opts);
  if (!appPath) return "";
  const res = await runProcess(
    "/usr/bin/plutil",
    ["-extract", "CFBundleVersion", "raw", "-o", "-", join(appPath, "Contents", "Info.plist")],
    { timeoutMs: 15000, signal: opts.signal }
  );
  return res.ok ? String(res.stdout || "").trim() : "";
}

/**
 * 按 cask token 找到它声明的那个 `.app` 在标准应用目录里的真实路径。
 *
 * `readBundleVersionByToken` 与 `readBundleBuildByToken` 都要先定位同一个 .app，
 * 抽出来避免两次重复解析 artifacts（也避免两处规则日后漂移）。
 *
 * @returns {Promise<string>} 绝对路径；找不到返回 ""
 */
export async function findCaskAppPath(token, brewPath, opts = {}) {
  const brew = brewPath || findBrew();
  if (!brew || !token) return "";
  // 先问 cask 自己声明了哪个 .app（--json=v2 的 artifacts 里），再按名字在标准目录里找。
  const cask = await loadCaskInfo(token, brewPath, opts);
  if (!cask) return "";
  const appNames = [];
  for (const art of (cask && cask.artifacts) || []) {
    if (!art || typeof art !== "object") continue;
    for (const raw of Array.isArray(art.app) ? art.app : []) {
      const base = String(raw).split("/").pop();
      if (base && /\.app$/i.test(base)) appNames.push(base);
    }
  }
  for (const name of appNames) {
    for (const dir of applicationDirs()) {
      const appPath = join(dir, name);
      if (existsSync(appPath)) return appPath;
    }
  }
  return "";
}

/**
 * 探测「免密 sudo 是否已放行 mas upgrade」。
 *
 * 为什么需要：`mas upgrade` 需要 root，而后台进程没有终端、sudo 读不到密码。
 * 在**扫描期**就把这件事查清，才能决定该行是「可一键」还是「需手动」——
 * 否则用户会勾一个必然失败的更新。
 *
 * 为什么用 `sudo -n mas upgrade --help`：
 *   - `-n`（non-interactive）让 sudo 在需要密码时**立刻失败**，不挂起等输入；
 *   - 命令形态与真正执行时一致（都是 `sudo … mas upgrade …`），所以 sudoers
 *     一旦放行，探测与执行一起通过 —— 不存在「探测过了、执行却要密码」的错位；
 *   - `--help` 无副作用：实测执行后 `mas outdated` 的结果不变，不会触发下载。
 *
 * 只在 `mas outdated` 确实报了新版时才有必要探测（没有新版可升时不必打扰 sudo）。
 * 探测失败/异常一律返回 false —— 宁可标成「需手动」，也不给出必然失败的按钮。
 *
 * @param {string} masPath
 * @param {{signal?:AbortSignal}} [opts]
 * @returns {Promise<boolean>}
 */
export async function probePasswordlessMas(masPath, opts = {}) {
  if (!masPath) return false;
  try {
    const res = await runProcess("/usr/bin/sudo", ["-n", masPath, "upgrade", "--help"], {
      timeoutMs: 20000,
      signal: opts.signal,
    });
    if (!res.ok) return false;
    /* 双重确认：万一 sudoers 只放行了别的子命令、或 mas 自己拒绝，
       也不能把它当成「免密可用」。 */
    const text = `${res.stdout || ""}\n${res.stderr || ""}`;
    if (/a password is required|not allowed to run sudo|is not in the sudoers file/i.test(text)) return false;
    return true;
  } catch {
    return false;
  }
}

async function runMacosUpdates({ ids, settings, log, onProgress, signal, env, plan = [] }) {
  const brewPath = findBrew();
  const results = [];
  const queue = [...new Set((ids || []).filter(Boolean))];

  /* 「非 Homebrew 管理但 cask 目录里有它」的应用：id → cask token。
     这类应用的 id 形如 macapp:<bundleId>，不能直接交给 brew；但用
     `brew install --cask --force <token>` 可以接管现有 .app 并升到 cask 版本。
     数据来源是引擎扫描时写进 item 的 adoptToken（macos.js 产出），
     这里从 plan 里取 —— plan 是界面那份已扫好的列表，正好带着它。 */
  const forceInstall = new Map();
  for (const it of Array.isArray(plan) ? plan : []) {
    if (!it || !it.id) continue;
    if (String(it.id).startsWith("brew:")) continue;
    /* 判据只能是 adoptToken —— 它由 macos.js 的 canAdopt 决定（cask 存在且版本更新）。
       绝不能再加上 latestNewer：那个字段表示「应用自带更新源查到的版本」，
       而 cask 能接管的应用根本不会去查 appcast（managed=false 但 cask 命中时
       走的是 cask 目录这条线），于是 latestNewer 恒为 false。
       实测后果：界面显示「13 个可更新」，点「全部更新」却 13 个全报
       「cask 目录里没有它」—— 勾得动、必然失败，比不显示更糟。 */
    if (it.adoptToken) forceInstall.set(String(it.id), String(it.adoptToken));
  }

  /* 1.5.0：App Store 应用走 mas（不是 brew）。id → adamID。
     这类行不能进 tokenOf / fetchable —— 它们没有 cask token，混进 brew 的
     预检与预下载阶段只会被当成「无对应 cask」跳过。 */
  const masTargets = new Map();
  for (const it of Array.isArray(plan) ? plan : []) {
    if (!it || !it.id || !it.masAdamId) continue;
    masTargets.set(String(it.id), String(it.masAdamId));
  }
  const masPath = masTargets.size ? findMas() : null;
  if (masTargets.size && !masPath) {
    log("warn", `有 ${masTargets.size} 个 App Store 应用待更新，但未找到 mas；这些项将失败`);
  }

  /* 安装前的版本表：复核时要靠它判断「磁盘到底升上去了没有」。
     必须在这里**自己**建一份 —— planById 是 runUpdates 里 Windows 分支的局部变量，
     在 runMacosUpdates 作用域里不可见（直接引用会在复核那一刻抛
     "planById is not defined"，把已成功的更新写成失败）。 */
  const planById = new Map(
    (Array.isArray(plan) ? plan : [])
      .map((item) => [String((item && item.id) || "").toLowerCase(), item])
      .filter(([key]) => key)
  );

  /* 1.5.6：这里以前是 `onProgress({running,total,done,current,results,error,startedAt})`——
     一个 phase / percent 都不带。而 state.update 在 startUpdate 里初始化成
     phase="prepare" / percent=0，此后再没人覆盖它，于是界面在整个 brew fetch
     阶段（实测 11 分钟、搬到第 10 个包）一直显示「0/12 正在准备… 0%」。
     现在接上两平台共用的上报器，phase/percent 由真实进度算出。 */
  const progress = createProgressReporter({ ids: queue, onProgress });
  const { emitProgress, finishItemDownload, beginInstall, finishInstall } = progress;
  progress.emitProgress({ current: null, results: [], error: null, phase: "prepare", bytesLoaded: 0, bytesTotal: 0, speedBps: 0 });
  log("info", `开始更新 ${queue.length} 个应用（${describeEnvironment(env)}，引擎：Homebrew）`);

  if (!brewPath) {
    /* 1.5.0：App Store 应用不依赖 Homebrew，brew 缺席时仍要能跑。 */
    const brewOnly = queue.filter((id) => !masTargets.has(String(id)));
    for (const id of brewOnly) {
      results.push({ id, ok: false, error: "未找到 Homebrew，无法更新；请先安装 Homebrew" });
      log("error", `${id} 更新失败：未找到 Homebrew`);
    }
    if (!brewOnly.length) log("info", "未找到 Homebrew，但本次只涉及 App Store 应用（走 mas），继续");
  }

  /* ---------------------------------------------------------------- *
   * 1.3.16：macOS 也走「先并发预下载、再串行安装」——与 Windows 侧
   * 1.3.15 的 DOWNLOAD_CONCURRENCY 同构。原来 3 个应用串行 brew upgrade，
   * 每个 = 下载 + 安装，总时长 = Σ(下载+安装)；实测 320s 里 99% 是下载
   * （google-chrome 169s / tencent-meeting 65s / wechat 86s）。
   * 预下载用 `brew fetch --cask`（落 brew 自己的下载缓存，按内容哈希命名），
   * 之后串行的 brew upgrade/install 命中缓存、只剩安装与复核。
   * 预检（probe/sudo）同时并发化：原来逐个串行，github 托管的每个白等 10s。
   * ---------------------------------------------------------------- */

  /* 1.5.0：pkg 型 cask 直装（自己下载 + 校验 sha256 + sudo -n installer -pkg）。
     这类行**不能**进 tokenOf / fetchable —— brew 的预检会把它们塞进 skipSudo
     然后跳过，而直装走的是完全不同的路径。id → token。 */
  const pkgTargets = new Map();
  for (const it of Array.isArray(plan) ? plan : []) {
    if (!it || !it.id || !it.pkgToken) continue;
    pkgTargets.set(String(it.id), String(it.pkgToken));
  }
  if (pkgTargets.size) {
    log("info", `${pkgTargets.size} 个 pkg 型应用走直装路径（下载 → 校验 sha256 → sudo -n installer -pkg）`);
  }

  /* 循环内逐项判断出的 token 先在这里统一解析（rawId → token），
     预检/预下载都按 token 进行；无 token 的项保留原「跳过并如实报错」语义。 */
  const tokenOf = new Map(); // rawId → token（"" 表示无对应 cask）
  for (const rawId of queue) {
    if (masTargets.has(String(rawId))) continue; // App Store 应用不参与 brew 预检/预下载
    if (pkgTargets.has(String(rawId))) continue; // pkg 直装的应用同样不参与
    const isBrew = String(rawId).startsWith("brew:");
    const adopt = isBrew ? "" : forceInstall.get(String(rawId)) || "";
    tokenOf.set(rawId, isBrew ? String(rawId).replace(/^brew:/, "") : adopt);
  }
  const fetchable = [...new Set([...tokenOf.values()].filter(Boolean))];

  /* 预检并发（probe + sudo）：失败项记进 skipProbe / skipSudo，
     循环体遇到时按原有语义提前跳过并给出相同文案。caskInfoCache 在并发
     loadCaskInfo 下天然合并（同一个 token 只发一次 brew info）。
     演练模式与旧实现一致：不做 probe/sudo 预检 —— 下载本身就是演练的目的，
     pkg 型 cask 也能 fetch（只有安装才需要 sudo）。 */
  const skipProbe = new Map(); // token → why（不可达/极慢）
  const skipSudo = new Set(); // token（pkg 型，需要终端 sudo）
  if (!settings.dryRun && fetchable.length && !signal.aborted) {
    const preT0 = Date.now();
    let cursor = 0;
    const preCheckWorker = async () => {
      while (cursor < fetchable.length) {
        if (signal.aborted) return;
        const token = fetchable[cursor];
        cursor += 1;
        try {
          const probe = await probeCaskDownloadUrl(token, brewPath, { signal });
          if (!probe.ok) {
            skipProbe.set(token, probe.why);
            return;
          }
          const needsSudo = await caskNeedsSudo(token, brewPath, { signal });
          if (needsSudo) skipSudo.add(token);
        } catch {
          /* 预检自身异常不预判失败：交给串行安装循环按原语义处理 */
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, fetchable.length) }, preCheckWorker));
    log(
      "info",
      `预检完成（并发）：${fetchable.length} 个 token，${skipSudo.size} 个需 sudo 跳过、${skipProbe.size} 个下载源不可用（${((Date.now() - preT0) / 1000).toFixed(1)}s）`
    );
  }

  /* 并发预下载（brew fetch）：只对「预检通过且非 sudo」的 token 做。
     dryRun 模式同样复用这一阶段 —— 它的语义本来就是「只下载不安装」。 */
  const fetched = new Set(); // 预下载成功的 token
  const fetchFailed = new Map(); // token → 失败原因（循环里如实透出）
  const downloadables = fetchable.filter((t) => !skipProbe.has(t) && !skipSudo.has(t));
  if (downloadables.length && !signal.aborted) {
    const dlT0 = Date.now();
    let cursor = 0;
    let dlDone = 0;
    /* 反查表：token → 队列里的 rawId（上报器按 id 记进度，按 token 找文件）。
       一个 cask 可能对应多个 .app（id 带 #bundle 后缀），逐条都要对上，
       否则那些条目永远停在 0%，总进度又差一截。 */
    const rawIdsOfToken = new Map();
    for (const rawId of queue) {
      const tk = tokenOf.get(rawId);
      if (!tk || !downloadables.includes(tk)) continue;
      if (!rawIdsOfToken.has(tk)) rawIdsOfToken.set(tk, []);
      rawIdsOfToken.get(tk).push(String(rawId));
    }
    const reportBytesFor = (token, loaded, total) => {
      for (const rawId of rawIdsOfToken.get(token) || []) reportItemBytes(rawId, loaded, total);
    };

    const fetchWorker = async () => {
      while (cursor < downloadables.length) {
        if (signal.aborted) return;
        const token = downloadables[cursor];
        cursor += 1;
        let pollTimer = null;
        try {
          log("info", `预下载安装包：${token}`);
          /* 过程行同样接进日志（去重）：预下载阶段是更新里最长的一段，
             可见性与安装阶段同等重要。 */
          const seenLines = new Set();
          const emitFetchLine = (text) => {
            for (const rawLine of String(text).split(/[\r\n]+/)) {
              const line = rawLine.trim();
              if (!line) continue;
              if (!/^(==>|->|🍺|✔|Warning:|Error:|Error$|Fetching|Downloading|Installing|Moving|Removing|Backing up|Cask|Succeeded|Failed)/.test(line)) continue;
              if (seenLines.has(line)) continue;
              seenLines.add(line);
              try { log("info", `${token}：${line}`); } catch { /* 回调异常不影响主流程 */ }
            }
          };
          /* 1.5.6：brew fetch 不报字节，但它把数据写进一个已知路径的缓存文件
             （`brew --cache --cask <token>` 给出，下载中是 `<hash>--<name>.incomplete`）。
             起一个 1 秒轮询读文件大小，就能把真实字节进度喂给进度条 ——
             这一段实测占总时长的八成以上，不报就等于整条进度条不动。
             总长度用一次 HEAD 取 Content-Length；取不到就不推进百分比
             （上报器里 total<=0 时不猜），但字节数照报。 */
          const cachePath = await resolveCaskCachePath(brewPath, token, { signal });
          const totalBytes = cachePath ? await headContentLength(token, brewPath, { signal }) : 0;
          if (cachePath) {
            pollTimer = setInterval(() => {
              if (signal.aborted) return;
              caskCacheBytes(cachePath).then((loaded) => {
                if (loaded > 0) reportBytesFor(token, loaded, totalBytes);
              }).catch(() => { /* 轮询失败不影响下载本身 */ });
            }, 1000);
            if (typeof pollTimer.unref === "function") pollTimer.unref();
          }
          const res = await runBrew(brewPath, ["fetch", "--cask", token], { signal, timeoutMs: 60 * 60 * 1000, onData: emitFetchLine });
          if (signal.aborted || res.timedOut) {
            if (!signal.aborted) fetchFailed.set(token, "brew fetch 超时");
          } else if (res.ok) {
            fetched.add(token);
          } else {
            fetchFailed.set(token, humanizeBrewError(brewErrorLine(res)) || `brew fetch 退出码 ${res.code}`);
          }
        } catch (e) {
          fetchFailed.set(token, String((e && e.message) || e));
        } finally {
          if (pollTimer) clearInterval(pollTimer);
        }
        /* 这一段下载结束（无论成败）：把该项下载权重走满并移出在飞集合，
           否则失败项会让总进度永远差一截。 */
        for (const rawId of rawIdsOfToken.get(token) || []) finishItemDownload(rawId);
        dlDone += 1;
        emitProgress({ phase: "download", current: token });
      }
    };
    log("info", `并发预下载 ${downloadables.length} 个安装包（并发度 ${Math.min(DOWNLOAD_CONCURRENCY, downloadables.length)}）`);
    await Promise.all(Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, downloadables.length) }, fetchWorker));
    log(
      "info",
      `预下载阶段结束：成功 ${fetched.size}/${dlDone}${settings.dryRun ? "（演练模式：到此为止，不进入安装阶段）" : ""}（${((Date.now() - dlT0) / 1000).toFixed(1)}s）`
    );
  }

  let index = 0;
  for (const rawId of queue) {
    if (signal.aborted) {
      results.push({ id: rawId, ok: false, error: "已取消" });
      log("warn", `已取消：${rawId}`);
      break;
    }
    /* 1.5.0：App Store 应用走 mas，不进 brew 的任何分支。 */
    if (masTargets.has(String(rawId))) {
      index += 1;
      const adamID = masTargets.get(String(rawId));
      const planItem = planById.get(String(rawId)) || {};
      const before = String(planItem.version || "");
      const target = String(planItem.available || "");
      beginInstall(String(rawId));
      emitProgress({ phase: "install", current: `mas:${adamID}`, installIndex: index, results, bytesLoaded: 0, bytesTotal: 0, speedBps: 0 });
      log("info", `（${index}/${queue.length}）开始处理 App Store 应用 ${planItem.name || adamID}（mas ${adamID}）`);
      const startedAt = Date.now();
      const entry = { id: rawId, ok: false, error: null, installer: null, note: null, verified: null, durationMs: 0, noOp: false, unverifiable: false };
      try {
        if (settings.dryRun) {
          /* 演练模式对 mas 没有意义（mas 自己负责下载与安装，没有「只下载不安装」的开关）。
             如实说明，而不是假装演练成功。 */
          entry.error = "演练模式：mas upgrade 会直接下载并安装，无法只下载不安装；请关闭演练模式后重试";
          log("warn", `${adamID}：${entry.error}`);
        } else if (!masPath) {
          entry.error = "未找到 mas，无法更新 App Store 应用；请先执行 brew install mas";
          log("error", `${adamID} 更新失败：${entry.error}`);
        } else {
          const up = await runMasUpgrade({ masPath, adamID, signal });
          if (up.ok) {
            entry.ok = true;
            /* 复核：读 mas 记录的版本。mas 的升级是 App Store 自己的流程，
               安装完成后应用可能还没被替换完（App Store 的收尾是异步的），
               所以读不到新版本时标「未复核」而不是判失败。 */
            const listRes = await runProcess(masPath, ["list", "--json"], { timeoutMs: 120000, signal });
            const now = listRes.ok ? (parseMasList(listRes.stdout).get(String(planItem.bundleId || "")) || {}).version || "" : "";
            if (now && target && looksLikeVersion(now) && looksLikeVersion(target) && !isNewer(target, now)) {
              entry.verified = now;
              log("success", `${planItem.name || adamID} 更新完成，已复核到版本 ${now}`);
            } else if (now && before && now !== before) {
              entry.verified = now;
              log("success", `${planItem.name || adamID} 更新完成，版本 ${before} → ${now}`);
            } else {
              entry.unverifiable = true;
              entry.note = `已执行 mas upgrade${now ? `，mas 记录版本 ${now}` : ""}；未能确认升到 ${target || "新版"}，App Store 的收尾可能尚未完成`;
              log("warn", `${planItem.name || adamID} ${entry.note}`);
            }
          } else {
            entry.error = humanizeMasError(up, adamID);
            log("error", `${planItem.name || adamID} 更新失败：${entry.error}`);
          }
        }
      } catch (err) {
        entry.ok = false;
        entry.error = String((err && err.message) || err);
        log("error", `${adamID} 更新异常：${entry.error}`);
      }
      entry.durationMs = Date.now() - startedAt;
      results.push(entry);
      finishInstall(String(rawId));
      emitProgress({ phase: "install", current: null, installIndex: index, results });
      continue;
    }
    /* 1.5.0：pkg 型 cask 直装。与 mas 同理，不进 brew 的任何分支。 */
    if (pkgTargets.has(String(rawId))) {
      index += 1;
      const token = pkgTargets.get(String(rawId));
      const planItem = planById.get(String(rawId)) || {};
      const before = String(planItem.version || "");
      const target = String(planItem.available || "");
      beginInstall(String(rawId));
      emitProgress({ phase: "install", current: `pkg:${token}`, installIndex: index, results, bytesLoaded: 0, bytesTotal: 0, speedBps: 0 });
      log("info", `（${index}/${queue.length}）开始直装 pkg 型应用 ${token}`);
      const startedAt = Date.now();
      const entry = { id: rawId, ok: false, error: null, installer: null, note: null, verified: null, durationMs: 0, noOp: false, unverifiable: false };
      let workDir = "";
      let mountPoint = "";
      try {
        if (settings.dryRun) {
          entry.ok = true;
          entry.dryRun = true;
          entry.note = "演练模式：已跳过 pkg 下载与安装（pkg 安装需要管理员权限）";
          log("warn", `${token}：${entry.note}`);
        } else if (!brewPath) {
          entry.error = "未找到 Homebrew，无法读取该 cask 的下载地址与校验值";
          log("error", `${token} 直装失败：${entry.error}`);
        } else {
          /* 1) 读 cask 元信息：url / sha256 / pkg 名 / postflight 要关的进程。 */
          const cask = await loadCaskInfo(token, brewPath, { signal });
          const rawUrls = cask && Array.isArray(cask.url) ? cask.url : cask ? [cask.url] : [];
          const url = rawUrls.filter((u) => typeof u === "string" && /^https?:\/\//i.test(u))[0] || "";
          const expectSha = cask && typeof cask.sha256 === "string" ? cask.sha256.trim().toLowerCase() : "";
          const pkgName = pkgNameFromArtifacts((cask && cask.artifacts) || []);
          if (!url || !expectSha || !pkgName) {
            entry.error = `cask 元信息不完整（url=${url ? "有" : "无"}、sha256=${expectSha ? "有" : "无"}、pkg=${pkgName || "无"}），拒绝安装`;
            log("error", `${token} 直装失败：${entry.error}`);
          } else {
            workDir = await mkdtemp(join(tmpdir(), "dsh-app-updater-pkg-"));
            /* 2) 下载。 */
            const isDmg = /\.dmg$/i.test(url);
            const file = join(workDir, isDmg ? "installer.dmg" : "installer.pkg");
            log("info", `${token}：下载 ${url}`);
            const dl = await downloadTo(url, file, { signal });
            if (!dl.ok) {
              entry.error = dl.why;
              log("error", `${token} 直装失败：${dl.why}`);
            } else {
              /* 3) 校验 sha256 —— cask 目录里的官方值，不一致就拒绝安装。 */
              const gotSha = await sha256OfFile(file, { signal });
              if (gotSha !== expectSha) {
                entry.error = `安装包校验失败：期望 ${expectSha.slice(0, 12)}…，实际 ${(gotSha || "读不到").slice(0, 12)}…；已拒绝安装`;
                log("error", `${token} 直装失败：${entry.error}`);
              } else {
                log("info", `${token}：sha256 校验通过（${expectSha.slice(0, 12)}…）`);
                /* 4) 定位 pkg：URL 直接是 .pkg 就用它；否则在 dmg 里找。 */
                let pkgPath = isDmg ? "" : file;
                if (isDmg) {
                  const m = await mountDmg(file, { signal });
                  if (!m.ok) {
                    entry.error = m.why;
                    log("error", `${token} 直装失败：${m.why}`);
                  } else {
                    mountPoint = m.mountPoint;
                    pkgPath = await findPkgIn(mountPoint, pkgName);
                    if (!pkgPath) {
                      entry.error = `dmg 内找不到 ${pkgName}`;
                      log("error", `${token} 直装失败：${entry.error}`);
                    }
                  }
                }
                if (pkgPath) {
                  /* 5) 备份现有 .app（installer 失败时可回退）。 */
                  const appPath = String(planItem.installLocation || "");
                  const backups = appPath ? await backupApps([appPath], workDir) : [];
                  if (backups.length) log("info", `${token}：已备份现有应用到临时目录`);
                  /* 6) 安装。 */
                  log("info", `${token}：执行 sudo -n installer -pkg ${pkgName} -target /`);
                  const up = await runInstallerPkg(pkgPath, { signal });
                  if (up.ok) {
                    entry.ok = true;
                    /* 7) postflight：pkg 的 postinstall 会自己拉起应用，装完关掉它
                       （与 Homebrew 的 postflight_steps 同语义）。 */
                    const names = postflightTerminateNames((cask && cask.artifacts) || []);
                    if (names.length) {
                      await terminateProcesses(names, { signal });
                      log("info", `${token}：已关闭安装脚本自动启动的应用（${names.join("、")}）`);
                    }
                    /* 8) 复核：读磁盘上的实际版本。 */
                    const onDisk = appPath ? await readAppBundleVersion(appPath, { signal }) : "";
                    if (onDisk && before && onDisk !== before) {
                      entry.verified = onDisk;
                      log("success", `${token} 直装完成，版本 ${before} → ${onDisk}`);
                    } else if (onDisk && target && !isNewer(target, onDisk)) {
                      entry.verified = onDisk;
                      log("success", `${token} 直装完成，磁盘版本 ${onDisk} 已达目标 ${target}`);
                    } else {
                      entry.unverifiable = true;
                      entry.note = `已执行 installer${onDisk ? `，磁盘版本 ${onDisk}` : ""}；未能确认升到 ${target || "新版"}`;
                      log("warn", `${token} ${entry.note}`);
                    }
                  } else {
                    entry.error = humanizeInstallerError(up, token);
                    log("error", `${token} 直装失败：${entry.error}`);
                    /* 回退：installer 失败时把备份的 .app 还原。 */
                    for (const b of backups) {
                      try {
                        await cp(b.backup, b.path, { recursive: true, force: true });
                        log("info", `${token}：已还原安装前的应用（${b.path}）`);
                      } catch {
                        log("warn", `${token}：还原备份失败（${b.path}），请手动检查`);
                      }
                    }
                  }
                }
              }
            }
          }
        }
      } catch (err) {
        entry.ok = false;
        entry.error = String((err && err.message) || err);
        log("error", `${token} 直装异常：${entry.error}`);
      } finally {
        /* 无论成败都要卸载 dmg、清理临时目录（不然会残留挂载点占住磁盘）。 */
        if (mountPoint) await detachDmg(mountPoint, { signal }).catch(() => {});
        if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
      entry.durationMs = Date.now() - startedAt;
      results.push(entry);
      finishInstall(String(rawId));
      emitProgress({ phase: "install", current: null, installIndex: index, results });
      continue;
    }
    /* 「不由 Homebrew 管理」不等于「无法更新」：只要 cask 目录里有同名 cask，
       就能用 `brew install --cask --force <token>` 覆盖安装 —— 它会移除现有 .app
       并装上 cask 版本（实测 IINA 1.4.4 → 1.5.0 成功，之后自动变成 Homebrew 管理）。
       注意**不能**用 --adopt：Homebrew 的 adopt 只在「已有 app 与要装版本完全一致」
       时才通过，版本不同会直接报 "is different from the one being installed"，
       所以升级场景必须用 --force。 */
    const isBrew = String(rawId).startsWith("brew:");
    const adoptToken = isBrew ? "" : forceInstall.get(String(rawId)) || "";
    if (!isBrew && !adoptToken) {
      // 连 cask 都没有：这时才真的没法动它，如实报错而不是静默跳过
      index += 1;
      results.push({
        id: rawId,
        ok: false,
        error: "该应用不由 Homebrew 管理（拖 DMG / 手动安装），且 cask 目录里没有它；本插件无法更新，请在应用内或官网升级",
      });
      log("warn", `${rawId} 跳过：非 Homebrew 管理且无对应 cask`);
      finishInstall(String(rawId));
      emitProgress({ phase: "install", current: null, installIndex: index, results });
      continue;
    }
    index += 1;
    const token = isBrew ? String(rawId).replace(/^brew:/, "") : adoptToken;
    // 走 --force 接管的应用：它原本不由 brew 管理，upgrade 会报「未安装」，必须 install。
    const needsForceInstall = !isBrew;
    beginInstall(String(rawId));
    emitProgress({ phase: "install", current: token, installIndex: index, bytesLoaded: 0, bytesTotal: 0, speedBps: 0 });
    log("info", `（${index}/${queue.length}）开始处理 ${token}`);

    const startedAt = Date.now();
    const entry = { id: rawId, ok: false, error: null, installer: null, note: null, verified: null, durationMs: 0, noOp: false, unverifiable: false };
    try {
      if (settings.dryRun) {
        // 演练模式：预下载阶段已把包拉进 brew 缓存（或失败），这里只如实汇总。
        // 与旧实现一致：不做 probe/sudo 预检（下载本身就是演练目的，pkg 型也能 fetch）。
        if (fetched.has(token)) {
          entry.ok = true;
          entry.dryRun = true;
          entry.note = "演练模式：已下载该应用对应的安装包，未安装";
        } else {
          entry.error = fetchFailed.get(token) || "预下载未完成（可能已取消）";
        }
      } else {
        /* 预检结果（1.3.16 起在循环外并发完成）：
           - 下载源不可达/极慢 → 提前跳过并给出原因（与原串行 probe 语义一致）
           - pkg 型 cask → 需要终端 sudo，提前跳过并给出终端命令 */
        const why = skipProbe.get(token);
        if (why) {
          entry.error = why;
          log("warn", `${token} 跳过：${why}`);
          entry.durationMs = Date.now() - startedAt;
          results.push(entry);
          finishInstall(String(rawId));
          emitProgress({ phase: "install", current: null, installIndex: index, results });
          continue;
        }
        if (skipSudo.has(token)) {
          entry.error =
            `该应用使用 .pkg 安装器，需要管理员密码；后台进程没有终端，无法自动完成。` +
            `请在终端执行：brew install --cask --force ${token}`;
          log("warn", `${token} 跳过：pkg 安装器需要 sudo（请在终端手动执行）`);
          entry.durationMs = Date.now() - startedAt;
          results.push(entry);
          finishInstall(String(rawId));
          emitProgress({ phase: "install", current: null, installIndex: index, results });
          continue;
        }
        /* 预下载失败 → 记 warn 后照常走 brew upgrade：brew 会续传 .incomplete
           或重新下载（与 1.3.15「upgrade 自己下载」完全同语义，只是多了一次
           已失败的 fetch 尝试），最终结果由 upgrade 决定，不在这里判死。 */
        const dlErr = fetchFailed.get(token);
        if (dlErr) {
          log("warn", `${token} 预下载失败（${dlErr}），安装阶段将重试完整下载`);
        }
        /* 1.4.2：执行前先对齐数据源。扫描用的 cask 目录缓存（formulae.brew.sh
           镜像，TTL 24h）可能比本机 Homebrew 的 API 缓存新；两者一旦拉开，
           `brew upgrade` 会打印「已是最新」空转退出 0。此时与其让用户看一次
           「成功 3/3 但版本没变」，不如直接说明「本机元数据未同步」并给命令。 */
        const planTarget = String((planById.get(String(rawId)) || {}).available || "");
        if (planTarget && !settings.dryRun) {
          const localCask = await loadCaskInfo(token, brewPath, { signal });
          const localVersion = localCask ? String(localCask.version || "").trim() : "";
          if (brewMetadataStale({ target: planTarget, brewVersion: localVersion })) {
            entry.error =
              `本机 Homebrew 元数据未同步：目录里有 ${planTarget}，但本机 brew 只认 ${localVersion}，` +
              `brew upgrade 会空转。请在终端执行 brew update 后重试，或等待 Homebrew 自动刷新 API 缓存`;
            log("warn", `${token} 跳过：${entry.error}`);
            entry.durationMs = Date.now() - startedAt;
            results.push(entry);
            finishInstall(String(rawId));
            emitProgress({ phase: "install", current: null, installIndex: index, results });
            continue;
          }
        }
        const brewArgs = needsForceInstall
          ? ["install", "--cask", "--force", token]
          : ["upgrade", "--cask", token];
        // 修坑：--force 是破坏性接管（会移除现有 .app 再搬入新 app），执行前留一条 info 让用户/日志有痕。
        if (needsForceInstall) {
          log("info", `${token}：即将执行 brew install --cask --force —— 这是破坏性接管，会移除现有 .app 再安装 cask 版本`);
        }
        log("info", `brew ${brewArgs.join(" ")}`);
        // 2h 超时保留：下载慢的 cask 本来就可能需要这么久
        // 1.3.16：把 brew 的过程行接进运行日志 —— 实测 google-chrome 一步 169 秒，
        // 界面全程「0/3 0%」没有中间可见性。这里只放行有信息量的过程行
        // （==> Downloading / Installing / Moving …），并做去重：curl 的 ## 进度条
        // 用 \r 刷新、每秒十几条同前缀行，直接透传会刷爆 400 条日志上限。
        const seenLines = new Set();
        const emitBrewLine = (text) => {
          for (const rawLine of String(text).split(/[\r\n]+/)) {
            const line = rawLine.trim();
            if (!line) continue;
            // 只放行 brew 的过程/状态行；Ruby 报错栈与乱码片段留在 stdout 里给 brewErrorLine 用
            if (!/^(==>|->|🍺|✔|Warning:|Error:|Error$|Fetching|Downloading|Installing|Moving|Removing|Backing up|Cask|Succeeded|Failed)/.test(line)) continue;
            if (seenLines.has(line)) continue;
            seenLines.add(line);
            try { log("info", `${token}：${line}`); } catch { /* 回调异常不影响主流程 */ }
          }
        };
        const upRes = await runBrew(brewPath, brewArgs, { signal, timeoutMs: 2 * 60 * 60 * 1000, onData: emitBrewLine });
        /* 1.4.2：把「brew 空转（退出码 0 但打印已是最新）」记到 entry 上带去复核。
           `upRes` 是本 else 块的局部变量，复核段在其外，所以必须显式带出。 */
        entry.noOp = isBrewUpgradeNoOp(upRes);
        // 取消/超时优先判错：被 kill 的 brew 退出码不是 0，落进 else 会给出误导性原因；
        // 更要防的是「半跑被杀却退出码 0」被当成功
        if (signal.aborted) entry.error = "已取消";
        else if (upRes.timedOut) entry.error = "brew upgrade 超时（可能被杀）";
        else if (upRes.ok) entry.ok = true;
        /* 失败原因必须从 stderr 里挑真正的错误行，不能拿 stdout 首行（那是过程输出） */
        else entry.error = humanizeBrewError(brewErrorLine(upRes)) || `brew ${needsForceInstall ? "install" : "upgrade"} 退出码 ${upRes.code}`;
      }

      // 修坑：演练模式没有真正安装，与 Windows 侧一致跳过版本复核（原来 dryRun 也置 ok=true 会误进复核，
      // 甚至落进下面的「更新失败」分支）；单独给一条 warn，不改动 ok 语义。
      if (entry.ok && entry.dryRun) {
        log("warn", `${token}：演练模式，已下载安装包，跳过安装与版本复核`);
      } else if (entry.ok) {
        const listRes = await runBrew(brewPath, ["list", "--cask", "--versions", token], { signal, timeoutMs: 60000 });
        const now = parseBrewCaskVersions(listRes.stdout).get(token) || "";
        /* 关键复核：`brew list` 读的是 **Homebrew 记录的版本**，不是磁盘上 .app 的
           实际版本。`--force` 安装若在「移除旧 app 之后、搬入新 app 之前」被打断，
           brew 仍可能把 cask 记为已装新版本 —— 此时只看 brew list 会把失败报成成功
           （1.3.0 立下的「退出码 0 不算成功，必须复核」准则，在 macOS 侧这里还差一层）。
           所以再读一次磁盘上的 CFBundleShortVersionString，两者都对上才算数。 */
        const onDisk = await readBundleVersionByToken(token, brewPath, { signal });
        const planItem = planById.get(String(rawId)) || {};
        const before = String(planItem.version || "");
        /* 1.4.2：把扫描时的「目标版本」带进复核。旧判据只看「装后 >= 装前」，
           装后 == 装前恒判成功 —— 于是目录缓存比本机 brew 元数据新时，
           `brew upgrade` 空转 0.3 秒也被报成「成功」，还把旧版显示成「复核版本」。 */
        const target = String(planItem.available || "");
        const noOp = Boolean(entry.noOp);
        /* 1.5.3：纯构建号目标（5071136）与磁盘主版本（1.0.12）不可比，只有
           CFBundleVersion（1.0.507.1136）里能对上那个构建号 —— 需要时再读一次，
           平时不读（多一次 plutil 没必要）。 */
        const afterBundle = isBuildOnlyVersion(target)
          ? await readBundleBuildByToken(token, brewPath, { signal })
          : "";
        const verdict = evaluateMacosUpdate({ before, after: onDisk, now, target, noOp, afterBundle });
        if (verdict.verdict === "ok") {
          entry.verified = verdict.verified;
          log("success", `${token} 更新完成，${verdict.reason}`);
        } else if (verdict.verdict === "unverifiable") {
          /* 读不到磁盘版本：不谎报成功，也不武断判失败，单列为「已安装·未复核」。 */
          entry.verified = verdict.verified || "";
          entry.unverifiable = true;
          entry.note = `已安装·未复核：${verdict.reason}`;
          log("warn", `${token} 已安装·未复核：${verdict.reason}`);
        } else {
          entry.ok = false;
          entry.error = verdict.reason;
          log("error", `${token} 复核失败：${verdict.reason}`);
        }
      } else {
        log("error", `${token} 更新失败：${entry.error}`);
      }
    } catch (err) {
      entry.ok = false;
      entry.error = String((err && err.message) || err);
      log("error", `${token} 更新异常：${entry.error}`);
    }

    entry.durationMs = Date.now() - startedAt;
    results.push(entry);
    finishInstall(String(rawId));
    emitProgress({ phase: "install", current: null, installIndex: index, results });
  }

  clearCaskInfoCache(); // 装完后的版本信息不能沿用装前缓存
  const okCount = results.filter((r) => r.ok).length;
  /* 1.5.6：以前这里只发 running:false，phase 停在 "prepare"、percent 停在 0，
     界面收尾瞬间也是「准备中 0%」。现在显式置 done / 100%。 */
  progress.finishAll({ done: results.length, results, finishedAt: Date.now(), error: null });
  log(okCount === results.length ? "success" : "warn", `更新结束：成功 ${okCount} / ${results.length}`);
  return results;
}
