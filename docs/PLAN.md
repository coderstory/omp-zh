# omp 源码级汉化方案（fork: omp-zh）

基线：can1357/oh-my-pi @ b9a42ec (v19.7.0)，本地 clone 于 `D:/project/omp-zh`。
环境已验证：Bun 1.4.5 + `bun install` + `gen:prompts` + npm 预编译 native addon
（`@oh-my-pi/pi-natives-win32-x64@19.7.0`，免 Rust/Bazel）→ `--smoke-test` ok，
UI 测试基线绿（keys/composer 342 pass、dock 56 pass、model-picker 15 pass）。

## 1. 总体路线：持久化词典 + AST codemod（不做运行时 i18n 框架）

直接改源码字符串（满足"源码级"），但翻译资产独立存放在 `zh-cn/` 目录，
用 AST 精确改写而非文本正则。上游迭代时重跑流水线即可自适应（§5）。

```mermaid
flowchart LR
  A[extract 提取候选] --> B[zh-cn/dict/dict.json 词典]
  B --> C[translate 批量翻译+术语表]
  C --> D[apply AST 精确替换\n源码+测试断言]
  D --> E[verify 残留扫描+类型+测试+smoke]
  E --> F[build gen:bundle / 可选编译二进制]
  G[上游 git pull] --> H[sync 差异报告] --> A
```

### 为什么不是另外两条路
- 运行时 i18n 层（t() 包所有字符串）：改动面 = 全量调用点重写，与上游每次
  merge 都冲突，且用户要的是源码级。否决。
- 纯文本 sed 替换：无法区分「显示文案」与「功能字符串」（路径、正则、协议
  字段、枚举值），必然破坏功能。否决。

## 2. 翻译边界（不能影响功能的核心）

### 翻译（白名单，按 AST 上下文判定）
| 面 | 位置 | 规模 |
|---|---|---|
| TUI 组件文案/JSX 文本/属性 | `coding-agent/src/ui/**`（text/title/label/placeholder/aria/menu label） | ~190 文件 |
| 样式层拼行文案 | `ui/styles/**`（模板串中的英文片段） | ~160 文件 |
| 视图模型/控制器提示 | `modes/view-model/**`、`modes/controllers/**`、`modes/interactive/**` 的显示串 | ~75 文件 |
| 设置面板 | 707 个注册设置的 `ui.label/description`、SETTINGS_PAGES、enum options label | 集中 |
| slash 命令描述 | `slash-commands/**` description（92 条）+ 交互提示 | 集中 |
| CLI help | `cli/command-help.ts`（集中）+ 各 command 的 args/flags description（381 条）+ `utils/cli.ts` 的 USAGE/FLAGS 等标题 | 集中 |
| 欢迎/提示 | `ui/welcome/tips.txt`（35 条，含 `{key:…}` 占位符须保留）、setup 向导 | 小 |
| 工具卡片动词 | `ui/tools/**` 的显示动词（Create/Edit/Move/Delete…） | 小 |

### 永不翻译（黑名单，AST 级排除）
- `src/prompts/**`（119 个工具描述 md + 系统提示）→ 面向模型，翻了伤工具调用准确率；不属于"界面"。
- 功能标识符：工具名/命令名/配置键/`role="omp.*"`/`status="running"` 等枚举/
  keybinding id/事件名/URL/路径/正则/JSON 字段名/`id:`、`key:`、`value:`、`name:` 属性。
- **settings 的 `ui.group` 与 TAB_GROUPS**：英文分组名是排序键
  （`getSettingsForTab` 用 `order.indexOf(def.group)`）。方案：group 字面量不动，
  在渲染处（settings.tsx 标题行）过词典映射显示。
- 测试 fixture 里的输入数据（jsonl、协议样本）——只改「断言期望值」，不改输入。

### 审计后改判（原「默认保留」项，证据已核）
- 工具 `readonly label = "Bash"` 等（27 处）：**裁定可翻**。
  rpc-mode.ts:1163 的 label 仅是显示回落（`tool.label || name`）；
  rpc-mode.ts:1294 的 `labels.includes` 校验是 ask 对话框选项回传（同源渲染
  同源回传，翻译后两侧一致）；tool-block.tsx 的 label 只进标题/aria，无等值分支。
  唯一约束：同一会话内 label 必须稳定（翻译在源码级，天然满足）。

### 审计新增裁定（证据已核）
- `ui/styles/panels/mcp-add-wizard.ts:78`：`row.key === "Name"` 是**显示串当逻辑键**。
  翻 key 必须同步改此比较（apply 的「等值比较联动」规则覆盖：凡词典命中的串出现在
  `=== / !== / includes / startsWith` 比较中，两侧一起替换）。
