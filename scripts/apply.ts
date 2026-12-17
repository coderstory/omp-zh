#!/usr/bin/env bun
/**
 * apply — 按词典把 scope 源文件与 testSync 断言中的英文原位替换为中文。
 * 重解析目标文件取新 span（禁信旧 candidates span），词典命中才替换；倒序 splice；
 * 字符串按原引号转义、模板段转义 \\ ` ${；tips 整行替换保留占位符标记；幂等（重跑零变更）。
 * 测试同步：expect(...) matcher 的字符串实参 + ===/!==/includes/startsWith 两侧联动，词典命中才改。
 * 被改 ts 文件跑 bunx oxfmt 归一。
 * 用法: bun zh-cn/scripts/apply.ts [--scope a.ts,b.ts] [--no-fmt]
 */
import { parse } from "@babel/parser";
import type * as t from "@babel/types";
import { $ } from "bun";
import * as path from "node:path";
import {
	type Candidate,
	ROOT,
	dictLookup,
	extractFromText,
	groupGuardSpans,
	isFunctionalToken,
	loadConfig,
	loadDict,
	walkFiles,
	walkScopeFiles,
} from "./extract";

const argv = process.argv;
const cfg = await loadConfig();
const dict = await loadDict();
const scopeArg = argv.includes("--scope") ? argv[argv.indexOf("--scope") + 1]!.split(",") : null;
const scope = scopeArg ?? cfg.scope;

/** 把译文转义进原引号定界的字符串字面量（引号字符取自源码）。 */
function escapeForString(zh: string, quote: string): string {
	return zh.replaceAll("\\", "\\\\").replaceAll(quote, `\\${quote}`).replaceAll("\n", "\\n").replaceAll("\r", "\\r");
}

/** 模板文本段转义：反斜杠、反引号、${ 前缀；cooked 入典后译文可含真实换行，写回须转义回 \n \r。 */
function escapeForTemplate(zh: string): string {
	return zh
		.replaceAll("\\", "\\\\")
		.replaceAll("`", "\\`")
		.replaceAll("${", "\\${")
		.replaceAll("\n", "\\n")
		.replaceAll("\r", "\\r");
}

/** 对一段源码文本按候选倒序 splice，返回新文本与替换数。 */
function spliceCandidates(text: string, candidates: Candidate[], file: string): { text: string; hits: number } {
	const replacements: { span: [number, number]; out: string }[] = [];
	for (const c of candidates) {
		const zh = dictLookup(dict, file, c.en);
		if (zh === undefined) continue;
		let out: string;
		if (c.kind === "string") {
			const quote = text[c.span[0]];
			if (quote === '"' || quote === "'") {
				out = quote + escapeForString(zh, quote) + quote;
			} else if (quote === "`") {
				out = `\`${escapeForTemplate(zh)}\``;
			} else {
				continue;
			}
		} else if (c.kind === "template") {
			out = escapeForTemplate(zh);
		} else if (c.kind === "substring") {
			// substring 落在带引号字符串字面量内部，译文必须按宿主引号转义
			out = escapeForString(zh, c.quote ?? '"');
		} else if (c.kind === "jsx-text") {
			const raw = text.slice(c.span[0], c.span[1]);
			const lead = raw.slice(0, raw.length - raw.trimStart().length);
			const trail = raw.slice(raw.trimEnd().length);
			out = lead + zh + trail;
		} else if (c.kind === "jsx-attr") {
			out = `"${escapeForString(zh, '"')}"`;
		} else {
			// tip-line：整行替换，占位符/标记由词典译文原样保留（translate --merge 已校验守恒）
			out = zh;
		}
		replacements.push({ span: c.span, out });
	}
	// 最长覆盖优先：异起点嵌套（内层起点更晚）不能被先接受的内层短串挡掉外层长串
	replacements.sort((a, b) => b.span[1] - b.span[0] - (a.span[1] - a.span[0]) || b.span[0] - a.span[0]);
	const accepted: typeof replacements = [];
	for (const r of replacements) {
		if (accepted.some(a => r.span[0] < a.span[1] && a.span[0] < r.span[1])) continue;
		accepted.push(r);
	}
	// 起点降序 splice，保证先前替换不移动后续 span
	accepted.sort((a, b) => b.span[0] - a.span[0]);
	let hits = 0;
	for (const r of accepted) {
		if (text.slice(r.span[0], r.span[1]) === r.out) continue; // 已是目标态（幂等）
		text = text.slice(0, r.span[0]) + r.out + text.slice(r.span[1]);
		hits++;
	}
	return { text, hits };
}

