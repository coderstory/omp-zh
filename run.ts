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
import * as os from "node:os";
import * as path from "node:path";
import { applyTargetPatches } from "./scripts/patch-target";
import { SOURCE_ROOT } from "./scripts/lib/paths";
import { writeAtomicSync } from "./scripts/lib/fsx";
import { argValue, hasFlag, isValidArgValue } from "./scripts/lib/cli";

const ASSET_ROOT = import.meta.dir;
const TARGET = SOURCE_ROOT;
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

/** 子进程环境：以 process.env 为基础，把 bun 所在目录放到 PATH 最前（本机 bun 不在 PATH 时，上游脚本裸调 bun/bunx 才能找到），再合并 extra。 */
export function childEnv(extra: Record<string, string> = {}): Record<string, string> {
	const env = Object.fromEntries(
		Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
	);
	const bunDir = path.dirname(BUN);
	// Windows 环境变量名大小写不敏感：改既有的那个键，避免同时出现 Path 与 PATH
	const pathKey = Object.keys(env).find(k => k.toLowerCase() === "path") ?? "PATH";
	const dirs = (env[pathKey] ?? "").split(path.delimiter).filter(Boolean);
	const first = dirs[0] ?? "";
	const atFront = process.platform === "win32" ? first.toLowerCase() === bunDir.toLowerCase() : first === bunDir;
	if (!atFront) env[pathKey] = [bunDir, ...dirs].join(path.delimiter);
	return { ...env, ...extra };
}

