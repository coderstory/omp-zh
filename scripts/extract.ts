#!/usr/bin/env bun
/**
 * extract — 扫描 scope 内的界面文案候选，产出 candidates.json。
 * AST 级提取（@babel/parser，仓内 mutations.ts 先例）：字符串字面量 / 模板串文本段 / JSX 文本与文案属性 / tips 行。
 * 候选 ≠ 必翻：词典（dict.json）才是闸门，apply 只替换词典命中的候选。
 * 用法: bun zh-cn/scripts/extract.ts [--scope a.ts,b.ts]
 */
import { parse } from "@babel/parser";
import type * as t from "@babel/types";
import { type Stats, readdirSync, statSync } from "node:fs";
import * as path from "node:path";

/** zh-cn 资产目录（本目录：config/dict/artifacts/scripts）。 */
export const ASSET_ROOT = path.resolve(import.meta.dir, "..");
/** 被汉化的目标源码根（默认 zh-cn/target，可用 OMP_SOURCE_ROOT 覆盖）。 */
export const SOURCE_ROOT = path.resolve(process.env.OMP_SOURCE_ROOT ?? path.join(ASSET_ROOT, "target"));
export const ROOT = SOURCE_ROOT;

/** CJK 统一判定（汉字/中文标点/全角符号）：提取、比较联动与残留扫描共用。 */
export const CJK_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;

/** 命令行帮助的分节标题（全大写显示文案，不是枚举功能 token）。 */
const UPPERCASE_DISPLAY_HEADINGS: Record<string, true> = {
	USAGE: true,
	ARGUMENTS: true,
	COMMANDS: true,
	FLAGS: true,
	EXAMPLES: true,
	OPTIONS: true,
};

/** 功能 token（auto/failed/global 小写或 PASS/FAIL 全大写枚举）：只在显式显示位置翻译。 */
export function isFunctionalToken(s: string): boolean {
	if (UPPERCASE_DISPLAY_HEADINGS[s] === true) return false;
	return /^[a-z][a-z0-9_-]*$/.test(s) || /^[A-Z][A-Z0-9_]*$/.test(s);
}

const DISPLAY_PROP_KEYS: Record<string, true> = {
	label: true,
	description: true,
	title: true,
	text: true,
	hint: true,
	placeholder: true,
	message: true,
	detail: true,
	summary: true,
	tooltip: true,
	help: true,
	caption: true,
	note: true,
	prompt: true,
	reason: true,
	aria: true,
	lead: true,
};

const FUNCTIONAL_PROP_KEYS: Record<string, true> = {
	id: true,
	key: true,
	type: true,
	kind: true,
	status: true,
	role: true,
	value: true,
	icon: true,
	tone: true,
	attribution: true,
	mode: true,
	section: true,
	tag: true,
	action: true,
	outcome: true,
	source: true,
	layer: true,
	color: true,
	command: true,
	flag: true,
	config: true,
	setting: true,
	provider: true,
	model: true,
	tool: true,
	path: true,
	ext: true,
	url: true,
	href: true,
	class: true,
	variant: true,
	size: true,
	align: true,
	direction: true,
	placement: true,
	position: true,
	target: true,
	event: true,
	channel: true,
	protocol: true,
	format: true,
	encoding: true,
	scope: true,
	needle: true,
	pattern: true,
	name: true,
};

/** 判断字面量是否处于功能上下文（枚举/状态/协议值/配置键/逻辑比较），这些永不翻译。 */
function isFunctionalLiteral(node: t.Node, parent: t.Node | undefined, value: string): boolean {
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
			if (FUNCTIONAL_PROP_KEYS[key] === true) return true;
			if (isFunctionalToken(value)) return DISPLAY_PROP_KEYS[key] !== true;
			if (DISPLAY_PROP_KEYS[key] === true) return false;
		}
	}
	// 比较两侧/数组元素常是枚举、协议值、错误匹配串，连带翻译风险高，一律不动
	if (parent?.type === "BinaryExpression" && ["===", "!==", "==", "!="].includes(parent.operator)) return true;
	if (parent?.type === "ArrayExpression" && parent.elements.includes(node as t.Expression)) return true;
	if (parent?.type === "CallExpression" && parent.arguments.includes(node as t.Expression)) {
		const callee = parent.callee;
		if (
			callee.type === "MemberExpression" &&
			callee.property.type === "Identifier" &&
			[
				"includes",
				"startsWith",
				"endsWith",
				"indexOf",
				"has",
				"hasOwn",
				"get",
				"set",
				"match",
				"replace",
				"split",
			].includes(callee.property.name)
		)
			return true;
	}
	if (isFunctionalToken(value)) return true;
	return false;
}

