---
title: Gemini Desktop ↔ Local DSH Zero-LLM MCP Bridge
---
# Gemini Desktop ↔ 本地 DSH 零额度 MCP 桥接服务

让官方 **Google Gemini Desktop**（使用网页端 Gemini 订阅额度充当唯一思考大脑）通过 **OAuth 2.1 + Tailscale Funnel 免费 HTTPS** 驱动本机 **DeepSeek Harness (`dsh`)** 文件工具与历史检索。工作区分为“可读可改”和“只读不改”：默认原地修改立即生效，同工作区自动复用任务、无需显式收尾；逐文件备份支持撤销，Git 另存编辑前私有快照。需要隔离时可配置外部 Worktree。**0 DeepSeek Token 消耗，无需配置大模型 API Key**。

## 重要数据边界与隐私提示

> [!WARNING]
> **被读取的本地数据会发送到 Google 云端**：本桥接以 Google 云端 Gemini 作为唯一思考大脑，通过 `dsh_inspect`、`dsh_codegraph`、`dsh_skill`、`dsh_review`、`dsh_history` 读取的本地文件内容、代码片段、技能正文与历史对话都会经 HTTPS 发送至 Google 服务器处理。
>
> 1. 敏感文件名黑名单（`.env`、`*.key` 等）与输出脱敏正则仅是防误漏护栏，**请勿将存放商业机密或未规范存放密钥的目录加入 `config.yaml` 白名单**。
> 2. 若开启 `enable_pwsh`，Windows `WRITE_RESTRICTED` 沙盒**仅限制写入，不限制读取当前 Windows 账户的其他文件并联网**；在不可信仓库中还存在恶意提示注入诱导读取并外传文件的风险，请仅在完全信任的工作区按需开启。

---

## 一键交给 AI Agent 自动安装（推荐）

下载或 `git clone` 本仓库后，在项目根目录打开你常用的编程 Agent（**Claude Code / Codex / Antigravity / Cursor / Windsurf** 等），直接复制发送下面这段话即可由 Agent 全自动完成环境检查、编译测试、零额度环境初始化、隧道配置与证书预热（仅在需要你登录账号和粘贴本机审批密钥时停下请你点选）：

```text
请先完整阅读当前仓库根目录的 AGENTS.md，严格按其中的安全红线、7 步自动化安装流水线和十二大避坑指南帮我在本机完成 gemini-dsh-bridge 的安装、测试、零额度 dsh profile 初始化、Tailscale Funnel 公网 HTTPS 预热与正式桥接服务启动，并在需要我本人网页登录或粘贴本机 .env 审批密钥时给出明确提示。全程不要在对话或日志中输出 .env 里的任何密钥明文。
```

> Agent 专用执行规范与完整排障细节见 **[AGENTS.md](./AGENTS.md)**。

---

## 核心特性