const MATCHERS: Record<string, true> = {
	toBe: true,
	toEqual: true,
	toStrictEqual: true,
	toContain: true,
	toContainEqual: true,
	toMatch: true,
	toMatchObject: true,
	startsWith: true,
	endsWith: true,
	toStartWith: true,
	toEndWith: true,
	toHaveProperty: true,
	toHaveBeenCalledWith: true,
	toHaveBeenLastCalledWith: true,
	toHaveBeenNthCalledWith: true,
	toThrow: true,
	toThrowError: true,
};

/** testSync 面：expect(...).matcher("…") 字符串实参 + ===/!==/includes/startsWith 两侧联动，词典命中才改。 */
function testSyncCandidates(rel: string, text: string, appliedKeys: Set<string>): Candidate[] {
	const ast = parse(text, {
		sourceType: "module",
		errorRecovery: true,
		plugins: rel.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"],
	});
	const out: Candidate[] = [];
	const lineOf = (pos: number) => text.slice(0, pos).split("\n").length;
	// 保护非断言位置的同名字面量（fixture/输入数据）：期望值若照抄 fixture，必须保持 fixture 原文，
	// 不能被词典误同步成中文（例：description: "Switch model" 与 toEqual 里的 "Switch model"）。
	const protectedValues: string[] = [];
	const collectProtected = (node: t.Node): void => {
		if (
			node.type === "CallExpression" &&
			node.callee.type === "MemberExpression" &&
			node.callee.property.type === "Identifier"
		) {
			const name = node.callee.property.name;
			if (MATCHERS[name] || ((name === "includes" || name === "startsWith") && node.arguments.length === 1)) {
				collectProtected(node.callee);
				return;
			}
		}
		if (node.type === "BinaryExpression" && (node.operator === "===" || node.operator === "!==")) return;
		if (node.type === "StringLiteral") protectedValues.push(node.value);
		else if (node.type === "TemplateLiteral") {
			for (const q of node.quasis) protectedValues.push(q.value.cooked ?? q.value.raw);
		} else if (node.type === "JSXText") protectedValues.push(node.value);
		for (const key of Object.keys(node)) {
			if (key === "loc" || key === "extra" || key.endsWith("Comments") || key === "innerComments") continue;
			const v = (node as unknown as Record<string, unknown>)[key];
			if (Array.isArray(v)) {
				for (const child of v)
					if (child && typeof child === "object" && "type" in child) collectProtected(child as t.Node);
			} else if (v && typeof v === "object" && "type" in v) collectProtected(v as t.Node);
		}
	};
	collectProtected(ast);
	const isProtected = (value: string): boolean => {
		const lower = value.toLowerCase();
		return protectedValues.some(p => {
			const pl = p.toLowerCase();
			return pl === lower || (lower.length >= 3 && pl.includes(lower));
		});
	};
	const pushString = (node: t.StringLiteral): void => {
		if (isGuarded([node.start!, node.end!])) return;
		if (isFunctionalToken(node.value)) return;
		if (isProtected(node.value)) return;
		out.push({
			file: rel,
			line: lineOf(node.start!),
			kind: "string",
			en: node.value,
			span: [node.start!, node.end!],
		});
	};
	const isHit = (node: t.Node): node is t.StringLiteral =>
		node.type === "StringLiteral" &&
		!isFunctionalToken(node.value) &&
		appliedKeys.has(node.value) &&
		dictLookup(dict, rel, node.value) !== undefined;
	// apply 级守卫：group/ui.group 与 TAB_GROUPS 串即使词典命中也不改（与候选级排除双保险）
	const guarded = groupGuardSpans(rel, text);
	const isGuarded = (span: [number, number]): boolean => guarded.some(g => span[0] >= g[0] && span[1] <= g[1]);
	// matcher 实参是常量引用时（const usage = "…"），改其初始化串而非引用点
	const constInits = new Map<string, t.StringLiteral>();
	const collectConsts = (node: t.Node): void => {
		if (node.type === "VariableDeclaration" && node.kind === "const") {
			for (const d of node.declarations) {
				if (d.id.type === "Identifier" && d.init?.type === "StringLiteral") constInits.set(d.id.name, d.init);
			}
		}
		for (const key of Object.keys(node)) {
			if (key === "loc" || key === "extra") continue;
			const v = (node as unknown as Record<string, unknown>)[key];
			if (Array.isArray(v)) {
				for (const child of v)
					if (child && typeof child === "object" && "type" in child) collectConsts(child as t.Node);
			} else if (v && typeof v === "object" && "type" in v) collectConsts(v as t.Node);
		}
	};
	collectConsts(ast);
	const visit = (node: t.Node): void => {
		if (
			node.type === "CallExpression" &&
			node.callee.type === "MemberExpression" &&
			node.callee.property.type === "Identifier"
		) {
			const name = node.callee.property.name;
			// expect(...).toBe("…") / expect(...).toContain("…")：matcher 实参内字符串（含对象/数组嵌套与常量引用回溯）
			if (MATCHERS[name]) {
				const visitExpected = (n: t.Node): void => {
					if (isHit(n)) {
						pushString(n);
						return;
					}
					if (n.type === "RegExpLiteral") return;
					for (const key of Object.keys(n)) {
						if (
							key === "loc" ||
							key === "extra" ||
							key === "leadingComments" ||
							key === "trailingComments" ||
							key === "innerComments"
						)
							continue;
						if (n.type === "ObjectProperty" && key === "key" && !n.computed) continue;
						const v = (n as unknown as Record<string, unknown>)[key];
						if (Array.isArray(v)) {
							for (const child of v)
								if (child && typeof child === "object" && "type" in child) visitExpected(child as t.Node);
						} else if (v && typeof v === "object" && "type" in v) visitExpected(v as t.Node);
					}
				};
				for (const arg of node.arguments) {
					visitExpected(arg);
					if (arg.type === "Identifier") {
						const init = constInits.get(arg.name);
						if (!init) continue;
						if (isHit(init)) pushString(init);
						else if (init.value.startsWith("$ ")) {
							// 用法行拼接串（"$ omp bench MODELS... [FLAGS]"）：仅对实际应用过的词典键替换子串。
							// cooked 索引≠源码偏移：含转义（\n 等）时 init.start+1+at 会错位，仅 raw===cooked 才启用
							const raw = init.extra?.raw as string | undefined;
							if (raw === undefined || raw.slice(1, -1) !== init.value) continue;
							const quote = text[init.start!];
							if (isGuarded([init.start!, init.end!])) continue;
							for (const en of appliedKeys) {
								if (isFunctionalToken(en)) continue;
								const at = init.value.indexOf(en);
								if (at < 0 || en.length < 4) continue;
								const s = init.start! + 1 + at;
								out.push({
									file: rel,
									line: lineOf(s),
									kind: "substring",
									en,
									span: [s, s + en.length],
									quote,
								});
							}
						}
					}
				}
			}
			// x.includes("…") / x.startsWith("…")：字面量实参联动
			if (
				(name === "includes" || name === "startsWith") &&
				node.arguments.length === 1 &&
				isHit(node.arguments[0]!)
			) {
				pushString(node.arguments[0] as t.StringLiteral);
			}
		}

		for (const key of Object.keys(node)) {
			if (
				key === "loc" ||
				key === "leadingComments" ||
				key === "trailingComments" ||
				key === "innerComments" ||
				key === "extra"
			)
				continue;
			const v = (node as unknown as Record<string, unknown>)[key];
			if (Array.isArray(v)) {
				for (const child of v) if (child && typeof child === "object" && "type" in child) visit(child as t.Node);
			} else if (v && typeof v === "object" && "type" in v) {
				visit(v as t.Node);
			}
		}
	};
	visit(ast);
	return out;
}

