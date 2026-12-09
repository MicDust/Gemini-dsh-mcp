# Gemini Desktop ↔ 本地 DSH 纯手脚底座 MCP 桥接设计方案（v2.1 终审定稿版）

> **版本说明**：原有兼容基线来自 Windows 64-bit、`dsh 0.1.5-rc.1`、Node.js `v24.15.0`、Gemini Desktop `1.24.1` 的历史联调。本次两档权限与双模式编辑按已审批规格改造，仅完成代码、测试编写及静态审查，尚未构建、运行测试或真机验证。本地 `.agents/skills` 只读接入同样仅完成实现、离线用例编写与静态审查。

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
| **写代码安全** | 笼统创建分支或子进程黑盒写入 | **两档权限 + 双模式**：Git 根目录外部 Worktree 隔离并安全代提交；普通/无提交目录修改或删除前备份文件与原目录结构，冲突预检后恢复内容及空目录 |
| **命令执行边界** | 误以为沙盒能防一切读取 | 如实对齐 Windows `WRITE_RESTRICTED` 物理边界：**默认关闭远程命令执行（`enable_pwsh: false`）**，按需分档开启 |
| **历史会话互通** | 不支持 | 兼容读取 `~/.dsh/sessions` 全部版本（`v0~v3` 走原生接口，`v4+` 走 Node 24 内置 `zlib.zstdDecompressSync`） |
| **Gemini 交互体验** | 必须先手动开任务、单文件逐次往返 | **7 个核心工具**：只读免开任务，首次编辑自动分流并返回 task_id，最多十六项操作、96KB 分页 |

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
   ├── [权限与路径守卫] read_write / read_only 最长匹配 + 热加载失败写熔断 + 双向敏感过滤
   ├── [任务分流 probeGit] Git 子目录/异常元数据拒绝；同一外部托管区存两类任务
   │      ├── root：task-<id> Worktree + 固定 --git-dir + 宿主快照代提交（主工作区不变）
   │      └── none/unborn：inplace-<id> 原始 blob + pending/pendingDelete 清单与 removedDirs（原目录立即改变）
   │                          └── keep 清备份 / discard 全量预检 → 逐文件原子恢复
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
支持两档白名单和空子键，保存后下一次工具调用生效，**无需重启服务**。当前部署配置保留 10 个路径（3 个可写、7 个只读）；以下为配置格式示例：