async function run(cmd: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): Promise<RunResult> {
	const proc = Bun.spawn(cmd, {
		cwd: opts.cwd ?? ASSET_ROOT,
		env: { ...childEnv(), ...(opts.env ?? {}) },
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

function fail(text: string, code = 1): never {
	console.error(text);
	process.exit(code);
}

/** 带值选项：不写该选项用默认值；写了但值非法属用法错误（退 2）。 */
function argOrDefault(args: string[], flag: string, fallback: string): string {
	if (!hasFlag(args, flag)) return fallback;
	const value = argValue(args, flag);
	if (!isValidArgValue(value)) fail(`${flag} 需要一个合法参数`, 2);
	return value;
}

function ensureTarget(): void {
	if (!fs.existsSync(TARGET) || !fs.statSync(TARGET).isDirectory()) {
		fail(`未找到目标源码目录：${TARGET}\n请先运行：bun run.ts prepare`);
	}
}

function scriptEnv(): Record<string, string> {
	return { OMP_SOURCE_ROOT: TARGET };
}

async function spawnInherit(cmd: string[], env: Record<string, string>): Promise<number> {
	const proc = Bun.spawn(cmd, {
		cwd: ASSET_ROOT,
		env: { ...childEnv(), ...env },
		stdout: "inherit",
		stderr: "inherit",
		stdin: "inherit",
	});
	return await proc.exited;
}

async function runScript(script: string, args: string[]): Promise<number> {
	return spawnInherit([BUN, path.join(SCRIPTS, script), ...args], scriptEnv());
}

/** 读取 target 的 native 插件版本（packages/natives/package.json）。 */
export function targetNativesVersion(): string | null {
	try {
		const pkg = JSON.parse(fs.readFileSync(path.join(TARGET, "packages/natives/package.json"), "utf8")) as {
			version?: string;
		};
		return typeof pkg.version === "string" && pkg.version ? pkg.version : null;
	} catch {
		return null;
	}
}

/** native .node 是否带有目标版本的版本戳（与 packages/natives/native/version-sentinel.js 同格式）。 */
export function nativeAddonMatches(file: string, version: string): boolean {
	if (!fs.existsSync(file)) return false;
	const bytes = fs.readFileSync(file);
	const needle = Buffer.from(`PI_NATIVES_VERSION_STAMP:${version}\0`, "utf8");
	if (bytes.indexOf(needle) !== -1) return true;
	// 旧版插件只有 legacy sentinel 导出名。
	const legacy = `__piNativesV${version.replace(/[^A-Za-z0-9]/g, "_")}`;
	return bytes.indexOf(Buffer.from(legacy, "utf8")) !== -1;
}

/** 构建目标平台标签（native 插件与产物命名依据）：OMP_NATIVE_PLATFORM 覆盖，默认当前平台。 */
export function nativePlatformTag(): string {
	const raw = process.env.OMP_NATIVE_PLATFORM;
	if (raw === undefined) return `${process.platform}-${process.arch}`;
	if (!/^[a-z0-9]+-[a-z0-9]+$/.test(raw)) fail(`OMP_NATIVE_PLATFORM 需形如 linux-arm64 / win32-x64，收到：${raw}`, 2);
	return raw;
}

/** 简单数字段版本比较：a<b 返回 -1，相等 0，a>b 返回 1（非数字段按 0 处理）。 */
export function compareVersions(a: string, b: string): number {
	const pa = a.split(".").map(n => Number.parseInt(n, 10) || 0);
	const pb = b.split(".").map(n => Number.parseInt(n, 10) || 0);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const d = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (d !== 0) return d < 0 ? -1 : 1;
	}
	return 0;
}

/** 下载与 target/packages/natives 版本一致的预编译 native 插件并覆盖。 */
export async function syncNativeAddon(proxy: string): Promise<void> {
	const version = targetNativesVersion();
	if (!version) {
		log("未找到 target/packages/natives/package.json 版本，跳过 native 插件同步");
		return;
	}
	const tag = nativePlatformTag();
	const addon = path.join(TARGET, `packages/natives/native/pi_natives.${tag}.node`);
	if (nativeAddonMatches(addon, version)) {
		log(`native 插件版本已匹配：${version}（${tag}）`);
		return;
	}
	const pkg = `@oh-my-pi/pi-natives-${tag}`;
	log(`native 插件版本不匹配，下载 ${pkg}@${version} …`);
	const workDir = path.join(ASSET_ROOT, "tmp", "natives-sync");
	fs.rmSync(workDir, { recursive: true, force: true });
	fs.mkdirSync(workDir, { recursive: true });
	const env = childEnv(proxy ? { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy } : {});
	const npm = process.platform === "win32" ? "npm.cmd" : "npm";
	let packVersion = version;
	let packed = await run([npm, "pack", `${pkg}@${version}`, "--silent"], { cwd: workDir, env });
	if (packed.code !== 0) {
		// 上游 bump 版本后平台包常滞后发布：回退到 ≤ 目标版本的最新发布版，下载后补版本戳
		const viewed = await run([npm, "view", pkg, "versions", "--json"], { cwd: workDir, env });
		let fallback: string | null = null;
		if (viewed.code === 0) {
			try {
				const versions = JSON.parse(new TextDecoder().decode(viewed.stdout)) as unknown;
				if (Array.isArray(versions)) {
					for (const v of versions) {
						if (typeof v === "string" && compareVersions(v, version) <= 0 && (!fallback || compareVersions(v, fallback) > 0)) {
							fallback = v;
						}
					}
				}
			} catch {
				// versions 输出异常则走统一报错
			}
		}
		if (!fallback) {
			console.error(new TextDecoder().decode(packed.stderr));
			fail(
				`native 插件下载失败（${pkg}@${version}）。可手工下载并解包覆盖 ${addon}，或改走 Rust 编译（bun --cwd=packages/natives run build）`,
			);
		}
		log(`npm 尚未发布 ${version}，回退下载 ${pkg}@${fallback}（稍后补版本戳）`);
		packVersion = fallback;
		packed = await run([npm, "pack", `${pkg}@${fallback}`, "--silent"], { cwd: workDir, env });
		if (packed.code !== 0) {
			console.error(new TextDecoder().decode(packed.stderr));
			fail(`native 插件下载失败（${pkg}@${fallback}）`);
		}
	}
	const tgz = fs.readdirSync(workDir).find(f => f.endsWith(".tgz"));
	if (!tgz) fail("native 插件下载完成但未找到 .tgz 包");
	const outDir = path.join(workDir, "out");
	fs.mkdirSync(outDir, { recursive: true });
	const untar = await run(["tar", "-xzf", tgz, "-C", "out"], { cwd: workDir });
	if (untar.code !== 0) {
		console.error(new TextDecoder().decode(untar.stderr));
		fail("native 插件解包失败");
	}
	const extracted = path.join(outDir, "package", `pi_natives.${tag}.node`);
	if (!fs.existsSync(extracted)) fail(`native 插件包内未找到 pi_natives.${tag}.node`);
	fs.copyFileSync(extracted, addon);
	if (!nativeAddonMatches(addon, version)) {
		// 版本戳补齐：stamp 脚本把目标版本写进 Rust 预留的定长占位槽（ELF 安全，Mach-O 会顺带刷新签名）
		const stampScript = path.join(TARGET, "scripts", "stamp-native-version.ts");
		const stamp = await run([BUN, stampScript, addon], { cwd: TARGET });
		if (stamp.code !== 0 || !nativeAddonMatches(addon, version)) {
			if (stamp.code !== 0) console.error(new TextDecoder().decode(stamp.stderr));
			fail(`native 插件版本戳补齐失败：期望 ${version}（下载 ${packVersion}）`);
		}
		log(`native 插件版本戳已补齐：${packVersion} → ${version}`);
	}
	log(`native 插件已同步：${version}（${tag}）`);
	fs.rmSync(workDir, { recursive: true, force: true });
}

/** 上次按锁文件装好依赖时的 target 头：放在 node_modules 里，目录被删或被全新克隆替换时一并消失，自然触发重装。 */
const DEPS_HEAD_FILE = path.join(TARGET, "node_modules", ".omp-zh-deps-head");

/** 依赖是否需要重装：取不到差异清单（changed 为 null）时保守重装。 */
export function depsOutOfDate(base: string | null, head: string, changed: string[] | null): boolean {
	if (!base) return true;
	if (base === head) return false;
	if (!changed) return true;
	return changed.some(file => file === "package.json" || file === "bun.lock");
}

function readDepsHead(): string | null {
	try {
		return fs.readFileSync(DEPS_HEAD_FILE, "utf8").trim() || null;
	} catch {
		return null;
	}
}

function writeDepsHead(rev: string): void {
	fs.mkdirSync(path.dirname(DEPS_HEAD_FILE), { recursive: true });
	writeAtomicSync(DEPS_HEAD_FILE, `${rev}\n`);
}

/** 同步 target 的依赖与 native 插件：是否重装依赖看 node_modules 里的依赖同步记录（没有记录、目录不存在，或 package.json/bun.lock 自上次安装后变过才重装）。 */
export async function syncTargetEnvironment(head: string, proxy: string): Promise<void> {
	const base = readDepsHead();
	let changed: string[] | null = null;
	if (base && base !== head) {
		const diff = await run(["git", "-C", TARGET, "diff", "--name-only", base, head], { cwd: ASSET_ROOT });
		changed =
			diff.code === 0
				? new TextDecoder().decode(diff.stdout).split(/\r?\n/).map(line => line.trim()).filter(Boolean)
				: null;
	}
	if (depsOutOfDate(base, head, changed) || !fs.existsSync(path.join(TARGET, "node_modules"))) {
		log("同步 target 依赖（bun install --frozen-lockfile）…");
		const install = await run([BUN, "install", "--frozen-lockfile"], { cwd: TARGET });
		if (install.code !== 0) {
			console.error(new TextDecoder().decode(install.stderr));
			fail("target 依赖安装失败");
		}
	}
	writeDepsHead(head);
	await syncNativeAddon(proxy);
}

async function prepare(args: string[]): Promise<string> {
	const repo = argOrDefault(args, "--repo", DEFAULT_REPO);
	const ref = argOrDefault(args, "--ref", DEFAULT_REF);
	const force = args.includes("--force");
	const depth = argOrDefault(args, "--depth", "1");
	const proxy = resolveProxy(args);
	const { gitProxy, env } = buildGitEnv(proxy);
	const url = `https://github.com/${repo}.git`;
	const hasGit = fs.existsSync(path.join(TARGET, ".git"));
	const validGit =
		hasGit && (await run(["git", "-C", TARGET, "rev-parse", "--verify", "HEAD"], { cwd: ASSET_ROOT })).code === 0;
	log(`同步源码：${repo}@${ref} → ${TARGET}（${proxy ? `代理 ${proxy}` : "直连"}）`);
	if (!proxy && process.env.CI) {
		log("CI=true 且未显式指定代理：本次 git 走直连（github 可能不可达）；请传 --proxy <url> 或设置 OMP_PROXY，--proxy none 表示有意直连");
	}
	if (validGit && !force) {
		const prevHead = new TextDecoder()
			.decode((await run(["git", "-C", TARGET, "rev-parse", "HEAD"], { cwd: ASSET_ROOT })).stdout)
			.trim();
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
		const head = new TextDecoder()
			.decode((await run(["git", "-C", TARGET, "rev-parse", "HEAD"], { cwd: ASSET_ROOT, env })).stdout)
			.trim();
		if (prevHead && prevHead !== head) {
			const connected = await ensureHistory(prevHead, ref, gitProxy, env);
			if (connected) {
				await printSyncReport(prevHead, env);
			} else {
				log(`警告：无法连通上次同步点 ${prevHead.slice(0, 9)} 的提交历史，跳过变更审查报告`);
			}
		}
		applyTargetPatches();
		await syncTargetEnvironment(head, proxy);
		log(`源码已同步：${TARGET}（已重置到 ${repo}@${ref}）`);
		return head;
	}
	// 首次下载或 --force：先克隆到同盘临时目录，成功后再原子换入 target，
	// 避免 clone 失败把旧 target 删掉；旧 target 换入前改名保留，worktree 登记一并迁移。
	const staging = `${TARGET}.clone-${Date.now()}`;
	fs.rmSync(staging, { recursive: true, force: true });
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
			staging,
		],
		{ cwd: ASSET_ROOT, env },
	);
	if (clone.code !== 0) {
		fs.rmSync(staging, { recursive: true, force: true });
		console.error(new TextDecoder().decode(clone.stderr));
		fail(`git clone 失败（请确认代理 ${proxy} 可用、可访问 ${url}）`);
	}
	swapClonedTarget(staging, TARGET);
	const clonedHead = new TextDecoder()
		.decode((await run(["git", "-C", TARGET, "rev-parse", "HEAD"], { cwd: ASSET_ROOT })).stdout)
		.trim();
	applyTargetPatches();
	await syncTargetEnvironment(clonedHead, proxy);
	log(`源码就绪：${TARGET}`);
	return clonedHead;
}

