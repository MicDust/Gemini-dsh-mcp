# Gemini Desktop ↔ 本地 DSH 纯手脚底座 MCP 桥接设计方案（v2.1 终审定稿版）

> **版本与验证口径说明**：历史真机全链路基线来自 Windows 11 64-bit、`gemini-dsh-bridge 0.1.0`、`dsh 0.1.5-rc.1`、Node.js `v24.15.0`、Gemini Desktop `1.24.1`（OAuth 2.1 + Tailscale Funnel + Worktree + 多帧 Zstd 历史读取）。后续增量演进（两档权限、原地直改+私有快照+自动回收、双模式 `delete`、本地 `.agents/skills`、统一任务恢复视图与命令风险边界提示）均在 `tests/bridge.test.ts` 中补齐了离线自动化测试用例（含真实 Windows Git、模拟 `dsh` 上下文）；当前提交的编译构建、离线测试执行、真实 Windows ACL 写入拦截以及 Gemini Desktop 端到端联调需在部署机按版本单独核验（详见 `README.md` 版本基线与分层验证状态表及本文第 7 节）。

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
| **写代码安全** | 笼统创建分支或子进程黑盒写入 | 默认原地直改 + 逐文件备份回滚 + Git 私有快照审阅；可选 Worktree；原地任务自动复用、过期自动保留清理 |
| **命令执行边界** | 误以为沙盒能防一切读取 | 如实对齐 Windows `WRITE_RESTRICTED` 物理边界：**默认关闭远程命令执行（`enable_pwsh: false`）**，按需分档开启 |
| **历史会话互通** | 不支持 | 因补丁已禁用 `session-persistence-jsonl`，`HistoryReader` 原生直读文件系统并逐帧解码 `v0~v4+` 的 `.jsonl` 与多帧 `.jsonl.zstd`（使用 Node 24 内置 `zlib.zstdDecompressSync`） |
| **Gemini 交互体验** | 必须先手动开任务、单文件逐次往返 | 默认 9 个基础工具（全部开启最多 18 个）。首次编辑自动分流并返回 task_id，最多十六项操作、96KB 分页 |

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
   - 因此：**文件读写搜索工具**可由桥接层代码 100% 锁死在白名单目录内；而一旦开放 **`pwsh` 任意命令执行**，子进程就能读取当前 Windows 账户可读的任意磁盘文件并联网外发。本方案默认关闭 `enable_pwsh`（见 4.2 节安全分级）。
5. **Worktree `.git` 隔离与宿主代提交**：
   - 在隔离 Worktree 内，沙盒允许写 Worktree 根目录（含其中的 `.git` 引导文件），但**禁止写主仓库的 `.git` 目录**。
   - 这带来两个必然要求：① 沙盒内无法自行执行 `git commit`，必须在验收保留（`dsh_finish(keep)`）时由**宿主桥接器代为创建快照提交**，否则分支是空的；② 宿主桥接器对 Worktree 跑任何 `git` 命令时，严禁信任 Worktree 内的 `.git` 文件或钩子，必须显式传入 `--git-dir=<主仓库真实 worktree gitdir>`、`--work-tree=<worktree 目录>` 及 `-c core.hooksPath=NUL -c core.fsmonitor=false -c diff.external=`，彻底封死篡改 `.git` 触发宿主命令执行的逃逸链。
6. **历史会话跨版本兼容**：
   - 实测本机 `~/.dsh/sessions` 同时存在 `v0`、`v3` 以及新版桌面端产生的多帧 `session.v4.jsonl.zstd`。
   - 为保持零持久化副效应，`config/bridge.patch.yml` 已显式禁用 `session-persistence-jsonl` 等持久化插件；`src/history_reader.ts` 统一直接只读扫描 `~/.dsh/sessions` 文件系统，对 `.jsonl` 与多帧 `.jsonl.zstd`（`v0~v4+`）使用 Node 24 内置 `node:zlib.zstdDecompressSync` 按帧魔数逐帧解码并按最高版本去重，确保最近会话不遗漏且容忍尾部残缺帧。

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
   ├── [启动兼容保险丝] compat_check.ts（校验 Node >= 24 / zstd、MCP SDK 1.12+ 契约与 dsh 宿主接口/版本）
   ├── [鉴权与协议网关] 单用户 OAuth 2.1 (4h/30d TTL + 首次绑定自动锁定 DCR + 15m 未激活清理 + 可配回调正则 + 指数退避)
   │                   + Streamable HTTP MCP (/mcp, Accept 兼容与 406 诊断) + 操作审计日志 (logs/audit.jsonl)
   ├── [权限与路径守卫] read_write / read_only 最长匹配 + 热加载失败写熔断 + 双向敏感过滤
   ├── [任务分流 probeGit] 默认原地修改，同工作区 acquire 复用；异常元数据拒绝
   │      ├── root/inside：inplace-<id> 文件备份 + refs/gemini/snap/<id> 编辑前私有快照
   │      ├── none/unborn：inplace-<id> 文件备份（不创建 Git 仓库）
   │      └── 可选 Worktree：仅 Git 根；task-<id> + 固定 gitdir + 宿主代提交
   │             原地 keep/自动回收保留改动并清双备份；discard 唯一来源为逐文件备份
   └── [DSH 纯手脚内核]（物理禁用全部 LLM / Web / Telemetry / Persistence / Tool-Jobs 唤醒）
          ├── ctx.agents + agent.session.append("sandbox/mode")（绑定工作区与读写策略）
          ├── ctx.tools.execute({ callId, name, arguments, agent, signal }) + 结构化错误码优先翻译
          │      └── 复用 dsh 原生 read / write / edit (含先读后改版本锁) / glob / grep
          ├── (可选开关) pwsh + ctx.jobs 后台任务流式读取与强杀
          └── HistoryReader 直读文件系统 + Node 24 Built-in Zstd 逐帧解码 → 读取 v0~v4+ 历史会话
```

---

## 4. 核心模块与安全设计

### 4.1 配置文件与白名单热维护（`config.yaml`）
支持两档白名单和空子键，保存后下一次工具调用生效，**无需重启服务**。仓库默认提交的 `config.yaml` 保持空白名单与命令关闭（部署前请在本机按实际授权填写）；以下为配置格式示例：

```yaml
server:
  host: "127.0.0.1"        # 非 127.0.0.1 / ::1 拒绝启动
  port: 8787
  public_base_url: ""      # 开启 Tailscale Funnel 后填入 https://xxx.ts.net

