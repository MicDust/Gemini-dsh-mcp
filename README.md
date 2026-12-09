---
title: Gemini Desktop ↔ Local DSH Zero-LLM MCP Bridge
---
# Gemini Desktop ↔ 本地 DSH 零额度 MCP 桥接服务

让官方 **Google Gemini Desktop**（使用网页端 Gemini 订阅额度充当唯一思考大脑）通过 **OAuth 2.1 + Tailscale Funnel 免费 HTTPS** 安全驱动你本机的 **DeepSeek Harness (`dsh`)** 文件工具、外部 Git Worktree 代码写隔离沙盒与历史会话检索——**$0 额外费用，0 DeepSeek Token 消耗，无需配置任何大模型 API Key**。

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
- **外部 Git Worktree 强写隔离**：所有文件修改自动隔离在主仓库外的 `%LOCALAPPDATA%\gemini-dsh-bridge\worktrees\task-<id>`（分支 `task/gemini-<id>`），绝不覆盖主工作区未提交代码；锁定主仓库真实 `gitdir` 并强制禁用 Git Hooks / `fsmonitor` / `diff.external`，防止篡改 `.git` 逃逸；验收 `keep` 仅生成独立快照提交而不自动合并主分支，`discard` 一键干净回滚。
- **敏感路径与凭据双端拦截**：默认空白名单（`allowed_workspaces: []`），硬性禁入磁盘根目录、用户主目录、`~/.dsh`、`~/.ssh`、`~/.claude`、`~/.codex`、`~/.gemini` 与桥接自身目录；入参与搜索结果双端自动过滤 `.env`、`*.pem`、`*.key`、`.credentials.yaml`、`*secret*`、`.git/**`，审计日志仅记录元数据与耗时，绝不落盘文件正文或令牌。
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
| `workspace_list` | 是 | 查看已授权工作区列表、Git 分支状态与当前活跃的隔离修改任务 `task_id` |
| `dsh_inspect` | 是 | 只读浏览工作区或指定 `task_id` 隔离区，单次最多批量执行 8 项 `glob` / `grep` / `read`（支持行分页） |
| `dsh_edit` | 是 | 代码写入与精确替换（最多 8 项 `edit` / `write`）；首次调用自动创建外部 Git Worktree 隔离任务 |
| `dsh_review` | 是 | 查看指定 `task_id` 的文件变更摘要与完整 Git Diff（含新增未跟踪文件差异，支持 20KB 分页） |
| `dsh_finish` | 是 | 收尾隔离任务：`keep` 在 `task/gemini-<id>` 分支生成快照提交（不自动合并主分支）；`discard` 彻底清理目录与分支 |
| `dsh_history` | 是 | 只读列出（`list`）或按 20KB 分页读取（`read`）本机 `~/.dsh/sessions` 历史对话（默认仅限白名单工作区） |
| `dsh_pwsh` | 否 | 在指定隔离任务的 Worktree 内执行受限 PowerShell 命令（仅当 `config.yaml` 中 `security.enable_pwsh: true` 时暴露） |
| `dsh_job` | 否 | 管理由 `dsh_pwsh(run_in_background=true)` 启动的后台任务（`list` / `output` / `kill`，随 `enable_pwsh` 热开关） |

---

## 日常配置热更新与运维

### 添加可读写项目白名单（无需重启服务）
编辑 `config.yaml` 中的 `allowed_workspaces` 并保存，下一次工具请求即自动热加载生效：

```yaml
allowed_workspaces:
  - "C:/Projects/YourRepo"
```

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
