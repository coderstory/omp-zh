#!/usr/bin/env bun
/**
 * omp 全局配置备份 / 还原工具（只操作全局 ~/.omp，不碰项目级 .omp）。
 *
 * 用法：
 *   bun backup.ts backup  [--name <label>] [--include-models] [--home <omp-home>] [--max-file-mb <n>]
 *   bun backup.ts restore <备份名|备份目录> [--yes] [--dry-run] [--include-models] [--force-meta] [--no-secrets] [--no-download] [--omp-bin <path>] [--home <omp-home>]
 *     默认不备份/不还原模型与供应商配置（models.yml/db/catalog/tiny-models，config.yml 的 modelRoles/providers/cycleOrder/spelling 键级保留）
 *     --include-models：显式纳入模型/供应商配置（备份收集 + 还原覆盖）
 *     --force-meta：跨机还原时仍覆盖 marketplaces.json / plugins 元数据（默认跳过）
 *   bun backup.ts list
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const SKILL_DIR = import.meta.dir;
const REPO_ROOT = path.resolve(SKILL_DIR, "../../..");
const BACKUP_ROOT = process.env.OMP_BACKUP_ROOT ? path.resolve(process.env.OMP_BACKUP_ROOT) : path.join(REPO_ROOT, "backups");
const PLACEHOLDER = "__OMP_BACKUP_REDACTED__";
const DEFAULT_MAX_FILE_MB = 95;

/** 全局配置面（相对 omp 根，默认 ~/.omp）。项目级 <cwd>/.omp 永不在内。模型/供应商配置默认不备份不还原（--include-models 才纳入）。 */
const CONFIG_FILES = [
	"agent/config.yml",
	"agent/config.yaml",
	"agent/settings.json",
	"agent/keybindings.yml",
	"agent/keybindings.yaml",
	"agent/SYSTEM.md",
	"agent/SYSTEM_TEMPLATE.md",
	"agent/.env",
	".env",
	"marketplaces.json",
];
const CONFIG_DIRS = ["agent/agents", "agent/commands", "agent/rules", "agent/prompts"];
/** omp 安装的技能/插件（含插件缓存资产）：由 omp/插件市场重新安装，默认不备份不还原。 */
const INSTALLED_DIRS = ["agent/skills", "plugins"];
/** 模型/供应商配置与已下载模型：默认整面排除，仅 --include-models 时备份/还原。模型权重目录不复制，改由还原时 omp 重新下载。 */
const MODEL_FILES = [
	"agent/models.yml",
	"agent/models.yaml",
	"agent/models.json",
	"agent/models.db",
	"agent/models.db-wal",
	"agent/models.db-shm",
	"agent/cache/models-catalog.bin",
];
const MODEL_DIRS: string[] = [];
/** 整目录不备份的已下载模型：含 .omp-ready 等就绪标记，整目录重下才安全。 */
const DOWNLOAD_ON_RESTORE_DIRS = ["agent/cache/tiny-models"];

/** 默认（或显式 --keep-models）还原时整文件跳过的模型/供应商配置（含 SQLite 与目录缓存）。 */
const KEEP_MODEL_FILES = MODEL_FILES;
const KEEP_MODEL_DIRS = ["agent/cache/tiny-models"];
/** --keep-models：config.yml 内嵌的模型/供应商键，按顶层键整块保留目标现值（非密钥，mergeSanitized 不保护）。 */
const KEEP_MODEL_CONFIG_KEYS = ["modelRoles", "providers", "cycleOrder", "spelling"];
/** 跨机元数据：含绝对路径/插件版本，来源机器与目标不同时默认跳过（--force-meta 才覆盖）。 */
const CROSS_MACHINE_META_FILES = ["marketplaces.json", "plugins/installed_plugins.json", "plugins/omp-plugins.lock.json"];

const TEXT_EXTENSIONS: Record<string, true> = {
	".yml": true,
	".yaml": true,
	".json": true,
	".jsonc": true,
	".toml": true,
	".env": true,
	".ini": true,
	".conf": true,
	".properties": true,
};

const SENSITIVE_KEYS: Record<string, true> = {
	api_key: true,
	apikey: true,
	access_token: true,
	refresh_token: true,
	id_token: true,
	auth_token: true,
	token: true,
	secret: true,
	client_secret: true,
	password: true,
	passwd: true,
	credential: true,
	credentials: true,
	authorization: true,
	cookie: true,
	private_key: true,
	session_key: true,
	oauth_token: true,
};

