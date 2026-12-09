# Gemini Desktop ↔ 本地 DSH 纯手脚底座 MCP 桥接设计方案（v2.1 终审定稿版）

> **版本说明**：本方案基于本机真实环境（Windows 64-bit、`dsh 0.1.5-rc.1`、Node.js `v24.15.0`、Gemini Desktop `1.24.1`）编写，并已完成与 Claude 对照 `dsh` 底层源码的交叉挑刺审核，修复了全部启动依赖、沙盒边界与公网鉴权细节。

---

## 1. 核心目标与方案定位

### 1.1 目标一句话
以本机 **Google Gemini Desktop**（共享 `gemini.google.com` 网页端会员额度）作为**唯一思考大脑**，经免费 **Tailscale Funnel** 安全连接到本机 **DeepSeek Harness（`dsh`）原生插件桥接层**，直接复用 `dsh` 的文件工具、搜索工具、Git 隔离机制与历史会话库，**全程 0 元新增固定费用、0 DeepSeek 模型消耗**。

### 1.2 与最初旧文档（`gemini-code-1796633944933.md`）的对比

| 维度 | 旧版文档（已弃用） | 本方案（v2.1 定稿） |
|---|---|---|
| **大脑与费用** | 双大脑：Gemini 派活 → `dsh headless` 再调 DeepSeek API（花两份额度） | **单大脑**：100% 仅由 Gemini Desktop 思考，**物理禁用 `dsh` 内一切 LLM 与外发插件（0 DeepSeek 消耗，无需 API Key）** |
| **底层接法** | 子进程调 `dsh --profile headless --json --session-id`（本机无此参数，无法运行） | **原生 `dsh` Cordis 插件**：挂载进独立 `gemini-bridge` profile，直接调 `ctx.tools`、`ctx.agents`、`ctx.jobs` |
| **公网通道成本** | 默认 Cloudflare Tunnel（需自购域名） | **Tailscale Funnel 个人免费版（永久 0 元、免买域名、自带受信 HTTPS 证书）** |
| **写代码安全（方案 A）** | 笼统创建分支或子进程黑盒写入 | **自动 Git Worktree 外部隔离 + 宿主安全代提交**：绝不碰主工作区，防 `.git` 篡改逃逸，改完分页看 Diff 验收 |
| **命令执行边界** | 误以为沙盒能防一切读取 | 如实对齐 Windows `WRITE_RESTRICTED` 物理边界：**默认关闭远程命令执行（`enable_pwsh: false`）**，按需分档开启 |
| **历史会话互通** | 不支持 | 兼容读取 `~/.dsh/sessions` 全部版本（`v0~v3` 走原生接口，`v4+` 走 Node 24 内置 `zlib.zstdDecompressSync`） |
| **Gemini 交互体验** | 必须先手动开任务、单文件逐次往返 | **精简为 6 个核心工具**：只读免开任务、首次编辑自动建隔离分支、扁平批量读写、单包 20KB 分页防撑爆上下文 |

---

## 2. 本机源码级实测基线（设计依据）

以下约束均已对照本机 `dsh 0.1.5-rc.1` 源码与磁盘数据核实：

1. **Gemini Desktop 网络路径**：本机 `Gemini.exe`（`1.24.1`）加载的是 `https://gemini.google.com/app`，不支持本地 `stdio` MCP；只能走网页端 `Connected Apps → Custom apps`，由 **Google 云端服务器**访问公网 HTTPS Streamable HTTP（`/mcp`）并完成 OAuth 2.1（PKCE S256）握手。
2. **自定义 Profile 正确初始化姿势**：
   - `dsh` 无内置“纯 base”模板；必须先执行 `dsh plugin --profile gemini-bridge list` 初始化基于 `dsh-base` 的独立 profile 目录（绝不触碰 `desktop` profile），并将其 `patchReload` 设为 `startup`。
   - `config/bridge.patch.yml` 中的插件相对路径按补丁文件所在目录解析，必须写 `../dist/plugin.js`。
