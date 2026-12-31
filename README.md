---
title: Gemini Desktop ↔ Local DSH Zero-LLM MCP Bridge
---
# Gemini Desktop ↔ 本地 DSH 零额度 MCP 桥接服务

**已经有 Gemini 订阅？让它直接动手改你电脑上的文件——不用再为 API 额度付一分钱。**

在 Gemini Desktop 里说一句「帮我把这个函数改了」，它就能读取、编辑你授权目录里的本地文件，改错了还能一键撤销。思考用的是你订阅里已经包含的 Gemini 额度，本地只跑一个零额度的工具运行时：**0 DeepSeek Token 消耗，无需配置任何大模型 API Key**。

<!-- 建议在此放一张截图或 10 秒 GIF：Gemini Desktop 中调用工具改文件的实际画面 -->

## 适合谁

- 已经在用 **Google Gemini Desktop**（网页端订阅），不想再为编程 API 额外付费的人
- 想让云端 Gemini 真正读写本地项目文件，而不是只能粘贴代码片段的人
- 在意安全边界：只开放你白名单里的目录，只读/可改分档，改动可撤销

不适合：没有 Gemini 订阅、或需要完全离线本地推理的人——本桥接的思考大脑是 Google 云端 Gemini（数据边界见下方隐私提示）。

## 一键安装（推荐，约 5 分钟）

下载或 `git clone` 本仓库后，在项目根目录打开你常用的编程 Agent（**Claude Code / Codex / Antigravity / Cursor / Windsurf** 等），复制发送下面这段话，Agent 会全自动完成环境检查、编译测试、零额度环境初始化、隧道配置与证书预热（仅在需要你登录账号和粘贴本机审批密钥时停下请你点选）：

```text
请先完整阅读当前仓库根目录的 AGENTS.md，严格按其中的安全红线、7 步自动化安装流水线和十二大避坑指南帮我在本机完成 gemini-dsh-bridge 的安装、测试、零额度 dsh profile 初始化、Tailscale Funnel 公网 HTTPS 预热与正式桥接服务启动，并在需要我本人网页登录或粘贴本机 .env 审批密钥时给出明确提示。全程不要在对话或日志中输出 .env 里的任何密钥明文。
```

> 前置条件：Windows 10/11 64-bit、Node.js >= 24、Git、DeepSeek Harness CLI (`dsh >= 0.3.0-rc.1`)、Tailscale（免费 Personal 计划即可）。不想用 Agent 的，见下方人工安装步骤。
> Agent 专用执行规范与完整排障细节见 **[AGENTS.md](./AGENTS.md)**。

## 核心特性

- **0 额外开销**：Tailscale 免费计划提供公网 HTTPS 与自动证书；本地 `dsh` 以零额度 profile 运行（禁用全部 16 个内置大模型、外联与持久化插件），不碰你日常的配置。
- **两档权限**：`read_only` 只看不改，`read_write` 才能编辑；命令执行（PowerShell）单独开关，配置保存即热生效。
- **受控构建、多文件模糊补丁与多跳探索**：预置固定 argv 白名单构建配方（无 Shell）自动提炼编译错误；支持 Codex 风格多文件 4 级模糊补丁与改完即验、只读多跳 JS 探索沙盒及零重绑外部本地 MCP 双通道网关。
- **改错了能撤销**：默认原地修改立即生效，每份文件改前自动备份，`discard` 一键还原；Git 仓库另存编辑前私有快照，不动你的索引、分支和 stash。
- **需要隔离时有隔离**：可选 Git Worktree 模式，在外部副本里改，确认后再合并。
- **敏感文件双端拦截**：`.env`、密钥文件、`.git` 等默认禁入禁出，磁盘根目录、用户主目录、凭据目录硬性封锁。
- **历史对话可检索**：本地 `dsh` 会话历史只读检索，自动脱敏密钥令牌。
- **OAuth 2.1 网关按 Google 云端实测调优**：首次绑定后自动收紧新客户端注册，令牌轮换、过期清理、防爆破一应俱全（细节见 DESIGN.md）。

---

## 重要数据边界与隐私提示

> [!WARNING]
> **被读取的本地数据会发送到 Google 云端**：本桥接以 Google 云端 Gemini 作为唯一思考大脑，通过 `dsh_inspect`、`dsh_explore`、`dsh_codegraph`、`dsh_skill`、`dsh_review`、`dsh_history` 读取的本地文件内容、代码片段、技能正文与历史对话都会经 HTTPS 发送至 Google 服务器处理。
>
> 1. 敏感文件名黑名单（`.env`、`*.key` 等）与输出脱敏正则仅是防误漏护栏，**请勿将存放商业机密或未规范存放密钥的目录加入 `config.yaml` 白名单**。
> 2. 若开启 `enable_pwsh`，Windows `WRITE_RESTRICTED` 沙盒**仅限制写入，不限制读取当前 Windows 账户的其他文件并联网**；在不可信仓库中还存在恶意提示注入诱导读取并外传文件的风险，请仅在完全信任的工作区按需开启。

---

