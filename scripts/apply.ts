#!/usr/bin/env bun
/**
 * apply — 按词典把 scope 源文件与 testSync 断言中的英文原位替换为中文。
 * 重解析目标文件取新 span（禁信旧 candidates span），词典命中才替换；收集 span 一次性拼接；
 * 字符串按原引号转义、模板段转义 \\ ` ${；tips 整行替换保留占位符标记；幂等（重跑零变更）。
 * 测试同步：expect(...) matcher 的字符串实参 + ===/!==/includes/startsWith 两侧联动，词典命中才改。
 * 被改 ts 文件用当前 bun 的 oxfmt 归一。
 * 用法: bun zh-cn/scripts/apply.ts [--scope a.ts,b.ts] [--no-fmt]
 */
import type * as t from "@babel/types";
import { $ } from "bun";
import { LineIndex, parseSource, walkAst } from "./lib/ast";
import { argValue, hasFlag, isValidArgValue, splitScopeList } from "./lib/cli";
import { AppliedKeys, type Dict, dictLookup, loadDict } from "./lib/dict";
import { DEFAULT_CONCURRENCY, mapLimit, walkFiles, walkScopeFiles, writeAtomic } from "./lib/fsx";
import { isFunctionalToken, loadLexicon } from "./lib/lexicon";
import { SOURCE_ROOT, relPath } from "./lib/paths";
import { type Candidate, extractFromText, groupGuardSpanSet, loadConfig, validateScopeEntry } from "./extract";

const lex = loadLexicon();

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

/** 对一段源码文本按候选收集替换 span，一次性拼接返回新文本与替换数。 */
function spliceCandidates(text: string, candidates: Candidate[], file: string, dict: Dict): { text: string; hits: number } {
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
			// substring 落在带引号字符串字面量内部，译文必须按宿主引号转义；正则片段按正则元字符转义
			out = c.quote === "/"
				? zh.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
				: escapeForString(zh, c.quote ?? '"');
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
	// 已接受区间互不重叠 ⇒ 按终点升序即按起点升序；重叠判定只看「终点 > r.start 的第一段」
	// 是否起点 < r.end（其后各段起点更晚，不可能再伸入）。等长同终点时旧版 some 按接受序裁决，
	// 故同终点桶内保持接受序、新段插到桶尾，二分找桶尾后一段即等价。
	const accepted: typeof replacements = [];
	const accEnds: number[] = [];
	for (const r of replacements) {
		// 二分找第一个终点 > r.start 的段（终点严格大于；相等不算重叠）
		let lo = 0;
		let hi = accEnds.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (accEnds[mid]! <= r.span[0]) lo = mid + 1;
			else hi = mid;
		}
		if (lo < accepted.length && accepted[lo]!.span[0] < r.span[1]) continue;
		// 插入位置：第一个终点 > r.end 的段之前（同终点桶尾，保持先到先裁决）
		let ins = lo;
		let hi2 = accEnds.length;
		while (ins < hi2) {
			const mid = (ins + hi2) >> 1;
			if (accEnds[mid]! <= r.span[1]) ins = mid + 1;
			else hi2 = mid;
		}
		accepted.splice(ins, 0, r);
		accEnds.splice(ins, 0, r.span[1]);
	}
	// 收集片段一次性拼接（accepted 已按起点升序），避免逐候选整文拷贝
	const parts: string[] = [];
	let cursor = 0;
	let hits = 0;
	for (const r of accepted) {
		if (text.slice(r.span[0], r.span[1]) === r.out) continue; // 已是目标态（幂等）
		parts.push(text.slice(cursor, r.span[0]), r.out);
		cursor = r.span[1];
		hits++;
	}
	if (hits === 0) return { text, hits };
	parts.push(text.slice(cursor));
	return { text: parts.join(""), hits };
}