- **0 额外开销 & 0 DeepSeek 额度**：Tailscale Personal 免费计划提供 `*.ts.net` 公网 HTTPS 与自动签发 TLS 证书；`config/bridge.patch.yml` 在独立 `gemini-bridge` profile 下彻底禁用全部 14 个大模型、联网、遥测、外部 MCP、任务唤醒和持久化插件，`dsh` 仅作为本地纯内存工具与沙盒运行时工作，绝不触碰你日常使用的 `desktop` profile。
- **两档权限与分档命令控制**：`read_only` 只允许查阅文件，`read_write` 才能创建编辑任务；两档可在各自块内独立配置 `enable_pwsh` 控制 PowerShell 执行权限（嵌套条目按最长路径匹配，同路径只读优先）。配置热加载失败时保留旧快照供读取，同时熔断编辑与命令。
- **默认原地直改与双兜底**：Git 根目录及子目录、普通或无提交目录均支持 `edit` / `write` / 宿主级 `delete`，改动立即可见。首次触碰保存原始字节到外部 `inplace-<id>/blobs/`，删除还记录原目录结构。`discard` 的唯一还原来源是逐文件备份；Git 私有快照 `refs/gemini/snap/<id>` 只供审阅与人工恢复，包含编辑前已有未提交改动，不改变真实索引、HEAD、分支或 stash，也不执行过滤器与钩子。
- **隐式任务与自动回收**：同工作区不传 `task_id` 自动复用原地任务，父子目录仍互斥。无需调用 `dsh_finish`；默认闲置 48 小时或总备份超过 256 MiB 时自动按 `keep` 收尾，保留改动并清理备份，**之后不能再 discard**。后台作业、使用中的锁、移出白名单和配置错误会阻止回收。
- **可选 Git Worktree 隔离**：`git_mode: worktree` 或 `worktree_workspaces` 为有提交的 Git 根目录开启外部隔离副本，固定真实 `gitdir` 并禁用钩子等执行入口。此模式仍须显式收尾：`keep` 生成快照分支但不合并，`discard` 清理副本与分支。
- **敏感路径与凭据双端拦截**：硬性禁入磁盘根目录、用户主目录、`~/.dsh`、`~/.ssh`、`~/.claude`、`~/.codex`、`~/.gemini` 与桥接自身目录；入参与搜索结果过滤 `.env`、`*.pem`、`*.key`、`.credentials.yaml`、`*secret*`、`.git/**`，审计仅记录元数据与耗时。仓库默认提交的 `config.yaml` 保持空白名单与命令关闭；部署前请在本机按实际授权填写。
- **全版本多帧 Zstd 历史只读检索**：原生支持逐帧解码 `~/.dsh/sessions` 下的多帧 `.jsonl.zstd` 与 `.jsonl`（`v0~v4+` 自动取最高版本去重、容忍尾部未刷盘残缺帧），自动折叠长思考过程并对密钥令牌做 `[REDACTED]` 脱敏。
- **针对 Google 云端实测调优的 OAuth 2.1 网关**：内置 RFC 9728 资源发现、RFC 8414 授权服务发现、RFC 7591 动态客户端注册（DCR）、PKCE `S256`、默认 **4 小时访问令牌 + 30 天滑动刷新令牌单次轮换**、**首次绑定完成后自动收紧新客户端注册**、**15 分钟自动清理过期未激活客户端**、可配置安全白名单回调正则、磁盘仅存 SHA-256 哈希、全局审批互斥与指数退避防爆破；启动时自动校验 Node.js / `@modelcontextprotocol/sdk` / `dsh` 版本与接口契约，已原生兼容 Google Gemini 动态回调地址格式、`client_secret_post/basic` 混合换票及 Edge 隐私防跟踪策略。

---

## 人工快速安装步骤（Windows 10/11 64-bit）

### 1. 前置依赖
- **Node.js `>= 24.0.0`**（需内置 `node:zlib` Zstd 支持）
- **Git for Windows**（原生 `git.exe` 在 `PATH` 中）
- **DeepSeek Harness CLI (`dsh`)**（已安装且命令行可执行 `dsh --version`，无需登录或配置 DeepSeek API Key）
- **Tailscale Windows 客户端**（免费 Personal 账号即可；若用 `winget` 下载缓慢，详见 [AGENTS.md](./AGENTS.md) 避坑第 1 条）

### 2. 安装构建、跑通测试并初始化零额度环境

在项目根目录打开 PowerShell：

```powershell
npm install
npm run build
npm test
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\init_env.ps1
```

`init_env.ps1` 会在本机生成带强随机 32 字节密钥的 `.env`（不向终端输出任何密钥），创建独立的 `%USERPROFILE%\.dsh\profiles\gemini-bridge`，并通过 `--dump-config` 逐项确认全部大模型与外联插件已禁用。

### 3. 开启 Tailscale Funnel 并预热 HTTPS 证书

1. 登录 Tailscale 客户端后，在终端执行：
   ```powershell
   & "C:\Program Files\Tailscale\tailscale.exe" funnel --bg --yes 8787
   ```
   首次使用若终端提示 `Funnel is not enabled on your tailnet` 并给出 `https://login.tailscale.com/f/funnel?node=...` 链接，在浏览器点开点击 **Enable Funnel** 即可自动完成开启。