# 各档独立配置 enable_pwsh 与 paths（空档可写 []、null 或省略）；不存在的失效目录会自动跳过并告警，不阻断服务启动
allowed_workspaces:
  read_write:
    # 注意：开启后允许命令执行；Windows WRITE_RESTRICTED 仅限制写入，不限制读取当前账户其他文件与联网。
    # 普通/无提交可写目录中，命令自行产生的文件改动不在 dsh_edit 备份回滚范围内。
    enable_pwsh: false
    paths:
      - "C:/Projects/YourRepo"
      - "C:/Projects/PlainFolder"
  read_only:
    # 注意：只读档开启 enable_pwsh 仍允许命令读取当前 Windows 账户其他文件并联网，请勿等同于隔离读取。
    enable_pwsh: false
    paths:
      - "C:/Documents"
      - "C:/Projects/YourRepo/reference"

# 可选：未指定 workspace 时，dsh_inspect / dsh_edit / dsh_pwsh / dsh_codegraph 默认使用的工作空间（非禁入且位于白名单内；若指向白名单内已失效目录则自动降级为未设置并告警）
default_workspace: "C:/Projects/PlainFolder"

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
  git_mode: "in_place"                 # 或 worktree，旧配置缺省为原地
  worktree_workspaces: []               # 非禁入且位于可写白名单内；不存在的失效目录自动跳过并告警
  implicit_task_ttl_hours: 48            # >0 且 ≤8760
  max_backup_total_mb: 256               # 整数 1～65536，建议 ≥64
  max_git_snapshots_per_repo: 10         # 整数 1～100

oauth:
  allow_dynamic_registration: true
  # 首次授权绑定完成后自动锁定新动态客户端注册；如需重绑可运行 npm run clients:revoke 或临时设为 false
  lock_registration_after_bind: true
  unactivated_client_ttl_minutes: 15
  access_token_ttl_hours: 4
  refresh_token_ttl_days: 30
  allowed_redirect_uris:
    - "https://oauth-redirect.googleusercontent.com/r/gemini"
    - "https://vertexaisearch.cloud.google.com/oauth-redirect"
  # 可选：自定义回调正则（缺省使用内置 Google 官方精确模式，显式写 [] 关闭正则匹配）
  # allowed_redirect_uri_patterns:
  #   - "^https://oauth-redirect(?:-(?:sandbox|test))?\\.googleusercontent\\.com/(?:r|a)/user_bound_custom-mcp-[a-f0-9]{16,64}$"

ghost:
  enabled: false
  allow_actions: false
  binary: "~/.agents/tools/ghost/ghost-mcp.exe"
  call_timeout_ms: 25000
  idle_shutdown_minutes: 10
  max_image_kb: 1536
