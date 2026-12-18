/**
 * dict — 词典加载与索引。
 * 加载失败不再静默返回空词典（旧实现会让 apply 悄悄零替换）；
 * 反查索引（译文→英文键）一次建好，供 apply 的测试断言同步复用。
 */
import { dictPath } from "./paths";
import { readJson, writeJsonAtomic } from "./fsx";

export interface Dict {
	glossary: Record<string, string>;
	entries: Record<string, string>;
	overrides: Record<string, string>;
}

/** 读主词典；文件缺失即报错（资产根指错会让 apply 静默零替换报幂等，是真隐患），JSON 坏也抛错。 */
export async function loadDict(): Promise<Dict> {
	const raw = await readJson<Partial<Dict>>(dictPath());
	if (raw === null) throw new Error(`主词典缺失：${dictPath()}（请确认 OMP_ASSET_ROOT 指向正确的资产根）`);
	return {
		glossary: raw.glossary ?? {},
		entries: raw.entries ?? {},
		overrides: raw.overrides ?? {},
	};
}

/** 原子落盘主词典。 */
export async function saveDict(dict: Dict): Promise<void> {
	await writeJsonAtomic(dictPath(), dict);
}

/** 词典查找：file::en 覆盖优先，其次全局词条。未命中返回 undefined。 */
export function dictLookup(dict: Dict, file: string, en: string): string | undefined {
	return dict.overrides[`${file}::${en}`] ?? dict.entries[en];
}

/**
 * 已应用键索引：从词典英文键与译文双向反推「本文件里哪些串属于已翻译面」。
 * 部分 apply 后再全量 apply 时，测试断言仍能同步（旧实现每文件重建 Map）。
 */
export class AppliedKeys {
	private readonly zhToEn = new Map<string, string[]>();
	private readonly fileZhToEn = new Map<string, Map<string, string[]>>();
	private readonly keys = new Set<string>();
	constructor(private readonly dict: Dict) {
		for (const [en, zh] of Object.entries(dict.entries)) {
			const list = this.zhToEn.get(zh);
			if (list) list.push(en);
			else this.zhToEn.set(zh, [en]);
		}
		for (const [key, zh] of Object.entries(dict.overrides)) {
			const sep = key.indexOf("::");
			if (sep < 0) continue;
			const file = key.slice(0, sep);
			const en = key.slice(sep + 2);
			let perFile = this.fileZhToEn.get(file);
			if (!perFile) {
				perFile = new Map<string, string[]>();
				this.fileZhToEn.set(file, perFile);
			}
			const list = perFile.get(zh);
			if (list) list.push(en);
			else perFile.set(zh, [en]);
		}
	}
	/** 登记一个候选原文（可能是英文键，也可能是已应用的中文译文）。 */
	add(file: string, value: string): void {
		if (dictLookup(this.dict, file, value) !== undefined) this.keys.add(value);
		for (const en of this.zhToEn.get(value) ?? []) this.keys.add(en);
		for (const en of this.fileZhToEn.get(file)?.get(value) ?? []) this.keys.add(en);
	}
	/** 无条件并入一个键：override-only 断言片段可能不在 entries，add 的词典闸门会漏掉它们。 */
	addKey(value: string): void {
		this.keys.add(value);
	}
	has(value: string): boolean {
		return this.keys.has(value);
	}
	values(): IterableIterator<string> {
		return this.keys.values();
	}
	get size(): number {
		return this.keys.size;
	}
}

/** 占位符多重集：{key:…}/{keys:…}/{tap:…}/{action:…}、{0} 类序号占位、[label](url)、[NO-TERN]/[NEW] 标记、${…} 插值、printf 类 %s/%d 等（含 %% 转义）。 */
const PLACEHOLDER_PATTERNS: readonly RegExp[] = [
	/\{(?:key|keys|tap|action):[^}]*\}/g,
	/\{\d+\}/g,
	/\[[^\]\n]+\]\([^)\n]*\)/g,
	/\[NO-TERN\]/g,
	/\[NEW\]/g,
	/\$\{[^}]*\}/g,
	// printf 风格：%[位置参数$][旗标][宽度][.精度]转换符；%% 是字面百分号转义，也须守恒。
	// 旗标不含空格：文案里「50% of …」的 % 后是空格，不是占位符，避免误报。
	/%(?:\d+\$)?[-+#0]*\d*(?:\.\d+)?[sdifouxXeEgGaAcspn%]/g,
];

export function placeholders(s: string): string[] {
	const found: string[] = [];
	for (const re of PLACEHOLDER_PATTERNS) found.push(...(s.match(re) ?? []));
	return found.sort();
}

/** 校验译文占位符多重集守恒；违例返回差异描述，守恒返回 null。 */
export function placeholderViolation(en: string, zh: string): string | null {
	const a = placeholders(en);
	const b = placeholders(zh);
	if (a.length === b.length && a.every((v, i) => v === b[i])) return null;
	return `expected [${a.join(", ")}], got [${b.join(", ")}]`;
}
