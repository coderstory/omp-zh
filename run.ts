#!/usr/bin/env bun
/**
 * omp-zh 总入口脚本（zh-cn 为项目最外层目录）。
 *
 * 目标源码下载/更新到 zh-cn/target；词典、配置、脚本与产物都在 zh-cn 下，
 * 通过 OMP_SOURCE_ROOT 指向 target，不依赖上层目录的源码。
 *
 * 用法：
 *   bun run.ts prepare [--repo <owner/name>] [--ref main] [--depth 1] [--force] [--proxy <url>]
 *   bun run.ts extract [--scope a.ts,b.ts]
 *   bun run.ts translate [--merge <file>]
 *   bun run.ts apply [--scope ...] [--no-fmt]
 *   bun run.ts verify [--strict] [--base <ref>] [--scope ...]
 *   bun run.ts all
 *   bun run.ts test
 *   bun run.ts build [--desktop]
 *   bun run.ts status
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { applyTargetPatches } from "./scripts/patch-target";

const ASSET_ROOT = import.meta.dir;
const TARGET = path.join(ASSET_ROOT, "target");
const SCRIPTS = path.join(ASSET_ROOT, "scripts");
const BUN = process.execPath;
const DEFAULT_REPO = "can1357/oh-my-pi";
const DEFAULT_REF = "main";
const DEFAULT_PROXY = "http://127.0.0.1:10808";

interface RunResult {
	readonly code: number;
	readonly stdout: Uint8Array;
	readonly stderr: Uint8Array;
}

async function run(cmd: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): Promise<RunResult> {
	const proc = Bun.spawn(cmd, {
		cwd: opts.cwd ?? ASSET_ROOT,
		env: { ...process.env, ...(opts.env ?? {}) },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).arrayBuffer().then(b => new Uint8Array(b)),
		new Response(proc.stderr).arrayBuffer().then(b => new Uint8Array(b)),
		proc.exited,
	]);
	return { code, stdout, stderr };
}

function log(text: string): void {
	console.log(text);
}

function fail(text: string): never {
	console.error(text);
	process.exit(1);
}

function argValue(args: string[], name: string): string | undefined {
	const i = args.indexOf(name);
	if (i >= 0) return args[i + 1];
	const eq = args.find(a => a.startsWith(`${name}=`));
	return eq ? eq.slice(name.length + 1) : undefined;
}

function ensureTarget(): void {
	if (!fs.existsSync(TARGET) || !fs.statSync(TARGET).isDirectory()) {
		fail(`未找到目标源码目录：${TARGET}\n请先运行：bun run.ts prepare`);
	}
}

function scriptEnv(): Record<string, string> {
	return { OMP_SOURCE_ROOT: TARGET };
}

async function runScript(script: string, args: string[]): Promise<number> {
	const proc = Bun.spawn([BUN, path.join(SCRIPTS, script), ...args], {
		cwd: ASSET_ROOT,
		env: { ...process.env, ...scriptEnv() },
		stdout: "inherit",
		stderr: "inherit",
		stdin: "inherit",
	});
	return await proc.exited;
}

async function prepare(args: string[]): Promise<void> {
	const repo = argValue(args, "--repo") ?? DEFAULT_REPO;
	const ref = argValue(args, "--ref") ?? DEFAULT_REF;
	const force = args.includes("--force");
	const depth = argValue(args, "--depth") ?? "1";
	const rawProxy =
		argValue(args, "--proxy") ??
		process.env.OMP_PROXY ??
		process.env.HTTPS_PROXY ??
		(process.env.CI ? "" : DEFAULT_PROXY);
	const proxy = rawProxy === "none" ? "" : rawProxy;
	const url = `https://github.com/${repo}.git`;
	const gitProxy = [
		...(proxy ? ["-c", `http.proxy=${proxy}`, "-c", `https.proxy=${proxy}`] : []),
		"-c",
		"http.version=HTTP/1.1",
		"-c",
		"http.postBuffer=524288000",
		"-c",
		"core.compression=0",
	];
	const env: Record<string, string> = {
		...Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined)),
		GIT_TERMINAL_PROMPT: "0",
		...(proxy ? { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy } : {}),
	};
	const hasGit = fs.existsSync(path.join(TARGET, ".git"));
	const validGit =
		hasGit && (await run(["git", "-C", TARGET, "rev-parse", "--verify", "HEAD"], { cwd: ASSET_ROOT })).code === 0;
	log(`同步源码：${repo}@${ref} → ${TARGET}（${proxy ? `代理 ${proxy}` : "直连"}）`);
	if (validGit && !force) {
		const fetch = await run(
			["git", "-C", TARGET, ...gitProxy, "fetch", "--depth", depth, "--no-tags", "origin", ref],
			{
			cwd: ASSET_ROOT,
				env,
			},
		);
		if (fetch.code !== 0) {
			console.error(new TextDecoder().decode(fetch.stderr));
			fail(`git fetch 失败（请确认代理 ${proxy} 可用）`);
		}
		const reset = await run(["git", "-C", TARGET, "reset", "--hard", "FETCH_HEAD"], { cwd: ASSET_ROOT, env });
		if (reset.code !== 0) {
			console.error(new TextDecoder().decode(reset.stderr));
			fail("git reset --hard FETCH_HEAD 失败");
		}
		applyTargetPatches();
		log(`源码已同步：${TARGET}（已重置到 ${repo}@${ref}）`);
		return;
	}
	// 首次下载或 --force：直接在 target 目录 git clone（保留独立 .git）。
	fs.rmSync(TARGET, { recursive: true, force: true });
	const clone = await run(
		[
			"git",
			...gitProxy,
			"clone",
			"--depth",
			depth,
			"--single-branch",
			"--no-tags",
			"--branch",
			ref,
			url,
			TARGET,
		],
		{
		cwd: ASSET_ROOT,
			env,
		},
	);
	if (clone.code !== 0) {
		console.error(new TextDecoder().decode(clone.stderr));
		fail(`git clone 失败（请确认代理 ${proxy} 可用、可访问 ${url}）`);
	}
	applyTargetPatches();
	log(`源码就绪：${TARGET}`);
}

function status(): void {
	log(`资产目录：${ASSET_ROOT}`);
	log(`目标源码：${TARGET}（${fs.existsSync(TARGET) ? "存在" : "不存在，请先 prepare"}）`);
	const dictPath = path.join(ASSET_ROOT, "dict/dict.json");
	const cfgPath = path.join(ASSET_ROOT, "config/pipeline.json");
	if (fs.existsSync(dictPath)) {
		const dict = JSON.parse(fs.readFileSync(dictPath, "utf8")) as {
			entries?: Record<string, string>;
			overrides?: Record<string, string>;
		};
		log(`词典：entries ${Object.keys(dict.entries ?? {}).length}，overrides ${Object.keys(dict.overrides ?? {}).length}`);
	}
	if (fs.existsSync(cfgPath)) {
		const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as { scope?: string[]; testSync?: string[] };
		log(`配置：scope ${cfg.scope?.length ?? 0} 项，testSync ${cfg.testSync?.length ?? 0} 项`);
	}
}

async function runTests(args: string[]): Promise<number> {
	const proc = Bun.spawn([BUN, "test", "test/pipeline.test.ts", ...args], {
		cwd: ASSET_ROOT,
		env: { ...process.env, ...scriptEnv() },
		stdout: "inherit",
		stderr: "inherit",
		stdin: "inherit",
	});
	return await proc.exited;
}

/** 全自动流程：同步源码 → 提取 → 待翻队列 → 应用 → 校验 → 测试 → 构建。 */
async function auto(args: string[]): Promise<void> {
	const noBuild = args.includes("--no-build");
	const strict = args.includes("--strict");
	const desktop = args.includes("--desktop");
	await prepare(args);
	const applyArgs = args.includes("--no-fmt") ? ["--no-fmt"] : [];
	const steps: [string, string[]][] = [
		["extract", []],
		["translate", []],
		["apply", applyArgs],
		["verify", strict ? ["--strict"] : []],
	];
	for (const [step, stepArgs] of steps) {
		log(`\n== ${step} ==`);
		const code = await runScript(`${step}.ts`, stepArgs);
		if (code !== 0) {
			fail(`全自动流程在 ${step} 步骤失败（退出码 ${code}）`);
		}
	}
	log("\n== test ==");
	const testCode = await runTests([]);
	if (testCode !== 0) fail(`全自动流程在 test 步骤失败（退出码 ${testCode}）`);
	if (!noBuild) {
		log("\n== build ==");
		await build(desktop ? ["--desktop"] : []);
	}
	log("\n全自动流程完成。");
}

