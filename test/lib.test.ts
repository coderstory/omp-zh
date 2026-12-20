/**
 * 共享 lib 单测：SpanSet 包含判定、LineIndex 行号、walkFiles 遍历顺序。
 * 参照实现是 scripts/extract.ts 与 apply.ts 里的老写法，逐条对抛；
 * fixture 落临时目录，用后即删；不触碰真实 target 源文件。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LineIndex, SpanSet } from "../scripts/lib/ast";
import { renameReplacing, type ReplaceOps, SCANNABLE, walkFiles, walkScopeFiles, writeAtomic } from "../scripts/lib/fsx";

/** apply.ts:240 isGuarded 的线性包含判定。 */
const linearContains = (spans: readonly [number, number][], start: number, end: number): boolean =>
	spans.some(g => start >= g[0] && end <= g[1]);

/** 老 extract.ts:245 的遍历：Node 递归 readdir 的顺序，过滤条件同 SCANNABLE。 */
const legacyWalk = (abs: string): string[] =>
	readdirSync(abs, { recursive: true, encoding: "utf8" })
		.map(f => path.join(abs, f))
		.filter(f => SCANNABLE.test(f) && statSync(f).isFile());

/** 定种子伪随机，保证失败可复现。 */
function lcg(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
		return s / 0x100000000;
	};
}

describe("SpanSet", () => {
	test("重叠区间：更早起点的大区间完整包含查询", () => {
		const set = new SpanSet([
			[0, 100],
			[2, 5],
		]);
		expect(set.contains(3, 50)).toBe(true);
		expect(set.contains(2, 5)).toBe(true);
		expect(set.contains(0, 100)).toBe(true);
		expect(set.contains(3, 101)).toBe(false);
	});
	test("同起点嵌套与相邻/不相交区间", () => {
		const nested = new SpanSet([
			[5, 8],
			[5, 40],
			[5, 12],
		]);
		expect(nested.contains(6, 39)).toBe(true);
		expect(nested.contains(6, 41)).toBe(false);
		const disjoint = new SpanSet([
			[0, 10],
			[20, 30],
			[40, 50],
		]);
		expect(disjoint.contains(21, 29)).toBe(true);
		expect(disjoint.contains(11, 19)).toBe(false);
		expect(disjoint.contains(5, 25)).toBe(false);
		expect(disjoint.contains(50, 50)).toBe(true);
		expect(disjoint.contains(-1, 0)).toBe(false);
	});
	test("空集恒不包含", () => {
		const empty = new SpanSet([]);
		expect(empty.size).toBe(0);
		for (const [s, e] of [
			[0, 0],
			[0, 10],
			[-5, 5],
		] as [number, number][]) {
			expect(empty.contains(s, e)).toBe(false);
		}
	});
	test("3000 组随机重叠区间 × 5 组查询对抛老线性 some", () => {
		const rnd = lcg(20261218);
		const int = (n: number) => Math.floor(rnd() * n);
		let checks = 0;
		let mismatch = 0;
		for (let group = 0; group < 3000; group++) {
			const n = 1 + int(12);
			const spans: [number, number][] = [];
			for (let i = 0; i < n; i++) {
				const a = int(200);
				spans.push([a, a + int(60)]);
			}
			const set = new SpanSet(spans);
			for (let q = 0; q < 5; q++) {
				const s = int(210) - 5;
				const e = s + int(80);
				checks++;
				if (set.contains(s, e) !== linearContains(spans, s, e)) mismatch++;
			}
		}
		expect(checks).toBe(15000);
		expect(mismatch).toBe(0);
	});
});

