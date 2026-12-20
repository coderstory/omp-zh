import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// isConfigFixtureText 是 scripts/apply.ts testSyncCandidates 内的局部函数，未导出。
// 通过隔离环境跑 apply 端到端验证其双向行为：YAML 配置夹具首段跳过 / 单行文案模板仍替换。

const ASSET_ROOT = path.resolve(import.meta.dir, "..");
let tmpAsset: string;
let tmpSource: string;

function setupIsolated() {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "omp-config-fixture-test-"));
	tmpAsset = path.join(base, "asset");
	tmpSource = path.join(base, "source");
	fs.mkdirSync(path.join(tmpAsset, "config"), { recursive: true });
	fs.mkdirSync(path.join(tmpAsset, "dict"), { recursive: true });
	fs.mkdirSync(path.join(tmpSource, "test"), { recursive: true });
	fs.mkdirSync(path.join(tmpSource, "src"), { recursive: true });

	// 复制真实 pipeline/lexicon 配置，改写 scope/testSync 指向隔离目录
	const pipeline = JSON.parse(fs.readFileSync(path.join(ASSET_ROOT, "config/pipeline.json"), "utf8"));
	pipeline.scope = ["src/empty.ts"];
	pipeline.testSync = ["test/fixture.test.ts"];
	fs.writeFileSync(path.join(tmpAsset, "config/pipeline.json"), JSON.stringify(pipeline, null, "\t"));
	fs.copyFileSync(path.join(ASSET_ROOT, "config/lexicon.json"), path.join(tmpAsset, "config/lexicon.json"));

	// 最小词典：entries 提供译文，override 把键并入 appliedKeys（pushTemplateFirstQuasi 依赖）
	const dict = {
		glossary: {},
		entries: { "Timed out downloading ": "下载超时： " },
		overrides: { "test/fixture.test.ts::Timed out downloading ": "下载超时： " },
	};
	fs.writeFileSync(path.join(tmpAsset, "dict/dict.json"), JSON.stringify(dict, null, "\t"));

	// 测试夹具：直接用 toContain 模板断言（不经 it.each 数据表），隔离验 isConfigFixtureText 本身。
	// YAML 配置模板首段多行结构应跳过；单行文案模板首段应替换。
	const fixture = [
		'import { expect, it } from "bun:test";',
		'const url = "x";',
		'const out = "";',
		'it("yaml", () => {',
		"\texpect(out).toContain(`# Timed out downloading config",
		"modelRoles:",
		"  default: chat`);",
		"});",
		'it("prose", () => {',
		"\texpect(out).toContain(`Timed out downloading ${url}`);",
		"});",
	].join("\n");
	fs.writeFileSync(path.join(tmpSource, "test/fixture.test.ts"), fixture);
	fs.writeFileSync(path.join(tmpSource, "src/empty.ts"), "export {};\n");
}

function runApply(): { exitCode: number; stdout: string } {
	const result = Bun.spawnSync([process.execPath, path.join(ASSET_ROOT, "scripts/apply.ts"), "--no-fmt"], {
		env: { ...process.env, OMP_ASSET_ROOT: tmpAsset, OMP_SOURCE_ROOT: tmpSource },
		stdout: "pipe",
		stderr: "pipe",
	});
	return { exitCode: result.exitCode, stdout: result.stdout.toString() };
}

beforeAll(() => {
	setupIsolated();
	runApply();
});

afterAll(() => {
	if (tmpAsset) fs.rmSync(path.dirname(tmpAsset), { recursive: true, force: true });
});

describe("isConfigFixtureText 双向契约（debt#39）", () => {
	test("YAML 配置夹具首段跳过词典子串替换", () => {
		const text = fs.readFileSync(path.join(tmpSource, "test/fixture.test.ts"), "utf8");
		// YAML 首段含 "Timed out downloading " 但被 isConfigFixtureText 判定为配置夹具，保持英文
		expect(text).toContain("# Timed out downloading config");
		expect(text).toContain("modelRoles:");
	});

	test("单行文案模板首段仍做词典子串替换", () => {
		const text = fs.readFileSync(path.join(tmpSource, "test/fixture.test.ts"), "utf8");
		// 单行 "Timed out downloading " 不是配置夹具，被替换为中文
		expect(text).toContain("下载超时： ${url}");
		expect(text).not.toContain("`Timed out downloading ${url}`");
	});
});