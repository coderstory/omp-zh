/**
 * oxfmt 错误分支 stderr 解码回归（bug#50 / debt#49⑦）。
 * 隔离 asset+source 夹具落 SOURCE_ROOT 下 mkdtemp（同 pipeline.test.ts 前提：需已 prepare 的 target），
 * 使 apply 用当前 bun 的 x 子命令调用的 oxfmt 向上解析到 target 自己的 node_modules——本仓 tmp/ 落在 /sdcard 这类
 * noexec/禁 symlink 挂载上时，本仓 node_modules 的 oxfmt 无法运行；用后即删，不触碰真实
 * target/.oxfmtrc.json 与真实词典（夹具 source 自带 .oxfmtrc.json，最近者优先）。
 * 造「scope 内唯一 ts 文件被 .oxfmtrc.json ignorePatterns 整批排除」场景：oxfmt 退 2 且 stderr 是
 * Buffer/Uint8Array，apply 必须显式解码后命中跳过分支（退 0 + 跳过提示），而不是把整批忽略当致命错误抛出。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SOURCE_ROOT } from "../scripts/lib/paths";

const REPO = path.resolve(import.meta.dir, "..");
const base = fs.mkdtempSync(path.join(SOURCE_ROOT, "zh-cn-tmp-oxfmt-"));
const asset = path.join(base, "asset");
const source = path.join(base, "source");
const hitFile = path.join(source, "src/hit.ts");

function setup() {
	fs.mkdirSync(path.join(asset, "config"), { recursive: true });
	fs.mkdirSync(path.join(asset, "dict"), { recursive: true });
	fs.mkdirSync(path.join(source, "src"), { recursive: true });
	const pipeline = JSON.parse(fs.readFileSync(path.join(REPO, "config/pipeline.json"), "utf8"));
	pipeline.scope = ["src"];
	pipeline.testSync = [];
	fs.writeFileSync(path.join(asset, "config/pipeline.json"), JSON.stringify(pipeline, null, "\t"));
	fs.copyFileSync(path.join(REPO, "config/lexicon.json"), path.join(asset, "config/lexicon.json"));
	fs.writeFileSync(
		path.join(asset, "dict/dict.json"),
		JSON.stringify({ glossary: {}, entries: { "Hello world": "你好世界" }, overrides: {} }, null, "\t"),
	);
	fs.writeFileSync(hitFile, 'export const s = "Hello world";\n');
	// 整批被忽略：scope 下唯一 ts 文件命中 ignorePatterns（机制同 target/.oxfmtrc.json 的 ignorePatterns）
	fs.writeFileSync(path.join(source, ".oxfmtrc.json"), JSON.stringify({ ignorePatterns: ["src/**/*"] }, null, "\t"));
}

interface ApplyRun {
	exitCode: number;
	stdout: string;
	stderr: string;
}

function runApply(): ApplyRun {
	const r = Bun.spawnSync([process.execPath, path.join(REPO, "scripts/apply.ts")], {
		env: { ...process.env, OMP_ASSET_ROOT: asset, OMP_SOURCE_ROOT: source },
		stdout: "pipe",
		stderr: "pipe",
	});
	return { exitCode: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

let first: ApplyRun;
let second: ApplyRun;

// beforeAll 里跑两次 apply（含用当前 bun 的 x 子命令调用 oxfmt 的子进程），并发负载下远超默认 5 秒 hook 超时，显式放宽到 60 秒。
beforeAll(() => {
	setup();
	first = runApply();
	second = runApply();
}, 60000);

afterAll(() => {
	fs.rmSync(base, { recursive: true, force: true });
}, 60000);

describe("oxfmt 整批被 ignore 时的 stderr 解码与跳过分支（bug#50）", () => {
	test("首次 apply 跳过整批忽略并退 0，词典替换仍落盘", () => {
		expect(first.exitCode).toBe(0);
		expect(first.stdout).toContain("oxfmt: 批次全部被上游 ignore 规则排除，跳过");
		expect(first.stdout).toContain("apply: 1 replacements in 1 files");
		expect(fs.readFileSync(hitFile, "utf8")).toContain("你好世界");
	});

	test("重跑 apply 幂等：零变更且不再触发 oxfmt", () => {
		expect(second.exitCode).toBe(0);
		expect(second.stdout).toContain("(idempotent, no changes)");
		expect(second.stdout).not.toContain("oxfmt:");
	});

	test("纯 Uint8Array 的 stderr 必须显式解码才能命中跳过判定（String() 得到字节码）", () => {
		const bytes = new TextEncoder().encode("Expected at least one target file. All matched files may have been excluded by ignore rules.\n");
		const plain = new Uint8Array(bytes); // 非 Buffer：String() 不走 utf8 解码
		expect(String(plain).includes("Expected at least one target file")).toBe(false);
		expect(new TextDecoder().decode(plain).includes("Expected at least one target file")).toBe(true);
	});
});