```

`BridgeConfig.allowed_workspaces` 保存真实路径去重后的并集，历史读取继续复用；`writable_workspaces` 和 `readonly_workspaces` 分别保存显式条目；不存在的失效目录（含未挂载盘符）在通过逻辑与物理禁入校验后自动跳过、记入 `missing_workspaces` 并在 `workspace_list` 中提示（若缺失的只读条目落在有效可写目录内，仍保留在 `readonly_workspaces` 维持最长匹配只读防线；硬性禁入目录与已存在普通文件仍严格拒绝）。权限按最长匹配决定，等长只读优先；同一物理目录双档重复时告警并从可写档移除。旧字符串数组兼容但全部降级只读并告警。可选 `default_workspace` 留空或省略表示未配置，配置时须非禁入且位于 `allowed_workspaces` 内（若指向白名单中已失效的目录则自动降级为未设置并告警，指向白名单外的不存在目录仍报 `DEFAULT_WORKSPACE_INVALID`），由 `resolveWorkspace` 统一回落（显式空白串或运行期目录失效报 `WORKSPACE_INVALID`，未配置且省略报 `ARGUMENT_REQUIRED`，排队期间热切换默认工作区报 `CONFIG_CHANGED_RETRY` 防止无锁并发写，成功与失败路径均在审计日志记录 `used_default_workspace` 与 `resolved_workspace`），且不影响 `dsh_skill` / `dsh_history` 的原有缺省语义。`lastError()` 在解析失败后持续保留错误，失败签名不反复刷日志，也不作为成功缓存；修复成功清空错误。`dsh_edit` 和 `dsh_pwsh` 在任何资源创建前返回 `CONFIG_STALE_WRITE_BLOCKED`，读工具沿用旧快照。

### 4.1.1 私有快照、任务恢复与自动回收

- `isolation` 严格拒绝未知键。新字段在类型中可选，由 isolationSettings 统一补缺省；强制 Worktree 目录经路径展开及真实路径验证，错误加载继续沿用旧快照并熔断写入。
- 原地任务持久化可选 git（toplevel/commonDir/pathspec）、snap（ref/commit/head/takenAt/files/skipped）和 lastActiveAt（旧记录取 createdAt）。恢复校验精确 ref 名、40/64 位提交、路径与禁入规则；引用缺失或不匹配则清 snap、告警并继续用逐文件备份。Agent 懒创建并记忆化创建中的 Promise，避免并发读取重复创建；内存提示和 Promise 不写入索引。
- 快照用 ls-files -z 列举已跟踪及未忽略的未跟踪普通文件，取当前磁盘内容而非 HEAD。子目录 pathspec 仅覆盖工作区；链接、子模块、含换行路径及大于 32 MiB 文件跳过计数。候选不超过五万个、总量不超过 1 GiB、全过程限时 60 秒。空列表初始化空索引，可正常生成空树。
- hash-object --no-filters 不运行 clean 过滤器；临时 GIT_INDEX_FILE 配合 update-index -z --index-info、write-tree、commit-tree -p HEAD、update-ref 原子创建 refs/gemini/snap/<id>。路径为正斜杠、输入固定 UTF-8 原始字节，不经 PowerShell 转码；不碰真实索引、HEAD、分支、stash。禁用钩子、fsmonitor 和签名，finally 清临时索引。ref 释放后对象交 Git 自身垃圾回收。
- 编辑、带任务的读取/审阅/命令刷新活跃时间，每任务每 60 秒最多落盘一次，正常关闭补存最终时间。配置只影响新任务模式。锁以任务工作区为键；不重叠子目录可并行，重叠请求及后台命令串行；纯读取不加锁，Worktree 收尾兼锁工作区。
- planReap 为纯函数：先 TTL，再 LRU；容量超限时降到九成。壳层启动恢复后巡检、每十分钟巡检、编辑/收尾完成释放锁后最短一分钟触发。仅自动 keep 原地任务；移出白名单只计容量、不回收，有重叠 running/stopping 作业保护，配置错误或关闭时暂停。最多等任务锁 50 毫秒，锁内重检时间、权限、后台作业与容量；成功记录 auto_reap。自动收尾之后不能 discard。
- 每仓库引用上限先删除非活跃任务且超过一小时的孤儿，再摘最旧任务的快照引用；任务和逐文件备份保留。无索引的备份目录不自动删除。
- Git 与 CodeGraph 子进程通过独占临时文件描述符传递字节，兼容 Windows 受限环境的命名管道限制；异步等待、保留超时及每路 16 MiB 输出上限，完成后清理临时文件，不经 Shell。

### 4.2 命令执行（`pwsh`）的分档安全控制
由于 Windows 自带 `WRITE_RESTRICTED` 沙盒不限制读取磁盘其他文件与联网，命令执行在 `allowed_workspaces.read_write` 与 `allowed_workspaces.read_only` 两档内各自通过 `enable_pwsh` 精细控制（任一档位为 `true` 时向 MCP 注册 `dsh_pwsh`、`dsh_job` 与 `dsh_job_kill`）：
- **两档全关（`enable_pwsh: false`）**：默认注册 9 个基础工具（全部开启最多 18 个，`skills.enabled` 关闭后减少 1 个）。Ghost 桌面观察与操作、受控构建与受控 Git 使用独立开关。
- **`read_write.enable_pwsh: true`**：默认（`sandbox: "restricted"`）Worktree 副本、普通/无提交可写目录用 `workspace-write`，Git 原地任务（含 inside）用 `read-only`；当显式配置 `read_write.sandbox: "full_access"` 时，可写工作区命令统一使用 `dsh` 原生 `danger-full-access` 完全权限模式（无 Windows 低完整性、数据盘 `WRITE_OWNER` ACL 或 `.NET` 命名管道沙盒拦截），同时 `plugin.ts` 在启动后自动从宿主 `process.env` 剥离桥接密钥。
- **`read_only.enable_pwsh: true`**：允许对只读档目录免建任务直接传 `workspace` 运行查看或诊断命令，全程强制使用 `read-only`（Windows `WRITE_RESTRICTED`）沙盒（禁止在 `read_only` 档配置 `full_access`）；已有任务热切回只读档后执行命令也会自动降级为只读沙盒。
- 如需进一步封死命令跨目录读取，可新建专用低权限 Windows 本地账户运行桥接服务并仅授予目标目录 NTFS 权限。

### 4.3 双向路径守卫与防逃逸细节
1. **入参物理路径校验**：`dsh` 自身的 `read` 不限制读工作区外文件，且 `workspace-write` 允许写私有临时目录；因此**桥接层必须在调用 `ctx.tools.execute` 之前自行强制校验物理路径**（`fs.realpathSync.native`，新建文件校验最近已存在父目录），确保 100% 落在目标工作区或对应 Worktree 内，并拦截 `blocked_file_patterns`。
2. **搜索结果二次清洗**：`glob` 与 `grep` 搜索整个目录时，桥接层对返回的每一条文件路径再次匹配 `blocked_file_patterns`，自动剔除命中敏感模式的条目；若结果超长触发 `dsh` 本地 `spill` 临时文件提示，桥接层自动剥离本地临时路径并替换为 `offset` 分页续读指引。
3. **操作审计留痕**：直接调用 `ctx.tools.execute` 不会自动写入 `dsh` 对话事件流；桥接层独立将每次工具调用的时间、参数摘要与结果状态追加写入 `logs/audit.jsonl`。
4. **可写权限与分档命令守卫**：目录先 `requireWorkspace` 再 `requireWritable`；每个文件再次按物理路径检查嵌套只读覆盖。Worktree 文件与命令目录映射回原工作区后做同一最长匹配检查。切回只读禁止编辑，命令按 `read_only.enable_pwsh` 决定禁止或降级为只读沙盒，仍允许读取、审阅、收尾（包括还原）；移出白名单的任务恢复时校验绑定后保留，但不预建 Agent。后台作业 `dsh_job`（`list`/`output`）隐藏移出目录的任务，独立的 `dsh_job_kill` 仍允许本桥接活跃句柄在移出白名单或配置热加载失败时执行止损。
5. **原地文件与目录防护**：写入只接受独立普通文件；删除逐段 lstat 拒绝链接、跨卷与类型变化，并逐节点检查敏感、禁入及嵌套只读规则。原地文件 nlink === 1；单次删除最多 512 节点、深度 32，原始备份每文件 32 MiB、每任务 64 MiB、原有目录记录 1024 项。最近现存父目录经 assertRepoMatchesTask 检查：none/unborn 仅限无 Git 任务，root/inside 必须与任务仓库绑定一致，嵌套其他仓库及 unknown 拒绝。最后一次 await 后预检、备份、删除与 finally 对账同步执行。Windows 仅 EPERM/EACCES 时重检并 chmod 后重试一次；外部托管区、清单和 blob 均校验绑定及链接。
6. **备份状态与回滚**：`manifest.json` 用 UTF-8 BOM 原子落盘，首次写入或删除前保存原字节 blob 并置 pending；删除另置可选 pendingDelete、以 removedDirs 记录原有目录，成功删除将 current 置 null。备份失败清理本批 blob；部分删除按实际磁盘结果撤掉未使用的新条目并清除 pending，不将未删文件误标 tainted。重启分别对账普通写入和主动删除；外部改动标记永不自动清除。discard 全量检查 blob、路径、磁盘版本及原目录占用，冲突零写入；通过后释放 Agent、逐文件 fsync/rename 恢复或移除新建文件，计算原有目录与全部祖先的保护集，再清理非保护的新建空目录，最后自浅到深逐级 mkdir 恢复原有空目录。中断可重试；禁止原文件/目录类型互换，允许同名文件重写和原目录内重建文件。

### 4.4 OAuth 2.1、客户端生命周期与 Tailscale Funnel 反代加固
1. **防锁死防爆破**：Tailscale Funnel 转发到 `127.0.0.1:8787` 的流量源地址均为本机回环，不能按 IP 限流，也不能做“输错 5 次彻底锁死账号”（否则外网恶意扫描会把你自己锁在门外）。正确做法：**全局并发审批互斥 + 输错后响应延迟按指数退避（1s → 2s → 4s → 最高 15s） + 32 字节高熵 `ADMIN_APPROVAL_SECRET`（`crypto.timingSafeEqual`） + 表单 CSRF 校验**。
2. **默认短令牌 + 首次绑定自动锁定 DCR + 未激活清理**：默认访问令牌 `4` 小时、刷新令牌 `30` 天滑动续期（旧配置显式大于 24 小时仍兼容加载并打印一次告警）；新注册客户端写入 `activated_at: null`，未完成换票超过 `15` 分钟自动清理且并发未激活上限 `8` 个，防止公网刷满 `32` 个总槽位；一旦首次通过 `authorization_code` 换票激活且 `lock_registration_after_bind: true`，自动拒绝后续陌生动态注册（兼容旧版无 `activated_at` 字段的客户端记录，绝不误删老连接）。
3. **可配置安全回调正则**：默认使用 `DEFAULT_REDIRECT_URI_PATTERNS` 精确匹配 Google 动态回调，支持通过 `oauth.allowed_redirect_uri_patterns` 扩展或设为 `[]` 关闭正则，加载与运行期强制校验 `^https://.../...$`、静态多级域名后缀、禁止开放通配与顶层 `|` 旁路。
4. **防调试模式误暴露**：当 `AUTH_MODE=bearer`（仅限本地测试）时，若请求携带 `Tailscale-User-*`、`X-Forwarded-For` 或非本机 `Host` 头，服务端立即以 `403` 拒绝，防止静态调试模式意外暴露到公网。
5. **凭据零明文落盘与精准吊销**：已签发的 `access_token` / `refresh_token` 与客户端密钥在 `data/tokens.json`、`data/clients.json` 中仅保存 SHA-256 哈希；提供 `scripts/manage_clients.mjs`（`npm run clients:list` / `clients:prune` / `clients:revoke`）按“先清令牌、再清客户端”顺序原子吊销并立即热生效，也保留 `scripts/revoke_tokens.ps1` 仅清空令牌。

