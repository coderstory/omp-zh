#!/usr/bin/env python3
"""edit-context-gate 终态硬拦截 + debug#22 三条 P2 回归。纯 Python 标准库，不联网、不依赖模型。
沿用 tests/order-gate/harness.py 惯例：每条用例一个独立沙盒，走真实钩子入口（bash 子进程 + stdin 载荷）。

用法：python harness.py            八条全跑
      python harness.py T1 T5      只跑指定编号
      python harness.py --reverse  反向验证：在副本上把判据换回读 context.json 快照，
                                   T1/T5 应变红（证明回归确实钉住了「改读实时投影」这一修复）。
退出码：全部通过 0，否则 1。

八条 fixture：
  T1 绑定条目在池里已关闭            → exit 2 + gate-blocks 落 bind.stale
  T2 投影 pool-state.json 缺失       → exit 0（fail-open）
  T3 绑定条目在池里进行中            → exit 0
  T4 无 context.json（未绑定）       → exit 2 + bind.missing
  T5 旧快照写「在池」但池里已关闭     → 仍 exit 2（闸不信任过期快照，改读实时投影）
  T6 poolDir 指向别仓同号同池已关闭   → exit 0（跨仓投影不作本仓判据，debug#22 P2-1）
  T7 DEVFLOW_POOL_DB 指向别仓已关闭   → exit 0（启动器/闸同口径且归属本仓才拦，debug#22 P2-1）
  T8 write_state 行格式契约          → 行首 id/pool 双锚、status 末次可解析（debug#22 P2-3）
  T9 kind 含正则元字符/非法值        → exit 0（白名单外 fail-open，不注入不误拦，debug#22 P2-3）

投影夹具直接 import tools/pool_state.py 的 write_state 生成，保证行格式与生产同源；
T8 把该格式钉成回归：write_state 改键序/分隔符/末位 status，T8 立即红。
Windows：给 bash 的脚本路径一律正斜杠（反斜杠会让闸找不到同目录留痕库而整体空转）。
"""
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", ".."))
GATE = os.path.join(PLUGIN, "hooks", "edit-context-gate.sh")
POOL_STATE = os.path.join(PLUGIN, "tools", "pool_state.py")
PAYLOAD = {"tool_name": "Edit", "tool_input": {"file_path": "src/app.cpp"}}


def _load_write_state():
    spec = importlib.util.spec_from_file_location("pool_state", POOL_STATE)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m.write_state


def _fwd(p):
    return p.replace("\\", "/")


def sandbox():
    d = tempfile.mkdtemp(prefix="edit-ctx-gate-")
    for sub in (".devflow", ".claude", "docs/pool", "src"):
        os.makedirs(os.path.join(d, *sub.split("/")), exist_ok=True)
    with open(os.path.join(d, ".claude", "devflow.json"), "w", encoding="utf-8") as f:
        json.dump({"poolDir": "docs/pool/"}, f)
    with open(os.path.join(d, "src", "app.cpp"), "w") as f:
        f.write("int main(){return 0;}\n")
    return d


def bind(d, kind, bid, snapshot=None):
    ctx = {"kind": kind, "id": bid, "level": "M", "title": "t", "note": "", "by": "user"}
    if snapshot is not None:
        ctx["status"] = snapshot
    with open(os.path.join(d, ".devflow", "context.json"), "w", encoding="utf-8") as f:
        json.dump(ctx, f, ensure_ascii=False)


def project(d, rows):
    ws = _load_write_state()
    from pathlib import Path
    ws(Path(d) / "docs" / "pool" / "pool-state.json", rows, "local", "now", force=True)


def run_gate(d, gate=GATE, extra_env=None):
    env = dict(os.environ)
    env["CLAUDE_PROJECT_DIR"] = _fwd(d)
    env["DEVFLOW_GATE_LOG"] = _fwd(os.path.join(d, ".devflow", "gate-blocks.jsonl"))
    env.pop("DEVFLOW_POOL_DB", None)  # 宿主若带外仓库路径，T1-T6/T8/T9 须不受污染
    if extra_env:
        env.update(extra_env)
    p = subprocess.run(["bash", _fwd(gate)], input=json.dumps(PAYLOAD),
                       capture_output=True, text=True, env=env)
    return p.returncode, p.stderr


def codes(d):
    p = os.path.join(d, ".devflow", "gate-blocks.jsonl")
    if not os.path.isfile(p):
        return []
    return [json.loads(l)["code"] for l in open(p, encoding="utf-8") if l.strip()]