2. 将终端显示的 `https://<你的机器名>.<你的tailnet>.ts.net`（**末尾不要带 `/` 或 `/mcp`**）填入本机 `.env` 的 `PUBLIC_BASE_URL=`。

### 4. 启动正式桥接服务并预热证书

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start_bridge.ps1
```

首次开启 Funnel 后，先在另一个终端运行一次公网自检以触发 Let's Encrypt 免费证书签发（首次约需 10~20 秒）：

```powershell
curl.exe -i --max-time 45 https://<你的机器名>.<你的tailnet>.ts.net/.well-known/oauth-protected-resource
```

看到返回 `HTTP/1.1 200 OK` 即表示公网 HTTPS 隧道已就绪。

### 5. 在 Gemini Desktop 中绑定

1. 打开 **Gemini Desktop** → 点击 **左侧栏“自定义”**（英文版为 *Customize*）→ 切换到顶部 **“关联应用”**（*Connected apps*）标签页 → 点击 **“创建自定义应用”**。
2. 在“MCP 服务器网址”填入：
   ```text
   https://<你的机器名>.<你的tailnet>.ts.net/mcp
   ```
   点击“下一步” → 勾选风险知情框点“关联” → 在 Google 账号关联页点“同意并继续”。
3. 浏览器会自动弹出本机中文授权确认页（“允许 Gemini 访问本机桥接？”）：打开本机 `.env` 文件，复制 `ADMIN_APPROVAL_SECRET=` 后面的 64 位字符粘贴进去，点击 **确认授权** 即可自动跳回完成绑定！
4. **开启只读工具静默免弹窗**。在连接器网页设置详情页（`https://gemini.google.com/customize/connectors` 或桌面端“自定义 → 关联应用”详情页）选择 **“始终允许（Always allow）”**。已启用且声明 `readOnlyHint: true` 的工具即可静默执行，全部开启时最多 8 个。触发 `dsh_edit`、`dsh_finish`、`dsh_pwsh`、`dsh_job_kill` 或 `dsh_ghost_act` 时，**在聊天确认卡片只点“允许一次（Allow once）”**，以免 Gemini 将网页设置退回“每次询问”。升级工具 Schema 或启用 Ghost 后，若 Gemini 仍使用旧工具列表，请移除旧连接，检查 `https://myaccount.google.com/linkedapps` 中的同名残留记录，本机启用注册锁时使用 `npm run clients:revoke -- --all` 解锁，再重新关联以刷新工具缓存。

---

## 暴露的 MCP 工具一览

默认暴露 **8 个基础工具**，包含 6 个只读工具和 2 个需确认的写工具。任一档开启 `enable_pwsh` 增加 3 个命令工具。开启 `ghost.enabled` 增加只读的 `dsh_ghost_see`，再开启 `ghost.allow_actions` 增加需确认的 `dsh_ghost_act`。最多暴露 **13 个工具**，其中 8 个只读免弹窗、5 个写操作需确认。关闭 `skills.enabled` 会隐藏 `dsh_skill`。

