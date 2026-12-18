---
name: omp-config-backup
description: 备份/还原当前用户的 omp 全局配置（~/.omp：/settings 的 config.yml 等界面/行为设置），备份落在本项目 backups/<时间戳>/，每份独立目录；默认不备份不还原模型与供应商配置（models.yml/models.db/catalog、config.yml 的 modelRoles/providers/cycleOrder/spelling），--include-models 才纳入；密钥自动脱敏，还原时保留已有 token/key 不被掩码覆盖，模型权重不备份而改为还原时下载。用户说「备份 omp 配置 / 还原 omp 配置 / 还原备份 / 迁移 omp 配置」时使用。
---

# omp 全局配置备份与还原

只操作**全局** `~/.omp`（`--home` 可覆盖），**永不**读写项目级 `<cwd>/.omp`、会话历史（`sessions/`、`terminal-sessions/`）或日志/统计 DB。

## 用法

在项目根目录（`zh-cn/`）执行：

```bash
# 备份（默认仅界面/行为配置，不含模型/供应商配置）
bun .claude/skills/omp-config-backup/backup.ts backup
bun .claude/skills/omp-config-backup/backup.ts backup --name before-upgrade
bun .claude/skills/omp-config-backup/backup.ts backup --include-models   # 显式纳入模型/供应商配置

# 查看已有备份
bun .claude/skills/omp-config-backup/backup.ts list

# 还原（先 dry-run 预演，再加 --yes 真正写入；默认保留当前模型/供应商配置）
bun .claude/skills/omp-config-backup/backup.ts restore before-upgrade --dry-run
bun .claude/skills/omp-config-backup/backup.ts restore before-upgrade --yes
bun .claude/skills/omp-config-backup/backup.ts restore backups/20261217-235500 --yes --no-download

# 显式连模型/供应商一起还原（覆盖当前模型配置，慎用）
bun .claude/skills/omp-config-backup/backup.ts restore before-upgrade --yes --include-models
```

可选参数：`--home <dir>`（omp 全局根，默认 `~/.omp`，也读 `OMP_HOME`）、`--omp-bin <path>`（还原时找 omp 可执行文件，也读 `OMP_BIN`）、`--max-file-mb <n>`（备份单文件上限，默认 95）。

模型/供应商开关（备份与还原共用）：
- **默认排除**：`agent/models.yml/yaml/json`、`agent/models.db*`、`agent/cache/models-catalog.bin`、`agent/cache/tiny-models/` 整文件不备份不还原；`agent/config.yml` 的 `modelRoles`/`providers`/`cycleOrder`/`spelling` 按顶层键整块保留目标现值（备份缺该键时追加目标块，不丢键）。隐含不下载模型。
- `--include-models`：显式纳入上述模型/供应商配置（备份收集 + 还原覆盖）。仅在你确实要迁移/回滚模型配置时用。
- `--force-meta`：跨机还原（`manifest.ompHome` ≠ 目标 `--home`）时，默认跳过 `marketplaces.json`、`plugins/installed_plugins.json`、`plugins/omp-plugins.lock.json`（含旧机绝对路径/插件版本，覆盖会清空注册或指向失效目录）；加此开关才强制覆盖。

## 备份内容

| 分类 | 路径（相对 `~/.omp`） |
|---|---|
| 配置（默认） | `agent/config.yml` / `config.yaml`（`/settings` 写入的界面/行为设置，**模型/供应商键默认剔除**）、`agent/settings.json`、`agent/keybindings.*`、`agent/SYSTEM*.md`、`agent/.env`、`.env`、`marketplaces.json`；目录：`agent/agents`、`agent/commands`、`agent/rules`、`agent/prompts` |
| 模型/供应商（默认排除，`--include-models` 才纳入） | `agent/models.yml` / `models.yaml` / `models.json`（自定义 Provider/模型与密钥）、`agent/models.db`（含 `-wal`/`-shm`）、`agent/cache/models-catalog.bin`；**`agent/cache/tiny-models/` 整目录永不备份**（记入 `manifest.requiresDownload`，还原时由 omp 重新下载） |
| 安装的技能/插件（默认排除） | `agent/skills/`、`plugins/`（含插件缓存资产如 playwright-core.tgz）：由 omp/插件市场重新安装，不备份不还原 |
| 明确排除 | 项目级 `.omp/`、`agent/sessions/`、`agent/terminal-sessions/`、`agent/predict/`（含用户输入历史）、`logs/`、`debug/`、`stats.db`、`history.db`、`agent.db`（含 OAuth/登录凭据）、`auth-broker.token`、`memories/`、`blobs/`、`cache/tiny-title-runtime/`、`natives/` |

## 备份目录结构

`backups/` 下每次备份独立子目录（名字 `YYYYMMDD-HHMMSS[-label]/`）：

```text
backups/
  20261217-235500-before-upgrade/
    manifest.json        # 元数据：文件清单/哈希、脱敏文件、requiresDownload（还原时需下载的模型 hint）、sources
    files/               # 按 ~/.omp 相对路径镜像存放（文本配置已脱敏）
      agent/config.yml
      agent/models.yml   # apiKey 已替换为 __OMP_BACKUP_REDACTED__
      ...
    secrets.local.json   # 仅本机生成：脱敏文本的原始内容；被 backups/.gitignore 忽略，禁止提交/推送
```

## 安全与还原规则（必须遵守）

