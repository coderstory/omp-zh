#!/usr/bin/env bun
/**
 * extract — 扫描 scope 内的界面文案候选，产出 candidates.json。
 * AST 级提取（@babel/parser，仓内 mutations.ts 先例）：字符串字面量 / 模板串文本段 / JSX 文本与文案属性 / tips 行。
 * 候选 ≠ 必翻：词典（dict.json）才是闸门，apply 只替换词典命中的候选。
 * 路径/遍历/词典/词法/占位符统一走 scripts/lib，本文件只留提取语义。
 * 用法: bun zh-cn/scripts/extract.ts [--scope a.ts,b.ts]
 */
import type * as t from "@babel/types";
import * as path from "node:path";
import { LineIndex, SpanSet, parseSource, walkAst } from "./lib/ast";
import { argValue, hasFlag, isValidArgValue, splitScopeList } from "./lib/cli";
import { type Dict, dictLookup, loadDict, placeholders } from "./lib/dict";
import { DEFAULT_CONCURRENCY, mapLimit, readJson, walkScopeFiles as walkScopeFilesIn, writeJsonAtomic } from "./lib/fsx";
import { CJK_RE, isFunctionalToken, loadLexicon, looksLikeProse } from "./lib/lexicon";
import { ASSET_ROOT, SOURCE_ROOT, artifactPath, configPath, relPath } from "./lib/paths";
import { statSync } from "node:fs";

export { ASSET_ROOT, SOURCE_ROOT, ARTIFACTS_DIR, CONFIG_DIR } from "./lib/paths";
export { CJK_RE, isFunctionalToken, looksLikeProse } from "./lib/lexicon";
export { type Dict, dictLookup, loadDict, placeholders, placeholderViolation } from "./lib/dict";
export const ROOT = SOURCE_ROOT;

const lex = loadLexicon();

export interface Candidate {
	file: string;
	line: number;
	kind: "string" | "template" | "jsx-text" | "jsx-attr" | "tip-line" | "substring";
	en: string;
	span: [number, number];
	/** substring 候选专用：宿主字符串的定界引号，替换时按它转义 */
	quote?: string;
}

export interface PipelineConfig {
	scope: string[];
	testSync: string[];
	exempt: string[];
}

export async function loadConfig(): Promise<PipelineConfig> {
	const file = configPath("pipeline.json");
	const raw = await readJson<Partial<PipelineConfig>>(file);
	if (raw === null) throw new Error(`流水线配置缺失：${file}`);
	const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === "string");
	if (!isStrArr(raw.scope) || !isStrArr(raw.testSync) || !isStrArr(raw.exempt))
		throw new Error(`流水线配置字段形状错误：${file}（scope/testSync/exempt 均须为字符串数组）`);
	return { scope: raw.scope, testSync: raw.testSync, exempt: raw.exempt };
}

/** 判断字面量是否处于功能上下文（枚举/状态/协议值/配置键/逻辑比较），这些永不翻译。 */
function isFunctionalLiteral(
	node: t.Node,
	parent: t.Node | undefined,
	value: string,
	comparisonHit = false,
): boolean {
	if (parent?.type === "TSLiteralType" || parent?.type === "TSEnumMember") return true;
	if (parent?.type === "SwitchCase" && parent.test === node) return true;
	if (
		parent?.type === "ObjectProperty" ||
		parent?.type === "ObjectMethod" ||
		parent?.type === "TSPropertySignature"
	) {
		if ("key" in parent && parent.key === node) return true;
		if (parent.type === "ObjectProperty" && parent.value === node) {
			const key =
				parent.key.type === "Identifier"
					? parent.key.name
					: parent.key.type === "StringLiteral"
						? parent.key.value
						: "";
			if (lex.functionalProps.has(key)) return true;
			if (isFunctionalToken(value)) return !lex.displayProps.has(key);
			if (lex.displayProps.has(key)) return false;
		}
	}
	// 比较两侧常是枚举、协议值、错误匹配串，连带翻译风险高；词典命中的显示串例外（comparisonHit 联动同替）。
	// 数组元素不再一刀切排除：显示用标题/选项常放数组里，由 isFunctionalToken/looksLikeProse
	// 和词典闸门过滤技术串（功能 token、路径、键名等不会命中词典）。
	if (parent?.type === "BinaryExpression" && lex.comparisonOps.has(parent.operator) && !comparisonHit) return true;
	if (parent?.type === "CallExpression" && parent.arguments.includes(node as t.Expression)) {
		const callee = parent.callee;
		if (
			callee.type === "MemberExpression" &&
			callee.property.type === "Identifier" &&
			lex.literalCallMethods.has(callee.property.name)
		)
			return true;
	}
	if (isFunctionalToken(value)) return true;
	return false;
}