| 工具名 | 默认启用 | 只读免确认 (`readOnlyHint`) | 说明 |
| --- | --- | --- | --- |
| `workspace_list` | 是 | 是 | 返回权限、`default_workspace` 默认工作区与选区规则、Git 状态、编辑模式、命令沙盒与安全边界、未收尾任务（含分支/快照/备份路径、冲突与恢复状态）及未索引托管目录提示；个别目录异常独立提示 |
| `dsh_codegraph` | 是 | 是 | 只读查询白名单项目内的 `.codegraph/` 索引，一次返回相关符号源码与调用链（省略 `workspace` 时使用 `default_workspace`；无 Shell 直接调用、不越界向上查找父目录索引、自动屏蔽敏感文件片段） |
| `dsh_inspect` | 是 | 是 | 浏览原目录或指定任务的实际编辑目录，最多 16 项 `glob` / `grep` / `read`（省略 `workspace` 时优先按 `task_id` 定位，否则使用 `default_workspace`；单批耗时接近 25 秒或输出接近 96KB 提前截断并提示续查起点）；带 `task_id` 登记已读版本 |
| `dsh_edit` | 是 | 否 | 可写目录最多 16 项操作；默认原地直改，同工作区省略 `task_id` 自动复用；省略 `workspace` 时优先按 `task_id` 定位，否则使用 `default_workspace`；非空目录删除须 `recursive: true`，嵌套只读目录及其他仓库不可修改 |
| `dsh_review` | 是 | 是 | 分页审阅逐文件差异、删除与外部改动；Git 原地任务另列相对私有快照的其他变化，仅路径、最多 200 项并隐藏敏感项；Worktree 删除正文仅显示状态与统计 |
| `dsh_finish` | 是 | 否 | 原地模式可选：`keep` 保留并清理双备份，不创建提交；`discard` 无冲突恢复文件及原有空目录；Worktree 仍须显式保留快照分支或放弃副本 |
| `dsh_history` | 是 | 是 | 只读列出（`list`）或按 96KB 分页读取（`read`）本机 `~/.dsh/sessions` 历史对话（默认仅限白名单工作区） |
| `dsh_skill` | 是 | 是 | 只读列出、搜索、加载 `.agents/skills` 技能正文或附属参考文件；支持 `list` / `load` / `read_file` 与 `page` 分页，不创建 Agent、不执行脚本 |
| `dsh_pwsh` | 否 | 否 | 按档位开关执行命令（可传 `task_id` 或 `workspace`，两者均省略时使用 `default_workspace`）；Git 原地任务及免任务已提交 Git 根/子目录一律只读沙盒，Worktree 副本和普通/无提交可写目录用可写沙盒；Windows 沙盒仅限制写入，不限制读取当前账户其他文件与联网，且命令改动不在编辑回滚范围内；前台最多等 30 秒，超时转后台返回 `job_id` |
| `dsh_job` | 否 | 是 | 只读列出（`list`）或轮询增量输出（`output`）仍在白名单内任务或无任务命令的后台作业（任一档位开启 `enable_pwsh` 时暴露） |
| `dsh_job_kill` | 否 | 否 | 停止本桥接所属后台作业；即使目标工作区已移出白名单或配置热加载失败，仍可执行止损（任一档位开启 `enable_pwsh` 时暴露） |
| `dsh_ghost_see` | 否 | 是 | 查看本机窗口、界面元素和截图。用 `tool="ghost_schema"` 查询参数，`ghost_window` 在此入口仅列出窗口 |
| `dsh_ghost_act` | 否 | 否 | 经确认操作已打开的桌面窗口。用 `ghost_stop` 立即中断本桥接的 Ghost 操作，`scope` 固定为 `process` |

---

## 日常配置热更新与运维

### 本机桌面观察与操作（Ghost）

```yaml
ghost:
  enabled: false
  allow_actions: false
  binary: "~/.agents/tools/ghost/ghost-mcp.exe"
  call_timeout_ms: 25000
  idle_shutdown_minutes: 10
  max_image_kb: 1536
```

将 `enabled` 设为 `true` 后，首次观察才启动本机 Ghost。`binary` 可填写本机盘符绝对路径、`~/` 或以 `%VAR%` 开头的路径，目标须为桥接目录、托管区和工作区白名单之外的 `.exe` 文件。`call_timeout_ms` 支持 1000–40000 毫秒，`idle_shutdown_minutes` 支持 0–1440 分钟，0 表示关闭空闲回收。`max_image_kb` 支持 64–4096 KB，每次最多回传 4 张通过格式检查的截图。关闭 `enabled` 后，工具列表热更新，巡检会回收子进程。