1. **密钥脱敏**：备份时对 `apiKey` / `token` / `secret` / `password` / `credential` / `authorization` / `cookie` / 带凭据 URL 及 `.env` 值替换为 `__OMP_BACKUP_REDACTED__`；原始文本只写进 `secrets.local.json`（gitignore）。**公共仓库只提交脱敏后的 `files/` 与 `manifest.json`，绝不提交 `secrets.local.json`。**
2. **不拿掩码覆盖已有密钥**：还原时若目标文件已存在且脱敏行含占位符，按完整键路径（如 `providers.zhipu.apiKey`，`.env` 按变量名）查目标文件同路径的真实值，非空且非占位符才保留；找不到就保留占位符并在结尾汇总提醒，绝不按行号或首个同名键猜。若备份目录带 `secrets.local.json` 且未加 `--no-secrets`，用其原始内容恢复。
3. **模型默认不备份不还原、权重还原时下载**：模型/供应商配置（`models.yml`/`models.db*`/catalog）与 `config.yml` 的模型键默认整面排除，`--include-models` 才纳入。`agent/cache/tiny-models/` 整目录永不复制（避免只备份一半文件却留下 `.omp-ready` 就绪标记导致 omp 误判已下载），`manifest.json` 的 `requiresDownload` 记录 `modelHint`（如 `lfm2.5-230m`、`smollm`，未知或混合为 `all`）；单文件超过 95 MiB（默认）同样跳过。仅 `--include-models` 还原时自动调用 `omp tiny-models download <hint>` 重新下载（omp 定位顺序：`--omp-bin`/`OMP_BIN` → PATH → `%LOCALAPPDATA%\omp\omp.exe` → `dist/omp-zh.exe`；都找不到则打印手动命令）；加 `--no-download` 可跳过。`tiny-title-runtime`、`natives`、`memories` 同样不备份，由 omp 需要时重新获取。
4. **还原会覆盖配置**：还原前先退出正在运行的 omp（避免覆盖活动 SQLite/WAL 与配置文件），完成后重启；默认必须加 `--yes`，不确定先 `--dry-run` 列出将写入的文件与待下载模型。加 `--no-secrets` 可强制忽略本地 `secrets.local.json`（只做脱敏还原 + 保留现有密钥）。
5. **登录凭据不在备份内**：OAuth/登录凭据存于 `agent.db`（及可能的 `auth-broker.token`），为避免泄露不纳入备份；换机还原后需在 omp 中重新 `/login`。
6. **模型/供应商默认保留**：还原默认不覆盖任何模型/供应商文件，且 `config.yml` 的 `modelRoles`/`providers`/`cycleOrder`/`spelling` 按顶层键整块保留目标现值（这些是非密钥键，`mergeSanitized` 的占位符保留不保护它们；备份缺该键时追加目标块，不丢键）。备份里指向旧供应商的 `modelRoles`（如 `cc-switch-*`）不会盖坏当前路由。`--include-models` 才整面覆盖。跨机元数据默认跳过，`--force-meta` 才覆盖。

## 典型流程

- 升级/大改 `/settings` 前：`backup --name before-upgrade` → 改配置；出问题：`restore before-upgrade --yes` 重启 omp（模型/供应商默认不动）。
- 换机迁移：把 `backups/<某次>/` 带过去（含 `secrets.local.json` 或手动补密钥）→ `restore <备份目录> --yes`；模型/供应商默认保留目标现值，要连模型一起迁才加 `--include-models`（模型权重在还原末尾自动下载）。
- 推送 GitHub 前检查：`git status --short backups/` 不得出现 `secrets.local.json`；提交信息注明脱敏备份。

## 备份入库与 git push

备份目录在本仓库 `backups/` 下，可直接随仓库提交推送。**只提交脱敏后的 `files/` 与 `manifest.json`，绝不提交 `secrets.local.json`**（已被 `backups/.gitignore` 的 `*/secrets.local.json` 忽略）。

```bash
# 1. 生成备份（默认不含模型/供应商配置）
bun .claude/skills/omp-config-backup/backup.ts backup --name before-upgrade

# 2. 确认无密钥残留（应无输出）
git grep -I -l '<你的真实apiKey>' -- backups/<备份名>/files/
git check-ignore backups/<备份名>/secrets.local.json   # 应输出该路径=已忽略

# 3. 只 add 该备份目录（禁 git add -A，避免带入无关改动）
git add backups/<备份名>/
git commit -m "chore(backups): 入库脱敏备份 <备份名>"

# 4. 推送
git push origin main
```

**push 失败兜底**：本机系统 Git 可能出现「status/fetch 正常、唯独 push 误报 `not a git repository`」的已知故障（libexec 被第三方 dll 污染）。此时走 `github-api-push` skill：先换干净 MinGit 直推（`-C 仓库绝对路径` + `http.sslBackend=openssl` + 代理），仍不行再用 GitHub REST API 重放本地提交（blob→tree→commit→PATCH ref，`force=false` 快进）。详见该 skill。

## 事实备忘

- 脚本：`.claude/skills/omp-config-backup/backup.ts`（Bun，无第三方依赖）。
- 还原写入位置：`--home`（默认 `~/.omp`）；只写备份内存在的文件，不删除其他文件。
- `omp` 定位顺序：`--omp-bin` / `OMP_BIN` → `PATH` 上的 `omp` → `%LOCALAPPDATA%\omp\omp.exe` → 本仓库 `dist/omp-zh.exe`。
- `manifest.json` 关键字段：`files` 清单与哈希、`redactedFiles`、`requiresDownload[{path, kind, size, modelHint}]`、`sources`。
