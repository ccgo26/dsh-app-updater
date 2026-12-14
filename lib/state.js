/**
 * 持久化状态：设置、上次扫描结果、日志。
 * 位置：$DSH_HOME/dsh-app-updater/  （默认 ~/.dsh/dsh-app-updater）
 *
 * 只写插件自己的目录，绝不碰 profile 或宿主配置。
 */

import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { homedir, platform as nodePlatform } from "node:os";
import { join } from "node:path";

import { platformFamily } from "./platform.js";
import { mergeSourceFailures } from "./source-failures.js";

const MAX_LOG = 400;

/**
 * 只在某一个平台有意义的设置。
 *
 * 为什么需要这张表：界面本来就按平台裁剪了开关（client 的 TOGGLES.only），但
 * `/settings` 接口不看平台 —— macOS 上照样能把 autoElevate / hashFallbackUpgrade
 * 这些 Windows 概念写进 state.json，然后在 macOS 上永久存着一批用不到的键。
 * 更糟的是它们会被序列化回前端，让「设置」看起来像跨平台通用开关。
 *
 * 现在：不在本平台生效的键**一律不落盘**（静默丢弃，不算错误 —— 前端本来就不该发）。
 * includeStoreApps 两个平台都有（只是文案不同），所以不在此表里。
 */
const PLATFORM_ONLY_SETTINGS = {
  autoElevate: "windows",
  hashFallbackUpgrade: "windows",
  includeRegistryOnly: "windows",
  includeUnmanagedApps: "macos",
  checkOfficialSources: "macos",
  // 1.5.0：mas 是 macOS 专属，Windows 上不落盘。
  useMas: "macos",
};

/** 某个设置键在本平台是否生效（未知键一律视为通用）。 */
export function settingAppliesTo(key, family) {
  const only = PLATFORM_ONLY_SETTINGS[key];
  if (!only) return true;
  return only === family;
}

export function dshHome() {
  const explicit = process.env.DSH_HOME;
  if (explicit && explicit.trim()) return explicit.trim();
  return join(homedir(), ".dsh");
}

export function dataDir() {
  return join(dshHome(), "dsh-app-updater");
}

export function defaultSettings() {
  return {
    includeStoreApps: true,
    includeRegistryOnly: true,
    // macOS：把非 Homebrew 管理（拖 DMG / 手动装）的应用也列出来（只列出，不更新）
    includeUnmanagedApps: true,
    // macOS：查非 Homebrew 应用**自带的**更新源（Sparkle appcast / Electron
    // app-update.yml），只读地判断「官网有没有新版」。关闭后这些应用一律「不可判断」。
    checkOfficialSources: true,
    // macOS：用 mas（Mac App Store CLI）比较并更新 App Store 应用。
    // 关闭后 App Store 应用退回旧行为（只列出、不比较版本）。
    useMas: true,
    downloadDir: "",
    keepInstallers: true,
    useWingetDownload: true,
    hashFallbackUpgrade: true,
    dryRun: false,
    // 按本机架构（Windows ARM64 / x64、Apple Silicon / Intel）挑选安装包。
    // 1.5.0 起语义明确为「挑本机能跑的那一份」：x64 / ARM64 机器上允许向下兼容
    // 使用 32 位（x86）安装包（抖音、企业微信的清单里只有 x86 包），
    // 只有「本机跑不了」的架构（例如 x86 机器上的 x64 包）才排除。
    matchSystemArch: true,
    // 多线程下载的线程数（默认 16）。国内不少 CDN 按「每条连接」限速，
    // 16 连发实测能把 200 KB/s 的单连接拉到 3 MB/s 以上。
    downloadThreads: 16,
    // 多线程下载总开关：关掉就退回 winget download 的单/双连接行为。
    useMultiThreadDownload: true,
    // 需要管理员的安装包（MSI / 写入 Program Files）改用管理员上下文执行
    autoElevate: true,
    // 先试软件自带的更新服务（Edge 等），没生效再退回官网全量安装包。
    // 必须在这里声明：engine.js 读的是 `settings.useSelfUpdater !== false`，
    // 而 updateSettings 只接受 defaultSettings() 里有的键 —— 漏了它，用户/文档
    // 都无法把这个逃生开关关掉，只能改代码。
    useSelfUpdater: true,
  };
}