/** testSync 面：expect(...).matcher("…") 字符串实参 + ===/!==/includes/startsWith 两侧联动，词典命中才改。 */
function testSyncCandidates(rel: string, text: string, appliedKeys: AppliedKeys, dict: Dict): Candidate[] {
	const ast = parseSource(rel, text);
	const out: Candidate[] = [];
	const lines = new LineIndex(text);
	// 保护非断言位置的同名字面量（fixture/输入数据）：期望值若照抄 fixture，必须保持 fixture 原文，
	// 不能被词典误同步成中文（例：description: "Switch model" 与 toEqual 里的 "Switch model"）。
	// it/test/describe.each([...rows])(title, cb) 的表：仅当某行末列对应的回调参数确实被喂给
	// expect(...).matcher(...) 的期望实参（如 toThrow(error)）时，该末列才是断言消息需同步；
	// 否则末列是 fixture 输入（如 probe(input) 的 input），保持原文不同步（bug#28）。
	const eachBaseName = (n: t.Node): string | undefined => {
		if (n.type === "Identifier") return n.name;
		if (n.type === "MemberExpression") return eachBaseName(n.object);
		return undefined;
	};
	// 回调里被用作 matcher 期望实参的参数名集合（只认直接/嵌套 Identifier，不认变换后的值）。
	const assertionParamNames = (cb: t.ArrowFunctionExpression | t.FunctionExpression): Set<string> => {
		const params = new Set<string>();
		for (const p of cb.params) if (p.type === "Identifier") params.add(p.name);
		const asserted = new Set<string>();
		if (params.size === 0 || !cb.body) return asserted;
		walkAst(cb.body, n => {
			if (
				n.type === "CallExpression" &&
				n.callee.type === "MemberExpression" &&
				n.callee.property.type === "Identifier" &&
				lex.matchers.has(n.callee.property.name)
			) {
				for (const arg of n.arguments)
					walkAst(arg, a => {
						if (a.type === "Identifier" && params.has(a.name)) asserted.add(a.name);
					});
			}
		});
		return asserted;
	};
	// 透传包装节点（as const / satisfies / 非空断言 / 类型断言 / 括号）：取表与行时穿透，口径同 extract.ts WRAPPERS。
	const unwrap = (n: t.Node | null | undefined): t.Node | null | undefined => {
		let cur = n;
		while (
			cur &&
			(cur.type === "TSAsExpression" ||
				cur.type === "TSSatisfiesExpression" ||
				cur.type === "TSNonNullExpression" ||
				cur.type === "TSTypeAssertion" ||
				cur.type === "ParenthesizedExpression")
		)
			cur = cur.expression;
		return cur;
	};
	const eachAssertionCells = (node: t.Node): t.Node[] => {
		if (node.type !== "CallExpression" || node.callee.type !== "CallExpression") return [];
		const inner = node.callee;
		if (
			inner.callee.type !== "MemberExpression" ||
			inner.callee.property.type !== "Identifier" ||
			inner.callee.property.name !== "each"
		)
			return [];
		const base = eachBaseName(inner.callee.object);
		if (base !== "it" && base !== "test" && base !== "describe") return [];
		const table = unwrap(inner.arguments[0]);
		if (!table || table.type !== "ArrayExpression") return [];
		const cb = node.arguments[node.arguments.length - 1];
		if (!cb || (cb.type !== "ArrowFunctionExpression" && cb.type !== "FunctionExpression")) return [];
		const asserted = assertionParamNames(cb);
		if (asserted.size === 0) return [];
		const cells: t.Node[] = [];
		for (const rawRow of table.elements) {
			const row = unwrap(rawRow);
			if (row?.type !== "ArrayExpression" || row.elements.length < 2) continue;
			const idx = row.elements.length - 1;
			const last = unwrap(row.elements[idx]);
			if (!last || (last.type !== "StringLiteral" && last.type !== "TemplateLiteral")) continue;
			const param = cb.params[idx];
			if (param?.type === "Identifier" && asserted.has(param.name)) cells.push(last);
		}
		return cells;
	};
	const assertionCellSpans = new Set<string>();
	const titleSpans = new Set<string>();
	walkAst(ast, node => {
		for (const cell of eachAssertionCells(node)) assertionCellSpans.add(`${cell.start}:${cell.end}`);
		if (node.type !== "CallExpression") return;
		const callee = node.callee;
		const name =
			callee.type === "Identifier"
				? callee.name
				: callee.type === "MemberExpression" && callee.object.type === "Identifier"
					? callee.object.name // it.skip / describe.only 等
					: callee.type === "CallExpression" &&
							callee.callee.type === "MemberExpression" &&
							callee.callee.object.type === "Identifier"
						? callee.callee.object.name // it.each(...) / it.skip.each(...) 首层
						: undefined;
		if (name !== "it" && name !== "test" && name !== "describe") return;
		const title = node.arguments[0];
		if (title && (title.type === "StringLiteral" || title.type === "TemplateLiteral"))
			titleSpans.add(`${title.start}:${title.end}`);
	});
	// for-of 断言期望追踪（bug#48）：for (const x of [...]) 的 x 若被喂给 expect(...).matcher(...)，
	// 其字符串/模板元素是断言期望而非 fixture。按 AST 位置登记这些元素，既供 matcher 实参回溯同步，
	// 也让 collectProtected 跳过保护（否则同名字面量进保护集会拦掉 .includes 等断言同步）。
	const constArrayInits = new Map<string, t.ArrayExpression>();
	const forOfElements = new Map<string, t.Node[]>();
	const assertionSourceSpans = new Set<string>();
	const matcherArgNames = new Set<string>();
	walkAst(ast, node => {
		if (node.type === "VariableDeclaration" && node.kind === "const") {
			for (const d of node.declarations) {
				const init = unwrap(d.init);
				if (d.id.type === "Identifier" && init?.type === "ArrayExpression") constArrayInits.set(d.id.name, init);
			}
		}
		if (
			node.type === "CallExpression" &&
			node.callee.type === "MemberExpression" &&
			node.callee.property.type === "Identifier" &&
			lex.matchers.has(node.callee.property.name)
		) {
			for (const arg of node.arguments)
				walkAst(arg, a => {
					if (a.type === "Identifier") matcherArgNames.add(a.name);
				});
		}
	});
	walkAst(ast, node => {
		if (node.type !== "ForOfStatement" || node.left.type !== "VariableDeclaration" || node.left.kind !== "const") return;
		const decl = node.left.declarations[0];
		if (!decl || decl.id.type !== "Identifier" || !matcherArgNames.has(decl.id.name)) return;
		const right = unwrap(node.right);
		const arr =
			right?.type === "ArrayExpression"
				? right
				: right?.type === "Identifier"
					? constArrayInits.get(right.name)
					: undefined;
		if (!arr) return;
		const elems: t.Node[] = [];
		for (const el of arr.elements) {
			const u = unwrap(el);
			if (!u) continue;
			if (u.type === "StringLiteral" || u.type === "TemplateLiteral") {
				elems.push(u);
				assertionSourceSpans.add(`${u.start}:${u.end}`);
			}
		}
		if (elems.length > 0) forOfElements.set(decl.id.name, elems);
	});
	// 保护集索引：等值命中查 Set；非标题 fixture 的子串命中用 32 位字符掩码预过滤（pl.includes(lower) 的必要条件
	// 是 lower 的字符全在 pl 里），非 ASCII 统一落第 31 位——只会放宽不会漏判，includes 仍做最终裁决。
	// it/test/describe 标题只做等值保护：标题里偶然包含断言期望串（如 "BTW history"）不得拦同步（bug#25 B 桶）。
	const protectedExact = new Set<string>();
	const protectedLowers: string[] = [];
	const protectedMasks: number[] = [];
	const charMask = (s: string): number => {
		let mask = 0;
		for (let i = 0; i < s.length; i++) {
			const c = s.charCodeAt(i);
			mask |= c < 128 ? 1 << (c & 31) : 1 << 31;
		}
		return mask;
	};
	const addProtected = (value: string, titleOnly = false): void => {
		const pl = value.toLowerCase();
		protectedExact.add(pl);
		if (titleOnly) return;
		protectedLowers.push(pl);
		protectedMasks.push(charMask(pl));
	};
	// 用显式栈复刻同序遍历；跳过字段与旧递归一致。
	const collectProtected = (root: t.Node): void => {
		const stack: t.Node[] = [root];
		while (stack.length > 0) {
			const node = stack.pop()!;
			if (
				node.type === "CallExpression" &&
				node.callee.type === "MemberExpression" &&
				node.callee.property.type === "Identifier"
			) {
				const name = node.callee.property.name;
				if (lex.matchers.has(name) || ((name === "includes" || name === "startsWith") && node.arguments.length === 1)) {
					stack.push(node.callee);
					continue;
				}
			}
			if (node.type === "BinaryExpression" && (node.operator === "===" || node.operator === "!==")) continue;
			// it.each 断言列与 for-of 断言期望源是期望值不是 fixture，跳过保护，交给 visit 同步
			if (
				(node.type === "StringLiteral" || node.type === "TemplateLiteral") &&
				(assertionCellSpans.has(`${node.start}:${node.end}`) || assertionSourceSpans.has(`${node.start}:${node.end}`))
			)
				continue;
			if (node.type === "StringLiteral") addProtected(node.value, titleSpans.has(`${node.start}:${node.end}`));
			else if (node.type === "TemplateLiteral") {
				const titleOnly = titleSpans.has(`${node.start}:${node.end}`);
				for (const q of node.quasis) addProtected(q.value.cooked ?? q.value.raw, titleOnly);
			} else if (node.type === "JSXText") addProtected(node.value);
			const children: t.Node[] = [];
			for (const key of Object.keys(node)) {
				if (key === "loc" || key === "extra" || key.endsWith("Comments") || key === "innerComments") continue;
				const v = (node as unknown as Record<string, unknown>)[key];
				if (Array.isArray(v)) {
					for (const child of v) if (child && typeof child === "object" && "type" in child) children.push(child as t.Node);
				} else if (v && typeof v === "object" && "type" in v) children.push(v as t.Node);
			}
			for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
		}
	};
	collectProtected(ast);
	const isProtected = (value: string): boolean => {
		const lower = value.toLowerCase();
		if (protectedExact.has(lower)) return true;
		if (lower.length < 3) return false;
		const mask = charMask(lower);
		for (let i = 0; i < protectedLowers.length; i++) {
			const pl = protectedLowers[i]!;
			if (pl.length < lower.length) continue;
			if ((protectedMasks[i]! & mask) !== mask) continue;
			if (pl.includes(lower)) return true;
		}
		return false;
	};
	const pushString = (node: t.StringLiteral): void => {
		if (isGuarded([node.start!, node.end!])) return;
		if (isFunctionalToken(node.value)) return;
		if (isProtected(node.value)) return;
		out.push({
			file: rel,
			line: lines.lineAt(node.start!),
			kind: "string",
			en: node.value,
			span: [node.start!, node.end!],
		});
	};
	// for-of 断言期望的字符串元素：整串未命中词典时，按已应用键做子串替换（与 $ 用法行同口径，raw===value 才启用）。
	const pushStringSubstrings = (node: t.StringLiteral): void => {
		const raw = node.extra?.raw as string | undefined;
		if (raw === undefined || raw.slice(1, -1) !== node.value) return;
		const quote = text[node.start!];
		if (isGuarded([node.start!, node.end!])) return;
		for (const en of appliedKeys.values()) {
			if (isFunctionalToken(en)) continue;
			const at = node.value.indexOf(en);
			if (at < 0 || en.length < 4) continue;
			// 保守子串：跳过 trim 后为单个单词的键（guest/Session 等），避免误匹配复数或 fixture 专名；
			// 词边界按 trim 后尾字符判定：尾为字母数字时其后不得紧跟字母数字（guest 不匹配 guests），
			// 尾为空格/引号等（provider "、 active Collab ）则允许后接内容。多词/带标点键才同步。
			const trimmed = en.trim();
			if (!/[\s"'`.,:;!?()[\]{}<>/\\-]/.test(trimmed)) continue;
			const trimmedEnd = at + en.length - (en.length - en.trimEnd().length);
			if (
				/[A-Za-z0-9]/.test(trimmed[trimmed.length - 1]!) &&
				trimmedEnd < node.value.length &&
				/[A-Za-z0-9]/.test(node.value[trimmedEnd]!)
			)
				continue;
			const s = node.start! + 1 + at;
			out.push({ file: rel, line: lines.lineAt(s), kind: "substring", en, span: [s, s + en.length], quote });
		}
	};
	// 模板串断言（`Timed out downloading ${url}…`）：对每个文本段（quasi）做词典子串替换，插值 ${...} 原样保留。
	// 配置夹具识别：模板首段若是 YAML/JSON 结构（键: 值行、缩进、列表项、注释），属协议/配置键面，
	// 整模板跳过词典子串替换，防止把 modelRoles:/patterns: 等配置键当显示文案翻坏（bug#36）。
	// 判定宁严勿宽：误判方向是漏翻一条断言同步，绝不引入误翻；单行文案（如 "Timed out downloading "）不受影响。
	const isConfigFixtureText = (s: string): boolean => {
		const trimmed = s.trimStart();
		if (trimmed.startsWith("{") && /"[^"\n]+"\s*:/.test(trimmed)) return true; // JSON 对象（引号键）
		const nonEmpty = s.split("\n").filter(l => l.trim() !== "");
		if (nonEmpty.length < 2) return false;
		// YAML 结构行：缩进/裸键/引号键 + 冒号、列表项、# 注释
		const structural = /^(?:\s*#|\s*-|\s*(?:"[^"]+"|'[^']+'|[\w.$-]+)\s*:(?:\s|$))/;
		let hits = 0;
		for (const line of nonEmpty) if (structural.test(line)) hits++;
		return hits >= 2 && hits * 2 > nonEmpty.length;
	};
	const pushTemplateQuasis = (node: t.TemplateLiteral): void => {
		const first = node.quasis[0];
		if (!first) return;
		const firstCooked = first.value.cooked ?? first.value.raw;
		// 首段为配置夹具时整模板跳过（保住 settings-yaml-comments 硬约束，与旧行为一致）
		if (isConfigFixtureText(firstCooked)) return;
		for (let qi = 0; qi < node.quasis.length; qi++) {
			const quasi = node.quasis[qi]!;
			const cooked = quasi.value.cooked ?? quasi.value.raw;
			if (quasi.value.raw !== cooked) continue; // 含转义时 cooked 索引≠源码偏移，跳过该段
			if (isConfigFixtureText(cooked)) continue; // 后续段若为配置夹具结构，跳过该段
			if (qi === 0) {
				// 首段：子串替换（与旧行为一致）
				for (const en of appliedKeys.values()) {
					if (isFunctionalToken(en)) continue;
					const at = cooked.indexOf(en);
					if (at < 0 || en.length < 4) continue;
					const s = quasi.start! + at;
					if (isGuarded([s, s + en.length])) continue;
					out.push({ file: rel, line: lines.lineAt(s), kind: "substring", en, span: [s, s + en.length], quote: "`" });
				}
			} else {
				// 后续段：仅整段命中词典键才替换（宁漏勿错：避免源码面未同步的子串被测试面误翻）
				if (isFunctionalToken(cooked)) continue;
				const zh = dictLookup(dict, rel, cooked);
				if (zh === undefined || !appliedKeys.has(cooked)) continue;
				const s = quasi.start!;
				if (isGuarded([s, s + cooked.length])) continue;
				out.push({ file: rel, line: lines.lineAt(s), kind: "substring", en: cooked, span: [s, s + cooked.length], quote: "`" });
			}
		}
	};
	const isHit = (node: t.Node): node is t.StringLiteral =>
		node.type === "StringLiteral" &&
		!isFunctionalToken(node.value) &&
		dictLookup(dict, rel, node.value) !== undefined;
	// apply 级守卫：group/ui.group 与 TAB_GROUPS 串即使词典命中也不改（与候选级排除双保险）
	const guarded = groupGuardSpanSet(rel, text);
	const isGuarded = (span: [number, number]): boolean => guarded.contains(span[0], span[1]);
	// matcher 实参是常量引用时（const usage = "…"），改其初始化串而非引用点
	const constInits = new Map<string, t.StringLiteral>();
	// 旧 collectConsts 不跳注释字段：注释里的 VariableDeclaration 结构不存在，访问序对结果无影响
	walkAst(ast, node => {
		if (node.type === "VariableDeclaration" && node.kind === "const") {
			for (const d of node.declarations) {
				if (d.id.type === "Identifier" && d.init?.type === "StringLiteral") constInits.set(d.id.name, d.init);
			}
		}
	});
	// 正则断言（toMatch(/Submit\s+Decline\s+Cancel/)）：只同步词典整串命中的纯文本片段，
	// \s+ 等元字符结构、转义序列与字符类原样保留（bug#25 C 桶）。pattern 与源码逐字符对齐，
	// 遇转义/元字符即断段；量词紧跟片段尾字符时该字符留在原文（"Cancel?" 不同步 "Cance"）。
	const pushRegExpFragments = (node: t.RegExpLiteral): void => {
		const p = node.pattern;
		const base = node.start! + 1;
		if (text.slice(base, base + p.length) !== p) return; // pattern 与源码不对齐时宁漏勿错
		const meta = /[.*+?^${}()|[\]\\]/;
		const quantifier = /[*+?{]/;
		let i = 0;
		let fragStart = -1;
		const flush = (end: number): void => {
			if (fragStart < 0) return;
			let stop = end;
			if (stop > fragStart && stop < p.length && quantifier.test(p[stop]!)) stop--; // 尾字符被量词修饰，留给原文
			let frag = p.slice(fragStart, stop);
			const lead = frag.length - frag.trimStart().length;
			frag = frag.trim();
			const s = base + fragStart + lead;
			if (
				frag.length >= 2 &&
				!isFunctionalToken(frag) &&
				appliedKeys.has(frag) &&
				dictLookup(dict, rel, frag) !== undefined &&
				!isGuarded([s, s + frag.length])
			) {
				out.push({ file: rel, line: lines.lineAt(s), kind: "substring", en: frag, span: [s, s + frag.length], quote: "/" });
			}
			fragStart = -1;
		};
		let inClass = false;
		while (i < p.length) {
			const ch = p[i]!;
			if (ch === "\\") {
				flush(i);
				i += 2; // 转义序列整体跳过（\s \. \/ 等），不当文案
				continue;
			}
			if (inClass) {
				if (ch === "]") inClass = false;
				i++;
				continue;
			}
			if (ch === "[") {
				flush(i);
				inClass = true;
				i++;
				continue;
			}
			if (meta.test(ch)) {
				flush(i);
				i++;
				continue;
			}
			if (fragStart < 0) fragStart = i;
			i++;
		}
		flush(p.length);
	};
	const visit = (node: t.Node): void => {
		// it.each 表最后一列断言消息：字符串整串命中即同步；模板串（`Timed out downloading ${url}…`）
		// 对每个文本段做词典子串替换，插值 ${...} 保持原样。
		for (const cell of eachAssertionCells(node)) {
			if (cell.type === "StringLiteral") {
				if (isHit(cell)) pushString(cell);
				continue;
			}
			pushTemplateQuasis(cell);
		}
		if (
			node.type === "CallExpression" &&
			node.callee.type === "MemberExpression" &&
			node.callee.property.type === "Identifier"
		) {
			const name = node.callee.property.name;
			// expect(...).toBe("…") / expect(...).toContain("…")：matcher 实参内字符串（含对象/数组嵌套与常量引用回溯）
			if (lex.matchers.has(name)) {
				const visitExpected = (n: t.Node): void => {
					if (isHit(n)) {
						pushString(n);
						return;
					}
					if (n.type === "RegExpLiteral") {
						pushRegExpFragments(n);
						return;
					}
					if (n.type === "TemplateLiteral") {
						pushTemplateQuasis(n);
						return;
					}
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
					// for-of 断言期望：把循环元素的字符串/模板按 matcher 期望同步（bug#48）
					if (arg.type === "Identifier") {
						for (const el of forOfElements.get(arg.name) ?? []) {
							if (el.type === "StringLiteral") {
								if (isHit(el)) pushString(el);
								else pushStringSubstrings(el);
							} else if (el.type === "TemplateLiteral") pushTemplateQuasis(el as t.TemplateLiteral);
						}
					}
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
							for (const en of appliedKeys.values()) {
								if (isFunctionalToken(en)) continue;
								const at = init.value.indexOf(en);
								if (at < 0 || en.length < 4) continue;
								const s = init.start! + 1 + at;
								out.push({
									file: rel,
									line: lines.lineAt(s),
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
		// 递归而非 walkAst：visitExpected/it.each 会对同一子树二次访问产生重复候选，
		// 重复项参与 splice 的等长排序竞争，改单遍会改变接受结果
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

export async function runApply(args: string[]): Promise<number> {
	const cfg = await loadConfig();
	const dict = await loadDict();
	let scopeArg: string[] | null = null;
	if (hasFlag(args, "--scope")) {
		const scopeRaw = argValue(args, "--scope");
		if (!isValidArgValue(scopeRaw)) {
			console.error("apply: --scope 需要一个合法参数（逗号分隔的文件或目录）");
			return 2;
		}
		scopeArg = splitScopeList(scopeRaw);
		for (const entry of scopeArg) {
			const bad = validateScopeEntry(entry);
			if (bad) {
				console.error(`apply: 非法 --scope 条目（${bad}）`);
				return 2;
			}
		}
	}
	const scope = scopeArg ?? cfg.scope;

	const changed: string[] = [];
	const appliedKeys = new AppliedKeys(dict);
	let totalHits = 0;

	// 解析缓存只有 32 条：按批预读+预解析，批内 extractFromText/groupGuardSpans/testSync 全部命中缓存，
	// 每文件只解析一次；批大小 ≤ 缓存上限，处理仍按枚举序串行，appliedKeys 插入序与旧版一致。
	const scopeFiles = walkScopeFiles(SOURCE_ROOT, scope);
	// 写盘延迟到阶段末并发原子写（临时名含 pid+序号，并发安全）：任一写失败 mapLimit 整体抛错
	const pendingWrites: { abs: string; text: string }[] = [];
	const PARSE_BATCH = 24;
	for (let i = 0; i < scopeFiles.length; i += PARSE_BATCH) {
		const batch = scopeFiles.slice(i, i + PARSE_BATCH);
		const texts = await mapLimit(batch, DEFAULT_CONCURRENCY, async abs => {
			const text = await Bun.file(abs).text();
			// tips.txt 走行模式提取，不进 AST 解析（parseSource 对纯文本会抛语法错）
			if (!abs.endsWith(".txt")) parseSource(relPath(abs), text);
			return text;
		});
		for (let j = 0; j < batch.length; j++) {
			const abs = batch[j]!;
			const rel = relPath(abs);
			const text = texts[j]!;
			const guarded = groupGuardSpanSet(rel, text);
			const cs = extractFromText(rel, text, dict).filter(c => !guarded.contains(c.span[0], c.span[1]));
			// 命中集合同时从词典英文键与已应用中文译文反推，保证部分 apply 后再全量 apply 仍能同步测试
			for (const c of cs) appliedKeys.add(rel, c.en);
			const { text: next, hits } = spliceCandidates(text, cs, rel, dict);
			if (hits > 0) {
				pendingWrites.push({ abs, text: next });
				changed.push(abs);
				totalHits += hits;
				console.log(`${rel}: ${hits} replacements`);
			}
		}
	}
	await mapLimit(pendingWrites, DEFAULT_CONCURRENCY, async p => writeAtomic(p.abs, p.text));
	pendingWrites.length = 0;

	if (!scopeArg) {
		const testFiles: string[] = [];
		for (const entry of cfg.testSync) {
			for (const abs of walkFiles(SOURCE_ROOT, entry)) {
				if (/\.(ts|tsx)$/.test(abs)) testFiles.push(abs);
			}
		}
		// override-only 断言片段（源码无对应整串、不在 entries）不在 scope 命中集合里，
		// 显式并入 appliedKeys 供 it.each 模板/正则断言的子串替换；只并入 testSync 面文件的键——
		// 源码面 override-only 键在测试文件 dictLookup 查不到（无 entries 兜底），并入纯属无效集合膨胀。
		const testRels = new Set(testFiles.map(relPath));
		for (const key of Object.keys(dict.overrides)) {
			const sep = key.indexOf("::");
			if (sep >= 0 && testRels.has(key.slice(0, sep))) appliedKeys.addKey(key.slice(sep + 2));
		}
		for (let i = 0; i < testFiles.length; i += PARSE_BATCH) {
			const batch = testFiles.slice(i, i + PARSE_BATCH);
			const texts = await mapLimit(batch, DEFAULT_CONCURRENCY, async abs => {
				const text = await Bun.file(abs).text();
				parseSource(relPath(abs), text);
				return text;
			});
			for (let j = 0; j < batch.length; j++) {
				const abs = batch[j]!;
				const rel = relPath(abs);
				const text = texts[j]!;
				const { text: next, hits } = spliceCandidates(text, testSyncCandidates(rel, text, appliedKeys, dict), rel, dict);
				if (hits > 0) {
					pendingWrites.push({ abs, text: next });
					changed.push(abs);
					totalHits += hits;
					console.log(`${rel}: ${hits} test-sync replacements`);
				}
			}
		}
		await mapLimit(pendingWrites, DEFAULT_CONCURRENCY, async p => writeAtomic(p.abs, p.text));
		pendingWrites.length = 0;
	}

	const tsChanged = changed.filter(f => /\.(ts|tsx)$/.test(f));
	if (tsChanged.length > 0 && !args.includes("--no-fmt")) {
		const rels = tsChanged.map(f => relPath(f));
		for (let i = 0; i < rels.length; i += 40) {
			const batch = rels.slice(i, i + 40);
			try {
				await $`${process.execPath} x oxfmt ${batch}`.cwd(SOURCE_ROOT).quiet();
			} catch (err) {
				// 上游 .oxfmtrc.json ignorePatterns（如 browser-relay/extension）可能整批命中：
				// oxfmt 对「全部被忽略」报 "Expected at least one target file" 退出 2，跳过该批即可。
				// Bun shell 抛的 stderr 是 Buffer/Uint8Array，必须显式解码成文本再判定（String() 对非 Buffer 的
				// Uint8Array 只会得到逗号分隔的字节码，跳过分支会失效并把整批忽略当致命错误抛出）。
				const raw = err && typeof err === "object" && "stderr" in err ? err.stderr : undefined;
				const stderr =
					typeof raw === "string"
						? raw
						: raw instanceof Uint8Array
							? new TextDecoder().decode(raw)
							: "";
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
	return 0;
}

if (import.meta.main) process.exit(await runApply(process.argv.slice(2)));