```yaml
server:
  host: "127.0.0.1"        # 非 127.0.0.1 / ::1 拒绝启动
  port: 8787
  public_base_url: ""      # 开启 Tailscale Funnel 后填入 https://xxx.ts.net

# 两档目录必须已存在；各档独立配置 enable_pwsh 与 paths（空档可写 []、null 或省略）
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

isolation:
  # Worktree 与原地备份均须在桥接项目之外，且不得与任一白名单目录包含或被包含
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

`BridgeConfig.allowed_workspaces` 保存真实路径去重后的并集，历史读取继续复用；`writable_workspaces` 和 `readonly_workspaces` 分别保存显式条目。权限按最长匹配决定，等长只读优先；同一物理目录双档重复时告警并从可写档移除。旧字符串数组兼容但全部降级只读并告警。`lastError()` 在解析失败后持续保留错误，失败签名不反复刷日志，也不作为成功缓存；修复成功清空错误。`dsh_edit` 和 `dsh_pwsh` 在任何资源创建前返回 `CONFIG_STALE_WRITE_BLOCKED`，读工具沿用旧快照。

### 4.3 命令执行（`pwsh`）的分档安全控制
由于 Windows 自带 `WRITE_RESTRICTED` 沙盒不限制读取磁盘其他文件与联网，命令执行在 `allowed_workspaces.read_write` 与 `allowed_workspaces.read_only` 两档内各自通过 `enable_pwsh` 精细控制（任一档位为 `true` 时向 MCP 注册 `dsh_pwsh` 与 `dsh_job`）：
- **两档全关（`enable_pwsh: false`）**：默认注册 7 个代码探索、修改、Diff 审查、历史与技能查看工具（skills.enabled 关闭后减少 1 个），子进程零启动。
- **`read_write.enable_pwsh: true`**：允许在可写档位的 Worktree 隔离任务及非 Git 原地任务（或免任务普通可写目录）中以 `workspace-write` 沙盒执行编译与测试命令；若对有提交的 Git 仓库未传 `task_id` 直接传 `workspace`，默认采用 `read-only` 沙盒以防意外直改主分支。
- **`read_only.enable_pwsh: true`**：允许对只读档目录免建任务直接传 `workspace` 运行查看或诊断命令，全程强制使用 `read-only`（Windows `WRITE_RESTRICTED`）沙盒；已有任务热切回只读档后执行命令也会自动降级为只读沙盒。
- 如需进一步封死命令跨目录读取，可新建专用低权限 Windows 本地账户运行桥接服务并仅授予目标目录 NTFS 权限。

### 4.4 双向路径守卫与防逃逸细节
1. **入参物理路径校验**：`dsh` 自身的 `read` 不限制读工作区外文件，且 `workspace-write` 允许写私有临时目录；因此**桥接层必须在调用 `ctx.tools.execute` 之前自行强制校验物理路径**（`fs.realpathSync.native`，新建文件校验最近已存在父目录），确保 100% 落在目标工作区或对应 Worktree 内，并拦截 `blocked_file_patterns`。
2. **搜索结果二次清洗**：`glob` 与 `grep` 搜索整个目录时，桥接层对返回的每一条文件路径再次匹配 `blocked_file_patterns`，自动剔除命中敏感模式的条目；若结果超长触发 `dsh` 本地 `spill` 临时文件提示，桥接层自动剥离本地临时路径并替换为 `offset` 分页续读指引。
3. **操作审计留痕**：直接调用 `ctx.tools.execute` 不会自动写入 `dsh` 对话事件流；桥接层独立将每次工具调用的时间、参数摘要与结果状态追加写入 `logs/audit.jsonl`。
4. **可写权限与分档命令守卫**：目录先 `requireWorkspace` 再 `requireWritable`；每个文件再次按物理路径检查嵌套只读覆盖。Worktree 文件与命令目录映射回原工作区后做同一最长匹配检查。切回只读禁止编辑，命令按 `read_only.enable_pwsh` 决定禁止或降级为只读沙盒，仍允许读取、审阅、收尾（包括还原）；移出白名单的任务恢复时校验绑定后保留，但不预建 Agent。后台作业 list/output 隐藏移出目录的任务，kill 仍允许本桥接活跃句柄止损。
5. **原地文件与目录防护**：写入只接受独立普通文件；删除支持普通文件与目录，逐段 lstat 拒绝符号链接/目录联接、跨卷挂载及类型变化。子树按工作区根相对路径逐节点检查敏感规则、硬性禁入和嵌套只读权限；原地文件要求 nlink === 1。单次删除最多 512 个节点、相对子树深度 32 层；单文件原始备份上限 32 MiB、单任务累计 64 MiB、原有目录记录最多 1024 项。最近现存父目录的 Git 探测若为 root/inside/unknown 则拒绝；Git 探测最后一次 await 返回后，预检、备份与清单落盘、逐文件 unlink/自底向上 rmdir、finally 对账全程同步，不使用递归 rm。Windows 仅 EPERM/EACCES 时重检后 chmod 并重试一次。外部托管区由 `assertStoreRoot` 统一校验；备份目录、清单与 blob 均检查绑定及链接。
6. **备份状态与回滚**：`manifest.json` 用 UTF-8 BOM 原子落盘，首次写入或删除前保存原字节 blob 并置 pending；删除另置可选 pendingDelete、以 removedDirs 记录原有目录，成功删除将 current 置 null。备份失败清理本批 blob；部分删除按实际磁盘结果撤掉未使用的新条目并清除 pending，不将未删文件误标 tainted。重启分别对账普通写入和主动删除；外部改动标记永不自动清除。discard 全量检查 blob、路径、磁盘版本及原目录占用，冲突零写入；通过后释放 Agent、逐文件 fsync/rename 恢复或移除新建文件，计算原有目录与全部祖先的保护集，再清理非保护的新建空目录，最后自浅到深逐级 mkdir 恢复原有空目录。中断可重试；禁止原文件/目录类型互换，允许同名文件重写和原目录内重建文件。

### 4.5 OAuth 2.1 与 Tailscale Funnel 反代加固
1. **防锁死防爆破**：Tailscale Funnel 转发到 `127.0.0.1:8787` 的流量源地址均为本机回环，不能按 IP 限流，也不能做“输错 5 次彻底锁死账号”（否则外网恶意扫描会把你自己锁在门外）。正确做法：**全局并发审批互斥 + 输错后响应延迟按指数退避（1s → 2s → 4s → 最高 15s） + 32 字节高熵 `ADMIN_APPROVAL_SECRET`（`crypto.timingSafeEqual`） + 表单 CSRF 校验**。
2. **防调试模式误暴露**：当 `AUTH_MODE=bearer`（仅限本地测试）时，若请求携带 `Tailscale-User-*`、`X-Forwarded-For` 或非本机 `Host` 头，服务端立即以 `403` 拒绝，防止静态调试模式意外暴露到公网。
3. **凭据零明文落盘**：已签发的 `access_token` / `refresh_token` 在 `data/tokens.json` 中仅保存 SHA-256 哈希与过期时间戳；提供 `scripts/revoke_tokens.ps1` 支持随时一键吊销全部连接。

---

## 5. 精简高效的 MCP 工具契约（7 个核心工具 + 2 个可选命令工具）

为适配 Gemini 云端模型特点，去掉所有嵌套联合类型数组，全部采用**扁平字段 + 96KB 单次响应上限 + 自动任务管理**：

### 核心工具（默认 7 个，skills.enabled 可隐藏技能工具）

1. `workspace_list()`（只读）
   - 每项返回 `workspace`、`access`、`access_label`、`git`（none/unborn/root/inside/unknown）、`edit_mode`（none/worktree/in-place-backup/unavailable）、`pwsh_available`；root 额外返回 branch/clean，单目录异常写 note。活跃任务含 task_id/workspace/mode/label/status，仅 Worktree 有 branch；移出白名单只提示暂停计数，配置损坏返回 config_warning，空名单提供两档示例。

2. `dsh_inspect(workspace: string, ops: Array<{ kind: "glob" | "grep" | "read", pattern?: string, file_path?: string, include?: string, offset?: number, limit?: number }>, task_id?: string)`（只读）
   - **免开任务直接探索**：传 `workspace` 即可在一次请求里批量执行最多 16 步找文件（`glob`）、搜代码（`grep`）或分页读文件（`read`）。单次 `read` 由 `bridge.patch.yml` 中 `tool-fs` 的 `readLimit: 10000` 和 `readMaxBytes: 80KB` 控制，超出时返回 `offset` 续读提示。
   - 传 `task_id` 时，Worktree 读取隔离目录，原地任务读取原目录，均使用同一任务 Agent 登记“先读后改”版本；切回只读仍可读取。总输出不超过 `96KB` 且单批耗时预算 `25 秒`，超限提示下一批起点。

3. `dsh_edit(workspace: string, ops: Array<{ kind: "edit" | "write" | "delete", file_path: string, old_string?: string, new_string?: string, content?: string, replace_all?: boolean, recursive?: boolean }>, task_id?: string, label?: string)`（可写目录编辑与删除）
   - 先检查配置熔断、目录可写、任务归属、所有操作字段与目标文件可写，再创建/复用任务。Git root 自动建立外部 Worktree，none/unborn 创建原地备份任务；inside/unknown 拒绝。回复首部明确 task_id 与模式，部分失败仍保留该首部供续用。最多 32 个活跃任务，原地任务同目录及父子目录互斥（含收尾中）。
   - 首次自动任务的 edit 可以预读已有文件；write 覆盖仍须在同一 task_id 先读。原地每次写入先 prepareInPlaceWrite，再调用原生工具，最后 settle；保留 FS_NOT_OBSERVED / FS_STALE_VERSION 保护。
   - **逐项生效与回报**：`edit` / `write` 沿用原生工具与字段容忍度；仅 `delete` 支持 recursive，且不得携带 content/old_string/new_string/replace_all。宿主级 delete 非空目录须显式 recursive: true；根路径在建任务前拒绝，不留下孤立任务。删除前检查同任务及父子工作区所有句柄的 running/stopping 作业；原地 Git 探测返回后再次检查。成功返回文件/目录类型和删除计数；执行阶段失败可能部分生效，按磁盘结果保留可回滚记录，不承诺跨文件事务。

4. `dsh_review(task_id: string, file_path?: string, page: number = 1)`（只读）
   - 查看隔离 Worktree 中的完整变更状态（含已修改文件与**新增未跟踪文件**）：第一页优先返回文件变更统计清单（`git status` + `diff --stat`）与前部 Unified Diff，可通过 `file_path` 或 `page` 按页细看，单页不超过 `96KB`。
   - Worktree 的跟踪补丁用 `--diff-filter=d` 排除删除正文，避免超大删除 diff 超过 Git 缓冲上限；完整 D 清单、删除数量和 diff --stat 仍保留。Git 不跟踪空目录，隔离副本删除空目录只返回即时计数，主工作区不变。
   - 原地任务按清单显示 M/A/无变化/D 与外部改动；文本修改用安全 git diff --no-index 并将头部路径重写为 a/b 相对路径，新文件复用 newFileHunk。任一侧大于 4 MiB 或含空字节只输出摘要；敏感路径/链接隐藏内容，显式敏感 file_path 报 FILE_BLOCKED；Windows 过滤不区分大小写并支持反斜杠。
   - 主动删除原文件使用校验过的原始 blob 生成 deletedFileHunk，超过 4 MiB、含空字节或超过 256 KiB 的文本仅摘要；任务新建后删除显示无变化，外部删除仍明确警告。removedDirs 展示 `D 路径/（已删除目录）`，路径过滤支持目录子树，敏感与链接路径隐藏。

5. `dsh_finish(task_id: string, action: "keep" | "discard", commit_message?: string)`（状态收尾）
   - `keep`（验收通过）：由宿主桥接器通过安全固定的 `--git-dir` / `--work-tree` 将隔离分支内的改动（含新增文件）**自动生成一次快照提交**到 `task/gemini-<task_id>` 分支，释放内存中的 `dsh` Agent，并返回你在主仓库查看或合并该分支的本地 Git 命令提示（绝不自动合并污染主分支）。
   - `discard`（放弃重来）：释放 Agent、强杀关联任务、彻底删除该临时 Worktree 目录与临时分支。
   - 原地 `keep` 保留原目录改动并删除备份，忽略 commit_message；`discard` 全量冲突预检后还原原字节、删除任务新建文件、保护原目录及其祖先并清理其他新建空父目录，再逐级恢复原有空目录。不恢复自定义 NTFS ACL 或只读属性。Worktree 文件删除进入快照后仍须用户合并分支才影响主工作区。BACKUP_MISSING 时不能回滚但允许 keep；收尾意图已持久化后只允许重试相同 action，重复完成报 TASK_NOT_ACTIVE。

6. `dsh_history(action: "list" | "read", session_id?: string, workspace_filter?: string, limit: number = 20, offset: number = 0)`（只读）
   - 列出或分页读取 `~/.dsh/sessions` 中的本地历史会话（兼容 `v0~v4+` `.jsonl.zstd`，自动过滤掉本桥接器自己创建的无对话工具会话，按 `history_scope` 过滤工作区，折叠冗长推理过程并脱敏密钥文本）。

7. `dsh_skill(action: "list" | "load" | "read_file", name?: string, query?: string, workspace?: string, file_path?: string, page: number = 1)`（只读，可关闭）
   - 默认免配置扫描 `~/.agents/skills`；仅在显式传入合法工作区时合并该目录的 `.agents/skills`，不向父目录查找，同名以工作区优先。`list` 搜索名称、简介、适用场景；`load` 读取正文及附属文件清单；`read_file` 按技能内相对路径读取文本。整个路径不创建 DshAgent、不调用 ctx.tools、不执行脚本或修改技能库。
   - `skills` 可选块默认 `{ enabled: true, user_dir: "~/.agents/skills", workspace_skills: true }`，路径展开为绝对路径且不要求目录存在；快照冻结，enabled 关闭后隐藏工具并返回 SKILLS_DISABLED。关闭工作区扫描仍必须验证传入的 workspace。配置热加载失败只熔断写入与命令，技能读取沿用旧快照。
   - 用户技能根在配置及扫描时校验禁入目录，禁止 `.claude/.codex/.dsh`、主目录、磁盘根与桥接项目；工作区入口两级、单技能目录、SKILL.md 和附属文件逐层校验真实路径，拒绝软链/目录联接逃逸。工作区文件额外经过 assertFileAllowed；敏感规则检查输入及物理相对路径。
   - frontmatter 对齐 dsh 文件技能：严格起止 `---`、BOM/CRLF 兼容、YAML maxAliasCount=32、合法 name 与 description，兼容三种 whenToUse 键；仅支持 disable-model-invocation 策略（布尔或 0/1），旧调用策略键无效。禁止模型调用的技能不列出、也不可加载或读取附属文件。
   - SKILL.md 上限 256KB，文本读取先检查前 8KB 空字节；附属文件上限 1MB，清单最多递归三层、展示 60 项并注明省略数。隐藏目录、敏感文件与外部链接不入清单。目录残留和隐藏/禁用条目静默忽略，异常最多展示前 5 条无正文摘要；完整文本先脱敏再做 96KB 分页，避免凭据跨页切断后漏脱敏，ToolBridge 出口继续统一脱敏。工作区技能附不受信任内容提示；审计只记 name/action/page 等安全摘要，不记 query 或正文。

### 可选命令工具（2 个，任一档位 `enable_pwsh: true` 时注册；技能默认开启时总计 9 个）

8. `dsh_pwsh(command: string, description: string, task_id?: string, workspace?: string, workdir_rel?: string, timeout_ms: number = 30000, run_in_background: boolean = false)`
   - 至少提供 `task_id` 或 `workspace`，按目标目录命中档位的 `enable_pwsh` 放行；配置损坏先熔断。可写档支持 Worktree 与原地目录（无 `task_id` 的已提交 Git 仓库默认只读沙盒），只读档强制只读沙盒。一律以后台方式启动并在 `timeout_ms`（≤30s）窗口内等待完成；超时未结束时自动转入后台继续运行并返回 `job_id`，由 `dsh_job` 查看输出或停止，不中途强杀。无任务后台句柄上限 16 个并自动淘汰已结束空闲句柄。
9. `dsh_job(action: "list" | "output" | "kill", job_id?: string, wait_ms: number = 5000)`
   - 从 `activeJobSources` 统一查询任务句柄与无任务后台命令句柄，list/output 只显示仍在白名单的工作区作业；kill 不受目录移出白名单影响。

---

## 6. 目录结构

```text
gemini-dsh-bridge\
├── DESIGN.md                  # 本终审设计文档
├── package.json               # Node 24 + TypeScript + @modelcontextprotocol/sdk + zod + yaml
├── tsconfig.json
├── .env.example               # 端口与鉴权环境变量模板
├── .gitignore                 # 忽略 .env、data/、logs/、dist/、node_modules/
├── config.yaml                # read_write / read_only 两档白名单、敏感规则、命令开关（热加载）
├── config/
│   └── bridge.patch.yml       # dsh 补丁：禁用全部 LLM/Web/Telemetry/Tool-Jobs，挂载 ../dist/plugin.js
├── src/
│   ├── plugin.ts              # dsh Cordis 插件入口与生命周期托管
│   ├── config_loader.ts       # config.yaml 热读取、禁入目录校验、物理路径与敏感文件双向过滤
│   ├── worktree_manager.ts    # 双模式任务与恢复、Git 探测、安全 --git-dir、宿主代提交
│   ├── in_place_backup.ts    # 文件备份、目录恢复、删除对账、差异审阅和冲突回滚
│   ├── safe_delete.ts         # 双模式共用的子树预检、节点即时重检与自底向上删除
│   ├── tool_bridge.ts         # 7(+2) 个 MCP 工具编排、96KB 分页截断、分键并发锁、超时转后台与 ctx.tools / ctx.jobs 适配
│   ├── skill_reader.ts        # .agents/skills 只读发现、正文与附属文本读取、路径守卫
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
3. **阶段三（7+2 工具桥接与 `v0~v4+` 历史解码）**：接通 `dsh_inspect`、`dsh_edit`、`dsh_review`、`dsh_finish`、`dsh_history`、`dsh_skill`（及受开关控制的 `dsh_pwsh`/`dsh_job`）。
4. **阶段四（全套安全自动化验收）**：覆盖空白名单拦截、软链/`..` 路径逃逸拦截、`grep` 敏感文件二次过滤、篡改 Worktree `.git` 防逃逸、主工作区零污染快照提交、OAuth PKCE 闭环与反代防误暴露测试。

