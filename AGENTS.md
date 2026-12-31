---
title: AI Agent 自动化安装与避坑执行手册 (AGENTS.md)
---
# AI Agent 自动化安装与避坑执行手册 (`AGENTS.md`)

本文件专为协助用户安装、排障或二次开发 `gemini-dsh-bridge` 的 **AI 编程代理（Claude Code、Codex、Antigravity、Cursor、Windsurf、DeepSeek `dsh` 等）** 编写。当用户要求你“安装 / 配置 / 启动本项目并连接 Gemini Desktop”时，请严格按本手册执行。

---

## 一、Agent 执行安全红线（任何时候不可违反）

1. **严禁泄露本机密钥**：
   - **绝不**在对话回复、终端回显（`Write-Host` / `echo`）、日志或 Git 提交中打印 `.env` 内的 `ADMIN_APPROVAL_SECRET`、`OAUTH_CLIENT_SECRET`、`STATIC_BEARER_TOKEN`，以及 `data/tokens.json`、`data/clients.json` 内容。
   - 检查 `.env` 是否配置完成时，只用正则检查键是否存在、长度是否为 64 位十六进制（仅输出布尔值 `True/False`），绝不打印值本身。
2. **严禁触碰用户的日常 `dsh` 环境**：
   - 只允许操作独立的 `%USERPROFILE%\.dsh\profiles\gemini-bridge`，**严禁**修改或删除 `%USERPROFILE%\.dsh\profiles\desktop` 及 `%USERPROFILE%\.dsh\sessions` 下的历史文件。
3. **严禁在 `.env` 中写入 `DSH_` 前缀变量**：
   - `dsh-app-boot` 启动器硬性拦截项目 `.env` 中所有以 `DSH_`、`XDG_`、`DYLD_`、`BASH_FUNC_` 开头的键（哪怕写空值 `DSH_HOME=` 也会导致 `dsh` 启动立即报错退出）。如需覆盖只读历史目录，只能使用 `.env` 中的 `SESSIONS_HOME=` 或系统级进程环境变量。
4. **文件编码守卫**：
   - 仓库内所有 `.ts`、`.mts`、`.mjs`、`.ps1`、`.yaml`、`.yml`、`.md`、`.env`、`.env.example`、`.gitignore` 必须保存为 **UTF-8 带 BOM（`0xEF 0xBB 0xBF`）**；
   - 仅 `package.json`、`package-lock.json`、`tsconfig.json`、`tsconfig.test.json`、`.gitattributes`、`config/bridge.patch.yml` 必须保持 **UTF-8 无 BOM**（`dsh 0.3.x` `--patch` YAML 解析器要求无 BOM，`npm test` 第 1 组测试会自动校验全仓编码）。
5. **真人动作边界**：
   - 浏览器登录 Tailscale 账号、首次点击 Tailscale Funnel 开启确认按钮、在 Gemini Desktop 网页授权框粘贴 `ADMIN_APPROVAL_SECRET` 这类操作，先把所有不依赖真人的前置步骤一次做完，再给出直达链接与清晰指引请用户操作。

---

## 二、7 步标准自动化安装流水线（SOP）

### Step 1：前置环境体检（Agent 自动执行）

运行无副作用检查确认以下 4 项：
- OS 为 Windows 64-bit；
- `node -v` 版本 `>= 24.0.0`（需内置 `node:zlib` 的 `zstdDecompressSync`）；
- `git --version` 可用（Windows 原生 Git）；
- `dsh --version` 可用（若未安装 `dsh`，先停下请用户完成 `dsh` 安装，无需配置 DeepSeek API Key）；
- 检查 `C:\Program Files\Tailscale\tailscale.exe` 是否存在。

### Step 2：安装 Tailscale 客户端（若未安装，避开 `winget` 卡死坑）

