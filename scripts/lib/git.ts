/**
 * git — 批量读取指定 ref 下的 blob 文本（单进程 cat-file --batch）。
 * 逐文件 spawn git show 的进程开销巨大；批量查询按输入顺序返回，缺失条目为 undefined。
 */

/**
 * 批量读 git 对象文本；queries 形如 `<ref>:<path>`。返回与 queries 对齐的数组，缺失条目为 undefined。
 * git 进程失败（非仓库目录/仓库损坏/提前退出等非 0 退出）必须抛错，不得静默成缺失。
 * 协议固有：cat-file --batch 对「引用不存在」与「引用存在但文件缺失」同样按条回 missing 且进程退 0，
 * 二者在本函数内不可区分（test/git-batch.test.ts 钉住此行为）。调用方若以整批结果当基线
 * （如 verify 的占位符守恒），必须先自行校验引用存在（git rev-parse --verify <ref>^{commit}），
 * 否则引用手误会让基线整片为空、全部文件被误判成「新文件无基线」而漏检。
 */
export async function readGitTexts(root: string, queries: readonly string[]): Promise<(string | undefined)[]> {
	const out: (string | undefined)[] = new Array(queries.length).fill(undefined);
	if (queries.length === 0) return out;
	const proc = Bun.spawn({
		cmd: ["git", "cat-file", "--batch"],
		cwd: root,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	proc.stdin.write(queries.map(q => `${q}\n`).join(""));
	proc.stdin.end();
	const [bytes, code, stderr] = await Promise.all([
		new Response(proc.stdout).arrayBuffer().then(b => new Uint8Array(b)),
		proc.exited,
		new Response(proc.stderr).text(),
	]);
	if (code !== 0) throw new Error(`git cat-file --batch 失败（退出码 ${code}）：${stderr.trim()}`);
	const decoder = new TextDecoder();
	let offset = 0;
	for (let i = 0; i < queries.length; i++) {
		const nl = bytes.indexOf(10, offset);
		// 输出在预期条数前被截断（进程退 0 但流不完整）必须可辨，禁静默当成缺失
		if (nl < 0) throw new Error(`git cat-file --batch 输出截断：第 ${i + 1}/${queries.length} 条缺少响应头`);
		const header = decoder.decode(bytes.subarray(offset, nl));
		offset = nl + 1;
		if (header.endsWith(" missing")) continue;
		const parts = header.split(" ");
		const size = Number(parts[2]);
		if (parts[1] !== "blob" || !Number.isInteger(size) || size < 0)
			throw new Error(`git cat-file --batch 畸形响应头：${header}`);
		if (offset + size + 1 > bytes.length || bytes[offset + size] !== 10)
			throw new Error(`git cat-file --batch 输出截断：第 ${i + 1} 条 blob 内容不完整（声明 ${size} 字节）`);
		out[i] = decoder.decode(bytes.subarray(offset, offset + size));
		offset += size + 1;
	}
	return out;
}