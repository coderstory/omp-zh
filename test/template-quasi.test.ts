import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// pushTemplateQuasis 多段契约（bug#46）：模板串每个文本段（quasi）均可做词典替换，
// 首段子串替换（旧行为），后续段仅整段命中才替换（宁漏勿错，防源码面未同步的子串被误翻）。
// 配置夹具整模板跳过、含转义段跳过、插值 ${...} 原样保留、幂等。

const ASSET_ROOT = path.resolve(import.meta.dir, "..");
let tmpAsset: string;
let tmpSource: string;

function setupIsolated() {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "omp-template-quasi-test-"));
	tmpAsset = path.join(base, "asset");
	tmpSource = path.join(base, "source");
	fs.mkdirSync(path.join(tmpAsset, "config"), { recursive: true });
	fs.mkdirSync(path.join(tmpAsset, "dict"), { recursive: true });
	fs.mkdirSync(path.join(tmpSource, "test"), { recursive: true });
	fs.mkdirSync(path.join(tmpSource, "src"), { recursive: true });

	const pipeline = JSON.parse(fs.readFileSync(path.join(ASSET_ROOT, "config/pipeline.json"), "utf8"));
	pipeline.scope = ["src/empty.ts"];
	pipeline.testSync = ["test/fixture.test.ts"];
	fs.writeFileSync(path.join(tmpAsset, "config/pipeline.json"), JSON.stringify(pipeline, null, "\t"));
	fs.copyFileSync(path.join(ASSET_ROOT, "config/lexicon.json"), path.join(tmpAsset, "config/lexicon.json"));

	// 最小词典：entries 提供译文，override 把键并入 appliedKeys
	const dict = {
		glossary: {},
		entries: {
			"Timed out downloading ": "下载超时： ",
			" aside": " 侧边",
			'" does not match api "': '" 与 api "',
			"15 minutes": "15 分钟",
		},
		overrides: {
			"test/fixture.test.ts::Timed out downloading ": "下载超时： ",
			"test/fixture.test.ts:: aside": " 侧边",
			'test/fixture.test.ts::" does not match api "': '" 与 api "',
			"test/fixture.test.ts::15 minutes": "15 分钟",
		},
	};
	fs.writeFileSync(path.join(tmpAsset, "dict/dict.json"), JSON.stringify(dict, null, "\t"));

	// 夹具覆盖：末段整段命中 / 中段整段命中 / 后续段子串不替换 / 配置夹具跳过 / 转义段跳过
	const fixture = [
		'import { expect, it } from "bun:test";',
		'const url = "x";',
		'const sym = "↳";',
		'const kind = "image";',
		'const api = "openai-completions";',
		'const out = "";',
		// 末段整段命中：首段空，末段 " aside" 整段等于词典键
		'it("tail", () => {',
		"\texpect(out).toContain(`${sym} aside`);",
		"});",
		// 中段整段命中：首段已经中文，中段 '" does not match api "' 整段命中
		'it("middle", () => {',
		'\texpect(out).toContain(`model m：kind "${kind}" does not match api "${api}"`);',
		"});",
		// 后续段子串不替换：末段 " after 15 minutes" 含 "15 minutes" 子串但整段不等于键
		'it("tail-substring", () => {',
		"\texpect(out).toContain(`下载超时： ${url} after 15 minutes`);",
		"});",
		// 首段子串仍替换（旧行为不变）
		'it("first", () => {',
		"\texpect(out).toContain(`Timed out downloading ${url}`);",
		"});",
		// 配置夹具首段：整模板跳过
		'it("yaml", () => {',
		"\texpect(out).toContain(`# Timed out downloading config",
		"modelRoles:",
		"  default: chat`);",
		"});",
		// 含转义段跳过：末段含 \n 转义，raw!==cooked
		'it("escape", () => {',
		'\texpect(out).toContain(`${sym} aside\\n`);',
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

describe("pushTemplateQuasis 多段契约（bug#46）", () => {
	test("末段整段命中词典键时替换", () => {
		const text = fs.readFileSync(path.join(tmpSource, "test/fixture.test.ts"), "utf8");
		expect(text).toContain("`${sym} 侧边`");
		expect(text).not.toContain("`${sym} aside`");
	});

	test("中段整段命中词典键时替换", () => {
		const text = fs.readFileSync(path.join(tmpSource, "test/fixture.test.ts"), "utf8");
		expect(text).toContain('" 与 api "');
		expect(text).not.toContain('" does not match api "');
	});

	test("后续段仅子串命中时不替换（宁漏勿错）", () => {
		const text = fs.readFileSync(path.join(tmpSource, "test/fixture.test.ts"), "utf8");
		// " after 15 minutes" 整段不等于 "15 minutes" 键，保持英文
		expect(text).toContain("after 15 minutes");
		expect(text).not.toContain("after 15 分钟");
	});

	test("首段子串替换仍生效（旧行为不变）", () => {
		const text = fs.readFileSync(path.join(tmpSource, "test/fixture.test.ts"), "utf8");
		expect(text).toContain("下载超时： ${url}");
	});

	test("配置夹具首段整模板跳过", () => {
		const text = fs.readFileSync(path.join(tmpSource, "test/fixture.test.ts"), "utf8");
		expect(text).toContain("# Timed out downloading config");
		expect(text).toContain("modelRoles:");
	});

	test("含转义段跳过（raw!==cooked）", () => {
		const text = fs.readFileSync(path.join(tmpSource, "test/fixture.test.ts"), "utf8");
		// 末段 " aside\n" 含转义，raw!==cooked，跳过
		expect(text).toContain("aside\\n");
	});

	test("插值 ${...} 原样保留", () => {
		const text = fs.readFileSync(path.join(tmpSource, "test/fixture.test.ts"), "utf8");
		expect(text).toContain("${sym}");
		expect(text).toContain("${url}");
		expect(text).toContain("${kind}");
		expect(text).toContain("${api}");
	});

	test("幂等：重跑零变更", () => {
		const { exitCode, stdout } = runApply();
		expect(exitCode).toBe(0);
		expect(stdout).toContain("idempotent");
	});
});