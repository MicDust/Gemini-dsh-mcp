---
title: Gemini Desktop ↔ Local DSH Zero-LLM MCP Bridge
---
# Gemini Desktop ↔ 本地 DSH 零额度 MCP 桥接服务

让官方 **Google Gemini Desktop**（使用网页端 Gemini 订阅额度充当唯一思考大脑）通过 **OAuth 2.1 + Tailscale Funnel 免费 HTTPS** 驱动本机 **DeepSeek Harness (`dsh`)** 文件工具与历史检索。工作区分为“可读可改”和“只读不改”：有提交的 Git 根目录使用外部 Worktree 隔离；普通目录或无提交仓库备份文件与原目录结构后原地修改或删除。**0 DeepSeek Token 消耗，无需配置大模型 API Key**。

---

## 一键交给 AI Agent 自动安装（推荐）

下载或 `git clone` 本仓库后，在项目根目录打开你常用的编程 Agent（**Claude Code / Codex / Antigravity / Cursor / Windsurf** 等），直接复制发送下面这段话即可由 Agent 全自动完成环境检查、编译测试、零额度环境初始化、隧道配置与证书预热（仅在需要你登录账号和粘贴本机审批密钥时停下请你点选）：

```text
请先完整阅读当前仓库根目录的 AGENTS.md，严格按其中的安全红线、7 步自动化安装流水线和十大避坑指南帮我在本机完成 gemini-dsh-bridge 的安装、测试、零额度 dsh profile 初始化、Tailscale Funnel 公网 HTTPS 预热与正式桥接服务启动，并在需要我本人网页登录或粘贴本机 .env 审批密钥时给出明确提示。全程不要在对话或日志中输出 .env 里的任何密钥明文。
```

> Agent 专用执行规范与完整排障细节见 **[AGENTS.md](./AGENTS.md)**。

---

## 核心特性

- **0 额外开销 & 0 DeepSeek 额度**：Tailscale Personal 免费计划提供 `*.ts.net` 公网 HTTPS 与自动签发 TLS 证书；`config/bridge.patch.yml` 在独立 `gemini-bridge` profile 下彻底禁用全部 14 个大模型、联网、遥测、外部 MCP、任务唤醒和持久化插件，`dsh` 仅作为本地纯内存工具与沙盒运行时工作，绝不触碰你日常使用的 `desktop` profile。
- **两档权限与分档命令控制**：`read_only` 只允许查阅文件，`read_write` 才能创建编辑任务；两档可在各自块内独立配置 `enable_pwsh` 控制 PowerShell 执行权限（嵌套条目按最长路径匹配，同路径只读优先）。配置热加载失败时保留旧快照供读取，同时熔断编辑与命令。
- **Git Worktree 隔离**：有提交的 Git 根目录修改隔离在外部 `task-<id>`（分支 `task/gemini-<id>`），主工作区不变；固定真实 `gitdir` 并禁用 Hooks / `fsmonitor` / `diff.external`。`keep` 生成快照分支且不自动合并，`discard` 清理隔离任务。
- **文件与目录备份原地修改**：普通目录或无提交仓库支持 `edit` / `write` / 宿主级 `delete`，改动直接生效；首次触碰保存原始字节到外部 `inplace-<id>/blobs/`，删除还记录原有目录结构，后续不覆盖原始备份。`keep` 保留改动、清理备份；`discard` 先全量检查外部改动，再恢复文件内容与原有空目录。同目录和父子目录任务互斥。
- **敏感路径与凭据双端拦截**：硬性禁入磁盘根目录、用户主目录、`~/.dsh`、`~/.ssh`、`~/.claude`、`~/.codex`、`~/.gemini` 与桥接自身目录；入参与搜索结果过滤 `.env`、`*.pem`、`*.key`、`.credentials.yaml`、`*secret*`、`.git/**`，审计仅记录元数据与耗时。仓库当前配置保留 10 条目录（3 条可写、7 条只读）；部署前请按实际授权调整。
- **全版本多帧 Zstd 历史只读检索**：原生支持逐帧解码 `~/.dsh/sessions` 下的多帧 `.jsonl.zstd` 与 `.jsonl`（`v0~v4+` 自动取最高版本去重、容忍尾部未刷盘残缺帧），自动折叠长思考过程并对密钥令牌做 `[REDACTED]` 脱敏。
- **针对 Google 云端实测调优的 OAuth 2.1 网关**：内置 RFC 9728 资源发现、RFC 8414 授权服务发现、RFC 7591 动态客户端注册（DCR）、PKCE `S256`、刷新令牌单次轮换、磁盘仅存 SHA-256 哈希、全局审批互斥与指数退避防爆破；已原生兼容 Google Gemini 动态回调地址格式、`client_secret_post/basic` 混合换票及 Edge 隐私防跟踪策略。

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