const MARKER_FILE = path.join(ASSET_ROOT, "artifacts/last-sync.txt");

/** 解析代理：--proxy 参数 > OMP_PROXY/HTTPS_PROXY 环境变量 > 本机默认 10808（CI 直连）。 */
function resolveProxy(args: string[]): string {
	const rawProxy =
		argValue(args, "--proxy") ??
		process.env.OMP_PROXY ??
		process.env.HTTPS_PROXY ??
		(process.env.CI ? "" : DEFAULT_PROXY);
	return rawProxy === "none" ? "" : rawProxy;
}

/** 构造 git 调用的代理参数与环境变量。 */
function buildGitEnv(proxy: string): { gitProxy: string[]; env: Record<string, string> } {
	const gitProxy = [
		...(proxy ? ["-c", `http.proxy=${proxy}`, "-c", `https.proxy=${proxy}`] : []),
		"-c",
		"http.version=HTTP/1.1",
		"-c",
		"http.postBuffer=524288000",
		"-c",
		"core.compression=0",
	];
	const env = childEnv({
		GIT_TERMINAL_PROMPT: "0",
		...(proxy ? { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy } : {}),
	});
	return { gitProxy, env };
}

/** 词典 entries 条数（文件缺失/无 entries 记 0，供 adapt 计本轮入典增量）。 */
function dictEntryCount(): number {
	const p = path.join(ASSET_ROOT, "dict/dict.json");
	if (!fs.existsSync(p)) return 0;
	const dict = JSON.parse(fs.readFileSync(p, "utf8")) as { entries?: Record<string, string> };
	return Object.keys(dict.entries ?? {}).length;
}