- **避坑**：Windows 上 `winget install Tailscale.Tailscale` 默认走微软传输优化（Delivery Optimization），下载 160MB+ 海外 CloudFront MSI 安装包时极易长时间卡在 `DO*.tmp = 0 字节`。
- **推荐标准装法**：先用 `winget show --id Tailscale.Tailscale -e` 读取官方最新的 `Installer Url` 和 `Installer SHA256`，再用 `curl.exe -L --fail` 下载到 `$env:TEMP`，严格核对 `Get-FileHash -Algorithm SHA256` 完全一致后调用 `msiexec.exe` 安装（若当前终端非管理员权限则用 `/passive /norestart` 并提醒用户点击一次系统 UAC 弹窗“是”）：

```powershell
# 1) 读取官方清单 URL 与 SHA256
$show = winget show --id Tailscale.Tailscale -e | Out-String
$url = ([regex]::Match($show, 'Installer Url:\s*(\S+)')).Groups[1].Value
$expected = ([regex]::Match($show, 'Installer SHA256:\s*([A-Fa-f0-9]{64})')).Groups[1].Value.ToLowerInvariant()
$msi = Join-Path $env:TEMP 'tailscale-setup.msi'

# 2) 下载并严格核对官方 SHA-256
curl.exe -L --fail -o $msi $url
$actual = (Get-FileHash -LiteralPath $msi -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actual -ne $expected) { Remove-Item $msi -Force; throw "SHA256 校验失败: $actual != $expected" }

# 3) 安装并清理临时包
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$uiFlag = if ($isAdmin) { '/qn' } else { '/passive' }
$p = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/i', "`"$msi`"", $uiFlag, '/norestart', 'TS_NOLAUNCH=1') -Wait -PassThru
Remove-Item $msi -Force -ErrorAction SilentlyContinue
if ($p.ExitCode -ne 0) { throw "Tailscale 安装失败，退出码: $($p.ExitCode)" }
```

### Step 3：编译构建、跑通全部安全测试并初始化零额度环境（安装流程获授权时执行）

按顺序执行：

```powershell
npm install
npm run build
npm test
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\init_env.ps1
```

- 验收目标：`dist\plugin.js` 已生成、`npm test` 全部测试通过（`fail 0`，测试组数以当前源码为准），且 `init_env.ps1` 输出 `独立 profile 配置自检通过；未修改 desktop profile`。
- 注意：不要加 `-Force` 重跑已有 `.env`，除非用户明确要求重置全部本机密钥。

### Step 4：检查 Tailscale 登录状态与开启 Funnel `8787` 映射

1. 执行 `& "C:\Program Files\Tailscale\tailscale.exe" status --json` 解析 `BackendState`：
   - 若 `BackendState -eq "NeedsLogin"`：后台短暂运行 `tailscale.exe login`（轮询 `status --json` 拿到非空 `AuthURL` 后即可结束前台等待进程），将 `https://login.tailscale.com/a/...` 链接发给用户，请用户在浏览器完成登录。
2. 用户登录后，再次读取 `status --json` 提取域名：
   ```powershell
   $st = (& "C:\Program Files\Tailscale\tailscale.exe" status --json | ConvertFrom-Json)
   $dns = $st.Self.DNSName.TrimEnd('.')
   $publicBaseUrl = "https://$dns"
   ```
3. 开启后台持久化 Funnel 映射到本地 `8787` 端口：
   ```powershell
   & "C:\Program Files\Tailscale\tailscale.exe" funnel --bg --yes 8787
   ```
   - **首次开启注意**：若该 Tailscale 账号首次使用 Funnel，命令会在终端输出 `https://login.tailscale.com/f/funnel?node=...` 并挂起等待确认。**在请用户点该链接的同时，你可并行执行 Step 5 写入 `PUBLIC_BASE_URL`**；用户点击网页上的 **Enable Funnel** 后，该命令即自动返回 `Success`。

### Step 5：回填 `PUBLIC_BASE_URL`、启动正式桥接服务并预热 TLS 证书（Agent 自动执行）

