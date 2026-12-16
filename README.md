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

## 常用命令（在仓库根目录执行）

```bash
bun zh-cn/scripts/extract.ts
bun zh-cn/scripts/translate.ts
bun zh-cn/scripts/apply.ts
bun zh-cn/scripts/verify.ts            # --strict 有残留/守恒违例时退出码 1
bun test zh-cn/test/pipeline.test.ts
```
