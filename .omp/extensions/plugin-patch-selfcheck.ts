// debt#30 开工自检：插件市场自动更新会整目录替换 cache 并删旧树，落在 cache 上的
// devflow 门禁修复随之丢失且无提示。会话启动时跑 plugin-patches/replay.py --check，
// 发现未应用就自动重放并回报；锚点失配（上游改了结构）只告警不硬改。
// 自检自身失败一律放行（fail-open）——它是提醒器，不是门禁。
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const replay = join(repoRoot, "plugin-patches", "replay.py");

async function run(args: string[], cwd: string): Promise<{ code: number | null; out: string }> {
	try {
		const proc = Bun.spawn({ cmd: ["python", replay, ...args], cwd, stdout: "pipe", stderr: "pipe" });
		const { promise: timeout, resolve } = Promise.withResolvers<null>();
		const timer = setTimeout(() => { proc.kill(); resolve(null); }, 15_000);
		const [code, stdout, stderr] = await Promise.all([
			Promise.race([proc.exited, timeout]),
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		clearTimeout(timer);
		return { code, out: stdout + stderr };
	} catch {
		return { code: null, out: "" };
	}
}

export default function pluginPatchSelfCheck(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent?.kind === "sub") return; // 子会话不重复自检
		const cwd = ctx.cwd || process.cwd();
		if (!existsSync(replay)) return;
		try {
			const check = await run(["--check"], cwd);
			if (check.code === 0 && !check.out.includes("[WOULD]")) return; // 已就位，静默
			if (check.code !== 0) {
				await pi.sendMessage(
					{ customType: "plugin-patch-selfcheck", content: `devflow 补丁自检异常（不阻断会话）：\n${check.out.trim()}\n请人工核对 plugin-patches/devflow.json 后跑 python plugin-patches/replay.py`, display: false },
					{ triggerTurn: false, deliverAs: "nextTurn" },
				);
				return;
			}
			const fix = await run([], cwd);
			const text = fix.code === 0
				? `devflow 补丁自检：发现插件更新后修复丢失，已自动重放恢复。\n${fix.out.trim()}`
				: `devflow 补丁自检：修复丢失且自动重放失败（上游可能改了结构），请人工核对 plugin-patches/devflow.json。\n${fix.out.trim()}`;
			await pi.sendMessage(
				{ customType: "plugin-patch-selfcheck", content: text, display: false },
				{ triggerTurn: false, deliverAs: "nextTurn" },
			);
		} catch {
			// fail-open：python 缺失/超时等不阻断会话
		}
	});
}