1. 以 **UTF-8 带 BOM** 更新 `.env` 中的 `PUBLIC_BASE_URL=https://<dns>`（末尾**不带** `/`、**不带** `/mcp`，且**绝不打印文件全文**）：
   ```powershell
   $utf8Bom = New-Object System.Text.UTF8Encoding($true)
   $envPath = Join-Path (Get-Location) '.env'
   $text = [System.IO.File]::ReadAllText($envPath, [System.Text.Encoding]::UTF8)
   $text = $text -replace '(?m)^PUBLIC_BASE_URL=.*\r?$', "PUBLIC_BASE_URL=$publicBaseUrl"
   [System.IO.File]::WriteAllText($envPath, $text, $utf8Bom)
   ```
2. 在后台守护进程启动**正式版桥接服务**（**无需先跑 `probe_phase0.ps1`**，正式版已内置全部 Google Gemini 动态回调与兼容性支持，且两者共用 `8787` 端口不可同时运行）：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start_bridge.ps1
   ```
   确认日志输出：`桥接服务已绑定本机回环地址；远程命令默认关闭，工具会话仅在内存运行。`
3. **关键必做：预热公网 Let's Encrypt TLS 证书并验证双端点**：
   - Funnel 首次收到外网 HTTPS 请求时才向 Let's Encrypt 申请签发证书（首次握手耗时约 10~25 秒）。若不提前预热，Google 云端首次探测 `/mcp` 极易超时失败！
   - 执行以下命令确认分别返回 `200` 与 `401`：
     ```powershell
     curl.exe -s -o NUL -w "DISCOVERY=%{http_code}`n" --max-time 45 "$publicBaseUrl/.well-known/oauth-protected-resource"
     curl.exe -s -o NUL -w "MCP_AUTH=%{http_code}`n" --max-time 20 "$publicBaseUrl/mcp"
     ```
   - 必须看到 `DISCOVERY=200` 且 `MCP_AUTH=401`，方可请用户去 Gemini Desktop 绑定。

### Step 6：引导用户在 Gemini Desktop 完成绑定

向用户提供以下精确指引（特别注意中文版 UI 名称与英文文档不同）：
1. 打开 **Gemini Desktop** → 点击 **左侧栏“自定义”**（不要去点左下角的设置齿轮，里面没有自定义应用入口）→ 点击顶部 **“关联应用”** 标签页 → 点击 **“创建自定义应用”**。
2. 在 **MCP 服务器网址** 填入 `<PUBLIC_BASE_URL>/mcp`（例如 `https://xxx.tailxxxx.ts.net/mcp`），点击 **下一步** → 勾选风险确认框点 **关联** → 在 Google 账号关联页点 **同意并继续**。
3. 浏览器弹出“允许 Gemini 访问本机桥接？”页面后，请用户自行打开本机 `.env`，复制 `ADMIN_APPROVAL_SECRET=` 后的 64 位字符粘贴并点 **确认授权**（首尾多复制了空格会自动忽略）。
4. 用户反馈连上后，用 `Test-Path .\data\tokens.json` 确认已生成令牌哈希文件（绝不打印文件内容）。
5. **配置静默只读权限并避开 Gemini 状态回退 Bug**：
   - 在 Gemini 连接器设置详情页（`https://gemini.google.com/customize/connectors` 或桌面端“自定义 → 关联应用”详情页）将工具权限设为 **“始终允许（Always allow）”**。已启用且声明 `readOnlyHint: true` 的工具可免确认，全部开启时最多 10 个。
   - 触发 `dsh_edit`、`dsh_build`、`dsh_git`、`dsh_finish`、`dsh_pwsh`、`dsh_job_kill`、`dsh_mcp_act` 或 `dsh_ghost_act` 的确认卡片时，**在聊天弹窗中只点“允许一次（Allow once）”**，避免 Gemini 将网页设置重置回“每次询问”。
   - 升级工具 Schema 或新增 Ghost 工具后，在 `https://gemini.google.com/customize/connectors` 与 `https://myaccount.google.com/linkedapps` 清理旧绑定。启用了 `lock_registration_after_bind: true` 时，用 `npm run clients:revoke -- --all` 解锁，再重新关联以刷新 Gemini 缓存的工具 Schema。