/** 校验 scope 条目的合法性：非空、非选项、存在且解析后位于仓库根内。 */
export function validateScopeEntry(entry: string): string | null {
	const trimmed = entry.trim();
	if (!trimmed) return "空条目";
	if (trimmed.startsWith("-")) return `条目不能以 - 开头: ${entry}`;
	const abs = path.resolve(ROOT, trimmed);
	if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) return `路径超出仓库: ${entry}`;
	try {
		statSync(abs);
	} catch {
		return `路径不存在: ${entry}`;
	}
	return null;
}

export function walkScopeFiles(scope: string[]): string[] {
	return walkScopeFilesIn(ROOT, scope);
}

/** 透传型包装节点：自身不进祖先链，子节点沿用外层的有效父与祖先。 */
const WRAPPERS: Record<string, true> = {
	TSAsExpression: true,
	TSSatisfiesExpression: true,
	TSNonNullExpression: true,
	TSTypeAssertion: true,
	ParenthesizedExpression: true,
};

/** 从内存文本提取候选（rel 为相对仓库根路径，决定 .txt 行模式或 AST 模式）。dict 传入时启用等值比较联动。 */
export function extractFromText(rel: string, text: string, dict?: Dict): Candidate[] {
	const candidates: Candidate[] = [];
	if (rel.endsWith(".txt")) {
		let off = 0;
		let lineNo = 0;
		for (const line of text.split("\n")) {
			lineNo++;
			const trimmed = line.trim();
			if (trimmed && looksLikeProse(trimmed.replace(/^\[NO-TERN\]\s*/, ""))) {
				const start = off + line.indexOf(trimmed);
				candidates.push({
					file: rel,
					line: lineNo,
					kind: "tip-line",
					en: trimmed,
					span: [start, start + trimmed.length],
				});
			}
			off += line.length + 1;
		}
		return candidates;
	}
	const lines = new LineIndex(text);
	const push = (kind: Candidate["kind"], en: string, span: [number, number]): void => {
		candidates.push({ file: rel, line: lines.lineAt(span[0]), kind, en, span });
	};
	// 完整祖先链（含透传包装节点，否则截断时找不到父会误清栈）。
	// 有效父 = 链上最近的非包装节点；两个计数替代逐候选向上扫链：
	// tk=祖先里 type/kind 属性数，gg=祖先里 group 属性 / TAB_GROUPS 声明数。
	const chain: { node: t.Node; wrapper: boolean; tk: number; gg: number }[] = [];
	let tk = 0;
	let gg = 0;
	walkAst(parseSource(rel, text), (node, rawParent) => {
		while (chain.length > 0 && chain[chain.length - 1]!.node !== rawParent) {
			const gone = chain.pop()!;
			tk -= gone.tk;
			gg -= gone.gg;
		}
		let pi = chain.length - 1;
		while (pi >= 0 && chain[pi]!.wrapper) pi--;
		const parent = pi >= 0 ? chain[pi]!.node : undefined;
		// JSXAttribute 的值由 jsx-attr 分支收取，通用 string 分支跳过防双提取
		if (node.type === "StringLiteral" && parent?.type === "JSXAttribute" && parent.value === node) {
			// fall through to recursion only
		} else if (
			node.type === "StringLiteral" &&
			(looksLikeProse(node.value) ||
				// 单字中文比较串（result === "是"）是已应用态的显示文案，looksLikeProse 的
				// 长度下限会误杀；仅比较上下文放行，数组/对象里的单字仍按原规则排除。
				(node.value.trim().length === 1 &&
					CJK_RE.test(node.value) &&
					parent?.type === "BinaryExpression" &&
					lex.comparisonOps.has(parent.operator)))
		) {
			const isModule =
				parent &&
				(parent.type === "ImportDeclaration" || parent.type.startsWith("Export")) &&
				"source" in parent &&
				parent.source === node;
			// 等值比较联动（PLAN §2）：词典命中的显示串在比较中两侧同替；CJK（已应用态）同样保留以对齐 verify 计数
			const comparisonHit =
				parent?.type === "BinaryExpression" &&
				lex.comparisonOps.has(parent.operator) &&
				((dict !== undefined && dictLookup(dict, rel, node.value) !== undefined) || CJK_RE.test(node.value));
			// 类型字面量 / 对象键名 / 未命中词典的比较字面量（枚举、命令名、kind 值）不是文案
			const isFunctional =
				parent?.type === "TSLiteralType" ||
				((parent?.type === "ObjectProperty" ||
					parent?.type === "ObjectMethod" ||
					parent?.type === "TSPropertySignature") &&
					"key" in parent &&
					parent.key === node) ||
				(parent?.type === "BinaryExpression" && lex.comparisonOps.has(parent.operator) && !comparisonHit) ||
				isFunctionalLiteral(node, parent, node.value, comparisonHit) ||
				// kind/type 属性值（"string"/"boolean"/"integer"、parseArgs type）：功能枚举
				tk > 0 ||
				// group/ui.group 与 TAB_GROUPS：英文分组名是排序键（order.indexOf(def.group)），永不翻译
				gg > 0;
			if (!isModule && !isFunctional) push("string", node.value, [node.start!, node.end!]);
		} else if (node.type === "TemplateLiteral") {
			// 用 cooked 值判散文与入典：raw 里 \n 是两字符，含转义的散文会被反斜杠过滤误杀
			if (node.expressions.length === 0) {
				const cooked = node.quasis[0]!.value.cooked ?? node.quasis[0]!.value.raw;
				if (looksLikeProse(cooked) && !isFunctionalLiteral(node, parent, cooked))
					push("string", cooked, [node.start!, node.end!]);
			} else {
				// 文本段（quasis）：babel 的 start/end 不含定界符与 ${}
				for (const q of node.quasis) {
					const cooked = q.value.cooked ?? q.value.raw;
					if (looksLikeProse(cooked) && !isFunctionalLiteral(node, parent, cooked))
						push("template", cooked, [q.start!, q.end!]);
				}
			}
		} else if (node.type === "JSXText" && looksLikeProse(node.value)) {
			push("jsx-text", node.value.trim(), [node.start!, node.end!]);
		} else if (
			node.type === "JSXAttribute" &&
			node.value?.type === "StringLiteral" &&
			node.name.type === "JSXIdentifier"
		) {
			if (lex.jsxTextProps.has(node.name.name) && looksLikeProse(node.value.value)) {
				push("jsx-attr", node.value.value, [node.value.start!, node.value.end!]);
			}
		}
		const wrapper = WRAPPERS[node.type] === true;
		let myTk = 0;
		let myGg = 0;
		if (!wrapper) {
			if (node.type === "ObjectProperty") {
				const keyName =
					node.key.type === "Identifier"
						? node.key.name
						: node.key.type === "StringLiteral"
							? node.key.value
							: "";
				if (lex.ancestorValueKeys.has(keyName)) myTk = 1;
				if (lex.guardKeys.has(keyName)) myGg = 1;
			} else if (
				node.type === "VariableDeclarator" &&
				node.id.type === "Identifier" &&
				lex.guardVars.has(node.id.name)
			) {
				myGg = 1;
			}
		}
		chain.push({ node, wrapper, tk: myTk, gg: myGg });
		tk += myTk;
		gg += myGg;
	});
	return candidates;
}

