/**
 * run.ts 编排契约：childEnv 把 bun 所在目录放到子进程 PATH 最前（本机 bun 不在 PATH 时，
 * 上游脚本裸调 bun 才能找到）；advanceBaseline 是同步基线的唯一推进口（队列归零且后续流程成功才写标记，
 * adapt 的无基线分支也走它）；depsOutOfDate 决定依赖是否重装（看 node_modules 里的依赖同步记录，与翻译基线无关）。
 * 推进成功后向标记同目录的 adapt-history.jsonl 追加历史行（追加不覆盖）。
 * 标记文件落系统临时目录，不触碰 artifacts/last-sync.txt 与 adapt-history.jsonl。
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { advanceBaseline, childEnv, depsOutOfDate } from "../run";

const BUN_DIR = path.dirname(process.execPath);
/** 环境里那个小写为 path 的键（Windows 上实际可能是 Path），找不到才是 PATH。 */
const pathKeyOf = (env: Record<string, string | undefined>): string =>
	Object.keys(env).find(k => k.toLowerCase() === "path") ?? "PATH";

describe("childEnv（子进程 PATH 带上 bun 目录）", () => {
	test("PATH 不含 bun 时，裸命令名 bun 仍可启动", () => {
		const key = pathKeyOf(process.env);
		const saved = process.env[key];
		try {
			process.env[key] = process.platform === "win32" ? "C:\\Windows\\System32" : "/usr/bin";
			const r = Bun.spawnSync(["bun", "--version"], { env: childEnv(), stdout: "pipe", stderr: "pipe" });
			expect(r.exitCode).toBe(0);
			expect(new TextDecoder().decode(r.stdout).trim()).toMatch(/^\d+\.\d+\.\d+/);
		} finally {
			if (saved === undefined) delete process.env[key];
			else process.env[key] = saved;
		}
	});

	test("只改 PATH 键、重复调用不重复添加目录、extra 覆盖合并", () => {
		const key = pathKeyOf(process.env);
		const saved = process.env[key];
		const PROBE = "OMP_ZH_TEST_PROBE";
		const savedProbe = process.env[PROBE];
		try {
			const first = childEnv({ [PROBE]: "1" });
			// 键集合：原样保留（PATH 仍是原来那个键名，不另生一个大小写不同的键）+ extra
			const expectedKeys = [
				...Object.keys(process.env).filter(k => process.env[k] !== undefined && k !== PROBE),
				PROBE,
			].sort();
			expect(Object.keys(first).sort()).toEqual(expectedKeys);
			for (const [k, v] of Object.entries(process.env)) {
				if (v !== undefined && k.toLowerCase() !== "path" && k !== PROBE) expect(first[k]).toBe(v);
			}
			expect(first[PROBE]).toBe("1");
			// extra 覆盖已有环境变量：结果取 extra 的值，process.env 本身不动
			process.env[PROBE] = "原值";
			expect(childEnv({ [PROBE]: "覆盖" })[PROBE]).toBe("覆盖");
			expect(process.env[PROBE]).toBe("原值");
			// 模拟父进程已带上 bun 目录：再调一次不得再添加
			process.env[key] = first[key]!;
			const second = childEnv();
			expect(second[key]).toBe(first[key]);
			const secondDirs = (second[key] ?? "").split(path.delimiter).filter(Boolean);
			expect(secondDirs[0]?.toLowerCase()).toBe(BUN_DIR.toLowerCase());
		} finally {
			if (savedProbe === undefined) delete process.env[PROBE];
			else process.env[PROBE] = savedProbe;
			if (saved === undefined) delete process.env[key];
			else process.env[key] = saved;
		}
	});
});

describe("advanceBaseline（同步基线推进门禁）", () => {
	/** 系统临时目录下的标记文件路径（目录已建好），用例用完整目录删除。 */
	const newMarkerFile = (): string => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "omp-zh-baseline-")), "last-sync.txt");

	test("队列未归零：不跑后续流程，不写标记", async () => {
		const file = newMarkerFile();
		try {
			let ran = false;
			await advanceBaseline(3, "head-000", async () => {
				ran = true;
			}, file);
			expect(ran).toBe(false);
			expect(fs.existsSync(file)).toBe(false);
		} finally {
			fs.rmSync(path.dirname(file), { recursive: true, force: true });
		}
	});

	test("队列归零但后续流程抛错：不写标记，错误原样抛出", async () => {
		const file = newMarkerFile();
		try {
			await expect(
				advanceBaseline(0, "head-000", async () => {
					throw new Error("后续流程失败");
				}, file),
			).rejects.toThrow("后续流程失败");
			expect(fs.existsSync(file)).toBe(false);
		} finally {
			fs.rmSync(path.dirname(file), { recursive: true, force: true });
		}
	});

	test("队列归零且后续流程成功：标记内容为 head 加换行", async () => {
		const file = newMarkerFile();
		try {
			await advanceBaseline(0, "abc123def", async () => {}, file);
			expect(fs.readFileSync(file, "utf8")).toBe("abc123def\n");
		} finally {
			fs.rmSync(path.dirname(file), { recursive: true, force: true });
		}
	});

	test("成功推进追加历史行且字段齐全；连续两次推进追加两行不覆盖", async () => {
		const file = newMarkerFile();
		try {
			await advanceBaseline(0, "head-aaa", async () => {}, file, 5);
			await advanceBaseline(0, "head-bbb", async () => {}, file, 0);
			const lines = fs.readFileSync(path.join(path.dirname(file), "adapt-history.jsonl"), "utf8").trim().split("\n");
			expect(lines.length).toBe(2);
			const [a, b] = lines.map(l => JSON.parse(l)) as { at: string; from: string | null; to: string; translated: number }[];
			expect(a).toMatchObject({ from: null, to: "head-aaa", translated: 5 });
			expect(b).toMatchObject({ from: "head-aaa", to: "head-bbb", translated: 0 });
			expect(Number.isNaN(Date.parse(a.at))).toBe(false);
			expect(Number.isNaN(Date.parse(b.at))).toBe(false);
		} finally {
			fs.rmSync(path.dirname(file), { recursive: true, force: true });
		}
	});

	test("后续流程失败：不追加历史行", async () => {
		const file = newMarkerFile();
		try {
			await expect(
				advanceBaseline(0, "head-000", async () => {
					throw new Error("后续流程失败");
				}, file),
			).rejects.toThrow("后续流程失败");
			expect(fs.existsSync(path.join(path.dirname(file), "adapt-history.jsonl"))).toBe(false);
		} finally {
			fs.rmSync(path.dirname(file), { recursive: true, force: true });
		}
	});
});

describe("depsOutOfDate（依赖是否需要重装）", () => {
	test("没有依赖同步记录：需要重装", () => {
		expect(depsOutOfDate(null, "abc123", [])).toBe(true);
	});

	test("记录等于当前头：不需要重装（即使差异清单里列着锁文件）", () => {
		expect(depsOutOfDate("abc123", "abc123", ["bun.lock"])).toBe(false);
	});

	test("取不到差异清单：保守重装", () => {
		expect(depsOutOfDate("abc123", "def456", null)).toBe(true);
	});

	test("差异含 package.json 或 bun.lock 才重装，只有源码文件不重装", () => {
		expect(depsOutOfDate("abc123", "def456", ["bun.lock"])).toBe(true);
		expect(depsOutOfDate("abc123", "def456", ["package.json"])).toBe(true);
		expect(depsOutOfDate("abc123", "def456", ["packages/coding-agent/src/a.ts", "README.md"])).toBe(false);
	});
});