## 8. 原地备份模式的限制与验收状态

- 管理任务 `dsh_edit` 触碰的文件与主动删除的原有目录结构，支持宿主级 delete 清理沙盒因缺少受限 SID 而无法移除的工作区内临时目录（如 PyInstaller `_MEI*`）；原目录立即变化，不是完整目录快照，也不是跨文件原子事务。当 `read_write.enable_pwsh: true` 时允许在原地目录执行命令，但命令自行产生的非 `dsh_edit` 文件改动不受备份跟踪（若命令修改了已备份文件，`discard` 会检测出冲突并零写入拦截）。原始字节与空目录可恢复，不恢复自定义 NTFS ACL、只读属性、时间戳、备用数据流等元数据。
- 外部程序与桥接器之间没有文件系统互斥。每次写入和恢复前检查路径/摘要，回滚阶段逐文件原子替换，但不能消除本机进程在检查与操作之间的竞争；执行期间应避免外部同时写入。
- tainted 永不自动清除；人工恢复到原始状态可跳过该文件后继续 discard。执行阶段中断保留备份，重试相同 discard。备份损坏需人工处理，缺失清单只允许 keep 释放。
- 全部备份位于统一外部托管区，孤儿 task-* / inplace-* 只告警，不自动删除；不要手工清理尚未收尾的备份。明文备份可能包含已获授权的原文件内容，应按工作区数据同等保护。
- 旧清单可兼容读取；含 pendingDelete/removedDirs 新字段的原地任务必须先收尾再降级，旧桥接器无法安全接管。
- `tests/bridge.test.ts` 保留原有 36 个顶层测试并同时新增双模式删除用例（空目录/只读文件回滚、崩溃对账、旧清单兼容）与本地技能离线用例（临时目录、配置热切换、解析/分页/脱敏、附属文件守卫、软链与工作区覆盖）。全仓 79 项自动化安全与功能验收测试已通过。