export function defaultState() {
  return {
    version: 2,
    settings: defaultSettings(),
    scan: { startedAt: 0, finishedAt: 0, error: null, running: false, warnings: [] },
    update: {
      startedAt: 0,
      finishedAt: 0,
      running: false,
      total: 0,
      done: 0,
      current: null,
      results: [],
      error: null,
      /* 1.5.1：进度条结构化字段（phase / percent / 字节 / 速率） */
      phase: "",
      percent: 0,
      bytesLoaded: 0,
      bytesTotal: 0,
      speedBps: 0,
    },
    apps: { scannedAt: 0, stats: { total: 0, upgradable: 0, unsupported: 0 }, items: [], engine: "" },
    /* 1.4.1：按 winget id 记下「官网下载源 403」的失败，供下次扫描把该行降级为「需手动」。
       不硬编码包名，更新成功后自动清除。 */
    sourceFailures: {},
    env: null,
    engine: null,
    log: [],
  };
}

async function readJson(file) {
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    // 文件不存在 / 不可读：按「没有历史状态」处理，不算损坏
    return { value: null, corrupt: false };
  }
  try {
    return { value: JSON.parse(raw), corrupt: false };
  } catch {
    // 原来把「解析失败」和「文件不存在」都吞成 null：用户不知道配置坏了，
    // 而且损坏文件会被下一次 save() 无条件覆盖。这里显式区分。
    return { value: null, corrupt: true };
  }
}

/** 原子写：先写 .tmp 再 rename。 */
export async function writeJsonAtomic(file, value) {
  await mkdir(join(file, ".."), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, file);
}

export class Store {
  constructor() {
    this.state = defaultState();
    this.loaded = false;
    this.saving = null;
    this.dirty = false;
    /* CSRF token：进程内生成、随 /state.json 下发，但**不写进 state.json**。
       写接口必须原样带回，兼容模式下无凭据的跨站/脚本请求拿不到它。 */
    this.csrfToken = randomBytes(24).toString("hex");
    /* 最近一次写盘失败原因：save() 不再完全静默，供 /state.json 与 /health.json 下发。 */
    this.lastSaveError = null;
  }

  get statePath() {
    return join(dataDir(), "state.json");
  }

  async load() {
    if (this.loaded) return this.state;
    const { value: stored, corrupt } = await readJson(this.statePath);
    if (corrupt) {
      // 损坏的 state.json 先备份再回退默认值，绝不静默覆盖丢失原始数据
      try {
        await rename(this.statePath, `${this.statePath}.corrupt-${Date.now()}`);
      } catch {
        /* 备份失败也要继续，不能让插件起不来 */
      }
      this.state.log.push({
        at: Date.now(),
        level: "error",
        text: "state.json 不是合法 JSON，已回退默认设置；损坏文件已备份为 state.json.corrupt-*",
      });
    }
    if (stored && typeof stored === "object") {
      const base = defaultState();
      this.state = {
        ...base,
        ...stored,
        settings: { ...base.settings, ...(stored.settings || {}) },
        scan: { ...base.scan, ...(stored.scan || {}), running: false },
        update: { ...base.update, ...(stored.update || {}), running: false, current: null },
        apps: stored.apps && typeof stored.apps === "object" ? stored.apps : base.apps,
        sourceFailures: stored.sourceFailures && typeof stored.sourceFailures === "object" && !Array.isArray(stored.sourceFailures)
          ? stored.sourceFailures
          : base.sourceFailures,
        log: Array.isArray(stored.log) ? stored.log.slice(-MAX_LOG) : [],
      };
      /* 合并后裁掉两类键：
         ① 「不属于本平台」的键：defaultSettings() 是全集，直接合并会把 Windows 概念
            带回 macOS 的 state 里。裁掉后 engine 侧仍按默认值兜底
            （例如 settings.autoElevate !== false 在 macOS 上本来就从不参与判断）。
         ② 「defaultSettings() 里没有声明」的键：这是 1.5.5 补的。
            历史上有测试专用键（checkUpdateTimeoutMs）被写进真实 state.json 就再没清掉过，
            updateSettings 会拒绝新写入（`if (!(k in defaults)) continue`），
            但**已经躺在文件里的**谁都不管 —— 于是它被 /state.json 原样回传给前端，
            界面与文档都看不出这个键是干什么的。
            留着它的唯一后果是让人误以为它生效，所以加载时直接丢弃，
            并在日志里留一行，避免「配置莫名其妙少了东西」无人可查。 */
      const family = this.platformFamily();
      const defaults = defaultSettings();
      const droppedUnknown = [];
      for (const key of Object.keys(this.state.settings)) {
        if (!settingAppliesTo(key, family)) {
          delete this.state.settings[key];
          continue;
        }
        if (!(key in defaults)) {
          droppedUnknown.push(key);
          delete this.state.settings[key];
        }
      }
      if (droppedUnknown.length) {
        this.state.log.push({
          at: Date.now(),
          level: "warn",
          text: `state.json 里有 ${droppedUnknown.length} 个未声明的设置键，已丢弃：${droppedUnknown.join("、")}（它们不参与任何判断）`,
        });
      }
    }
    this.loaded = true;
    return this.state;
  }