export interface Candidate {
	file: string;
	line: number;
	kind: "string" | "template" | "jsx-text" | "jsx-attr" | "tip-line" | "substring";
	en: string;
	span: [number, number];
	/** substring 候选专用：宿主字符串的定界引号，替换时按它转义 */
	quote?: string;
}

export interface Dict {
	glossary: Record<string, string>;
	entries: Record<string, string>;
	overrides: Record<string, string>;
}

export interface PipelineConfig {
	scope: string[];
	testSync: string[];
	exempt: string[];
}

export async function loadConfig(): Promise<PipelineConfig> {
	return await Bun.file(path.join(ASSET_ROOT, "config/pipeline.json")).json();
}

export async function loadDict(): Promise<Dict> {
	try {
		return await Bun.file(path.join(ASSET_ROOT, "dict/dict.json")).json();
	} catch {
		return { glossary: {}, entries: {}, overrides: {} };
	}
}

/** 词典查找：file::en 覆盖优先，其次全局词条。未命中返回 undefined。 */
export function dictLookup(dict: Dict, file: string, en: string): string | undefined {
	return dict.overrides[`${file}::${en}`] ?? dict.entries[en];
}

/** 粗过滤：明显非文案（标识符/路径/正则/纯符号）不进候选。词典仍是最终闸门。 */
export function looksLikeProse(s: string): boolean {
	const t = s.trim();
	if (t.length < 2) return false;
	// CJK 文本一律是文案（apply 后的中文也要能被重提取，verify 靠它对齐）
	if (CJK_RE.test(t)) return true;
	if (!/[A-Za-z]/.test(t)) return false;
	if (!t.includes(" ")) {
		if (/^https?:\/\//.test(t)) return false;
		if (/^[-=]/.test(t)) return false; // flag 名 / =<int> 等占位提示
		if (t.endsWith("Error")) return false; // 错误类名
		// 路径 / 点分 id / 下划线常量 / URL 片段
		if (/[./\\:_]/.test(t)) return false;
		// kebab-case 命令名 / camelCase 标识符（纯字母词如 Appearance 保留）
		if (/^[a-z0-9]+(-[a-z0-9]+)+$/.test(t)) return false;
		if (/^[a-z]+[A-Z]/.test(t)) return false;
		if (/^[A-Z_]+$/.test(t) && t.includes("_")) return false;
		// 正则样（^… / \… / (…) 开头才像；[LABEL] 是显示标记不是正则）
		if (/^[\^\\(]/.test(t) && /[\\$[\](){}|*+?]/.test(t)) return false;
	}
	return true;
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

export function walkFiles(entry: string): string[] {
	const abs = path.join(ROOT, entry);
	let st: Stats;
	try {
		st = statSync(abs);
	} catch {
		console.error(`walkFiles: 无法访问 ${entry}`);
		return [];
	}
	if (st.isFile()) return [abs];
	const files = readdirSync(abs, { recursive: true, encoding: "utf8" })
		.map(f => path.join(abs, f))
		.filter(f => /\.(ts|tsx|txt)$/.test(f) && statSync(f).isFile());
	if (files.length === 0) console.error(`walkFiles: 未匹配到可扫描文件 ${entry}`);
	return files;
}

/** scope 内全部文件去重（文件条目与覆盖它的目录条目共存时不重复扫描）。 */
export function walkScopeFiles(scope: string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const entry of scope) {
		for (const abs of walkFiles(entry)) {
			const key = path.resolve(abs);
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(abs);
		}
	}
	return out;
}

/** 从内存文本提取候选（rel 为相对仓库根路径，决定 .txt 行模式或 AST 模式）。dict 传入时启用等值比较联动。 */
export function extractFromText(rel: string, text: string, dict?: Dict): Candidate[] {
	const candidates: Candidate[] = [];
	if (rel.endsWith(".txt")) {
		let off = 0;
		for (const line of text.split("\n")) {
			const trimmed = line.trim();
			if (trimmed && looksLikeProse(trimmed.replace(/^\[NO-TERN\]\s*/, ""))) {
				const start = off + line.indexOf(trimmed);
				candidates.push({
					file: rel,
					line: text.slice(0, start).split("\n").length,
					kind: "tip-line",
					en: trimmed,
					span: [start, start + trimmed.length],
				});
			}
			off += line.length + 1;
		}
		return candidates;
	}
	const ast = parse(text, {
		sourceType: "module",
		errorRecovery: true,
		plugins: rel.endsWith(".tsx") || rel.endsWith(".jsx") ? ["typescript", "jsx"] : ["typescript"],
	});
	const lineOf = (pos: number) => text.slice(0, pos).split("\n").length;
	const push = (node: t.Node, kind: Candidate["kind"], en: string, span?: [number, number]): void => {
		const s = span ?? [node.start!, node.end!];
		candidates.push({ file: rel, line: lineOf(s[0]), kind, en, span: s });
	};
	const WRAPPERS: Record<string, true> = {
		TSAsExpression: true,
		TSSatisfiesExpression: true,
		TSNonNullExpression: true,
		TSTypeAssertion: true,
		ParenthesizedExpression: true,
	};
	const visit = (node: t.Node, parent?: t.Node, ancestors: t.Node[] = []): void => {
		// JSXAttribute 的值由 jsx-attr 分支收取，通用 string 分支跳过防双提取
		if (node.type === "StringLiteral" && parent?.type === "JSXAttribute" && parent.value === node) {
			// fall through to recursion only
		} else if (node.type === "StringLiteral" && looksLikeProse(node.value)) {
			const isModule =
				parent &&
				(parent.type === "ImportDeclaration" || parent.type.startsWith("Export")) &&
				"source" in parent &&
				parent.source === node;
			// 等值比较联动（PLAN §2）：词典命中的显示串在比较中两侧同替；CJK（已应用态）同样保留以对齐 verify 计数
			const comparisonHit =
				parent?.type === "BinaryExpression" &&
				["===", "!==", "==", "!="].includes(parent.operator) &&
				((dict !== undefined && dictLookup(dict, rel, node.value) !== undefined) || CJK_RE.test(node.value));
			// 类型字面量 / 对象键名 / 未命中词典的比较字面量（枚举、命令名、kind 值）不是文案
			const isFunctional =
				parent?.type === "TSLiteralType" ||
				((parent?.type === "ObjectProperty" ||
					parent?.type === "ObjectMethod" ||
					parent?.type === "TSPropertySignature") &&
					"key" in parent &&
					parent.key === node) ||
				(parent?.type === "BinaryExpression" &&
					["===", "!==", "==", "!="].includes(parent.operator) &&
					!comparisonHit) ||
				isFunctionalLiteral(node, parent, node.value) ||
				// kind/type 属性值（"string"/"boolean"/"integer"、parseArgs type）：功能枚举
				ancestors.some(
					a =>
						a.type === "ObjectProperty" &&
						a.key.type === "Identifier" &&
						(a.key.name === "type" || a.key.name === "kind"),
				) ||
				// group/ui.group 与 TAB_GROUPS：英文分组名是排序键（order.indexOf(def.group)），永不翻译
				ancestors.some(
					a =>
						(a.type === "ObjectProperty" &&
							((a.key.type === "Identifier" && a.key.name === "group") ||
								(a.key.type === "StringLiteral" && a.key.value === "group"))) ||
						(a.type === "VariableDeclarator" && a.id.type === "Identifier" && a.id.name === "TAB_GROUPS"),
				);
			if (!isModule && !isFunctional) push(node, "string", node.value);
		} else if (node.type === "TemplateLiteral") {
			// 用 cooked 值判散文与入典：raw 里 \n 是两字符，含转义的散文会被反斜杠过滤误杀
			if (node.expressions.length === 0) {
				const cooked = node.quasis[0]!.value.cooked ?? node.quasis[0]!.value.raw;
				if (looksLikeProse(cooked) && !isFunctionalLiteral(node, parent, cooked))
					push(node, "string", cooked);
			} else {
				// 文本段（quasis）：babel 的 start/end 不含定界符与 ${}
				for (const q of node.quasis) {
					const cooked = q.value.cooked ?? q.value.raw;
					if (looksLikeProse(cooked) && !isFunctionalLiteral(node, parent, cooked))
						push(q, "template", cooked);
				}
			}
		} else if (node.type === "JSXText" && looksLikeProse(node.value)) {
			push(node, "jsx-text", node.value.trim());
		} else if (
			node.type === "JSXAttribute" &&
			node.value?.type === "StringLiteral" &&
			node.name.type === "JSXIdentifier"
		) {
			if (
				["text", "title", "label", "placeholder", "aria", "lead", "description", "hint"].includes(node.name.name) &&
				looksLikeProse(node.value.value)
			) {
				push(node.value, "jsx-attr", node.value.value);
			}
		}
		const nextParent = WRAPPERS[node.type] ? parent : node;
		const nextAncestors = WRAPPERS[node.type] ? ancestors : [...ancestors, node];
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
				for (const child of v)
					if (child && typeof child === "object" && "type" in child)
						visit(child as t.Node, nextParent, nextAncestors);
			} else if (v && typeof v === "object" && "type" in v) {
				visit(v as t.Node, nextParent, nextAncestors);
			}
		}
	};
	visit(ast);
	return candidates;
}

