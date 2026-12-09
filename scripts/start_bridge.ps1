$ErrorActionPreference = 'Stop'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
foreach ($Relative in @('.env', 'config.yaml', 'dist\plugin.js', 'scripts\oauth_core.mjs')) {
    if (-not (Test-Path -LiteralPath (Join-Path $ProjectRoot $Relative))) { throw "缺少 $Relative，请先按 README 初始化并在获准后构建。" }
}
if (-not (Get-Command dsh -ErrorAction SilentlyContinue)) { throw '未找到 dsh 命令。' }
$env:DSH_PERMISSION_MODE = 'read-only'
$env:DSH_TELEMETRY_DISABLED = '1'
Push-Location $ProjectRoot
try {
    & dsh --profile gemini-bridge --patch (Join-Path $ProjectRoot 'config\bridge.patch.yml')
    if ($LASTEXITCODE -ne 0) { throw '桥接服务异常退出，请检查配置与端口占用。' }
} finally { Pop-Location }
