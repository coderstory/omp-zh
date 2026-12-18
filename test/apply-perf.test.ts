import { describe, expect, test } from "bun:test";
import { AppliedKeys, type Dict, dictLookup } from "../scripts/lib/dict";

describe("apply 共享层接线", () => {
	test("AppliedKeys.addKey 无条件并入：override-only 键不在 entries 也能进集合，且保持插入序", () => {
		const dict: Dict = {
			glossary: {},
			entries: { Appearance: "外观" },
			overrides: { "a.ts::Timed out downloading": "下载超时" },
		};
		const ak = new AppliedKeys(dict);
		ak.add("a.ts", "Appearance");
		// add 走词典闸门：override-only 英文键按空文件查不到，会漏
		ak.add("", "Timed out downloading");
		expect(ak.has("Timed out downloading")).toBe(false);
		ak.addKey("Timed out downloading");
		expect(ak.has("Timed out downloading")).toBe(true);
		expect([...ak.values()]).toEqual(["Appearance", "Timed out downloading"]);
		// addKey 不改变 add 的既有语义：译文反推仍走词典
		expect(dictLookup(dict, "a.ts", "Timed out downloading")).toBe("下载超时");
		ak.add("a.ts", "下载超时");
		expect([...ak.values()]).toEqual(["Appearance", "Timed out downloading"]);
	});
});