### Step 7：按需配置工作区白名单与加固（可选）

- 按实际授权写入 `config.yaml` 的 `allowed_workspaces.read_write`（可读可改，内含 `enable_pwsh` 与 `paths`）或 `allowed_workspaces.read_only`（只读不改，内含 `enable_pwsh` 与 `paths`），保存为单份 UTF-8 BOM，**无需重启服务即刻热生效**。目录不得属于硬性禁入目录或指向普通文件；不存在的失效目录（含未挂载盘符）会自动跳过、输出告警并在 `workspace_list` 的 `missing_workspaces` 中提示，不影响其余工作区和服务启动；空子键按空数组处理，旧数组全部按只读加载并告警。可选配置 `default_workspace`（非禁入且位于白名单内，热生效；若指向白名单中已失效的目录会自动降级为未设置并告警）作为未指定项目时 `dsh_inspect` / `dsh_edit` / `dsh_pwsh` / `dsh_codegraph` 的默认工作空间。
- `dsh_skill` 默认只读接入 `~/.agents/skills` 及指定白名单工作区的 `.agents/skills`，不执行脚本；`skills.user_dir` 禁止指向 `.claude/.codex/.dsh` 等禁入目录，目录联接与软链也不能绕过物理路径校验。
- 默认暴露 9 个基础工具（7 个只读、2 个需确认）。开启 `build.enabled` 增加 `dsh_build`（以及 `dsh_job`/`dsh_job_kill`）；开启 `git.enabled` 增加受控 `dsh_git`；任一档开启 `enable_pwsh` 增加 `dsh_pwsh`（以及 `dsh_job`/`dsh_job_kill`）；开启 `mcp_gateway.enabled` 增加 `dsh_mcp`，再开启 `mcp_gateway.allow_actions` 增加 `dsh_mcp_act`；开启 `ghost.enabled` 增加免弹窗的 `dsh_ghost_see`，再开启 `ghost.allow_actions` 增加需确认的 `dsh_ghost_act`。全部开启时最多 18 个工具，其中最多 10 个只读、8 个需确认。
- `config.yaml` 的 `ghost.enabled` 与 `ghost.allow_actions` 默认关闭。`ghost.binary` 默认 `~/.agents/tools/ghost/ghost-mcp.exe`，必须在桥接目录、托管区和任何工作区白名单之外。`call_timeout_ms` 默认为 25000，`idle_shutdown_minutes` 默认为 10（0 关闭空闲回收），`max_image_kb` 默认为 1536。桥接固定 `GHOST_SHELL=off` 和 `GHOST_FOCUS_POLICY=background`，禁止通过 Ghost 启动程序、使用 Shell、读取剪贴板、操控浏览器或直接发网络请求。截图可能携带用户的本机隐私并传到 Gemini 云端，敏感窗口使用 `include_images=false`。
- 可写目录默认原地直改，包含已提交 Git 根及子目录；同目录省略 task_id 自动复用，父子任务仍互斥。逐文件备份是 discard 唯一恢复依据，Git 私有快照仅供审阅和人工恢复，失败降级备份并提示。嵌套其他已提交仓库与异常元数据仍拒绝编辑；嵌套白名单最长匹配，同路径只读优先。
- `isolation.git_mode: worktree` 或 `worktree_workspaces` 可对有提交的 Git 根开启外部 Worktree；子目录不得使用 Worktree。原地任务无需显式收尾，默认闲置 48 小时或总备份超 256 MiB 自动 keep 并清理备份与快照，之后不能 discard；Worktree 须显式收尾。可选配置还包括每仓库最多 10 个私有快照，超限只摘快照不丢逐文件备份。
- 命令由两档 enable_pwsh 控制：Git 原地任务及免任务已提交 Git 根/子目录一律只读沙盒，Worktree 副本及普通/无提交可写目录用可写沙盒；注意 Windows `WRITE_RESTRICTED` 仅限制写入、不限制读取当前账户其他文件与联网，且命令自行产生的文件改动不在编辑回滚备份范围内。`workspace_list` 统一显示实际沙盒与风险边界、未收尾任务的分支/快照/备份路径与恢复状态、剩余期限以及未索引遗留托管目录提示；配置改变不转换既有活跃任务模式。
- 切回只读后已有任务仍可读取、审阅和收尾；移出白名单后暂停访问及自动回收，重新加入后收尾。配置错误时写入、命令与回收熔断；有运行中/停止中的后台作业或任务锁被占用时不回收。原地 discard 先全量零写入预检，有外部冲突须人工处理或 keep；keep 不创建 Git 提交，忽略 commit_message 并清理双备份。
- 询问用户是否需要：
  1. 确认公网 OAuth 收口策略：默认已开启 `oauth.lock_registration_after_bind: true`（首次换票激活后自动拒绝新动态客户端注册，未激活记录 15 分钟自动清理，访问令牌 4 小时 + 刷新令牌 30 天滑动续期）。如需永久封死动态注册，可将 `oauth.allow_dynamic_registration` 设为 `false`；后续查看或吊销指定/全部客户端用 `npm run clients:list` / `npm run clients:revoke`（吊销全部已绑定客户端后自动恢复允许重新绑定）；
  2. 运行 `powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\register_autostart.ps1` 注册无窗后台自启（默认 `-Mode OnGemini` 随 `Gemini.exe` 打开自动拉起桥接、退出 10 秒后自动回收整棵进程树，通过 `HKCU\...\Run` + `conhost.exe --headless` 实现无需管理员权限、不依赖 Win11 已弃用的 `.vbs`、登录零闪屏；也可传 `-Mode Always` 常驻，同时需确保 Tailscale 客户端自身保持登录运行）。

