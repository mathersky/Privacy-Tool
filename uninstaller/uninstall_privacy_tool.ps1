param([string]$InstallDir)
$ErrorActionPreference = 'Stop'
$script:RemovalLog = Join-Path $env:TEMP 'PrivacyTool-uninstall.log'

function Write-RemovalLog([string]$Message) {
    try {
        $timestamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
        Add-Content -LiteralPath $script:RemovalLog -Value "[$timestamp] $Message" -Encoding UTF8
    } catch { }
}

function Show-Message([string]$Text, [string]$Title, [string]$Icon = 'Information') {
    Write-RemovalLog "Showing message: $Title"
    Add-Type -AssemblyName System.Windows.Forms
    $messageIcon = switch ($Icon) {
        'Warning' { [System.Windows.Forms.MessageBoxIcon]::Warning; break }
        'Error' { [System.Windows.Forms.MessageBoxIcon]::Error; break }
        default { [System.Windows.Forms.MessageBoxIcon]::Information }
    }
    [System.Windows.Forms.MessageBox]::Show(
        $Text,
        $Title,
        [System.Windows.Forms.MessageBoxButtons]::OK,
        $messageIcon
    ) | Out-Null
}

try {
    Write-RemovalLog 'Uninstaller started.'
    if (-not $env:LOCALAPPDATA) { throw '找不到目前 Windows 使用者的 LocalAppData 路徑。' }
    $expectedInstallDir = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Programs\PrivacyTool')).TrimEnd('\')
    if ([string]::IsNullOrWhiteSpace($InstallDir)) { $InstallDir = $PSScriptRoot }
    $installDir = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
    Write-RemovalLog "Requested install directory: $installDir"
    if (-not $installDir.Equals($expectedInstallDir, [StringComparison]::OrdinalIgnoreCase)) {
        throw "安全檢查失敗。移除工具僅會移除：$expectedInstallDir"
    }

    $rootItem = Get-Item -LiteralPath $installDir -Force -ErrorAction Stop
    if (($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw '安裝目錄是連結資料夾，為避免誤刪其他位置，已停止移除。'
    }
    $appDir = $installDir
    $pointer = Join-Path $installDir 'active-build.txt'
    if ([IO.File]::Exists($pointer)) {
        $name = [IO.File]::ReadAllText($pointer).Trim()
        if ($name -notmatch '^build-[0-9a-f]{32}$') { throw '目前版本目錄無效，請重新執行安裝程式。' }
        $appDir = Join-Path (Join-Path $installDir 'versions') $name
    }
    if (-not [IO.File]::Exists((Join-Path $appDir '啟動工具.py')) -or
        -not [IO.File]::Exists((Join-Path $appDir 'Runtime\python.exe'))) {
        throw '找不到目前版本與私有執行環境，已停止移除。'
    }

    if ($env:APPDATA) {
        $protectedPaths = @(
            [IO.Path]::GetFullPath((Join-Path $env:APPDATA 'PrivacyTool')).TrimEnd('\'),
            [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'PrivacyTool')).TrimEnd('\')
        )
        foreach ($protectedPath in $protectedPaths) {
            $installPrefix = $installDir + '\'
            $protectedPrefix = $protectedPath + '\'
            if ($installDir.Equals($protectedPath, [StringComparison]::OrdinalIgnoreCase) -or
                $installDir.StartsWith($protectedPrefix, [StringComparison]::OrdinalIgnoreCase) -or
                $protectedPath.StartsWith($installPrefix, [StringComparison]::OrdinalIgnoreCase)) {
                throw '程式安裝目錄與使用者設定資料重疊，為避免刪除個人資料，已停止移除。'
            }
        }
    }

    $nestedLink = Get-ChildItem -LiteralPath $installDir -Force -Recurse -ErrorAction Stop |
        Where-Object { ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 } |
        Select-Object -First 1
    if ($nestedLink) { throw '程式資料夾內含連結或 Junction，為避免誤刪其他位置，已停止移除。' }

    $prefix = $installDir + '\'
    $running = @(Get-CimInstance Win32_Process -Filter "Name = 'pythonw.exe' OR Name = 'python.exe'" | Where-Object {
        ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)) -or
        ($_.CommandLine -and $_.CommandLine.IndexOf($prefix,[StringComparison]::OrdinalIgnoreCase) -ge 0)
    })
    if ($running.Count -gt 0) { throw '請先關閉隱私工具視窗，再執行移除。' }

    Add-Type -AssemblyName System.Windows.Forms
    Write-RemovalLog 'Prechecks passed; showing confirmation dialog.'
    $answer = [System.Windows.Forms.MessageBox]::Show(
        "即將移除隱私工具、專用 Python 環境及桌面捷徑。`r`n使用者設定與安裝目錄外的資料會保留。`r`n`r`n按「是」確認移除，按「否」取消。",
        '確認移除隱私工具',
        [System.Windows.Forms.MessageBoxButtons]::YesNo,
        [System.Windows.Forms.MessageBoxIcon]::Warning
    )
    if ($answer -ne [System.Windows.Forms.DialogResult]::Yes) {
        Write-RemovalLog 'User cancelled removal.'
        exit 0
    }
    Write-RemovalLog 'User confirmed removal.'

    $currentProcess = Get-CimInstance Win32_Process -Filter "ProcessId = $PID"
    if (-not $currentProcess) { throw '無法確認移除程序狀態，未刪除任何資料。' }
    $parentProcessId = $PID
    $commandProcessId = [int]$currentProcess.ParentProcessId
    $cleanupPath = Join-Path $env:TEMP ('PrivacyTool-remove-' + [Guid]::NewGuid().ToString('N') + '.ps1')
    $escapedRoot = $installDir.Replace("'", "''")
    $escapedCleanup = $cleanupPath.Replace("'", "''")
    $cleanup = @'
$ErrorActionPreference = 'SilentlyContinue'
$targetRoot = '__ROOT__'
$parentProcessId = __PARENT_PID__
$commandProcessId = __COMMAND_PID__
$cleanupScript = '__CLEANUP__'
foreach ($processId in @($parentProcessId, $commandProcessId) | Select-Object -Unique) {
    while (Get-Process -Id $processId -ErrorAction SilentlyContinue) {
        Start-Sleep -Milliseconds 400
    }
}
try {
    $expectedRoot = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Programs\PrivacyTool')).TrimEnd('\')
    $targetRoot = [IO.Path]::GetFullPath($targetRoot).TrimEnd('\')
    $appDir = $targetRoot
    $pointer = Join-Path $targetRoot 'active-build.txt'
    if ([IO.File]::Exists($pointer)) {
        $name = [IO.File]::ReadAllText($pointer).Trim()
        if ($name -notmatch '^build-[0-9a-f]{32}$') { return }
        $appDir = Join-Path (Join-Path $targetRoot 'versions') $name
    }
    if ($targetRoot.Equals($expectedRoot, [StringComparison]::OrdinalIgnoreCase) -and
        (Test-Path -LiteralPath (Join-Path $appDir '啟動工具.py') -PathType Leaf) -and
        (Test-Path -LiteralPath (Join-Path $appDir 'Runtime\python.exe') -PathType Leaf)) {
        Remove-Item -LiteralPath $targetRoot -Recurse -Force -ErrorAction Stop
    }
} finally {
    Remove-Item -LiteralPath $cleanupScript -Force -ErrorAction SilentlyContinue
}
'@
    $cleanup = $cleanup.Replace('__ROOT__', $escapedRoot)
    $cleanup = $cleanup.Replace('__PARENT_PID__', [string]$parentProcessId)
    $cleanup = $cleanup.Replace('__COMMAND_PID__', [string]$commandProcessId)
    $cleanup = $cleanup.Replace('__CLEANUP__', $escapedCleanup)
    Set-Content -LiteralPath $cleanupPath -Value $cleanup -Encoding UTF8
    $powershell = Join-Path $PSHOME 'powershell.exe'
    $arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $cleanupPath + '"'
    Start-Process -FilePath $powershell -ArgumentList $arguments -WindowStyle Hidden

    $desktop = [Environment]::GetFolderPath('DesktopDirectory')
    $packageRoot = Split-Path -Parent $PSScriptRoot
    foreach ($shortcut in @(
        (Join-Path $desktop '隱私工具.lnk'),
        (Join-Path $installDir '隱私工具.lnk'),
        (Join-Path $packageRoot '隱私工具.lnk')
    )) {
        Remove-Item -LiteralPath $shortcut -Force -ErrorAction SilentlyContinue
    }
    Write-RemovalLog 'Background cleanup scheduled; shortcuts removed.'
    Show-Message '已開始移除。關閉此訊息後，程式資料夾會在背景清除；使用者設定會保留。' '隱私工具移除程式'
} catch {
    Write-RemovalLog "Failure: $($_.Exception.Message)"
    Show-Message $_.Exception.Message '隱私工具移除失敗' 'Error'
    exit 1
}