function readMarker(markerFile: string = MARKER_FILE): string | null {
	try {
		return fs.readFileSync(markerFile, "utf8").trim() || null;
	} catch {
		return null;
	}
}

async function gitText(args: string[], env: Record<string, string>): Promise<string> {
	const r = await run(["git", "-C", TARGET, ...args], { cwd: ASSET_ROOT, env });
	if (r.code !== 0) {
		console.error(new TextDecoder().decode(r.stderr).trim());
		fail(`git ${args.join(" ")} 失败（退出码 ${r.code}）`, r.code === 2 ? 2 : 1);
	}
	return new TextDecoder().decode(r.stdout).trim();
}

/** 上次同步点是否已连通（是其 HEAD 的祖先）。 */
async function isAncestor(rev: string, env: Record<string, string>): Promise<boolean> {
	const r = await run(["git", "-C", TARGET, "merge-base", "--is-ancestor", rev, "HEAD"], { cwd: ASSET_ROOT, env });
	return r.code === 0;
}

/**
 * 浅克隆断连时逐轮加深历史（每轮 500 提交，最多 4 轮），仍连不通再尝试全量 unshallow，
 * 直到上次同步点成为 HEAD 祖先——保证 verify 占位符守恒基线与变更审查可见。
 */
async function ensureHistory(prev: string, ref: string, gitProxy: string[], env: Record<string, string>): Promise<boolean> {
	const exists = await run(["git", "-C", TARGET, "cat-file", "-e", prev], { cwd: ASSET_ROOT, env });
	if (exists.code !== 0) return false; // 旧对象已不存在（曾被 --force 重克隆），永远连不上
	if (await isAncestor(prev, env)) return true;
	for (let i = 0; i < 4; i++) {
		log(`加深提交历史（第 ${i + 1} 轮，每轮 500 个提交）…`);
		await run(["git", "-C", TARGET, ...gitProxy, "fetch", "--deepen", "500", "--no-tags", "origin", ref], {
			cwd: ASSET_ROOT,
			env,
		});
		if (await isAncestor(prev, env)) return true;
	}
	if (!fs.existsSync(path.join(TARGET, ".git", "shallow"))) return await isAncestor(prev, env);
	log("仍连不通，尝试全量补历史（--unshallow）…");
	await run(["git", "-C", TARGET, ...gitProxy, "fetch", "--unshallow", "--no-tags", "origin", ref], {
		cwd: ASSET_ROOT,
		env,
	});
	return await isAncestor(prev, env);
}

