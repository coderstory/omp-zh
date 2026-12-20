/**
 * patch-target 回归：目标文件缺失立即报错（补丁静默丢失比失败更糟）；settings.tsx 的导入锚点
 * 取 import 收尾行而非相邻导入名；对已打补丁的真实 target 幂等通过。
 * 空源码根与 settings.tsx 夹具均落系统临时目录。
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ASSET_ROOT } from "../scripts/lib/paths";
import { patchSettingsUi } from "../scripts/patch-target";

const SCRIPT = path.join(ASSET_ROOT, "scripts/patch-target.ts");
const count = (text: string, needle: string): number => text.split(needle).length - 1;

/** 上游在 getSettingsForTab 与 SETTING_TABS 之间插入过 offeredOptions：锚点若写成相邻导入名，遇到这种插入就失配。 */
const UPSTREAM_SETTINGS_TSX = [
	"import {",
	"\teditedValues,",
	"\tgetSettingDef,",
	"\tgetSettingsForTab,",
	"\tofferedOptions,",
	"\tSETTING_TABS,",
	"\ttype SettingDef,",
	'} from "../../../config/settings-defs";',
	"export function headingWidth(defs: SettingDef[]): number {",
	"\tlet widest = 0;",
	"\tfor (const def of defs) {",
	"\t\tif (def.group) widest = Math.max(widest, Bun.stringWidth(def.group));",
	"\t}",
	"\treturn widest;",
	"}",
	"function pushHeading(def: SettingDef, items: unknown[]): void {",
	"\tif (def.group) items.push({ id: `__heading:${def.group}`, label: def.group, heading: true, shown: \"\" });",
	"}",
	"function entry(item: SettingsHost, slug: string, group: string): unknown {",
	"\treturn item.page",
	"\t\t? { id: `${item.page}/${slug}`, title: group, page: item.page }",
	"\t\t\t\t: { id: slug, title: group };",
	"}",
].join("\n");

describe("patch-target（显示层补丁）", () => {
	test("目标文件缺失：立即报错，不再静默跳过", () => {
		const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omp-zh-patch-target-"));
		try {
			const r = Bun.spawnSync([process.execPath, SCRIPT], {
				env: { ...process.env, OMP_SOURCE_ROOT: emptyRoot },
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(r.exitCode).not.toBe(0);
			expect(new TextDecoder().decode(r.stderr)).toContain("settings-defs.ts 目标文件不存在");
		} finally {
			fs.rmSync(emptyRoot, { recursive: true, force: true });
		}
	});

	test("真实 target：补丁已应用时幂等通过", () => {
		const r = Bun.spawnSync([process.execPath, SCRIPT], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
		expect(r.exitCode).toBe(0);
	});

	test("settings.tsx 导入锚点：导入列表中间插入新导入名仍能命中，重复调用不改文件", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-zh-settings-ui-"));
		try {
			const dir = path.join(root, "packages/coding-agent/src/ui/overlays/settings");
			fs.mkdirSync(dir, { recursive: true });
			const file = path.join(dir, "settings.tsx");
			fs.writeFileSync(file, UPSTREAM_SETTINGS_TSX);
			patchSettingsUi(root);
			const patched = fs.readFileSync(file, "utf8");
			expect(count(patched, '\tsettingGroupLabel,\n} from "../../../config/settings-defs";')).toBe(1);
			expect(count(patched, "settingGroupLabel(def.group)")).toBe(2);
			expect(count(patched, "settingGroupLabel(group)")).toBe(2);
			patchSettingsUi(root);
			expect(fs.readFileSync(file, "utf8")).toBe(patched);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