### 4.5 外部依赖兼容性保险丝与错误码映射
1. **启动与运行时兼容校验（`src/compat_check.ts`）**：`plugin.ts` 与 `http_server.ts` 入口校验 Node.js `>= 24` 与内置 `zstdDecompressSync`、`@modelcontextprotocol/sdk` 版本（`package.json` 锁定 `~1.32.2`，运行期校验 `1.12+` 与无状态 JSON 传输构造契约）及 `dsh` 宿主 `agents/tools/jobs/effect` 契约与版本（`< 0.3.0` 拦截，`0.4+` / `1.0+` 默认中文告警、`DSH_BRIDGE_STRICT_COMPAT=1` 拦截）。
2. **结构化错误码优先翻译（`src/tool_bridge.ts`）**：`mapDshToolError` 第一级按 `dsh` `info.code`（`FS_NOT_FOUND`、`FS_EDIT_NOT_FOUND`、`FS_AMBIGUOUS_EDIT`、`FS_NOT_TEXT`、`FS_TOO_LARGE`、`FS_SANDBOX_DENIED`、`SEARCH_INVALID_PATTERN`、`SEARCH_TIMEOUT_MS` 等）映射为不含物理路径的中文建议，仅在无结构化码时对参数错误做受限文本兜底。
3. **MCP 无状态 `Accept` 兼容封装（`src/http_server.ts`）**：`normalizeStatelessMcpHeaders` 统一剥离 `mcp-session-id` 并补全缺省或 `*/*` 的 `Accept` 头，同时在响应为 `406` 时打印显式升级兼容告警。

---

## 5. MCP 工具契约

默认 9 个基础工具（7 个只读、2 个需确认）。开启 `build.enabled` 增加 `dsh_build`（及 `dsh_job`/`dsh_job_kill`），开启 `git.enabled` 增加 `dsh_git`，任一档启用 `enable_pwsh` 增加 `dsh_pwsh`（及 `dsh_job`/`dsh_job_kill`），`mcp_gateway.enabled` 增加 `dsh_mcp`（加 `allow_actions` 增加 `dsh_mcp_act`），`ghost.enabled` 增加 `dsh_ghost_see`（加 `allow_actions` 增加 `dsh_ghost_act`）。全部开启时共 18 个工具，最多 10 个只读免弹窗、8 个写操作需确认。

### 5.1 面向 `dsh 0.3.0-rc.4` 的核心升级（2026-12-22）
- 宿主接口全面迁移至 `dsh 0.3.0-rc.4`：`ctx.tools.execute` 使用 `ToolBatchInput` / `ToolBatchResult`（`JSON.stringify(args)` 批量派发，支持并发 `dsh_inspect`）；`ctx.jobs.*` 的 `caller` 使用 `agent.id` 字符串，`read` 使用分块 `JobRead.chunks`；`config/bridge.patch.yml` 显式启用 `fs-observation-policy` 与 `tool-registry-native`，禁用 `tool-registry-ptc`、`llm-deepseek-account`、`web-deepseek-api`。
- 新增 `src/build_runner.ts` + `src/build_diagnostics.ts`（受控 `trust: host|sandbox` 固定 `argv` 构建配方，默认原地增量构建，剔除桥接密钥，提炼 MSVC/CMake/GCC/TS/Pytest 错误并保留输出尾部；Worktree `keep` 自动排除未跟踪的构建输出目录）。
- 新增 `src/patch_applier.ts`（Codex 风格多文件 4 级模糊补丁解析、BOM/CRLF 保留与全量零写入预检，集成进 `dsh_edit` 并支持内联 `verify_profile` 与任务验证状态追踪）。
- 新增 `src/explore_runner.ts`（受限 `node:vm` 只读多跳探索工具 `dsh_explore`）、`src/project_brief.ts`（`workspace_list` 项目简报与技能合并目录）、`src/mcp_gateway.ts`（零重绑外部本地 MCP 双通道网关 `dsh_mcp` / `dsh_mcp_act`），并在 `http_server.ts` 向 `McpServer` 透传 `BRIDGE_MCP_INSTRUCTIONS`。