3. **插件禁用与权限预设自洽规则（避坑关键）**：
   - 必须保留 `dsh-base` 默认自洽的 `sandbox-policy: read-only` 与 `approval: ask` 组合——若单改 `approval: never` 会导致 `dsh-permission-presets` 因匹配不到预设在启动时直接抛错（`dsh-permission-presets/lib/index.js:112`）。防越界升权的正确做法是在桥接层 Schema 中**彻底不暴露 `sandbox_permissions` 与 `justification` 参数**，使工具永不进入升权分支。
   - 必须一并禁用：`llm-deepseek`、`llm-pi-ai`、`session-title-llm`、`web`、`web-search-deepseek`、`web-fetch-http`、`tool-web`、`session-telemetry-otel`、`codegraph-mcp`（来自全局 `~/.dsh/cordis.patch.yml`），以及 **`tool-jobs`**（`dsh-tool-jobs` 在任务结束时会调用 `owner.followup` 或 `owner.inject` 向 Agent 投递消息；禁用它并由桥接层直接调 `ctx.jobs` 服务可彻底避免唤醒无 LLM 的空闲 Agent）。
4. **Windows ACL 沙盒的真实物理边界（重要安全事实）**：
   - 实测本机 `G:\` 盘符未授予 `Everyone` 写权限（`icacls G:\` 核验通过），因此 `dsh-sandbox-windows-acl` 的**写入隔离**在本机完全生效。
   - 但 `dsh` 官方文档与源码明确：`WRITE_RESTRICTED` 受限令牌**仅限制写操作，不限制读取文件与建立网络连接**（`dsh-sandbox-windows-acl/README.zh.md:114`）。
   - 因此：**文件读写搜索工具**可由桥接层代码 100% 锁死在白名单目录内；而一旦开放 **`pwsh` 任意命令执行**，子进程就能读取当前 Windows 账户可读的任意磁盘文件并联网外发。本方案默认关闭 `enable_pwsh`（见 4.3 节安全分级）。
5. **Worktree `.git` 隔离与宿主代提交**：
   - 在隔离 Worktree 内，沙盒允许写 Worktree 根目录（含其中的 `.git` 引导文件），但**禁止写主仓库的 `.git` 目录**。
   - 这带来两个必然要求：① 沙盒内无法自行执行 `git commit`，必须在验收保留（`dsh_finish(keep)`）时由**宿主桥接器代为创建快照提交**，否则分支是空的；② 宿主桥接器对 Worktree 跑任何 `git` 命令时，严禁信任 Worktree 内的 `.git` 文件或钩子，必须显式传入 `--git-dir=<主仓库真实 worktree gitdir>`、`--work-tree=<worktree 目录>` 及 `-c core.hooksPath=NUL -c core.fsmonitor=false -c diff.external=`，彻底封死篡改 `.git` 触发宿主命令执行的逃逸链。
6. **历史会话跨版本兼容**：
   - 实测本机 `~/.dsh/sessions` 现有 45 个会话文件：`v0`（12 个）、`v3`（23 个）以及新版桌面端产生的 **`session.v4.jsonl.zstd`（10 个）**。
   - 全局 CLI `0.1.5-rc.1` 的 `sessionPersistence` 最高只认到 `v3`（会静默跳过 `v4`）。桥接层历史读取器采用“双轨只读”：`v0~v3` 调 `sessionPersistence` 原生读取，`v4+` 使用本机 Node 24.15 内置的 `node:zlib.zstdDecompressSync` 解压提取对话文本，确保最近会话一个不漏。

---

## 3. 总体架构

```text
Google Gemini Desktop (本地软件界面，100% 仅消耗 gemini.google.com 网页端额度)
   │  Google 云端发起调用：HTTPS + OAuth 2.1 (PKCE S256 / Bearer)
   ▼