桥接启动子进程时固定 `GHOST_SHELL=off` 和 `GHOST_FOCUS_POLICY=background`，只放行约定的桌面工具。程序启动、Shell、剪贴板、浏览器及网络请求均被拒绝。桌面观察仍能看到当前账户可见的界面，截图可能包含聊天、文档或凭据，并会传到 Gemini 云端。查看敏感窗口前可设 `include_images=false`。操作超时后先调用 `dsh_ghost_see` 确认窗口状态，再决定是否重复操作。

### 本地技能（`.agents/skills`）只读加载

默认开启、免配置，从 `~/.agents/skills/<技能目录>/SKILL.md` 发现技能。仅接入 `.agents/skills`，不接入 `.claude/skills`、`.codex/skills` 或 `.dsh`；`skills.user_dir` 指向这些禁入目录、用户主目录、盘符根或桥接项目时会拒绝加载。用户技能目录不存在时返回空列表，不创建目录。

`dsh_skill(action="list", query="关键词")` 搜索名称、简介与适用场景；`action="load", name="技能名称"` 按需读取正文；`action="read_file", name="技能名称", file_path="references/guide.md"` 只读查看附属文件，三者均支持 `page`。指定白名单内的 `workspace` 时，仅扫描该目录自己的 `.agents/skills`，同名技能覆盖用户级技能，不向父目录查找；工作区技能只作流程参考，不能授予额外权限。

技能库严格只读，不修改技能文件，也不直接执行脚本。有效 frontmatter 需含 `name`、`description`；`disable-model-invocation: true` 的技能不列出且拒绝加载。路径越界、外部软链、敏感文件和二进制读取均被拦截，正文沿用桥接统一脱敏与 96KB 分页。`SKILL.md` 上限 256KB，附属文件上限 1MB，清单递归最多三层、最多展示 60 项。

以下为可选配置示例（无需添加也可使用；保存后热加载）：

```yaml
skills:
  enabled: true
  user_dir: "~/.agents/skills"
  workspace_skills: true
```

设为 `enabled: false` 会隐藏工具并拒绝直接调用；`workspace_skills: false` 仅关闭工作区扫描，传入的 `workspace` 仍须通过白名单与禁入校验。配置热加载失败时保留旧快照的只读技能访问，写入与命令继续熔断。

## 使用注意事项与后续待优化项（与本地原生 Agent 的差异）

1. **默认原地直改，收尾可选**：修改立即落盘；自动复用任务并保存逐文件备份，Git 另存私有快照。闲置或超容量自动保留并释放备份，之后无法撤销；需要长期保留撤销能力时可调大期限。可选 Worktree 保持显式收尾与人工合并。
2. **严格受限于 `config.yaml` 白名单通行证**：
   - **现状与注意事项**：桥接器仅能访问 `config.yaml` 中显式列入 `read_write` 或 `read_only` 的目录（保存即热生效，无需重启服务），无法像本地全局 Agent 那样随意跨任意未授权目录读写。
   - **待优化方向**：探索更便捷的工作区授权管理体验（如命令行快捷增删白名单路径与状态巡检脚本）。
3. **分任务并发调度与前台超时自动转后台（云端单主脑）**：
   - **现状与注意事项**：纯读取（`workspace_list`、`dsh_codegraph`、`dsh_skill`、`dsh_history`、免任务 `dsh_inspect`）与后台任务查询/终止（`dsh_job` / `dsh_job_kill`）完全不排队；同一工作区的修改和命令排队，最多等待 8 秒，超时返回 `WORKSPACE_BUSY` 提示稍后重试；不同任务（及不同工作区）可以并发执行。`dsh_pwsh` 前台最多等待 `timeout_ms`（≤30 秒），超时未结束会自动转入后台继续运行并返回 `job_id`，通过只读 `dsh_job` 静默轮询输出或通过 `dsh_job_kill` 停止。受限之处在于云端 Gemini 本身仍是单个主脑，不会自行派生多个独立子代理。
   - **待优化方向**：进一步提升多窗口协作提示，以及可选 Worktree 保留分支的人工清理指引。

