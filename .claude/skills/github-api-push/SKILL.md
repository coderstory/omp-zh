---
name: github-api-push
description: 推送本地提交到 GitHub。本机直推必败（系统 git 与 MinGit 均误报 not a git repository），直接走 REST API 重放，勿试直推。触发：push / 推送 / 同步 GitHub / push 失败。
---

# GitHub 推送（直接执行，勿长篇排查）

脚本：`scripts/replay_commits.py`（纯 stdlib，token 自动从 Windows 凭据库取，**绝不 echo token**）。

## API 重放（唯一路线，一条命令；本机直推必败，勿试 git push / MinGit）

```bash
python -I .claude/skills/github-api-push/scripts/replay_commits.py --mode auto --proxy http://127.0.0.1:10808
```

`--repo`/`--branch` 缺省自动从 `git remote origin` + 当前分支推导，无需手填。

- 代理端口先探：`curl -s -o /dev/null -w '%{http_code}' --proxy http://127.0.0.1:<端口> https://api.github.com` → 200 即用；本机常见 10808。
- 脚本自动：取 token → 比对远端基准 → 逐提交增量重放（blob→tree→commit）→ 末次 PATCH ref（force=false）。
- 成功输出 `DONE https://github.com/<repo>/commit/<sha>`。

## 推完对齐本地（保留工作区）

```bash
git fetch origin && git reset --mixed origin/<分支>
```

远端 sha ≠ 本地（API 重放新 sha，内容全等）。**用 --mixed 不用 --hard**，避免丢未提交改动。

## 已知坑（照做即可）

- **大 blob（>~100KB）经代理可能 rc52/55**：脚本已带 3 次重试 + 300s 超时；仍失败就把大文件（插件缓存 tgz/docx 等）剔出提交再推，别硬试。
- **git push 误报 not a git repository**（status/fetch 正常）：本机系统 Git 已知故障，别深挖，直接用上面 API 重放。
- **中文 commit message**：脚本从 git log 读、JSON ensure_ascii 出网，不会乱码；勿走命令行参数传中文。
- **禁 force**：PATCH ref 一律 force=false，非快进必失败。

## 善后

报 commit URL + 基准 sha 一行；清理 `scripts/payload.json`。
若曾把 token 明文打进输出，提醒用户轮换凭据。
