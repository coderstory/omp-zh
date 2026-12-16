#!/usr/bin/env bun
/**
 * translate — 词典维护入口。
 * 无参：产 pending.json（$stage 注明快照时机；scope 内未翻候选去重 + file:line 上下文，供人工/LLM 翻译）。
 * --merge <file>：把 {en: zh} 译文回填 dict.json，逐条校验占位符多重集守恒，违例整批拒绝并列明细。
 * 用法: bun zh-cn/scripts/translate.ts [--merge zh-cn/dict/translations.json]
 */
import * as path from "node:path";
import { ASSET_ROOT, dictLookup, extractScope, loadConfig, loadDict, placeholderViolation } from "./extract";

const argv = process.argv;
const dictPath = path.join(ASSET_ROOT, "dict/dict.json");
const dict = await loadDict();
const cfg = await loadConfig();

const mergeIdx = argv.indexOf("--merge");
if (mergeIdx >= 0) {
	const mergeFile = argv[mergeIdx + 1];
	if (!mergeFile) {
		console.error("--merge 需要一个 JSON 文件参数（{en: zh}）");
		process.exit(2);
	}
	const incoming: Record<string, string> = await Bun.file(path.resolve(mergeFile)).json();
	const violations: string[] = [];
	for (const [en, zh] of Object.entries(incoming)) {
		if (typeof zh !== "string" || zh.trim() === "") {
			violations.push(`"${en}": 译文为空或非字符串`);
			continue;
		}
		const bad = placeholderViolation(en, zh);
		if (bad) violations.push(`"${en}" → "${zh}": 占位符不守恒 ${bad}`);
	}
	if (violations.length > 0) {
		console.error(`拒绝回填：${violations.length} 条违例（词典未改动）`);
		for (const v of violations) console.error(`  ${v}`);
		process.exit(1);
	}
	Object.assign(dict.entries, incoming);
	await Bun.write(dictPath, `${JSON.stringify(dict, null, "\t")}\n`);
	console.log(
		`merged: ${Object.keys(incoming).length} entries → dict/dict.json (total ${Object.keys(dict.entries).length})`,
	);
} else {
	const candidates = await extractScope(cfg.scope);
	const pending = new Map<string, { en: string; ctx: string[] }>();
	for (const c of candidates) {
		if (dictLookup(dict, c.file, c.en) !== undefined) continue;
		const item = pending.get(c.en) ?? { en: c.en, ctx: [] };
		item.ctx.push(`${c.file}:${c.line}`);
		pending.set(c.en, item);
	}
	const out = path.join(ASSET_ROOT, "artifacts/pending.json");
	const artifact = {
		$stage:
			"translate 阶段快照：反映当前工作区文本（apply 前=英文待翻队列；apply 后重提取为已译 CJK，词典按英文键不命中，勿当未翻输入）",
		pending: [...pending.values()],
	};
	await Bun.write(out, `${JSON.stringify(artifact, null, "\t")}\n`);
	console.log(`pending: ${pending.size} unique (${candidates.length} candidates) → artifacts/pending.json`);
}