### 设置两档白名单与命令权限（无需重启服务）
编辑 `config.yaml` 中的 `allowed_workspaces` 并保存，下一次工具请求即自动热加载生效（仓库默认 `config.yaml` 为空白名单且关闭命令）：

```yaml
allowed_workspaces:
  read_write:
    # 注意：开启后允许命令执行；Windows WRITE_RESTRICTED 沙盒仅限制写入，不限制读取当前账户其他文件与联网。
    # 普通/无提交可写目录中，命令自行产生的文件改动不在 dsh_edit 备份回滚范围内（无法用 discard 自动撤销）。
    enable_pwsh: false
    paths:
      - "C:/Projects/YourRepo"
      - "C:/Projects/PlainFolder"
  read_only:
    # 注意：即使在只读档开启 enable_pwsh，Windows 沙盒也仅限制写入，命令仍可读取当前 Windows 账户的其他文件并联网；
    # 请勿将“只读档 + enable_pwsh: true”等同于隔离读取，仅在明确接受该边界时开启。
    enable_pwsh: false
    paths:
      - "C:/Documents"
      - "C:/Projects/YourRepo/reference"

# 可选：未指定工作区时，dsh_inspect / dsh_edit / dsh_pwsh / dsh_codegraph 默认使用的工作空间（须已存在且位于上方白名单内；留空或省略表示不设默认工作区）
default_workspace: "C:/Projects/PlainFolder"
```

空子键或 `null` 按空数组处理；旧写法依然兼容读取。目录必须已存在；配置 `default_workspace` 后，未指定项目时省略 `workspace` 会自动回落到该目录（支持热更新；`dsh_skill` 与 `dsh_history` 保持原语义不受影响）；在同一聊天窗口选定其他项目后，由 Gemini 对话上下文在后续调用中显式传入该项目路径（或活跃 `task_id`），多聊天窗口互不串台。Git 子目录默认可原地编辑，快照仅限该子目录，Worktree 模式则须使用仓库根目录。任务创建后切回只读仍可读取、审阅、收尾；移出白名单暂停访问并停止自动回收，重新加入后可收尾。配置热更新只影响新建任务的模式，既有原地任务仍自动复用。

`isolation` 的五个可选配置（旧的两个必填键无需改动）：

```yaml
isolation:
  worktree_root: "%LOCALAPPDATA%/gemini-dsh-bridge/worktrees"
  branch_prefix: "task/gemini-"
  git_mode: "in_place"                  # 或 worktree
  worktree_workspaces: []                # 目录须存在且位于可写白名单内
  implicit_task_ttl_hours: 48             # >0 且不超过 8760
  max_backup_total_mb: 256                # 整数 1～65536，建议至少 64
  max_git_snapshots_per_repo: 10          # 整数 1～100
```

启动恢复后、每十分钟及编辑/收尾后（最短间隔一分钟）巡检。先回收过期原地任务，再按最近使用时间回收，容量降至上限九成。快照数量超限先清一小时以上的孤儿引用，再仅摘除最旧任务快照，逐文件备份继续保留；Worktree 不自动回收。`workspace_list` 统一返回编辑模式、实际命令沙盒与安全边界警示、未收尾任务（含分支/工作树路径或备份目录、备份统计、冲突与恢复状态、闲置剩余期限、私有快照摘要）以及未索引遗留托管目录提示。

### 版本基线与分层验证状态

为区分历史真机联调、离线自动化测试与本机静态改动，按版本分层记录如下：

