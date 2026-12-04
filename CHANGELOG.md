# 更新日志

## [1.5.1] — 2026-12-04

### 进度条：下载与安装都进同一条，不再是「0/2 卡在 50% 不动」

现场（Windows 11 / x64 / winget 1.29.380，更新抖音 + 企业微信）：进度条显示
「1/2 正在处理 Tencent.WeCom 50%」，然后长时间不动。

三个独立的问题叠在一起：

**一、进度条只反映「安装了几个」，不反映「正在下载」。**

旧实现 `percent = done / total`，`done` 只在**装完一个应用**时才 +1。
而下载占总时长的八成以上，那段时间 `done` 一直是 0 → 界面恒为 0%。
安装阶段又一格一格跳，单格里可能等几十秒。所以「1/2 = 50%」不是卡死，
是它真的只能表达「两个里装完了一个」。

**二、下载阶段虽然有字节数据，却没有接到进度条上。**

1.5.0 已经把 `onBytes` 从多线程下载器接了出来，但只用来每 5 秒写一行日志，
没有传给 `onProgress`。界面拿不到 `bytesLoaded / bytesTotal`。

**三、并发下载各报各的，数字会横跳。**

下载是 3 路并发。第一版按「谁最后上报就显示谁」，于是副行的
「8.4 / 13.4 MB」在两个应用的 253 MB 与 653 MB 之间反复跳跃。

### 改法

- **两段加权**：单应用进度 = 下载 45% + 安装 55%，全局 `percent` 是各应用
  完成度的平均值。下载与安装因此自然衔接，不会出现「下载完突然跳一大格」。
- **下载按真实字节推进**：多线程总字节已知，`dl = loaded / total` 线性增长，
  同时上报 `bytesLoaded / bytesTotal / speedBps`。
- **并发取合计**：所有在飞下载的字节相加后上报，数字单调递增，不再横跳；
  标题固定在「最早开始且仍在下载」的那一条，不会来回换名字。
- **失败项也走满权重**：下载失败或安装失败的项，对应的那一段仍然补满，
  否则总进度永远停在 97% 之类的位置，看着像没结束。
- **界面重做**：
  - 阶段徽标：`准备中 / 下载中 / 安装中 / 完成`，下载用蓝、安装用黄；
  - 主条上叠一段半透明「当前这一格正在走」的进度，不再干等；
  - 副行显示 `已下载 / 总大小 · 实时速率 · 剩余时间`，安装阶段显示「第 N / M 个」；
  - 补 `role="progressbar"` 与 `aria-valuenow`，读屏也能读出进度。
- **写盘节流**：字节进度每秒可能上报十几次，`state.json` 只在
  「阶段变化 / 百分比变化 / 距上次 ≥500ms」时才写，内存态始终是最新的。

实测一条完整序列（抖音 253 MB + 企业微信 653 MB，16 线程）：

```
  0%  prepare
  1%  download   22/906 MB   44.7 MB/s
 ...
 45%  download  898/906 MB  109.2 MB/s
 45%  install
 73%  install   done=1/2
100%  install   done=2/2
100%  done
```

### 兼容性

- `state.update` 新增只读字段 `phase / percent / bytesLoaded / bytesTotal / speedBps`，
  老版本缺失时按 0 处理；`ok / error / note` 语义不变。
- 修复过程中自查发现并修掉一个 TDZ 缺陷：进度初始化语句写在了 `const` 声明之前，
  第一次实跑直接抛 `Cannot access 'itemProgress' before initialization`。
## [1.5.0] — 2026-12-04

### 新增：16 线程下载，并对「按本机架构」重新定义

现场（Windows 11 build 26300 / x64 / winget 1.29.380）：点「全部更新」后界面
卡在「0/5 正在准备… 0%」长达八分钟。查下来是两件互不相干的事叠在一起。

**一、慢的根因是 CDN 按连接限速，不是线路。**