/** 打印上次同步点 → 当前的变更审查报告：提交数、提交清单、翻译面内变更文件分布。 */
async function printSyncReport(prev: string, env: Record<string, string>): Promise<void> {
	const count = await gitText(["rev-list", "--count", `${prev}..HEAD`], env);
	if (count === "0") {
		log("距上次同步 0 个提交（源码无变化）");
		return;
	}
	const logTxt = await gitText(["log", "--oneline", `${prev}..HEAD`], env);
	const lines = logTxt.split("\n").filter(Boolean);
	log(`距上次同步 ${count} 个提交，请先审查再 apply：`);
	for (const l of lines.slice(0, 30)) log(`  ${l}`);
	if (lines.length > 30) log(`  …（共 ${lines.length} 条）`);
	const names = (await gitText(["diff", "--name-only", `${prev}..HEAD`], env)).split("\n").filter(Boolean);
	const cfg = (await Bun.file(path.join(ASSET_ROOT, "config/pipeline.json")).json()) as { scope: string[] };
	const prefixes = cfg.scope.map((s) => s.replace(/\/+$/, ""));
	const inScope = names.filter((f) => prefixes.some((p) => f === p || f.startsWith(`${p}/`)));
	const byDir: Record<string, number> = {};
	for (const f of inScope) {
		const d = f.split("/").slice(0, 2).join("/");
		byDir[d] = (byDir[d] ?? 0) + 1;
	}
	const summary = Object.entries(byDir)
		.map(([d, n]) => `${d} ${n}`)
		.join("，");
	log(`翻译面内变更文件：${inScope.length} 个${summary ? `（${summary}）` : ""}`);
}

/** diff — 按上次同步标记输出变更审查报告（prepare 时已自动打印，此命令供事后复查）。 */
async function diffReport(args: string[]): Promise<void> {
	ensureTarget();
	const ref = argOrDefault(args, "--ref", DEFAULT_REF);
	const { gitProxy, env } = buildGitEnv(resolveProxy(args));
	const marker = readMarker();
	if (!marker) {
		log("无上次同步记录（artifacts/last-sync.txt 不存在），请先运行 bun run.ts adapt 建立基线");
		return;
	}
	const head = await gitText(["rev-parse", "HEAD"], env);
	if (marker === head) {
		log(`当前源码即上次同步点 ${head.slice(0, 9)}，无新提交`);
		return;
	}
	const connected = await ensureHistory(marker, ref, gitProxy, env);
	if (!connected) {
		log(`无法连通上次同步点 ${marker.slice(0, 9)} 的提交历史（可能被 --force 重克隆过）`);
		return;
	}
	await printSyncReport(marker, env);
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
	const pkg = JSON.parse(fs.readFileSync(path.join(ASSET_ROOT, "package.json"), "utf8")) as {
		scripts?: { test?: string };
	};
	const testCmd = pkg.scripts?.test;
	if (!testCmd?.startsWith("bun test ")) fail("package.json scripts.test 缺失或不是 bun test 命令", 2);
	const files = testCmd.slice("bun test ".length).trim().split(/\s+/);
	return spawnInherit([BUN, "test", ...files, ...args], scriptEnv());
}

/** 全自动流程：同步源码 → 提取 → 待翻队列 → 应用 → 校验 → 测试 → 构建。 */
async function auto(args: string[]): Promise<void> {
	const noBuild = args.includes("--no-build");
	const strict = args.includes("--strict");
	const desktop = args.includes("--desktop");
	const head = await prepare(args);
	await advanceBaseline(0, head, () => pipelineTail(args, { noBuild, strict, desktop, withExtract: true }));
	log("\n全自动流程完成。");
}

/** 某提交是否还在当前 target 里（--force 重新克隆后，旧基线指向的提交就不存在了）。 */
async function commitExists(rev: string): Promise<boolean> {
	const r = await run(["git", "-C", TARGET, "cat-file", "-e", `${rev}^{commit}`], { cwd: ASSET_ROOT });
	return r.code === 0;
}

/**
 * 适配流程（推荐，替代 auto + CI）：同步 → 变更审查报告 → 合并词典 → 差分新文案队列 →
 * 翻译门禁（有未翻新文案即停下，交给 Claude 会话内直接翻译）→
 * 应用 → 校验 → 测试 → 构建。无基线（首次同步，或基线指向的提交已不存在）时本轮不做差分，流程跑完才建立基线。
 * 词典补齐后重跑本命令即可继续。
 */
async function adapt(args: string[]): Promise<void> {
	const recorded = readMarker();
	const head = await prepare(args);
	let prev = recorded;
	if (prev && !(await commitExists(prev))) {
		log(`同步基线 ${prev.slice(0, 9)} 在当前源码中不存在（可能被 --force 重新克隆），本轮按无基线处理`);
		prev = null;
	}
	const entriesBefore = dictEntryCount();
	const mergeFile = path.join(ASSET_ROOT, "dict/translations.json");
	if (fs.existsSync(mergeFile)) {
		const code = await runScript("translate.ts", ["--merge", mergeFile]);
		if (code !== 0) fail("词典合并失败（占位符守恒违例，见上方明细）", code);
	}
	// translated 只计本轮 --merge 的 entries 增量；无基线首轮不做差分，同样记实际合并数（可能为 0）
	const translated = dictEntryCount() - entriesBefore;
	const tailOptions = {
		noBuild: args.includes("--no-build"),
		strict: args.includes("--strict"),
		desktop: args.includes("--desktop"),
		install: !args.includes("--desktop") && !args.includes("--no-install"),
	};
	if (!prev) {
		log("\n无同步基线：本轮不做差分，流程跑完后建立基线");
		await advanceBaseline(0, head, () => pipelineTail(args, { ...tailOptions, withExtract: true }), MARKER_FILE, translated);
		log("\n适配流程完成（已建立同步基线）。");
		return;
	}
	log("\n== new-strings 差分 ==");
	let queue = 0;
	{
		const code = await runScript("translate.ts", ["--since", prev]);
		if (code !== 0) fail("差分队列生成失败", code);
		const artifact = JSON.parse(fs.readFileSync(path.join(ASSET_ROOT, "artifacts/new-strings.json"), "utf8")) as {
			pending: unknown[];
		};
		queue = artifact.pending.length;
	}
	await advanceBaseline(queue, head, () => pipelineTail(args, { ...tailOptions, withExtract: false }), MARKER_FILE, translated);
	log("\n适配流程完成。");
}

