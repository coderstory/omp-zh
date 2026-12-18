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
import { extractFromText, extractScope, loadConfig } from "./extract";
import { argValue, hasFlag, isValidArgValue, splitScopeList } from "./lib/cli";
import { dictLookup, loadDict, placeholderViolation, saveDict } from "./lib/dict";
import { SCANNABLE, writeJsonAtomic } from "./lib/fsx";
import { readGitTexts } from "./lib/git";
import { SOURCE_ROOT, artifactPath } from "./lib/paths";

export async function runTranslate(args: string[]): Promise<number> {
	const dict = await loadDict();
	const cfg = await loadConfig();

	if (hasFlag(args, "--merge")) {
		const mergeFile = argValue(args, "--merge");
		if (!isValidArgValue(mergeFile)) {
			console.error("--merge 需要一个 JSON 文件参数（{en: zh}）");
			return 2;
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
			return 1;
		}
		Object.assign(dict.entries, incoming);
		await saveDict(dict);
		console.log(
			`merged: ${Object.keys(incoming).length} entries → dict/dict.json (total ${Object.keys(dict.entries).length})`,
		);
	} else if (hasFlag(args, "--since")) {
		// --since <ref>：差分模式。对比 ref..HEAD 两个上游提交版本的 scope 文件，
		// 只收集「本次更新新增且词典未覆盖」的英文文案 → artifacts/new-strings.json。
		// 用提交版本而非工作区，避免 apply 已翻文本混入差分。
		const ref = argValue(args, "--since");
		if (!isValidArgValue(ref)) {
			console.error("--since 需要一个 git ref 参数（上次同步点，如提交哈希）");
			return 2;
		}
		// 默认 HEAD 只在「没写 --head-ref」时生效；写出来却缺值是用法错误，不再兜回 HEAD。
		let headRev = "HEAD";
		if (hasFlag(args, "--head-ref")) {
			const headArg = argValue(args, "--head-ref");
			if (!isValidArgValue(headArg)) {
				console.error("--head-ref 需要一个 git ref 参数（差分对比的新版本，默认 HEAD）");
				return 2;
			}
			headRev = headArg;
		}
		let scope = cfg.scope;
		if (hasFlag(args, "--scope")) {
			const scopeRaw = argValue(args, "--scope");
			const entries = isValidArgValue(scopeRaw) ? splitScopeList(scopeRaw) : [];
			if (entries.length === 0 || entries.some(s => s === "")) {
				console.error("--scope 需要至少一个文件或目录（逗号分隔）");
				return 2;
			}
			scope = entries;
		}
		const changed = (await $`git diff --name-only ${ref}..${headRev}`.cwd(SOURCE_ROOT).quiet().text())
			.split("\n")
			.filter(Boolean);
		const prefixes = scope.map(s => s.replace(/\/+$/, ""));
		const exact = new Set(prefixes);
		const targets = changed.filter(
			rel => (exact.has(rel) || prefixes.some(p => rel.startsWith(`${p}/`))) && SCANNABLE.test(rel),
		);
		// 两侧版本文本一次 cat-file --batch 取齐（逐文件 spawn git show 的进程开销巨大）；按下标对齐回 targets 顺序。
		const texts = await readGitTexts(SOURCE_ROOT, targets.flatMap(rel => [`${ref}:${rel}`, `${headRev}:${rel}`]));
		const pending = new Map<string, { en: string; ctx: string[] }>();
		const exemptRes = cfg.exempt.map(p => new RegExp(p));
		let files = 0;
		for (let i = 0; i < targets.length; i++) {
			const rel = targets[i]!;
			const newText = texts[i * 2 + 1];
			if (newText === undefined) continue; // 上游删除的文件：无新文案可提取
			const oldText = texts[i * 2] ?? "";
			const oldSet = new Set(extractFromText(rel, oldText).map(c => c.en));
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
		const head = (await $`git rev-parse ${headRev}`.cwd(SOURCE_ROOT).quiet().text()).trim();
		await writeJsonAtomic(artifactPath("new-strings.json"), {
			$since: ref,
			$head: head,
			$stage: "差分队列：ref..HEAD 新增且词典未覆盖的英文文案，翻译后经 translate --merge 回填",
			pending: [...pending.values()],
		});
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
		const artifact = {
			$stage:
				"translate 阶段快照：反映当前工作区文本（apply 前=英文待翻队列；apply 后重提取为已译 CJK，词典按英文键不命中，勿当未翻输入）",
			pending: [...pending.values()],
		};
		await writeJsonAtomic(artifactPath("pending.json"), artifact);
		console.log(`pending: ${pending.size} unique (${candidates.length} candidates) → artifacts/pending.json`);
	}
	return 0;
}

if (import.meta.main) process.exit(await runTranslate(process.argv.slice(2)));
