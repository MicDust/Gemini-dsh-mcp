param([switch]$Force)
$ErrorActionPreference = 'Stop'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$EnvPath = Join-Path $ProjectRoot '.env'
$Utf8Bom = New-Object System.Text.UTF8Encoding($true)
function New-RandomHex {
    param([int]$Bytes = 32)
    $Buffer = New-Object byte[] $Bytes
    $Generator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $Generator.GetBytes($Buffer) } finally { $Generator.Dispose() }
    return ([BitConverter]::ToString($Buffer)).Replace('-', '').ToLowerInvariant()
}
if ((Test-Path -LiteralPath $EnvPath) -and -not $Force) {
    Write-Host '检测到已有 .env，保持不变；只有指定 -Force 才会重置密钥。'
} else {
    $Content = @"
BRIDGE_HOST=127.0.0.1
BRIDGE_PORT=8787
PUBLIC_BASE_URL=
AUTH_MODE=oauth
ADMIN_APPROVAL_SECRET=$(New-RandomHex)
OAUTH_CLIENT_ID=gemini-$(New-RandomHex -Bytes 16)
OAUTH_CLIENT_SECRET=$(New-RandomHex)
STATIC_BEARER_TOKEN=$(New-RandomHex)
SESSIONS_HOME=
"@
    [System.IO.File]::WriteAllText($EnvPath, $Content, $Utf8Bom)
    Write-Host "强随机凭据已写入：$EnvPath（未输出密钥）。"
    if ($Force) { Write-Host '已重置审批及预配置客户端凭据；已有动态令牌请另运行 revoke_tokens.ps1 吊销。' }
}
if (-not (Get-Command dsh -ErrorAction SilentlyContinue)) { throw '未找到 dsh 命令，请先由本机用户完成安装。' }
$ProfileRoot = Join-Path $env:USERPROFILE '.dsh\profiles\gemini-bridge'
if (-not (Test-Path -LiteralPath $ProfileRoot)) {
    & dsh plugin --profile gemini-bridge list
    if ($LASTEXITCODE -ne 0) { throw '独立 gemini-bridge profile 初始化失败。' }
}
$PackagePath = Join-Path $ProfileRoot 'package.json'
if (-not (Test-Path -LiteralPath $PackagePath)) { throw '独立 profile 缺少 package.json，停止修改。' }
$Package = Get-Content -LiteralPath $PackagePath -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not $Package.dsh) { $Package | Add-Member -NotePropertyName dsh -NotePropertyValue ([pscustomobject]@{}) }
if (-not $Package.dsh.profile) { $Package.dsh | Add-Member -NotePropertyName profile -NotePropertyValue ([pscustomobject]@{}) }
if ($Package.dsh.profile.PSObject.Properties.Name -contains 'patchReload') { $Package.dsh.profile.patchReload = 'startup' }
else { $Package.dsh.profile | Add-Member -NotePropertyName patchReload -NotePropertyValue 'startup' }
# profile 的 JSON 由 npm 读取，必须使用不带 BOM 的编码。
$Utf8Plain = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($PackagePath, ($Package | ConvertTo-Json -Depth 50), $Utf8Plain)
$PatchPath = Join-Path $ProjectRoot 'config\bridge.patch.yml'
$Dump = & dsh --profile gemini-bridge --patch $PatchPath --dump-config
if ($LASTEXITCODE -ne 0) { throw '独立 profile 配置自检失败；若尚未构建 dist/plugin.js，请先完成获准的构建后再重试。' }
$DumpText = $Dump -join "`n"
$Config = $null
try { $Config = $DumpText | ConvertFrom-Json } catch { $Config = $null }
function Find-Plugin {
    param($Value, [string]$Id)
    if ($null -eq $Value -or $Value -is [string]) { return }
    if ($Value -is [System.Array]) { foreach ($Entry in $Value) { Find-Plugin $Entry $Id }; return }
    if ($Value.PSObject.Properties.Name -contains 'id') { if ($Value.id -eq $Id) { $Value } }
    foreach ($Property in $Value.PSObject.Properties) { if ($Property.Value -is [pscustomobject] -or $Property.Value -is [System.Array]) { Find-Plugin $Property.Value $Id } }
}
$RequiredDisabledIds = @('llm-deepseek', 'llm-deepseek-account', 'llm-pi-ai', 'session-title-llm', 'web', 'web-search-deepseek', 'web-deepseek-api', 'web-fetch-http', 'tool-web', 'session-telemetry-otel', 'tool-jobs', 'session-persistence-jsonl', 'session-query-sqlite', 'session-projection-cache', 'session-checkpoint-policy', 'tool-registry-ptc')
$OptionalDisabledIds = @('codegraph-mcp')
foreach ($Id in ($RequiredDisabledIds + $OptionalDisabledIds)) {
    $IsOptional = $OptionalDisabledIds -contains $Id
    if ($null -ne $Config) {
        $MatchesForId = @(Find-Plugin $Config $Id)
        if ($MatchesForId.Count -eq 0) {
            if ($IsOptional) { continue }
            throw "自检无法确认必选基准插件状态：$Id。"
        }
        foreach ($Entry in $MatchesForId) { if ($Entry.disabled -ne $true) { throw "发现未禁用插件：$Id，禁止启动。" } }
    } else {
        # YAML 输出只接受可明确识别的数组条目；可选外部插件未挂载时等同于未启用，必选基准插件缺失则拒绝。
        $EscapedId = [Regex]::Escape($Id)
        $Pattern = '(?ms)^(?<indent>[ \t]*)-[ \t]+id:[ \t]*["'']?' + $EscapedId + '["'']?[ \t]*\r?\n(?<body>.*?)(?=^\k<indent>-[ \t]|\z)'
        $EntryMatches = [Regex]::Matches($DumpText, $Pattern)
        if ($EntryMatches.Count -eq 0) {
            if ($IsOptional) { continue }
            throw "配置输出无法确认 $Id 的状态，禁止启动；请人工核对 dump 格式。"
        }
        foreach ($EntryMatch in $EntryMatches) {
            $DirectDisabled = '(?m)^' + [Regex]::Escape($EntryMatch.Groups['indent'].Value) + '  disabled:[ \t]*true[ \t]*(?:#.*)?\r?$'
            if ($EntryMatch.Groups['body'].Value -notmatch $DirectDisabled) { throw "发现无法确认禁用的插件：$Id。" }
        }
    }
}
Write-Host '独立 profile 配置自检通过；未修改 desktop profile。请按 README 完成 Phase 0。'