/** 流水线尾部：应用 → 校验 → 测试 → 构建/安装（auto/adapt 共用）。 */
async function pipelineTail(
	args: string[],
	opts: { noBuild: boolean; strict: boolean; desktop: boolean; install?: boolean; withExtract: boolean },
): Promise<void> {
	const applyArgs = args.includes("--no-fmt") ? ["--no-fmt"] : [];
	const steps: [string, string[]][] = [
		...(opts.withExtract ? ([["extract", []]] as [string, string[]][]) : []),
		["translate", []],
		["apply", applyArgs],
		["verify", opts.strict ? ["--strict"] : []],
	];
	for (const [step, stepArgs] of steps) {
		log(`\n== ${step} ==`);
		const code = await runScript(`${step}.ts`, stepArgs);
		if (code !== 0) {
			fail(`流程在 ${step} 步骤失败（退出码 ${code}）`, code);
		}
	}
	log("\n== test ==");
	const testCode = await runTests([]);
	if (testCode !== 0) fail(`流程在 test 步骤失败（退出码 ${testCode}）`, testCode);
	if (!opts.noBuild) {
		log("\n== build ==");
		const buildArgs = opts.desktop ? ["--desktop"] : opts.install ? ["--install"] : [];
		await build(buildArgs);
	}
}

/** 上游 build-binary.ts 的产物名候选：原生构建出 omp（win32 为 omp.exe），CROSS_TARGET 交叉构建出 omp-<id>[.exe]。 */
export function builtArtifactCandidates(): string[] {
	const cross = process.env.CROSS_TARGET;
	if (cross) {
		const win = cross.startsWith("win");
		return win ? [`omp-${cross}.exe`, `omp-${cross}`] : [`omp-${cross}`];
	}
	return [process.platform === "win32" ? "omp.exe" : "omp"];
}

/** dist 输出名：Windows 目标 omp-zh.exe，其余平台无扩展名。 */
export function distArtifactName(): string {
	const cross = process.env.CROSS_TARGET;
	const win = cross ? cross.startsWith("win") : process.platform === "win32";
	return win ? "omp-zh.exe" : "omp-zh";
}

async function build(args: string[]): Promise<void> {
	ensureTarget();
	log("构建可执行文件（packages/coding-agent build）…");
	const proc = Bun.spawn([BUN, "--cwd=packages/coding-agent", "run", "build"], {
		cwd: TARGET,
		env: childEnv(),
		stdout: "inherit",
		stderr: "inherit",
	});
	const code = await proc.exited;
	if (code !== 0) fail(`构建失败，退出码 ${code}`);
	const candidates = builtArtifactCandidates();
	const distDir = path.join(TARGET, "packages/coding-agent/dist");
	const built = candidates.map(name => path.join(distDir, name)).find(p => fs.existsSync(p));
	if (!built) fail(`构建完成但未找到产物（尝试过：${candidates.join("、")}）`);
	const outDir = path.join(ASSET_ROOT, "dist");
	fs.mkdirSync(outDir, { recursive: true });
	const outFile = path.join(outDir, distArtifactName());
	fs.copyFileSync(built, outFile);
	try {
		fs.chmodSync(outFile, 0o755);
	} catch {
		// 目标盘不支持设权限位（如 FUSE）不阻断：运行以安装位为准
	}
	log(`构建产物：${outFile}`);
	if (args.includes("--desktop")) {
		const desktop = process.env.OMP_DESKTOP_DIR ?? (process.platform === "win32" ? "D:/Data/Desktop" : path.join(os.homedir(), "Desktop"));
		if (fs.existsSync(desktop)) {
			const deskFile = path.join(desktop, distArtifactName());
			fs.copyFileSync(outFile, deskFile);
			log(`已复制到桌面：${deskFile}`);
		} else {
			log(`未找到桌面目录：${desktop}（跳过复制）`);
		}
	}
	if (args.includes("--install")) await install();
}

/**
 * 安装 dist 产物到本机运行位（可用 OMP_INSTALL_DIR 覆盖）：
 * Windows 默认 %LOCALAPPDATA%\omp\omp.exe；其余平台默认 ~/.local/bin/omp。
 * 目标正在运行时无法覆盖但可以改名：先把旧文件改名让位（运行中的会话继续用改名后的旧文件），
 * 再落新文件，下次启动即为新版——与 Claude Code 的热更新同款做法。
 */
