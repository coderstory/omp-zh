#!/usr/bin/env bun
/**
 * verify — 汉化收口检查。
 * ① 重提取 scope，词典未命中的候选即残留（pipeline.json exempt 正则豁免），输出 file:line 清单。
 * ② 占位符守恒复查：scope 展开到文件（含目录条目），逐文件比对基线原文与当前文本的占位符多重集。
 *    基线默认取 git merge-base HEAD origin/main（汉化前上游基线），可用 --base <ref> 覆盖；
 *    浅克隆下本地 main 停留在克隆点，与加深后的 HEAD 可能无公共祖先，故用远端跟踪引用。
 *    候选数量会随 CJK/功能 token 过滤变化，不再用候选数判结构变动。
 * --strict：残留 > 0 或守恒违例 → 退出码 1。
 * 用法: bun zh-cn/scripts/verify.ts [--strict] [--base <ref>] [--scope a.ts,b.ts]
 */
import { $ } from "bun";
import { extractFromText, loadConfig, placeholderConservationViolation, validateScopeEntry } from "./extract";
import { argValue as rawArgValue, hasFlag, isValidArgValue, splitScopeList } from "./lib/cli";
import { dictLookup, loadDict } from "./lib/dict";
import { DEFAULT_CONCURRENCY, mapLimit, walkScopeFiles } from "./lib/fsx";
import { readGitTexts } from "./lib/git";
import { CJK_RE } from "./lib/lexicon";
import { SOURCE_ROOT, relPath } from "./lib/paths";

/** 去掉反引号代码段后仍含英文字母才算英文残留；含 CJK 的文本视为已翻译。 */
function hasResidualEnglish(en: string): boolean {
	if (CJK_RE.test(en)) return false;
	const stripped = en.replaceAll(/`[^`]*`/g, "");
	return /[A-Za-z]/.test(stripped);
}

export async function runVerify(args: string[]): Promise<number> {
	const cfg = await loadConfig();
	const dict = await loadDict();
	const exemptRes = cfg.exempt.map(p => new RegExp(p));

	let badArg = false;
	function argValue(flag: string): string | undefined {
		if (!hasFlag(args, flag)) return undefined;
		const value = rawArgValue(args, flag);
		if (!isValidArgValue(value)) {
			console.error(`verify: ${flag} 需要一个合法参数`);
			badArg = true;
			return undefined;
		}
		return value;
	}

	const scopeRaw = argValue("--scope");
	if (badArg) return 2;
	let scope: string[];
	if (scopeRaw !== undefined) {
		scope = splitScopeList(scopeRaw);
		for (const entry of scope) {
			const bad = validateScopeEntry(entry);
			if (bad) {
				console.error(`verify: 非法 --scope 条目（${bad}）`);
				return 2;
			}
		}
	} else {
		scope = cfg.scope;
	}

	const baseArg = argValue("--base");
	if (badArg) return 2;
	const base = baseArg ?? (await $`git merge-base HEAD origin/main`.cwd(SOURCE_ROOT).quiet().nothrow().then(mb => {
		if (mb.exitCode !== 0) {
			console.error(`verify: 无法计算基线（git merge-base HEAD origin/main 失败）：${mb.stderr.toString().trim()}`);
			return null;
		}
		return mb.text().trim();
	}));
	if (base === null) return 2;
	// 显式 --base 必须先确认引用存在：cat-file --batch 对未知引用按条回 missing 且进程退 0，
	// 引用手误会让基线整片为空、全部文件按「新文件无基线」跳过守恒检查而静默假绿（bug#43）。
	if (baseArg !== undefined) {
		const rev = await $`git rev-parse --verify ${`${baseArg}^{commit}`}`.cwd(SOURCE_ROOT).quiet().nothrow();
		if (rev.exitCode !== 0) {
			console.error(`verify: --base 指定的引用不存在或不是提交（${baseArg}）：${rev.stderr.toString().trim()}`);
			return 2;
		}
	}

	// 单趟逐文件：当前文本只读一次、只解析一次，候选供残留判定，守恒复查紧随其后。
	// 守恒复查必须与提取在同一同步段内执行：after 文本才能命中 lib 解析缓存（间隔其他文件的解析会被 LRU 逐出）。
	// 基线文本一次 cat-file --batch 取齐；AST 由有界 LRU 持有，不囤积整仓。
	const scopeFiles = walkScopeFiles(SOURCE_ROOT, scope);
	const rels = scopeFiles.map(relPath);
	const baseTexts = await readGitTexts(SOURCE_ROOT, rels.map(rel => `${base}:${rel}`));
	const perFile = await mapLimit(scopeFiles, DEFAULT_CONCURRENCY, async (abs, i) => {
		const rel = rels[i]!;
		const afterText = await Bun.file(abs).text();
		const candidates = extractFromText(rel, afterText, dict);
		const beforeText = baseTexts[i];
		const bad = beforeText === undefined ? null : placeholderConservationViolation(rel, beforeText, afterText, dict); // 新文件：无基线可比
		return { candidates, violation: bad === null ? null : `${rel}: ${bad}` };
	});
	const candidates = perFile.flatMap(f => f.candidates);
	const residual = candidates.filter(c => {
		if (dictLookup(dict, c.file, c.en) !== undefined) return false; // 词典命中（含已应用后仍等于键的条目）
		if (!hasResidualEnglish(c.en)) return false;
		return !exemptRes.some(re => re.test(c.en));
	});

	console.log(
		`verify: ${candidates.length} candidates, ${residual.length} residual (exempt patterns: ${exemptRes.length})`,
	);
	for (const c of residual) console.log(`  RESIDUAL ${c.file}:${c.line} [${c.kind}] ${c.en}`);

	const violations = perFile.map(f => f.violation).filter((v): v is string => v !== null);
	console.log(`placeholder conservation: ${violations.length} violations`);
	for (const v of violations) console.log(`  VIOLATION ${v}`);

	if (args.includes("--strict") && (residual.length > 0 || violations.length > 0)) return 1;
	return 0;
}

if (import.meta.main) process.exit(await runVerify(process.argv.slice(2)));