- `ui/styles/panels/approval-dialog.ts:64`：`id === "deny"` 判 id、label 才是显示——
  id 不动，label 可翻。styles/tools/frame.ts 的 `case "error"` 等同理（status 枚举不动）。
- `ui/dock/jobs.tsx:148` `return "queued"`：jobTail 显示串，可翻；
  同文件 235 行 `status="queued"` 是枚举，不动。两处同词不同角色，AST 上下文区分。
- `tool-block.tsx:710` `detail: "running"`：显示串可翻；
  `state === "running"`（205/486 行）是状态枚举，不动。
- `utils/cli.ts` 标题（USAGE/FLAGS/COMMANDS/ARGUMENTS/EXAMPLES）：可翻；
  `cli-help.test.ts` 中的 usage 片段断言（如 `[FLAGS]`→`[选项]`）由 apply 的
  testSync 同步更新；`cli-command-metadata.test.ts` 钉的是 metadata==constructor
  一致性。P0 批次实际含 `packages/utils/src/cli.ts` 与
  `packages/utils/test/cli-help.test.ts`。
- `utils/format.ts` 构词函数（pluralize/formatCount/formatAge）：42 个 UI 文件引用。
  函数级改写（中文量词、去复数、"…前"），其 utils 测试断言同步更新——列入 P3 手写清单。
- Rust crates 错误文案（"Is a directory" 等 OS 错误映射）：经 TS 层 fs-error 转显示，
  在 TS 显示层翻译，**不动 Rust**（免 rebuild native，保单文件 exe 路线）。
- slash `acpDescription`（types.ts:139）：ACP 对外协议描述，IDE 端显示。默认同翻
  （宿主 IDE 显示中文合理）；若联调发现对端解析依赖英文再回退，风险低。
- aria（31 处）：TUI 无障碍朗读文本，随文案同翻。

### 审查豁免记录（明确不修）
- `zh-cn/` 流水线脚本使用 `node:fs` 具名导入与同步 `readdirSync`/`statSync`：本地一次性扫描
  工具，无并发/事件循环压力，保持同步实现。
- `verify.ts` 用 `git show` 手拼命令读取基线原文：刻意依赖 git CLI，不引入 git 库依赖。
- `CHANGELOG.md`（fork 变更日志）整体豁免：不纳入 scope，不做汉化也不参与残留扫描。
- 专有名词保留英文：`Shell` 等词条为词典自映射（`Shell → Shell`），不翻译；`API`/`OAuth`/`IRC`/`PID` 同理。

## 3. 流水线（zh-cn/ 目录，全部 Bun 脚本，复用仓库已有 @babel/*）

```
zh-cn/
  README.md              # 目录说明与流水线用法
  config/
    pipeline.json        # scope/testSync/exempt 单一配置
  dict/
    dict.json            # en → zh 主词典（entries + overrides + glossary）
    translations.json    # 回填输入示例/批次译文
  docs/
    PLAN.md              # 本方案文档
  scripts/
    extract.ts           # Babel AST 扫 scope → 候选 {file, span, kind, en, ctx}
    translate.ts         # 生成 pending 队列 / --merge 回填并做占位符守恒校验
    apply.ts             # 按 AST span 精确替换源码与 testSync 断言（同一词典），跑 oxfmt，幂等
    verify.ts            # ① 残留英文报告（exempt 豁免）② 逐文件占位符守恒（--base 可覆盖）
                         #   （仅做 ①②；③ check:types/定向 bun test/--smoke-test/--help 目测由人工另跑）
  test/
    pipeline.test.ts     # 流水线单测（纯函数 + CLI 黑盒）
  artifacts/
    candidates.json      # extract 快照产物（可重生成）
    pending.json         # translate 队列快照（可重生成）
```

关键实现点：
1. **AST 精确替换**：`@babel/parser` 定位 StringLiteral / TemplateLiteral
   quasis / JSXText / JSXAttribute，按 span 原位替换，模板插值 `${…}` 原样保留。
   不重打印整文件（避免 oxfmt 格式漂移），替换后跑 `oxfmt` 归一。
2. **词典键 = 规范化英文 + 上下文类别**：同词多义（"Edit" 动词 vs 名词）按 ctx
   区分；含插值的模板整句入典，占位符重排由译文控制。产物 `zh-cn/artifacts/candidates.json` /
   `zh-cn/artifacts/pending.json` 带 `$stage` 注明快照时机（apply 前=待翻英文，apply 后=已应用态）。