---

## 三、十二大真机联调避坑指南（排障与二开必读）

以下每一条均来自 Windows 11 + Gemini Desktop `app-1.24.1` + `dsh 0.1.5-rc.1` + Edge 真机全链路实测。**二次开发修改代码时，切勿误删以下任何一处兼容逻辑**：

1. **坑 1：`dsh` 启动器拒绝 `.env` 中任何 `DSH_` 前缀变量**
   - **现象**：启动 `dsh --profile gemini-bridge` 瞬间退出并报 `sets "DSH_HOME", which only the launching environment may set`。
   - **机制**：`@deepseek-ai/dsh-app-boot` 会自动扫描启动目录的 `.env` 并拦截 `DSH_*` / `XDG_*` 等保留前缀。本仓库统一用 `SESSIONS_HOME=` 替代，且 `src/config_loader.ts` 已内置前置守卫报错。

2. **坑 2：新 `gemini-bridge` profile 缺少外部 `codegraph-mcp` 导致 `--dump-config` 校验误挂**
   - **机制**：用户全局 `~/.dsh/cordis.patch.yml` 可能装有也可能未装 `codegraph-mcp`。`scripts/init_env.ps1` 已将 16 个内置必选禁用插件（含 `dsh 0.3.x` 新增的 `llm-deepseek-account`、`web-deepseek-api` 及 `tool-registry-ptc`）与可选外部 `codegraph-mcp` 分离校验：内置缺失则阻断，可选未挂载则放行、若挂载则必须 `disabled: true`。