describe("LineIndex", () => {
	const lineOf = (text: string, pos: number): number => text.slice(0, pos).split("\n").length;
	test("pos=0 / 落在换行符上 / 文末无换行 / 空文本", () => {
		const cases: [string, number[]][] = [
			["", [0]],
			["abc", [0, 1, 3]],
			["a\nb\nc", [0, 1, 2, 3, 4, 5]],
			["a\nb\n", [0, 1, 2, 3, 4]],
			["\n\n", [0, 1, 2]],
			["one\r\ntwo\r\nthree", [0, 3, 4, 5, 8, 9, 15]],
		];
		for (const [text, positions] of cases) {
			const idx = new LineIndex(text);
			for (const pos of positions) expect(idx.lineAt(pos)).toBe(lineOf(text, pos));
		}
		expect(new LineIndex("a\nb\nc").lineAt(0)).toBe(1);
		expect(new LineIndex("a\nb\nc").lineAt(1)).toBe(1); // 换行符自身仍属上一行
		expect(new LineIndex("a\nb\nc").lineAt(2)).toBe(2);
		expect(new LineIndex("abc").lineAt(3)).toBe(1);
		expect(new LineIndex("").lineAt(0)).toBe(1);
	});
	test("209 份多行文本 × 全位置对抛老 slice+split", () => {
		const rnd = lcg(7);
		let mismatch = 0;
		for (let t = 0; t < 209; t++) {
			const lines: string[] = [];
			const n = 1 + Math.floor(rnd() * 12);
			for (let i = 0; i < n; i++) lines.push("x".repeat(Math.floor(rnd() * 9)));
			const text = lines.join(rnd() < 0.3 ? "\r\n" : "\n") + (rnd() < 0.5 ? "\n" : "");
			const idx = new LineIndex(text);
			for (let pos = 0; pos <= text.length; pos++) {
				if (idx.lineAt(pos) !== lineOf(text, pos)) mismatch++;
			}
		}
		expect(mismatch).toBe(0);
	});
});

describe("walkFiles", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "omp-zh-lib-"));
	const files = [
		"alpha.ts",
		"zeta.tsx",
		"notes.txt",
		"skip.md",
		"cli/root.ts",
		"cli/z-last.ts",
		"cli/commands/init.ts",
		"cli/commands/deep/a.ts",
		"Zed/first.ts",
		"Zed/sub/b.tsx",
		"apple/one.ts",
		"apple/two.jsx",
	];
	beforeAll(() => {
		for (const rel of files) {
			const abs = path.join(root, rel);
			mkdirSync(path.dirname(abs), { recursive: true });
			writeFileSync(abs, "const x = 1;\n");
		}
		mkdirSync(path.join(root, "empty-dir"), { recursive: true });
	});
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	test("目录遍历顺序与老递归 readdir 逐位一致（含混合大小写与深层嵌套）", () => {
		const expected = legacyWalk(root);
		expect(expected.length).toBeGreaterThan(0);
		expect(walkFiles(root, ".")).toEqual(expected);
		expect(walkFiles(root, "cli")).toEqual(legacyWalk(path.join(root, "cli")));
	});
	test("文件条目直接返回，缺失条目返回空并告警", () => {
		expect(walkFiles(root, "alpha.ts")).toEqual([path.join(root, "alpha.ts")]);
		expect(walkFiles(root, "no-such-entry")).toEqual([]);
		expect(walkFiles(root, "empty-dir")).toEqual([]);
	});
	test("scope 去重保持首次出现顺序", () => {
		const scope = ["cli/root.ts", "cli", "cli/commands", "."];
		const expected: string[] = [];
		const seen = new Set<string>();
		for (const entry of scope) {
			const abs = path.join(root, entry);
			const list = statSync(abs).isFile() ? [abs] : legacyWalk(abs);
			for (const f of list) {
				const key = path.resolve(f);
				if (seen.has(key)) continue;
				seen.add(key);
				expected.push(f);
			}
		}
		expect(walkScopeFiles(root, scope)).toEqual(expected);
	});
});

describe("writeAtomic", () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "omp-zh-lib-wa-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	test("同进程并发写同一路径互不踩踏，无临时文件残留", async () => {
		const file = path.join(dir, "same.json");
		const texts = Array.from({ length: 16 }, (_, i) => `payload-${i}`);
		await Promise.all(texts.map(t => writeAtomic(file, t)));
		expect(texts).toContain(await Bun.file(file).text());
		expect(readdirSync(dir)).toEqual(["same.json"]);
	});
});