3. **测试同步**：apply 对 `test/**` 只改 expect 期望串（toContain/toBe/toEqual
   的字面量参数，且命中词典），551 处 UI 断言自动跟进；corpus 快照测试本地无
   corpus 自动 skip，不受影响。改完跑定向套件验证，剩余失败人工清（预计少量
   拼接断言）。
4. **CJK 宽度**：TUI 渲染引擎本身按终端 cell 宽度处理中文（native width engine
   已支持），风险集中在 38 处 `padEnd/padStart`（UTF-16 计数）——apply 顺带把
   这些调用点改为 tui 的 `padTo`/`align`（width-aware），CLI help 的
   `utils/cli.ts` 3 处同理（左列是 ASCII flag 名，实际不受影响，仅右列换中文）。
5. **英文构词函数**：`formatDuration/pluralize/formatCount/formatAge` 等输出
   "2 running"/"3 files" 类英文——单独列入词典的「函数级改写」清单，中文化
   量词逻辑（去复数 s），这是少量手写点而非 codemod。

## 4. 验证与构建（每批次收口必跑）

1. `bun run check:types`（coding-agent + utils + tui，行为不变的最低门槛）
2. 定向测试：`bun test test/ui/<本批目录>` + 被改函数的既有测试文件
3. `bun src/cli.ts --smoke-test`（worker/daemon 全链路）
4. `--help` / settings 面板 / welcome 实跑目测（TUI 用 PTY 驱动截图）
5. 残留扫描：verify 输出白名单内未翻英文清单（应为 0 或显式豁免）
6. 构建：`bun run gen:bundle`（dist 产物）；可选 `bun build --compile` 单文件
   exe（native addon 外置，沿用 ~/.omp/natives 缓存）

## 5. 上游迭代自适应

- fork 维护 `main`（跟随上游）+ `zh-cn`（汉化分支）两分支；词典与流水线只在
  zh-cn 分支。上游更新：`git merge upstream/main` → 冲突即字典重放点。
- 更稳的路径（推荐）：**zh-cn 分支只存 zh-cn/ 资产，源码保持上游原样**；
  每次更新后对干净源码重跑 apply（幂等 codemod），git 冲突面≈0。
- sync 报告三类问题，均带 file:span 定位：
  - **新增**：上游新文案 → 进翻译队列；
  - **变更**：英文原文改了 → 旧译文挂起，重翻确认；
  - **孤儿**：文案删除 → 词典标记废弃（保留供回溯）。
- 失配诊断：apply 遇到 span 对不上（上游重构）→ 输出具体文件/旧串/新上下文，
  人工 5 分钟内可裁决；verify 的测试失败清单同样按「断言残留英文」归类。

## 6. 实施批次（每批 = extract→translate→apply→verify 闭环）

| 批 | 范围 | 验收 |
|---|---|---|
| P0 | zh-cn/scripts 流水线骨架 + 试点：welcome/tips + SETTINGS_PAGES + command-help.ts | 试点测试绿 + smoke ok + help 目测中文 |
| P1 | ui/** + styles/**（组件与拼行文案，最大面） | test/ui 定向全绿 |
| P2 | 设置 707 项 + slash 92 条 + CLI args/flags 381 条 + setup 向导 | settings/help 测试绿 |
| P3 | view-model/controllers 提示、错误/通知文案、构词函数、pad* 宽度点 | 相关测试绿 + PTY 目测 |
| P4 | sync/build 脚本收尾 + 全量 verify + 可选 exe | 残留=豁免集，构建产物可跑 |

翻译产能：词典去重后预计 3–5k 条独立文案；LLM 批量初翻 + 术语表
（model/agent/session/token/commit 等保留英文或统一译名）+ 抽查。

## 7. P1 集成批次状态（2026-12-16）

- 已合并 settings(1482) / slash-cli(647) / modes(1272) / uistyles(537+292 overrides) 到
  `dict.json`（总 4046 entries、293 overrides），冲突 6 条记 `evidence/zh-dict-conflicts.log`。
- `pipeline.json` scope 已扩到 ui/(含 styles)、modes、config、slash-commands、commands；apply 幂等落盘。
- `verify --strict` 尚未清零：非 strict 输出残留 6831 条（归 evidence，下一批待翻）；
  `verify.ts` 仅做残留扫描+占位符守恒（文件级基线）。
- 定向测试：`zh-cn/test/pipeline.test.ts` 12 绿；`--smoke-test` ok；扩面后 ui/modes/cli 等
  测试仍有大量“英文断言未同步/译文副作用/宽度”失败，分类日志归档 evidence，留待后续批次统一清理。