function normalizeKey(raw: string): string {
	return raw
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.replace(/-/g, "_")
		.toLowerCase();
}

function isSensitiveKey(key: string): boolean {
	const normalized = normalizeKey(key);
	if (SENSITIVE_KEYS[normalized]) return true;
	return /(^|_)(api_?key|access_token|refresh_token|client_secret|private_key)($|_)/.test(normalized);
}

function isRedactableFile(rel: string): boolean {
	const base = path.posix.basename(rel).toLowerCase();
	if (base === ".env" || base.startsWith(".env.")) return true;
	return TEXT_EXTENSIONS[path.posix.extname(rel).toLowerCase()] === true;
}

interface RedactResult {
	text: string;
	redacted: boolean;
}

function redactCredentialUrls(line: string): { line: string; changed: boolean } {
	const next = line.replace(/(\bhttps?:\/\/)([^/\s:@]+):([^/\s@]+)@/g, `$1${PLACEHOLDER}@`);
	return { line: next, changed: next !== line };
}

function redactText(text: string, envStyle: boolean): RedactResult {
	let changed = false;
	const lines = text.split("\n").map(line => {
		if (envStyle) {
			const env = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)(.*)$/.exec(line);
			if (env) {
				const value = env[4]!.replace(/\r$/, "");
				if (value !== "" && !value.includes(PLACEHOLDER)) {
					changed = true;
					return `${env[1]}${env[2]}${env[3]}${PLACEHOLDER}${line.endsWith("\r") ? "\r" : ""}`;
				}
				return line;
			}
		}
		const colon = /^(\s*(?:-\s+)?)(["']?)([A-Za-z0-9_.-]+)\2(\s*:\s*)(.*)$/.exec(line);
		if (colon) {
			const [, lead, quote, key, sep, rest] = colon;
			if (isSensitiveKey(key!)) {
				const token = /^("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^#,\s]+)(.*)$/.exec(rest!);
				if (token) {
					const value = token[1]!.replace(/^["']|["']$/g, "").trim();
					const skip =
						value === "" ||
						value.includes(PLACEHOLDER) ||
						/^(true|false|null|~|-?\d+(\.\d+)?)$/i.test(value) ||
						value.startsWith("[") ||
						value.startsWith("{");
					if (!skip) {
						changed = true;
						return `${lead}${quote}${key}${quote}${sep}"${PLACEHOLDER}"${token[2] ?? ""}`;
					}
				}
			}
		}
		const url = redactCredentialUrls(line);
		if (url.changed) {
			changed = true;
			return url.line;
		}
		return line;
	});
	return { text: lines.join("\n"), redacted: changed };
}

/** 按缩进栈算每行的完整键路径（YAML/JSON：providers.<id>.apiKey；.env：变量名）。 */
function computeLinePaths(lines: string[], envStyle: boolean): Array<string | null> {
	if (envStyle) {
		return lines.map(line => {
			const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
			return m ? `env:${m[1]}` : null;
		});
	}
	const stack: Array<{ indent: number; key: string }> = [];
	return lines.map(line => {
		const m = /^(\s*)(?:-\s+)?["']?([A-Za-z0-9_.-]+)["']?\s*:/.exec(line);
		if (!m) return null;
		const indent = m[1]!.replace(/\t/g, "  ").length;
		while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) stack.pop();
		stack.push({ indent, key: m[2]! });
		return stack.map(entry => entry.key).join(".");
	});
}

function lineHasSecretValue(line: string, envStyle: boolean): boolean {
	const body = envStyle ? line.slice(line.indexOf("=") + 1) : line.slice(line.indexOf(":") + 1);
	const value = body
		.replace(/\r$/, "")
		.replace(/#.*$/, "")
		.trim()
		.replace(/^["']|["']$/g, "");
	return value !== "" && !/^(null|~)$/i.test(value) && !value.includes(PLACEHOLDER);
}

/** 把脱敏文件写回原路径时，按完整键路径保留目标文件已存在的真实密钥行（不拿掩码覆盖，也不串到同名键）。 */
function mergeSanitized(
	sanitized: string,
	existing: string | null,
	envStyle: boolean,
): { text: string; remaining: number; preserved: number } {
	if (!existing) {
		return { text: sanitized, remaining: sanitized.split(PLACEHOLDER).length - 1, preserved: 0 };
	}
	const safeLines = sanitized.split("\n");
	const safePaths = computeLinePaths(safeLines, envStyle);
	const oldLines = existing.split("\n");
	const oldPaths = computeLinePaths(oldLines, envStyle);
	const oldByPath = new Map<string, string[]>();
	oldPaths.forEach((keyPath, index) => {
		if (!keyPath) return;
		const list = oldByPath.get(keyPath) ?? [];
		list.push(oldLines[index]!);
		oldByPath.set(keyPath, list);
	});
	const occurrence = new Map<string, number>();
	let preserved = 0;
	const merged = safeLines.map((line, index) => {
		const keyPath = safePaths[index];
		if (!keyPath) return line;
		const occ = occurrence.get(keyPath) ?? 0;
		occurrence.set(keyPath, occ + 1);
		if (!line.includes(PLACEHOLDER)) return line;
		const candidate = oldByPath.get(keyPath)?.[occ];
		if (candidate !== undefined && lineHasSecretValue(candidate, envStyle)) {
			preserved++;
			return candidate;
		}
		return line;
	});
	const text = merged.join("\n");
	return { text, remaining: text.split(PLACEHOLDER).length - 1, preserved };
}

/** 把 YAML 文本按顶层键切成块（含前导注释/空行归属下一键）。返回 [{key, text}]，key=null 为文件头。 */
function splitTopLevelBlocks(text: string): Array<{ key: string | null; text: string }> {
	const lines = text.split("\n");
	const paths = computeLinePaths(lines, false);
	const blocks: Array<{ key: string | null; text: string }> = [];
	let cur: { key: string | null; start: number } = { key: null, start: 0 };
	const flush = (end: number) => {
		if (end > cur.start) blocks.push({ key: cur.key, text: lines.slice(cur.start, end).join("\n") });
	};
	for (let i = 0; i < lines.length; i++) {
		const p = paths[i];
		const top = p ? p.split(".")[0]! : null;
		// 顶层键行（路径无 '.'）开启新块；缩进行/注释/空行归属当前块
		if (p && !p.includes(".") && top !== cur.key) {
			flush(i);
			cur = { key: top, start: i };
		}
	}
	flush(lines.length);
	return blocks;
}

/** config.yml 键级保留合并：KEEP_MODEL_CONFIG_KEYS 用目标现值整块替换；备份缺该键时追加目标块（不丢键）；其余取备份。 */
function mergeKeepModelConfig(backupText: string, existingText: string | null): { text: string; kept: string[] } {
	if (!existingText) return { text: backupText, kept: [] };
	const oldBlocks = splitTopLevelBlocks(existingText);
	const oldByKey = new Map<string, string>();
	for (const b of oldBlocks) if (b.key) oldByKey.set(b.key, b.text);
	const kept: string[] = [];
	const backupBlocks = splitTopLevelBlocks(backupText);
	const backupKeys = new Set(backupBlocks.map(b => b.key).filter((k): k is string => k !== null));
	const out = backupBlocks.map(b => {
		if (b.key && KEEP_MODEL_CONFIG_KEYS.includes(b.key) && oldByKey.has(b.key)) {
			kept.push(b.key);
			return oldByKey.get(b.key)!;
		}
		return b.text;
	});
	// 备份没有、但目标有的保留键：追加目标块，避免整覆盖时静默丢失
	for (const key of KEEP_MODEL_CONFIG_KEYS) {
		if (!backupKeys.has(key) && oldByKey.has(key)) {
			kept.push(key);
			out.push(oldByKey.get(key)!);
		}
	}
	return { text: out.join("\n"), kept };
}

/** 备份侧默认剔除 config.yml 的模型/供应商顶层键（--include-models 时不剔除）。 */
function stripModelConfigKeys(text: string): { text: string; stripped: string[] } {
	const stripped: string[] = [];
	const out = splitTopLevelBlocks(text)
		.filter(b => {
			if (b.key && KEEP_MODEL_CONFIG_KEYS.includes(b.key)) {
				stripped.push(b.key);
				return false;
			}
			return true;
		})
		.map(b => b.text);
	return { text: out.join("\n"), stripped };
}

function isKeepModelFile(rel: string): boolean {
	if (KEEP_MODEL_FILES.includes(rel)) return true;
	return KEEP_MODEL_DIRS.some(dir => rel === dir || rel.startsWith(`${dir}/`));
}

/** 来源机器与目标 home 不同（盘符/用户名/路径）即视为跨机，元数据默认跳过。 */
function isCrossMachine(manifestHome: string | undefined, home: string): boolean {
	if (!manifestHome) return false;
	return path.resolve(manifestHome).toLowerCase() !== path.resolve(home).toLowerCase();
}

function modelHintFor(rel: string): string {
	if (/smollm/i.test(rel)) return "smollm";
	if (/liquidai|lfm2\.5-230m/i.test(rel)) return "lfm2.5-230m";
	return "all";
}

/** 扫描一个模型目录，统计体积并推断还原时需要下载的模型 hint。 */
function scanModelDir(absDir: string): { hints: string[]; files: number; size: number } {
	const hints: Record<string, true> = {};
	let files = 0;
	let size = 0;
	const walk = (dirAbs: string, rel: string) => {
		for (const dirent of fs.readdirSync(dirAbs, { withFileTypes: true })) {
			const childAbs = path.join(dirAbs, dirent.name);
			const childRel = path.posix.join(rel, dirent.name);
			if (dirent.isSymbolicLink()) continue;
			if (dirent.isDirectory()) {
				walk(childAbs, childRel);
			} else if (dirent.isFile()) {
				files++;
				size += fs.statSync(childAbs).size;
				hints[modelHintFor(childRel)] = true;
			}
		}
	};
	walk(absDir, "");
	if (Object.keys(hints).length === 0) hints.all = true;
	return { hints: Object.keys(hints), files, size };
}

interface FileEntry {
	path: string;
	category: "config" | "models";
	size: number;
	stored: "files" | "skipped-large" | "skipped-symlink";
	sha256?: string;
	redacted?: boolean;
	modelHint?: string;
}

interface SourceSummary {
	path: string;
	kind: "file" | "dir";
	files: number;
	bytes: number;
}

interface DownloadNeed {
	path: string;
	kind: "file" | "dir";
	size: number;
	modelHint: string;
}

interface Manifest {
	schemaVersion: 1;
	tool: "omp-config-backup";
	createdAt: string;
	name: string;
	ompHome: string;
	categories: string[];
	maxFileMb: number;
	sources: SourceSummary[];
	requiresDownload: DownloadNeed[];
	redactedFiles: string[];
	fileCount: number;
	totalBytes: number;
	notes: string[];
}

function walkDir(absDir: string, relDir: string, cb: (abs: string, rel: string) => void): number {
	let files = 0;
	for (const dirent of fs.readdirSync(absDir, { withFileTypes: true })) {
		const abs = path.join(absDir, dirent.name);
		const rel = path.posix.join(relDir, dirent.name);
		if (dirent.isSymbolicLink()) continue;
		if (dirent.isDirectory()) {
			files += walkDir(abs, rel, cb);
		} else if (dirent.isFile()) {
			cb(abs, rel);
			files++;
		}
	}
	return files;
}

function parseFlags(args: string[]): Record<string, string | boolean> {
	const flags: Record<string, string | boolean> = {};
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!arg.startsWith("--")) continue;
		const eq = arg.indexOf("=");
		if (eq >= 0) {
			flags[arg.slice(2, eq)] = arg.slice(eq + 1);
			continue;
		}
		const next = args[i + 1];
		if (arg === "--name" || arg === "--home" || arg === "--max-file-mb" || arg === "--omp-bin") {
			if (!next || next.startsWith("--")) fail(`${arg} 需要一个参数`, 2);
			flags[arg.slice(2)] = next;
			i++;
		} else {
			flags[arg.slice(2)] = true;
		}
	}
	return flags;
}

function fail(message: string, code = 1): never {
	console.error(`错误：${message}`);
	process.exit(code);
}

function timestampName(now = new Date()): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function resolveHome(flags: Record<string, string | boolean>): string {
	const value = typeof flags.home === "string" ? flags.home : (process.env.OMP_HOME ?? path.join(os.homedir(), ".omp"));
	return path.resolve(value);
}

function resolveMaxBytes(flags: Record<string, string | boolean>): number {
	const raw = typeof flags["max-file-mb"] === "string" ? Number(flags["max-file-mb"]) : DEFAULT_MAX_FILE_MB;
	if (!Number.isFinite(raw) || raw <= 0) fail("--max-file-mb 需要正数", 2);
	return Math.floor(raw * 1024 * 1024);
}

function backup(args: string[]): void {
	const flags = parseFlags(args);
	const home = resolveHome(flags);
	if (!fs.existsSync(home) || !fs.statSync(home).isDirectory()) fail(`未找到 omp 全局目录：${home}（可用 --home 指定）`);
	const maxBytes = resolveMaxBytes(flags);
	const includeModels = Boolean(flags["include-models"]);
	const name = `${timestampName()}${typeof flags.name === "string" ? `-${flags.name.replace(/[^A-Za-z0-9_.-]/g, "_")}` : ""}`;
	const backupDir = path.join(BACKUP_ROOT, name);
	if (fs.existsSync(backupDir)) fail(`备份目录已存在：${backupDir}`);
	const filesDir = path.join(backupDir, "files");
	fs.mkdirSync(filesDir, { recursive: true });

	const categories = includeModels ? ["config", "models"] : ["config"];
	const entries: FileEntry[] = [];
	const secrets: Record<string, string> = {};
	const sources: SourceSummary[] = [];
	const requiresDownload: DownloadNeed[] = [];
	let totalBytes = 0;
	let fileCount = 0;

	const processFile = (abs: string, rel: string, category: "config" | "models") => {
		const stat = fs.statSync(abs);
		const size = stat.size;
		if (size > maxBytes) {
			requiresDownload.push({ path: rel, kind: "file", size, modelHint: modelHintFor(rel) });
			entries.push({ path: rel, category, size, stored: "skipped-large", modelHint: modelHintFor(rel) });
			return;
		}
		let raw = fs.readFileSync(abs);
		const dest = path.join(filesDir, rel);
		fs.mkdirSync(path.dirname(dest), { recursive: true });
		// 默认备份剔除 config.yml 的模型/供应商键（--include-models 才保留）
		if (!includeModels && (rel === "agent/config.yml" || rel === "agent/config.yaml")) {
			raw = Buffer.from(stripModelConfigKeys(raw.toString("utf8")).text, "utf8");
		}
		let redacted = false;
		if (isRedactableFile(rel) && raw.length < 4 * 1024 * 1024) {
			const text = raw.toString("utf8");
			const base = path.posix.basename(rel).toLowerCase();
			const result = redactText(text, base === ".env" || base.startsWith(".env."));
			if (result.redacted) {
				redacted = true;
				secrets[rel] = text;
				fs.writeFileSync(dest, result.text, "utf8");
			} else {
				fs.writeFileSync(dest, raw);
			}
		} else {
			fs.writeFileSync(dest, raw);
		}
		entries.push({
			path: rel,
			category,
			size,
			stored: "files",
			sha256: crypto.createHash("sha256").update(raw).digest("hex"),
			redacted: redacted || undefined,
		});
		fileCount++;
		totalBytes += size;
	};

	const collect = (rel: string, category: "config" | "models") => {
		const abs = path.join(home, rel);
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(abs);
		} catch {
			return;
		}
		if (stat.isSymbolicLink()) {
			entries.push({ path: rel, category, size: 0, stored: "skipped-symlink" });
			return;
		}
		if (stat.isFile()) {
			processFile(abs, rel, category);
			sources.push({ path: rel, kind: "file", files: 1, bytes: stat.size });
			return;
		}
		if (!stat.isDirectory()) return;
		if (category === "models" && DOWNLOAD_ON_RESTORE_DIRS.includes(rel)) {
			const scan = scanModelDir(abs);
			for (const hint of scan.hints) requiresDownload.push({ path: rel, kind: "dir", size: scan.size, modelHint: hint });
			return;
		}
		let dirBytes = 0;
		let dirFiles = 0;
		const walk = (dirAbs: string, dirRel: string) => {
			for (const dirent of fs.readdirSync(dirAbs, { withFileTypes: true })) {
				const childAbs = path.join(dirAbs, dirent.name);
				const childRel = path.posix.join(dirRel, dirent.name);
				if (dirent.isSymbolicLink()) continue;
				if (dirent.isDirectory()) {
					walk(childAbs, childRel);
				} else if (dirent.isFile()) {
					const s = fs.statSync(childAbs);
					dirBytes += s.size;
					dirFiles++;
					processFile(childAbs, childRel, category);
				}
			}
		};
		walk(abs, rel);
		sources.push({ path: rel, kind: "dir", files: dirFiles, bytes: dirBytes });
	};

	for (const rel of CONFIG_FILES) collect(rel, "config");
	for (const rel of CONFIG_DIRS) collect(rel, "config");
	if (includeModels) {
		for (const rel of MODEL_FILES) collect(rel, "models");
		for (const rel of MODEL_DIRS) collect(rel, "models");
	}
	// tiny-models 权重永不复制，但无论是否 --include-models 都扫描写 requiresDownload，供还原时重新下载
	for (const rel of DOWNLOAD_ON_RESTORE_DIRS) {
		const abs = path.join(home, rel);
		if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
			const scan = scanModelDir(abs);
			for (const hint of scan.hints) requiresDownload.push({ path: rel, kind: "dir", size: scan.size, modelHint: hint });
		}
	}

	const manifest: Manifest = {
		schemaVersion: 1,
		tool: "omp-config-backup",
		createdAt: new Date().toISOString(),
		name,
		ompHome: home,
		categories,
		maxFileMb: Math.floor(maxBytes / 1024 / 1024),
		sources,
		requiresDownload,
		redactedFiles: Object.keys(secrets).map(rel => rel),
		fileCount,
		totalBytes,
		notes: [
			"仅包含全局 ~/.omp 配置与模型缓存；不含项目级 .omp、会话历史与登录凭据（agent.db / .env 之外的 auth-broker.token）。",
			"文本配置中的 apiKey/token/secret/password 等字段已脱敏为 " + PLACEHOLDER + "；原始值只存于本地 secrets.local.json（已 gitignore）。",
			"已下载模型目录（agent/cache/tiny-models）与超过 " + Math.floor(maxBytes / 1024 / 1024) + " MiB 的文件不复制，记录在 requiresDownload，还原时由 omp 重新下载。",
		],
	};
	if (Object.keys(secrets).length > 0) {
		fs.writeFileSync(path.join(backupDir, "secrets.local.json"), JSON.stringify(secrets, null, 2), "utf8");
	}
	fs.writeFileSync(path.join(backupDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
	console.log(`备份完成：${backupDir}`);
	console.log(`  文件 ${fileCount} 个（${(totalBytes / 1024 / 1024).toFixed(1)} MiB）；脱敏 ${manifest.redactedFiles.length} 个；待还原下载 ${requiresDownload.length} 项`);
	if (manifest.redactedFiles.length > 0) console.log(`  原始密钥已存本地 ${path.join(backupDir, "secrets.local.json")}（不提交 git）`);
	if (requiresDownload.length > 0) console.log(`  还原时下载：${requiresDownload.map(f => `${f.path} (${f.modelHint})`).join(", ")}`);
}

function findOmpBin(flags: Record<string, string | boolean>): string | null {
	const explicit = typeof flags["omp-bin"] === "string" ? flags["omp-bin"] : process.env.OMP_BIN;
	if (explicit && fs.existsSync(explicit)) return explicit;
	const found = Bun.which("omp");
	if (found) return found;
	const win = path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "omp", "omp.exe");
	if (fs.existsSync(win)) return win;
	const dist = path.join(REPO_ROOT, "dist", "omp-zh.exe");
	if (fs.existsSync(dist)) return dist;
	return null;
}

function downloadHints(needs: DownloadNeed[]): string[] {
	const hints = [...new Set(needs.map(need => need.modelHint))];
	return hints.includes("all") ? ["all"] : hints;
}

function runDownload(flags: Record<string, string | boolean>, hints: string[]): void {
	const unique = [...new Set(hints)];
	const omp = findOmpBin(flags);
	if (!omp) {
		console.warn(`未找到 omp 可执行文件；请手动运行：${unique.map(hint => `omp tiny-models download ${hint}`).join(" && ")}`);
		return;
	}
	for (const hint of unique) {
		const target = hint === "all" ? "all" : hint;
		console.log(`还原模型：${omp} tiny-models download ${target}`);
		const proc = Bun.spawnSync([omp, "tiny-models", "download", target], { stdout: "inherit", stderr: "inherit" });
		if (proc.exitCode !== 0) {
			console.warn(`模型下载失败（${hint}，退出码 ${proc.exitCode}）；可稍后手动重试：omp tiny-models download ${target}`);
		}
	}
}

function restore(args: string[]): void {
	const positional: string[] = [];
	const flagArgs: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg.startsWith("--")) {
			flagArgs.push(arg);
			if ((arg === "--home" || arg === "--omp-bin") && args[i + 1] && !args[i + 1]!.startsWith("--")) {
				flagArgs.push(args[++i]!);
			}
		} else {
			positional.push(arg);
		}
	}
	const flags = parseFlags(flagArgs);
	const target = positional[0];
	if (!target) fail("restore 需要 <备份名|备份目录>", 2);
	const backupDir = fs.existsSync(target) ? path.resolve(target) : path.join(BACKUP_ROOT, target);
	if (!fs.existsSync(backupDir) || !fs.statSync(backupDir).isDirectory()) fail(`备份不存在：${backupDir}`, 2);
	const manifestPath = path.join(backupDir, "manifest.json");
	const manifest: Manifest | null = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, "utf8")) : null;
	const filesDir = path.join(backupDir, "files");
	if (!fs.existsSync(filesDir)) fail(`备份缺少 files/ 目录：${backupDir}`);
	const home = resolveHome(flags);
	const dryRun = Boolean(flags["dry-run"]);
	const keepModels = !flags["include-models"];
	const forceMeta = Boolean(flags["force-meta"]);
	const crossMachine = isCrossMachine(manifest?.ompHome, home);
	if (!dryRun && !flags.yes) fail("还原会覆盖当前全局配置，请加 --yes 确认（或用 --dry-run 预演）", 2);

	let secrets: Record<string, string> = {};
	const secretsPath = path.join(backupDir, "secrets.local.json");
	if (!flags["no-secrets"] && fs.existsSync(secretsPath)) {
		secrets = JSON.parse(fs.readFileSync(secretsPath, "utf8"));
	}

	const files: string[] = [];
	walkDir(filesDir, "", (_abs, rel) => files.push(rel));
	files.sort();
	let written = 0;
	let preservedSecretLines = 0;
	let remainingPlaceholders = 0;
	const placeholderFiles: string[] = [];
	const skippedModel: string[] = [];
	const skippedMeta: string[] = [];
	const keptConfigKeys: string[] = [];

	for (const rel of files) {
		if (keepModels && isKeepModelFile(rel)) {
			skippedModel.push(rel);
			continue;
		}
		if (crossMachine && !forceMeta && CROSS_MACHINE_META_FILES.includes(rel)) {
			skippedMeta.push(rel);
			continue;
		}
		if (INSTALLED_DIRS.some(dir => rel === dir || rel.startsWith(`${dir}/`))) {
			continue; // 安装的技能/插件不还原（旧备份里若有也跳过）
		}
		const src = path.join(filesDir, rel);
		const dest = path.join(home, rel);
		const raw = fs.readFileSync(src);
		let content: Uint8Array | string = raw;
		let mergedNote = "";
		if (secrets[rel] !== undefined) {
			content = secrets[rel]!;
			mergedNote = "（使用本地 secrets.local.json 原始密钥）";
		} else if (isRedactableFile(rel) && raw.includes(PLACEHOLDER)) {
			const sanitized = raw.toString("utf8");
			const existing = fs.existsSync(dest) ? fs.readFileSync(dest, "utf8") : null;
			const base = path.posix.basename(rel).toLowerCase();
			const merged = mergeSanitized(sanitized, existing, base === ".env" || base.startsWith(".env."));
			content = merged.text;
			preservedSecretLines += merged.preserved;
			if (merged.remaining > 0) {
				remainingPlaceholders += merged.remaining;
				placeholderFiles.push(rel);
			}
		}
		if (keepModels && (rel === "agent/config.yml" || rel === "agent/config.yaml")) {
			const existing = fs.existsSync(dest) ? fs.readFileSync(dest, "utf8") : null;
			const merged = mergeKeepModelConfig(content.toString("utf8"), existing);
			content = merged.text;
			keptConfigKeys.push(...merged.kept);
			if (merged.kept.length) mergedNote += `（保留模型/供应商键：${merged.kept.join(", ")}）`;
		}
		if (dryRun) {
			console.log(`[dry-run] 写入 ${rel} → ${dest}${mergedNote}`);
			continue;
		}
		fs.mkdirSync(path.dirname(dest), { recursive: true });
		fs.writeFileSync(dest, content);
		written++;
	}

	const needs = manifest?.requiresDownload ?? [];
	if (dryRun) {
		const hints = downloadHints(needs);
		if (hints.length) console.log(`[dry-run] 将下载模型：${hints.join(", ")}`);
		if (skippedModel.length) console.log(`[dry-run] 保留模型/供应商，跳过：${skippedModel.join(", ")}`);
		if (keptConfigKeys.length) console.log(`[dry-run] config.yml 保留键：${[...new Set(keptConfigKeys)].join(", ")}`);
		if (skippedMeta.length) console.log(`[dry-run] 跨机元数据跳过：${skippedMeta.join(", ")}（--force-meta 可覆盖）`);
		return;
	}
	console.log(`还原完成：写入 ${written} 个文件 → ${home}`);
	if (skippedModel.length) console.log(`  保留模型/供应商配置，跳过 ${skippedModel.length} 个文件：${skippedModel.join(", ")}`);
	if (keptConfigKeys.length) console.log(`  config.yml 保留模型/供应商键：${[...new Set(keptConfigKeys)].join(", ")}`);
	if (skippedMeta.length) console.log(`  跨机元数据跳过 ${skippedMeta.length} 个（来源 ${manifest?.ompHome} ≠ 目标 ${home}）：${skippedMeta.join(", ")}；如需覆盖加 --force-meta`);
	if (preservedSecretLines > 0) console.log(`  保留目标中已有密钥值 ${preservedSecretLines} 处（未用掩码覆盖）`);
	if (remainingPlaceholders > 0) {
		console.warn(`  仍有 ${remainingPlaceholders} 处脱敏占位符（${PLACEHOLDER}）未填充，涉及：${[...new Set(placeholderFiles)].join(", ")}`);
		console.warn("  请在 omp 中补填对应 apiKey/token，或从备份来源机器复制 secrets.local.json 后重跑 restore --yes");
	}
	if (needs.length && !flags["no-download"]) {
		runDownload(flags, downloadHints(needs));
	}
}

