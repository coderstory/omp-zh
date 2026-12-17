---
name: omp-config-backup
description: 备份/还原当前用户的 omp 全局配置（~/.omp：/settings 的 config.yml、模型配置 models.yml、models.db、已下载 tiny 模型等），备份落在本项目 backups/<时间戳>/，每份独立目录；密钥自动脱敏，还原时保留已有 token/key 不被掩码覆盖，过大模型不备份而改为还原时下载。用户说「备份 omp 配置 / 还原 omp 配置 / 还原备份 / 迁移 omp 配置」时使用。
---

# omp 全局配置备份与还原

只操作**全局** `~/.omp`（`--home` 可覆盖），**永不**读写项目级 `<cwd>/.omp`、会话历史（`sessions/`、`terminal-sessions/`）或日志/统计 DB。

## 用法

在项目根目录（`zh-cn/`）执行：

```bash
# 备份（默认含配置 + 模型配置/已下载 tiny 模型）
bun .claude/skills/omp-config-backup/backup.ts backup
bun .claude/skills/omp-config-backup/backup.ts backup --name before-upgrade
bun .claude/skills/omp-config-backup/backup.ts backup --no-models        # 仅配置，不含模型缓存

# 查看已有备份
bun .claude/skills/omp-config-backup/backup.ts list

# 还原（先 dry-run 预演，再加 --yes 真正写入）
bun .claude/skills/omp-config-backup/backup.ts restore before-upgrade --dry-run
bun .claude/skills/omp-config-backup/backup.ts restore before-upgrade --yes
bun .claude/skills/omp-config-backup/backup.ts restore backups/20261217-235500 --yes --no-download
```

可选参数：`--home <dir>`（omp 全局根，默认 `~/.omp`，也读 `OMP_HOME`）、`--omp-bin <path>`（还原时找 omp 可执行文件，也读 `OMP_BIN`）、`--max-file-mb <n>`（备份单文件上限，默认 95）。

## 备份内容

| 分类 | 路径（相对 `~/.omp`） |
|---|---|
| 配置 | `agent/config.yml` / `config.yaml`（`/settings` 写入的全局设置）、`agent/settings.json`、`agent/models.yml` / `models.yaml` / `models.json`（自定义 Provider/模型与密钥）、`agent/keybindings.*`、`agent/SYSTEM*.md`、`agent/.env`、`.env`、`marketplaces.json`；目录：`agent/skills`、`agent/agents`、`agent/commands`、`agent/rules`、`agent/prompts`、`plugins` |
| 模型 | `agent/models.db`（含 `-wal`/`-shm`）、`agent/cache/models-catalog.bin`、`agent/cache/tiny-models/` |
| 明确排除 | 项目级 `.omp/`、`agent/sessions/`、`agent/terminal-sessions/`、`agent/predict/`（含用户输入历史的预测状态）、`logs/`、`debug/`、`stats.db`、`history.db`、`agent.db`、`memories/`、`blobs/`、`cache/tiny-title-runtime/`、`natives/` |

## 备份目录结构

`backups/` 下每次备份独立子目录（名字 `YYYYMMDD-HHMMSS[-label]/`）：

```text
backups/
  20261217-235500-before-upgrade/
    manifest.json        # 元数据：文件清单/哈希、脱敏文件、skippedLarge（待还原时下载的模型）、sources
    files/               # 按 ~/.omp 相对路径镜像存放（文本配置已脱敏）
      agent/config.yml
      agent/models.yml   # apiKey 已替换为 __OMP_BACKUP_REDACTED__
      ...
    secrets.local.json   # 仅本机生成：脱敏文本的原始内容；被 backups/.gitignore 忽略，禁止提交/推送
```

## 安全与还原规则（必须遵守）

1. **密钥脱敏**：备份时对 `apiKey` / `token` / `secret` / `password` / `credential` / `authorization` / `cookie` / 带凭据 URL 及 `.env` 值替换为 `__OMP_BACKUP_REDACTED__`；原始文本只写进 `secrets.local.json`（gitignore）。**公共仓库只提交脱敏后的 `files/` 与 `manifest.json`，绝不提交 `secrets.local.json`。**
2. **不拿掩码覆盖已有密钥**：还原时若目标文件已存在且脱敏行含占位符，优先保留目标文件该 key 的真实值（同机已有 token/key 不被覆盖）；若备份目录带 `secrets.local.json` 且未加 `--no-secrets`，用其原始内容恢复。仍未填充的占位符会汇总警告，需到 omp 中补填。
3. **过大的模型不备份**：单文件超过 95 MiB（默认）不复制，记入 `manifest.json` 的 `skippedLarge`（含 `modelHint`，如 `lfm2.5-230m`、`smollm`）。还原时自动调用 `omp tiny-models download <hint>` 重新下载（找不到 omp 会打印手动命令）；加 `--no-download` 可跳过。`tiny-title-runtime`、`natives` 同样由 omp 在需要时自动重新获取。
4. **还原会覆盖配置**：默认必须加 `--yes`；不确定先 `--dry-run` 列出将写入的文件与待下载模型。加 `--no-secrets` 可强制忽略本地 `secrets.local.json`（只做脱敏还原 + 保留现有密钥）。

## 典型流程

- 升级/大改 `/settings` 前：`backup --name before-upgrade` → 改配置；出问题：`restore before-upgrade --yes` 重启 omp。
- 换机迁移：把 `backups/<某次>/` 带过去（含 `secrets.local.json` 或手动补密钥）→ `restore <备份目录> --yes`；模型会在还原末尾自动下载。
- 推送 GitHub 前检查：`git status --short backups/` 不得出现 `secrets.local.json`；提交信息注明脱敏备份。

## 事实备忘

- 脚本：`.claude/skills/omp-config-backup/backup.ts`（Bun，无第三方依赖）。
- 还原写入位置：`--home`（默认 `~/.omp`）；只写备份内存在的文件，不删除其他文件。
- `omp` 定位顺序：`--omp-bin` / `OMP_BIN` → `PATH` 上的 `omp` → `%LOCALAPPDATA%\omp\omp.exe`。