3. **坑 3：禁用 `tool-jobs` 后未挂载控制器导致后台任务报错**
   - **机制**：为防止后台任务结束时回调无 LLM Agent 的 `followup/inject`，补丁禁用了 `tool-jobs`；但 `@deepseek-ai/dsh-jobs-local` 要求根上下文必须调用 `ctx.jobs.attachController("gemini-bridge")`（见 `src/plugin.ts`），删除该行会导致 `dsh_pwsh(run_in_background=true)` 全部失败。

4. **坑 4：`~/.dsh/sessions` 的 `.jsonl.zstd` 为多帧（Multi-frame）Zstd**
   - **机制**：`dsh` 每条增量事件独立刷入一个 Zstd 帧。Node.js `zlib.zstdDecompressSync(fullBuffer)` 单次调用**只解码第 0 帧（单行 header）并静默丢弃全部对话消息**！`src/history_reader.ts` 中的 `scanZstdFrames` 按帧魔数逐帧切分解压，严禁简化为单次解压。

5. **坑 5：Gemini Desktop 中文版找不到 `Connected Apps → Custom apps`**
   - **现象**：用户点击左下角设置齿轮找不到任何 MCP 或自定义应用选项。
   - **真实路径**：中文版位于主界面 **左侧边栏“自定义” → 页面顶部标签栏“关联应用” → 右侧“创建自定义应用”按钮**。

6. **坑 6：Google 动态注册（DCR）每次生成带随机实例后缀的 6 条回调地址**
   - **现象**：每次点击“创建自定义应用”，Google 云端在 `POST /oauth/register` 会注册形如 `https://oauth-redirect(-sandbox|-test).googleusercontent.com/(r|a)/user_bound_custom-mcp-<24位hex>` 的 6 条精确地址。
   - **机制**：`scripts/oauth_core.mjs` 的 `redirectAllowed` 已通过 `DEFAULT_REDIRECT_URI_PATTERNS` 精确内置该无端口/无通配符官方正则，并支持通过 `config.yaml` 的 `oauth.allowed_redirect_uri_patterns` 调整（或设 `[]` 关闭正则），同时在授权与换票时双重校验 `client.redirect_uris.includes(...)`；首次完成授权换票后 `lock_registration_after_bind` 会自动收紧新 DCR 注册，且不影响已绑定客户端持续通过 `refresh_token` 续期。

7. **坑 7：浏览器提交授权表单发送 `Origin: null` 触发 `403 请求来源不被允许`**
   - **现象**：早期设置 `Referrer-Policy: no-referrer` 或浏览器隐私重定向保护时，提交同源 `POST /oauth/authorize` 表单会带 `Origin: null`。
   - **机制**：`scripts/oauth_core.mjs` 已改为 `Referrer-Policy: same-origin`（跳向外部 Google 时依然不泄露 `Referer`），并在 `/oauth/authorize` 上允许 `Origin: null`、仅拦截显式非本源跨站域名。

8. **坑 8：Edge 工作配置拦截跨站 Cookie / 多标签页覆盖 Cookie + 报错页按 F5 循环报错**
   - **现象**：报 `表单已过期或 CSRF 校验失败`，且按 F5 刷新一直重复报同一错误。
   - **机制**：① 从 Google `302` 跳入 `*.ts.net` 时，企业/工作版 Edge 防跟踪可能不落盘 Cookie，或多开标签页覆盖同名 Cookie；现已改为按表单哈希独立命名 `bridge_approval_<hash16>`，若携带 Cookie 则验哈希，若浏览器拦截 Cookie 则由同源非 CORS 页面内签发的 **256 位一次性 `csrf` + `Origin` 校验 + 256 位本机审批密钥** 兜底；② 粘贴密钥自动 `.trim()`，输错密钥直接在 `403` HTML 响应中签发新表单供原页重试；③ 若页面提示“该授权页面已使用或已过期”，切勿按 F5（F5 只会重发旧 POST），必须关闭标签页从 Gemini 重新发起关联。

