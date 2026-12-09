$ErrorActionPreference = 'Stop'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$Utf8Bom = New-Object System.Text.UTF8Encoding($true)
# 正式版与探针互相隔离的令牌文件都吊销，避免预演连接遗留。
foreach ($Relative in @('data\tokens.json', 'data\phase0\tokens.json')) {
    $TokenPath = Join-Path $ProjectRoot $Relative
    $Directory = Split-Path -Parent $TokenPath
    [System.IO.Directory]::CreateDirectory($Directory) | Out-Null
    $Temporary = Join-Path $Directory ([Guid]::NewGuid().ToString() + '.tmp')
    try {
        [System.IO.File]::WriteAllText($Temporary, '[]', $Utf8Bom)
        if ([System.IO.File]::Exists($TokenPath)) { [System.IO.File]::Replace($Temporary, $TokenPath, $null) }
        else { [System.IO.File]::Move($Temporary, $TokenPath) }
    } finally { if ([System.IO.File]::Exists($Temporary)) { [System.IO.File]::Delete($Temporary) } }
}
Write-Host '已原子清空正式版与探针的令牌索引；下一次请求即失效，无需重启。'
