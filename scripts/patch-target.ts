/**
 * 目标源码补丁：设置分组标题的显示层中文映射（不改排序键 ui.group / TAB_GROUPS）。
 * 幂等：已打补丁时跳过；由 run.ts prepare 自动调用，也可单独执行。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { ASSET_ROOT, SOURCE_ROOT } from "./extract";

const GROUP_LABELS: Record<string, string> = {
	Advisor: "顾问",
	Agent: "代理",
	Approvals: "审批",
	"Auto-Learn": "自动学习",
	"Available Tools": "可用工具",
	Bash: "Bash 命令",
	"Binary Ninja": "Binary Ninja",
	Collab: "协作",
	"Commands & Skills": "命令与技能",
	Compaction: "压缩",
	Composer: "输入框",
	Computer: "计算机",
	Developer: "开发者",
	Disassembler: "反汇编器",
	"Discovery & MCP": "发现与 MCP",
	Display: "显示",
	Editing: "编辑",
	"Eval & Runtimes": "求值与运行时",
	Execution: "执行",
	Experimental: "实验功能",
	Extensions: "扩展",
	Find: "查找",
	Fireworks: "Fireworks 服务",
	General: "通用",
	Ghidra: "Ghidra",
	Git: "Git",
	GitHub: "GitHub",
	"Grep & Browser": "搜索与浏览器",
	Hindsight: "Hindsight",
	"IDA Pro": "IDA Pro",
	Images: "图片",
	Input: "输入",
	Isolation: "隔离",
	LSP: "LSP",
	"Magic Keywords": "魔法关键词",
	Mnemopi: "Mnemopi",
	Modes: "模式",
	Notifications: "通知",
	"Output Limits": "输出限制",
	Power: "电源",
	Prewalk: "Prewalk",
	Privacy: "隐私",
	Prompt: "提示词",
	Protocol: "协议",
	"Read Summaries": "读取摘要",
	Reading: "读取",
	"Retry & Fallback": "重试与回退",
	"Rules (TTSR)": "规则（TTSR）",
	Sampling: "采样",
	Services: "服务",
	Sharpshooter: "Sharpshooter",
	Skills: "技能",
	Speech: "语音",
	"Startup & Updates": "启动与更新",
	"Status Line": "状态栏",
	Stream: "流式传输",
	Subagents: "子代理",
	Theme: "主题",
	Thinking: "思考",
	Timeouts: "超时",
	"Tiny Model": "小模型",
	Todos: "待办",
	Vision: "视觉",
	RayLink: "RayLink 服务",
};

function patchSettingsDefs(): void {
	const file = path.join(SOURCE_ROOT, "packages/coding-agent/src/config/settings-defs.ts");
	if (!fs.existsSync(file)) return;
	let text = fs.readFileSync(file, "utf8");
	if (text.includes("SETTING_GROUP_LABELS")) return;
	const marker = "/**\n * Ordered section groups per tab. Settings declare their section via `ui.group`;";
	if (!text.includes(marker)) {
		throw new Error(`patch-target: settings-defs.ts 锚点未找到（上游结构可能变化）`);
	}
	const snippet = `/** 设置分组显示名映射（ui.group / TAB_GROUPS 排序键保持英文不变，仅渲染层替换）。 */
export const SETTING_GROUP_LABELS: Readonly<Record<string, string>> = ${JSON.stringify(GROUP_LABELS, null, "\t")};

/** 设置分组键 → 界面显示名。 */
export function settingGroupLabel(group: string): string {
	return SETTING_GROUP_LABELS[group] ?? group;
}

