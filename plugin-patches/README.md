# devflow 插件补丁：为什么不能直改 cache，丢了怎么恢复

## 问题

omp 启动时按 `marketplace.autoUpdate`（本机现为 `auto`，上游默认 `notify`）检查插件更新，
`auto` 档会静默重装：cache 里的插件目录**整目录替换**成新版本、旧目录整树删除。
落在 cache 上的手工修复（门禁改读实时投影、task_bind 删快照、launcher 兜底、回归夹具）
随之全部丢失，且没有任何提示。所以**任何直接改 cache 的修复都不持久**。

## 现有兜底（本仓持久资产，git 跟踪）

修复存成声明式锚点补丁 `devflow.json`，升级后一键恢复：

```
python plugin-patches/replay.py            # 自动定位最新插件目录，幂等应用全部修复+回归夹具
python plugin-patches/replay.py --check    # 只检查是否已应用，不写盘
```

幂等：已应用跳过；锚点失配（上游改了结构）**报错退出**，绝不静默放过，需人工核对 devflow.json。
注：launcher 兜底（pool_mcp_launch 约定目录回退）已随上游 0.49.21（bug#31 omp Windows 适配）内置等价实现，该条目 2026-12-19 人工核对后退役；devflow.json 现余三项：门禁实时投影 / task_bind 删快照 / 回归夹具。
应用后自检：`python <插件目录>/tests/edit-context-gate/harness.py`（`--reverse` 反向验证）。

**开工自检（已落地）**：`.omp/extensions/plugin-patch-selfcheck.ts` 在每次会话启动时跑
`replay.py --check`：已就位静默；发现丢失自动重放并回报；锚点失配只告警不硬改；
自检自身失败（python 缺失/超时）一律放行，不阻断会话。子会话不重复自检。

自检验证（实测）：模拟升级丢失回归夹具 → 自检发现未应用、自动重放恢复并回报；已就位时静默；
锚点失配只发告警消息不硬改；子会话跳过。扩展能被宿主发现（project 级），池 MCP 初始化握手正常，
门禁回归 9 条全绿。

## 四条路线的实测结论与代价

| 路线 | 实测结论 | 代价 | 状态 |
|---|---|---|---|
| a) `marketplace.autoUpdate` 改 `notify`/`off` | 机制确认：`off` 直接跳过检查；`notify` 只提示不安装（marketplace-auto-update.ts）。改法：`~/.omp/agent/config.yml` 设 `marketplace.autoUpdate: notify`（或 settings 界面「市场自动更新」） | 用户级配置，不再自动拿新版，需用户拍板 | **建议项，未改** |
| b) 修复推回源仓 D:/project/zcode-plugins | 本机市场就是该仓 local 源，改源仓即随更新自然带上。实测源仓**尚无**这批修复（门禁仍读旧快照、无回归目录） | 属 ops/release 面需授权；源仓有自己的发布流程（gitlab/github 双远端） | **只调研，未动** |
| c) `omp plugin link` 本地目录 | 实测：link 只写 lock+node_modules junction，**不写装机台账**；台账无市场条目时 checkForUpdates 不枚举（空）。但 link **不清理已有市场台账条目**——旧条目仍在，更新照样替换 cache；且 link 目标若是 cache 本身则同归于尽 | 需先卸载市场安装（动用户级台账，有弄坏当前会话风险），再 link 到稳定副本；版本从此冻结 | 未选 |
| d) 项目根 `.omp/plugins` 钉住 | 实测：项目条目按包名遮蔽用户条目（loader.ts:293-297）；模拟 cache 整树替换后，指向稳定副本的项目 junction 仍可读、加载不受影响 | 只保本项目，其他项目照丢；版本冻结在本项目，升级要手动换副本；池 MCP/门禁路径全走副本，需整份拷贝维护 | 未选 |

## 当前选择

**保持 replay.py 兜底 + 会话启动自检自动重放**（上节）。理由：

- c/d 都能挡覆盖但把版本冻住，且 c 要动用户级装机台账（有弄坏当前会话的风险）、d 只保本项目；
- b 是治本但需授权，a 需用户拍板——两者都留给用户决策；
- 自检+重放不需要任何额外授权，实测能发现「修复丢失」并自动恢复，丢失窗口从「下次人工发现」缩到「下次会话启动」。

若日后 b 获授权把修复推回源仓，本目录补丁与自检可整体退役。