Tailscale Funnel 免费公网入口 (https://<machine>.<tailnet>.ts.net → 0 元免域名)
   │  反向代理至本机回环 127.0.0.1:8787
   ▼
本地 Node.js 桥接服务（dsh --profile gemini-bridge --patch ./config/bridge.patch.yml）
   ├── [鉴权与协议网关] 单用户 OAuth 2.1 (精确回调白名单 + 首次绑定后关 DCR + 指数退避)
   │                   + Streamable HTTP MCP (/mcp) + 操作审计日志 (logs/audit.jsonl)
   ├── [双向路径守卫] 白名单热加载 + 禁入系统/自身目录保护 + 入参/搜索结果双重敏感文件过滤
   ├── [外部 Worktree 隔离器] 目录置于项目外 (%LOCALAPPDATA%\gemini-dsh-bridge\worktrees)
   │                         + 固定 --git-dir 安全调用 + 宿主快照代提交
   └── [DSH 纯手脚内核]（物理禁用全部 LLM / Web / Telemetry / Tool-Jobs 唤醒）
          ├── ctx.agents + agent.session.append("sandbox/mode")（绑定工作区与读写策略）
          ├── ctx.tools.execute({ callId, name, arguments, agent, signal })
          │      └── 复用 dsh 原生 read / write / edit (含先读后改版本锁) / glob / grep
          ├── (可选开关) pwsh + ctx.jobs 后台任务流式读取与强杀
          └── ctx.sessionPersistence + Node 24 Built-in Zstd → 读取 v0~v4+ 历史会话
```

---

## 4. 核心模块与安全设计

### 4.1 Phase 0 先行探针原则（避免盲目铺开）
在编写完整业务代码前，先用最小探针脚本验证三件事：
1. 本机免费 Tailscale Funnel 与当前网络环境（含本地代理软件共存情况）能否稳定暴露 `https://*.ts.net/mcp`；
2. 你的 Google 账号在 Gemini Desktop / 网页端 `Connected Apps → Custom apps` 能否正常发起 OAuth 握手，并抓出 Google 实际发送的精确 `redirect_uri`；
3. 实测 Gemini 云端单次 MCP 工具调用的真实超时秒数。

### 4.2 配置文件与白名单延迟维护（`config.yaml`）
支持**初始空白名单（`allowed_workspaces: []`）**，后续你随时打开 `config.yaml` 填入项目目录保存即刻生效，**无需重启服务**：

```yaml
server:
  host: "127.0.0.1"        # 非 127.0.0.1 / ::1 拒绝启动
  port: 8787
  public_base_url: ""      # 开启 Tailscale Funnel 后填入 https://xxx.ts.net

# 允许操作的本地工作区列表（初始为空，随时编辑保存即生效）
allowed_workspaces: []
  # 示例：
  # - "C:/Projects/YourRepo"

security:
  # 硬性禁入保护：即使误填进 allowed_workspaces，程序也会直接拒绝盘符根目录、
  # 用户主目录(%USERPROFILE%)、~/.dsh 目录以及本桥接项目自身目录
  blocked_file_patterns:
    - "**/.env"
    - "**/.env.*"
    - "**/*.pem"
    - "**/*.key"
    - "**/*.pfx"
    - "**/.credentials.yaml"
    - "**/*secret*"
    - "**/.git/**"
  # 历史会话可见范围：
  # - "allowed_only"（默认推荐，仅让 Gemini 看到白名单项目下的历史会话，防其他项目隐私外发）
  # - "all"（允许查看本机全部 dsh 历史会话）
  history_scope: "allowed_only"

  # 是否开放远程 PowerShell 命令执行（见 4.3 节说明，默认关闭）
  enable_pwsh: false

isolation:
  # Worktree 必须存放在本桥接仓库之外，防止自身被污染或嵌套 Git 冲突
  worktree_root: "%LOCALAPPDATA%/gemini-dsh-bridge/worktrees"
  branch_prefix: "task/gemini-"

oauth:
  # 首次在 Gemini 完成绑定后建议改为 false，彻底关闭动态客户端注册接口
  allow_dynamic_registration: true
  access_token_ttl_hours: 720
  # 经 Phase 0 实测确认后仅保留精确回调地址，不使用宽泛域名通配
  allowed_redirect_uris:
    - "https://oauth-redirect.googleusercontent.com/r/gemini"
    - "https://vertexaisearch.cloud.google.com/oauth-redirect"
```

### 4.3 命令执行（`pwsh`）的三档安全选择
由于 Windows 自带 `WRITE_RESTRICTED` 沙盒不限制读取磁盘其他文件与联网，命令执行设计为可配置开关：
- **档位 A（默认，`enable_pwsh: false`）**：只注册 6 个代码探索、隔离修改、Diff 审查与历史查看工具。因为全部经过桥接层严格的物理路径校验与结果过滤，**即使 Token 泄露或遇到恶意提示词注入，也绝对读不到白名单以外的任何文件**。日常由 Gemini 改好代码、你在本机终端跑测试。
- **档位 B（隔离账户运行 + `enable_pwsh: true`）**：新建一个专用的 Windows 标准低权限本地账户运行桥接服务，只给该账户授予指定项目目录的 NTFS 读写权限，从操作系统层面封死跨目录读取，同时享受 Gemini 自动跑编译和测试。
- **档位 C（当前账户直接开启 `enable_pwsh: true`）**：最省事，写操作依然受 Worktree Windows ACL 沙盒保护不会改坏外部文件，但需知晓子进程拥有当前账户的磁盘读取权限。

### 4.4 双向路径守卫与防逃逸细节
1. **入参物理路径校验**：`dsh` 自身的 `read` 不限制读工作区外文件，且 `workspace-write` 允许写私有临时目录；因此**桥接层必须在调用 `ctx.tools.execute` 之前自行强制校验物理路径**（`fs.realpathSync.native`，新建文件校验最近已存在父目录），确保 100% 落在目标工作区或对应 Worktree 内，并拦截 `blocked_file_patterns`。
2. **搜索结果二次清洗**：`glob` 与 `grep` 搜索整个目录时，桥接层对返回的每一条文件路径再次匹配 `blocked_file_patterns`，自动剔除命中敏感模式的条目；若结果超长触发 `dsh` 本地 `spill` 临时文件提示，桥接层自动剥离本地临时路径并替换为 `offset` 分页续读指引。
3. **操作审计留痕**：直接调用 `ctx.tools.execute` 不会自动写入 `dsh` 对话事件流；桥接层独立将每次工具调用的时间、参数摘要与结果状态追加写入 `logs/audit.jsonl`。

### 4.5 OAuth 2.1 与 Tailscale Funnel 反代加固
1. **防锁死防爆破**：Tailscale Funnel 转发到 `127.0.0.1:8787` 的流量源地址均为本机回环，不能按 IP 限流，也不能做“输错 5 次彻底锁死账号”（否则外网恶意扫描会把你自己锁在门外）。正确做法：**全局并发审批互斥 + 输错后响应延迟按指数退避（1s → 2s → 4s → 最高 15s） + 32 字节高熵 `ADMIN_APPROVAL_SECRET`（`crypto.timingSafeEqual`） + 表单 CSRF 校验**。
2. **防调试模式误暴露**：当 `AUTH_MODE=bearer`（仅限本地测试）时，若请求携带 `Tailscale-User-*`、`X-Forwarded-For` 或非本机 `Host` 头，服务端立即以 `403` 拒绝，防止静态调试模式意外暴露到公网。
3. **凭据零明文落盘**：已签发的 `access_token` / `refresh_token` 在 `data/tokens.json` 中仅保存 SHA-256 哈希与过期时间戳；提供 `scripts/revoke_tokens.ps1` 支持随时一键吊销全部连接。

---

## 5. 精简高效的 MCP 工具契约（6 个核心工具 + 2 个可选命令工具）

为适配 Gemini 云端模型特点，去掉所有嵌套联合类型数组，全部采用**扁平字段 + 20KB 单次响应上限 + 自动任务管理**：

### 核心必选工具（6 个）

1. `workspace_list()`（只读）
   - 返回 `config.yaml` 中当前允许访问的工作区、Git 当前分支、主工作区是否干净，以及当前未完结的隔离修改任务（`task_id`）。若白名单为空，返回配置文件路径与添加示例。

2. `dsh_inspect(workspace: string, ops: Array<{ kind: "glob" | "grep" | "read", pattern?: string, file_path?: string, include?: string, offset?: number, limit?: number }>, task_id?: string)`（只读）
   - **免开任务直接探索**：传 `workspace` 即可在一次请求里批量执行最多 8 步找文件（`glob`）、搜代码（`grep`）或分页读文件（`read`）。
   - 若传入正在修改中的 `task_id`，则自动针对该隔离 Worktree 执行读取，并在对应 `dsh` Agent 会话中完成“先读后改”版本登记。总输出控制在 `20KB` 以内，超限优雅截断并提示下一批起点。

3. `dsh_edit(workspace: string, ops: Array<{ kind: "edit" | "write", file_path: string, old_string?: string, new_string?: string, content?: string, replace_all?: boolean }>, task_id?: string, label?: string)`（隔离写入）
   - **自动开启方案 A 隔离分支**：首次修改不传 `task_id` 时，自动在外部 `worktree_root` 创建 `task/gemini-<task_id>` 独立 Worktree、绑定 `workspace-write` 模式的 `dsh` Agent，并返回新 `task_id`；后续修改传同一 `task_id` 即可在同分支连续修改（若目标文件尚未在该 `task_id` 中读取过，支持桥接器在首次自动建任务时校验主工作区同版本后预读登记，或提示先用 `dsh_inspect` 确认上下文）。
   - **单文件原子、逐项回报**：按顺序调用 `dsh` 原生 `edit` / `write`，精确返回每一项的成功/失败原因及变更行数摘要（不虚构跨文件事务回滚）。

4. `dsh_review(task_id: string, file_path?: string, page: number = 1)`（只读）
   - 查看隔离 Worktree 中的完整变更状态（含已修改文件与**新增未跟踪文件**）：第一页优先返回文件变更统计清单（`git status` + `diff --stat`）与前部 Unified Diff，可通过 `file_path` 或 `page` 按页细看，单页不超过 `20KB`。

5. `dsh_finish(task_id: string, action: "keep" | "discard", commit_message?: string)`（状态收尾）
   - `keep`（验收通过）：由宿主桥接器通过安全固定的 `--git-dir` / `--work-tree` 将隔离分支内的改动（含新增文件）**自动生成一次快照提交**到 `task/gemini-<task_id>` 分支，释放内存中的 `dsh` Agent，并返回你在主仓库查看或合并该分支的本地 Git 命令提示（绝不自动合并污染主分支）。
   - `discard`（放弃重来）：释放 Agent、强杀关联任务、彻底删除该临时 Worktree 目录与临时分支。

6. `dsh_history(action: "list" | "read", session_id?: string, workspace_filter?: string, limit: number = 20, offset: number = 0)`（只读）
   - 列出或分页读取 `~/.dsh/sessions` 中的本地历史会话（兼容 `v0~v4+` `.jsonl.zstd`，自动过滤掉本桥接器自己创建的无对话工具会话，按 `history_scope` 过滤工作区，折叠冗长推理过程并脱敏密钥文本）。

### 可选命令工具（2 个，仅当 `enable_pwsh: true` 时注册）

7. `dsh_pwsh(task_id: string, command: string, description: string, workdir_rel?: string, timeout_ms: number = 30000, run_in_background: boolean = false)`
   - 在 `task_id` 对应的隔离目录内通过 `dsh` 原生 `pwsh` 工具执行命令；前台最大同步等待 `30s`（防云端 HTTP 超时），长耗时编译测试传 `run_in_background: true` 返回 `job_id`。
8. `dsh_job(action: "list" | "output" | "kill", job_id?: string, wait_ms: number = 5000)`
   - 直接调用 `ctx.jobs` 查看后台进程状态、增量读取输出或终止进程树。

---

## 6. 目录结构

```text
gemini-dsh-bridge\
├── DESIGN.md                  # 本终审设计文档
├── package.json               # Node 24 + TypeScript + @modelcontextprotocol/sdk + zod + yaml
├── tsconfig.json
├── .env.example               # 端口与鉴权环境变量模板
├── .gitignore                 # 忽略 .env、data/、logs/、dist/、node_modules/
├── config.yaml                # 白名单（初始 []）、敏感规则、enable_pwsh 开关（热加载）
├── config/
│   └── bridge.patch.yml       # dsh 补丁：禁用全部 LLM/Web/Telemetry/Tool-Jobs，挂载 ../dist/plugin.js
├── src/
│   ├── plugin.ts              # dsh Cordis 插件入口与生命周期托管
│   ├── config_loader.ts       # config.yaml 热读取、禁入目录校验、物理路径与敏感文件双向过滤
│   ├── worktree_manager.ts    # 外部 Worktree 隔离、安全 --git-dir 调用、宿主代提交与清理
│   ├── tool_bridge.ts         # 6(+2) 个 MCP 工具编排、20KB 分页截断与 ctx.tools / ctx.jobs 适配
│   ├── history_reader.ts      # sessionPersistence (v0~v3) + Node 24 zlib zstd (v4+) 历史读取与脱敏
│   ├── oauth.ts               # OAuth 2.1 (RFC 9728/8414 + PKCE S256 + 精确回调 + 指数退避 + 哈希存储)
│   └── http_server.ts         # 127.0.0.1 绑定、反代防误暴露校验与 Streamable HTTP /mcp 挂载
├── scripts/
│   ├── probe_phase0.ps1       # Phase 0 最小连通性探针启动脚本（先行验证 Gemini Custom Apps 握手）
│   ├── init_env.ps1           # 生成 .env 强随机密钥 + 初始化 gemini-bridge profile（不动 desktop）
│   ├── start_bridge.ps1       # 启动桥接服务
│   ├── revoke_tokens.ps1      # 一键吊销所有已签发 OAuth Token
│   └── register_autostart.ps1 # （可选）注册 Windows 后台自启计划任务
└── tests/
    └── bridge.test.ts         # 自动化安全与闭环验收测试
```

---

## 7. 分阶段实施路线与验收红线

1. **阶段一（Phase 0 连通性实测，约 15 分钟）**：跑通 `Tailscale Funnel` + 极简 OAuth/MCP 探针，在你的 Gemini Desktop 里完成一次真机绑定测试，锁定 Google 精确 `redirect_uri` 与超时窗口。
2. **阶段二（DSH 零 LLM 插件内核与安全护栏）**：初始化 `gemini-bridge` profile，验证 `--dump-config` 中所有 LLM 与外发模块全部 `disabled: true`；实现双向路径守卫、外部 Git Worktree 隔离器与宿主安全代提交。
3. **阶段三（6+2 工具桥接与 `v0~v4+` 历史解码）**：接通 `dsh_inspect`、`dsh_edit`、`dsh_review`、`dsh_finish`、`dsh_history`（及受开关控制的 `dsh_pwsh`/`dsh_job`）。
4. **阶段四（全套安全自动化验收）**：覆盖空白名单拦截、软链/`..` 路径逃逸拦截、`grep` 敏感文件二次过滤、篡改 Worktree `.git` 防逃逸、主工作区零污染快照提交、OAuth PKCE 闭环与反代防误暴露测试。
