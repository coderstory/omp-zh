#!/usr/bin/env python3
"""devflow 插件门禁修复重放器（debt#15/#20 持久资产）。

背景：omp 插件升级会把 cache 里的插件目录**整目录替换**成新版本，落在旧目录上的
手工修复（门禁改读实时投影、task_bind 删快照、launcher 兜底、回归夹具）全部丢失。
本脚本把修复存成声明式 from/to 锚点补丁（plugin-patches/devflow.json），升级后跑一次即可恢复。

跑法（插件更新后一键恢复）：
    python plugin-patches/replay.py            # 自动定位最新插件目录，幂等应用全部修复+回归
    python plugin-patches/replay.py --check    # 只检查是否已应用，不写盘（CI/体检用）
    python plugin-patches/replay.py --plugin-dir <path>   # 显式指定插件目录（默认自动定位）

幂等：to 已在文件里 → 跳过；from 在 → 替换；两者都不在 → 锚点失配，**报错退出**
（说明上游改了结构，需人工核对 devflow.json 的 from/to，绝不静默放过）。
删除型补丁（to 为空）：from 在 → 删除；from 不在 → 视为已删，跳过。
禁硬编码版本号：按 glob 取版本号**数值**最大的插件目录（0.49.21 > 0.49.9，字典序会选错旧目录）。

应用后自检：python <插件目录>/tests/edit-context-gate/harness.py
反向验证：  python <插件目录>/tests/edit-context-gate/harness.py --reverse
"""
import argparse
import glob
import os
import re
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ASSET = os.path.join(HERE, "devflow.json")
CACHE = os.path.join(os.path.expanduser("~"), ".omp", "plugins", "cache", "plugins")


def _version_key(path):
    """目录名末段版本号转可比较键：按 . 拆段，数字前缀取数值；同数值下带后缀
    （如 -beta）排在纯数字前；完全无数字的段排在数字段之前（容错不抛异常）。"""
    ver = os.path.basename(path.rstrip("/\\")).rsplit("___", 1)[-1]
    key = []
    for seg in ver.split("."):
        m = re.match(r"\d+", seg)
        if m:
            suffix = seg[m.end():]
            key.append((1, int(m.group()), 0 if suffix else 1, suffix))
        else:
            key.append((0, 0, 0, seg))
    return tuple(key)


def locate_plugin(asset):
    pat = os.path.join(CACHE, asset["plugin_glob"])
    hits = glob.glob(pat)
    if not hits:
        sys.exit(f"replay: 未找到插件目录（{pat}）。插件未安装或 cache 路径变了。")
    return max(hits, key=_version_key)


def apply_patch(plugin, p, check):
    path = os.path.join(plugin, *p["file"].split("/"))
    if not os.path.isfile(path):
        return ("MISSING", f"目标文件不存在：{p['file']}")
    text = open(path, encoding="utf-8").read()
    frm, to = p["from"], p["to"]
    if to == "":
        # 删除型：from 在则删，不在视为已删
        if frm not in text:
            return ("SKIP", "已删除（from 不在）")
        if check:
            return ("WOULD", "将删除快照写点")
        n = text.count(frm)
        if n != 1:
            return ("ANCHOR", f"from 命中 {n} 次（须唯一），拒改")
        open(path, "w", encoding="utf-8", newline="\n").write(text.replace(frm, "", 1))
        return ("DONE", "已删除快照写点")
    # 替换型：to 已在 → 幂等跳过
    if to in text:
        return ("SKIP", "已应用（to 已在）")
    if frm not in text:
        return ("ANCHOR", "锚点失配：from 与 to 都不在（上游改了结构，需人工核对 devflow.json）")
    if check:
        return ("WOULD", "将应用修复")
    n = text.count(frm)
    if n != 1:
        return ("ANCHOR", f"from 命中 {n} 次（须唯一），拒改")
    open(path, "w", encoding="utf-8", newline="\n").write(text.replace(frm, to, 1))
    return ("DONE", "已应用修复")


def copy_file(plugin, c, check):
    src = os.path.join(os.path.dirname(HERE), *c["src"].split("/"))
    dest = os.path.join(plugin, *c["dest"].split("/"))
    if not os.path.isfile(src):
        return ("MISSING", f"资产源不存在：{c['src']}")
    body = open(src, encoding="utf-8").read()
    if os.path.isfile(dest) and open(dest, encoding="utf-8").read() == body:
        return ("SKIP", "已就位（内容一致）")
    if check:
        return ("WOULD", "将拷贝回归夹具")
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    with open(dest, "w", encoding="utf-8", newline="\n") as f:
        f.write(body)
    return ("DONE", "已拷贝回归夹具")


def self_test():
    """双版本场景自检：验证按数值（非字典序）选最新插件目录，及后缀/无数字段容错。不触碰真实 cache。"""
    import tempfile
    assert _version_key("x___0.49.21") > _version_key("x___0.49.9"), "数值比较：0.49.21 须大于 0.49.9（字典序会选错）"
    assert _version_key("x___1.0") > _version_key("x___1.0-beta"), "纯数字版本须排在带后缀之前"
    assert _version_key("x___abc") < _version_key("x___0.1"), "无数字段须排在数字段之前"
    global CACHE
    saved = CACHE
    tmp = tempfile.mkdtemp(prefix="replay-selftest-")
    try:
        CACHE = tmp
        for v in ("0.49.9", "0.49.21"):
            os.makedirs(os.path.join(tmp, f"dev-zcode-plugins___devflow___{v}"))
        picked = locate_plugin({"plugin_glob": "dev-zcode-plugins___devflow___*"})
        assert picked.endswith("0.49.21"), f"双版本目录须选数值最大的 0.49.21，实得 {picked}"
    finally:
        CACHE = saved
        shutil.rmtree(tmp, ignore_errors=True)
    print("replay --self-test: 双版本/数值比较/后缀容错 全部通过")
    return 0


def main():
    import json
    ap = argparse.ArgumentParser(description="devflow 插件门禁修复重放器")
    ap.add_argument("--check", action="store_true", help="只检查不写盘")
    ap.add_argument("--plugin-dir", help="显式插件目录（默认自动定位最新）")
    ap.add_argument("--self-test", action="store_true", help="跑双版本定位与版本号比较自检（不触碰真实 cache）")
    args = ap.parse_args()
    if args.self_test:
        return self_test()
    asset = json.load(open(ASSET, encoding="utf-8"))
    plugin = args.plugin_dir or locate_plugin(asset)
    print(f"replay: 插件目录 = {plugin}")
    bad = 0
    for p in asset["patches"]:
        st, msg = apply_patch(plugin, p, args.check)
        print(f"  [{st}] {p['id']}: {msg}")
        if st in ("ANCHOR", "MISSING"):
            bad += 1
    for c in asset.get("copy_files", []):
        st, msg = copy_file(plugin, c, args.check)
        print(f"  [{st}] {c['id']}: {msg}")
        if st in ("ANCHOR", "MISSING"):
            bad += 1
    if bad:
        sys.exit(f"replay: {bad} 项锚点失配/缺失，未全部恢复。请人工核对 devflow.json。")
    print("replay: 全部修复与回归已就位。" if not args.check else "replay: 检查完成（未写盘）。")
    print(f"自检：python {os.path.join(plugin, 'tests', 'edit-context-gate', 'harness.py')}")
    return 0


if __name__ == "__main__":
    sys.exit(main())