---

## 暴露的 MCP 工具一览

默认开启本地技能且两档命令全关时共 **7 个工具**；任一档开启 `enable_pwsh` 后共 **9 个**。关闭 `skills.enabled` 会隐藏 `dsh_skill`，相应减少 1 个。

| 工具名 | 默认启用 | 说明 |
| --- | --- | --- |
| `workspace_list` | 是 | 返回权限、Git 状态、编辑模式、命令可用性和活跃任务；个别目录异常独立提示 |
| `dsh_inspect` | 是 | 浏览原目录或指定任务的实际编辑目录，最多 16 项 `glob` / `grep` / `read`（单批耗时接近 25 秒或输出接近 96KB 提前截断并提示续查起点）；带 `task_id` 登记已读版本 |
| `dsh_edit` | 是 | 仅可写目录接受最多 16 项 `edit` / `write` / `delete`；删除非空目录须显式 `recursive: true`，嵌套只读目录禁止修改或删除；首次自动分流 Git Worktree / 原地备份并返回 `task_id` |
| `dsh_review` | 是 | 审阅双模式任务的修改、新建与文件删除；原地模式还展示已删目录及删除补丁，Git 删除正文仅显示状态与统计；敏感内容隐藏，支持路径过滤和 96KB 分页 |
| `dsh_finish` | 是 | Git 模式将文件删除等改动保留为快照分支或放弃隔离副本；原地模式保留改动或无冲突恢复文件内容与原有空目录，忽略 `commit_message` |
| `dsh_history` | 是 | 只读列出（`list`）或按 96KB 分页读取（`read`）本机 `~/.dsh/sessions` 历史对话（默认仅限白名单工作区） |
| `dsh_skill` | 是 | 只读列出、搜索、加载 `.agents/skills` 技能正文或附属参考文件；支持 `list` / `load` / `read_file` 与 `page` 分页，不创建 Agent、不执行脚本 |
| `dsh_pwsh` | 否 | 按目标目录所在档位的 `enable_pwsh` 执行命令（支持传 `task_id` 或免任务传 `workspace`）：可写档支持 Worktree 与非 Git 原地目录（无 `task_id` 的 Git 仓库默认只读沙盒防直改主分支）；只读档开启后以只读沙盒运行；前台最多等 `timeout_ms`（≤30 秒），超时未完自动转入后台并返回 `job_id` |
| `dsh_job` | 否 | 查看仍在白名单内任务或无任务命令的后台作业；已移出白名单的活跃句柄仍可 `kill` 止损（任一档位开启 `enable_pwsh` 时暴露） |

---

## 日常配置热更新与运维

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

1. **文件修改带“安全收尾”机制（Git 隔离不直改主目录 / 普通目录改前备份）**：
   - **现状与注意事项**：普通目录（或无提交仓库）改动直接落盘，但后台自动保存改前单文件与目录结构备份，需通过 `dsh_finish(keep/discard)` 确认保留（清理备份）或一键撤销还原；已提交的 Git 仓库默认在外部隔离 Worktree 副本中修改，**不会直接改动当前主工作区文件**，`dsh_finish(keep)` 仅生成 `task/gemini-<task_id>` 快照分支，需人工确认或明确指示执行合并后才进入主分支。
   - **待优化方向**：评估更顺滑的收尾提醒、可选受控自动合入主分支策略或过期备份/快照分支自动巡检清理机制。
2. **严格受限于 `config.yaml` 白名单通行证**：
   - **现状与注意事项**：桥接器仅能访问 `config.yaml` 中显式列入 `read_write` 或 `read_only` 的目录（保存即热生效，无需重启服务），无法像本地全局 Agent 那样随意跨任意未授权目录读写。
   - **待优化方向**：探索更便捷的工作区授权管理体验（如命令行快捷增删白名单路径与状态巡检脚本）。