## 9. 已知体验边界与后续演进待办（TODO）

1. **文件修改带“安全收尾”机制（Git 隔离不直改主目录 / 普通目录改前备份）**：
   - **现状与注意事项**：普通目录（或无提交仓库）改动直接落盘，但后台自动保存改前单文件与目录结构备份，需通过 `dsh_finish(keep/discard)` 确认保留（清理备份）或一键撤销还原；已提交的 Git 仓库默认在外部隔离 Worktree 副本中修改，**不会直接改动当前主工作区文件**，`dsh_finish(keep)` 仅生成 `task/gemini-<task_id>` 快照分支，需人工确认或明确指示执行合并后才进入主分支。
   - **待优化方向**：评估更顺滑的收尾提醒、可选受控自动合入主分支策略或过期备份/快照分支自动巡检清理机制。
2. **严格受限于 `config.yaml` 白名单通行证**：
   - **现状与注意事项**：桥接器仅能访问 `config.yaml` 中显式列入 `read_write` 或 `read_only` 的目录（保存即热生效，无需重启服务），无法像本地全局 Agent 那样随意跨任意未授权目录读写。
   - **待优化方向**：探索更便捷的工作区授权管理体验（如命令行快捷增删白名单路径与状态巡检脚本）。
3. **分任务并发调度与前台超时自动转后台（云端单主脑）**：
   - **现状与注意事项**：纯读取与 `dsh_job` 不排队；同一工作区的修改和命令排队，最多等待 8 秒，超时返回 `WORKSPACE_BUSY` 提示稍后重试；不同任务与不同工作区可并发推进。`dsh_pwsh` 前台最多等待 `timeout_ms`（≤30 秒），超时未完自动转入后台并返回 `job_id` 继续运行，再通过 `dsh_job` 查看输出或停止。受限之处在于云端 Gemini 本身仍是单个主脑，不会自行派生多个独立子代理。
   - **待优化方向**：进一步提升多窗口协作时的任务编排提示，以及过期备份与快照分支巡检清理。