function list(): void {
	if (!fs.existsSync(BACKUP_ROOT)) {
		console.log("暂无备份（backups/ 不存在）");
		return;
	}
	const dirs = fs
		.readdirSync(BACKUP_ROOT, { withFileTypes: true })
		.filter(d => d.isDirectory())
		.map(d => d.name)
		.sort();
	if (dirs.length === 0) {
		console.log("暂无备份");
		return;
	}
	for (const name of dirs) {
		const manifestPath = path.join(BACKUP_ROOT, name, "manifest.json");
		if (!fs.existsSync(manifestPath)) {
			console.log(`${name}  (缺少 manifest.json)`);
			continue;
		}
		const m: Manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
		console.log(
			`${name}  ${m.createdAt ?? ""}  ${m.fileCount} 文件 / ${(m.totalBytes / 1024 / 1024).toFixed(1)} MiB  ` +
				`分类[${(m.categories ?? []).join(",")}]  脱敏 ${m.redactedFiles?.length ?? 0}  待下载 ${m.requiresDownload?.length ?? 0}`,
		);
	}
}

function main(): void {
	const [cmd, ...rest] = process.argv.slice(2);
	if (cmd === "backup") return backup(rest);
	if (cmd === "restore") return restore(rest);
	if (cmd === "list") return list();
	console.error("用法：\n  bun backup.ts backup [--name <label>] [--include-models] [--home <omp-home>] [--max-file-mb <n>]\n  bun backup.ts restore <备份名|备份目录> [--yes] [--dry-run] [--include-models] [--force-meta] [--no-secrets] [--no-download] [--omp-bin <path>] [--home <omp-home>]\n  bun backup.ts list\n  默认不备份/不还原模型与供应商配置（models.yml/db/catalog、config.yml 的 modelRoles/providers/cycleOrder/spelling）；--include-models 才纳入。");
	process.exit(cmd ? 2 : 0);
}

if (import.meta.main) main();
