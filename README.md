# omp-zh —— oh-my-pi 源码级汉化流水线

本仓库是 [oh-my-pi](https://github.com/can1357/oh-my-pi)（`omp` CLI）的汉化流水线：不做运行时 i18n，用持久化词典 + AST codemod 直接改写上游 TypeScript/TSX 源码与测试断言中的界面文案。上游源码同步到被忽略的 `target/`，本仓只保存汉化资产、配置、脚本与测试；上游更新后按同一词典重放 `apply` 即完成迁移。

不用运行时 i18n 的原因：omp 没有文案资源层，运行时挂钩必须侵入上游代码，每次更新都要重做；源码级改写把翻译成果沉淀在与上游版本无关的「英文→中文」词典里，上游持续更新时汉化资产零冲突迁移，适配成本只落在新增文案上。

## 快速开始

前提：Windows、[Bun](https://bun.sh)（本机验证版本 1.4.5）与 Git 在 PATH；网络默认走本机代理 `http://127.0.0.1:10808`（见环境变量）。

```bash
bun install          # 仅两个 devDependency：@babel/parser（AST 解析）、oxfmt（格式化）
bun run.ts adapt     # 推荐主流程：同步上游 → 审查 → 合并词典 → 差分队列 → 应用 → 校验 → 测试 → 构建 → 安装
```

`adapt` 在差分队列未翻完时停下等翻译，词典补齐后重跑同一条命令即继续。Git Bash 的 PATH 可能没有 bun，此时用 `run.bat <子命令>`；`run.bat` 无参数进入中文编号菜单（第 1 项为全自动流程 `auto`）。

## 架构与数据流

八个阶段串成一条链，产物全部落在 `artifacts/`，门禁在差分队列处：

```mermaid
flowchart TD
    P["prepare：同步上游到 target/ + 显示层补丁"] -->|"不写 artifacts/last-sync.txt（基线在流程跑完后才推进）"| E["extract：扫 scope 提取候选"]
    E -->|"artifacts/candidates.json"| T["translate --since：差分新文案"]
    T -->|"artifacts/new-strings.json"| Q{"队列归零？"}
    Q -->|"否"| W["停下等会话内翻译，写 dict/translations.json"]
    W -->|"重跑 adapt"| P
    Q -->|"是"| A["apply：词典命中项 AST 原位替换 + oxfmt"]
    A --> V["verify：残留英文扫描 + 占位符守恒"]
    V --> TS["test：流水线单测"]
    TS --> B["build：上游构建 → dist/omp-zh.exe"]
    B --> I["install：热换本机 omp.exe"]
```

`prepare` 首次下载先克隆到同盘临时目录、成功后原子换入 `target/`，clone 失败不会毁掉旧树；基线标记只在队列归零且后续流程全部成功后才推进，中途停下不会漏译。

## adapt 主流程（时序）

一次适配的完整往返，含「停下等翻译 → 重跑恢复」两段：

```mermaid
sequenceDiagram
    participant U as 用户/会话
    participant R as run.ts
    participant G as target 仓
    participant D as 词典
    participant A as artifacts
    U->>R: bun run.ts adapt
    R->>G: prepare 同步上游 + 显示层补丁
    R-->>U: 变更审查报告（提交清单 + 翻译面变更文件）
    R->>D: translate --merge dict/translations.json（守恒违例整批拒绝）
    R->>A: translate --since 上次基线 → new-strings.json
    alt 队列非零
        R-->>U: 停下：还有 N 条新文案未翻译（基线不推进）
        U->>D: 会话内翻译，按 {"英文":"中文"} 写 translations.json
        U->>R: 重跑 adapt，自动合并并继续
    else 队列归零
        R->>G: apply → verify → test → build → install
        R->>A: 全部成功后才写 last-sync.txt 推进基线
    end
```

首次同步没有基线（或基线指向的提交已被 `--force` 重新克隆冲掉）：本轮不做差分，后续流程跑完才建立基线，下次 `adapt` 起才有差分队列。

## 词典与配置

词典是唯一闸门：`extract` 只产候选，`apply` 只替换词典命中项；四份配置各管一段判定面：

```mermaid
flowchart LR
    TR["dict/translations.json<br/>会话翻译回填 {en: zh}"] -->|"translate --merge 守恒校验"| EN["dict.json entries<br/>全局 英文→中文"]
    OV["dict.json overrides<br/>键 = 文件路径::英文"] -->|"优先于 entries"| LK["dictLookup 裁决"]
    EN --> LK
    GL["dict.json glossary 术语表"] -.->|"供翻译统一术语"| TR
    LK -->|"命中才替换"| AP["apply"]
    LK -.->|"未命中不动"| AP
    PC["config/pipeline.json<br/>scope / testSync / exempt"] --> AP
    LX["config/lexicon.json<br/>10 个词法名单字段"] --> AP
    SG["config/settings-groups.json<br/>64 条设置分组映射"] --> PT["patch-target 显示层补丁"]
    DP["config/dynamic-patches.json<br/>15 组 49 条 verbatim 规则"] --> PT
```

`overrides` 按文件裁决同词多义与显示层保留（含英文→英文自映射，用于协议值比较串还原）；`pipeline.json` 的 `exempt` 只豁免 verify 的残留扫描，不影响替换；`dynamic-patches.json` 承担词典覆盖不了的整段源码补丁（含面向模型的 prompts 文案改写）。

## 共享层 scripts/lib/

四个阶段脚本只留各自语义，路径/遍历/解析/词典/词法/git/参数/补丁八类公共能力收口在 lib：

```mermaid
flowchart LR
    EX["extract.ts"] --> AST["ast"]
    AP["apply.ts"] --> AST
    EX --> DICT["dict"]
    AP --> DICT
    TR["translate.ts"] --> DICT
    VE["verify.ts"] --> DICT
    TR --> GIT["git"]
    VE --> GIT
    EX --> FSX["fsx"]
    AP --> FSX
    TR --> FSX
    VE --> FSX
    EX --> LEX["lexicon"]
    AP --> LEX
    VE --> LEX
    PT["patch-target.ts"] --> PATCH["patch"]
    PT --> LEX
    EX --> PATHS["paths"]
    AP --> PATHS
    TR --> PATHS
    VE --> PATHS
    EX --> CLI["cli"]
    AP --> CLI
    TR --> CLI
    VE --> CLI
    RUN["run.ts"] --> CLI
    RUN --> FSX
    RUN --> PATHS
```

各模块的职责与存在理由：`paths` 统一资产根/源码根（`OMP_ASSET_ROOT`、`OMP_SOURCE_ROOT` 可覆盖）；`ast` 收口三个热点——解析结果有界 LRU 缓存（同文本只解析一次）、行号二分索引、显式栈遍历不爆栈；`fsx` 的 `walkFiles` 保 Node 递归 readdir 枚举序——**不能排序也不能换 withFileTypes**，候选顺序是行为契约，`lib.test.ts` 逐位对抛老实现钉住；原子写用临时文件 + rename 且文件名含 pid + 进程序号，同进程并发写同一路径互不踩踏，目标文件被外部进程占用导致 rename 报 EPERM/EBUSY 时退避重试后回退直接拷贝；`git` 用单进程 `cat-file --batch` 按 size 精确切字节，替代逐文件 spawn；`cli` 统一 `--flag value` 与 `--flag=value` 口径；`patch` 锚点唯一命中校验 + 函数式替换（译文里的 `$&` 等不被当替换模式展开），失配立即抛错——补丁静默丢失比失败更糟。

## 测试断言同步（testSync）

`apply` 改测试期望值时有一条保护判定链，fixture 输入数据绝不能被汉化：

```mermaid
flowchart TD
    C["testSync 面候选字面量"] --> F{"fixture / 输入数据？"}
    F -->|"是：保护集命中、it.each 输入列"| SKIP["保持英文原文"]
    F -->|"否：断言期望"| K{"词典命中？"}
    K -->|"否"| SKIP
    K -->|"是"| CF{"配置夹具结构（YAML/JSON）？"}
    CF -->|"是"| SKIP
    CF -->|"否"| BR["按形态替换：模板首段子串 / 后续段整段命中 / 正则纯文本片段整串命中"]
    BR --> WR["原子写回 + oxfmt 归一"]
```

`it.each` 表末列只有真正喂给 matcher 的期望实参才同步；`it/test/describe` 标题只做等值保护。占位符守恒由 `translate --merge` 与 `verify` 双检（见下节）。

## 持久补丁资产 plugin-patches/

omp 插件市场自动更新会把 cache 里的插件**整目录替换并删除旧树**，直接改 cache 的修复不持久；修复因此落成本仓 git 跟踪的声明式锚点补丁，会话启动自检自动重放：

```mermaid
sequenceDiagram
    participant M as 插件市场
    participant C as 插件 cache
    participant S as 会话启动自检
    participant R as replay.py
    M->>C: autoUpdate 整目录替换、删旧树
    Note over C: 落在 cache 的手工修复全部丢失
    S->>R: replay.py --check
    alt 未应用
        R->>C: 按版本段数值排序定位最新插件目录，重放 devflow.json 锚点补丁 + harness.py 回归夹具
        R-->>S: 恢复完成并回报
    else 锚点失配（上游改了结构）
        R-->>S: 报错退出，只告警不硬改，需人工核对 devflow.json
    else 已应用
        R-->>S: 静默跳过（幂等）
    end
```

自检由 `.omp/extensions/plugin-patch-selfcheck.ts` 在每次会话启动时触发，子会话不重复；自检自身失败（python 缺失/超时）放行不阻断会话。手动重放：`python plugin-patches/replay.py`（`--check` 只体检不写盘）。背景与路线取舍详见 `plugin-patches/README.md`。

## 目录结构

| 路径 | 作用 |
|---|---|
| `run.ts` / `run.bat` | 唯一总入口（子命令分发）/ Windows 启动器（无参中文菜单） |
| `scripts/{extract,translate,apply,verify}.ts` | 四个阶段脚本，均导出 `runXxx(args)` 可 import 无副作用 |
| `scripts/patch-target.ts` | 显示层补丁：设置分组中文映射 + verbatim 规则（prepare 后自动幂等应用） |
| `scripts/lib/` | 共享层八模块：`paths` `fsx` `ast` `dict` `lexicon` `git` `cli` `patch` |
| `config/` | `pipeline.json`（scope/testSync/exempt）、`lexicon.json`、`settings-groups.json`、`dynamic-patches.json` |
| `dict/dict.json` | 主词典：entries 11699 / overrides 342 / glossary 20 |
| `dict/translations.json` | 会话内翻译回填文件（现 1399 条），由 `--merge` 并入词典 |
| `test/` | 十二个测试文件 74 条用例（见下表） |
| `plugin-patches/` | devflow 插件持久补丁：`devflow.json`、`replay.py`、`harness.py`、`README.md` |
| `.omp/extensions/plugin-patch-selfcheck.ts` | 会话启动补丁自检扩展 |
| `docs/PLAN.md` | 汉化方案、翻译边界与批次记录 |
| `target/` `artifacts/` `dist/` `tmp/` | 上游克隆 / 流水线快照 / 构建产物 / 临时区（均 gitignore） |

## 命令参考

| 命令 | 作用 |
|---|---|
| `bun run.ts prepare [--repo owner/name] [--ref main] [--depth 1] [--force] [--proxy url]` | 同步上游到 `target/`，打补丁（不推进同步基线；基线只由 `adapt` 在新文案全部入典且流程跑完后推进） |
| `bun run.ts diff [--ref main]` | 按上次同步标记复查变更报告 |
| `bun run.ts patch` | 单独打显示层补丁（幂等） |
| `bun run.ts extract [--scope a.ts,b.ts]` | 提取候选 → `artifacts/candidates.json` |
| `bun run.ts translate [--merge <file>] [--since <ref>]` | 待翻队列 / 回填词典 / 差分新文案队列 |
| `bun run.ts apply [--scope ...] [--no-fmt]` | 应用词典到源码与测试断言（幂等） |
| `bun run.ts verify [--strict] [--base <ref>] [--scope ...]` | 残留扫描 + 占位符守恒；`--strict` 有违例退 1 |
| `bun run.ts all` | extract → apply → verify |
| `bun run.ts auto [--strict] [--no-build] [--no-fmt] [--desktop]` | 全自动：同步 → 提取 → 队列 → 应用 → 校验 → 测试 → 构建 |
| `bun run.ts adapt [--strict] [--no-build] [--no-fmt] [--desktop]` | 推荐主流程（见时序图），默认构建后热换安装 |
| `bun run.ts test` | 流水线单测（与 `bun run test` 等价，清单从 package.json 单一来源解析） |
| `bun run.ts build [--desktop]` | 唯一构建入口 → `dist/omp-zh.exe`；`--desktop` 复制到桌面 |
| `bun run.ts install` | 热换 `%LOCALAPPDATA%\omp\omp.exe`（运行中旧 exe 先改名让位，重启生效） |
| `bun run.ts status` | 查看目录/词典/配置状态 |

环境变量：

| 变量 | 作用 |
|---|---|
| `OMP_SOURCE_ROOT` / `OMP_ASSET_ROOT` | 覆盖上游源码根 / 本仓资产根（测试用隔离临时根即靠前者） |
| `OMP_PROXY` | git 代理；优先级 `--proxy` > `OMP_PROXY` > `HTTPS_PROXY` > 默认 `http://127.0.0.1:10808`；`none` 直连 |
| `OMP_DESKTOP_DIR` / `OMP_INSTALL_DIR` | `--desktop` 复制目标 / install 安装目录 |
| `OMP_NO_PAUSE` | run.bat 失败后不暂停 |

坑：`CI=true` 且未显式指定代理时 prepare 走直连，github 可能不可达——CI 环境请传 `--proxy <url>` 或设 `OMP_PROXY`。prepare 还会按 `target/packages/natives` 的版本下载预编译 native 插件，`.node` 内嵌版本戳（`PI_NATIVES_VERSION_STAMP:<版本>`）不匹配即重新同步，避免旧二进制配新源码。

退出码契约：`0` 成功；`1` 逻辑失败/校验违例；`2` 用法或 IO 错误。三处输出文案被测试断言锁住：apply 幂等输出含 `idempotent`、verify 输出 `placeholder conservation: N violations`、translate --merge 违例输出 `拒绝回填`。

## 翻译边界与占位符守恒

不翻的面：`src/prompts/**`（面向模型的提示词）、协议值/枚举/配置键/命令名/正则/路径/URL/事件名——这些串参与程序逻辑比较与外部协议，翻了会直接破坏行为；显示层保留与同词多义写进 `overrides` 按文件裁决。

占位符守恒是硬契约：译文与原文的 `${...}` 插值、`%` 格式化符、数字/插值结构的多重集必须一致。丢一个插值就是运行期坏串，且 AST 替换无法事后发现，所以 `translate --merge` 回填时逐条校验、违例**整批拒绝**（不部分入库），`verify` 再对 `git merge-base HEAD main` 基线逐文件复查兜底。

## 测试

入口 `bun run.ts test`（`runTests` 从 package.json 的 `scripts.test` 解析文件清单，单一来源不漂移）；定向跑单文件用 `bun test test/<file>`。十二个文件共 74 条：

| 文件 | 条数 | 锁住什么 |
|---|---|---|
| `test/pipeline.test.ts` | 15 | 纯函数四组（dictLookup / looksLikeProse / extractFromText / 占位符守恒，零 IO）+ CLI 黑盒（真实 spawn，断言退出码与输出契约） |
| `test/config-backup.test.ts` | 7 | 配置备份/还原黑盒（键级保留模型配置、跨机元数据守卫） |
| `test/lib.test.ts` | 17 | 共享库契约：SpanSet 重叠区间、LineIndex 全位置对抛、walkFiles 枚举序逐位一致、原子写并发、原子写改名占用退避、词法配置校验 |
| `test/git-batch.test.ts` | 3 | readGitTexts 协议：顺序对齐、按 size 切片、缺失 undefined；引用不存在与文件缺失同回 missing，调用方须先校验引用存在 |
| `test/apply-perf.test.ts` | 1 | AppliedKeys.addKey 无条件并入 override-only 键、插入序不变 |
| `test/config-fixture.test.ts` | 2 | isConfigFixtureText 双向：YAML 配置夹具跳过 / 单行文案模板仍替换 |
| `test/each-fixture.test.ts` | 1 | it.each 末列判定：fixture 输入列禁同步 / toThrow 断言列随词典同步 |
| `test/template-quasi.test.ts` | 8 | 多段模板：末段/中段整段命中替换、后续段子串不替换、配置夹具与转义段跳过、幂等 |
| `test/oxfmt-stderr.test.ts` | 3 | oxfmt 整批被 ignore 时 stderr 显式解码与跳过分支 |
| `test/thinking-filter.test.ts` | 5 | 思考套话过滤：「诉求」「掌握/厘清」变体漏判回归、套话后实质句保留、实质内容防误杀 |
| `test/run-orchestration.test.ts` | 9 | run.ts 编排：childEnv 把 bun 所在目录放到子进程 PATH 最前（2 条）；advanceBaseline 基线推进门禁——队列非零、后续流程抛错都不写标记，归零成功才写（3 条）；depsOutOfDate 依赖重装判定——无记录、取不到差异清单、差异含锁文件才重装（4 条） |
| `test/patch-target.test.ts` | 3 | patch-target 回归：目标文件缺失立即报错；settings.tsx 导入锚点在导入列表中间插入新导入名时仍命中且幂等；真实 target 幂等通过 |

CLI 黑盒前提：`target/` 已 prepare（含 git HEAD）；夹具在隔离临时根创建、用后即删，不触碰真实源码与词典。`run.ts` 的 `childEnv`/`advanceBaseline` 与 `patch-target.ts` 的缺文件报错/幂等已由 `run-orchestration.test.ts`、`patch-target.test.ts` 覆盖（后者的幂等用例直接跑真实 `target/`；settings.tsx 导入锚点的夹具用例也在系统临时目录运行，不依赖真实 `target`），构建步骤目前无自动化测试覆盖，发布前手动跑 `verify --strict` + `test` + `build`。