| 站点 | 单连接实测 |
|---|---|
| 微信 `dldir1v6.qq.com` | 22 555 KB/s |
| QQ `qqdl.gtimg.cn` | 3 542 KB/s |
| 夸克 `umcdn.quark.cn` | 205 KB/s |

对同一个夸克 URL 并发不同数量的连接：

| 连接数 | 1 | 4 | 8 | 16 |
|---|---|---|---|---|
| 合计 | 205 KB/s | 824 KB/s | 1 449 KB/s | **3 130 KB/s** |
| 单条均值 | 205 | 206 | 181 | 196 |

单条永远卡在 200 KB/s 上下，总数随连接数线性增长 —— 服务端按连接限速。
而 winget 走传递优化（Delivery Optimization）时只开 2 条 CDN 连接
（抓到的 `CdnConnections: 2`），所以 368 MB 只能跑 800 KB/s，用了 8 分 12 秒。

- **新增 `lib/multipart.js`**：按 `Range` 分段并发下载，默认 **16 连接**
  （`DEFAULT_THREADS`），把分段按偏移 `pwrite` 到同一个文件。
  实测 334 MB 的 QQ 安装包 **6.6 秒**下完（约 49 MB/s）。
- **不支持分段就退回单连接**：没有 `Content-Length`、缺少
  `Accept-Ranges: bytes`、或请求了 Range 却回 200 —— 三种情况都判定为
  「下载源不支持多连接」，立刻改走单连接，不重试分段、不白拉流量。
- **只对 http(s) 生效**：`file://` 等协议直接交回 `winget download`。
- **默认 16 线程，可在设置里调整**：新增 `downloadThreads`
  （归一化到 1–64）与开关 `useMultiThreadDownload`。
- **URL 与哈希仍然来自 winget 清单**：多线程只负责搬字节，下载前用
  `winget show` 取官网 URL 与 `InstallerSha256`，落盘后按同一 SHA-256
  复核，安全边界与 `winget download` 等价。

**二、「按本机架构安装包」的判定用错了维度。**

原来按「架构相等」判定，于是 x64 机器上的 32 位包（抖音、企业微信的清单里
只有 x86）被判成「架构不适用」，既不列出也不更新，点更新就报
`0x8A150010 找不到适用的安装程序`。但 Windows 的向下兼容是硬事实：
x64 机器能跑 32 位包。

- **`archIsRunnable(pkgArch, machineArch)`**：x64 → 兼容 x64 / x86；
  ARM64 → 兼容 arm64 / x86 / x64；x86 → 只兼容 x86。不再用「等于」。
- **清单只有降级架构时自动降级**：`winget show` 先按「原生 → 可运行的
  降级（x64 机器上的 x86）→ 不限架构」依次探测，拿到就下载。抖音、企业微信
  不再被严格匹配挡死。
- **仍是严格语义**：「本机跑不了」的架构（x86 机器上的 x64 包、x64 机器上的
  ARM64 包）继续排除，不会拿别的架构凑数。
- 设置项说明改写为「挑选**能运行**的安装包」，不再暗示「必须架构相同」。

**三、两个误报的「更新失败」。**

- **GitHub CLI 2.106.1**：报「安装程序返回 1」，但 MSI 日志里明明白白写着
  `Installation completed successfully` / `MainEngineThread is returning 0`，
  包其实装上了。根因是提权副本拿不到 `Start-Process -PassThru` 的退出码，
  旧代码把它伪造为 1。
  - 提权副本改传 `UNKNOWN`，不再伪造失败；上层遇到「退出码未知」既不判成功
    也不判失败，交给版本复核定结论。
  - `runInstaller` 读 MSI 日志作为权威：日志说成功就按成功处理，不再被包装层
    的退出码带偏。
- **QQ 9.9.38.55173**：报「更新失败：licensenew_QQ_2052.rtfarkHTTPClient.dll
  HummerSetup.dll[…INFO…] Install version : 9.9.38.55173」。那些是腾讯
  Hummer 安装器打到 stdout 的**过程日志**，不是错误。
  - 新增 `isInstallerNoise` / `pickInstallerFailureLine`：过滤文件名列表、
    带 `[pid:tid:…:LEVEL:file(line)]` 前缀的日志行、`Install version` 之类的
    开工提示，只把真正的失败行当错误原因。
  - 退出码 0 但输出里明确写了失败时，也会判失败（不再一律放行）。

