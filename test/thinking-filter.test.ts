/**
 * 思考套话过滤回归（bug#53）：从 patch-target.ts 提取 THINKING_FILTER_CODE 隔离执行，
 * 不依赖 target/。锁「诉求」变体漏判与实质内容保留两类真回归。
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const src = fs.readFileSync(path.join(import.meta.dir, "../scripts/patch-target.ts"), "utf8");
const m = src.match(/const THINKING_FILTER_CODE = String\.raw`([\s\S]*?)`;/);
if (!m) throw new Error("未找到 THINKING_FILTER_CODE（patch-target.ts 结构变化）");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-zh-filter-"));
const modPath = path.join(tmp, "filter.ts");
fs.writeFileSync(modPath, m[1]!);
// 模块路径运行时生成（临时目录隔离执行提取的代码段），静态 import 无法指向该文件。
const { stripThinkingBoilerplate } = (await import(modPath)) as {
	stripThinkingBoilerplate: (text: string) => string;
};
fs.rmSync(tmp, { recursive: true, force: true });

describe("stripThinkingBoilerplate（思考套话过滤）", () => {
	test("「诉求」变体套话被滤掉（bug#53 漏判回归）", () => {
		expect(stripThinkingBoilerplate("我需要先理清用户的诉求和已有信息。")).toBe("");
	});

	test("套话后接实质内容：只滤套话句，保留实质句", () => {
		const text = "我需要先理清用户的诉求和已有信息。先不要臆测，用户「编译安装？」应理解为授权执行 build 和 install。";
		expect(stripThinkingBoilerplate(text)).toBe("用户「编译安装？」应理解为授权执行 build 和 install。");
	});

	test("既有变体仍滤空：目标/需求/意图", () => {
		expect(stripThinkingBoilerplate("我需要先理解用户的目标和已有信息，不假设也不仓促回答。")).toBe("");
		expect(stripThinkingBoilerplate("先明确用户目标和已有信息，不臆测、不急着回答。")).toBe("");
	});

	test("「掌握/厘清」变体套话被滤掉（bug#54 漏判回归）", () => {
		expect(stripThinkingBoilerplate("掌握现有信息。")).toBe("");
		expect(stripThinkingBoilerplate("我应先厘清用户的真实诉求和已有信息。")).toBe("");
		const text = "掌握现有信息。我先厘清用户真实意图，避免臆测；再确认 -pl 不可用并写入长期约定，随后保留根测试并继续。";
		expect(stripThinkingBoilerplate(text)).toBe("再确认 -pl 不可用并写入长期约定，随后保留根测试并继续。");
	});

	test("含实质内容的思考原样保留（防误杀）", () => {
		const text = "读取 scripts/apply.ts 确认替换逻辑。";
		expect(stripThinkingBoilerplate(text)).toBe(text);
	});
});