每个工具声明 `readOnlyHint`、`destructiveHint`、`idempotentHint` 和 `openWorldHint`。只读观察与后台轮询声明 `readOnlyHint: true, destructiveHint: false`，修改、收尾、命令、进程终止和桌面操作声明 `readOnlyHint: false, destructiveHint: true`。文本响应上限为 96KB，Ghost 截图独立按解码后的字节数和张数限制。工具 Schema 变更后需重新绑定 Gemini 以刷新缓存，聊天写操作卡片只点“允许一次”。

### 核心工具（默认 9 个，全部开启最多 18 个，skills.enabled 可隐藏技能工具）

1. `workspace_list()`（只读）
   - 顶层返回 `default_workspace`（物理路径或 `null`）与 `workspace_selection_note` 选区规则；每项返回 `is_default`、权限、git、edit_mode（in-place-git/in-place-backup/worktree/none/unavailable）、pwsh_available、pwsh_sandbox（workspace-write/read-only/disabled）、开启命令时的 `pwsh_boundary` 风险边界说明与可复用 active_task_id；root 额外有 branch/clean。
   - 顶层 `pwsh_access` 在任一档位开启命令时附 `pwsh_warning` 风险警示；顶层 `isolation` 回显五个可选配置的实际值；若托管区存在未记录在索引中的 `task-*` / `inplace-*` 目录，顶层返回 `untracked_managed_dirs`（含 `store_root`、`dirs` 与人工核对提示）；暂停目录不暴露路径，配置损坏提示写熔断。
   - 每个未收尾任务统一返回 `recovery_state`（`ready` / `conflict` / `finishing_keep` / `finishing_discard` / `backup_missing` / `backup_corrupted`）及异常时的 `recovery_hint`、`idle_hours`、`expires_in_hours`（Worktree 为 null）、`pwsh_sandbox` 与 `pwsh_boundary`；Worktree 附 `branch`、`worktree_dir` 及已有 `snapshot_commit`；原地任务附 `backup_dir`、`backup_summary`（清单状态、跟踪文件数、已删目录数、tainted 与冲突计数、备份字节数）以及 `snapshot`（ref、前八位提交、文件数、跳过数或 null）。

2. `dsh_inspect(ops: Array<{ kind: "glob" | "grep" | "read", pattern?: string, file_path?: string, include?: string, offset?: number, limit?: number }>, workspace?: string, task_id?: string)`（只读）
   - **免开任务直接探索**：传 `workspace`（或省略时优先按 `task_id` 定位，否则使用 `default_workspace`）即可在一次请求里批量执行最多 16 步找文件（`glob`）、搜代码（`grep`）或分页读文件（`read`）。单次 `read` 由 `bridge.patch.yml` 中 `tool-fs` 的 `readLimit: 10000` 和 `readMaxBytes: 80KB` 控制，超出时返回 `offset` 续读提示。
   - 传 `task_id` 时，Worktree 读取隔离目录，原地任务读取原目录，均使用同一任务 Agent 登记“先读后改”版本；切回只读仍可读取。总输出不超过 `96KB` 且单批耗时预算 `25 秒`，超限提示下一批起点。

3. `dsh_edit(ops: Array<{ kind: "edit" | "write" | "delete", file_path: string, old_string?: string, new_string?: string, content?: string, replace_all?: boolean, recursive?: boolean }>, workspace?: string, task_id?: string, label?: string)`（可写目录编辑与删除）
   - 先检查熔断、工作区解析（省略 `workspace` 时优先按 `task_id` 定位，否则使用 `default_workspace`）、可写权限、任务归属、操作字段及文件权限，再 acquire。默认 root/inside 建 Git 原地任务并尝试快照，none/unborn 仅备份；unknown 拒绝。git_mode 或强制目录选择 Worktree 时只接受 Git 根。同工作区既有原地任务自动复用，配置改成 Worktree 后仍复用；create 保持严格冲突语义。父子任务及收尾中的任务仍互斥，冲突返回 task_id。最多 32 个活跃任务。
   - 回复首行 task_id，区分三种模式；原地模式提示闲置期限、无需显式收尾、自动保留之后不能撤销；快照失败原因只提示一次。无 task_id 的 edit 预读，write 覆盖仍须同任务先读。写入沿用 prepareInPlaceWrite → 原生工具 → settle 与版本锁。
   - **逐项生效与回报**：`edit` / `write` 沿用原生工具与字段容忍度；仅 `delete` 支持 recursive，且不得携带 content/old_string/new_string/replace_all。宿主级 delete 非空目录须显式 recursive: true；根路径在建任务前拒绝，不留下孤立任务。删除前检查同任务及父子工作区所有句柄的 running/stopping 作业；原地 Git 探测返回后再次检查。成功返回文件/目录类型和删除计数；执行阶段失败可能部分生效，按磁盘结果保留可回滚记录，不承诺跨文件事务。

4. `dsh_review(task_id: string, file_path?: string, page: number = 1)`（只读）
   - 查看隔离 Worktree 中的完整变更状态（含已修改文件与**新增未跟踪文件**）：第一页优先返回文件变更统计清单（`git status` + `diff --stat`）与前部 Unified Diff，可通过 `file_path` 或 `page` 按页细看，单页不超过 `96KB`。
   - Worktree 的跟踪补丁用 `--diff-filter=d` 排除删除正文，避免超大删除 diff 超过 Git 缓冲上限；完整 D 清单、删除数量和 diff --stat 仍保留。Git 不跟踪空目录，隔离副本删除空目录只返回即时计数，主工作区不变。
   - 原地任务按清单显示 M/A/无变化/D 与外部改动；文本修改用安全 git diff --no-index 并将头部路径重写为 a/b 相对路径，新文件复用 newFileHunk。任一侧大于 4 MiB 或含空字节只输出摘要；敏感路径/链接隐藏内容，显式敏感 file_path 报 FILE_BLOCKED；Windows 过滤不区分大小写并支持反斜杠。
   - 有有效 Git 私有快照时增加第二段：重新列举当前磁盘文件并以 --no-filters 摘要与快照树对比，剔除 manifest 中本任务触碰的路径，仅列 M/A/D，最多 200 项、限时 20 秒；敏感或链接项合并计数隐藏。附 git show refs/gemini/snap/<id>:<路径> 人工核对指引；不展示外部文件正文。
   - 主动删除原文件使用校验过的原始 blob 生成 deletedFileHunk，超过 4 MiB、含空字节或超过 256 KiB 的文本仅摘要；任务新建后删除显示无变化，外部删除仍明确警告。removedDirs 展示 `D 路径/（已删除目录）`，路径过滤支持目录子树，敏感与链接路径隐藏。

