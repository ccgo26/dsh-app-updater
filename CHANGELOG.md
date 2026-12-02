# 更新日志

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