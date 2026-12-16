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

interface DynamicRule {
	readonly from: string;
	readonly to: string;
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
	patchDynamicDisplay();
}

if (import.meta.main) applyTargetPatches();