5. `dsh_finish(task_id: string, action: "keep" | "discard", commit_message?: string)`（状态收尾）
   - `keep`（验收通过）：由宿主桥接器通过安全固定的 `--git-dir` / `--work-tree` 将隔离分支内的改动（含新增文件）**自动生成一次快照提交**到 `task/gemini-<task_id>` 分支，释放内存中的 `dsh` Agent，并返回你在主仓库查看或合并该分支的本地 Git 命令提示（绝不自动合并污染主分支）。
   - `discard`（放弃重来）：释放 Agent、强杀关联任务、彻底删除该临时 Worktree 目录与临时分支。
   - 原地 keep：先持久化意图、释放 Agent、删除 ref、删除备份、标记 kept；不提交、不改索引和 stash，忽略 commit_message。discard 唯一恢复来源仍为 manifest：全量预检、逐字节恢复文件及原目录、清理新建空目录，成功后删 ref 再删备份。有快照时冲突消息附人工恢复指引。ref 清理失败告警并交孤儿巡检处理，不阻断备份收尾。BACKUP_MISSING 只允许 keep；中断可重试相同 action，结束后 TASK_NOT_ACTIVE 提示可能被自动收尾。

6. `dsh_history(action: "list" | "read", session_id?: string, workspace_filter?: string, limit: number = 20, offset: number = 0)`（只读）
   - 列出或分页读取 `~/.dsh/sessions` 中的本地历史会话（兼容 `v0~v4+` `.jsonl.zstd`，自动过滤掉本桥接器自己创建的无对话工具会话，按 `history_scope` 过滤工作区，折叠冗长推理过程并脱敏密钥文本）。

7. `dsh_skill(action: "list" | "load" | "read_file", name?: string, query?: string, workspace?: string, file_path?: string, page: number = 1)`（只读，可关闭）
   - 默认免配置扫描 `~/.agents/skills`；仅在显式传入合法工作区时合并该目录的 `.agents/skills`，不向父目录查找，同名以工作区优先。`list` 搜索名称、简介、适用场景；`load` 读取正文及附属文件清单；`read_file` 按技能内相对路径读取文本。整个路径不创建 DshAgent、不调用 ctx.tools、不执行脚本或修改技能库。
   - `skills` 可选块默认 `{ enabled: true, user_dir: "~/.agents/skills", workspace_skills: true }`，路径展开为绝对路径且不要求目录存在；快照冻结，enabled 关闭后隐藏工具并返回 SKILLS_DISABLED。关闭工作区扫描仍必须验证传入的 workspace。配置热加载失败只熔断写入与命令，技能读取沿用旧快照。
   - 用户技能根在配置及扫描时校验禁入目录，禁止 `.claude/.codex/.dsh`、主目录、磁盘根与桥接项目；工作区入口两级、单技能目录、SKILL.md 和附属文件逐层校验真实路径，拒绝软链/目录联接逃逸。工作区文件额外经过 assertFileAllowed；敏感规则检查输入及物理相对路径。
   - frontmatter 对齐 dsh 文件技能：严格起止 `---`、BOM/CRLF 兼容、YAML maxAliasCount=32、合法 name 与 description，兼容三种 whenToUse 键；仅支持 disable-model-invocation 策略（布尔或 0/1），旧调用策略键无效。禁止模型调用的技能不列出、也不可加载或读取附属文件。
   - SKILL.md 上限 256KB，文本读取先检查前 8KB 空字节；附属文件上限 1MB，清单最多递归三层、展示 60 项并注明省略数。隐藏目录、敏感文件与外部链接不入清单。目录残留和隐藏/禁用条目静默忽略，异常最多展示前 5 条无正文摘要；完整文本先脱敏再做 96KB 分页，避免凭据跨页切断后漏脱敏，ToolBridge 出口继续统一脱敏。工作区技能附不受信任内容提示；审计只记 name/action/page 等安全摘要，不记 query 或正文。

8. `dsh_codegraph(query: string, workspace?: string, max_files: number = 12)`（只读）
   - 仅在白名单工作区边界内向上查找 `.codegraph/` 索引目录（省略 `workspace` 时使用 `default_workspace`，拒绝越界向上读取父目录索引），优先直接由 Node 拉起 `@colbymchenry/codegraph` 的 `npm-shim.js`（或 `CODEGRAPH_BIN` / 可执行文件，全程 `shell: false` 防参数注入），执行 `--no-color explore` 返回相关符号源码与调用链，过滤输出中可能命中的敏感文件片段并统一经 96KB 截断与脱敏。不加锁、不阻塞其他任务。

### 可选命令工具（任一档位 `enable_pwsh: true` 时增加 3 个）

9. `dsh_pwsh(command: string, description: string, task_id?: string, workspace?: string, workdir_rel?: string, timeout_ms: number = 30000, run_in_background: boolean = false)`（命令执行，`readOnlyHint: false, openWorldHint: true`）
   - 优先按 `task_id` 或 `workspace` 定位，两者均省略时回落到 `default_workspace`（未配置时报 `ARGUMENT_REQUIRED`），按目标档位 enable_pwsh 放行，配置损坏先熔断。Git 原地任务及免任务 root/inside 一律 read-only；Worktree 副本及 none/unborn 可写档用 workspace-write；只读档强制只读，unknown 拒绝。后台启动，前台最多等 30 秒，未结束返回 job_id；临时后台句柄上限 16 个，淘汰已结束会话。
10. `dsh_job(action: "list" | "output", job_id?: string, wait_ms: number = 5000)`（只读轮询，`readOnlyHint: true`）
   - 从 `activeJobSources` 统一只读查询任务句柄与无任务后台命令句柄，只显示仍在白名单内的工作区作业；与进程终止分离，使 Gemini 在“始终允许”下轮询异步输出免弹窗。
