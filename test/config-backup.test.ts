/**
 * omp-config-backup 还原黑盒：--keep-models 跳过模型/供应商文件 + config.yml 键级保留；跨机元数据守卫。
 * fixture 落临时目录（独立 home + 备份目录），用后即删；不触碰真实 ~/.omp 与 backups/。
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const SCRIPT = path.resolve(import.meta.dir, "../.claude/skills/omp-config-backup/backup.ts");

/** 造一个备份目录（files/ + manifest.json）与一个目标 home，返回路径。 */
function makeFixture(opts: { crossMachine?: boolean } = {}) {
	const root = mkdtempSync(path.join(os.tmpdir(), "omp-backup-test-"));
	const home = path.join(root, "home");
	const backup = path.join(root, "backup");
	const files = path.join(backup, "files");
	mkdirSync(path.join(files, "agent", "cache"), { recursive: true });
	mkdirSync(path.join(files, "plugins"), { recursive: true });
	mkdirSync(path.join(home, "agent", "cache"), { recursive: true });
	mkdirSync(path.join(home, "plugins"), { recursive: true });

	// 备份 config.yml：modelRoles 指向旧供应商，theme 是新值
	writeFileSync(
		path.join(files, "agent/config.yml"),
		[
			"# header",
			"modelRoles:",
			"  default: cc-switch-old/glm:high",
			"  smol: cc-switch-old/flash",
			"theme:",
			"  dark: dark-tokyo-night",
			"providers:",
			"  cacheRetention: short",
			"cycleOrder:",
			"  - slow",
			"spelling:",
			"  autocomplete: oldmodel",
			"update:",
			"  auto: false",
			"",
		].join("\n"),
	);
	writeFileSync(path.join(files, "agent/models.yml"), "providers:\n  old:\n    apiKey: sk_old\n");
	writeFileSync(path.join(files, "agent/models.db"), "OLDDB");
	writeFileSync(path.join(files, "agent/cache/models-catalog.bin"), "OLDCATALOG");
	writeFileSync(path.join(files, "marketplaces.json"), '{"catalogPath":"C:\\\\Users\\\\Administrator\\\\x"}');
	writeFileSync(path.join(files, "plugins/installed_plugins.json"), '{"plugins":{}}');
	writeFileSync(path.join(files, "plugins/omp-plugins.lock.json"), '{"plugins":{"devflow":{"version":"0.49.18"}}}');

	// 目标 home 现值：modelRoles 指向当前供应商，theme 是旧值
	writeFileSync(
		path.join(home, "agent/config.yml"),
		[
			"modelRoles:",
			"  default: bailian/qwen4-max:high",
			"  smol: bailian/qwen3.8-flash",
			"theme:",
			"  dark: dark-terminal",
			"providers:",
			"  cacheRetention: long",
			"cycleOrder:",
			"  - smol",
			"  - slow",
			"spelling:",
			"  autocomplete: smollm",
			"update:",
			"  auto: true",
			"",
		].join("\n"),
	);
	writeFileSync(path.join(home, "agent/models.yml"), "providers:\n  bailian:\n    apiKey: sk_current\n");
	writeFileSync(path.join(home, "agent/models.db"), "CURRENTDB");
	writeFileSync(path.join(home, "agent/cache/models-catalog.bin"), "CURRENTCATALOG");
	writeFileSync(path.join(home, "marketplaces.json"), '{"catalogPath":"CURRENT"}');
	writeFileSync(path.join(home, "plugins/installed_plugins.json"), '{"plugins":{"devflow@x":[]}}');
	writeFileSync(path.join(home, "plugins/omp-plugins.lock.json"), '{"plugins":{"devflow":{"version":"0.49.20"}}}');

	const manifestHome = opts.crossMachine ? "C:\\Users\\Administrator\\.omp" : home;
	writeFileSync(
		path.join(backup, "manifest.json"),
		JSON.stringify({
			schemaVersion: 1,
			tool: "omp-config-backup",
			createdAt: new Date().toISOString(),
			name: "test",
			ompHome: manifestHome,
			categories: ["config", "models"],
			maxFileMb: 95,
			sources: [],
			requiresDownload: [{ path: "agent/cache/tiny-models", kind: "dir", size: 1, modelHint: "smollm" }],
			redactedFiles: [],
			fileCount: 7,
			totalBytes: 1,
			notes: [],
		}),
	);
	return { root, home, backup };
}
describe("restore 默认保留模型/供应商", () => {
	test("跳过模型/供应商文件，config.yml 键级保留，其余取备份", async () => {
		const { root, home, backup } = makeFixture();
		try {
			const p = Bun.spawn([process.execPath, SCRIPT, "restore", backup, "--yes", "--home", home, "--no-download"], { stdout: "pipe", stderr: "pipe" });
			expect(await p.exited).toBe(0);
			const text = await new Response(p.stdout).text();
			expect(text).toContain("保留模型/供应商配置");
			expect(text).toContain("config.yml 保留模型/供应商键");

			// 模型/供应商文件未被覆盖
			expect(readFileSync(path.join(home, "agent/models.yml"), "utf8")).toContain("sk_current");
			expect(readFileSync(path.join(home, "agent/models.db"), "utf8")).toBe("CURRENTDB");
			expect(readFileSync(path.join(home, "agent/cache/models-catalog.bin"), "utf8")).toBe("CURRENTCATALOG");

			// config.yml：模型键保留现值，theme/update 取备份
			const cfg = readFileSync(path.join(home, "agent/config.yml"), "utf8");
			const parsed = Bun.YAML.parse(cfg) as Record<string, any>;
			expect(parsed.modelRoles.default).toBe("bailian/qwen4-max:high");
			expect(parsed.modelRoles.smol).toBe("bailian/qwen3.8-flash");
			expect(parsed.providers.cacheRetention).toBe("long");
			expect(parsed.cycleOrder).toEqual(["smol", "slow"]);
			expect(parsed.spelling.autocomplete).toBe("smollm");
			expect(parsed.theme.dark).toBe("dark-tokyo-night"); // 备份值
			expect(parsed.update.auto).toBe(false); // 备份值
			expect(cfg).not.toContain("cc-switch");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("备份无 cycleOrder、目标有：追加目标块不丢键", async () => {
		const { root, home, backup } = makeFixture();
		try {
			// 从备份 config.yml 删掉 cycleOrder 块（模拟旧备份不含该键）
			const cfgPath = path.join(backup, "files/agent/config.yml");
			const stripped = readFileSync(cfgPath, "utf8")
				.split("\n")
				.filter((line, i, arr) => !(line === "cycleOrder:" || (arr[i - 1] === "cycleOrder:" && line.startsWith("  -"))))
				.join("\n");
			writeFileSync(cfgPath, stripped);
			expect(stripped).not.toContain("cycleOrder");

			const p = Bun.spawn([process.execPath, SCRIPT, "restore", backup, "--yes", "--home", home, "--no-download"], { stdout: "pipe", stderr: "pipe" });
			expect(await p.exited).toBe(0);
			const text = await new Response(p.stdout).text();
			expect(text).toContain("cycleOrder"); // kept 列表须含追加键

			const parsed = Bun.YAML.parse(readFileSync(path.join(home, "agent/config.yml"), "utf8")) as Record<string, any>;
			expect(parsed.cycleOrder).toEqual(["smol", "slow"]); // 目标现值未被丢弃
			expect(parsed.modelRoles.default).toBe("bailian/qwen4-max:high");
			expect(parsed.theme.dark).toBe("dark-tokyo-night");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("dry-run 不写盘且列出保留/跳过清单", async () => {
		const { root, home, backup } = makeFixture();
		try {
			const before = readFileSync(path.join(home, "agent/config.yml"), "utf8");
			const p = Bun.spawn([process.execPath, SCRIPT, "restore", backup, "--dry-run", "--home", home], { stdout: "pipe", stderr: "pipe" });
			expect(await p.exited).toBe(0);
			const text = await new Response(p.stdout).text();
			expect(text).toContain("[dry-run] 保留模型/供应商，跳过");
			expect(text).toContain("[dry-run] config.yml 保留键");
			expect(readFileSync(path.join(home, "agent/config.yml"), "utf8")).toBe(before);
			expect(readFileSync(path.join(home, "agent/models.db"), "utf8")).toBe("CURRENTDB");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("--include-models 时整覆盖模型/供应商（回归对照）", async () => {
		const { root, home, backup } = makeFixture();
		try {
			const p = Bun.spawn([process.execPath, SCRIPT, "restore", backup, "--yes", "--include-models", "--home", home, "--no-download"], { stdout: "pipe", stderr: "pipe" });
			expect(await p.exited).toBe(0);
			expect(readFileSync(path.join(home, "agent/models.db"), "utf8")).toBe("OLDDB");
			const cfg = Bun.YAML.parse(readFileSync(path.join(home, "agent/config.yml"), "utf8")) as Record<string, any>;
			expect(cfg.modelRoles.default).toBe("cc-switch-old/glm:high");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);
});

describe("restore 跨机元数据守卫", () => {
	test("跨机默认跳过 marketplaces，--force-meta 才覆盖；plugins 永不还原", async () => {
		const { root, home, backup } = makeFixture({ crossMachine: true });
		try {
			const p = Bun.spawn([process.execPath, SCRIPT, "restore", backup, "--yes", "--home", home, "--no-download"], { stdout: "pipe", stderr: "pipe" });
			expect(await p.exited).toBe(0);
			expect(await new Response(p.stdout).text()).toContain("跨机元数据跳过");
			expect(readFileSync(path.join(home, "marketplaces.json"), "utf8")).toContain("CURRENT");
			// plugins 属安装资产，无论是否跨机都不还原
			expect(readFileSync(path.join(home, "plugins/omp-plugins.lock.json"), "utf8")).toContain("0.49.20");

			const f = Bun.spawn([process.execPath, SCRIPT, "restore", backup, "--yes", "--force-meta", "--home", home, "--no-download"], { stdout: "pipe", stderr: "pipe" });
			expect(await f.exited).toBe(0);
			expect(readFileSync(path.join(home, "marketplaces.json"), "utf8")).toContain("Administrator");
			expect(readFileSync(path.join(home, "plugins/omp-plugins.lock.json"), "utf8")).toContain("0.49.20");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("同机不触发守卫，marketplaces 正常还原；plugins 仍不还原", async () => {
		const { root, home, backup } = makeFixture({ crossMachine: false });
		try {
			const p = Bun.spawn([process.execPath, SCRIPT, "restore", backup, "--yes", "--home", home, "--no-download"], { stdout: "pipe", stderr: "pipe" });
			expect(await p.exited).toBe(0);
			expect(await new Response(p.stdout).text()).not.toContain("跨机元数据跳过");
			expect(readFileSync(path.join(home, "marketplaces.json"), "utf8")).toContain("Administrator");
			expect(readFileSync(path.join(home, "plugins/omp-plugins.lock.json"), "utf8")).toContain("0.49.20");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);
});

describe("backup 默认排除模型/供应商", () => {
	test("默认不收 models.yml/db/catalog；--include-models 才纳入", async () => {
		const { root, home } = makeFixture();
		const backupRoot = path.join(root, "backups-out");
		mkdirSync(backupRoot, { recursive: true });
		try {
			const env = { ...process.env, OMP_BACKUP_ROOT: backupRoot };
			const def = Bun.spawn([process.execPath, SCRIPT, "backup", "--name", "def", "--home", home], { env, stdout: "pipe", stderr: "pipe" });
			expect(await def.exited).toBe(0);
			const defDir = path.join(backupRoot, readdirSync(backupRoot).find(n => n.endsWith("-def"))!);
			expect(existsSync(path.join(defDir, "files/agent/config.yml"))).toBe(true);
			expect(existsSync(path.join(defDir, "files/agent/models.yml"))).toBe(false);
			expect(existsSync(path.join(defDir, "files/agent/models.db"))).toBe(false);
			expect(existsSync(path.join(defDir, "files/agent/cache/models-catalog.bin"))).toBe(false);
			// 默认备份的 config.yml 不含模型/供应商键，但保留界面键
			const defCfg = readFileSync(path.join(defDir, "files/agent/config.yml"), "utf8");
			expect(defCfg).not.toContain("modelRoles");
			expect(defCfg).not.toContain("providers:");
			expect(defCfg).not.toContain("cycleOrder");
			expect(defCfg).not.toContain("spelling:");
			expect(defCfg).toContain("theme:");

			const inc = Bun.spawn([process.execPath, SCRIPT, "backup", "--name", "inc", "--home", home, "--include-models"], { env, stdout: "pipe", stderr: "pipe" });
			expect(await inc.exited).toBe(0);
			const incDir = path.join(backupRoot, readdirSync(backupRoot).find(n => n.endsWith("-inc"))!);
			expect(existsSync(path.join(incDir, "files/agent/models.yml"))).toBe(true);
			expect(existsSync(path.join(incDir, "files/agent/models.db"))).toBe(true);
			// --include-models 备份的 config.yml 保留模型键
			const incCfg = readFileSync(path.join(incDir, "files/agent/config.yml"), "utf8");
			expect(incCfg).toContain("modelRoles");
			expect(incCfg).toContain("cycleOrder");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);
});
