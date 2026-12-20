/**
 * it.each 末列断言判定定向回归（bug#28）：末列只有真正喂给 expect(...).matcher(...) 的
 * 期望实参才随词典同步；喂给被测函数的 fixture 输入列必须保持英文原文。
 * 夹具落隔离 OMP_SOURCE_ROOT 临时根，用后即删；不触碰真实 target 测试与 dict.json。
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ASSET_ROOT } from "../scripts/lib/paths";

const FIXTURE = `import { expect, it } from "bun:test";

declare function probe(input: string): string;

// 反例：末列 input 喂给 probe，是 fixture 输入，禁同步。
it.each([["ok", "Appearance"]])("probe returns expected for %s", (expected, input) => {
	expect(probe(input)).toBe(expected);
});

// 正例：末列 error 喂给 toThrow，是断言消息，应同步（独立键避免与反例同值互扰）。
it.each([["bad", "Model"]])("probe rejects with %s", (_input, error) => {
	expect(() => probe(_input)).toThrow(error);
});
`;

describe("it.each 末列断言判定（bug#28）", () => {
	test("fixture 输入列保持原文，toThrow 断言列随词典同步", async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "zh-cn-each-"));
		const rel = "packages/coding-agent/test/cli/each-fixture.test.ts";
		const file = path.join(root, rel);
		try {
			await Bun.write(file, FIXTURE);
			const run = (args: string[]) =>
				Bun.spawn([process.execPath, "scripts/apply.ts", ...args, "--no-fmt"], {
					cwd: ASSET_ROOT,
					env: { ...process.env, OMP_SOURCE_ROOT: root },
					stdout: "pipe",
					stderr: "pipe",
				});
			const a1 = run([]);
			expect(await a1.exited).toBe(0);
			const after = await Bun.file(file).text();
			// 反例输入列未被误改成中文
			expect(after).toContain('it.each([["ok", "Appearance"]])');
			expect(after).not.toContain('[["ok", "外观"]]');
			// 正例断言列已同步
			expect(after).toContain('it.each([["bad", "模型"]])');
			// 幂等：重跑零变更
			const a2 = run([]);
			expect(await a2.exited).toBe(0);
			expect(await new Response(a2.stdout).text()).toContain("idempotent");
			expect(await Bun.file(file).text()).toBe(after);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);
});