## 人工快速安装步骤（Windows 10/11 64-bit）

### 1. 前置依赖
- **Node.js `>= 24.0.0`**（需内置 `node:zlib` Zstd 支持）
- **Git for Windows**（原生 `git.exe` 在 `PATH` 中）
- **DeepSeek Harness CLI (`dsh >= 0.3.0-rc.1`)**（已升级适配 `dsh 0.3.0-rc.4` 批量工具与分块作业契约，无需登录或配置 DeepSeek API Key）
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
4. **开启只读工具静默免弹窗**。在连接器网页设置详情页（`https://gemini.google.com/customize/connectors` 或桌面端“自定义 → 关联应用”详情页）选择 **“始终允许（Always allow）”**。已启用且声明 `readOnlyHint: true` 的工具即可静默执行，全部开启时最多 10 个。触发 `dsh_edit`、`dsh_build`、`dsh_git`、`dsh_finish`、`dsh_pwsh`、`dsh_job_kill`、`dsh_mcp_act` 或 `dsh_ghost_act` 时，**在聊天确认卡片只点“允许一次（Allow once）”**，以免 Gemini 将网页设置退回“每次询问”。升级工具 Schema 或启用 Ghost 后，若 Gemini 仍使用旧工具列表，请移除旧连接，检查 `https://myaccount.google.com/linkedapps` 中的同名残留记录，本机启用注册锁时使用 `npm run clients:revoke -- --all` 解锁，再重新关联以刷新工具缓存。

---

## 暴露的 MCP 工具一览

默认暴露 **9 个基础工具**，包含 7 个只读免弹窗工具和 2 个需确认的写工具。开启 `build.enabled` 增加 `dsh_build`（以及 `dsh_job` / `dsh_job_kill`）；开启 `git.enabled` 增加受控 `dsh_git`；任一档开启 `enable_pwsh` 增加 `dsh_pwsh`（以及 `dsh_job` / `dsh_job_kill`）；开启 `mcp_gateway.enabled` 增加只读 `dsh_mcp`，再开启 `mcp_gateway.allow_actions` 增加需确认 `dsh_mcp_act`；开启 `ghost.enabled` 增加只读 `dsh_ghost_see`，再开启 `ghost.allow_actions` 增加需确认 `dsh_ghost_act`。全部开启时最多暴露 **18 个工具**（**10 个只读免弹窗、8 个写操作需确认**）。关闭 `skills.enabled` 会隐藏 `dsh_skill`。

| 工具名 | 默认启用 | 只读免确认 (`readOnlyHint`) | 说明 |
| --- | --- | --- | --- |
| `workspace_list` | 是 | 是 | 返回权限、`default_workspace`、Git 状态、编辑模式、命令沙盒边界、构建配方、外部 MCP 网关清单、未收尾任务（含验证状态与恢复状态）以及项目简报（`AGENTS.md`/`CLAUDE.md` 摘要、特征文件与合并后的可用技能清单） |
| `dsh_codegraph` | 是 | 是 | 只读查询白名单项目内的 `.codegraph/` 索引，一次返回相关符号源码与调用链 |
| `dsh_inspect` | 是 | 是 | 批量并发执行最多 16 项 `glob` / `grep` / `read`（基于 `dsh 0.3.x` 批量接口 `maxParallelToolCalls: 6`） |
| `dsh_explore` | 是 | 是 | 在受限只读 `node:vm` 沙盒内执行多跳探索脚本（仅注入 `glob`/`grep`/`read`/`codegraph`/`skill`/`log`，无 Node I/O 与网络），单次静默往返完成多步检索与阅读 |
| `dsh_edit` | 是 | 否 | 支持 `ops`（`edit`/`write`/`delete`）或 Codex 风格多文件 4 级模糊 `patch`（二选一，全量零写入预检并保留 BOM/CRLF）；可选传 `verify_profile`/`verify_step` 在编辑成功后同回合触发构建并返回诊断 |
| `dsh_build` | 否 | 否 | 按 `config.yaml` 预置固定 `argv` 配方（无 Shell）执行 `configure`/`build`/`test`/`clean`；默认原地增量构建，剔除桥接密钥并提炼 MSVC/CMake/GCC/TS 错误与输出尾部（`build.enabled: true` 时暴露） |
| `dsh_git` | 否 | 否 | 无 Shell 受控执行可写 Git 仓库的 `status`、`commit`（支持 `push_after_commit` 同回合推送）、`pull --ff-only` 与常规 `push`；自动拦截敏感文件暂存、禁用 `hooks`/`fsmonitor` 并硬性封死强推（`git.enabled: true` 时暴露） |
| `dsh_review` | 是 | 是 | 分页审阅逐文件差异、任务验证状态、删除与外部改动 |
| `dsh_finish` | 是 | 否 | 原地 `keep` 清理双备份并保留改动，`discard` 无冲突逐字节恢复；Worktree `keep` 自动排除未在初始提交跟踪的构建产物目录 |
| `dsh_history` | 是 | 是 | 只读列出或按 96KB 分页读取本机 `~/.dsh/sessions` 历史对话 |
| `dsh_skill` | 是 | 是 | 只读列出、搜索、加载 `.agents/skills` 技能正文或附属参考文件 |
| `dsh_pwsh` | 否 | 否 | 按档位开关执行 PowerShell；常规编译请优先使用 `dsh_build` |
| `dsh_job` | 否 | 是 | 只读列出或轮询后台命令及构建任务（`build-*`）输出与已结束构建的错误提炼摘要（开启 `enable_pwsh` 或 `build.enabled` 时暴露） |
| `dsh_job_kill` | 否 | 否 | 停止本桥接所属的后台命令或构建任务（`build-*`）进程树（开启 `enable_pwsh` 或 `build.enabled` 时暴露） |
| `dsh_mcp` | 否 | 是 | 零重绑外部本地 MCP 网关只读通道（`manifest`/`describe`/`call`），仅放行 `allow_read` 且未发生只读契约漂移的工具 |
| `dsh_mcp_act` | 否 | 否 | 零重绑外部本地 MCP 网关写通道（`call`/`stop`），仅放行 `allow_write` 白名单工具 |
| `dsh_ghost_see` | 否 | 是 | 查看本机窗口、界面元素和截图 |
| `dsh_ghost_act` | 否 | 否 | 经确认操作已打开的桌面窗口 |