describe("renameReplacing", () => {
	const errWithCode = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code });
	const makeOps = (onRename: () => void) => {
		const calls = { rename: 0, copy: 0, remove: 0 };
		const sleeps: number[] = [];
		const copyArgs: [string, string][] = [];
		const removeArgs: string[] = [];
		const ops: ReplaceOps = {
			rename: () => {
				calls.rename++;
				onRename();
			},
			copy: (tmp, file) => {
				calls.copy++;
				copyArgs.push([tmp, file]);
			},
			remove: tmp => {
				calls.remove++;
				removeArgs.push(tmp);
			},
			sleep: ms => sleeps.push(ms),
		};
		return { ops, calls, sleeps, copyArgs, removeArgs };
	};

	test("rename 首次成功：不 sleep、不拷贝不删除", () => {
		const h = makeOps(() => {});
		renameReplacing("x.tmp", "x.txt", h.ops);
		expect(h.calls).toEqual({ rename: 1, copy: 0, remove: 0 });
		expect(h.sleeps).toEqual([]);
	});

	test("rename 首次 EPERM 后成功：只退避 50ms 一次，不拷贝不删除", () => {
		let n = 0;
		const h = makeOps(() => {
			n++;
			if (n === 1) throw errWithCode("EPERM");
		});
		renameReplacing("x.tmp", "x.txt", h.ops);
		expect(h.calls).toEqual({ rename: 2, copy: 0, remove: 0 });
		expect(h.sleeps).toEqual([50]);
	});

	test("rename 持续 EPERM：按 50/100/200/400 退避后拷贝并删除临时文件", () => {
		const h = makeOps(() => {
			throw errWithCode("EPERM");
		});
		expect(() => renameReplacing("x.tmp", "x.txt", h.ops)).not.toThrow();
		expect(h.calls).toEqual({ rename: 5, copy: 1, remove: 1 });
		expect(h.sleeps).toEqual([50, 100, 200, 400]);
		expect(h.copyArgs).toEqual([["x.tmp", "x.txt"]]);
		expect(h.removeArgs).toEqual(["x.tmp"]);
	});

	test("rename 持续 EBUSY：同样退避后拷贝并删除临时文件", () => {
		const h = makeOps(() => {
			throw errWithCode("EBUSY");
		});
		expect(() => renameReplacing("x.tmp", "x.txt", h.ops)).not.toThrow();
		expect(h.calls).toEqual({ rename: 5, copy: 1, remove: 1 });
		expect(h.sleeps).toEqual([50, 100, 200, 400]);
		expect(h.copyArgs).toEqual([["x.tmp", "x.txt"]]);
		expect(h.removeArgs).toEqual(["x.tmp"]);
	});

	test("rename 抛其他错误码：原样抛出，不退避不拷贝", () => {
		const err = errWithCode("ENOENT");
		const h = makeOps(() => {
			throw err;
		});
		let caught: unknown;
		try {
			renameReplacing("x.tmp", "x.txt", h.ops);
		} catch (e) {
			caught = e;
		}
		expect(caught).toBe(err);
		expect(h.calls).toEqual({ rename: 1, copy: 0, remove: 0 });
		expect(h.sleeps).toEqual([]);
	});
});

describe("loadLexicon", () => {
	// ASSET_ROOT 在模块加载时定值，必须在独立子进程里覆盖，避免污染本进程缓存。
	const runLoad = (raw: unknown): { code: number; out: string } => {
		const asset = mkdtempSync(path.join(os.tmpdir(), "omp-zh-lib-lx-"));
		try {
			mkdirSync(path.join(asset, "config"), { recursive: true });
			writeFileSync(path.join(asset, "config", "lexicon.json"), JSON.stringify(raw));
			const lexPath = JSON.stringify(path.join(import.meta.dir, "../scripts/lib/lexicon.ts").replaceAll("\\", "/"));
			const code =
				`import { loadLexicon } from ${lexPath};` +
				`const lx = loadLexicon();` +
				`console.log(JSON.stringify({ size: lx.guardVars.size, has: lx.guardVars.has("anything") }));`;
			const proc = Bun.spawnSync([process.execPath, "-e", code], {
				env: { ...process.env, OMP_ASSET_ROOT: asset },
			});
			return { code: proc.exitCode, out: proc.stdout.toString() + proc.stderr.toString() };
		} finally {
			rmSync(asset, { recursive: true, force: true });
		}
	};
	const keys = [
		"displayProps",
		"functionalProps",
		"jsxTextProps",
		"matchers",
		"guardKeys",
		"guardVars",
		"ancestorValueKeys",
		"comparisonOps",
		"literalCallMethods",
		"uppercaseHeadings",
	];
	test("空数组白名单合法：加载成功且语义为空集", () => {
		const raw = Object.fromEntries(keys.map(k => [k, []]));
		const { code, out } = runLoad(raw);
		expect(code).toBe(0);
		expect(out).toContain(JSON.stringify({ size: 0, has: false }));
	});
	test("缺字段或非数组仍然报错", () => {
		const missing = runLoad(Object.fromEntries(keys.filter(k => k !== "guardVars").map(k => [k, []])));
		expect(missing.code).not.toBe(0);
		expect(missing.out).toContain("guardVars");
		const notArray = runLoad({ ...Object.fromEntries(keys.map(k => [k, []])), guardVars: "oops" });
		expect(notArray.code).not.toBe(0);
		expect(notArray.out).toContain("guardVars");
	});
});
