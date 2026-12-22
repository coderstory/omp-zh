/**
 * 目标源码补丁：设置分组标题的显示层中文映射（不改排序键 ui.group / TAB_GROUPS）。
 * 幂等：已打补丁时跳过；由 run.ts prepare 自动调用，也可单独执行。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { ASSET_ROOT, SOURCE_ROOT } from "./extract";
import { writeAtomicSync } from "./lib/fsx";
import { patchFile } from "./lib/patch";
import { loadSettingsGroups } from "./lib/lexicon";

function patchSettingsDefs(): void {
	const file = path.join(SOURCE_ROOT, "packages/coding-agent/src/config/settings-defs.ts");
	const marker = "/**\n * Ordered section groups per tab. Settings declare their section via `ui.group`;";
	const snippet = `/** 设置分组显示名映射（ui.group / TAB_GROUPS 排序键保持英文不变，仅渲染层替换）。 */
export const SETTING_GROUP_LABELS: Readonly<Record<string, string>> = ${JSON.stringify(loadSettingsGroups(), null, "\t")};

/** 设置分组键 → 界面显示名。 */
export function settingGroupLabel(group: string): string {
	return SETTING_GROUP_LABELS[group] ?? group;
}

`;
	patchFile(
		file,
		[
			{
				from: marker,
				to: snippet + marker,
				error: `patch-target: settings-defs.ts 锚点未找到（上游结构可能变化）`,
			},
		],
		{
			appliedMarker: "SETTING_GROUP_LABELS",
			missingError: "patch-target: settings-defs.ts 目标文件不存在（上游结构可能变化）",
			log: () => "patch-target: settings-defs.ts 分组显示映射已写入",
		},
	);
}

/** root 可注入临时源码根做回归测试，默认用 SOURCE_ROOT。 */
export function patchSettingsUi(root: string = SOURCE_ROOT): void {
	const file = path.join(root, "packages/coding-agent/src/ui/overlays/settings/settings.tsx");
	// 锚点取 import 语句收尾而非相邻导入名：上游在列表中间增删导入名（如 19.8.x 插入 offeredOptions）不会失配
	const importAnchor = '} from "../../../config/settings-defs";';
	const widthBefore = "if (def.group) widest = Math.max(widest, Bun.stringWidth(def.group));";
	const labelBefore =
		"items.push({ id: `__heading:${def.group}`, label: def.group, heading: true, shown: \"\" });";
	const titleBefore = "? { id: `${item.page}/${slug}`, title: group, page: item.page }\n\t\t\t\t: { id: slug, title: group };";
	patchFile(
		file,
		[
			{
				from: importAnchor,
				to: '\tsettingGroupLabel,\n} from "../../../config/settings-defs";',
				error: "patch-target: settings.tsx import 锚点未找到（上游结构可能变化）",
			},
			{
				from: widthBefore,
				to: "if (def.group) widest = Math.max(widest, Bun.stringWidth(settingGroupLabel(def.group)));",
				error: "patch-target: settings.tsx 分组宽度锚点未找到（上游结构可能变化）",
			},
			{
				from: labelBefore,
				to: "items.push({ id: `__heading:${def.group}`, label: settingGroupLabel(def.group), heading: true, shown: \"\" });",
				error: "patch-target: settings.tsx 分组标题锚点未找到（上游结构可能变化）",
			},
			{
				from: titleBefore,
				to: "? { id: `${item.page}/${slug}`, title: settingGroupLabel(group), page: item.page }\n\t\t\t\t: { id: slug, title: settingGroupLabel(group) };",
				error: "patch-target: settings.tsx 分组 section 标题锚点未找到（上游结构可能变化）",
			},
		],
		{
			appliedMarker: "settingGroupLabel",
			missingError: "patch-target: settings.tsx 目标文件不存在（上游结构可能变化）",
			log: () => "patch-target: settings.tsx 分组显示已接入中文映射",
		},
	);
}

/**
 * 过滤思考块里的固定元话术（"我需要先理解用户的目标和已有信息，不假设也不仓促回答"、
 * "先理解用户需求，不急着下结论" 等变体），保留同一句里真正的进度内容。
 * 只在显示层生效，不改会话记录与模型上下文。
 */
const THINKING_FILTER_CODE = String.raw`// omp-zh：过滤思考块开头的固定套话（仅显示层，不改会话内容）
const META_INTENT_RE =
	/(?:理解|理清|厘清|弄清|了解|明确|确认|梳理|把握|掌握)(?:一下)?(?:用户的?|用户)?(?:真实|实际|当前|核心|更新)?(?:目标|目的|需求|诉求|意图|要求|已有信息|现有信息|已知信息|已确认信息|信息|背景|输入)/;
const META_CAUTION_RE =
	/(?:不|别|勿|避免|不要|无需|切忌|禁止|莫|无依据|没有依据)[^，,。；;！？\n]{0,12}?(?:假设|臆测|臆断|猜测|推测|预设|仓促|急于|急着|着急|匆忙|盲目|草率|随意|下结论|作答|回答|回应|结论|判断)/;