**四、进度条不再假装卡死。**

下载阶段的进度没有推给界面，`done` 只在安装完一个应用时才 +1，所以整个
下载期间界面一直显示 `0/5 正在准备… 0%`。现在预下载阶段每完成一个包就上报
一次 `done`，并带 `phase: "download" | "install"`。

### 兼容性

- 新增设置项 `downloadThreads`（默认 16）、`useMultiThreadDownload`（默认开）。
  老 `state.json` 缺字段时按默认值补齐，无需手动迁移。
- 新增只读字段 `update.phase`、下载结果里的 `downloadMode` / `downloadThreads`。
  `ok / error / note` 语义不变。
- macOS 分支行为不变（Homebrew 自己会按架构取 cask）。

### 修复过程中发现并修掉的自身缺陷

第一版多线程实现用共享文件指针 `fh.write(buf)` 写分段，结果**文件大小对、
SHA-256 错** —— 各段按到达顺序追加，而不是落在各自偏移。真实 CDN 上首次
验证就抓到了（334 MB 文件的哈希与清单不符）。改为带 `position` 的 pwrite
后哈希完全一致，并补了一个「服务端故意乱序应答」的回归测试：把写入退化回
共享指针或忽略偏移，测试立即变红。

## [1.4.6] — 2026-12-02

### 修复：架构不适用的条目不再出现在可更新列表

现场：Windows 11 build 26300 / x64 / winget 1.29.380。扫描结果里有两条
`Microsoft.VCRedist.2015+.arm64` / `.x86`，状态列写着「架构不匹配」，同一行
却显示「可升级到 14.52.37029.0」——自相矛盾的展示。

根因：扫描分支保留了 `hasUpdate = true` 和 `available`，只把
`updateSupported` 置为 false。前端据此仍然当作「有新版本」，并把这批行计进
「需手动」，让用户以为点一下能好。

- **扫描口径收紧**（`lib/engine.js`）：ID 架构与本机不符时 `hasUpdate = false`、
  `available` 清空、`reason = "arch-mismatch"`，并附 `archNote` 说明该包只有哪个
  架构。这类行不再计入 `manual`，只在 `stats.archMismatch` 单列。
- **独立筛选分段**（`lib/client.js`）：新增「架构不适用」。四个分段互斥——
  可更新 / 需手动 / 架构不适用 / 未收录；「全部」保留这些行并标注
  「架构不适用」以便审计，勾选框禁用。
- **三道闸门**：`/update` 端点、更新队列、安装包执行前都按同一判据再判一次。
  过期页面或手写请求带过来的架构不匹配条目一律拒收并写日志。
- **禁止跨架构替代**：删除 `winget download` 与 `winget upgrade` 里
  「清单没有本机架构包 → 改为自动匹配」的回退。该路径会让 winget 挑任意架构
  （历史上真的把 ARM64 包装到 x64 机器上）。现在如实失败：
  「软件目录里没有适用于 x64（AMD64）的安装包（已按 --architecture x64 严格匹配，
  不会用其它架构替代）」。
- **统计自洽**：更新结束写 `stats: { ok, failed, skipped, total }`，
  `total = queue.length`（不是请求里的 ids 数）。队列被清空时日志写
  「没有需要更新的应用」，不再出现「成功 0 / 0」。

### 兼容性

- 新增只读字段 `item.archNote`、`stats.archMismatch`（1.4.4 已有）、
  `update.stats`。`ok / error / note` 语义不变，`state.json` 结构不变。
本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [1.4.5] — 2026-11-25

### 修复：设置页「无法连接宿主：HTTP 500」，整个应用更新面板空掉

现场（本机 Apple Silicon / macOS Darwin 27 / Homebrew 7.0.14）：设置 → 应用更新，
右上角显示

```