  async save() {
    this.dirty = true;
    if (this.saving) return this.saving;
    this.saving = (async () => {
      while (this.dirty) {
        this.dirty = false;
        try {
          await writeJsonAtomic(this.statePath, this.state);
          this.lastSaveError = null;
        } catch (err) {
          /* 不再完全静默：记录失败原因，让 UI / health 可观测。
             不重试死循环：置 dirty=false 并退出，内存态继续可用，
             下一次显式 save() 会再试一次。 */
          this.dirty = false;
          this.lastSaveError = String((err && err.message) || err);
          break;
        }
      }
    })().finally(() => {
      this.saving = null;
    });
    return this.saving;
  }

  log(level, text) {
    const entry = { at: Date.now(), level, text: String(text == null ? "" : text) };
    this.state.log.push(entry);
    if (this.state.log.length > MAX_LOG) this.state.log = this.state.log.slice(-MAX_LOG);
    this.save();
    return entry;
  }

  /**
   * 1.4.1：把一次更新结果里的「官网下载源 403」合并进记录表。
   * 成功项会清掉旧记录（发布方修好后自动恢复可一键更新）。
   * @param {Array<{id?:string, ok?:boolean, error?:string}>} results
   */
  mergeSourceFailureResults(results) {
    const before = this.state.sourceFailures || {};
    const next = mergeSourceFailures(before, results);
    this.state.sourceFailures = next;
    const added = Object.keys(next).filter((k) => !before[k]);
    const removed = Object.keys(before).filter((k) => !next[k]);
    if (added.length || removed.length) this.save();
    return { added, removed };
  }

  updateSettings(patch) {
    const next = { ...this.state.settings };
    const family = this.platformFamily();
    const defaults = defaultSettings();
    for (const [k, v] of Object.entries(patch || {})) {
      if (!(k in defaults)) continue;
      // 不属于本平台的开关不落盘：既避免存下一堆用不到的键，也避免前端以为它生效了
      if (!settingAppliesTo(k, family)) continue;
      if (typeof defaults[k] === "boolean") next[k] = Boolean(v);
      else if (typeof defaults[k] === "number") {
        /* 数值型设置必须存成 number。
           旧实现一律 `String(v)`，于是 downloadThreads 落盘成 "16"：
           `typeof settings.downloadThreads === "number"` 静默失效，
           而 JSON 里看起来"没问题"，所以这个 bug 藏了很久没人发现。
           非法数值不在这里夹（那是 /settings 路由的职责），这里只保证类型正确；
           读不到的退化值一律回落默认值，绝不留 NaN。 */
        const n = Number(v);
        next[k] = Number.isFinite(n) ? n : defaults[k];
      }
      else next[k] = String(v == null ? "" : v);
    }
    this.state.settings = next;
    this.save();
    return next;
  }

  /**
   * 本机平台族（windows / macos / other）。
   *
   * **必须用真实平台，不能用 state.json 里存的上次扫描环境**：那个 env 可能来自
   * 另一台机器（同步 ~/.dsh、漫游配置、恢复备份、换机沿用旧 state）。一旦拿它当
   * 「本机平台」，在 Windows 上读到一个陈旧的 `family: "macos"` 就会把
   * includeRegistryOnly 之类**本平台该保留的键当成外来键删掉** —— 而
   * engine.js 对它是真值判断，undefined 等于 false，默认却是 true，
   * 于是注册表兜底被静默跳过、registry 条目全被过滤，界面少显示应用且没有任何警告。
   *
   * 结论：平台归属只认 process.platform，env 只在真实平台无法判断（other）时兜底。
   */
  platformFamily() {
    let real = "other";
    try {
      real = platformFamily(nodePlatform());
    } catch {
      real = "other";
    }
    if (real !== "other") return real;
    const env = this.state && this.state.env;
    if (env && env.family) return env.family;
    return "other";
  }

  /**
   * 清掉「上个平台遗留」的平台专属设置。
   *
   * 场景：同一份 $DSH_HOME 在 Windows 与 macOS 之间同步（或用户换了机器沿用旧配置），
   * 于是 macOS 的 state.json 里躺着 autoElevate / hashFallbackUpgrade 这类 Windows 键。
   * 它们在 macOS 上既不生效也不该被展示，留着只会误导。这里只删、不写默认值，
   * 让 defaultSettings() 继续提供兜底值。
   */
  pruneForeignSettings() {
    const family = this.platformFamily();
    let changed = false;
    const next = { ...this.state.settings };
    for (const key of Object.keys(next)) {
      if (settingAppliesTo(key, family)) continue;
      delete next[key];
      changed = true;
    }
    if (changed) {
      this.state.settings = next;
      this.save();
    }
    return changed;
  }
}
