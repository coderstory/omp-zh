/**
 * fsx — 文件遍历、受限并发批处理、原子写入。
 * 遍历用递归 readdir 保目录枚举序、再逐候选 statSync，与老实现同构；
 * 不用 withFileTypes——Dirent 的枚举与类型口径会改变候选顺序，破坏与老实现的等价。
 * 写入走临时文件 + rename，中断不会留下半截 JSON。
 */
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * 可扫描的源码/文案扩展名。jsx 是相对老实现过滤面的有意扩张（当前 scope 内暂无 jsx 文件）。
 * 符号链接行为与老实现一致：递归 readdir 不深入目录符号链接；文件符号链接被 statSync
 * 跟随、按目标文件计入（dirent.isFile() 不跟随，不能用）。
 */
export const SCANNABLE = /\.(ts|tsx|jsx|txt)$/;

/**
 * scope 条目 → 绝对文件列表；不存在/不可读条目返回空并告警。
 * 顺序即 extractScope 的候选顺序（它不再排序）：必须沿用 Node 递归 readdir 的
 * 目录枚举序（Windows 上大小写不敏感），改成深度优先或码点排序都会挪动候选位置。
 */
export function walkFiles(root: string, entry: string): string[] {
	const abs = path.join(root, entry);
	let st: fs.Stats;
	try {
		st = fs.statSync(abs);
	} catch {
		console.error(`walkFiles: 无法访问 ${entry}`);
		return [];
	}
	if (st.isFile()) return [abs];
	const out = fs
		.readdirSync(abs, { recursive: true, encoding: "utf8" })
		.map(f => path.join(abs, f))
		.filter(f => SCANNABLE.test(f) && fs.statSync(f).isFile());
	if (out.length === 0) console.error(`walkFiles: 未匹配到可扫描文件 ${entry}`);
	return out;
}

/** scope 内全部文件去重（文件条目与覆盖它的目录条目共存时不重复扫描），保持首次出现顺序。 */
export function walkScopeFiles(root: string, scope: string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const entry of scope) {
		for (const abs of walkFiles(root, entry)) {
			// Windows 大小写不敏感：去重键归一，避免同文件不同大小写路径被重复扫描；只改判定不改返回顺序
			const key = path.resolve(abs).toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(abs);
		}
	}
	return out;
}

/** 默认并发度：IO 密集但 CPU 也重（AST），取核数与 16 的较小值，最低 4。 */
export const DEFAULT_CONCURRENCY = Math.max(4, Math.min(16, navigator.hardwareConcurrency ?? 8));

/**
 * 受限并发 map：保持输入顺序输出，任一任务抛错即整体拒绝（已启动的任务照常结束）。
 * 用于批量读文件 + 解析，避免 8000 次串行 await 的事件循环空转。
 */
export async function mapLimit<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const out = new Array<R>(items.length);
	let next = 0;
	const workers = Math.max(1, Math.min(limit, items.length));
	let failed: unknown;
	let hasFailure = false;
	const worker = async (): Promise<void> => {
		while (!hasFailure) {
			const i = next++;
			if (i >= items.length) return;
			try {
				out[i] = await fn(items[i]!, i);
			} catch (err) {
				if (!hasFailure) {
					hasFailure = true;
					failed = err;
				}
				return;
			}
		}
	};
	await Promise.all(Array.from({ length: workers }, worker));
	if (hasFailure) throw failed;
	return out;
}

/** 原子写替换各步骤的可注入实现（单测可传入自构造对象记录调用，不依赖真实文件锁）。 */
export interface ReplaceOps {
	rename(tmp: string, file: string): void;
	copy(tmp: string, file: string): void;
	remove(tmp: string): void;
	sleep(ms: number): void;
}

const defaultReplaceOps: ReplaceOps = {
	rename: (tmp, file) => fs.renameSync(tmp, file),
	copy: (tmp, file) => fs.copyFileSync(tmp, file),
	remove: tmp => fs.rmSync(tmp, { force: true }),
	sleep: ms => Bun.sleepSync(ms),
};

/**
 * 改名替换目标文件：Windows 上目标被杀毒、索引或代理宿主的改动跟踪进程占用时，
 * rename 覆盖会报 EPERM/EBUSY。先按 50/100/200/400ms 退避重试最多 4 次；
 * 仍失败则直接拷贝内容并删除临时文件（放弃这一刻的原子性，但内容已完整写入）。
 */
export function renameReplacing(tmp: string, file: string, ops: ReplaceOps = defaultReplaceOps): void {
	const delays = [50, 100, 200, 400];
	for (let attempt = 0; ; attempt++) {
		try {
			ops.rename(tmp, file);
			return;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code !== "EPERM" && code !== "EBUSY") throw err;
			if (attempt >= delays.length) break;
			ops.sleep(delays[attempt]);
		}
	}
	ops.copy(tmp, file);
	ops.remove(tmp);
}

let tmpSeq = 0;
/** 原子写文本：同目录临时文件 → rename（同盘 rename 在 Windows/POSIX 均为原子替换）。 */
export async function writeAtomic(file: string, text: string): Promise<void> {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	// 临时名含进程内自增序号：只带 pid 时同进程并发写同一路径会共用临时名互相踩踏。
	const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
	try {
		await Bun.write(tmp, text);
		renameReplacing(tmp, file);
	} catch (err) {
		fs.rmSync(tmp, { force: true });
		throw err;
	}
}

/**
 * 同步原子写文本：与 writeAtomic 同一套「同目录临时文件 → rename」能力，供同步调用链
 * （patchFile / run.ts marker）复用，避免各自手写非原子 writeFileSync。临时名同样带自增序号防踩踏。
 */
export function writeAtomicSync(file: string, text: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
	try {
		fs.writeFileSync(tmp, text);
		renameReplacing(tmp, file);
	} catch (err) {
		fs.rmSync(tmp, { force: true });
		throw err;
	}
}

/** 原子写 JSON（tab 缩进 + 末尾换行，与既有产物格式一致）。 */
export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
	await writeAtomic(file, `${JSON.stringify(value, null, "\t")}\n`);
}

/** 读 JSON；文件缺失返回 null，解析失败抛带路径的错误（禁止静默当空数据用）。 */
export async function readJson<T>(file: string): Promise<T | null> {
	const f = Bun.file(file);
	if (!(await f.exists())) return null;
	const text = await f.text();
	try {
		return JSON.parse(text) as T;
	} catch (err) {
		throw new Error(`JSON 解析失败：${file}（${(err as Error).message}）`);
	}
}
