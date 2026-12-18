/**
 * lexicon — 翻译面词法判定的配置层（config/lexicon.json 单一来源）。
 * 上游新增显示属性 / 断言 matcher / 排序键时改配置即可，无需动脚本。
 * 同步加载：脚本启动一次，后续判定全走 Set（O(1)），不再 includes 线性扫。
 */
import * as fs from "node:fs";
import { configPath } from "./paths";

export interface Lexicon {
	displayProps: ReadonlySet<string>;
	functionalProps: ReadonlySet<string>;
	jsxTextProps: ReadonlySet<string>;
	matchers: ReadonlySet<string>;
	guardKeys: ReadonlySet<string>;
	guardVars: ReadonlySet<string>;
	ancestorValueKeys: ReadonlySet<string>;
	comparisonOps: ReadonlySet<string>;
	literalCallMethods: ReadonlySet<string>;
	uppercaseHeadings: ReadonlySet<string>;
}

interface RawLexicon {
	displayProps?: string[];
	functionalProps?: string[];
	jsxTextProps?: string[];
	matchers?: string[];
	guardKeys?: string[];
	guardVars?: string[];
	ancestorValueKeys?: string[];
	comparisonOps?: string[];
	literalCallMethods?: string[];
	uppercaseHeadings?: string[];
}

let cached: Lexicon | undefined;

/** 读词法配置（进程内缓存）。缺文件/缺字段/非数组即报错；空数组是合法空集（如无守卫变量），不抛。 */
export function loadLexicon(): Lexicon {
	if (cached !== undefined) return cached;
	const file = configPath("lexicon.json");
	let raw: RawLexicon;
	try {
		raw = JSON.parse(fs.readFileSync(file, "utf8")) as RawLexicon;
	} catch (err) {
		throw new Error(`词法配置不可用：${file}（${(err as Error).message}）`);
	}
	const set = (v: string[] | undefined, key: string): ReadonlySet<string> => {
		if (!Array.isArray(v)) throw new Error(`词法配置缺少 ${key} 或不是数组（${file}）`);
		return new Set(v);
	};
	cached = {
		displayProps: set(raw.displayProps, "displayProps"),
		functionalProps: set(raw.functionalProps, "functionalProps"),
		jsxTextProps: set(raw.jsxTextProps, "jsxTextProps"),
		matchers: set(raw.matchers, "matchers"),
		guardKeys: set(raw.guardKeys, "guardKeys"),
		guardVars: set(raw.guardVars, "guardVars"),
		ancestorValueKeys: set(raw.ancestorValueKeys, "ancestorValueKeys"),
		comparisonOps: set(raw.comparisonOps, "comparisonOps"),
		literalCallMethods: set(raw.literalCallMethods, "literalCallMethods"),
		uppercaseHeadings: set(raw.uppercaseHeadings, "uppercaseHeadings"),
	};
	return cached;
}

let cachedGroups: Readonly<Record<string, string>> | undefined;

/** 读设置分组显示名映射（config/settings-groups.json，进程内缓存）。缺文件/groups 非对象/值非字符串即报错；空对象合法（无映射时全部回退英文原名）。 */
export function loadSettingsGroups(): Readonly<Record<string, string>> {
	if (cachedGroups !== undefined) return cachedGroups;
	const file = configPath("settings-groups.json");
	let raw: { groups?: unknown };
	try {
		raw = JSON.parse(fs.readFileSync(file, "utf8")) as { groups?: unknown };
	} catch (err) {
		throw new Error(`分组映射配置不可用：${file}（${(err as Error).message}）`);
	}
	const g = raw.groups;
	if (typeof g !== "object" || g === null || Array.isArray(g)) {
		throw new Error(`分组映射配置缺少 groups 或不是对象（${file}）`);
	}
	for (const [key, value] of Object.entries(g)) {
		if (typeof value !== "string") {
			throw new Error(`分组映射配置 groups.${key} 不是字符串（${file}）`);
		}
	}
	cachedGroups = g as Record<string, string>;
	return cachedGroups;
}

/** CJK 统一判定（汉字/中文标点/全角符号）：提取、比较联动与残留扫描共用。 */
export const CJK_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;

/** 功能 token（auto/failed 小写或 PASS/FAIL 全大写枚举）：只在显式显示位置翻译。 */
export function isFunctionalToken(s: string): boolean {
	if (loadLexicon().uppercaseHeadings.has(s)) return false;
	return /^[a-z][a-z0-9_-]*$/.test(s) || /^[A-Z][A-Z0-9_]*$/.test(s);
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