11. `dsh_job_kill(job_id: string)`（进程终止止损，`readOnlyHint: false`）
   - 停止本桥接所属的活跃后台作业，不受目录移出白名单或 `config.yaml` 热加载失败写熔断限制。

### 可选 Ghost 桌面工具

12. `dsh_ghost_see(tool, arguments_json?, include_images = true)`。`ghost_schema` 根据首次握手缓存的清单在桥接端生成参数摘要。13 个原生观察工具须实际声明 `readOnlyHint: true`，`ghost_window` 列表特例只传入规范化后的 `op: "list"` 和可选的 `include_hidden`。
13. `dsh_ghost_act(tool, arguments_json?, description, include_images = true)`。桌面动作单并发且从不自动重试，热配置损坏时与文件写入、命令执行一起熔断。`ghost_stop` 只作用于本桥接子进程，绕过动作队列和写熔断。开关关闭后，新的 HTTP 工具注册会隐藏该入口，桥接内部仍可停止尚在运行的子进程。

`ghost_policy.ts` 限制工具白名单、递归拒绝危险参数键，并按工具实际 Schema 检查参数。Shell、启动程序、剪贴板、浏览器及网络调用均禁止。`ghost_client.ts` 在首次调用时通过 SDK stdio 启动已校验物理路径的本机 `.exe`，固定 `GHOST_SHELL=off` 与 `GHOST_FOCUS_POLICY=background`，排空 stderr 并在每次启动时检查二进制路径。只读最多双并发，普通请求最多在途和排队合计 8 个。只有只读请求在发送前断开连接才自动重连一次。巡检每 15 秒检查开关、文件指纹和闲置时限，关闭时会回收子进程。`call_timeout_ms` 可设为 1000–40000，`idle_shutdown_minutes` 可设为 0–1440，0 关闭空闲回收。

截图可包含本机隐私内容，启用图片时会随工具回包传到 Gemini。桥接校验 PNG、JPEG、WebP 魔数，每次最多 4 张，累计解码上限由 `max_image_kb`（64–4096 KB）控制。审计留存工具名、参数键名、字节数和输出统计，排除输入值、确认描述、截图正文和子进程 stderr。

---

## 6. 目录结构

```text
gemini-dsh-bridge\
├── README.md                  # 项目说明、隐私边界提示、快速安装与分层验证状态
├── DESIGN.md                  # 当前架构设计、安全契约与历史演进记录
├── AGENTS.md                  # AI Agent 自动化安装流水线与十二大真机联调避坑指南
├── CLAUDE.md                  # Claude Code 项目入口指引
├── LICENSE                    # MIT 开源许可证
├── package.json               # Node 24 + TypeScript + @modelcontextprotocol/sdk(~1.32.2) + zod + yaml
├── package-lock.json          # 依赖锁文件
├── tsconfig.json              # 插件正式编译配置
├── tsconfig.test.json         # 测试编译配置
├── .env.example               # 端口与鉴权环境变量模板
├── .gitignore                 # 忽略 .env、data/、logs/、dist/、dist-test/、node_modules/
├── config.yaml                # 两档白名单、敏感规则、OAuth 策略和 Ghost 开关，均支持热加载
├── config/
│   └── bridge.patch.yml       # dsh 补丁：禁用全部 LLM/Web/Telemetry/Persistence/Tool-Jobs，挂载 ../dist/plugin.js
├── src/
│   ├── plugin.ts              # dsh Cordis 插件入口、启动兼容检查与生命周期托管
│   ├── types.ts               # 宿主上下文、配置快照与工具响应共享类型定义
│   ├── common.ts              # BridgeError、96KB 截断分页、敏感信息脱敏与异步串行队列
│   ├── compat_check.ts        # Node / MCP SDK / dsh 版本与接口契约启动保险丝
│   ├── audit_logger.ts        # logs/audit.jsonl 脱敏元数据审计记录器
│   ├── config_loader.ts       # config.yaml 热读取、禁入目录校验、回调正则校验与敏感文件双向过滤
│   ├── worktree_manager.ts    # 双模式任务与恢复、Git 探测、安全 --git-dir、宿主代提交
│   ├── git_snapshot.ts        # Git 私有基线、其他变化审阅与引用生命周期
│   ├── task_reaper.ts         # TTL、LRU、保护与容量迟滞的纯计算
│   ├── process_runner.ts      # 异步子进程的原始字节输入输出、超时及输出上限
│   ├── in_place_backup.ts     # 文件备份、目录恢复、删除对账、差异审阅和冲突回滚
│   ├── safe_delete.ts         # 双模式共用的子树预检、节点即时重检与自底向上删除
│   ├── tool_bridge.ts         # MCP 工具编排、只读和写注解、结构化错误映射
│   ├── ghost_policy.ts        # Ghost 工具路由、参数策略、输出清洗与 Schema 摘要
│   ├── ghost_client.ts        # Ghost stdio 握手、并发、超时和进程回收
│   ├── codegraph_reader.ts    # 本机 CodeGraph 只读索引检索、白名单边界校验、无 Shell 调用与敏感片段过滤
│   ├── skill_reader.ts        # .agents/skills 只读发现、正文与附属文本读取、路径守卫
│   ├── history_reader.ts      # 文件系统直读 + Node 24 zlib zstd 逐帧解码（v0~v4+）历史读取与脱敏
│   ├── oauth.ts               # 桥接 OAuth 配置适配器（复用 scripts/oauth_core.mjs）
│   └── http_server.ts         # 127.0.0.1 绑定、Accept 头兼容与 406 诊断、反代防误暴露与 Streamable HTTP /mcp 挂载
├── scripts/
│   ├── oauth_core.mjs         # 零依赖 OAuth 2.1 内核（DCR 自动收紧、未激活清理、可配回调正则、PKCE S256、指数退避）
│   ├── oauth_core.d.mts       # oauth_core.mjs TypeScript 类型声明
│   ├── manage_clients.mjs     # 本地客户端查看、过期清理与精准/全部吊销脚本
│   ├── manage_clients.d.mts   # manage_clients.mjs TypeScript 类型声明
│   ├── manage_clients.ps1     # manage_clients.mjs PowerShell 包装脚本
│   ├── probe_phase0.mjs       # Phase 0 最小连通性探针服务端实现
│   ├── probe_phase0.ps1       # Phase 0 最小连通性探针启动脚本
│   ├── init_env.ps1           # 生成 .env 强随机密钥 + 初始化 gemini-bridge profile（不动 desktop）
│   ├── start_bridge.ps1       # 启动正式桥接服务
│   ├── revoke_tokens.ps1      # 一键清空已签发 OAuth Token
│   ├── watch_gemini.ps1       # OnGemini 模式后台无窗守护脚本
│   └── register_autostart.ps1 # （可选）注册 Windows 后台自启计划任务
└── tests/
    └── bridge.test.ts         # 全仓编码守卫与自动化安全/闭环验收测试
```

