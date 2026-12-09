param(
    [int]$PollIntervalMs = 2000,
    [int]$StopGraceSeconds = 10
)
$ErrorActionPreference = 'Stop'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$StartScript = Join-Path $PSScriptRoot 'start_bridge.ps1'
$LogDir = Join-Path $ProjectRoot 'logs'
$LogPath = Join-Path $LogDir 'watcher.log'

function Write-WatcherLog {
    param([string]$Message)
    try {
        if (-not (Test-Path -LiteralPath $LogDir)) { New-Item -ItemType Directory -Force -Path $LogDir | Out-Null }
        if ((Test-Path -LiteralPath $LogPath) -and ((Get-Item -LiteralPath $LogPath).Length -gt 524288)) {
            Move-Item -LiteralPath $LogPath -Destination ($LogPath + '.old') -Force
        }
        $Line = "[$([DateTimeOffset]::Now.ToString('yyyy-MM-dd HH:mm:ss zzz'))] $Message`r`n"
        [System.IO.File]::AppendAllText($LogPath, $Line, (New-Object System.Text.UTF8Encoding($true)))
    } catch {}
}

function Test-GeminiRunning {
    $Processes = @(Get-Process -Name 'Gemini' -ErrorAction SilentlyContinue)
    if ($Processes.Count -eq 0) { return $false }
    foreach ($Proc in $Processes) {
        try {
            if (-not $Proc.Path -or $Proc.Path -like '*\Google\Gemini\*\Gemini.exe' -or $Proc.Path -like '*\Gemini\Gemini.exe') {
                return $true
            }
        } catch {
            # 无路径读取权限但同名进程存活时按运行中处理。
            return $true
        }
    }
    return $false
}

function Read-BridgePort {
    $Port = 8787
    $EnvPath = Join-Path $ProjectRoot '.env'
    if (Test-Path -LiteralPath $EnvPath) {
        $EnvText = [System.IO.File]::ReadAllText($EnvPath, [System.Text.Encoding]::UTF8)
        $Match = [regex]::Match($EnvText, '(?m)^\s*BRIDGE_PORT\s*=\s*(\d+)\s*\r?$')
        if ($Match.Success) { $Port = [int]$Match.Groups[1].Value }
    }
    return $Port
}

function Test-PortListening {
    param([int]$Port)
    $Conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    return ($null -ne $Conn)
}

function Start-BridgeProcess {
    $Psi = New-Object System.Diagnostics.ProcessStartInfo
    $Psi.FileName = 'powershell.exe'
    $Psi.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$StartScript`""
    $Psi.WorkingDirectory = $ProjectRoot
    $Psi.UseShellExecute = $false
    $Psi.CreateNoWindow = $true
    return [System.Diagnostics.Process]::Start($Psi)
}

function Stop-BridgeProcess {
    param([System.Diagnostics.Process]$Process)
    if ($null -eq $Process) { return }
    try {
        if (-not $Process.HasExited) {
            & taskkill.exe /PID $Process.Id /T /F 2>$null | Out-Null
            $null = $Process.WaitForExit(5000)
        }
    } catch {}
    finally {
        try { $Process.Dispose() } catch {}
    }
}

$CreatedNew = $false
$Mutex = New-Object System.Threading.Mutex($true, 'Local\GeminiDshBridgeWatcher', [ref]$CreatedNew)
if (-not $CreatedNew) {
    $Mutex.Dispose()
    exit 0
}

$StopEvent = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::ManualReset, 'Local\GeminiDshBridgeWatcherStop')
$null = $StopEvent.Reset()

$BridgeProc = $null
$GeminiGoneSince = $null
$FailureCount = 0
$NextAllowedStart = [DateTimeOffset]::MinValue
$LastStartedAt = [DateTimeOffset]::MinValue

Write-WatcherLog '联动守护已启动：检测到 Gemini.exe 打开时自动拉起桥接，退出后自动回收。'
try {
    do {
        $GeminiActive = Test-GeminiRunning
        if ($GeminiActive) {
            $GeminiGoneSince = $null
            if ($null -ne $BridgeProc -and $BridgeProc.HasExited) {
                $ExitCode = $BridgeProc.ExitCode
                $RanSeconds = ([DateTimeOffset]::Now - $LastStartedAt).TotalSeconds
                Stop-BridgeProcess -Process $BridgeProc
                $BridgeProc = $null
                if ($RanSeconds -ge 60) { $FailureCount = 1 } else { $FailureCount++ }
                $BackoffSeconds = [Math]::Min(60, 3 * [Math]::Pow(2, [Math]::Min($FailureCount - 1, 4)))
                $NextAllowedStart = [DateTimeOffset]::Now.AddSeconds($BackoffSeconds)
                Write-WatcherLog "桥接子进程退出（代码 $ExitCode），将在 $BackoffSeconds 秒后按需重试。"
            }
            if ($null -eq $BridgeProc -and [DateTimeOffset]::Now -ge $NextAllowedStart) {
                $Port = Read-BridgePort
                if (-not (Test-PortListening -Port $Port)) {
                    $BridgeProc = Start-BridgeProcess
                    $LastStartedAt = [DateTimeOffset]::Now
                    Write-WatcherLog "检测到 Gemini.exe 运行中，已拉起桥接服务（PID=$($BridgeProc.Id)，端口=$Port）。"
                }
            }
        } else {
            $FailureCount = 0
            $NextAllowedStart = [DateTimeOffset]::MinValue
            if ($null -ne $BridgeProc) {
                if ($null -eq $GeminiGoneSince) {
                    $GeminiGoneSince = [DateTimeOffset]::Now
                } elseif ((([DateTimeOffset]::Now - $GeminiGoneSince).TotalSeconds) -ge $StopGraceSeconds) {
                    $OldPid = $BridgeProc.Id
                    Stop-BridgeProcess -Process $BridgeProc
                    $BridgeProc = $null
                    $GeminiGoneSince = $null
                    Write-WatcherLog "检测到 Gemini.exe 已退出满 $StopGraceSeconds 秒，已回收桥接进程树（PID=$OldPid）。"
                }
            }
        }
    } while (-not $StopEvent.WaitOne($PollIntervalMs))
} finally {
    if ($null -ne $BridgeProc) {
        Write-WatcherLog "收到停止信号，正在回收桥接进程树（PID=$($BridgeProc.Id)）。"
        Stop-BridgeProcess -Process $BridgeProc
    }
    Write-WatcherLog '联动守护已正常退出。'
    try { $StopEvent.Dispose() } catch {}
    try { $Mutex.ReleaseMutex() } catch {}
    try { $Mutex.Dispose() } catch {}
}
