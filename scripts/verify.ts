#!/usr/bin/env bun
/**
 * verify — 汉化收口检查。
 * ① 重提取 scope，词典未命中的候选即残留（pipeline.json exempt 正则豁免），输出 file:line 清单。
 * ② 占位符守恒复查：scope 展开到文件（含目录条目），逐文件比对基线原文与当前文本的占位符多重集。
 *    基线默认取 git merge-base HEAD main（汉化前上游基线），可用 --base <ref> 覆盖；
 *    候选数量会随 CJK/功能 token 过滤变化，不再用候选数判结构变动。
 * --strict：残留 > 0 或守恒违例 → 退出码 1。
 * 用法: bun zh-cn/scripts/verify.ts [--strict] [--base <ref>] [--scope a.ts,b.ts]
 */
import { $ } from "bun";
import * as path from "node:path";
import {
	CJK_RE,
	ROOT,
	dictLookup,
	extractFromText,
	extractScope,
	loadConfig,
	loadDict,
	placeholderConservationViolation,
	validateScopeEntry,
	walkScopeFiles,
} from "./extract";

const cfg = await loadConfig();
const dict = await loadDict();
const exemptRes = cfg.exempt.map(p => new RegExp(p));

function argValue(flag: string): string | undefined {
	const idx = process.argv.indexOf(flag);
	if (idx < 0) return undefined;
	const value = process.argv[idx + 1];
	if (value === undefined || value.trim() === "" || value.startsWith("-")) {
		console.error(`verify: ${flag} 需要一个合法参数`);
		process.exit(2);
	}
	return value;
}

const scopeRaw = argValue("--scope");
let scope: string[];
if (scopeRaw !== undefined) {
	scope = scopeRaw.split(",").map(s => s.trim());
	for (const entry of scope) {
		const bad = validateScopeEntry(entry);
		if (bad) {
			console.error(`verify: 非法 --scope 条目（${bad}）`);
			process.exit(2);
		}
	}
} else {
	scope = cfg.scope;
}

const baseArg = argValue("--base");
const base = baseArg ?? (await $`git merge-base HEAD main`.cwd(ROOT).quiet().nothrow().then(mb => {
	if (mb.exitCode !== 0) {
		console.error(`verify: 无法计算基线（git merge-base HEAD main 失败）：${mb.stderr.toString().trim()}`);
		process.exit(2);
	}
	return mb.text().trim();
}));

const candidates = await extractScope(scope);
/** 去掉反引号代码段后仍含英文字母才算英文残留；含 CJK 的文本视为已翻译。 */
function hasResidualEnglish(en: string): boolean {
	if (CJK_RE.test(en)) return false;
	const stripped = en.replaceAll(/`[^`]*`/g, "");
	return /[A-Za-z]/.test(stripped);
}
const residual = candidates.filter(c => {
	if (dictLookup(dict, c.file, c.en) !== undefined) return false; // 词典命中（含已应用后仍等于键的条目）
	if (!hasResidualEnglish(c.en)) return false;
	return !exemptRes.some(re => re.test(c.en));
});

console.log(
	`verify: ${candidates.length} candidates, ${residual.length} residual (exempt patterns: ${exemptRes.length})`,
);
for (const c of residual) console.log(`  RESIDUAL ${c.file}:${c.line} [${c.kind}] ${c.en}`);

// 占位符守恒复查：scope 展开到文件，逐文件比较基线原文与当前文本的占位符多重集。
const violations: string[] = [];
const scopeFiles = walkScopeFiles(scope);
const rels = scopeFiles.map(abs => path.relative(ROOT, abs).replaceAll("\\", "/"));

async function readBaseFiles(ref: string, paths: string[]): Promise<Map<string, string>> {
	const result = new Map<string, string>();
	if (paths.length === 0) return result;
	const proc = Bun.spawn({
		cmd: ["git", "cat-file", "--batch"],
		cwd: ROOT,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
	});
	proc.stdin.write(paths.map(p => `${ref}:${p}\n`).join(""));
	proc.stdin.end();
	const bytes = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
	await proc.exited;
	const decoder = new TextDecoder();
	let offset = 0;
	for (const rel of paths) {
		const nl = bytes.indexOf(10, offset);
		if (nl < 0) break;
		const header = decoder.decode(bytes.subarray(offset, nl));
		offset = nl + 1;
		if (header.endsWith(" missing")) continue;
		const parts = header.split(" ");
		const size = Number(parts[2]);
		if (!Number.isFinite(size)) continue;
		result.set(rel, decoder.decode(bytes.subarray(offset, offset + size)));
		offset += size + 1;
	}
	return result;
}

const baseTexts = await readBaseFiles(base, rels);
for (let i = 0; i < scopeFiles.length; i++) {
	const abs = scopeFiles[i]!;
	const rel = rels[i]!;
	const beforeText = baseTexts.get(rel);
	if (beforeText === undefined) continue; // 新文件：无基线可比
	const afterText = await Bun.file(abs).text();
	const bad = placeholderConservationViolation(rel, beforeText, afterText, dict);
	if (bad) violations.push(`${rel}: ${bad}`);
}
console.log(`placeholder conservation: ${violations.length} violations`);
for (const v of violations) console.log(`  VIOLATION ${v}`);

if (process.argv.includes("--strict") && (residual.length > 0 || violations.length > 0)) process.exit(1);
