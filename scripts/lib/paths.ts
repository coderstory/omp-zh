/**
 * paths — 资产根 / 目标源码根 / 相对路径归一的单一来源。
 * 所有脚本与 lib 共用，禁止各文件再自拼 import.meta.dir。
 */
import * as path from "node:path";

/**
 * zh-cn 资产目录（config/dict/artifacts/scripts）。
 * OMP_ASSET_ROOT 可覆盖：测试与新旧对比跑必须隔离，否则会写真实词典与待译队列。
 */
export const ASSET_ROOT = path.resolve(process.env.OMP_ASSET_ROOT ?? path.join(import.meta.dir, "../.."));

/** 被汉化的目标源码根（默认 <资产根>/target，可用 OMP_SOURCE_ROOT 覆盖）。 */
export const SOURCE_ROOT = path.resolve(process.env.OMP_SOURCE_ROOT ?? path.join(ASSET_ROOT, "target"));

export const ARTIFACTS_DIR = path.join(ASSET_ROOT, "artifacts");
export const CONFIG_DIR = path.join(ASSET_ROOT, "config");
export const DICT_DIR = path.join(ASSET_ROOT, "dict");

/** 目标源码内的绝对路径 → 仓库相对 POSIX 路径（词典 overrides 键与产物 file 字段的口径）。 */
export function relPath(abs: string): string {
	return path.relative(SOURCE_ROOT, abs).replaceAll("\\", "/");
}

export function configPath(name: string): string {
	return path.join(CONFIG_DIR, name);
}

export function artifactPath(name: string): string {
	return path.join(ARTIFACTS_DIR, name);
}

export function dictPath(name = "dict.json"): string {
	return path.join(DICT_DIR, name);
}
