param(
    [ValidateSet('OnGemini', 'Always')]
    [string]$Mode = 'OnGemini',
    [switch]$Unregister,
    [switch]$NoStart
)
$ErrorActionPreference = 'Stop'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$RunRegPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$RunValueName = 'GeminiDshBridge'
$LegacyTaskName = 'GeminiDshBridge'

function Stop-RunningBridgeAndWatcher {
    # 1) 优先通过命名事件通知联动守护优雅回收其子进程树并释放互斥锁。
    try {
        $StopEvent = [System.Threading.EventWaitHandle]::OpenExisting('Local\GeminiDshBridgeWatcherStop')
        $null = $StopEvent.Set()
        $StopEvent.Dispose()
    } catch {}

    for ($i = 0; $i -lt 30; $i++) {
        $ProbeCreated = $false
        $ProbeMutex = New-Object System.Threading.Mutex($false, 'Local\GeminiDshBridgeWatcher', [ref]$ProbeCreated)
        try {
            if ($ProbeCreated) { break }
        } finally {
            $ProbeMutex.Dispose()
        }
        Start-Sleep -Milliseconds 200
    }

    # 2) 按本仓库路径精确清理残留的 start_bridge / watch_gemini 进程树。
    $EscapedRoot = [regex]::Escape($ProjectRoot)
    $Procs = Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe' OR Name = 'pwsh.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -match $EscapedRoot -and $_.CommandLine -match '(start_bridge|watch_gemini)\.ps1' }
    foreach ($P in $Procs) {
        & taskkill.exe /PID $P.ProcessId /T /F 2>$null | Out-Null
    }
}

# 兼容清理早期版本可能留下的同名计划任务（普通用户无权限或不存在时忽略）。
try {
    $ExistingTask = Get-ScheduledTask -TaskName $LegacyTaskName -ErrorAction SilentlyContinue
    if ($ExistingTask) { Unregister-ScheduledTask -TaskName $LegacyTaskName -Confirm:$false -ErrorAction SilentlyContinue }
} catch {}

if ($Unregister) {
    if (Test-Path -LiteralPath $RunRegPath) {
        Remove-ItemProperty -LiteralPath $RunRegPath -Name $RunValueName -ErrorAction SilentlyContinue
    }
    Stop-RunningBridgeAndWatcher
    Write-Host '已移除当前用户的自启注册项，并已停止运行中的联动守护与桥接进程。'
    return
}

foreach ($Required in @('.env', 'config.yaml', 'dist\plugin.js')) {
    if (-not (Test-Path -LiteralPath (Join-Path $ProjectRoot $Required))) {
        throw "缺少 $Required，请先完成构建与 init_env.ps1 初始化后再注册自启。"
    }
}

$TargetScript = if ($Mode -eq 'Always') { Join-Path $PSScriptRoot 'start_bridge.ps1' } else { Join-Path $PSScriptRoot 'watch_gemini.ps1' }
$ConhostExe = Join-Path $env:SystemRoot 'System32\conhost.exe'
$PsArgs = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$TargetScript`""
$CommandValue = if (Test-Path -LiteralPath $ConhostExe) {
    "`"$ConhostExe`" --headless powershell.exe $PsArgs"
} else {
    "powershell.exe -WindowStyle Hidden $PsArgs"
}

Stop-RunningBridgeAndWatcher
if (-not (Test-Path -LiteralPath $RunRegPath)) { New-Item -Path $RunRegPath -Force | Out-Null }
Set-ItemProperty -LiteralPath $RunRegPath -Name $RunValueName -Value $CommandValue -Type String

if (-not $NoStart) {
    # 优先经 WMI 独立宿主拉起，脱离 AI Agent 终端工具的 Job Object 回收生命周期；WMI 不可用时回退 WScript.Shell。
    $Launched = $false
    try {
        $CimResult = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
            CommandLine = $CommandValue
            CurrentDirectory = $ProjectRoot
        } -ErrorAction Stop
        $Launched = ($CimResult.ReturnValue -eq 0)
    } catch {}
    if (-not $Launched) {
        $ShellCom = New-Object -ComObject WScript.Shell
        $null = $ShellCom.Run($CommandValue, 0, $false)
    }
}

if ($Mode -eq 'OnGemini') {
    Write-Host '已注册并启动“随 Gemini Desktop 联动启停”无窗守护（无需管理员权限，登录零黑框）：打开 Gemini 自动启动桥接，彻底退出 Gemini 10 秒后自动关闭桥接。'
} else {
    Write-Host '已注册并启动“登录常驻”无窗桥接服务（无需管理员权限，登录零黑框）。'
}