### Gemini 网页端自定义指令 / Gem 协作模板（推荐）

由于网页端 Gemini 默认不了解你本机有哪些技能与配方，可在 Gemini 网页端/桌面端新建一个专属 **Gem**（或自定义指令）粘贴以下短模板，配合本桥接的 MCP `instructions` 效果最佳：

```text
你是通过 gemini-dsh-bridge 操控我本机项目的资深工程师。每次开始新任务时：
1. 第一步先调用只读 workspace_list，查看工作区、project_brief（AGENTS.md/CLAUDE.md）、skills_catalog、构建配方与外部 MCP 清单；
2. 若 skills_catalog 命中相关技能，先用 dsh_skill(action="load") 载入流程；
3. 查找和阅读多处代码优先用 dsh_codegraph 或 dsh_explore（把多跳搜索和过滤写在一次 JS 脚本里），减少往返；
4. 修改代码优先用 dsh_edit 的 patch 格式（多文件原子预检），项目有构建配方时直接带 verify_profile 一步验证编译与测试；
5. 编译失败优先根据返回的错误摘要和尾部日志定位修复，不要盲目改无关文件；仅在配方未覆盖时再调用 dsh_pwsh。
```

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

# 可选：未指定工作区时，dsh_inspect / dsh_edit / dsh_pwsh / dsh_codegraph 默认使用的工作空间（位于上方白名单内；留空或省略表示不设默认工作区；若对应目录已失效则自动降级为未设置并告警）
default_workspace: "C:/Projects/PlainFolder"
```

空子键或 `null` 按空数组处理；旧写法依然兼容读取。如果某个白名单目录已删除或在其他电脑上不存在（含未挂载盘符），加载时会自动跳过、输出告警并在 `workspace_list` 的 `missing_workspaces` 中提示，不会导致整个桥接服务无法启动（硬性禁入目录与普通文件仍会被拒绝）；配置 `default_workspace` 后，未指定项目时省略 `workspace` 会自动回落到该目录（支持热更新；`dsh_skill` 与 `dsh_history` 保持原语义不受影响）；在同一聊天窗口选定其他项目后，由 Gemini 对话上下文在后续调用中显式传入该项目路径（或活跃 `task_id`），多聊天窗口互不串台。Git 子目录默认可原地编辑，快照仅限该子目录，Worktree 模式则须使用仓库根目录。任务创建后切回只读仍可读取、审阅、收尾；移出白名单暂停访问并停止自动回收，重新加入后可收尾。配置热更新只影响新建任务的模式，既有原地任务仍自动复用。

`isolation` 的五个可选配置（旧的两个必填键无需改动）：

```yaml
isolation:
  worktree_root: "%LOCALAPPDATA%/gemini-dsh-bridge/worktrees"
  branch_prefix: "task/gemini-"
  git_mode: "in_place"                  # 或 worktree
  worktree_workspaces: []                # 位于可写白名单内；不存在的失效目录自动跳过并告警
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
| `dsh 0.3.0-rc.4` 升级改造与四大核心增强 | 批量工具与分块作业契约、`dsh_build` 受控构建与错误提炼、`dsh_edit` 4 级模糊补丁与内联验证、`dsh_explore` 隔离沙盒、`workspace_list` 项目简报与技能目录、`dsh_mcp`/`dsh_mcp_act` 零重绑外部 MCP 网关 | TypeScript 编译 + 离线自动化测试 + `init_env.ps1` 配置自检 + `open-code-review-delegate` 100% 覆盖审查 | 2026-12-22 本机 `npm run build` 与 `npm test` 已通过（140 项：139 通过、0 失败、1 项非管理员无文件软链跳过）；待开机后重新绑定 Gemini 刷新缓存的工具 Schema |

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