const changed: string[] = [];
const appliedKeys = new Set<string>();
const zhToEn = new Map<string, string[]>();
for (const [en, zh] of Object.entries(dict.entries)) {
	const list = zhToEn.get(zh) ?? [];
	list.push(en);
	zhToEn.set(zh, list);
}
const fileZhToEn = new Map<string, Map<string, string[]>>();
for (const [key, zh] of Object.entries(dict.overrides)) {
	const sep = key.indexOf("::");
	if (sep < 0) continue;
	const file = key.slice(0, sep);
	const en = key.slice(sep + 2);
	const perFile = fileZhToEn.get(file) ?? new Map<string, string[]>();
	const list = perFile.get(zh) ?? [];
	list.push(en);
	perFile.set(zh, list);
	fileZhToEn.set(file, perFile);
}
const addAppliedKey = (rel: string, value: string): void => {
	if (dictLookup(dict, rel, value) !== undefined) appliedKeys.add(value);
	for (const en of zhToEn.get(value) ?? []) appliedKeys.add(en);
	for (const en of fileZhToEn.get(rel)?.get(value) ?? []) appliedKeys.add(en);
};
let totalHits = 0;

for (const abs of walkScopeFiles(scope)) {
	const rel = path.relative(ROOT, abs).replaceAll("\\", "/");
	const text = await Bun.file(abs).text();
	const guarded = groupGuardSpans(rel, text);
	const cs = extractFromText(rel, text, dict).filter(c => !guarded.some(g => c.span[0] >= g[0] && c.span[1] <= g[1]));
	// 命中集合同时从词典英文键与已应用中文译文反推，保证部分 apply 后再全量 apply 仍能同步测试
	for (const c of cs) addAppliedKey(rel, c.en);
	const { text: next, hits } = spliceCandidates(text, cs, rel);
	if (hits > 0) {
		await Bun.write(abs, next);
		changed.push(abs);
		totalHits += hits;
		console.log(`${rel}: ${hits} replacements`);
	}
}