async function build(args: string[]): Promise<void> {
	ensureTarget();
	log("构建可执行文件（packages/coding-agent build）…");
	const proc = Bun.spawn([BUN, "--cwd=packages/coding-agent", "run", "build"], {
		cwd: TARGET,
		env: { ...process.env },
		stdout: "inherit",
		stderr: "inherit",
	});
	const code = await proc.exited;
	if (code !== 0) fail(`构建失败，退出码 ${code}`);
	const built = path.join(TARGET, "packages/coding-agent/dist/omp.exe");
	if (!fs.existsSync(built)) fail(`构建完成但未找到产物：${built}`);
	const outDir = path.join(ASSET_ROOT, "dist");
	fs.mkdirSync(outDir, { recursive: true });
	const outFile = path.join(outDir, "omp-zh.exe");
	fs.copyFileSync(built, outFile);
	log(`构建产物：${outFile}`);
	if (args.includes("--desktop")) {
		const desktop = process.env.OMP_DESKTOP_DIR ?? "D:/Data/Desktop";
		if (fs.existsSync(desktop)) {
			const deskFile = path.join(desktop, "omp-zh.exe");
			fs.copyFileSync(outFile, deskFile);
			log(`已复制到桌面：${deskFile}`);
		} else {
			log(`未找到桌面目录：${desktop}（跳过复制）`);
		}
	}
}