async function install(): Promise<void> {
	const installDir =
		process.env.OMP_INSTALL_DIR ??
		(process.platform === "win32" ? path.join(os.homedir(), "AppData", "Local", "omp") : path.join(os.homedir(), ".local", "bin"));
	const src = path.join(ASSET_ROOT, "dist", distArtifactName());
	await installTo(src, installDir);
}

/** 安装到指定目录（可注入 tmp 模拟，不碰真安装位）。产物名跟随平台：omp.exe / omp。 */
export async function installTo(src: string, installDir: string): Promise<void> {
	const destName = path.basename(src).endsWith(".exe") ? "omp.exe" : "omp";
	const dest = path.join(installDir, destName);
	if (!fs.existsSync(src)) fail(`未找到待安装产物：${src}（请先 build）`);
	fs.mkdirSync(installDir, { recursive: true });
	if (fs.existsSync(dest)) {
		const bakPattern = new RegExp(`^${destName.replaceAll(".", "\\.")}\\..*\\.bak$`);
		for (const old of fs.readdirSync(installDir)) {
			if (bakPattern.test(old)) {
				try {
					fs.rmSync(path.join(installDir, old), { force: true });
				} catch {
					// 仍有进程占用旧备份，忽略，下次安装再清
				}
			}
		}
		const bak = path.join(installDir, `${destName}.${Date.now()}.bak`);
		fs.renameSync(dest, bak);
		log(`旧版已让位：${bak}（运行中的会话继续用它，退出后可删）`);
	}
	atomicInstallFile(src, dest);
	try {
		fs.chmodSync(dest, 0o755);
	} catch {
		// 安装位不支持设权限位（如 FUSE）不阻断
	}
	log(`已安装：${dest}（重启 omp 后生效）`);
}

/** 二进制原子落盘：同目录临时文件 → rename，中断不留半截 exe。 */
export function atomicInstallFile(src: string, dest: string): void {
	const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
	try {
		fs.copyFileSync(src, tmp);
		fs.renameSync(tmp, dest);
	} catch (err) {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			// 清理失败不掩盖原始错误
		}
		throw err;
	}
}

/**
 * 把克隆好的临时目录原子换入 target：旧 target 改名保留（.bak-时间戳），
 * 迁移旧仓的 worktree 登记并双向 repair，保住 tmp 工作树可用。
 * rename 失败即回滚旧目录；worktree repair 失败仅告警不阻断（浅克隆可能缺旧对象）。
 */
export function swapClonedTarget(staging: string, target: string): void {
	const hadOld = fs.existsSync(target);
	const backup = `${target}.bak-${Date.now()}`;
	if (hadOld) fs.renameSync(target, backup);
	try {
		fs.renameSync(staging, target);
	} catch (err) {
		if (hadOld) fs.renameSync(backup, target);
		throw err;
	}
	if (hadOld && fs.existsSync(path.join(backup, ".git", "worktrees"))) {
		const names = fs.readdirSync(path.join(backup, ".git", "worktrees"));
		if (names.length > 0) {
			fs.cpSync(path.join(backup, ".git", "worktrees"), path.join(target, ".git", "worktrees"), { recursive: true });
			const repairNew = Bun.spawnSync(["git", "-C", target, "worktree", "repair"], { stdout: "pipe", stderr: "pipe" });
			for (const name of names) {
				const gitdirFile = path.join(backup, ".git", "worktrees", name, "gitdir");
				if (!fs.existsSync(gitdirFile)) continue;
				const wtDir = path.dirname(fs.readFileSync(gitdirFile, "utf8").trim());
				if (fs.existsSync(wtDir)) {
					Bun.spawnSync(["git", "-C", wtDir, "worktree", "repair"], { stdout: "pipe", stderr: "pipe" });
				}
			}
			// 浅克隆可能缺 worktree HEAD 指向的旧仓本地对象：从备份仓补拉，保住工作树可用
			for (const name of names) {
				const headFile = path.join(target, ".git", "worktrees", name, "HEAD");
				if (!fs.existsSync(headFile)) continue;
				const sha = fs.readFileSync(headFile, "utf8").trim();
				if (!/^[0-9a-f]{40}$/.test(sha)) continue;
				if (Bun.spawnSync(["git", "-C", target, "cat-file", "-e", sha], { stdout: "pipe", stderr: "pipe" }).exitCode === 0) continue;
				let fetched = Bun.spawnSync(["git", "-C", target, "fetch", "--no-tags", backup, sha], { stdout: "pipe", stderr: "pipe" });
				if (fetched.exitCode !== 0) {
					fetched = Bun.spawnSync(["git", "-C", target, "fetch", "--no-tags", backup, "HEAD"], { stdout: "pipe", stderr: "pipe" });
				}
				if (Bun.spawnSync(["git", "-C", target, "cat-file", "-e", sha], { stdout: "pipe", stderr: "pipe" }).exitCode !== 0) {
					log(`警告：worktree ${name} 的 HEAD 对象 ${sha.slice(0, 9)} 无法从旧仓补回，旧仓保留在 ${backup}，可手工处理`);
				}
			}
			if (repairNew.exitCode !== 0) {
				log(`警告：worktree 登记修复未完全成功（浅克隆可能缺旧对象），旧仓保留在 ${backup}，可手工 git worktree repair`);
			}
		}
	}
}