/** 提取 scope（默认 pipeline.json）内全部候选，按文件+位置排序。 */
export async function extractScope(scope: string[]): Promise<Candidate[]> {
	const dict = await loadDict();
	const candidates: Candidate[] = [];
	for (const abs of walkScopeFiles(scope)) {
		const rel = path.relative(ROOT, abs).replaceAll("\\", "/");
		candidates.push(...extractFromText(rel, await Bun.file(abs).text(), dict));
	}
	return candidates;
}

/** group/ui.group 属性值与 TAB_GROUPS 初始化串的全部 StringLiteral span（apply 级守卫，与候选级排除双保险）。 */
export function groupGuardSpans(rel: string, text: string): [number, number][] {
	if (!/\.(ts|tsx|jsx)$/.test(rel)) return [];
	const ast = parse(text, {
		sourceType: "module",
		errorRecovery: true,
		plugins: rel.endsWith(".tsx") || rel.endsWith(".jsx") ? ["typescript", "jsx"] : ["typescript"],
	});
	const spans: [number, number][] = [];
	const visit = (node: t.Node, guarded: boolean): void => {
		let g = guarded;
		if (
			node.type === "ObjectProperty" &&
			((node.key.type === "Identifier" && node.key.name === "group") ||
				(node.key.type === "StringLiteral" && node.key.value === "group"))
		)
			g = true;
		if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.id.name === "TAB_GROUPS")
			g = true;
		if (g && node.type === "StringLiteral") spans.push([node.start!, node.end!]);
		for (const key of Object.keys(node)) {
			if (key === "loc" || key === "extra" || key.endsWith("Comments")) continue;
			const v = (node as unknown as Record<string, unknown>)[key];
			if (Array.isArray(v)) {
				for (const child of v) if (child && typeof child === "object" && "type" in child) visit(child as t.Node, g);
			} else if (v && typeof v === "object" && "type" in v) visit(v as t.Node, g);
		}
	};
	visit(ast, false);
	return spans;
}

