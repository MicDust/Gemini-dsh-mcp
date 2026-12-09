$ErrorActionPreference = 'Stop'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path -LiteralPath (Join-Path $ProjectRoot '.env'))) { throw '请先运行 scripts/init_env.ps1 初始化强随机凭据。' }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw '未找到 Node.js，请先安装 Node 24。' }
if (-not (Get-Command tailscale -ErrorAction SilentlyContinue)) { Write-Host '未检测到 Tailscale；请先由本机用户安装并登录。' }
Write-Host '请在另一终端运行 tailscale funnel 8787，并将其 HTTPS 地址填入 .env 的 PUBLIC_BASE_URL。'
Write-Host '探针只绑定 .env 指定的回环地址；默认 127.0.0.1，不允许公网网卡。'
Push-Location $ProjectRoot
try {
    & node './scripts/probe_phase0.mjs'
    if ($LASTEXITCODE -ne 0) { throw 'Phase 0 探针退出异常，请检查中文错误提示。' }
} finally { Pop-Location }
