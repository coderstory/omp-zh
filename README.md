# zh-cn —— omp 源码级汉化流水线

本目录存放 omp-zh fork 的全部汉化资产与流水线脚本：词典、配置、AST 提取/替换/校验脚本及自测。
汉化方式不是运行时 i18n 框架，而是用词典驱动 AST codemod 直接改写源码与测试断言中的显示文案，
因此上游更新后可重跑流水线自适应。

## 目录结构

| 路径 | 作用 |
|---|---|
| `config/pipeline.json` | 流水线单一配置：`scope`（翻译面：源码文件/目录）、`testSync`（断言同步测试面）、`exempt`（残留扫描豁免正则） |
| `dict/dict.json` | 主词典：`entries`（英文→中文全局键）、`overrides`（`"文件路径::英文"`→中文，按文件覆盖同词多义/显示层保留）、`glossary`（术语表） |
| `dict/translations.json` | 回填译文示例/批次文件 |
| `docs/PLAN.md` | 汉化方案、翻译边界（白名单/黑名单）、架构决策与批次记录 |
| `scripts/extract.ts` | 用 `@babel/parser` 扫 `scope` 提取候选文案（字符串/模板文本段/JSX 文本与文案属性/tips 行），产出 `artifacts/candidates.json` |
| `scripts/translate.ts` | 无参生成 `artifacts/pending.json` 待翻队列；`--merge <file>` 回填词典并做占位符守恒校验 |
| `scripts/apply.ts` | 按词典对 `scope` 源码和 `testSync` 断言做 AST 原位替换（模板插值保留），改动 TS 跑 `oxfmt`，幂等 |
| `scripts/verify.ts` | ① 残留英文扫描（`exempt` 豁免）；② 逐文件占位符守恒（基线 `git merge-base HEAD main`，可用 `--base` 覆盖） |
| `test/pipeline.test.ts` | 流水线自测（纯函数 + CLI 黑盒） |
| `artifacts/candidates.json` | extract 阶段快照产物（可重生成） |
| `artifacts/pending.json` | translate 阶段快照产物（可重生成） |

## 常用命令（在 zh-cn 目录执行）

```bash
bun run.ts prepare                     # 仅拉取 main 分支到 target（默认 --depth 1；本地走 10808 代理，同步后自动加深历史并打印变更审查报告）
bun run.ts diff                       # 按上次同步标记复查变更报告（提交清单 + 翻译面变更文件）
bun run.ts extract
bun run.ts translate                  # 生成待翻队列；--since <ref> 生成提交区间差分新文案队列
bun run.ts translate --merge <file>   # 回填译文词典（占位符守恒校验）
bun run.ts apply --no-fmt              # 或默认带 oxfmt 格式化
bun run.ts verify                      # --strict 有残留/守恒违例时退出码 1
bun run.ts patch                       # 打设置分组/动态模板中文补丁（prepare 会自动调用）
bun run.ts adapt --desktop             # 推荐适配流程：同步+审查报告 → 差分新文案队列（未翻完即停，等会话内翻译）→ 应用 → 校验 → 测试 → 构建安装（默认热换装到本机 %LOCALAPPDATA%\omp；--desktop 改为复制到桌面）
bun run.ts install                     # 把 dist/omp-zh.exe 热换安装到 %LOCALAPPDATA%\omp\omp.exe（目标在运行时先改名旧 exe 让位，重启 omp 生效新版）
bun run.ts auto                        # 全自动：同步源码→提取→翻译队列→应用→校验→测试→构建
bun run.ts build --desktop             # 构建 exe 并复制到桌面
bun run.ts test                        # 流水线单测
```

Windows 可直接双击 `run.bat`（无参数进入中文编号菜单，第 1 项为全自动流程），代理固定为
`http://127.0.0.1:10808`（可在环境变量 `OMP_PROXY` 覆盖）。源码扫描范围覆盖 TUI/CLI、设置页、
仪表盘网页（`packages/stats/src/client`）、`collab-web`、浏览器扩展、TUI 库与 metaharness web。

## 推荐的适配方式（在 Claude 会话内完成翻译）

上游更新后不再走 CI，直接在 Claude Code 里说「适配 omp 新版本」即可触发项目级 skill
`.claude/skills/omp-adapt`，流程为：`bun run.ts adapt` 同步源码并打印变更审查报告 →
生成差分新文案队列 `artifacts/new-strings.json` → Claude 会话内直接翻译并写入
`dict/translations.json` → 重跑 `adapt` 自动合并、应用、校验、测试并构建，随后热换安装到
`%LOCALAPPDATA%\omp\omp.exe`（正在运行的旧 exe 先改名让位，重启 omp 生效新版）。
翻译守则（不翻 CSS 类名/色值/品牌名/复数拼接参数、占位符守恒）详见 skill 文档。