# ── 八条 fixture：返回 (ok, 说明) ────────────────────────────────────────────
def T1(d, gate):
    bind(d, "need", 5)
    project(d, [{"id": 3, "pool": "need", "status": "进行中"},
                {"id": 5, "pool": "need", "status": "关闭"},
                {"id": 55, "pool": "need", "status": "在池"},
                {"id": 5, "pool": "bug", "status": "进行中"}])
    rc, err = run_gate(d, gate)
    ok = rc == 2 and "bind.stale" in codes(d)
    return ok, f"绑定 need#5 已关闭 → 期望 exit2+bind.stale，实得 rc={rc} codes={codes(d)}"


def T2(d, gate):
    bind(d, "need", 5)  # 不生成投影
    rc, err = run_gate(d, gate)
    ok = rc == 0
    return ok, f"投影缺失 → 期望 exit0(fail-open)，实得 rc={rc}"


def T3(d, gate):
    bind(d, "need", 3)
    project(d, [{"id": 3, "pool": "need", "status": "进行中"},
                {"id": 5, "pool": "need", "status": "关闭"}])
    rc, err = run_gate(d, gate)
    ok = rc == 0
    return ok, f"绑定 need#3 进行中 → 期望 exit0，实得 rc={rc}"


def T4(d, gate):
    project(d, [{"id": 5, "pool": "need", "status": "关闭"}])  # 无 context.json
    rc, err = run_gate(d, gate)
    ok = rc == 2 and "bind.missing" in codes(d)
    return ok, f"无 context → 期望 exit2+bind.missing，实得 rc={rc} codes={codes(d)}"


def T5(d, gate):
    bind(d, "need", 5, snapshot="在池")  # 旧快照说在池
    project(d, [{"id": 5, "pool": "need", "status": "关闭"}])  # 池里已关闭
    rc, err = run_gate(d, gate)
    ok = rc == 2 and "bind.stale" in codes(d)
    return ok, f"快照在池但池已关闭 → 期望仍 exit2，实得 rc={rc} codes={codes(d)}"


def T6(d, gate):
    bind(d, "need", 5)
    other = tempfile.mkdtemp(prefix="edit-ctx-gate-other-")
    try:
        os.makedirs(os.path.join(other, "docs", "pool"), exist_ok=True)
        ws = _load_write_state()
        from pathlib import Path
        ws(Path(other) / "docs" / "pool" / "pool-state.json",
           [{"id": 5, "pool": "need", "status": "关闭"}], "local", "now", force=True)
        with open(os.path.join(d, ".claude", "devflow.json"), "w", encoding="utf-8") as f:
            json.dump({"poolDir": _fwd(os.path.join(other, "docs", "pool"))}, f)
        rc, err = run_gate(d, gate)
    finally:
        shutil.rmtree(other, ignore_errors=True)
    ok = rc == 0 and not codes(d)
    return ok, f"poolDir 指向别仓同号 need#5 已关闭 → 期望 exit0 不误拦，实得 rc={rc} codes={codes(d)}"


def T7(d, gate):
    bind(d, "need", 5)
    project(d, [{"id": 5, "pool": "need", "status": "进行中"}])  # 本仓在途
    other = tempfile.mkdtemp(prefix="edit-ctx-gate-other-")
    try:
        os.makedirs(os.path.join(other, "docs", "pool"), exist_ok=True)
        ws = _load_write_state()
        from pathlib import Path
        ws(Path(other) / "docs" / "pool" / "pool-state.json",
           [{"id": 5, "pool": "need", "status": "关闭"}], "local", "now", force=True)
        rc, err = run_gate(d, gate, extra_env={
            "DEVFLOW_POOL_DB": _fwd(os.path.join(other, "docs", "pool", "pool.db"))})
    finally:
        shutil.rmtree(other, ignore_errors=True)
    ok = rc == 0 and not codes(d)
    return ok, f"DEVFLOW_POOL_DB 指向别仓已关闭 → 期望 exit0 不误拦，实得 rc={rc} codes={codes(d)}"