9. **坑 9：CSP `form-action 'self'` 导致点“确认授权”毫无反应、不跳回 Gemini**
   - **现象**：密钥正确、服务端已返回 `302 Location: https://oauth-redirect.googleusercontent.com/...`，但浏览器页面纹丝不动。
   - **机制**：Chromium / Edge 会将 `Content-Security-Policy: form-action 'self'` 应用于表单提交后的**整条 `302` 跨站重定向链**并静默拦截！因此授权页 CSP 必须保持 `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'`，**严禁加回 `form-action 'self'`**。

10. **坑 10：Google DCR 注册声明 `client_secret_post`，换票却改发 `Authorization: Basic`（以及 MCP SDK `Accept` 头 `406` 拦截）**
    - **现象**：跳回 Google 后 Gemini 提示 `必须关联账号才能使用此自定义应用。请重试。`，且 `data/tokens.json` 未生成。
    - **机制**：Google 在 `/oauth/register` 声明 `token_endpoint_auth_method: "client_secret_post"`，但调用 `POST /oauth/token` 换票时实际发送的是 `Authorization: Basic base64(client_id:client_secret)`！`scripts/oauth_core.mjs` 已对所有机密客户端同时兼容 `Basic` 头与表单传参并恒定时间校验哈希。此外，`@modelcontextprotocol/sdk` 的 `StreamableHTTPServerTransport` 即使开启 `enableJsonResponse: true` 仍强制检查 `Accept` 同时含 `application/json` 与 `text/event-stream`，`src/http_server.ts` 已在入口自动补齐缺省 `Accept` 并放行 JSON-RPC 批量数组。

11. **坑 11：`dsh` 自带 `read` 默认上限 2000 行 / 50KB 导致超限报 `DSH_TOOL_FAILED`**
    - **现象**：调用 `dsh_inspect` 的 `read` 时，若传入 `limit > 2000` 或文件较大，底层 `@deepseek-ai/dsh-tool-fs` 直接抛 `limit must be less than or equal to 2000`，默认单次也最多返回 50KB 原始字节（`readMaxBytes`），未到达桥接层 96KB 上限就提前截断或报错。
    - **机制**：已在 `config/bridge.patch.yml` 为 `tool-fs` 配置 `readLimit: 10000` 与 `readMaxBytes: 81920`（80KB，加上行号前缀后不超过 96KB 桥接上限），并在 `src/tool_bridge.ts` 的 `mapDshToolError` 中优先按结构化错误码翻译、并对无码参数校验错误做清晰中文兜底（如 `READ_LIMIT_EXCEEDED`、`READ_OFFSET_OUT_OF_RANGE`）。二次开发时**切勿删除** `bridge.patch.yml` 中的 `tool-fs` 配置段。

12. **坑 12：缺少 MCP `readOnlyHint` 注解或读写混装导致设为“始终允许”后每次看文件仍弹窗（外加 Gemini 聊天弹窗状态回退 Bug）**
    - **现象**：用户在 Gemini 连接器设置里开启了“始终允许”，但调用 `workspace_list`、`dsh_inspect` 或轮询后台任务输出时依然每次弹出手动授权确认框；在聊天确认卡片里点“始终允许”后，连原本免弹窗的工具也全部退回“每次询问”。
    - **机制**：Google 自定义 MCP 对 `readOnlyHint: false` 的工具逐次确认。`toolAnnotations` 为最多 10 个只读工具显式声明 `readOnlyHint: true, destructiveHint: false`，`dsh_job` 和 `dsh_ghost_see` 分别与 `dsh_job_kill`、`dsh_ghost_act` 隔离。新增工具须显式补齐 4 项布尔注解，只读工具只能放入观察和查询。Gemini 的网页设置与聊天确认卡片存在状态覆盖问题，按 Step 6 在网页开启“始终允许”、在聊天卡片只点“允许一次”，并在 Schema 升级后重新绑定。
