/**
 * readGitTexts 契约单测：顺序对齐、按 size 精确切片（内容含换行不错位）、缺失 undefined、git 失败抛错。
 * fixture 用临时 git 仓（不触碰真实 target），用后即删。
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readGitTexts } from "../scripts/lib/git";

const git = async (cwd: string, ...args: string[]): Promise<string> => {
	const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	const out = await new Response(proc.stdout).text();
	const err = await new Response(proc.stderr).text();
	if ((await proc.exited) !== 0) throw new Error(`git ${args.join(" ")} failed: ${err}`);
	return out.trim();
};

/** Windows：git 进程退出后杀毒/索引器可能短暂持有临时仓句柄；重试清理，仍锁则不挂测试（临时目录由 OS 清理，断言契约不受影响）。 */
const rmRepo = (dir: string): void => {
	for (let i = 0; i < 10; i++) {
		try {
			rmSync(dir, { recursive: true, force: true });
			return;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EBUSY") throw e;
			Bun.sleepSync(300);
		}
	}
};

describe("readGitTexts", () => {
	test("顺序对齐：含换行/空文件/缺失路径混合不错位", async () => {
		const repo = mkdtempSync(path.join(os.tmpdir(), "git-batch-"));
		try {
			await git(repo, "init", "-q");
			const multiline = "line one\nline two\n\nlast\n";
			writeFileSync(path.join(repo, "multi.txt"), multiline);
			writeFileSync(path.join(repo, "empty.txt"), "");
			writeFileSync(path.join(repo, "tail.txt"), "no trailing newline");
			await git(repo, "add", "-A");
			await git(
				repo,
				"-c", "user.name=t", "-c", "user.email=t@t",
				"commit", "-q", "-m", "fixture",
			);
			const head = await git(repo, "rev-parse", "HEAD");
			const texts = await readGitTexts(repo, [
				`${head}:multi.txt`,
				`${head}:missing.txt`,
				`${head}:empty.txt`,
				`${head}:missing.txt`,
				`${head}:tail.txt`,
			]);
			expect(texts).toEqual([multiline, undefined, "", undefined, "no trailing newline"]);
			expect(await readGitTexts(repo, [])).toEqual([]);
		} finally {
			rmRepo(repo);
		}
	});

	test("未知 ref 与缺失路径同为 missing（协议如此，调用方按缺失处理）", async () => {
		const repo = mkdtempSync(path.join(os.tmpdir(), "git-batch-"));
		try {
			await git(repo, "init", "-q");
			writeFileSync(path.join(repo, "a.txt"), "a");
			await git(repo, "add", "-A");
			await git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "fixture");
			const texts = await readGitTexts(repo, ["no-such-ref:a.txt", "HEAD:no-such-file.txt"]);
			expect(texts).toEqual([undefined, undefined]);
		} finally {
			rmRepo(repo);
		}
	});

	test("git 进程失败抛错，不静默成缺失", async () => {
		// 非仓库目录 + GIT_CEILING_DIRECTORIES 阻断向上找到本仓，cat-file 才会非零退出
		const dir = mkdtempSync(path.join(os.tmpdir(), "git-batch-norepo-"));
		try {
			const prev = process.env.GIT_CEILING_DIRECTORIES;
			process.env.GIT_CEILING_DIRECTORIES = path.dirname(dir);
			try {
				await expect(readGitTexts(dir, ["HEAD:a.txt"])).rejects.toThrow(/git cat-file --batch 失败/);
			} finally {
				if (prev === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
				else process.env.GIT_CEILING_DIRECTORIES = prev;
			}
		} finally {
			rmRepo(dir);
		}
	});
});