if (!scopeArg) {
	for (const entry of cfg.testSync) {
		for (const abs of walkFiles(entry)) {
			if (!/\.(ts|tsx)$/.test(abs)) continue;
			const rel = path.relative(ROOT, abs).replaceAll("\\", "/");
			const text = await Bun.file(abs).text();
			const { text: next, hits } = spliceCandidates(text, testSyncCandidates(rel, text, appliedKeys), rel);
			if (hits > 0) {
				await Bun.write(abs, next);
				changed.push(abs);
				totalHits += hits;
				console.log(`${rel}: ${hits} test-sync replacements`);
			}
		}
	}
}

const tsChanged = changed.filter(f => /\.(ts|tsx)$/.test(f));
if (tsChanged.length > 0 && !argv.includes("--no-fmt")) {
	const rels = tsChanged.map(f => path.relative(ROOT, f).replaceAll("\\", "/"));
	for (let i = 0; i < rels.length; i += 40) {
		const batch = rels.slice(i, i + 40);
		try {
			await $`bunx oxfmt ${batch}`.cwd(ROOT).quiet();
		} catch (err) {
			// 上游 .oxfmtrc.json ignorePatterns（如 browser-relay/extension）可能整批命中：
			// oxfmt 对「全部被忽略」报 "Expected at least one target file" 退出 2，跳过该批即可。
			const stderr = String((err as { stderr?: string | Uint8Array })?.stderr ?? "");
			if (stderr.includes("Expected at least one target file")) {
				console.log(`oxfmt: 批次全部被上游 ignore 规则排除，跳过（${i + 1}..${i + batch.length}）`);
				continue;
			}
			throw err;
		}
	}
}
console.log(
	`apply: ${totalHits} replacements in ${changed.length} files${changed.length === 0 ? " (idempotent, no changes)" : ""}`,
);