| 维度 | 对应版本 / 范围 | 验证方式 | 当前状态 |
| --- | --- | --- | --- |
| 基础桥接与真机全链路联调 | `gemini-dsh-bridge 0.1.0` / Windows 11 64-bit / Node.js `v24.15.0` / `dsh 0.1.5-rc.1` / Gemini Desktop `1.24.1` | 真实 Tailscale Funnel + OAuth 2.1 绑定 + Gemini Desktop 实测 | 历史联调已通过（见 [AGENTS.md](./AGENTS.md) 避坑记录） |
| 两档权限、原地直改+私有快照、双模式 `delete`、本地 `.agents/skills` | 当前工作区源码与 `tests/bridge.test.ts` | TypeScript 编译 + 离线自动化测试（含真实 Windows Git、模拟 `dsh` 上下文） | 2026-12-10 本机 `npm run build` 与 `npm test` 通过（112 项：111 通过、0 失败、1 项非管理员无文件软链跳过） |
| 统一恢复视图与命令边界提示 | `workspace_list` 恢复状态/备份路径/未索引目录与 `pwsh_boundary` | TypeScript 编译 + 离线自动化测试 + 静态审查 | 2026-12-10 离线测试已通过；真实 Windows ACL 写入拦截与 Gemini Desktop 端到端联调待部署机实测确认 |
| 公网安全默认收紧、客户端管理脚本与依赖兼容保险丝 | OAuth 4h/30d TTL、首次绑定锁定 DCR、`manage_clients`、`compat_check`、`mapDshToolError` 与文档对齐 | TypeScript 编译 + 离线自动化测试 + 独立代码审查 | 2026-12-10 本机 `npm run build` 与 `npm test` 已通过（118 项：117 通过、0 失败、1 项非管理员无文件软链跳过）；真机 Gemini Desktop 端到端联调待部署机试用确认 |
| MCP 工具只读注解与后台作业读写分离 | 全量工具 `annotations`（`readOnlyHint` 等 4 项布尔提示）、`mcp.registerTool` 挂载、`dsh_job`（只读 `list`/`output`）与 `dsh_job_kill`（止损终止）拆分 | TypeScript 编译 + 离线自动化测试 + `open-code-review` 审查 | 2026-12-11 本机 `npm run build` 与 `npm test` 已通过（119 项：118 通过、0 失败、1 项非管理员无文件软链跳过）；待重新绑定 Gemini 刷新缓存的工具 Schema |

### 原地备份模式的已知限制

- 修改直接写入原目录，支持文件写入、替换及宿主级文件/目录 `delete`；可用于清理沙盒因缺少受限 SID 权限而无法移除的工作区内临时目录，例如 PyInstaller `_MEI*`。目录非空必须传 `recursive: true`；禁止删除工作区根。不是整个工作区快照，不提供跨文件事务。
- 删除前完整预检子树；敏感文件、嵌套 `.git`、只读子目录、链接/目录联接、跨卷挂载与特殊文件一律拦截，原地文件还拒绝硬链接。单次删除最多 512 个节点、子树深度最多 32 层；每份原始文件备份不超过 32 MiB，单任务累计备份不超过 64 MiB、原有目录记录最多 1024 项。存在关联运行中或停止中的后台作业时拒绝删除。
- `discard` 恢复原始文件内容与空目录，但不恢复自定义 NTFS ACL、只读文件属性及其他文件元数据。原地删除先备份、再同步自底向上逐节点删除，失败后按实际磁盘结果对账；已删原文件/目录禁止互换类型，同名文件重写或在原目录下重建文件仍可继续任务。
- 可选 Worktree 模式删除只作用于副本，合并分支后才影响主工作区；Git 不跟踪空目录。Git 原地模式删除立即生效，由逐文件备份恢复文件及原有空目录。
- Git 原地任务的命令固定为只读沙盒；普通/无提交可写目录的命令可写，但命令自行产生的非 `dsh_edit` 改动不受备份回滚。任务中已备份文件被外部改动会触发零写入冲突拦截。敏感规则、只读子目录、嵌套已提交仓库不可绕过；`write` 覆盖仍须先读，省略 `task_id` 的 `edit` 会预读。
- 外部修改、删除、崩溃时未确认的写入会阻止自动回滚；`DISCARD_CONFLICT` 会列出相对路径与备份位置。请手工恢复冲突文件到原始状态后重试，或 `keep` 保留当前内容。外部改动标记不会因重读而消失。
- 回滚预检有冲突时零写入；执行阶段逐文件原子恢复，途中中断需重试同一 `discard`。路径检查不能提供与其他本机进程之间的文件系统互斥，操作期间请避免外部程序同时修改。备份清单缺失时只能 `keep` 释放任务。
- 兼容旧任务索引和旧备份清单。回退至支持原地删除的上一版时，带 `git` 绑定的原地任务仅可收尾、不能继续编辑；更早、不支持 `pendingDelete/removedDirs` 的版本须先收尾再降级。
- 私有快照最多五万个候选文件、总量 1 GiB、限时 60 秒；跳过链接、子模块、大于 32 MiB 文件及含换行路径。失败仅降级逐文件备份并提示一次；审阅其他变化限时 20 秒。忽略文件的撤销只靠逐文件备份，快照不提供完整磁盘恢复；删除 ref 后对象由 Git 自身垃圾回收处理。
- 命令沙盒选择由自动测试覆盖，Windows ACL 的真实写入限制及 Gemini Desktop 联调仍须在实际部署环境验证；无 Git 工作区内嵌仓库的命令边界不由逐文件备份保障。

