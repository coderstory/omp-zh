/**
 * patch — 源码补丁的共享应用骨架：读文件 → 已应用判定 → 锚点替换 → 写回。
 * 全部替换用函数式回调（译文/生成代码里的 $& / $` / $' / $n 不被当替换模式展开）。
 * 锚点失配或目标文件缺失立即抛错（补丁静默丢失比失败更糟）；报错全文由调用方给定，保持既有文案。
 */
import * as fs from "node:fs";
import { writeAtomicSync } from "./fsx";

export interface TextPatch {
	readonly from: string;
	readonly to: string;
	/** 锚点失配时的报错全文 */
	readonly error: string;
	/** from 缺失时跳过而非报错（旧版文案升级规则：干净上游态没有旧行） */
	readonly optional?: boolean;
}

export interface PatchFileOptions {
	/** 整文件已应用判定符号；命中即整体跳过 */
	readonly appliedMarker?: string;
	/** 目标文件缺失时的报错全文 */
	readonly missingError: string;
	/** 有实际改动时的日志行（入参=生效条数） */
	readonly log?: (changed: number) => string;
}

/** 对一个文件按序应用锚点替换（幂等）；返回生效条数。全部替换成功后才写回。 */
export function patchFile(file: string, edits: readonly TextPatch[], opts: PatchFileOptions): number {
	if (!fs.existsSync(file)) {
		throw new Error(opts.missingError);
	}
	let text = fs.readFileSync(file, "utf8");
	if (opts.appliedMarker && text.includes(opts.appliedMarker)) return 0;
	let changed = 0;
	for (const edit of edits) {
		// 已应用态优先判定；to 被 oxfmt 重排过时下面按「from 也不在」给出可诊断的报错
		if (text.includes(edit.to)) continue;
		if (!text.includes(edit.from)) {
			if (edit.optional) continue;
			throw new Error(edit.error);
		}
		// 锚点须唯一命中（参照 replay.py 口径）：多处命中会静默改错位置，拒改并抛可诊断错误
		const hits = text.split(edit.from).length - 1;
		if (hits !== 1) throw new Error(`${edit.error}（from 命中 ${hits} 次，须唯一）`);
		text = text.replace(edit.from, () => edit.to);
		changed++;
	}
	if (changed) {
		writeAtomicSync(file, text);
		if (opts.log) console.log(opts.log(changed));
	}
	return changed;
}