/** 提取 scope（默认 pipeline.json）内全部候选；不排序，顺序即 walkScopeFiles 的枚举序 + 文件内出现序。 */
export async function extractScope(scope: string[]): Promise<Candidate[]> {
	const dict = await loadDict();
	const files = walkScopeFiles(scope);
	// 并发只用于读文件；结果按 files 下标回填，候选顺序与串行版逐位一致
	const perFile = await mapLimit(files, DEFAULT_CONCURRENCY, async abs =>
		extractFromText(relPath(abs), await Bun.file(abs).text(), dict),
	);
	return perFile.flat();
}

/** group/ui.group 属性值与 TAB_GROUPS 初始化串的全部 StringLiteral span（apply 级守卫，与候选级排除双保险）。 */
export function groupGuardSpans(rel: string, text: string): [number, number][] {
	if (!/\.(ts|tsx|jsx)$/.test(rel)) return [];
	const spans: [number, number][] = [];
	const chain: { node: t.Node; guarded: boolean }[] = [];
	walkAst(parseSource(rel, text), (node, parent) => {
		while (chain.length > 0 && chain[chain.length - 1]!.node !== parent) chain.pop();
		let g = chain.length > 0 ? chain[chain.length - 1]!.guarded : false;
		if (
			node.type === "ObjectProperty" &&
			((node.key.type === "Identifier" && lex.guardKeys.has(node.key.name)) ||
				(node.key.type === "StringLiteral" && lex.guardKeys.has(node.key.value)))
		)
			g = true;
		if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && lex.guardVars.has(node.id.name))
			g = true;
		if (g && node.type === "StringLiteral") spans.push([node.start!, node.end!]);
		chain.push({ node, guarded: g });
	});
	return spans;
}