/** 占位符多重集：{key:…}/{keys:…}/{tap:…}/{action:…}、{0} 类序号占位、[label](url)、[NO-TERN]/[NEW] 标记、${…} 插值。 */
export function placeholders(s: string): string[] {
	const found: string[] = [];
	const patterns = [
		/\{(?:key|keys|tap|action):[^}]*\}/g,
		/\{\d+\}/g,
		/\[[^\]\n]+\]\([^)\n]*\)/g,
		/\[NO-TERN\]/g,
		/\[NEW\]/g,
		/\$\{[^}]*\}/g,
	];
	for (const re of patterns) found.push(...(s.match(re) ?? []));
	return found.sort();
}

/** 校验整文件翻译前后的占位符多重集守恒（语言无关：候选数量随 CJK/功能 token 过滤变化不算违例）。 */
export function placeholderConservationViolation(
	rel: string,
	beforeText: string,
	afterText: string,
	dict?: Dict,
): string | null {
	if (beforeText === afterText) return null;
	const before = placeholders(extractFromText(rel, beforeText, dict).map(c => c.en).join("\n")).sort();
	const after = placeholders(extractFromText(rel, afterText, dict).map(c => c.en).join("\n")).sort();
	if (before.length === after.length && before.every((v, i) => v === after[i])) return null;
	return `占位符多重集变化: expected [${before.join(", ")}], got [${after.join(", ")}]`;
}

/** 校验译文占位符多重集守恒；违例返回差异描述，守恒返回 null。 */
export function placeholderViolation(en: string, zh: string): string | null {
	const a = placeholders(en);
	const b = placeholders(zh);
	if (a.length === b.length && a.every((v, i) => v === b[i])) return null;
	return `expected [${a.join(", ")}], got [${b.join(", ")}]`;
}

if (import.meta.main) {
	const argv = process.argv;
	const cfg = await loadConfig();
	const scopeArg = argv.includes("--scope") ? argv[argv.indexOf("--scope") + 1]!.split(",") : null;
	const candidates = await extractScope(scopeArg ?? cfg.scope);
	const out = path.join(ASSET_ROOT, "artifacts/candidates.json");
	const artifact = {
		$stage:
			"extract 阶段快照：反映当前工作区文本（apply 前=英文原文，apply 后=译文）；span 仅供定位，apply 会重解析取新 span",
		candidates,
	};
	await Bun.write(out, `${JSON.stringify(artifact, null, "\t")}\n`);
	const dict = await loadDict();
	const pending = candidates.filter(c => dictLookup(dict, c.file, c.en) === undefined);
	console.log(`candidates: ${candidates.length} → ${path.relative(ASSET_ROOT, out)}`);
	console.log(`dict hits: ${candidates.length - pending.length}, pending: ${pending.length}`);
}