### 绑定完成后的安全收口与日常脚本
- **自动收紧新客户端动态注册与重新绑定**：
  - 默认已启用 `oauth.lock_registration_after_bind: true`：首次在 Gemini Desktop 完成授权换票后，桥接会自动拒绝陌生人发起的新动态注册，未完成授权的临时注册也会在 `15` 分钟后自动清理，同时已绑定的客户端可继续通过 `refresh_token` 无感续期（访问令牌默认 4 小时、刷新令牌 30 天滑动延顺）。
  - 如需永久封死动态注册，可将 `config.yaml` 中 `oauth.allow_dynamic_registration` 改为 `false` 保存（不影响已绑定客户端续期）。
  - 如需重新绑定或新增客户端，先吊销旧客户端（吊销全部已绑定客户端后 DCR 自动恢复开放），或临时将 `oauth.lock_registration_after_bind` 设为 `false` 保存，绑定完成后再改回 `true`。
- **查看、清理过期未激活记录与吊销客户端（推荐，支持精准吊销且热生效）**：
  ```powershell
  # 查看已绑定 / 待激活 / 旧版动态客户端状态与有效令牌数（不输出任何密钥或哈希）
  npm run clients:list

  # 立即清理超过 15 分钟未完成授权的临时客户端记录
  npm run clients:prune

  # 精准吊销指定客户端及其全部令牌（立即生效，无需重启桥接）
  npm run clients:revoke -- --client-id <client_id>

  # 吊销全部动态客户端与令牌，并自动恢复允许重新绑定
  npm run clients:revoke -- --all

  # 亦可使用等价 PowerShell 包装脚本
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\manage_clients.ps1 list
  ```
- **一键仅清空全部已签发令牌（保留客户端注册记录）**：
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\revoke_tokens.ps1
  ```
- **注册 / 取消后台无窗联动自启（推荐默认 `OnGemini` 随开随停模式，无需管理员权限、零黑框闪屏）**：
  ```powershell
  # 默认 OnGemini 模式：检测到打开 Gemini Desktop 时自动拉起桥接，彻底退出 Gemini 10 秒后自动关闭释放内存
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\register_autostart.ps1

  # 可选 Always 模式：登录 Windows 后常驻后台待命
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\register_autostart.ps1 -Mode Always

  # 取消自启并立即停止正在运行的守护与桥接进程
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\register_autostart.ps1 -Unregister
  ```
- **可选连通性探针**（仅在排查云端网络超时或测试全新客户端回调域名时使用，运行前需先停止正式桥接服务以避免 `8787` 端口冲突）：
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\probe_phase0.ps1
  ```

详细架构设计见 [DESIGN.md](./DESIGN.md)，AI Agent 自动化部署与完整避坑手册见 [AGENTS.md](./AGENTS.md)。