/** 守卫区间的包含查询索引：消费方逐 span 判定时用 O(log n) 代替线性扫。 */
export function groupGuardSpanSet(rel: string, text: string): SpanSet {
	return new SpanSet(groupGuardSpans(rel, text));
}

/** 校验整文件翻译前后的占位符多重集守恒（语言无关：候选数量随 CJK/功能 token 过滤变化不算违例）。 */
export function placeholderConservationViolation(
	rel: string,
	beforeText: string,
	afterText: string,
	dict?: Dict,
): string | null {
	if (beforeText === afterText) return null;
	const before = placeholders(extractFromText(rel, beforeText, dict).map(c => c.en).join("\n"));
	const after = placeholders(extractFromText(rel, afterText, dict).map(c => c.en).join("\n"));
	if (before.length === after.length && before.every((v, i) => v === after[i])) return null;
	return `占位符多重集变化: expected [${before.join(", ")}], got [${after.join(", ")}]`;
}

export async function runExtract(args: string[]): Promise<number> {
	const cfg = await loadConfig();
	let scopeArg: string[] | null = null;
	if (hasFlag(args, "--scope")) {
		const scopeRaw = argValue(args, "--scope");
		if (!isValidArgValue(scopeRaw)) {
			console.error("extract: --scope 需要一个合法参数（逗号分隔的文件或目录）");
			return 2;
		}
		scopeArg = splitScopeList(scopeRaw);
		for (const entry of scopeArg) {
			const bad = validateScopeEntry(entry);
			if (bad) {
				console.error(`extract: 非法 --scope 条目（${bad}）`);
				return 2;
			}
		}
	}
	const candidates = await extractScope(scopeArg ?? cfg.scope);
	const out = artifactPath("candidates.json");
	const artifact = {
		$stage:
			"extract 阶段快照：反映当前工作区文本（apply 前=英文原文，apply 后=译文）；span 仅供定位，apply 会重解析取新 span",
		candidates,
	};
	await writeJsonAtomic(out, artifact);
	const dict = await loadDict();
	const pending = candidates.filter(c => dictLookup(dict, c.file, c.en) === undefined);
	console.log(`candidates: ${candidates.length} → ${path.relative(ASSET_ROOT, out)}`);
	console.log(`dict hits: ${candidates.length - pending.length}, pending: ${pending.length}`);
	return 0;
}

if (import.meta.main) process.exit(await runExtract(process.argv.slice(2)));
