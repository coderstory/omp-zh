---
slug: adapt-19-8-14
type: tech
need_id: 65
version: 1
title: "上游 19.8.14 适配方案（need#65）"
updated: 2026-12-24 13:28:35 +0800
---
# 上游 19.8.14 适配方案

## 背景
682 提交 / 132 翻译面文件。只读研判逐条核验 69 条动态规则：54 可命中、12 已应用、2 optional、1 死规则；patch-target.ts 全部结构锚点（settings-defs/settings.tsx/thinking-display/wire toolIntentLabel）原样存在，脚本零改动。

## 改动（两个 config 文件，<10 行）
1. config/dynamic-patches.json：删除 eval.ts 整块（from=describe("Short transcript label.") 已被上游 d9e4c21738 有意修剪 pruned low-contribution tool prompt chrome；死规则跟随上游删除）。
2. config/settings-groups.json：groups 补 "Beta": "测试版"（上游 providers tab 新分组，settings-defs.ts:144；漏配设置页显示英文）。

## 取舍
- eval.ts 删规则 vs 重挂 describe 到裸 type：选删除。上游有意修剪该描述；title 参数仍可用，中文指引由系统提示词全局语言指令覆盖；重挂违背上游修剪意图、增加维护面。
- Beta 措辞「测试版」：与既有分组映射风格一致。

## 验证
1. bun test test/patch-target.test.ts 全绿。
2. bun run.ts adapt --proxy http://127.0.0.1:10808 通过 patch-target 停在差分队列。
3. 会话内翻译新文案（约 60-120 条，集中 changed-default 默认值变更向导 / dose 命令 / btw aside 双 Enter）→ 重跑 adapt：apply→verify（占位符守恒 0 违例）→test 全绿→build→install。

## 风险
- 删 eval title 描述后模型不再看到该参数中文指引（影响低，全局语言指令覆盖）。
- 新文案量级为研判估计，实际以差分队列为准。