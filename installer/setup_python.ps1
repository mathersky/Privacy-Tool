param(
    [switch]$WorkerMode,
    [string]$LogPath,
    [switch]$TestMode,
    [switch]$UiSmokeTest
)

$ErrorActionPreference = 'Stop'

function Write-SetupLog([string]$Message) {
    $line = '[{0}] {1}' -f (Get-Date -Format 'HH:mm:ss'), $Message
    Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8
}

function Get-PackageRoot {
    return Split-Path -Parent $PSScriptRoot
}

function Test-AppRoot([string]$Path) {
    $expected = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Programs\PrivacyTool')).TrimEnd('\')
    $actual = [IO.Path]::GetFullPath($Path).TrimEnd('\')
    return $actual.Equals($expected, [StringComparison]::OrdinalIgnoreCase)
}

function Get-ActiveBuild([string]$InstallDir) {
    $pointer = Join-Path $InstallDir 'active-build.txt'
    if (-not [IO.File]::Exists($pointer)) { return }
    $name = [IO.File]::ReadAllText($pointer).Trim()
    if ($name -notmatch '^build-[0-9a-f]{32}$') { return }
    $path = Join-Path (Join-Path $InstallDir 'versions') $name
    if ([IO.Directory]::Exists($path)) { return $path }
}

function Assert-PlainPath([string]$Path) {
    if ([IO.File]::Exists($Path) -or [IO.Directory]::Exists($Path)) {
        if ((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "路徑為連結，請檢查：$Path"
        }
    }
}

function Test-InstalledBuild([string]$Build, $Manifest) {
    if (-not $Build) { return $false }
    Assert-PlainPath $Build
    $stamp = Join-Path $Build 'setup-build.txt'
    if (-not [IO.File]::Exists($stamp) -or [IO.File]::ReadAllText($stamp).Trim() -ne '42.1') { return $false }
    foreach ($entry in $Manifest) {
        $path = Join-Path $Build $entry.path
        if (-not [IO.File]::Exists($path) -or (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash -ne $entry.sha256) { return $false }
    }
    if (-not [IO.File]::Exists((Join-Path $Build 'Runtime\pythonw.exe'))) { return $false }
    try { Confirm-PrivatePython (Join-Path $Build 'Runtime'); return $true }
    catch { Write-SetupLog '既有版本未通過啟動檢查，將在新目錄準備執行環境。'; return $false }
}

function Confirm-PrivatePython([string]$Runtime) {
    $python = Join-Path $Runtime 'python.exe'
    if (-not [IO.File]::Exists($python)) { throw "缺少私有 Python：$python" }
    # Use a temporary script to avoid quoting differences in Windows PowerShell.
    $probe = Join-Path $env:TEMP ('PrivacyTool-probe-' + [guid]::NewGuid().ToString('N') + '.py')
    try {
        [IO.File]::WriteAllText($probe, "import sys, struct, webview, cffi, clr_loader, clr`r`nassert sys.version_info[:3] == (3,14,10) and struct.calcsize('P') == 8`r`n", [Text.Encoding]::ASCII)
        $process = Start-Process -FilePath $python -ArgumentList ('-I "' + $probe + '"') -WorkingDirectory $Runtime -Wait -PassThru -WindowStyle Hidden
        if ($process.ExitCode -ne 0) { throw "私有 Python 載入失敗（$($process.ExitCode)）：$python" }
    } finally { [IO.File]::Delete($probe) }
}

function Activate-Build([string]$Build, [string]$InstallDir, [string]$PackageRoot, [string]$Desktop, [switch]$NoLaunch) {
    $pythonw = Join-Path $Build 'Runtime\pythonw.exe'
    $launcher = Join-Path $Build '啟動工具.py'
    $icon = Join-Path $Build 'privacy_tool.ico'
    $paths = @((Join-Path $Desktop '隱私工具.lnk'),(Join-Path $InstallDir '隱私工具.lnk')) | Select-Object -Unique
    $pointer = Join-Path $InstallDir 'active-build.txt'
    $items = @()
    $committed = @()
    $token = [Guid]::NewGuid().ToString('N')
    try {
        foreach ($path in (@($paths) + @($pointer))) {
            Assert-PlainPath $path
            $tmp = Join-Path (Split-Path -Parent $path) ('.privacy-' + $token + '-' + [IO.Path]::GetFileName($path))
            $row = @{Target=$path; Temp=$tmp; Backup=$tmp+'.previous'; Existing=[IO.File]::Exists($path)}
            $items += $row
            if ($path -eq $pointer) { [IO.File]::WriteAllText($tmp,(Split-Path -Leaf $Build),[Text.Encoding]::ASCII) }
            else { New-PrivacyShortcut $tmp $pythonw $launcher $Build $icon }
        }
        foreach ($row in $items) {
            if ($row.Existing) { [IO.File]::Replace($row.Temp,$row.Target,$row.Backup) }
            else { [IO.File]::Move($row.Temp,$row.Target) }
            $committed += $row
        }
        if (-not $NoLaunch) { Start-Process -FilePath $pythonw -ArgumentList ('"' + $launcher + '"') -WorkingDirectory $Build -ErrorAction Stop }
    } catch {
        $failure = $_
        [array]::Reverse($committed)
        foreach ($row in $committed) {
            try {
                if ($row.Existing) { [IO.File]::Replace($row.Backup,$row.Target,$row.Temp) }
                else { [IO.File]::Delete($row.Target) }
            } catch { Write-SetupLog ("捷徑還原失敗，已保留備份 {0}：{1}" -f $row.Backup,$_.Exception.Message) }
        }
        throw $failure
    } finally {
        foreach ($row in $items) { try { [IO.File]::Delete($row.Temp) } catch { Write-SetupLog ('暫存捷徑清理延後：' + $row.Temp) } }
    }
    foreach ($row in $committed) { try { [IO.File]::Delete($row.Backup) } catch { Write-SetupLog ('舊捷徑備份清理延後：' + $row.Backup) } }
    $packageLink = Join-Path $PackageRoot '隱私工具.lnk'
    if ($paths -notcontains $packageLink) {
        try {
            Assert-PlainPath $packageLink
            New-PrivacyShortcut $packageLink $pythonw $launcher $Build $icon
        } catch { Write-SetupLog '新版已啟用。解壓縮位置無法建立捷徑，可從桌面開啟。' }
    }

}

function New-PrivacyShortcut([string]$Path,[string]$Pythonw,[string]$Launcher,[string]$Build,[string]$Icon) {
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut($Path)
    $link.TargetPath = $Pythonw
    $link.Arguments = '"' + $Launcher + '"'
    $link.WorkingDirectory = $Build
    $link.Description = '隱私工具 v42.1 Python 桌面版'
    $link.IconLocation = $Icon + ',0'
    $link.WindowStyle = 1
    $link.Save()
    if (-not [IO.File]::Exists($Path)) { throw "捷徑建立失敗：$Path" }
}

function Invoke-SetupWorker {
    $packageRoot = Get-PackageRoot
    if (-not $env:LOCALAPPDATA) { throw '找不到目前使用者的 LocalAppData。' }
    $installDir = Join-Path $env:LOCALAPPDATA 'Programs\PrivacyTool'
    if (-not (Test-AppRoot $installDir)) { throw '安全檢查失敗：安裝位置不正確。' }
    if (Test-Path -LiteralPath $installDir) {
        $rootItem = Get-Item -LiteralPath $installDir -Force
        if (($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw '安裝位置是連結資料夾，為避免寫入其他位置，已停止安裝。'
        }
    }

    $runtimeArchive = Join-Path $packageRoot 'runtime\python-3.14.10-embed-amd64.zip'
    $pipWheel = Join-Path $packageRoot 'wheels\pip-26.2.2-py3-none-any.whl'
    $wheelhouse = Join-Path $packageRoot 'wheels'
    $requirements = Join-Path $PSScriptRoot 'requirements.txt'
    $appSource = Join-Path $packageRoot 'app'
    foreach ($required in @($runtimeArchive, $pipWheel, $requirements, (Join-Path $appSource '啟動工具.py'), (Join-Path $appSource 'privacy_tool.ico'))) {
        if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw "安裝包缺少必要檔案：$required" }
    }

    New-Item -ItemType Directory -Force -Path $installDir | Out-Null
    $webViewKey = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    $webViewPresent = $false
    foreach ($regPath in @("HKCU:\Software\$webViewKey", "HKLM:\SOFTWARE\WOW6432Node\$webViewKey", "HKLM:\SOFTWARE\$webViewKey")) {
        $version = (Get-ItemProperty -LiteralPath $regPath -Name pv -ErrorAction SilentlyContinue).pv
        if ($version -and ([version]$version -gt [version]'0.0.0.0')) { $webViewPresent = $true; break }
    }
    if (-not $webViewPresent) {
        $offlineWebView = Join-Path $packageRoot 'runtime\MicrosoftEdgeWebView2RuntimeInstallerX64.exe'
        if ((Get-FileHash -LiteralPath $offlineWebView -Algorithm SHA256).Hash -ne '45769d66809a9652050f8a91ab5329881b65cc4123fe7c733841deefbef91bf6') { throw 'WebView2 安裝檔驗證失敗。' }
        Write-SetupLog '正在從安裝包離線安裝 Microsoft Edge WebView2。'
        $webViewInstall = Start-Process -FilePath $offlineWebView -ArgumentList '/silent /install' -Wait -PassThru
        if ($webViewInstall.ExitCode -ne 0) { throw "WebView2 離線安裝失敗（$($webViewInstall.ExitCode)）。" }
    }
    $versions = Join-Path $installDir 'versions'
    Assert-PlainPath $versions
    New-Item -ItemType Directory -Path $versions -Force | Out-Null
    $manifest = @(Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $PSScriptRoot 'app-files.json') | ConvertFrom-Json)
    $manifest = @($manifest | ForEach-Object { $_ })
    if (-not $manifest.Count) { throw '安裝資源清單是空的。' }
    foreach ($entry in $manifest) {
        if ($entry.path -notmatch '^(?:vendor/)?[^/\\:]+$' -or $entry.path.Contains('..') -or $entry.sha256 -notmatch '^[0-9a-f]{64}$') { throw '安裝資源清單無效。' }
    }
    $build = Get-ActiveBuild $installDir
    if (-not (Test-InstalledBuild $build $manifest)) {
        $build = Join-Path $versions ('build-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $build | Out-Null
        try {
            $stageRuntime = Join-Path $build 'Runtime'
            New-Item -ItemType Directory -Path $stageRuntime | Out-Null
            Write-SetupLog ("正在新版本目錄安裝：{0}" -f $build)
            Write-SetupLog '正在準備隨附的私有 Python 執行環境。'
            Add-Type -AssemblyName System.IO.Compression.FileSystem
            [IO.Compression.ZipFile]::ExtractToDirectory($runtimeArchive, $stageRuntime)
            $pthFile = Join-Path $stageRuntime 'python314._pth'
            if (-not (Test-Path -LiteralPath $pthFile -PathType Leaf)) { throw '隨附 Python 套件缺少 python314._pth。' }
            [IO.File]::WriteAllText($pthFile, "python314.zip`r`n.`r`nLib\site-packages`r`nimport site`r`n", [Text.Encoding]::ASCII)

            $sitePackages = Join-Path $stageRuntime 'Lib\site-packages'
            New-Item -ItemType Directory -Force -Path $sitePackages | Out-Null
            [IO.Compression.ZipFile]::ExtractToDirectory($pipWheel, $sitePackages)
            $privatePython = Join-Path $stageRuntime 'python.exe'
            $stdout = Join-Path $env:TEMP ("PrivacyTool-pip-{0}.out" -f [guid]::NewGuid().ToString('N'))
            $stderr = Join-Path $env:TEMP ("PrivacyTool-pip-{0}.err" -f [guid]::NewGuid().ToString('N'))
            $pipArguments = '-m pip install --disable-pip-version-check --no-index --find-links "{0}" -r "{1}"' -f $wheelhouse, $requirements
            Write-SetupLog '正在從安裝包內的 wheelhouse 離線準備軟體套件。'
            $pipProcess = Start-Process -FilePath $privatePython -ArgumentList $pipArguments -WorkingDirectory $packageRoot -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr
            if ($pipProcess.ExitCode -ne 0) {
                if (Test-Path -LiteralPath $stderr) { Get-Content -LiteralPath $stderr -Encoding UTF8 | ForEach-Object { Write-SetupLog $_ } }
                throw "離線套件安裝失敗（結束代碼 $($pipProcess.ExitCode)）。"
            }
            Remove-Item -LiteralPath (Join-Path $sitePackages 'pip') -Recurse -Force -ErrorAction SilentlyContinue
            Get-ChildItem -LiteralPath $sitePackages -Directory -Filter 'pip-*.dist-info' -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force

            Confirm-PrivatePython $stageRuntime
            Write-SetupLog '私有 Python、ClrLoader 與套件檢查完成。'
            foreach ($entry in $manifest) {
                $destination = Join-Path $build $entry.path
                New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null
                Copy-Item -LiteralPath (Join-Path $appSource $entry.path) -Destination $destination
                if ((Get-FileHash -Algorithm SHA256 -LiteralPath $destination).Hash -ne $entry.sha256) { throw "程式檔案驗證失敗：$($entry.path)" }
            }
            Copy-Item -LiteralPath $requirements -Destination (Join-Path $build 'requirements.txt')
            Copy-Item -LiteralPath (Join-Path $packageRoot 'Terms of Use.txt') -Destination $build
            [IO.File]::WriteAllText((Join-Path $build 'setup-build.txt'),'42.1',[Text.Encoding]::ASCII)
        } catch {
            $failure = $_
            # Only discard the fresh, unpublished directory of this attempt.
            try {
                Assert-PlainPath $build
                $links = Get-ChildItem -LiteralPath $build -Recurse -Force -Attributes ReparsePoint -ErrorAction Stop | Select-Object -First 1
                if (-not $links) { Remove-Item -LiteralPath $build -Recurse -Force -ErrorAction Stop }
            } catch { Write-SetupLog ('暫時無法清理未啟用的版本：' + $build) }
            throw $failure
        }
    } else { Write-SetupLog '既有 V42.1 通過完整性與啟動檢查，沿用此版本。' }
    Write-SetupLog '正在切換新版捷徑。'
    $desktop = [Environment]::GetFolderPath([Environment+SpecialFolder]::DesktopDirectory)
    if ($TestMode) { $desktop = Join-Path $env:TEMP 'PrivacyTool-Test-Desktop' }
    New-Item -ItemType Directory -Force -Path $desktop | Out-Null
    Activate-Build $build $installDir $packageRoot $desktop -NoLaunch:$TestMode
    Write-SetupLog '安裝完成。'
}

if ($WorkerMode) {
    try {
        if ([string]::IsNullOrWhiteSpace($LogPath)) { throw '安裝記錄路徑未設定。' }
        Write-SetupLog '安裝工作已開始。'
        $mutex = New-Object Threading.Mutex($false, ('Local\PrivacyTool-Setup-' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value))
        try {
            try { $owned=$mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $owned=$true }
            if (-not $owned) { throw '另一個隱私工具安裝程式正在執行。' }
            try { Invoke-SetupWorker } finally { $mutex.ReleaseMutex() }
        } finally { $mutex.Dispose() }
        exit 0
    } catch {
        try { Write-SetupLog ('ERROR: ' + $_.Exception.Message + '（安裝程式第 ' + $_.InvocationInfo.ScriptLineNumber + ' 行）') } catch { }
        exit 1
    }
}

try {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    [System.Windows.Forms.Application]::EnableVisualStyles()
    $packageRoot = Get-PackageRoot
    $form = New-Object System.Windows.Forms.Form
    $form.Text = '隱私工具安裝程式'
    $form.StartPosition = 'CenterScreen'
    $form.FormBorderStyle = 'FixedDialog'
    $form.MaximizeBox = $false
    $form.MinimizeBox = $true
    $form.ClientSize = New-Object System.Drawing.Size(680, 450)
    $form.Font = New-Object System.Drawing.Font('Microsoft JhengHei UI', 9)
    $form.BackColor = [System.Drawing.Color]::FromArgb(246, 248, 251)
    $iconPath = Join-Path $packageRoot 'app\privacy_tool.ico'
    if (Test-Path -LiteralPath $iconPath) { $form.Icon = New-Object System.Drawing.Icon($iconPath) }

    $title = New-Object System.Windows.Forms.Label
    $title.Text = '隱私工具 v42.1'
    $title.Font = New-Object System.Drawing.Font('Microsoft JhengHei UI', 16, [System.Drawing.FontStyle]::Bold)
    $title.Location = New-Object System.Drawing.Point(28, 24)
    $title.Size = New-Object System.Drawing.Size(600, 36)
    $form.Controls.Add($title)

    $description = New-Object System.Windows.Forms.Label
    $description.Text = '安裝程式會使用隨附的私有 Python 與離線套件，不修改電腦上其他 Python。'
    $description.Location = New-Object System.Drawing.Point(30, 68)
    $description.Size = New-Object System.Drawing.Size(620, 30)
    $form.Controls.Add($description)

    $status = New-Object System.Windows.Forms.Label
    $status.Text = '準備就緒。按「開始安裝並啟動」繼續。'
    $status.Location = New-Object System.Drawing.Point(30, 108)
    $status.Size = New-Object System.Drawing.Size(620, 24)
    $form.Controls.Add($status)

    $progress = New-Object System.Windows.Forms.ProgressBar
    $progress.Location = New-Object System.Drawing.Point(30, 138)
    $progress.Size = New-Object System.Drawing.Size(620, 14)
    $progress.Style = 'Marquee'
    $progress.MarqueeAnimationSpeed = 30
    $progress.Visible = $false
    $form.Controls.Add($progress)

    $logBox = New-Object System.Windows.Forms.TextBox
    $logBox.Location = New-Object System.Drawing.Point(30, 166)
    $logBox.Size = New-Object System.Drawing.Size(620, 210)
    $logBox.Multiline = $true
    $logBox.ReadOnly = $true
    $logBox.ScrollBars = 'Vertical'
    $logBox.Font = New-Object System.Drawing.Font('Consolas', 9)
    $form.Controls.Add($logBox)

    $startButton = New-Object System.Windows.Forms.Button
    $startButton.Text = '開始安裝並啟動'
    $startButton.Location = New-Object System.Drawing.Point(460, 392)
    $startButton.Size = New-Object System.Drawing.Size(190, 38)
    $form.Controls.Add($startButton)
    $form.AcceptButton = $startButton

    $script:workerProcess = $null
    $script:workerLogPath = $null
    $script:displayedLogLines = 0
    $timer = New-Object System.Windows.Forms.Timer
    $timer.Interval = 300
    $timer.Add_Tick({
        if ($script:workerLogPath -and (Test-Path -LiteralPath $script:workerLogPath)) {
            $lines = @(Get-Content -LiteralPath $script:workerLogPath -Encoding UTF8)
            while ($script:displayedLogLines -lt $lines.Count) {
                $line = $lines[$script:displayedLogLines]
                $logBox.AppendText($line + [Environment]::NewLine)
                $script:displayedLogLines++
            }
        }
        if ($script:workerProcess -and $script:workerProcess.HasExited) {
            $timer.Stop()
            $progress.Visible = $false
            if ($script:workerProcess.ExitCode -eq 0) {
                $status.Text = '安裝完成，隱私工具已啟動。'
                [System.Windows.Forms.MessageBox]::Show('安裝完成，隱私工具已啟動。', '隱私工具', 'OK', 'Information') | Out-Null
                $form.Close()
            } else {
                $status.Text = '安裝未完成，請查看記錄後重試。'
                $startButton.Enabled = $true
                $reason = Get-Content -LiteralPath $script:workerLogPath -Encoding UTF8 | Where-Object { $_ -match 'ERROR:' } | Select-Object -Last 1
                [System.Windows.Forms.MessageBox]::Show("安裝未完成。`r`n$reason`r`n記錄：$script:workerLogPath", '隱私工具', 'OK', 'Error') | Out-Null
            }
            $script:workerProcess.Dispose()
            $script:workerProcess = $null
        }
    })
    $startButton.Add_Click({
        $startButton.Enabled = $false
        $progress.Visible = $true
        $progress.MarqueeAnimationSpeed = 30
        $status.Text = '正在安裝，請保持此視窗開啟。'
        $progress.Refresh()
        $form.Refresh()
        $logBox.Clear()
        $script:displayedLogLines = 0
        $script:workerLogPath = Join-Path $env:TEMP ('PrivacyTool-setup-{0}.log' -f [guid]::NewGuid().ToString('N'))
        [IO.File]::WriteAllText($script:workerLogPath, '', [Text.Encoding]::UTF8)
        $workerArgs = '-NoLogo -NoProfile -STA -ExecutionPolicy Bypass -File "{0}" -WorkerMode -LogPath "{1}"' -f $PSCommandPath, $script:workerLogPath
        $script:workerProcess = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList $workerArgs -WorkingDirectory $packageRoot -WindowStyle Hidden -PassThru
        $timer.Start()
    })
    $form.Add_FormClosing({
        if ($script:workerProcess -and -not $script:workerProcess.HasExited) {
            $_.Cancel = $true
            [System.Windows.Forms.MessageBox]::Show('安裝進行中，請等待完成後再關閉視窗。', '隱私工具', 'OK', 'Information') | Out-Null
        }
    })
    if ($UiSmokeTest) {
        Write-Output 'SETUP_UI_READY'
        return
    }
    [void]$form.ShowDialog()
} catch {
    try {
        [System.Windows.Forms.MessageBox]::Show($_.Exception.Message, '隱私工具安裝程式', 'OK', 'Error') | Out-Null
    } catch {
        Write-Error $_
    }
    exit 1
}