// 含实质内容（动作/文件/代码/标识符）的子句一律保留，避免把整块思考滤空或丢掉进度。
const META_SUBSTANCE_RE =
	/[\x60A-Za-z0-9_=()/\\]|(?:修改|编辑|读取|查看|运行|执行|创建|删除|推送|修复|验证|检查|测试|搜索|写入|提交|安装|构建|编译|文件|目录|路径|代码|函数|脚本|命令|参数|配置|接口|字段|数据|日志|生成|部署|合并|排查|定位|实现|更新|拉取|保存|清理|还原|恢复|备份|技能|仓库|分支)/;

function isMetaBoilerplateClause(raw: string): boolean {
	const clause = raw.replace(/^[\s，,；;。.!?！？、：:【】\[\]"'“”‘’]+|[\s，,；;。.!?！？、：:【】\[\]"'“”‘’]+$/g, "");
	if (!clause) return true;
	// 元话术宾语（更新目标/真实目的等）先于实质词判定：「更新」既是套话定语也是实质动词，
	// 只有整句就是「理解/明确…目标/信息」时才算套话，带其他实质内容仍走 SUBSTANCE 保留。
	if (META_INTENT_RE.test(clause) && !META_SUBSTANCE_RE.test(clause.replace(META_INTENT_RE, ""))) return true;
	if (META_SUBSTANCE_RE.test(clause)) return false;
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

/** 过滤代码内容指纹：代码变更后 appliedMarker 随之变化，旧版补丁不再被整文件标记吞掉。 */
const FILTER_VERSION = Bun.hash(THINKING_FILTER_CODE).toString(16).slice(0, 8);
const FILTER_MARKER = `// omp-zh-thinking-filter:${FILTER_VERSION}`;
/** 旧版过滤块整段匹配（无当前指纹即视为旧版）：从首行注释到 stripThinkingBoilerplate 函数收尾。
 * oxfmt 把中文写成字面 `\uXXXX` 转义文本（非真实字符），故冒号锚点同时接受两种形态。 */
const OLD_FILTER_BLOCK_RE =
	/\/\/ omp-zh(?:\\uFF1A|：)[^\n]*\n[\s\S]*?\n\treturn started \? out\.join\("\\n"\) : "";\n\}\n\n/;

/** 目标文件带旧版过滤块时先剥掉（连同紧随的空行与函数体内的接线行），使锚点回到干净上游态。 */
function stripOldFilterBlock(file: string): boolean {
	const text = fs.readFileSync(file, "utf8");
	if (text.includes(FILTER_MARKER)) return false;
	// 接线行独立于块判定：半残态（块已被剥、接线行还在）也要能复原
	let out = text
		.replace(OLD_FILTER_BLOCK_RE, "")
		.replace("\ttext = stripThinkingBoilerplate(text);\n", "")
		.replace("\tintent = stripThinkingBoilerplate(intent) || intent;\n", "");
	if (out === text) return false;
	writeAtomicSync(file, out);
	return true;
}

function patchThinkingBoilerplate(): void {
	const file = path.join(SOURCE_ROOT, "packages/coding-agent/src/session/transcript/thinking-display.ts");
	const anchor = "export function formatThinkingForDisplay(text: string, proseOnly: boolean): string {\n\tif (!text) return text;";
	stripOldFilterBlock(file);
	const replacement = `${FILTER_MARKER}\n${THINKING_FILTER_CODE}\n\n${anchor.replace("\tif (!text) return text;", "\ttext = stripThinkingBoilerplate(text);\n\tif (!text) return text;")}`;
	patchFile(
		file,
		[
			{
				from: anchor,
				to: replacement,
				error: "patch-target: thinking-display.ts 锚点未找到（上游结构可能变化）",
			},
		],
		{
			appliedMarker: FILTER_MARKER,
			missingError: "patch-target: thinking-display.ts 目标文件不存在（上游结构可能变化）",
			log: () => "patch-target: thinking-display.ts 已接入思考套话过滤",
		},
	);
}

interface DynamicRule {
	readonly from: string;
	readonly to: string;
	readonly optional?: boolean;
}

function patchDynamicDisplay(): void {
	const rulesFile = path.join(ASSET_ROOT, "config/dynamic-patches.json");
	if (!fs.existsSync(rulesFile)) {
		throw new Error(`patch-target: 动态补丁配置不存在: ${rulesFile}`);
	}
	const groups = JSON.parse(fs.readFileSync(rulesFile, "utf8")) as { file: string; rules: DynamicRule[] }[];
	for (const group of groups) {
		patchFile(
			path.join(SOURCE_ROOT, group.file),
			group.rules.map(rule => ({
				from: rule.from,
				to: rule.to,
				optional: rule.optional,
				error: `patch-target: 动态补丁锚点未找到（上游变更，或 to 已被 oxfmt 重排导致幂等判定失效）：${group.file} :: ${rule.from.slice(0, 80)}`,
			})),
			{
				missingError: `patch-target: 动态补丁目标文件不存在: ${group.file}`,
				log: changed => `patch-target: ${group.file} 动态模板文案已中文化（${changed} 条规则）`,
			},
		);
	}
}

/**
 * 禁用自动更新：清空三个入口函数体（启动侧 runAutoUpdate、后台 worker runAutoUpdateWorker、
 * 插件市场 scheduleMarketplaceAutoUpdate），设置项与手动 `omp update` 不受影响。
 * 锚点=函数签名行（须唯一）；旧函数体替换到函数自己的收尾行，其后 JSDoc/声明原样保留。
 * 幂等按「签名+标记」逐函数判定（同文件两个函数不能共用整文件标记）。
 * root 可注入临时源码根做回归测试，默认用 SOURCE_ROOT。
 */
export function patchAutoUpdateDisabled(root: string = SOURCE_ROOT): void {
	const marker = "// omp-zh：自动更新已在补丁层禁用";
	const disableBody = (rel: string, signature: string, body: string): void => {
		const file = path.join(root, rel);
		if (!fs.existsSync(file)) {
			throw new Error(`patch-target: 自动更新禁用目标文件不存在: ${rel}`);
		}
		const text = fs.readFileSync(file, "utf8");
		if (text.includes(`${signature}\n\t${marker}`)) return;
		const start = text.indexOf(signature);
		if (start < 0 || text.split(signature).length - 1 !== 1) {
			throw new Error(`patch-target: 自动更新禁用锚点未找到或不唯一（上游结构可能变化）: ${rel} :: ${signature}`);
		}
		const bodyStart = start + signature.length;
		// 旧函数体结束于函数自己的收尾行（行首 `}`）；其后的 JSDoc/下一声明原样保留
		const rest = text.slice(bodyStart);
		const close = rest.search(/\n\}/);
		if (close < 0) {
			throw new Error(`patch-target: 自动更新禁用函数收尾未找到（上游结构可能变化）: ${rel} :: ${signature}`);
		}
		const bodyEnd = bodyStart + close;
		const out = `${text.slice(0, bodyStart)}\n\t${marker}\n${body}\n}${text.slice(bodyEnd + 2)}`;
		writeAtomicSync(file, out);
		console.log(`patch-target: ${rel} 自动更新入口已禁用（${signature.match(/function (\w+)/)?.[1]}）`);
	};
	disableBody(
		"packages/coding-agent/src/cli/auto-update.ts",
		"export async function runAutoUpdate(check: Promise<string | undefined>, sinks: AutoUpdateSinks): Promise<void> {",
		"\tvoid check;\n\tvoid sinks;",
	);
	disableBody(
		"packages/coding-agent/src/cli/auto-update.ts",
		"export async function runAutoUpdateWorker(): Promise<never> {",
		"\tprocess.exit(0);",
	);
	disableBody(
		"packages/coding-agent/src/extensibility/plugins/marketplace-auto-update.ts",
		"export function scheduleMarketplaceAutoUpdate(options: MarketplaceAutoUpdateOptions): void {",
		"\tvoid options;",
	);
}

/**
 * intent 标签套话过滤（bug#62）：模型把思考开场白写进工具调用的 i 参数时，
 * toolIntentLabel 只截冒号前缀、不滤套话，导致每条工具行前置「先理解用户目标…」满屏。
 * 在 wire 包的 toolIntentLabel（全部显示面的唯一入口）接入与思考块同一套过滤；
 * 滤空时回退原文（宁显示套话也不显示空标签）。仅显示层，不改会话记录与模型上下文。
 * root 可注入临时源码根做回归测试，默认用 SOURCE_ROOT。
 */
export function patchIntentBoilerplate(root: string = SOURCE_ROOT): void {
	const file = path.join(root, "packages/wire/src/index.ts");
	const anchor =
		"export function toolIntentLabel(intent: string): string {\n\tconst separator = intent.search(/:(?=\\s|$)/);";
	const filtered = anchor.replace(
		"export function toolIntentLabel(intent: string): string {",
		"export function toolIntentLabel(intent: string): string {\n\tintent = stripThinkingBoilerplate(intent) || intent;",
	);
	stripOldFilterBlock(file);
	patchFile(
		file,
		[
			{
				from: anchor,
				to: `${FILTER_MARKER}\n${THINKING_FILTER_CODE}\n\n${filtered}`,
				error: "patch-target: wire index.ts toolIntentLabel 锚点未找到（上游结构可能变化）",
			},
		],
		{
			appliedMarker: FILTER_MARKER,
			missingError: "patch-target: wire index.ts 目标文件不存在（上游结构可能变化）",
			log: () => "patch-target: wire index.ts intent 标签已接入套话过滤",
		},
	);
}

/** 对 target 源码打补丁（幂等）。 */
export function applyTargetPatches(): void {
	if (!fs.existsSync(SOURCE_ROOT)) {
		throw new Error(`patch-target: 目标源码目录不存在: ${SOURCE_ROOT}`);
	}
	patchSettingsDefs();
	patchSettingsUi();
	patchThinkingBoilerplate();
	patchDynamicDisplay();
	patchAutoUpdateDisabled();
	patchIntentBoilerplate();
}

if (import.meta.main) applyTargetPatches();