/**
 * 基线推进：队列未归零不推进（下轮重跑仍覆盖整段翻译面，不会静默漏译）；
 * 归零且后续流程成功才写标记，随后向同目录 adapt-history.jsonl 追加一行 {at,from,to,translated}
 * （追加失败原样抛出，静默丢历史违背落盘目的）。markerFile 可注入 tmp 模拟，历史文件跟随其目录。
 */
export async function advanceBaseline(
	queue: number,
	head: string,
	tail: () => Promise<void>,
	markerFile: string = MARKER_FILE,
	translated = 0,
): Promise<void> {
	if (queue > 0) {
		log(`\n还有 ${queue} 条新文案未翻译，已停下等待翻译：`);
		log("  1. 在 Claude 会话中阅读 artifacts/new-strings.json（含原文与文件上下文）");
		log("  2. 把译文按 {\"英文\": \"中文\"} 写入 dict/translations.json（勿翻 CSS 类名/色值/品牌名/复数拼接参数）");
		log("  3. 重跑 bun run.ts adapt 自动合并并继续应用→校验→测试→构建");
		return;
	}
	log("新文案已全部入典，继续适配。");
	await tail();
	const from = readMarker(markerFile);
	writeAtomicSync(markerFile, `${head}\n`);
	fs.appendFileSync(
		path.join(path.dirname(markerFile), "adapt-history.jsonl"),
		`${JSON.stringify({ at: new Date().toISOString(), from, to: head, translated })}\n`,
	);
}

function usage(): void {
	log(`omp-zh 总入口（项目根：${ASSET_ROOT}）

用法：
  bun run.ts prepare [--repo owner/name] [--ref main] [--depth 1] [--force] [--proxy url]
                                                                           在 zh-cn/target 仅拉取 main 主分支（--single-branch --depth 1、代理 127.0.0.1:10808）；
                                                                           已有源码则增量 fetch，自动加深历史并打印变更审查报告，不推进同步基线
  bun run.ts diff [--ref main]                                              按上次同步标记复查变更报告（提交清单 + 翻译面变更文件）
  bun run.ts extract [--scope a.ts,b.ts]                                   提取候选 → artifacts/candidates.json
  bun run.ts translate [--merge <file>] [--since <ref>]                     待翻队列 / 回填词典 / 提交区间新增文案差分队列
  bun run.ts apply [--scope ...] [--no-fmt]                                应用词典到 target 源码与测试断言
  bun run.ts verify [--strict] [--base <ref>] [--scope ...]                残留扫描 + 占位符守恒
  bun run.ts auto [--strict] [--no-build] [--no-fmt] [--desktop]           全自动：同步源码 → extract → translate → apply → verify → test → build
  bun run.ts adapt [--strict] [--no-build] [--no-fmt] [--desktop]        适配：同步+审查报告 → 差分新文案队列（未翻完即停）→ 应用 → 校验 → 测试 → 构建+安装（默认装到本机运行位，--desktop 改为复制到桌面）
  bun run.ts install                                                       热换安装 dist 产物（Windows：%LOCALAPPDATA%\omp\omp.exe；其余平台：~/.local/bin/omp，运行中先改名旧文件）
  bun run.ts patch                                                          给 target 打设置分组中文显示补丁（幂等）
  bun run.ts all                                                           extract → apply → verify
  bun run.ts test                                                          流水线单测
  bun run.ts build [--desktop]                                             构建本机平台可执行文件 → zh-cn/dist/omp-zh[.exe]（CROSS_TARGET 可交叉编译，如 win32-x64）
  bun run.ts status                                                        查看目录/词典/配置状态`);
}

async function main(): Promise<void> {
	const [cmd, ...rest] = process.argv.slice(2);
	switch (cmd) {
		case "prepare":
			await prepare(rest);
			log("\n单独 prepare 不推进同步基线（artifacts/last-sync.txt）：要差分新文案并继续适配，请运行 bun run.ts adapt");
			return;
		case "diff":
			await diffReport(rest);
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
		case "adapt":
			await adapt(rest);
			return;
		case "test":
			ensureTarget();
			process.exit(await runTests(rest));
		case "build":
			await build(rest);
			return;
		case "install":
			await install();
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
			fail(`未知命令：${cmd}\n\n`, 2);
	}
}

if (import.meta.main) await main();