3. **分任务并发调度与前台超时自动转后台（云端单主脑）**：
   - **现状与注意事项**：纯读取（`workspace_list`、`dsh_skill`、`dsh_history`、免任务 `dsh_inspect`）与后台任务查询（`dsh_job`）完全不排队；同一工作区的修改和命令排队，最多等待 8 秒，超时返回 `WORKSPACE_BUSY` 提示稍后重试；不同任务（及不同工作区）可以并发执行。`dsh_pwsh` 前台最多等待 `timeout_ms`（≤30 秒），超时未结束会自动转入后台继续运行并返回 `job_id`，通过 `dsh_job` 查看或停止。受限之处在于云端 Gemini 本身仍是单个主脑，不会自行派生多个独立子代理。
   - **待优化方向**：进一步提升多窗口协作时的任务编排提示，以及过期备份与快照分支巡检清理。

### 设置两档白名单与命令权限（无需重启服务）
编辑 `config.yaml` 中的 `allowed_workspaces` 并保存，下一次工具请求即自动热加载生效：

```yaml
allowed_workspaces:
  read_write:
    enable_pwsh: true
    paths:
      - "C:/Projects/YourRepo"
      - "C:/Projects/PlainFolder"
  read_only:
    enable_pwsh: false
    paths:
      - "C:/Documents"
      - "C:/Projects/YourRepo/reference"
```

空子键或 `null` 按空数组处理；旧写法（档位直接写路径数组或顶层写字符串数组）依然兼容读取。目录必须已存在；Git 子目录不能绕过隔离，需使用仓库根目录。任务创建后切回只读，仍可 `dsh_inspect`、`dsh_review`、`dsh_finish`（若 `read_only.enable_pwsh: true` 则命令自动降级为只读沙盒）；移出白名单则暂停访问，重启保留索引且不预建 Agent，重新加入后可收尾。

### 原地备份模式的已知限制

- 修改直接写入原目录，支持文件写入、替换及宿主级文件/目录 `delete`；可用于清理沙盒因缺少受限 SID 权限而无法移除的工作区内临时目录，例如 PyInstaller `_MEI*`。目录非空必须传 `recursive: true`；禁止删除工作区根。不是整个工作区快照，不提供跨文件事务。
- 删除前完整预检子树；敏感文件、嵌套 `.git`、只读子目录、链接/目录联接、跨卷挂载与特殊文件一律拦截，原地文件还拒绝硬链接。单次删除最多 512 个节点、子树深度最多 32 层；每份原始文件备份不超过 32 MiB，单任务累计备份不超过 64 MiB、原有目录记录最多 1024 项。存在关联运行中或停止中的后台作业时拒绝删除。
- `discard` 恢复原始文件内容与空目录，但不恢复自定义 NTFS ACL、只读文件属性及其他文件元数据。原地删除先备份、再同步自底向上逐节点删除，失败后按实际磁盘结果对账；已删原文件/目录禁止互换类型，同名文件重写或在原目录下重建文件仍可继续任务。
- Git 模式删除只作用于外部 Worktree；文件删除在保留快照并合并分支后才影响主工作区。Git 不跟踪空目录，隔离副本内清理空目录不会修改主工作区，也不会进入快照。
- 当 `read_write.enable_pwsh: true` 时允许在原地目录执行 PowerShell 命令，但命令自行写入或删除的非 `dsh_edit` 文件不受任务备份跟踪，无法由 `dsh_finish(discard)` 回滚（若命令改动了已被备份的文件，`discard` 会检测出冲突并零写入拦截）。敏感规则、嵌套只读目录、嵌套已提交 Git 仓库均不能绕过；`write` 覆盖已有文件仍须先在同一 `task_id` 读取，`edit` 仅在首次自动任务中预读。
- 外部修改、删除、崩溃时未确认的写入会阻止自动回滚；`DISCARD_CONFLICT` 会列出相对路径与备份位置。请手工恢复冲突文件到原始状态后重试，或 `keep` 保留当前内容。外部改动标记不会因重读而消失。
- 回滚预检有冲突时零写入；执行阶段逐文件原子恢复，途中中断需重试同一 `discard`。路径检查不能提供与其他本机进程之间的文件系统互斥，操作期间请避免外部程序同时修改。备份清单缺失时只能 `keep` 释放任务。
- 新版清单增加可选 `pendingDelete` 与 `removedDirs`，可兼容读取旧清单；含新字段的未收尾原地任务不可降级到旧版桥接器，须先 `keep` / `discard` 收尾再降级。

### 绑定完成后的安全收口与日常脚本
- **锁死新客户端动态注册**：首次绑定稳定后，可将 `config.yaml` 中 `oauth.allow_dynamic_registration` 改为 `false` 保存（已绑定的 Gemini 客户端刷新令牌不受影响）。
- **一键吊销全部已签发令牌**：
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
