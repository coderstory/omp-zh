/**
 * cli — 命令行带值选项的统一取值口径（run.ts 与四个阶段脚本共用）。
 * `--flag value` 与 `--flag=value` 等价；值缺失、纯空白、以 - 开头一律算用法错误。
 * 必须带值还是可缺省、缺省兜什么，由调用方按各自契约决定，本模块只做识别与合法性判定。
 */

/** 选项是否出现（含 --flag=value 写法）。 */
export function hasFlag(args: readonly string[], flag: string): boolean {
	return args.some(a => a === flag || a.startsWith(`${flag}=`));
}

/** 取选项原始值；未出现返回 undefined。合法性交 isValidArgValue 判定。 */
export function argValue(args: readonly string[], flag: string): string | undefined {
	const i = args.indexOf(flag);
	if (i >= 0) return args[i + 1];
	const eq = args.find(a => a.startsWith(`${flag}=`));
	return eq === undefined ? undefined : eq.slice(flag.length + 1);
}

/** 合法值：非空、非纯空白、不以 - 开头（以 - 开头说明把下一个选项当成了值）。 */
export function isValidArgValue(value: string | undefined): value is string {
	return value !== undefined && value.trim() !== "" && !value.startsWith("-");
}

/** 逗号分隔列表 → 去首尾空白的条目数组；空条目保留，由调用方按各自口径报错。 */
export function splitScopeList(raw: string): string[] {
	return raw.split(",").map(s => s.trim());
}