def T8(d, gate):
    # 格式契约：夹具用生产 write_state 生成，闸侧正则必须能从中取出 id/pool/末次 status。
    # 不依赖 exit code，反向副本（旧判据）下同样成立。
    rows = [{"id": 5, "pool": "need", "status": "关闭"},
            {"id": 5, "pool": "bug", "status": "进行中"}]
    project(d, rows)
    text = open(os.path.join(d, "docs", "pool", "pool-state.json"), encoding="utf-8").read()
    line_re = re.compile(r'"id"\s*:\s*(\d+)\s*,\s*"pool"\s*:\s*"([a-z]+)"')
    status_re = re.compile(r'"status"\s*:\s*"([^"]*)"')
    found = {}
    for line in text.splitlines():
        m = line_re.search(line)
        if not m:
            continue
        statuses = status_re.findall(line)
        found[(m.group(1), m.group(2))] = statuses[-1] if statuses else None
    ok = found == {("5", "need"): "关闭", ("5", "bug"): "进行中"}
    return ok, f"write_state 行格式须满足闸侧 id/pool 行首双锚+status 末次，实得 {found}"


def T9(d, gate):
    # kind 白名单：非法/含正则元字符的 kind 不得进入判据，也不得注入正则。
    project(d, [{"id": 5, "pool": "need", "status": "关闭"}])
    results = []
    for kind in ("need.*", "bug|need", "needbug", "NEED", "analysis"):
        bind(d, kind, 5)
        rc, err = run_gate(d, gate)
        results.append((kind, rc, codes(d)))
    ok = all(rc == 0 and not cs for _, rc, cs in results)
    return ok, f"非法 kind 一律 fail-open exit0，实得 {results}"

CASES = [("T1", T1), ("T2", T2), ("T3", T3), ("T4", T4), ("T5", T5),
         ("T6", T6), ("T7", T7), ("T8", T8), ("T9", T9)]

# 反向验证：把修复后的判据换回「读 context.json 快照、终态只提示 exit0」的旧行为。
# 旧块（pristine 0.49.21）：终态只 printf additionalContext + exit 0，不拦不留痕。
OLD_BLOCK = '''if [ -f "$ctx" ]; then
  ctxdata=''
  IFS= read -r -d '' ctxdata < "$ctx" 2>/dev/null || true
  if [[ $ctxdata =~ \\"status\\"[[:space:]]*:[[:space:]]*\\"(关闭|拒绝)\\" ]]; then
    printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"[devflow] stale"}}\\n'
  fi
  exit 0
fi'''


def make_reverse_gate():
    """在临时副本上把新判据块换回旧快照判据，返回副本路径。"""
    src = open(GATE, encoding="utf-8").read()
    # 新块以注释锚开头、以 'fi' 收尾；用 markers 切出替换区间
    start = src.index("# debt#15/#20 终态硬拦截")
    end = src.index("\nprintf '[devflow] 改代码前先确认上下文")
    reverted = src[:start] + OLD_BLOCK + src[end:]
    fd, path = tempfile.mkstemp(prefix="edit-ctx-gate-rev-", suffix=".sh")
    os.close(fd)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(reverted)
    # 副本须与 lib-devflow-bash.sh 同目录才能 source 到留痕库
    dest = os.path.join(PLUGIN, "hooks", "_reverse_gate_tmp.sh")
    shutil.copyfile(path, dest)
    os.remove(path)
    return dest


def main(argv):
    reverse = "--reverse" in argv
    want = [a for a in argv if not a.startswith("--")]
    cases = [(n, fn) for n, fn in CASES if not want or n in want]
    gate = GATE
    rev_path = None
    if reverse:
        rev_path = make_reverse_gate()
        gate = rev_path
        print("== 反向验证：判据换回读快照（T1/T5 应变红）==")
    passed = 0
    reds = []
    try:
        for n, fn in cases:
            d = sandbox()
            try:
                ok, msg = fn(d, gate)
            finally:
                shutil.rmtree(d, ignore_errors=True)
            print(f"[{'PASS' if ok else 'FAIL'}] {n}: {msg}")
            if ok:
                passed += 1
            else:
                reds.append(n)
    finally:
        if rev_path and os.path.isfile(rev_path):
            os.remove(rev_path)
    total = len(cases)
    print(f"\n已测 {passed} 条，共 {total} 条")
    if reverse:
        # 反向模式期望 T1/T5 变红、其余仍绿
        expect_red = {"T1", "T5"} & {n for n, _ in cases}
        ok = set(reds) == expect_red
        print(f"反向验证{'成立' if ok else '不成立'}：期望变红 {sorted(expect_red)}，实际变红 {sorted(reds)}")
        return 0 if ok else 1
    return 0 if passed == total else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))