`;
	text = text.replace(marker, snippet + marker);
	fs.writeFileSync(file, text);
	console.log("patch-target: settings-defs.ts 分组显示映射已写入");
}

function patchSettingsUi(): void {
	const file = path.join(SOURCE_ROOT, "packages/coding-agent/src/ui/overlays/settings/settings.tsx");
	if (!fs.existsSync(file)) return;
	let text = fs.readFileSync(file, "utf8");
	if (text.includes("settingGroupLabel")) return;
	const importAnchor = "\tgetSettingsForTab,\n\tSETTING_TABS,\n";
	if (!text.includes(importAnchor)) {
		throw new Error(`patch-target: settings.tsx import 锚点未找到（上游结构可能变化）`);
	}
	text = text.replace(importAnchor, "\tgetSettingsForTab,\n\tSETTING_TABS,\n\tsettingGroupLabel,\n");
	const widthBefore = "if (def.group) widest = Math.max(widest, Bun.stringWidth(def.group));";
	if (!text.includes(widthBefore)) {
		throw new Error(`patch-target: settings.tsx 分组宽度锚点未找到（上游结构可能变化）`);
	}
	text = text.replace(widthBefore, "if (def.group) widest = Math.max(widest, Bun.stringWidth(settingGroupLabel(def.group)));");
	const labelBefore =
		"items.push({ id: `__heading:${def.group}`, label: def.group, heading: true, shown: \"\" });";
	if (!text.includes(labelBefore)) {
		throw new Error(`patch-target: settings.tsx 分组标题锚点未找到（上游结构可能变化）`);
	}
	text = text.replace(
		labelBefore,
		"items.push({ id: `__heading:${def.group}`, label: settingGroupLabel(def.group), heading: true, shown: \"\" });",
	);
	const titleBefore = "? { id: `${item.page}/${slug}`, title: group, page: item.page }\n\t\t\t\t: { id: slug, title: group };";
	if (!text.includes(titleBefore)) {
		throw new Error(`patch-target: settings.tsx 分组 section 标题锚点未找到（上游结构可能变化）`);
	}
	text = text.replace(
		titleBefore,
		"? { id: `${item.page}/${slug}`, title: settingGroupLabel(group), page: item.page }\n\t\t\t\t: { id: slug, title: settingGroupLabel(group) };",
	);
	fs.writeFileSync(file, text);
	console.log("patch-target: settings.tsx 分组显示已接入中文映射");
}

/**
 * 过滤思考块里的固定元话术（"我需要先理解用户的目标和已有信息，不假设也不仓促回答"、
 * "先理解用户需求，不急着下结论" 等变体），保留同一句里真正的进度内容。
 * 只在显示层生效，不改会话记录与模型上下文。
 */
const THINKING_FILTER_CODE = String.raw`// omp-zh：过滤思考块开头的固定套话（仅显示层，不改会话内容）
const META_INTENT_RE =
	/(?:理解|理清|弄清|了解|明确|确认|梳理|把握)(?:一下)?(?:用户的?|用户)?(?:真实|实际)?(?:目标|需求|意图|要求|已有信息|现有信息|已知信息|背景|输入)/;
const META_CAUTION_RE =
	/(?:不|别|勿|避免|不要|无需|切忌|禁止|莫|无依据|没有依据)[^，,。；;！？\n]{0,12}?(?:假设|臆测|臆断|猜测|推测|预设|仓促|急于|急着|着急|匆忙|盲目|草率|随意|下结论|作答|回答|回应|结论|判断)/;
// 含实质内容（动作/文件/代码/标识符）的子句一律保留，避免把整块思考滤空或丢掉进度。
const META_SUBSTANCE_RE =
	/[\x60A-Za-z0-9_=()/\\]|(?:修改|编辑|读取|查看|运行|执行|创建|删除|推送|修复|验证|检查|测试|搜索|写入|提交|安装|构建|编译|文件|目录|路径|代码|函数|脚本|命令|参数|配置|接口|字段|数据|日志|生成|部署|合并|排查|定位|实现|更新|拉取|保存|清理|还原|恢复|备份|技能|仓库|分支)/;

