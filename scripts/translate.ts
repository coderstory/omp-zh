#!/usr/bin/env bun
/**
 * translate — 词典维护入口。
 * 无参：产 pending.json（$stage 注明快照时机；scope 内未翻候选去重 + file:line 上下文，供人工/LLM 翻译）。
 * --merge <file>：把 {en: zh} 译文回填 dict.json，逐条校验占位符多重集守恒，违例整批拒绝并列明细。
 * --since <ref>：差分模式，产 new-strings.json（ref..HEAD 新增且词典未覆盖的文案，翻译后经 --merge 回填）。
 * 用法: bun zh-cn/scripts/translate.ts [--merge zh-cn/dict/translations.json] [--since <ref>]
 */
import * as path from "node:path";
import { $ } from "bun";
import { ASSET_ROOT, ROOT, dictLookup, extractFromText, extractScope, loadConfig, loadDict, placeholderViolation } from "./extract";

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
} else if (argv.includes("--since")) {
	// --since <ref>：差分模式。对比 ref..HEAD 两个上游提交版本的 scope 文件，
	// 只收集「本次更新新增且词典未覆盖」的英文文案 → artifacts/new-strings.json。
	// 用提交版本而非工作区，避免 apply 已翻文本混入差分。
	const ref = argv[argv.indexOf("--since") + 1];
	if (!ref) {
		console.error("--since 需要一个 git ref 参数（上次同步点，如提交哈希）");
		process.exit(2);
	}
	const headIdx = argv.indexOf("--head-ref");
	const headRev = headIdx >= 0 ? (argv[headIdx + 1] ?? "HEAD") : "HEAD";
	if (headIdx >= 0 && !argv[headIdx + 1]) {
		console.error("--head-ref 需要一个 git ref 参数（差分对比的新版本，默认 HEAD）");
		process.exit(2);
	}
	const changed = (await $`git diff --name-only ${ref}..${headRev}`.cwd(ROOT).quiet().text())
		.split("\n")
		.filter(Boolean);
	const scopeIdx = argv.indexOf("--scope");
	const scope = scopeIdx >= 0 ? (argv[scopeIdx + 1] ?? "").split(",").filter(Boolean) : cfg.scope;
	if (scopeIdx >= 0 && scope.length === 0) {
		console.error("--scope 需要至少一个文件或目录（逗号分隔）");
		process.exit(2);
	}
	const prefixes = scope.map(s => s.replace(/\/+$/, ""));
	const pending = new Map<string, { en: string; ctx: string[] }>();
	const exemptRes = cfg.exempt.map(p => new RegExp(p));
	let files = 0;
	for (const rel of changed) {
		if (!prefixes.some((p) => rel === p || rel.startsWith(`${p}/`))) continue;
		if (!/\.(ts|tsx|txt)$/.test(rel)) continue;
		const hasOld = (await $`git cat-file -e ${ref}:${rel}`.cwd(ROOT).quiet().nothrow()).exitCode === 0;
		const oldText = hasOld ? await $`git show ${ref}:${rel}`.cwd(ROOT).quiet().text() : "";
		const hasNew = (await $`git cat-file -e ${headRev}:${rel}`.cwd(ROOT).quiet().nothrow()).exitCode === 0;
		if (!hasNew) continue; // 上游删除的文件：无新文案可提取
		const newText = await $`git show ${headRev}:${rel}`.cwd(ROOT).quiet().text();
		const oldSet = new Set(extractFromText(rel, oldText).map((c) => c.en));
		for (const c of extractFromText(rel, newText)) {
			if (oldSet.has(c.en)) continue;
			if (dictLookup(dict, c.file, c.en) !== undefined) continue;
			if (exemptRes.some(re => re.test(c.en))) continue;
			const item = pending.get(c.en) ?? { en: c.en, ctx: [] };
			item.ctx.push(`${c.file}:${c.line}`);
			pending.set(c.en, item);
		}
		files++;
	}
	const head = (await $`git rev-parse ${headRev}`.cwd(ROOT).quiet().text()).trim();
	const out = path.join(ASSET_ROOT, "artifacts/new-strings.json");
	await Bun.write(
		out,
		`${JSON.stringify({ $since: ref, $head: head, $stage: "差分队列：ref..HEAD 新增且词典未覆盖的英文文案，翻译后经 translate --merge 回填", pending: [...pending.values()] }, null, "\t")}\n`,
	);
	console.log(`new-strings: ${pending.size} unique（${ref}..${files} 个翻译面文件）→ artifacts/new-strings.json`);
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
