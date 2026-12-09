---
title: Gemini Desktop ↔ Local DSH Zero-LLM MCP Bridge
---
# Gemini Desktop ↔ 本地 DSH 零额度 MCP 桥接服务

让官方 **Google Gemini Desktop**（使用网页端 Gemini 订阅额度充当唯一思考大脑）通过 **OAuth 2.1 + Tailscale Funnel 免费 HTTPS** 驱动本机 **DeepSeek Harness (`dsh`)** 文件工具与历史检索。工作区分为“可读可改”和“只读不改”：有提交的 Git 根目录使用外部 Worktree 隔离；普通目录或无提交仓库采用单文件备份后原地修改。**0 DeepSeek Token 消耗，无需配置大模型 API Key**。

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
- **两档权限与双模式编辑**：`read_only` 只允许查阅；`read_write` 才能创建编辑任务，嵌套条目按最长路径匹配，同一路径只读优先。配置热加载失败时保留旧快照供读取，同时熔断编辑与命令。
- **Git Worktree 隔离**：有提交的 Git 根目录修改隔离在外部 `task-<id>`（分支 `task/gemini-<id>`），主工作区不变；固定真实 `gitdir` 并禁用 Hooks / `fsmonitor` / `diff.external`。`keep` 生成快照分支且不自动合并，`discard` 清理隔离任务。
- **单文件备份原地修改**：普通目录或无提交仓库的改动直接生效；首次触碰保存原始字节到外部 `inplace-<id>/blobs/`，后续不覆盖原始备份。`keep` 保留改动、清理备份；`discard` 先全量检查外部改动，再逐文件恢复。原地任务禁止命令执行，同目录和父子目录任务互斥。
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

| 工具名 | 默认启用 | 说明 |
| --- | --- | --- |
| `workspace_list` | 是 | 返回权限、Git 状态、编辑模式、命令可用性和活跃任务；个别目录异常独立提示 |
| `dsh_inspect` | 是 | 浏览原目录或指定任务的实际编辑目录，最多 8 项 `glob` / `grep` / `read`；带 `task_id` 登记已读版本 |
| `dsh_edit` | 是 | 仅可写目录接受最多 8 项 `edit` / `write`；首次自动分流 Git Worktree / 原地备份，并返回可续用的 `task_id` |
| `dsh_review` | 是 | 审阅双模式任务的修改、新建、删除状态；原地模式提示外部改动，敏感内容隐藏，支持单文件过滤和 20KB 分页 |
| `dsh_finish` | 是 | Git 模式保留快照分支或清理隔离目录；原地模式保留改动或无冲突回滚，忽略 `commit_message` |
| `dsh_history` | 是 | 只读列出（`list`）或按 20KB 分页读取（`read`）本机 `~/.dsh/sessions` 历史对话（默认仅限白名单工作区） |
| `dsh_pwsh` | 否 | 开关开启且工作区当前可写时，仅允许 Git Worktree 任务执行命令；原地任务始终拒绝 |
| `dsh_job` | 否 | 查看仍在白名单内任务的后台作业；已移出白名单的活跃句柄仍可 `kill` 止损（随 `enable_pwsh` 热开关） |

---

## 日常配置热更新与运维

### 设置两档白名单（无需重启服务）
编辑 `config.yaml` 中的 `allowed_workspaces` 并保存，下一次工具请求即自动热加载生效：

```yaml
allowed_workspaces:
  read_write:
    - "C:/Projects/YourRepo"
    - "C:/Projects/PlainFolder"
  read_only:
    - "C:/Documents"
    - "C:/Projects/YourRepo/reference"
```

空子键或 `null` 按空数组处理；旧字符串数组兼容读取但全部降级只读并告警。目录必须已存在；Git 子目录不能绕过隔离，需使用仓库根目录。任务创建后切回只读，仍可 `dsh_inspect`、`dsh_review`、`dsh_finish`；移出白名单则暂停访问，重启保留索引且不预建 Agent，重新加入后可收尾。

### 原地备份模式的已知限制

- 修改直接写入原目录，支持文件写入和替换；不是整个工作区快照，不提供跨文件事务。链接、目录联接、硬链接和非普通文件拒绝修改；首次备份原文件上限为 32 MiB，超过 4 MiB 或含空字节的差异仅显示摘要。
- 不提供原地 PowerShell。敏感规则、嵌套只读目录、嵌套已提交 Git 仓库均不能绕过；`write` 覆盖已有文件仍须先在同一 `task_id` 读取，`edit` 仅在首次自动任务中预读。
- 外部修改、删除、崩溃时未确认的写入会阻止自动回滚；`DISCARD_CONFLICT` 会列出相对路径与备份位置。请手工恢复冲突文件到原始状态后重试，或 `keep` 保留当前内容。外部改动标记不会因重读而消失。
- 回滚预检有冲突时零写入；执行阶段逐文件原子恢复，途中中断需重试同一 `discard`。路径检查不能提供与其他本机进程之间的文件系统互斥，操作期间请避免外部程序同时修改。备份清单缺失时只能 `keep` 释放任务。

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