function isMetaBoilerplateClause(raw: string): boolean {
	const clause = raw.replace(/^[\s，,；;。.!?！？、：:【】\[\]"'“”‘’]+|[\s，,；;。.!?！？、：:【】\[\]"'“”‘’]+$/g, "");
	if (!clause) return true;
	if (META_SUBSTANCE_RE.test(clause)) return false;
	// "理解/明确/确认 用户的目标/需求/意图/已有信息"（含省略"用户"的"先明确目标"）
	if (META_INTENT_RE.test(clause)) return true;
	// 自我叮嘱式套话："不假设"、"不臆测、不急着下结论"、"不要随意假设"、"避免臆测"
	if (META_CAUTION_RE.test(clause)) return true;
	// 英文同类套话
	if (
		/^(?:I|we)?\s*(?:need to|should|must|will|first)?\s*(?:first\s+)?(?:understand|clarify|confirm|identify)\s+(?:the\s+)?users?\s+(?:goal|intent|request|needs|requirements)\b/i.test(
			clause,
		)
	)
		return true;
	if (/^(?:do not|don'?t|avoid|without)\s+(?:assum|rush|jump|guess|conclud)/i.test(clause)) return true;
	return false;
}

function stripMetaBoilerplateSentence(sentence: string): string {
	const parts: string[] = [];
	const re = /([，,：:])/g;
	let last = 0;
	let m: RegExpExecArray | null;
	while ((m = re.exec(sentence))) {
		parts.push(sentence.slice(last, m.index));
		last = m.index + m[1]!.length;
	}
	parts.push(sentence.slice(last));
	const kept: string[] = [];
	let dropped = false;
	for (let i = 0; i < parts.length; i++) {
		if (isMetaBoilerplateClause(parts[i]!)) dropped = true;
		else kept.push(parts[i]!);
	}
	if (!dropped) return sentence;
	if (kept.length === 0) return "";
	return kept
		.join("，")
		.replace(/^[\s，,；;]+|[\s，,；;]+$/g, "")
		.replace(/^(?:而是|但是|但)[，,\s]*/, "");
}

/**
 * 只去掉思考文本开头的元话术套话，遇到第一条实质内容后原样保留剩余全文。
 * 流式追加输入也安全（每次对完整文本重算）。
 */
export function stripThinkingBoilerplate(text: string): string {
	if (!text) return text;
	const lines = text.split("\n");
	const out: string[] = [];
	let started = false;
	for (let li = 0; li < lines.length; li++) {
		const line = lines[li]!;
		if (started) {
			out.push(line);
			continue;
		}
		const trimmedLine = line.trimStart();
		if (trimmedLine === "") continue;
		if (/^(\x60{3,}|~{3,})/.test(trimmedLine)) {
			started = true;
			out.push(line);
			continue;
		}
		const indent = /^\s*/.exec(line)![0];
		const pieces = line.slice(indent.length).split(/([。！？!?；;])/);
		let acc = "";
		for (let i = 0; i < pieces.length; i += 2) {
			const body = pieces[i] ?? "";
			const term = pieces[i + 1] ?? "";
			if (body.trim() === "") {
				if (acc) acc += body + term;
				continue;
			}
			const kept = stripMetaBoilerplateSentence(body);
			if (kept) {
				started = true;
				acc += kept + pieces.slice(i + 1).join("");
				break;
			}
		}
		if (started) {
			acc = acc.replace(/^[\s，,；;、]+/, "").replace(/[\s，,；;、]+$/, "");
			out.push(indent + acc);
		}
	}
	return started ? out.join("\n") : "";
}`;

function patchThinkingBoilerplate(): void {
	const file = path.join(SOURCE_ROOT, "packages/coding-agent/src/session/transcript/thinking-display.ts");
	if (!fs.existsSync(file)) return;
	let text = fs.readFileSync(file, "utf8");
	if (text.includes("stripThinkingBoilerplate")) return;
	const anchor = "export function formatThinkingForDisplay(text: string, proseOnly: boolean): string {\n\tif (!text) return text;";
	if (!text.includes(anchor)) {
		throw new Error("patch-target: thinking-display.ts 锚点未找到（上游结构可能变化）");
	}
	const replacement = `${THINKING_FILTER_CODE}\n\n${anchor.replace("\tif (!text) return text;", "\ttext = stripThinkingBoilerplate(text);\n\tif (!text) return text;")}`;
	text = text.replace(anchor, replacement);
	fs.writeFileSync(file, text);
	console.log("patch-target: thinking-display.ts 已接入思考套话过滤");
}

interface DynamicRule {
	readonly from: string;
	readonly to: string;
}

/** 工具调用标题、步骤摘要、后台任务说明等显示文案的提示词改为中文输出。 */
function patchChineseCaptions(): void {
	const edits: { file: string; from: string; to: string }[] = [
		{
			file: "packages/coding-agent/src/prompts/system/system-prompt.md",
			from: 'capitalized 2–6-word present-participle intent (e.g. "Reading model role settings").',
			to: "用用户所用的语言写 2–6 个词的简短动宾短语，中文会话用中文（如“读取模型设置”）。",
		},
		{
			file: "packages/coding-agent/src/tools/eval.ts",
			from: 'describe("Short transcript label.")',
			to: 'describe("简短记录标签：用用户所用的语言，中文会话用中文。")',
		},
		{
			file: "packages/coding-agent/src/prompts/system/step-summary.md",
			from: "Reply with exactly one line: at most 12 words, plain English, no subject, no markdown, no quotes, no trailing period.",
			to: "只回复一行，最多 12 个词；使用中文（用户使用中文时）；不要主语、不要 markdown、不要引号、句末不要句号。",
		},
		{
			file: "packages/coding-agent/src/prompts/system/step-summary.md",
			from: `Examples:
- 2 tests failed: parseConfig rejects empty YAML files
- Repo still exists; GitHub wants a passkey before deleting
- Retry loop in session-manager.ts ignores abort signals
- Added the stepSummaries setting and wired it into replay
- Build started in the background; no output yet`,
			to: `示例：
- 2 个测试失败：parseConfig 拒绝空的 YAML 文件
- 仓库仍在；GitHub 删除前要求通行密钥
- session-manager.ts 的重试循环忽略中止信号
- 新增 stepSummaries 设置并接入回放
- 构建已在后台启动；暂无输出`,
		},
		{
			file: "packages/coding-agent/src/prompts/system/job-caption-system.md",
			from: "Reply with exactly one line: at most 12 words, plain English, no subject, no markdown, no quotes, no trailing period.",
			to: "只回复一行，最多 12 个词；使用中文（用户使用中文时）；不要主语、不要 markdown、不要引号、句末不要句号。",
		},
		{
			file: "packages/coding-agent/src/prompts/system/job-caption-system.md",
			from: `Examples:
- Waits about 2 min, printing a tick every 3s
- Waits until the indexer on build-01 stops, then shows its last 25 log lines
- Runs the Rust workspace tests with nextest
- Serves the docs site on port 4173 until cancelled
- Tails the staging deploy log until the deploy marker appears`,
			to: `示例：
- 等待约 2 分钟，每 3 秒打印一次计数
- 等 build-01 上的索引进程结束，再显示最后 25 行日志
- 用 nextest 运行 Rust 工作区测试
- 在 4173 端口提供文档站点直到取消
- 持续跟踪预发布部署日志直到部署标记出现`,
		},
	];
	let changed = 0;
	for (const edit of edits) {
		const file = path.join(SOURCE_ROOT, edit.file);
		if (!fs.existsSync(file)) {
			throw new Error(`patch-target: 中文标题补丁目标文件不存在: ${edit.file}`);
		}
		let text = fs.readFileSync(file, "utf8");
		if (text.includes(edit.to)) continue;
		if (!text.includes(edit.from)) {
			throw new Error(
				`patch-target: 中文标题补丁锚点未找到（上游可能变更）：${edit.file} :: ${edit.from.slice(0, 80)}`,
			);
		}
		text = text.replace(edit.from, edit.to);
		fs.writeFileSync(file, text);
		changed++;
	}
	if (changed > 0) console.log(`patch-target: 工具标题/步骤摘要提示已改为中文输出（${changed} 处）`);
}

function patchDynamicDisplay(): void {
	const rulesFile = path.join(ASSET_ROOT, "config/dynamic-patches.json");
	if (!fs.existsSync(rulesFile)) return;
	const groups = JSON.parse(fs.readFileSync(rulesFile, "utf8")) as { file: string; rules: DynamicRule[] }[];
	for (const group of groups) {
		const file = path.join(SOURCE_ROOT, group.file);
		if (!fs.existsSync(file)) {
			throw new Error(`patch-target: 动态补丁目标文件不存在: ${group.file}`);
		}
		let text = fs.readFileSync(file, "utf8");
		let changed = false;
		for (const rule of group.rules) {
			if (text.includes(rule.to)) continue;
			if (!text.includes(rule.from)) {
				throw new Error(
					`patch-target: 动态补丁锚点未找到（上游可能变更）：${group.file} :: ${rule.from.slice(0, 80)}`,
				);
			}
			text = text.replace(rule.from, rule.to);
			changed = true;
		}
		if (changed) {
			fs.writeFileSync(file, text);
			console.log(`patch-target: ${group.file} 动态模板文案已中文化（${group.rules.length} 条规则）`);
		}
	}
}

/** 对 target 源码打补丁（幂等）。 */
export function applyTargetPatches(): void {
	if (!fs.existsSync(SOURCE_ROOT)) {
		throw new Error(`patch-target: 目标源码目录不存在: ${SOURCE_ROOT}`);
	}
	patchSettingsDefs();
	patchSettingsUi();
	patchThinkingBoilerplate();
	patchChineseCaptions();
	patchDynamicDisplay();
}

if (import.meta.main) applyTargetPatches();