---

## 7. 原地备份模式的限制与验收状态

- 管理任务 `dsh_edit` 触碰的文件与主动删除的原有目录结构，支持宿主级 delete 清理沙盒因缺少受限 SID 而无法移除的工作区内临时目录（如 PyInstaller `_MEI*`）；原目录立即变化，不是完整目录快照，也不是跨文件原子事务。当 `read_write.enable_pwsh: true` 时允许在原地目录执行命令，但命令自行产生的非 `dsh_edit` 文件改动不受备份跟踪（若命令修改了已备份文件，`discard` 会检测出冲突并零写入拦截）。原始字节与空目录可恢复，不恢复自定义 NTFS ACL、只读属性、时间戳、备用数据流等元数据。
- 外部程序与桥接器之间没有文件系统互斥。每次写入和恢复前检查路径/摘要，回滚阶段逐文件原子替换，但不能消除本机进程在检查与操作之间的竞争；执行期间应避免外部同时写入。
- tainted 永不自动清除；人工恢复到原始状态可跳过该文件后继续 discard。执行阶段中断保留备份，重试相同 discard。备份损坏需人工处理，缺失清单只允许 keep 释放。
- 全部逐文件备份在外部托管区；无索引的 task-* / inplace-* 目录只告警，不删除。已索引原地任务按期限和容量自动 keep，之后不能撤销；明文备份应按工作区数据同等保护。
- 兼容旧索引（mode 缺省为 worktree）及旧清单。降级至支持原地删除的上一版时，带 git 绑定的原地任务仅可收尾、不能继续编辑；更早版本须先收尾。
- `tests/bridge.test.ts` 覆盖基础安全护栏、双模式编辑与删除、Git 私有快照与自动回收、本地 `.agents/skills` 只读加载、`workspace_list` 统一恢复视图与命令风险边界、以及 OAuth 安全默认值 / 客户端管理 / 依赖兼容检查 / 结构化错误码映射等离线自动化用例（含真实 Windows Git、模拟 `dsh` 上下文）。每次发布或变更后需分别在本机核验 `npm run build`、`npm test` 离线通过情况，以及真实 Windows ACL 写入限制与 Gemini Desktop 端到端绑定结果，不将离线用例通过等同于真机全链路已验收。

---

## 8. 历史演进与阶段基线记录

以下记录项目从 Phase 0 探针到当前架构的实施阶段与背景：

1. **阶段一（Phase 0 连通性实测）**：先以最小探针脚本验证免费 Tailscale Funnel 暴露 `https://*.ts.net/mcp`、实测 Google Gemini Custom Apps 实际发起的 OAuth 握手与动态 `redirect_uri` 格式，以及云端调用超时窗口。
2. **阶段二（DSH 零 LLM 插件内核与安全护栏）**：初始化独立 `gemini-bridge` profile，核验 `--dump-config` 中所有 LLM、外联与持久化插件均 `disabled: true`；落地双向路径守卫、外部 Git Worktree 隔离器与宿主安全代提交。
3. **阶段三（8+2 工具桥接与 `v0~v4+` 历史解码）**：接通 `workspace_list`、`dsh_codegraph`、`dsh_inspect`、`dsh_edit`、`dsh_review`、`dsh_finish`、`dsh_history`、`dsh_skill`（及受开关控制的 `dsh_pwsh`/`dsh_job`），并支持默认原地直改+私有快照+自动回收与双模式 `delete`。
4. **阶段四（安全加固与依赖保险丝）**：收紧 OAuth 默认 TTL（4h/30d）、落地首次绑定后自动锁定 DCR 与 15 分钟未激活清理、提供 `manage_clients` 管理脚本、增加 Node/SDK/`dsh` 兼容保险丝与结构化错误码映射，并持续在 `tests/bridge.test.ts` 维护全套安全回归测试。
5. **阶段五（MCP 工具只读注解与后台作业读写拆分）**：在 `tool_bridge.ts` 与 `http_server.ts`（`mcp.registerTool`）为全量工具显式声明 `ToolAnnotations`，并将原 `dsh_job` 拆分为只读轮询 `dsh_job`（`list`/`output`）与写操作 `dsh_job_kill`，配合 Gemini 连接器设置页的“始终允许”实现探索、审阅与后台轮询全程免弹窗。

## 9. 已知体验边界与后续演进待办（TODO）

1. **原地任务隐式收尾**：修改立即可见，省略 task_id 自动复用；闲置或超容量自动保留清理，之后不能撤销。Worktree 为显式可选档，继续人工收尾及合并。
2. **严格受限于 `config.yaml` 白名单通行证**：
   - **现状与注意事项**：桥接器仅能访问 `config.yaml` 中显式列入 `read_write` 或 `read_only` 的目录（保存即热生效，无需重启服务），无法像本地全局 Agent 那样随意跨任意未授权目录读写。
   - **待优化方向**：探索更便捷的工作区授权管理体验（如命令行快捷增删白名单路径与状态巡检脚本）。
3. **分任务并发调度与前台超时自动转后台（云端单主脑）**：
   - **现状与注意事项**：纯读取、`dsh_job` 与 `dsh_job_kill` 不排队；同一工作区的修改和命令排队，最多等待 8 秒，超时返回 `WORKSPACE_BUSY` 提示稍后重试；不同任务与不同工作区可并发推进。`dsh_pwsh` 前台最多等待 `timeout_ms`（≤30 秒），超时未完自动转入后台并返回 `job_id` 继续运行，再通过只读 `dsh_job` 轮询输出或通过 `dsh_job_kill` 停止。受限之处在于云端 Gemini 本身仍是单个主脑，不会自行派生多个独立子代理。
   - **待优化方向**：进一步提升多窗口协作提示，以及可选 Worktree 保留分支的人工清理指引。
