/**
 * ast — 解析缓存、行号索引、统一 AST 遍历。
 * 三个热点在此收口：
 * ① 同一份文本只解析一次（apply/verify 过去每文件解析 2–3 次）；
 * ② 行号用换行位置数组 + 二分（旧实现每个候选都 slice+split 整段前缀，O(n²)）；
 * ③ 遍历用显式栈（深嵌套文件不爆栈），并跳过注释/loc/extra 等无子节点字段。
 */
import { parse } from "@babel/parser";
import type * as t from "@babel/types";

export type Ast = t.File;

/** 遍历时跳过的元数据字段（不含子节点，扫它们纯属浪费）。 */
const SKIP_KEYS: Record<string, true> = {
	loc: true,
	extra: true,
	leadingComments: true,
	trailingComments: true,
	innerComments: true,
	comments: true,
	tokens: true,
};

/** 缓存上限：跨阶段复用同一文件的 AST，但不囤积整仓（1760 文件全量驻留会到 GB 级）。 */
const PARSE_CACHE_MAX = 32;
const parseCache = new Map<string, Ast>();

/**
 * 按文件后缀选插件。errorRecovery 只容忍可恢复的语法错误，不是万能容错：
 * .ts 模式下遇到 JSX 等结构仍会抛 SyntaxError。
 * 缓存键含插件模式：同一段文本在 .ts 与 .tsx 下解析结果不同（JSX），不能互相命中。
 * 缓存返回的是共享可变 AST：消费方必须只读，改节点会污染后续所有命中。
 */
export function parseSource(rel: string, text: string): Ast {
	const jsx = /\.(tsx|jsx)$/.test(rel);
	const key = `${jsx ? "x" : "t"}\u0000${text}`;
	const cached = parseCache.get(key);
	if (cached !== undefined) {
		// LRU：命中即移到队尾
		parseCache.delete(key);
		parseCache.set(key, cached);
		return cached;
	}
	const ast = parse(text, {
		sourceType: "module",
		errorRecovery: true,
		plugins: jsx ? ["typescript", "jsx"] : ["typescript"],
	});
	parseCache.set(key, ast);
	if (parseCache.size > PARSE_CACHE_MAX) {
		const oldest = parseCache.keys().next().value;
		if (oldest !== undefined) parseCache.delete(oldest);
	}
	return ast;
}

/** 清空解析缓存（长跑编排里避免堆积整仓 AST）。 */
export function clearParseCache(): void {
	parseCache.clear();
}

/** 行号索引：一次扫全文记换行位置，之后 O(log n) 定位。 */
export class LineIndex {
	private readonly breaks: number[] = [];
	constructor(text: string) {
		for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) this.breaks.push(i);
	}
	/** 1 基行号，与旧实现 slice(0,pos).split("\n").length 等价。 */
	lineAt(pos: number): number {
		let lo = 0;
		let hi = this.breaks.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (this.breaks[mid]! < pos) lo = mid + 1;
			else hi = mid;
		}
		return lo + 1;
	}
}

/**
 * 前序遍历（与递归版同序：对象字段按 Object.keys 顺序，数组按下标）。
 * visit 返回 false 时不再深入该节点子树。
 */
export function walkAst(root: t.Node, visit: (node: t.Node, parent: t.Node | undefined) => boolean | void): void {
	const stack: { node: t.Node; parent: t.Node | undefined }[] = [{ node: root, parent: undefined }];
	while (stack.length > 0) {
		const { node, parent } = stack.pop()!;
		if (visit(node, parent) === false) continue;
		const record = node as unknown as Record<string, unknown>;
		const children: { node: t.Node; parent: t.Node }[] = [];
		for (const key of Object.keys(node)) {
			if (SKIP_KEYS[key] === true) continue;
			const v = record[key];
			if (Array.isArray(v)) {
				for (const child of v) {
					if (child && typeof child === "object" && "type" in child) {
						children.push({ node: child as t.Node, parent: node });
					}
				}
			} else if (v && typeof v === "object" && "type" in v) {
				children.push({ node: v as t.Node, parent: node });
			}
		}
		for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
	}
}

/** 有序区间的包含判定（守卫 span 用；线性 some 换成二分 + 前缀最大终点）。 */
export class SpanSet {
	private readonly spans: [number, number][];
	/** prefixMax[i] = 前 i+1 个区间里最大的终点：区间可互相重叠，靠前的短区间不能截断查找。 */
	private readonly prefixMax: number[];
	constructor(spans: readonly [number, number][]) {
		this.spans = [...spans].sort((a, b) => a[0] - b[0] || b[1] - a[1]);
		this.prefixMax = [];
		let max = -Infinity;
		for (const [, end] of this.spans) {
			max = Math.max(max, end);
			this.prefixMax.push(max);
		}
	}
	get size(): number {
		return this.spans.length;
	}
	/** span 是否被某个区间完整包含。 */
	contains(start: number, end: number): boolean {
		// 二分找最后一个起点 <= start 的区间，其前缀最大终点够长即被包含
		let lo = 0;
		let hi = this.spans.length - 1;
		let idx = -1;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			if (this.spans[mid]![0] <= start) {
				idx = mid;
				lo = mid + 1;
			} else hi = mid - 1;
		}
		return idx >= 0 && this.prefixMax[idx]! >= end;
	}
}
