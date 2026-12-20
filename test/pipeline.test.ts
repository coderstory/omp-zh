/**
 * zh-cn 流水线单测：纯函数（提取/词典/占位符）+ CLI 黑盒（apply 幂等/verify/translate 拒绝）。
 * fixture 落临时目录，用后即删；不触碰真实 scope 源文件与 dict.json。
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import * as path from "node:path";
import {
	type Dict,
	ASSET_ROOT,
	SOURCE_ROOT,
	dictLookup,
	extractFromText,
	looksLikeProse,
	placeholderConservationViolation,
	placeholderViolation,
	placeholders,
} from "../scripts/extract";

const dict: Dict = {
	glossary: {},
	entries: { Appearance: "外观", "Save changes": "保存更改" },
	overrides: { "a.ts::Appearance": "界面外观" },
};

describe("dictLookup", () => {
	test("file::en 覆盖优先于全局词条", () => {
		expect(dictLookup(dict, "a.ts", "Appearance")).toBe("界面外观");
		expect(dictLookup(dict, "b.ts", "Appearance")).toBe("外观");
	});
	test("未命中返回 undefined", () => {
		expect(dictLookup(dict, "a.ts", "Nonexistent")).toBeUndefined();
	});
});

describe("looksLikeProse", () => {
	test("散文与 CJK 保留", () => {
		expect(looksLikeProse("Save changes")).toBe(true);
		expect(looksLikeProse("保存更改")).toBe(true);
		expect(looksLikeProse("Appearance")).toBe(true);
	});
	test("标识符/路径/URL/flag/错误类名排除", () => {
		expect(looksLikeProse("camelCase")).toBe(false);
		expect(looksLikeProse("kebab-case")).toBe(false);
		expect(looksLikeProse("src/ui/foo.ts")).toBe(false);
		expect(looksLikeProse("https://example.com")).toBe(false);
		expect(looksLikeProse("--model")).toBe(false);
		expect(looksLikeProse("UsageError")).toBe(false);
		expect(looksLikeProse("SOME_CONST")).toBe(false);
	});
});

describe("extractFromText", () => {
	test("字符串字面量提取，import 串/对象键/等值比较/类型字面量排除", () => {
		const src = [
			'import x from "some module path";',
			'const label = "Save changes";',
			'const obj = { "Save changes": 1 };',
			'if (x === "Save changes") {}',
			'type T = "Save changes";',
		].join("\n");
		const cs = extractFromText("t.ts", src);
		expect(cs.map(c => c.en)).toEqual(["Save changes"]);
		expect(cs[0]!.kind).toBe("string");
	});
	test("模板串文本段提取，插值不进候选", () => {
		const cs = extractFromText("t.ts", "const s = `Hello ${name} world`;");
		expect(cs.map(c => c.en)).toEqual(["Hello ", " world"]);
		expect(cs.every(c => c.kind === "template")).toBe(true);
	});
	test("JSX 文本与文案属性提取，非文案属性排除", () => {
		const cs = extractFromText("t.tsx", '<box id="Save changes" title="Save changes">Save changes</box>');
		expect(cs.map(c => c.kind).sort()).toEqual(["jsx-attr", "jsx-text"]);
		expect(cs.every(c => c.en === "Save changes")).toBe(true);
	});
	test("tips 行提取保留占位符与标记", () => {
		const cs = extractFromText("tips.txt", "Press {key:ctrl+r} to search\n[NO-TERN] Try this [NEW]");
		expect(cs).toHaveLength(2);
		expect(cs[0]!.en).toBe("Press {key:ctrl+r} to search");
		expect(cs[1]!.en).toBe("[NO-TERN] Try this [NEW]");
		expect(cs.every(c => c.kind === "tip-line")).toBe(true);
	});
});

describe("占位符守恒", () => {
	test("多重集相等（含乱序）守恒", () => {
		expect(placeholderViolation("Press {key:ctrl+r} or {key:alt+p}", "按 {key:alt+p} 或 {key:ctrl+r}")).toBeNull();
		expect(placeholderViolation("See [docs](https://x.y) now", "现在看 [docs](https://x.y)")).toBeNull();
	});
	test("丢失/多出占位符违例", () => {
		expect(placeholderViolation("Press {key:ctrl+r}", "按 Ctrl+R")).not.toBeNull();
		expect(placeholderViolation("plain text", " plain {key:x}")).not.toBeNull();
		expect(placeholderViolation("a ${x} b", "甲乙")).not.toBeNull();
	});
	test("placeholders 覆盖五类结构", () => {
		const s = "{key:a} {keys:b,c} {tap:left} {action:quit} [l](u) [NO-TERN] [NEW] ${v}";
		expect(placeholders(s)).toHaveLength(8);
	});
	test("整文件占位符守恒正例：译文丢占位符即违例", () => {
		expect(
			placeholderConservationViolation(
				"x.ts",
				'const a = "Press {key:ctrl+r} to search";',
				'const a = "按 Ctrl+R 搜索";',
			),
		).not.toBeNull();
		expect(
			placeholderConservationViolation(
				"x.ts",
				'const a = "Press {key:ctrl+r} to search";',
				'const a = "按 {key:ctrl+r} 搜索";',
			),
		).toBeNull();
	});
});

describe("CLI 黑盒", () => {
	test("apply --scope 替换词典命中串且幂等；verify/translate 拒绝坏译文", async () => {
		// fixture 必须 SOURCE_ROOT 内：walkFiles 按 path.join(SOURCE_ROOT, entry) 解析相对路径
		const tmp = mkdtempSync(path.join(SOURCE_ROOT, "zh-cn-tmp-test-"));
		const rel = path.relative(SOURCE_ROOT, tmp).replaceAll("\\", "/");
		try {
			const file = path.join(tmp, "fixture.ts");
			await Bun.write(file, 'export const label = "Appearance";\n');
			const run = (args: string[]) => Bun.spawn([process.execPath, ...args], { cwd: ASSET_ROOT, stdout: "pipe", stderr: "pipe" });

			const a1 = run(["scripts/apply.ts", "--scope", rel, "--no-fmt"]);
			expect(await a1.exited).toBe(0);
			expect(await Bun.file(file).text()).toContain('"外观"');

			const a2 = run(["scripts/apply.ts", "--scope", rel, "--no-fmt"]);
			expect(await a2.exited).toBe(0);
			expect(await new Response(a2.stdout).text()).toContain("idempotent");
			expect(await Bun.file(file).text()).toContain('"外观"');

			const v = run(["scripts/verify.ts", "--strict", "--base", "HEAD", "--scope", `${rel}/fixture.ts`]);
			expect(await v.exited).toBe(0);
			expect(await new Response(v.stdout).text()).toContain("placeholder conservation: 0 violations");

			const malformed = run(["scripts/verify.ts", "--scope", "--strict"]);
			expect(await malformed.exited).toBe(2);
			const missing = run(["scripts/verify.ts", "--scope", "不存在目录/不存在的文件.ts"]);
			expect(await missing.exited).toBe(2);

			const placeholderFile = path.join(tmp, "bad-placeholder.ts");
			const relPlaceholder = `${rel}/bad-placeholder.ts`;
			await Bun.write(placeholderFile, 'export const label = "Press {key:ctrl+r} to search";\n');
			const gitEnv = {
				...process.env,
				GIT_INDEX_FILE: path.join(tmp, "test-index"),
				GIT_AUTHOR_NAME: "test",
				GIT_AUTHOR_EMAIL: "test@example.test",
				GIT_COMMITTER_NAME: "test",
				GIT_COMMITTER_EMAIL: "test@example.test",
			};
			const git = async (...args: string[]): Promise<string> => {
				const proc = Bun.spawn(["git", ...args], { cwd: SOURCE_ROOT, env: gitEnv, stdout: "pipe", stderr: "pipe" });
				const out = await new Response(proc.stdout).text();
				const err = await new Response(proc.stderr).text();
				if ((await proc.exited) !== 0) throw new Error(`git ${args.join(" ")} failed: ${err}`);
				return out.trim();
			};
			await git("read-tree", "HEAD");
			const blob = await git("hash-object", "-w", "--", placeholderFile);
			await git("update-index", "--add", "--cacheinfo", `100644,${blob},${relPlaceholder}`);
			const tree = await git("write-tree");
			const baseline = await git("commit-tree", tree, "-m", "test baseline");
			await Bun.write(placeholderFile, 'export const label = "现在按 Ctrl+R 搜索";\n');
			const violated = run(["scripts/verify.ts", "--strict", "--base", baseline, "--scope", relPlaceholder]);
			expect(await violated.exited).toBe(1);
			expect(await new Response(violated.stdout).text()).toContain("VIOLATION");

			const bad = path.join(tmp, "bad.json");
			await Bun.write(bad, JSON.stringify({ "Press {key:ctrl+r} to search": "按 Ctrl+R 搜索" }));
			const m = run(["scripts/translate.ts", "--merge", bad]);
			expect(await m.exited).toBe(1);
			expect(await new Response(m.stderr).text()).toContain("拒绝回填");
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	}, 30_000);

	test("translate --since 跳过上游已删文件、遵守 exempt 豁免", async () => {
		const tmp = mkdtempSync(path.join(SOURCE_ROOT, "zh-cn-tmp-diff-"));
		const rel = path.relative(SOURCE_ROOT, tmp).replaceAll("\\", "/");
		const gitEnv = {
			...process.env,
			GIT_INDEX_FILE: path.join(tmp, "diff-index"),
			GIT_AUTHOR_NAME: "test",
			GIT_AUTHOR_EMAIL: "test@example.test",
			GIT_COMMITTER_NAME: "test",
			GIT_COMMITTER_EMAIL: "test@example.test",
		};
		const git = async (...args: string[]): Promise<string> => {
			const proc = Bun.spawn(["git", ...args], { cwd: SOURCE_ROOT, env: gitEnv, stdout: "pipe", stderr: "pipe" });
			const out = await new Response(proc.stdout).text();
			const err = await new Response(proc.stderr).text();
			if ((await proc.exited) !== 0) throw new Error(`git ${args.join(" ")} failed: ${err}`);
			return out.trim();
		};
		const stage = async (file: string, text: string): Promise<void> => {
			await Bun.write(file, text);
			const blob = await git("hash-object", "-w", "--", file);
			const r = path.relative(SOURCE_ROOT, file).replaceAll("\\", "/");
			await git("update-index", "--add", "--cacheinfo", `100644,${blob},${r}`);
		};
		try {
			await git("read-tree", "HEAD");
			// 基线：一个稍后被删除的文件 + 一个稍后新增文案的文件
			const doomed = path.join(tmp, "doomed.ts");
			const kept = path.join(tmp, "kept.ts");
			await stage(doomed, 'export const gone = "Doomed legacy label";\n');
			await stage(kept, 'export const label = "Appearance";\n');
			const baseline = await git("commit-tree", await git("write-tree"), "-m", "diff baseline");

			// HEAD 侧：删掉 doomed.ts；kept.ts 新增散文 + 两类豁免串（协议枚举、CSS 类名）
			await git("update-index", "--force-remove", "--", `${rel}/doomed.ts`);
			rmSync(doomed, { force: true });
			await stage(
				kept,
				'export const label = "Appearance";\n' +
					'export const added = "Fresh untranslated label";\n' +
					'export const api = \'"openai-completions" | "typesafe"\';\n' +
					'export const cls = "wr-n on";\n',
			);
			const headTree = await git("write-tree");
			const headCommit = await git("commit-tree", headTree, "-p", baseline, "-m", "diff head");
			// 差分显式指定新版本提交与夹具 scope，不动真实 target 的 HEAD 与产物语义
			const proc = Bun.spawn(
				[process.execPath, "scripts/translate.ts", "--since", baseline, "--head-ref", headCommit, "--scope", rel],
				{
					cwd: ASSET_ROOT,
					env: { ...process.env, OMP_SOURCE_ROOT: SOURCE_ROOT },
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			const out = await new Response(proc.stdout).text();
			const err = await new Response(proc.stderr).text();
			expect(await proc.exited).toBe(0);
			expect(out).toContain("new-strings:");
			const queue = (await Bun.file(path.join(ASSET_ROOT, "artifacts/new-strings.json")).json()) as {
				pending: { en: string }[];
			};
			const ens = queue.pending.map(p => p.en);
			expect(ens).toContain("Fresh untranslated label");
			expect(ens).not.toContain("Doomed legacy label");
			expect(ens).not.toContain('"openai-completions" | "typesafe"');
			expect(ens).not.toContain("wr-n on");
			expect(err).toBe("");
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	}, 30_000);

	test("verify --base 传不存在的引用：退 2 且报中文原因，不静默跳过守恒", async () => {
		const proc = Bun.spawn([process.execPath, "scripts/verify.ts", "--base", "nosuchref123"], {
			cwd: ASSET_ROOT,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
		expect(await proc.exited).toBe(2);
		expect(err).toContain("verify: --base 指定的引用不存在");
		expect(out).not.toContain("placeholder conservation:");
	}, 30_000);
});