function usage(): void {
	log(`omp-zh 总入口（项目根：${ASSET_ROOT}）

用法：
  bun run.ts prepare [--repo owner/name] [--ref main] [--depth 1] [--force] [--proxy url]
                                                                           在 zh-cn/target 仅拉取 main 主分支（--single-branch --depth 1、代理 127.0.0.1:10808）
  bun run.ts extract [--scope a.ts,b.ts]                                   提取候选 → artifacts/candidates.json
  bun run.ts translate [--merge <file>]                                    生成待翻队列 / 回填词典
  bun run.ts apply [--scope ...] [--no-fmt]                                应用词典到 target 源码与测试断言
  bun run.ts verify [--strict] [--base <ref>] [--scope ...]                残留扫描 + 占位符守恒
  bun run.ts auto [--strict] [--no-build] [--no-fmt] [--desktop]           全自动：同步源码 → extract → translate → apply → verify → test → build
  bun run.ts patch                                                          给 target 打设置分组中文显示补丁（幂等）
  bun run.ts all                                                           extract → apply → verify
  bun run.ts test                                                          流水线单测
  bun run.ts build [--desktop]                                             构建 exe → zh-cn/dist/omp-zh.exe
  bun run.ts status                                                        查看目录/词典/配置状态`);
}

async function main(): Promise<void> {
	const [cmd, ...rest] = process.argv.slice(2);
	switch (cmd) {
		case "prepare":
			await prepare(rest);
			return;
		case "patch":
			ensureTarget();
			applyTargetPatches();
			return;
		case "extract":
		case "translate":
		case "apply":
		case "verify": {
			ensureTarget();
			process.exit(await runScript(`${cmd}.ts`, rest));
		}
		case "all": {
			ensureTarget();
			for (const step of ["extract", "apply", "verify"]) {
				log(`\n== ${step} ==`);
				const code = await runScript(`${step}.ts`, rest);
				if (code !== 0) process.exit(code);
			}
			return;
		}
		case "auto":
			await auto(rest);
			return;
		case "test":
			ensureTarget();
			process.exit(await runTests(rest));
		case "build":
			await build(rest);
			return;
		case "status":
			status();
			return;
		case undefined:
		case "help":
		case "--help":
		case "-h":
			usage();
			return;
		default:
			fail(`未知命令：${cmd}\n\n`);
	}
}

if (import.meta.main) await main();
