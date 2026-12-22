# Repository Guidelines

## Project Overview

`omp-zh` 是 [oh-my-pi](https://github.com/can1357/oh-my-pi)（`omp` CLI）的**源码级汉化流水线**。它不做运行时 i18n：用持久化词典 + AST codemod 直接改写上游 TypeScript/TSX 源码与测试断言中的界面文案。上游源码由流水线同步到被忽略的 `target/`，本仓库只保存汉化资产、配置、脚本、测试与产物；上游更新后按同一词典重放 `apply` 即可迁移，冲突面接近零。

项目根目录即本仓库根（`zh-cn/`），不依赖上层目录。

## Architecture & Data Flow

```text
prepare(同步 target/ + patch-target 补丁)
  → extract(扫 scope 提取候选 → artifacts/candidates.json)
  → translate(生成待翻队列 / --merge 回填 / --since 差分新文案)
  → apply(词典命中的原文按 AST span 原位替换 target 源码与 testSync 断言，oxfmt 归一)
  → verify(残留英文扫描 + 占位符守恒，--strict 门禁)
  → test → build(上游 build → dist/omp-zh[.exe]，本机平台产物，CROSS_TARGET 可交叉编译) → install(热换运行位：Windows %LOCALAPPDATA%\omp\omp.exe，其余 ~/.local/bin/omp)
```

- **推荐主流程 `adapt`**：同步源码并打印变更审查报告 → 合并 `dict/translations.json` → 生成差分新文案队列 `artifacts/new-strings.json`；队列非零即停下等会话内翻译，归零后自动 apply → verify → test → build → install。
- 子脚本通过环境变量 `OMP_SOURCE_ROOT` 指向 `target/`；所有 git 操作用 `git -C target` + 代理（`--proxy` > `OMP_PROXY` > `HTTPS_PROXY` > 默认 `http://127.0.0.1:10808`，`none` 表示直连）。
- 上游基线记录在 `artifacts/last-sync.txt`：只由 `adapt` 在新文案全部入典且后续流程（apply → verify → test → build）跑完后推进，单独 `prepare` 不写（`auto` 是免审直通跑法，跑完即写）；`verify` 默认以 `git merge-base HEAD origin/main` 为占位符守恒基线（浅克隆本地 main 停在克隆点可能与加深后的 HEAD 无公共祖先，故用远端跟踪引用；可用 `--base` 覆盖），`adapt` 以该标记做差分队列，基线指向的提交在当前 target 里不存在时（如 `--force` 重新克隆）按无基线处理（本轮不差分，流程跑完才建立基线）。`prepare` 是否重装依赖看 `target/node_modules/.omp-zh-deps-head` 这条依赖同步记录（上次按锁文件装好依赖时的 target 头），与翻译基线无关。
- 词典之外的显示层补丁由 `scripts/patch-target.ts` 与 `config/dynamic-patches.json`、`config/settings-groups.json` 承担（设置分组中文映射、verbatim 模板替换），均在 `prepare` 后自动/幂等应用。

## Key Directories

| 路径 | 作用 |
|---|---|
| `run.ts` | 唯一总入口：`prepare/diff/patch/extract/translate/apply/verify/all/auto/adapt/test/build/install/status` 分发 |
| `scripts/` | 流水线阶段脚本：`extract.ts`（共享库 + 候选提取）、`translate.ts`、`apply.ts`、`verify.ts`、`patch-target.ts` |
| `config/pipeline.json` | 唯一流水线配置：`scope`（翻译面）、`testSync`（断言同步测试面）、`exempt`（残留扫描豁免正则） |
| `config/dynamic-patches.json` | 词典覆盖不了的 verbatim 源码补丁规则 `{file, rules:[{from,to}]}` |
| `config/settings-groups.json` | 设置分组显示名映射 `{groups: {英文分组名: 中文名}}`（键值对象，`patchSettingsDefs` 生成代码时读取；空对象合法，缺文件/非对象/值非字符串报错退 1） |
| `dict/dict.json` | 主词典：`entries` 全局 `en→zh`、`overrides`（`文件路径::英文`→中文，按文件覆盖歧义）、`glossary` 术语表 |
| `dict/translations.json` | 会话内翻译回填用的扁平 `{en: zh}` 文件，由 `translate --merge` 合并进词典 |
| `test/pipeline.test.ts` | 流水线自测（纯函数 + CLI 黑盒） |
| `test/config-backup.test.ts` | omp-config-backup skill 还原黑盒（`--keep-models` 键级保留 / 跨机元数据守卫） |
| `test/lib.test.ts` | 共享库单测（SpanSet 区间包含、LineIndex 行号、walkFiles 遍历顺序、原子写改名占用退避） |
| `test/git-batch.test.ts` | readGitTexts 契约单测（顺序对齐、按 size 切片、缺失 undefined、git 失败抛错） |
| `test/apply-perf.test.ts` | apply 共享层接线契约（AppliedKeys.addKey 无条件并入 override-only 键、插入序不变） |
| `test/config-fixture.test.ts` | isConfigFixtureText 双向契约（YAML 配置夹具跳过 / 单行文案模板仍替换，debt#39） |
| `test/each-fixture.test.ts` | it.each 末列断言判定回归（fixture 输入列禁同步 / toThrow 断言列随词典同步，bug#28） |
| `test/oxfmt-stderr.test.ts` | oxfmt 整批被 ignore 时 stderr 显式解码与跳过分支回归（bug#50；夹具落 SOURCE_ROOT 下 mkdtemp，需已 prepare 的 target，使用当前 bun 的 x 子命令调用的 oxfmt 解析到 target 自己的那份——仓库所在盘为 noexec/禁 symlink 挂载时本仓 node_modules 的 oxfmt 跑不了） |
| `test/template-quasi.test.ts` | pushTemplateQuasis 多段契约（末段/中段整段命中替换、后续段子串不替换、配置夹具跳过、转义段跳过、幂等，bug#46） |
| `test/thinking-filter.test.ts` | 思考套话过滤回归（「诉求」「掌握/厘清」变体漏判、套话后实质句保留、既有变体滤空、实质内容防误杀，bug#53/#54） |
| `test/run-orchestration.test.ts` | run.ts 编排单测：`childEnv` 把 bun 所在目录放到子进程 PATH 最前（PATH 不含 bun 时裸命令名 `bun` 仍可启动、只改 PATH 键且重复调用不重复添加）；`advanceBaseline` 基线推进门禁（队列非零不写标记、后续流程抛错不写标记且原样抛出、归零成功才写 head；写标记成功后向同目录 `adapt-history.jsonl` 追加 `{at,from,to,translated}` 历史行，失败不追加）；`depsOutOfDate` 依赖重装判定（无记录、取不到差异清单、差异含 package.json/bun.lock 才重装）。标记文件落系统临时目录，不依赖 target |
| `test/patch-target.test.ts` | `patch-target.ts` 回归 7 条：空源码根下目标文件缺失立即报错；对已打补丁的真实 target 幂等通过（语言/思考指令为中文且无旧英文残留，需已 prepare）；settings.tsx 导入锚点在导入列表中间插入新导入名（offeredOptions）时仍命中且重复调用不改文件；语言/思考指令干净上游与旧英文残留两态收敛且幂等；task-label 字数措辞干净上游与旧 9/12 字残留三态收敛且幂等；intent 套话过滤接线与滤空回退原文且幂等（bug#62）；过滤代码升级（旧版块含 oxfmt 转义态被剥掉重打为当前指纹版且幂等） |
| `docs/PLAN.md` | 汉化方案、白/黑名单、架构决策与批次记录 |
| `.claude/skills/omp-adapt/` | 上游更新适配流程（会话内翻译）的项目 skill |
| `.claude/skills/omp-config-backup/` | 全局 omp 配置备份/还原 skill（脚本 + 说明） |
| `backups/` | 全局配置备份目录，每次备份独立子目录 `<时间戳>/`；文本配置脱敏后入库，`secrets.local.json` 为本地忽略项；下载模型目录 `agent/cache/tiny-models` 不备份，还原时由 `omp tiny-models download` 重新下载 |
| `target/` | 上游浅克隆（gitignore，由 `prepare` 维护；`OMP_SOURCE_ROOT` 可覆盖） |
| `artifacts/` | 流水线快照（gitignore：`last-sync.txt`、`candidates.json`、`pending.json`、`new-strings.json`；`adapt-history.jsonl` 豁免入库随适配 commit 提交，每次基线推进追加一行 `{at,from,to,translated}`，供复盘上轮基线→当前头的增量） |
| `dist/` | 构建产物 `omp-zh.exe`（Windows）/ `omp-zh`（其余平台）（gitignore） |
| `run.bat` | Windows 启动器（无参中文菜单；带参直通 `bun run.ts %*`） |

## Development Commands

在项目根目录执行（运行时为 Bun，`bun` 需在 PATH；Git Bash 的 PATH 可能没有 bun，此时用 `run.bat <子命令>` 或显式调用本机 `bun.exe` 绝对路径——`run.ts` 派生子进程时会把 bun 所在目录放到 PATH 最前，上游脚本裸调 bun 也能找到）：

```bash
bun install                          # 安装两个 devDependency（@babel/parser、oxfmt）
bun run.ts prepare                   # 同步上游 can1357/oh-my-pi@main 到 target/，打补丁（不推进同步基线）
bun run.ts adapt                     # 推荐：同步→审查→合并词典→差分队列；未翻完停下等翻译
bun run.ts extract                   # 提取候选 → artifacts/candidates.json
bun run.ts translate --merge dict/translations.json
bun run.ts apply [--no-fmt]          # 按词典改写 target 源码与 testSync 断言（幂等）
bun run.ts verify [--strict] [--base <ref>]
bun run.ts test                      # bun test test/pipeline.test.ts test/config-backup.test.ts test/lib.test.ts test/git-batch.test.ts test/apply-perf.test.ts test/config-fixture.test.ts test/each-fixture.test.ts test/oxfmt-stderr.test.ts test/template-quasi.test.ts test/thinking-filter.test.ts test/run-orchestration.test.ts test/patch-target.test.ts
bun run.ts build [--desktop]         # 产出 dist/omp-zh[.exe]（本机平台；CROSS_TARGET=win32-x64 等可交叉编译；--desktop 复制到 OMP_DESKTOP_DIR/默认桌面）
bun run.ts install                   # 热换运行位（Windows %LOCALAPPDATA%\omp\omp.exe，其余 ~/.local/bin/omp；OMP_INSTALL_DIR 可覆盖）
bun run.ts all | auto | diff | patch | status
```

常用环境变量：`OMP_SOURCE_ROOT`、`OMP_PROXY`、`OMP_DESKTOP_DIR`、`OMP_INSTALL_DIR`、`OMP_NO_PAUSE`（run.bat）。缺失 `target/` 时除 `prepare` 外的阶段会直接报错退出。

## Code Conventions & Common Patterns

- **TypeScript ESM + Bun**：脚本以 `#!/usr/bin/env bun` 开头，用 `Bun.spawn`/`Bun.file`/顶层 `await`；格式化跟随上游 `target/.oxfmtrc.json`（`apply.ts` 用当前 bun 的 x 子命令调用 `oxfmt`，tab 缩进/双引号/分号）。
- **词典是唯一闸门**：`extract` 只产候选，不决定翻译；`apply` 只替换词典命中项（`overrides` 优先于 `entries`）。重跑 `apply` 必须幂等（`text === out` 跳过）；遇到 span 失配不要复用旧 candidates，必须重新解析目标文件。
- **占位符守恒**：`${...}`、`%`、数字/插值结构多重集必须一致；`translate --merge` 与 `verify` 都做该检查，违例整批拒绝。
- **翻译边界**：`src/prompts/**`（面向模型）、协议/枚举/配置键/命令名/正则/路径/URL/事件名不翻；`config/pipeline.json` 的 `exempt` 仅豁免残留扫描；显示层保留或同词多义写进 `dict.json` 的 `overrides`。
- **测试断言同步**：`testSync` 里的 `expect(...)` 字符串实参及 `===`/`!==`/`includes`/`startsWith` 联动只随词典同步改期望值，不改 fixture 输入数据。
- **退出码契约**：`0` 成功，`1` 逻辑失败/违例/校验不通过，`2` 用法或 IO 错误。
- **错误处理**：脚本失败用 `fail()` / `process.exit(1)` 并输出中文原因；上游结构变化导致的锚点缺失抛明确错误（如 `patch-target.ts`）。

## Important Files

- 入口与编排：`run.ts`（`prepare`、`adapt`、`pipelineTail`、`build`、`install`）。
- 共享提取库：`scripts/extract.ts`（`extractFromText`、`dictLookup`、`looksLikeProse`、`placeholders`、`placeholderConservationViolation`、`loadConfig`、`loadDict`）。
- 改写与校验：`scripts/apply.ts`（`spliceCandidates`、`testSyncCandidates`）、`scripts/verify.ts`、`scripts/translate.ts`。
- 补丁层：`scripts/patch-target.ts`、`config/dynamic-patches.json`、`config/settings-groups.json`。
- 配置与词典：`config/pipeline.json`、`config/lexicon.json`（字符串数组字段）、`dict/dict.json`、`dict/translations.json`。
- Skill 文档：`.claude/skills/omp-adapt/SKILL.md`、`.claude/skills/omp-config-backup/SKILL.md`。

## Runtime/Tooling Preferences

- 运行时：**Bun**（`bun.lock` 为 lockfileVersion 2；无 `engines`/无 `bunfig.toml`，不钉死版本）。不要引入 Node-only 脚本。
- 依赖极少：仅 `@babel/parser`（AST 解析）与 `oxfmt`（格式化）两个 devDependency；新增依赖前先确认能用 Bun 内置 API 解决。
- 上游源码构建由 `target/` 内 `bun --cwd=packages/coding-agent run build` 完成（Bun compile）；产物再拷贝/热换，不在本仓库重实现构建。
- 平台：主要面向 Windows（`%LOCALAPPDATA%`、`run.bat`），亦支持 Linux 本机构建（natives 按 `OMP_NATIVE_PLATFORM`/当前平台同步，npm 平台包滞后时自动回退旧版并补版本戳）；路径统一用 `node:path` 处理。注意仓库若落在 noexec/禁 symlink 挂载（如 Android /sdcard）上，`target/` 必须放行 exec 的盘并用 `OMP_SOURCE_ROOT` 指过去（本仓 node_modules 的原生依赖在这类盘上无法运行）。

## Testing & QA

- 命令：`bun run.ts test`（runTests 从 `package.json` 的 `scripts.test` 解析文件列表，单一来源；现为十二文件 76 条：pipeline / config-backup / lib / git-batch / apply-perf / config-fixture / each-fixture / template-quasi / oxfmt-stderr / thinking-filter / run-orchestration / patch-target）；`bun run test` 走 package.json 同款脚本；定向 `bun test test/pipeline.test.ts -t "<分组>"`；`bun run.ts test <额外文件/参数>` 会把参数原样透传追加到默认文件之后（如 `bun run.ts test test/lib.test.ts` 仍跑全部用例，lib 文件被重复列出）。新增测试文件只需接 `package.json` 与本文档，禁改 runTests 硬编码。
- 覆盖：`pipeline.test.ts` 4 组纯函数单测（`dictLookup`、`looksLikeProse`、`extractFromText`、占位符守恒，零 IO 不依赖 target）+ 1 组 CLI 黑盒（真实 spawn `apply/verify/translate`，断言退出码与输出契约，含 `--base` 未知引用退 2）；`config-backup.test.ts` 7 个黑盒用例（`backup.ts` 默认跳过模型/供应商文件、config.yml 键级保留含备份缺键追加、dry-run 不写盘、`--include-models` 整覆盖对照、跨机元数据守卫与 `--force-meta`、同机不触发、backup 默认排除模型/`--include-models` 才纳入），夹具落系统临时目录（`OMP_BACKUP_ROOT` 隔离备份输出），不触碰真实 `~/.omp` 与 `backups/`；`lib.test.ts` 17 条共享库单测（SpanSet 4 / LineIndex 2 / walkFiles 3 / writeAtomic 1 / renameReplacing 5 改名占用退避 / loadLexicon 2），以老实现为参照逐条对抛，锁住 SpanSet 重叠区间漏判与 walkFiles 顺序漂移两类真回归；`git-batch.test.ts` 3 条锁 readGitTexts 契约（顺序对齐、按 size 切片、缺失 undefined、git 失败抛错）；`apply-perf.test.ts` 1 条锁 AppliedKeys.addKey 无条件并入 override-only 键且插入序不变；`config-fixture.test.ts` 2 条锁 isConfigFixtureText 双向（YAML 夹具跳过 / 单行文案仍替换）；`each-fixture.test.ts` 1 条锁 it.each fixture 输入列禁同步、断言列随词典同步；`template-quasi.test.ts` 8 条锁多段模板行为（末段/中段整段命中、后续段子串不替换、配置夹具与转义段跳过、插值保留、幂等）；`oxfmt-stderr.test.ts` 3 条锁 stderr 解码（Buffer/Uint8Array/string 三形态，hook 超时已显式 60s 防并发抖动）；`thinking-filter.test.ts` 5 条锁思考套话过滤（「诉求」「掌握/厘清」变体漏判回归、套话后实质句保留、既有变体滤空、实质内容防误杀；从 patch-target.ts 提取代码段隔离执行，不依赖 target）。
- 编排与补丁层覆盖：`run-orchestration.test.ts` 11 条（childEnv 2：PATH 不含 bun 时裸命令名 `bun` 可启动、只改 PATH 键且重复调用不重复添加目录、extra 覆盖已有环境变量；advanceBaseline 5：队列非零不写标记、后续流程抛错不写标记且原样抛出、归零成功才写 head、连续两次推进历史追加两行且字段齐全、tail 失败不追加历史；depsOutOfDate 4：无记录重装、记录等于当前头不重装、取不到差异清单保守重装、差异含 package.json/bun.lock 才重装），不依赖 target，标记文件落系统临时目录；`patch-target.test.ts` 7 条（目标文件缺失立即报错、真实 target 幂等且语言/思考指令为中文、settings.tsx 导入锚点回归、语言/思考指令两态收敛、task-label 字数措辞三态收敛、intent 套话过滤接线与滤空回退、过滤代码升级内容指纹）。
- 黑盒前提：`pipeline.test.ts` 与 `oxfmt-stderr.test.ts` 需 `target/` 已 `prepare`（含 git HEAD 与依赖安装；pipeline 另需 `dict.json` 含 `Appearance→外观`），夹具在 `target/` 下用 `mkdtempSync` 创建并在 `finally`/`afterAll` 清理，不触碰真实源码与词典；`config-backup.test.ts` 无 target 依赖，独立 home + 备份目录均在临时目录；`lib.test.ts` 无 target 依赖，fixture 落系统临时目录，用后即删；`patch-target.test.ts` 只有真实 target 幂等用例需 `target/` 已 `prepare` 且补丁已应用，其余夹具用例（缺失报错、settings.tsx 导入锚点、language/task-label 规则、intent 过滤、过滤代码升级）都在系统临时目录运行，不依赖真实 target。
- 输出契约依赖：`apply` 幂等输出含 `idempotent`；`verify` 输出 `placeholder conservation: N violations`；`translate --merge` 违例输出 `拒绝回填`。改这些文案时同步更新测试。
- 发布前手动验证：`bun run.ts verify --strict`、`bun run.ts test`、`bun run.ts build`（或 `adapt`）。`run.ts` 的构建/安装编排、`dynamic-patches.json` 与构建步骤目前无自动化测试覆盖；`childEnv`、`advanceBaseline` 与 `patch-target.ts` 的缺文件报错/幂等已由 `run-orchestration.test.ts`、`patch-target.test.ts` 覆盖。

## AI 开发作业纪律

> 开发流程权威在 devflow 插件：新任务先走 `ask` skill（分诊→定级→路由→卡片管控→收口）；模块完结执行 `consolidate` 沉淀总结会；子任务只允许派给 8 个内置具名角色 + 项目 `.claude/agent-whitelist` 登记角色（白名单 hook 硬约束）。本节只记录本项目特有的约定：

### 本项目构建 / 测试入口
唯一构建入口 `bun run.ts build`（Windows：`run.bat build`；`adapt`/`auto`/`all` 编排同款）；测试 `bun run.ts test`。禁绕过：直接 `bun build`、`bun run build`、进 `target/` 手跑 `bun --cwd=packages/... run build`（bash-gate 拦截）。`target/` 是 prepare 维护的上游同步面，禁手改；汉化改写一律走 `apply`/`patch-target` 流水线。

> 构建入口已登记 `.devflow/order-gate.json` 的 `buildEntries`（run.ts / run.bat）；受保护路径 `target/`、`docs/pool/` 登记 `protectedPaths`（指令门禁当前 enabled=false，未启用零开销）。

### 本项目卡片与证据路径
文档台账：PRD / tech / audit 卡入池 MCP docs 表（`doc_save` 写、`doc_get` 取全文），不落 md；池台账 `docs/pool/`（pool.db + pool-report.html + pool-state.json）。证据归档 `evidence/`（采集用 `.claude/hooks/evidence-capture.sh <slug> -- <命令>`）。环境文档：无（纯 CLI 流水线，无需跑起来验证的环境）。汉化方案与批次记录在 `docs/PLAN.md`；文档规范见 `docs/DOCS-CONVENTIONS.md`。

### 本项目环境分支纪律
本项目无环境分支（单仓 main，无 sit/uat），环境分支门禁按哨兵配置不生效；如未来引入环境分支，重跑 ops setup 更新名单。

### 本项目检查点提交约定
长任务每环节 `wip:` 检查点，收尾 squash 为单个功能 commit（沿用本仓约定式前缀 `feat/fix/chore/docs`，scope 如 `patch`/`pipeline`/`skill`）。代码提交须带 `[pool:need:N]`/`[pool:bug:N]`/`[pool:debt:N]` + `Tests:`/`Evidence:` 三件套（commit-msg 钩子硬门；chore/docs/wip/style 前缀豁免）。

### 内建能力（setup 生成）

- 接口级 E2E（`autoTestCapability`）：off｜项目适用性：不启用（无后端服务）
- 前端 E2E（`webE2E.mode`）：off｜不启用（非前端工程）
- guance（`guanceCapability`）：off｜不启用（无日志平台）
- 审计增强：功能完成后多轮深审（`audit` · pdca）；范围漂移 `code-reviewer` · scope-drift
- 合并审计适用性：不启用（非 Java 后端、无 release/uat/sit 分支结构）
- 本项目适配槽位：测试环境=无（bun test 本地即全量）｜DB schema 知识库=无｜safe-write：控制平面文件（`.claude/devflow.json`、`.devflow/order-gate.json`）用 Bash 安装面写入

### 宿主注记

主客户端 omp：门禁与纪律注入走插件 TS 扩展桥（`hooks/pre/devflow.ts` → `hosts/omp/extension/index.ts`），不读 `.claude/settings.json` 钩子协议；池 MCP（`.omp-plugin/plugin.json`）按会话 cwd 读 `.claude/devflow.json` 的 `poolDir` 推库路径。派发角色用裸名（developer 等 8 角色）；外来角色 scout/task/sonic/reviewer/security-reviewer 已登记 `.claude/agent-whitelist`。lessons 目录 `.claude/lessons/`。git 钩子四件套在 `.git/hooks/`（与客户端无关）。插件更新后 hooks/扩展需重启会话生效。
