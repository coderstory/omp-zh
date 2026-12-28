---
name: omp-adapt
description: omp-zh 适配上游 oh-my-pi 新版本：拉取源码、增量 commit 研判出适配方案、改造锚点/脚本、差分新文案会话内直接翻译、应用词典、校验、测试、构建 exe 输出到桌面。当用户说「omp 更新了 / 适配新版本 / 汉化新版 omp / 翻译 omp 新文案」或要求构建 omp-zh 时使用。
---

# omp-zh 新版本适配（会话内翻译流程）

上游 oh-my-pi 更新后，用本流程适配汉化。全程在本仓库根目录（`bun` 已在 PATH）执行；
词典驱动 AST 替换，`bun run.ts adapt` 提供各阶段门禁，翻译由你在会话内直接完成。

## 流程

**强制顺序**：同步源码 → **先分析新增 commit** → **直接使用新代码** → 最后汉化、校验、测试、构建、安装。
commit 分析（主题变更 / 锚点风险 / 新文案面）是同步后的必经步骤，不是门禁停下才触发的补救；
锚点改造以上游现状为准（直接采用新代码，规则随新文案更新），禁只修报错的那一个锚点、禁抱旧文案等门禁。

1. **拉取源码 + 审查报告**：先探通道再选代理（代理端口会变/会死，勿盲信 10808）：
   ```bash
   curl -s -o /dev/null -w '%{http_code}' --max-time 15 --proxy http://127.0.0.1:10808 https://api.github.com
   curl -s -o /dev/null -w '%{http_code}' --max-time 15 https://api.github.com
   ```
   哪个回 200 用哪个：代理通 → `bun run.ts adapt --proxy http://127.0.0.1:10808`；仅直连通 → `--proxy none`。
   两者都通优先代理（deepen 大批量传输更稳；直连小请求通 ≠ 大传输不被重置）。
   产物默认热换安装到 `%LOCALAPPDATA%\omp\omp.exe`，加 `--desktop` 改为只复制 exe 到桌面。
   它同步上游 → 打印「距上次同步 N 个提交 + 翻译面变更文件」审查报告 → 合并词典 → 差分新文案队列。
   - **commit 分析与同步并行，勿等 adapt 停下**：adapt 同步/加深期间（大传输耗时数分钟）即派只读子任务，
     用 GitHub API `compare/<基线>...main` 取增量提交清单（基线读 `artifacts/last-sync.txt`；compare 上限 250
     提交，超出用 commits API 分页补齐），产出按主题分组的功能变更摘要。此分析走 API，不依赖 target/ deepen 完成。
   - 队列为零且锚点全通 → 直通跑完（应用→校验→测试→构建+安装），跳到第 6 步汇报。
   - 停在「还有 N 条新文案未翻译」或锚点失配 → 进入第 2 步。
   - 单独安装/复制产物：`bun run.ts install`（热换到运行位）/ `bun run.ts build --desktop`。

2. **增量研判 → 适配方案**（先分析后动手，禁只修报错的那一个锚点）：
   - 派只读子任务逐条核对 `config/dynamic-patches.json` 全部规则与上游现状
     （adapt 逐条报错，报错点之后的规则未验证）、`scripts/patch-target.ts` 结构锚点、
     新增文案面（量级/集中文件），产出失配清单+修法+上游功能变更摘要。
   - 改造跨文件/M 级时按 ask 流程落方案卡（`doc_save(type=tech)`），等用户「确认 #N」再派改造。

3. **改造本项目**：按方案更新锚点规则/脚本（`target/` 禁手改，汉化一律走流水线）；
   修完跑定向回归 `bun test test/patch-target.test.ts`，再重跑 adapt 进入汉化流程。

4. **翻译新文案**（会话内直接做，不派子代理）：
   - 读 `artifacts/new-strings.json`：每条含 `en`（待翻原文，**键必须逐字符一致**，含首尾空格/换行/省略号）与 `ctx`（`文件:行`）。
   - 逐条翻成中文，把结果写成 `{"英文": "中文"}` 追加/覆盖到 `dict/translations.json`（UTF-8，tab 缩进）。
   - 拿不准拼接语序时，用 `sed -n '<行号>p' target/<文件>` 读该行源码确认上下文再翻。
   - 翻译守则（违反会弄坏产品）：
     - **不翻**：CSS 类名片段（如 `.wr .h`、`wr-b h`、` start`、` dense`、` xs`、` paused` 等拼接进 class 的）、
       十六进制色值（`#3b2fd6`）、`en-US` 等区域标识、品牌名（Google/Meta/Qwen/Zhipu 等）、
       命令名与示例（`omp wrapped`）、`plural(n, "xxx")` 或 `${x === 1 ? "" : "s"}` 的复数参数
       （运行时会拼出「整天s」这类坏文案，宁可不翻）。
     - **占位符守恒**：原文里的 `${...}`、`%`、数字结构在译文中保持等量出现，否则合并会被整批拒绝。
     - **拼接语法**：这些是模板插值之间的文本段，译文要能在原拼接位置读通
       （例：「" in omp…" → " 在 omp 中…"」接在年份变量后面）。
     - 语言风格：轻松、有梗的年度回顾口吻（参考 `dict/dict.json` 既有词条与 glossary 术语口径）。
   - 写完后**重跑 `bun run.ts adapt`**：它会自动合并词典并重新生成差分队列，
     未翻条目归零后自动继续 应用 → 校验 → 测试 → 构建 → 安装。

5. **失败处理**：
   - 锚点失配（`patch-target: 动态补丁锚点未找到`）→ 回第 2 步全量研判再按方案修；
     上游删除文案且无落点 → 评估删规则或重挂等价新位置，保留补丁原意（给模型的中文指引）。
   - 合并报「占位符不守恒」→ 按报错明细修正对应词条后重跑。
   - `verify` 报 RESIDUAL 大多为基线噪声（日志/开发夹具/复数拼接，历来不翻），
     只需关注新版本文件里的新增残留；占位符守恒违例必须修。
   - 构建报 `pi_natives...node does not carry ... version stamp`（上游版本升级后的原生插件版本戳校验）→
     执行 `bun target/scripts/stamp-native-version.ts target/packages/natives/native/pi_natives.win32-x64.node` 后重跑构建。
   - `test` 或 `build` 失败 → 读日志定位，多为上游结构变动，修 `scripts/` 下对应脚本。

6. **汇报**（大白话，不贴代码）：
   - 上游这次跳了几个提交、主要新功能是什么；
   - 新翻译了多少条文案、校验和测试结果、
   - 安装结果（新版已在 `%LOCALAPPDATA%\omp\omp.exe`，旧进程继续用改名后的旧文件，重启 omp 即为新版）。

## 事实备忘

- 上游仓库 `can1357/oh-my-pi`，源码在 `target/`（浅克隆，prepare 会自动加深历史连通上次同步点）。
- 上次同步点记录在 `artifacts/last-sync.txt`；`bun run.ts diff` 可随时复查变更报告。
- `bun run.ts auto` 仍在（无新文案时的免审直通跑法），本 skill 主路径是 `adapt`。
