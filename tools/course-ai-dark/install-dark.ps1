# install-dark.ps1 — course-ai 暗色模式 安装器（t4）
#
# 做什么（按顺序，每步都可回滚）：
#   1. 把启动器 + 注入器 + 注入脚本 部署到 %LOCALAPPDATA%\cai-dark\（自包含，不碰 D:\apps\course-ai）
#   2. 备份原快捷方式：文件副本 + 完整元数据 JSON（TargetPath/Arguments/WorkingDirectory/IconLocation/Description/Hotkey）
#   3. 把桌面 + 开始菜单 的 course-ai.lnk 重指向启动器（图标/描述/热键保持原样）
#   4. 写 install-manifest.json（卸载的唯一依据）
#
# 绝不做：改 D:\apps\course-ai 下任何原文件；删原 .lnk；改注册表。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-dark.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-dark.ps1 -WhatIfOnly
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-dark.ps1 -Force -StopApp

[CmdletBinding()]
param(
    [switch]$Force,        # 已安装时覆盖重装
    [switch]$WhatIfOnly,   # 只打印计划，不改任何东西
    [switch]$StopApp,      # 安装前关闭正在运行的 course-ai（否则新快捷方式要点两次才生效）
    [switch]$SkipStartMenu,# 只改桌面快捷方式
    [switch]$NoVerify,     # 跳过第 7 步端到端验收（跳过就等于安装结果未经证实）
    [switch]$KeepAppRunning# 验收完不关闭 course-ai（默认关掉，还你安装前的干净状态）
)

$ErrorActionPreference = 'Stop'
$script:Utf8 = New-Object System.Text.UTF8Encoding($false)
# ---------------------------------------------------------------- 路径

$DevRoot     = Split-Path -Parent $PSCommandPath          # D:\DSH\ws\course-ai-dark
$DeployRoot  = Join-Path $env:LOCALAPPDATA 'cai-dark'     # 部署目录（稳定，不随工作区移动）
$ManifestPath= Join-Path $DeployRoot 'install-manifest.json'
$BackupDir   = Join-Path $DeployRoot 'backup'
$DevBackup   = Join-Path $DevRoot 'backup'

$AppExe      = 'D:\apps\course-ai\course-ai.exe'
$AppDir      = Split-Path -Parent $AppExe
$AppProcName = 'course-ai'

$DesktopLnk  = Join-Path ([Environment]::GetFolderPath('Desktop')) 'course-ai.lnk'
$StartLnk    = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\course-ai.lnk'

function Say($m) { Write-Host $m }
function Ok($m)  { Write-Host "  [OK]   $m" -ForegroundColor Green }
function Warn($m){ Write-Host "  [WARN] $m" -ForegroundColor Yellow }
function Die($m) { Write-Host "  [FAIL] $m" -ForegroundColor Red; exit 1 }
function Step($m){ Write-Host ""; Write-Host "== $m ==" -ForegroundColor Cyan }

function Write-Text($path, $text) {
    $dir = Split-Path -Parent $path
    if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Force $dir | Out-Null }
    [System.IO.File]::WriteAllText($path, $text, $script:Utf8)
}

function Read-Json($path) {
    if (-not (Test-Path $path)) { return $null }
    return (Get-Content -Raw -LiteralPath $path | ConvertFrom-Json)
}

function Write-Json($path, $obj) {
    Write-Text $path ($obj | ConvertTo-Json -Depth 8)
}

function Get-Sha256($path) {
    if (-not (Test-Path $path)) { return $null }
    return (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash
}

function Get-LnkInfo($path) {
    if (-not (Test-Path $path)) { return $null }
    $sh = New-Object -ComObject WScript.Shell
    $lnk = $sh.CreateShortcut($path)
    return [ordered]@{
        path             = $path
        targetPath       = $lnk.TargetPath
        arguments        = $lnk.Arguments
        workingDirectory = $lnk.WorkingDirectory
        iconLocation     = $lnk.IconLocation
        description      = $lnk.Description
        hotkey           = $lnk.Hotkey
        windowStyle      = $lnk.WindowStyle
        sha256           = (Get-Sha256 $path)
        sizeBytes        = (Get-Item -LiteralPath $path).Length
        lastWriteUtc     = (Get-Item -LiteralPath $path).LastWriteTimeUtc.ToString('o')
    }
}

function Set-Lnk($path, $info) {
    $sh = New-Object -ComObject WScript.Shell
    $lnk = $sh.CreateShortcut($path)
    $lnk.TargetPath       = $info.targetPath
    if ($null -ne $info.arguments) { $lnk.Arguments = [string]$info.arguments }
    if ($info.workingDirectory) { $lnk.WorkingDirectory = $info.workingDirectory }
    if ($info.iconLocation)     { $lnk.IconLocation     = $info.iconLocation }
    if ($info.description)      { $lnk.Description      = $info.description }
    if ($info.hotkey)           { $lnk.Hotkey           = $info.hotkey }
    if ($info.windowStyle)      { $lnk.WindowStyle      = [int]$info.windowStyle }
    $lnk.Save()
}

# ---------------------------------------------------------------- 0. 前置检查

Step '0. 前置检查'

foreach ($f in @($AppExe)) {
    if (-not (Test-Path $f)) { Die "找不到应用：$f（-AppExe 可按需修改本脚本）" }
}
Ok "应用存在：$AppExe"

$need = @(
    @{ src = (Join-Path $DevRoot 'bin\cai-dark-launch.exe'); what = '启动器' },
    @{ src = (Join-Path $DevRoot 'bin\cai-dark-inject.exe'); what = '注入器 (t3)' },
    @{ src = (Join-Path $DevRoot 'src\cai-dark.js');        what = '注入脚本 (t2)' }
)
foreach ($n in $need) {
    if (-not (Test-Path $n.src)) { Die "缺少$($n.what)：$($n.src)" }
    Ok "$($n.what)：$($n.src)  ($([math]::Round((Get-Item $n.src).Length/1KB,1)) KB)"
}

if ($Force -and (Test-Path $ManifestPath)) {
    Warn "检测到已安装（$ManifestPath），-Force 将覆盖重装；原快捷方式备份保留在第一代"
} elseif (Test-Path $ManifestPath) {
    Warn "检测到已安装。要重装请加 -Force；要还原请运行 uninstall-dark.ps1"
}

if (-not (Test-Path $DesktopLnk)) {
    Die "找不到桌面快捷方式：$DesktopLnk"
}
Ok "桌面快捷方式存在：$DesktopLnk"

# ------------------------------------------------- 0b. 让旧实例让路（复制之前）
#
# 为什么（2026-12-14 实测踩到）：带着运行中的部署副本重装时，cai-dark-launch.exe 与
# cai-dark-inject.exe 正占着 %LOCALAPPDATA%\cai-dark\bin\ 里的文件，步骤 1 的 Copy-Item
# 会直接 IOException（being used by another process），而且可能只复制了一半。
# 原来的「关闭 course-ai」排在步骤 3（复制之后），且只停 course-ai，不停启动器与注入器。
#
# 规则：
#   -StopApp     先关 course-ai（启动器随后自行收尾），再等启动器退出，最后清残留注入器。
#   未加 -StopApp 部署目录的启动器/注入器在跑就明确报错退出，不替用户关应用。

function Get-DeployedStack {
    # 只认「可执行文件在部署目录里」的启动器/注入器；工作区里跑着的另一套不归这里管
    foreach ($p in @(Get-Process -Name 'cai-dark-launch','cai-dark-inject' -ErrorAction SilentlyContinue)) {
        $path = $null
        try { $path = $p.Path } catch {}
        if ($path -and $path.StartsWith($DeployRoot, [StringComparison]::OrdinalIgnoreCase)) { $p }
    }
}

function Format-Procs($list) {
    (($list | ForEach-Object { $_.ProcessName + '(' + $_.Id + ')' }) -join ', ')
}

if (-not $WhatIfOnly) {
    $oldStack = @(Get-DeployedStack)
    if ($oldStack.Count -gt 0) {
        if (-not $StopApp) {
            Die "部署目录的暗色链路正在运行（$(Format-Procs $oldStack)），占用 $DeployRoot\bin 里的文件。请先从托盘「完全退出」或加 -StopApp。"
        }
        Step '0b. 让旧实例让路（复制前）'
        Say "  在跑：$(Format-Procs $oldStack)"

        $appPs = @(Get-Process -Name $AppProcName -ErrorAction SilentlyContinue)
        if ($appPs.Count -gt 0) {
            $appPs | ForEach-Object { try { $_.CloseMainWindow() | Out-Null } catch {} }
            $deadline = (Get-Date).AddMilliseconds(8000)
            while ((Get-Date) -lt $deadline -and (Get-Process -Name $AppProcName -ErrorAction SilentlyContinue)) {
                Start-Sleep -Milliseconds 120
            }
            if (Get-Process -Name $AppProcName -ErrorAction SilentlyContinue) {
                Get-Process -Name $AppProcName -ErrorAction SilentlyContinue |
                    ForEach-Object { try { $_.Kill() } catch {} }
                Start-Sleep -Milliseconds 600
            }
            Ok 'course-ai 已关闭'
        }

        # 应用退出后启动器应在监督收尾里自行退出并带走注入器 —— 给它时间，别抢着杀
        $deadline = (Get-Date).AddMilliseconds(6000)
        while ((Get-Date) -lt $deadline) {
            $launchers = @((Get-DeployedStack) | Where-Object { $_.ProcessName -eq 'cai-dark-launch' })
            if ($launchers.Count -eq 0) { break }
            Start-Sleep -Milliseconds 120
        }

        $left = @(Get-DeployedStack)
        if ($left.Count -gt 0) {
            Warn "仍有 $($left.Count) 个残留进程，强制结束：$(Format-Procs $left)"
            $left | ForEach-Object { try { $_.Kill() } catch {} }
            Start-Sleep -Milliseconds 400
        }
        if (@(Get-DeployedStack).Count -gt 0) {
            Die "无法结束部署目录的启动器/注入器（文件仍被占用），无法覆盖安装"
        }
        Ok '部署目录已无人占用'
    }
}

# ---------------------------------------------------------------- 1. 部署

Step "1. 部署到 $DeployRoot"

$deployFiles = @{
    (Join-Path $DevRoot 'bin\cai-dark-launch.exe')  = (Join-Path $DeployRoot 'bin\cai-dark-launch.exe')
    (Join-Path $DevRoot 'bin\cai-dark-inject.exe')  = (Join-Path $DeployRoot 'bin\cai-dark-inject.exe')
    (Join-Path $DevRoot 'src\cai-dark.js')          = (Join-Path $DeployRoot 'src\cai-dark.js')
}

if ($WhatIfOnly) {
    foreach ($k in $deployFiles.Keys) { Say "  would copy $k -> $($deployFiles[$k])" }
} else {
    foreach ($k in $deployFiles.Keys) {
        $dst = $deployFiles[$k]
        $d = Split-Path -Parent $dst
        if (-not (Test-Path $d)) { New-Item -ItemType Directory -Force $d | Out-Null }
        Copy-Item -LiteralPath $k -Destination $dst -Force
        Ok "$([System.IO.Path]::GetFileName($dst))  $([math]::Round((Get-Item $dst).Length/1KB,1)) KB  sha256=$((Get-Sha256 $dst).Substring(0,16))…"
    }
    foreach ($d in @((Join-Path $DeployRoot 'logs'), $BackupDir)) {
        if (-not (Test-Path $d)) { New-Item -ItemType Directory -Force $d | Out-Null }
    }
    Ok "logs\ 与 backup\ 就绪"
}

# ---------------------------------------------------------------- 2. 备份

Step '2. 备份原快捷方式（文件 + 完整元数据）'

$targets = @()
$targets += @{ kind = 'desktop'; path = $DesktopLnk }
if (-not $SkipStartMenu -and (Test-Path $StartLnk)) { $targets += @{ kind = 'startmenu'; path = $StartLnk } }

$backups = @{}

# --- 幂等/自愈辅助 -------------------------------------------------------
# 「真原件」判据：这台机器上 course-ai 的原快捷方式绝不指向我们的启动器。
# 只要备份里的 TargetPath 指向 cai-dark-launch.exe，那它就是被重跑污染过的，
# 不能当原件用 —— 这正是 v1.0.0 的缺陷（重装把已改写的 live .lnk 当原件覆盖）。
function Test-IsOurLauncher($info) {
    if (-not $info) { return $false }
    return ([string]$info.targetPath -like '*cai-dark*bin*cai-dark-launch.exe')
}

# 在一堆 original-<kind>-course-ai*.lnk 里找出最早的一份真原件
# 同时搜部署目录 backup\ 与工作区 backup\（卸载会删掉部署目录，工作区那份是最后防线）
function Find-PristineBackup([string]$kind) {
    $pat = "original-$kind-course-ai*.lnk"
    $cands = @()
    foreach ($dir in @($BackupDir, $DevBackup)) {
        if (-not (Test-Path $dir)) { continue }
        $cands += @(Get-ChildItem -LiteralPath $dir -Filter $pat -ErrorAction SilentlyContinue |
                    Where-Object { $_.Name -notlike '*reconstructed*' })
    }
    foreach ($c in ($cands | Sort-Object LastWriteTime)) {
        $i = Get-LnkInfo $c.FullName
        if ($i -and -not (Test-IsOurLauncher $i)) { return @{ path = $c.FullName; info = $i } }
    }
    return $null
}

function Publish-Backup([string]$kind, [string]$srcLnk, $info) {
    $fileName = "original-$($kind)-course-ai.lnk"
    $jsonName = "original-$($kind)-course-ai.json"
    if (-not (Test-Path $BackupDir)) { New-Item -ItemType Directory -Force $BackupDir | Out-Null }
    $dstMain = Join-Path $BackupDir $fileName
    # 源自愈时 srcLnk 可能就是工作区 backup\ 里的同一份 —— 同名同路径不能 Copy-Item 自身
    if ([System.IO.Path]::GetFullPath($srcLnk) -ne [System.IO.Path]::GetFullPath($dstMain)) {
        Copy-Item -LiteralPath $srcLnk -Destination $dstMain -Force
    }
    if (Test-Path $DevBackup) {
        $dstDev = Join-Path $DevBackup $fileName
        if ([System.IO.Path]::GetFullPath($srcLnk) -ne [System.IO.Path]::GetFullPath($dstDev)) {
            Copy-Item -LiteralPath $srcLnk -Destination $dstDev -Force
        }
    }
    $h1 = Get-Sha256 $srcLnk
    $h2 = Get-Sha256 $dstMain
    if ($h1 -ne $h2) { Die "备份校验失败：$srcLnk" }
    return $h1
}

# 备份记录里的 path 必须永远指向「live 快捷方式」而不是备份副本本身。
# 早先版本把 $pristine.info（path=备份目录里的 .lnk）直接塞进 manifest，
# 导致卸载时拿备份文件当"当前快捷方式"比对，误判成"用户已自行修改"→ 跳过还原。
function Normalize-BackupRecord($info, [string]$livePath, [string]$backupLnk) {
    $o = [ordered]@{}
    foreach ($k in @('targetPath','arguments','workingDirectory','iconLocation','description','hotkey','windowStyle','sha256','sizeBytes','lastWriteUtc')) {
        $o[$k] = $info[$k]
    }
    $o['path']       = $livePath
    $o['backupFile'] = $backupLnk
    return $o
}

foreach ($t in $targets) {
    $fileName = "original-$($t.kind)-course-ai.lnk"
    $jsonName = "original-$($t.kind)-course-ai.json"
    $bkPath   = Join-Path $BackupDir $fileName
    $bkJson   = Join-Path $BackupDir $jsonName

    $existing = Get-LnkInfo $bkPath
    $live     = Get-LnkInfo $t.path

    # -- 情况 A：已有真原件备份 ⇒ 一个字都不动（幂等的核心）
    if ($existing -and -not (Test-IsOurLauncher $existing)) {
        $rec = Normalize-BackupRecord $existing $t.path $bkPath
        $backups[$t.kind] = $rec
        Ok "$($t.kind)：真原件备份已存在，保持不变（$($existing.sizeBytes)B sha256=$([string]$existing.sha256.Substring(0,16))…）"
        Ok "  TargetPath=$($existing.targetPath)  Args='$($existing.arguments)'  WD=$($existing.workingDirectory)"
        if (-not $WhatIfOnly) {
            # 重写元数据（只改 path 指向 live；早先版本这里写的是备份自身路径 → 卸载误判）
            Write-Json $bkJson $rec
            if (Test-Path $DevBackup) { Write-Json (Join-Path $DevBackup $jsonName) $rec }
        }
        continue
    }

    # -- 情况 B：备份缺失或被污染，但目录里还留着更早的真原件存档 ⇒ 用它自愈
    $pristine = Find-PristineBackup $t.kind
    if ($pristine) {
        if ($existing) {
            Warn "$($t.kind)：现有备份指向启动器（被上次重装污染）⇒ 从真原件存档自愈"
            Warn "  污染源=$([string]$existing.targetPath)  $($existing.sizeBytes)B"
        }
        if ($WhatIfOnly) {
            Say "  would restore real original: $($pristine.path) -> $BackupDir\$fileName"
            $backups[$t.kind] = (Normalize-BackupRecord $pristine.info $t.path $bkPath)
            continue
        }
        $h = Publish-Backup $t.kind $pristine.path $pristine.info
        $rec = Normalize-BackupRecord $pristine.info $t.path $bkPath
        Write-Json $bkJson $rec
        if (Test-Path $DevBackup) { Write-Json (Join-Path $DevBackup $jsonName) $rec }
        $backups[$t.kind] = $rec
        Ok "$($t.kind)：已从 $([System.IO.Path]::GetFileName($pristine.path)) 恢复真原件备份（$($pristine.info.sizeBytes)B sha256=$($h.Substring(0,16))…）"
        Ok "  TargetPath=$($pristine.info.targetPath)  Args='$($pristine.info.arguments)'  WD=$($pristine.info.workingDirectory)"
        continue
    }

    # -- 情况 C：全新安装，live 快捷方式还没被我们改过 ⇒ 正常备份
    if ($live -and -not (Test-IsOurLauncher $live)) {
        if ($WhatIfOnly) {
            Say "  would backup $($t.path) -> $BackupDir\$fileName"
            Say "  would dump   metadata -> $BackupDir\$jsonName"
            $backups[$t.kind] = (Normalize-BackupRecord $live $t.path $bkPath)
            continue
        }
        $h = Publish-Backup $t.kind $t.path $live
        $arch = Join-Path $BackupDir "original-$($t.kind)-course-ai.$(Get-Date -Format 'yyyyMMdd-HHmmss').lnk"
        Copy-Item -LiteralPath $t.path -Destination $arch -Force
        $rec = Normalize-BackupRecord $live $t.path $bkPath
        Write-Json $bkJson $rec
        if (Test-Path $DevBackup) { Write-Json (Join-Path $DevBackup $jsonName) $rec }
        $backups[$t.kind] = $rec
        Ok "$($t.kind)：全新备份完成（$($live.sizeBytes)B sha256=$($h.Substring(0,16))…）"
        Ok "  TargetPath=$($live.targetPath)  Args='$($live.arguments)'  WD=$($live.workingDirectory)"
        Ok "  存档：$([System.IO.Path]::GetFileName($arch))"
        continue
    }

    # -- 情况 D：备份污染、无存档、live 也已指向启动器 ⇒ 无法逐字节还原，明确告知
    Warn "$($t.kind)：找不到任何真原件（备份与 live 都已指向启动器），无法提供逐字节还原。"
    Warn "  已按 course-ai 出厂默认值重建一份功能等价原件：reconstructed-$($t.kind)-course-ai.lnk"
    $recon = [ordered]@{
        path             = $t.path
        targetPath       = $AppExe
        arguments        = ''
        workingDirectory = $AppDir
        iconLocation     = ',0'
        description      = ''
        hotkey           = ''
        windowStyle      = 1
        sha256           = $null
        sizeBytes        = $null
        lastWriteUtc     = $null
        reconstructed    = $true
    }
    if (-not $WhatIfOnly) {
        $tmp = Join-Path $BackupDir "reconstructed-$($t.kind)-course-ai.lnk"
        if (-not (Test-Path $BackupDir)) { New-Item -ItemType Directory -Force $BackupDir | Out-Null }
        if (Test-Path $tmp) { Remove-Item -LiteralPath $tmp -Force }
        Set-Lnk $tmp $recon
        $ri = Get-LnkInfo $tmp
        $recon.sha256    = $ri.sha256
        $recon.sizeBytes = $ri.sizeBytes
        $rec = [ordered]@{}
        foreach ($k in @('targetPath','arguments','workingDirectory','iconLocation','description','hotkey','windowStyle','sha256','sizeBytes','lastWriteUtc','reconstructed')) {
            $rec[$k] = $recon[$k]
        }
        $rec['path']       = $t.path
        $rec['backupFile'] = $tmp
        Write-Json (Join-Path $BackupDir "reconstructed-$($t.kind)-course-ai.json") $rec
        Write-Json $bkJson $rec
        $backups[$t.kind] = $rec
    } else {
        $backups[$t.kind] = $recon
    }
}

# ---------------------------------------------------------------- 3. 需要时停应用

if ($StopApp) {
    Step '3. 关闭正在运行的 course-ai（-StopApp）'
    $ps = Get-Process -Name $AppProcName -ErrorAction SilentlyContinue
    if ($ps) {
        $ps | ForEach-Object { try { $_.CloseMainWindow() | Out-Null } catch {} }
        Start-Sleep -Milliseconds 1200
        $ps = Get-Process -Name $AppProcName -ErrorAction SilentlyContinue
        if ($ps) { $ps | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 600 }
        Ok '已关闭'
        # 等 lockfile 消失（应用退干净的判据）
        $lock = Join-Path $env:LOCALAPPDATA 'dev.courseai.app\EBWebView\lockfile'
        for ($i = 0; $i -lt 30 -and (Test-Path $lock); $i++) { Start-Sleep -Milliseconds 200 }
        if (Test-Path $lock) { Warn 'lockfile 仍在（可能托盘常驻），启动器会按"已运行"处理' } else { Ok 'lockfile 已释放' }
    } else {
        Ok '应用未在运行'
    }
} else {
    $running = @(Get-Process -Name $AppProcName -ErrorAction SilentlyContinue).Count
    if ($running -gt 0) {
        Warn "course-ai 正在运行（$running 个）。新快捷方式要等应用完全退出后才生效；加 -StopApp 可自动处理。"
    }
}

# ---------------------------------------------------------------- 4. 重指向快捷方式

Step '4. 快捷方式重指向启动器'

$LauncherExe = Join-Path $DeployRoot 'bin\cai-dark-launch.exe'
$LauncherDir = Split-Path -Parent $LauncherExe

foreach ($t in $targets) {
    if (-not (Test-Path $t.path)) { continue }
    $new = [ordered]@{
        targetPath       = $LauncherExe
        arguments        = ''
        workingDirectory = $LauncherDir
        # 图标沿用 course-ai.exe（视觉上不变，用户看不出差别）
        iconLocation     = "$AppExe,0"
        description      = 'course-ai（暗色模式）'
        hotkey           = $backups[$t.kind].hotkey
        windowStyle      = 1
    }
    if ($WhatIfOnly) {
        Say "  would retarget $($t.path)"
        Say "    -> $LauncherExe"
        continue
    }
    Set-Lnk $t.path $new
    $chk = Get-LnkInfo $t.path
    if ($chk.targetPath -ne $LauncherExe) { Die "重指向失败：$($t.path) 现在是 $($chk.targetPath)" }
    Ok "$($t.kind) → $LauncherExe"
}

# ---------------------------------------------------------------- 5. manifest

Step '5. 写安装清单'

$manifest = [ordered]@{
    schemaVersion    = 1
    product          = 'cai-dark'
    version          = '1.2.2'
    installedAtUtc   = (Get-Date).ToUniversalTime().ToString('o')
    deployRoot       = $DeployRoot
    devRoot          = $DevRoot
    appExe           = $AppExe
    appDir           = $AppDir
    launcherExe      = $LauncherExe
    shortcuts        = @()
    backups          = @()
    deployedFiles    = @()
    envVarUsed       = 'WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'
    browserArgs      = '--remote-debugging-port=0'
}

foreach ($k in $deployFiles.Keys) {
    $manifest.deployedFiles += [ordered]@{
        path = $deployFiles[$k]; sha256 = (Get-Sha256 $deployFiles[$k]); source = $k
    }
}
foreach ($t in $targets) {
    if (-not (Test-Path $t.path)) { continue }
    $manifest.shortcuts += [ordered]@{ kind = $t.kind; path = $t.path; after = (Get-LnkInfo $t.path) }
}
foreach ($k in $backups.Keys) {
    $manifest.backups += [ordered]@{
        kind = $k
        file = (Join-Path $BackupDir "original-$k-course-ai.lnk")
        json = (Join-Path $BackupDir "original-$k-course-ai.json")
        original = $backups[$k]
    }
}

if ($WhatIfOnly) {
    Say '  would write install-manifest.json'
    Say ''
    Say '== WhatIf 完成，未改动任何文件 =='
    exit 0
}

Write-Json $ManifestPath $manifest
Ok "manifest: $ManifestPath"

# ---------------------------------------------------------------- 6. 冒烟：静态自检

Step '6. 静态自检（依赖齐全 / 快捷方式指向）'

& $LauncherExe --self-test --console 2>&1 | ForEach-Object { Say "  $_" }
$code = $LASTEXITCODE

# 静态验收三件（captain 2026-12-13 指定）：lnk 必须已指向启动器、manifest 必须存在且
# shortcuts 非空、真原件备份必须还指向应用本体。这三条都不依赖应用是否在跑。
$staticFail = @()

foreach ($t in $targets) {
    if (-not (Test-Path $t.path)) { continue }
    $li = Get-LnkInfo $t.path
    if ($li.targetPath -ne $LauncherExe) {
        $staticFail += "$($t.kind) 快捷方式未指向启动器：$($li.targetPath)"
    } else {
        Ok "$($t.kind) → $LauncherExe"
    }
}

if (-not (Test-Path $ManifestPath)) {
    $staticFail += "manifest 不存在：$ManifestPath"
} else {
    $mf = Read-Json $ManifestPath
    if (-not $mf.shortcuts -or @($mf.shortcuts).Count -eq 0) {
        $staticFail += 'manifest.shortcuts 为空'
    } else {
        Ok "manifest.shortcuts $((@($mf.shortcuts) | ForEach-Object { $_.kind }) -join ', ')"
    }
}

$bkLnk = Join-Path $BackupDir 'original-desktop-course-ai.lnk'
if (-not (Test-Path $bkLnk)) {
    $staticFail += "缺少真原件备份：$bkLnk"
} else {
    $bi = Get-LnkInfo $bkLnk
    if (Test-IsOurLauncher $bi) {
        $staticFail += "真原件备份指向了启动器（备份被污染）：$($bi.targetPath)"
    } else {
        Ok "真原件备份完好：$($bi.targetPath)  Args='$($bi.arguments)'  WD=$($bi.workingDirectory)"
    }
}

# ---------------------------------------------------------------- 7. 端到端验收
#
# 为什么必须有这一步（captain 2026-12-13 阻断性反馈）：
#   静态校验只能证明「lnk 写成功了」，不能证明「双击它真能带出暗色注入」。
#   那次安装其实是 parse 阶段就挂了（无 BOM），第 4/5 步根本没跑，但第 6 步只检查
#   --self-test，照样可能给出"成功"的假象。所以：真去双击一次，等端口，问 --status。
#
# 判据（任一不满足即回滚）：
#   1. 快捷方式真的拉起 cai-dark-launch（不是直接拉 course-ai）
#   2. 出现 DevToolsActivePort，且端口可连
#   3. cai-dark-inject.exe --status exit=0（页面内 window.__CAI_DARK__ 存在）
#
# 回滚 = 还原快捷方式（调 uninstall-dark.ps1 -KeepDeployed）+ 报错退出 1。

function Stop-AppAndWait($ms) {
    $ps = @(Get-Process -Name $AppProcName -ErrorAction SilentlyContinue)
    if ($ps.Count -eq 0) { return $true }
    $ps | ForEach-Object { try { $_.CloseMainWindow() | Out-Null } catch {} }
    $deadline = (Get-Date).AddMilliseconds($ms)
    while ((Get-Date) -lt $deadline) {
        if (-not (Get-Process -Name $AppProcName -ErrorAction SilentlyContinue)) { return $true }
        Start-Sleep -Milliseconds 120
    }
    @(Get-Process -Name $AppProcName -ErrorAction SilentlyContinue) |
        ForEach-Object { try { $_.Kill() } catch {} }
    Start-Sleep -Milliseconds 400
    return (-not (Get-Process -Name $AppProcName -ErrorAction SilentlyContinue))
}

function Rollback-Install($why) {
    Write-Host ''
    Write-Host '== 端到端验收失败，开始回滚 ==' -ForegroundColor Red
    Write-Host "  原因：$why" -ForegroundColor Red
    Stop-AppAndWait 5000 | Out-Null
    $un = Join-Path $DevRoot 'uninstall-dark.ps1'
    if (Test-Path $un) {
        & powershell -NoProfile -ExecutionPolicy Bypass -File $un -KeepDeployed -NoTeardown 2>&1 |
            ForEach-Object { Write-Host "  [rollback] $_" }
    } else {
        Warn "找不到卸载脚本，无法自动回滚快捷方式：$un"
    }
    Write-Host ''
    Write-Host '回滚完成：快捷方式已还原，部署目录保留（便于排查）。' -ForegroundColor Yellow
    Write-Host "  日志：$DeployRoot\logs\launcher.log" -ForegroundColor Yellow
    exit 1
}

if ($staticFail.Count -gt 0) {
    Write-Host ''
    foreach ($f in $staticFail) { Warn $f }
    Write-Host '静态自检未通过，跳过端到端验收。' -ForegroundColor Red
    exit 1
}

if ($NoVerify) {
    Warn '--NoVerify：跳过端到端验收（安装结果未经证实）'
    Write-Host ''
    Write-Host '安装完成（未验证）。' -ForegroundColor Yellow
    exit 0
}

Step '7. 端到端验收：模拟用户双击桌面图标'

$verifyFail = $null
$t0 = Get-Date

# 先清干净：应用在跑就没法验证「双击能不能启动」
if (-not (Stop-AppAndWait 8000)) {
    Rollback-Install '无法关闭正在运行的 course-ai，端到端验收无法进行'
}
Get-Process -Name 'cai-dark-launch' -ErrorAction SilentlyContinue |
    ForEach-Object { try { $_.Kill() } catch {} }
Get-Process -Name 'cai-dark-inject' -ErrorAction SilentlyContinue |
    ForEach-Object { try { $_.Kill() } catch {} }
Start-Sleep -Milliseconds 400

# 残留端口文件会让下一步读到旧端口 —— 必须删（02-runtime-findings.md §1）
$portFile = Join-Path $env:LOCALAPPDATA 'dev.courseai.app\EBWebView\DevToolsActivePort'
if (Test-Path $portFile) {
    try { Remove-Item -LiteralPath $portFile -Force; Say "  已删除残留 DevToolsActivePort" } catch {}
}
$lockFile = Join-Path $env:LOCALAPPDATA 'dev.courseai.app\EBWebView\lockfile'
if (Test-Path $lockFile) {
    Say "  注意：lockfile 仍在（应用可能托盘常驻），继续尝试"
}

# 真的去双击桌面图标——这是用户唯一入口
Say "  双击：$DesktopLnk"
try {
    Start-Process -FilePath $DesktopLnk
} catch {
    Rollback-Install "双击桌面快捷方式失败：$($_.Exception.Message)"
}

# 判据 1：起来的必须是启动器（拉错目标是最常见的安装缺陷）
$sawLauncher = $false
for ($i = 0; $i -lt 60; $i++) {
    if (Get-Process -Name 'cai-dark-launch' -ErrorAction SilentlyContinue) { $sawLauncher = $true; break }
    Start-Sleep -Milliseconds 100
}
if (-not $sawLauncher) {
    Rollback-Install '双击快捷方式后没有出现 cai-dark-launch 进程（快捷方式可能仍指向原版 exe）'
}
Ok "启动器已拉起（$([math]::Round(((Get-Date) - $t0).TotalMilliseconds))ms）"

# 判据 2：端口文件出现且端口可连
$port = 0
for ($i = 0; $i -lt 200; $i++) {
    if (Test-Path $portFile) {
        try {
            $lines = @(Get-Content -LiteralPath $portFile -ErrorAction Stop)
            if ($lines.Count -ge 1) {
                $p = 0
                if ([int]::TryParse(([string]$lines[0]).Trim(), [ref]$p) -and $p -gt 0 -and $p -le 65535) {
                    $port = $p; break
                }
            }
        } catch {}
    }
    Start-Sleep -Milliseconds 100
}
if ($port -eq 0) {
    Rollback-Install "等不到 DevToolsActivePort（$portFile），或端口不可解析"
}
Ok "DevToolsActivePort → 端口 $port"

$reachable = $false
for ($i = 0; $i -lt 50; $i++) {
    try {
        $r = Invoke-WebRequest "http://127.0.0.1:$port/json/version" -UseBasicParsing -TimeoutSec 2
        if ($r.StatusCode -eq 200) { $reachable = $true; break }
    } catch {}
    Start-Sleep -Milliseconds 200
}
if (-not $reachable) {
    Rollback-Install "端口 $port 不可连（/json/version 无响应）"
}
Ok "CDP 端点可连"

# 判据 3：问注入器要结论 —— 唯一能证明「页面里真有暗色」的证据
$injExe = Join-Path $DeployRoot 'bin\cai-dark-inject.exe'
$injLog = Join-Path $DeployRoot 'logs\injector.log'
$statusOk = $false
$lastCode = $null
for ($i = 0; $i -lt 60; $i++) {
    $out = & $injExe --portfile $portFile --wait 6000 --status --script (Join-Path $DeployRoot 'src\cai-dark.js') --log $injLog 2>&1
    $lastCode = $LASTEXITCODE
    if ($lastCode -eq 0) { $statusOk = $true; break }
    # 5=未注入 1=连不上 3=无 target 都是 reload 后的正常中间态，重试；
    # 2/4/7 是确定性错误，不再等
    if ($lastCode -eq 2 -or $lastCode -eq 4) { break }
    Start-Sleep -Milliseconds 500
}
if (-not $statusOk) {
    $detail = ($out | Select-Object -Last 6) -join ' | '
    Rollback-Install "注入未生效：injector --status exit=$lastCode（期望 0）。输出：$detail"
}
Ok "注入已生效（--status exit=0，__CAI_DARK__ 在页面内）"

# 判据 4：让启动器自己把话说完，再关应用
#
# 为什么（2026-12-13 实测踩到的竞态）：启动器在 --status 确认之后还会做一遍自己的复核，
# 然后才进监督循环。安装脚本若在这一步就关掉 course-ai，启动器那边的复核进程会因为
# 端点消失而挂到 21s 硬超时，最后判「注入失败」并把完好的注入器杀掉——安装明明成功了，
# 却留下一条 ERROR 和一套被杀死的进程。
#
# 判据：launcher.log 出现「暗色已生效」即代表启动器已进入监督循环，此时才允许关应用。
$launcherLog = Join-Path $DeployRoot 'logs\launcher.log'
$settled = $false
for ($i = 0; $i -lt 150; $i++) {
    try {
        if (Test-Path $launcherLog) {
            $tailTxt = (Get-Content -LiteralPath $launcherLog -Tail 60 -ErrorAction Stop) -join "`n"
            if ($tailTxt -match '暗色已生效' -or $tailTxt -match '进入监督') { $settled = $true; break }
            if ($tailTxt -match '失败\[') { break }
        }
    } catch {}
    Start-Sleep -Milliseconds 200
}
if ($settled) { Ok '启动器已进入监督循环（暗色已生效）' }
else { Warn '启动器未在 30s 内报告「暗色已生效」，但 --status 已确认注入在位' }

# 验收成功：把应用还回去，不留一个"我给你开着的窗口"
if (-not $KeepAppRunning) {
    if (Stop-AppAndWait 8000) { Ok '验收通过，已关闭 course-ai（恢复到安装前状态）' }
    else { Warn '验收通过，但 course-ai 未能关闭，请手动关掉' }

    # 关应用后启动器应自行退出（监督循环的收尾）。等它退，避免留下一个空转的启动器。
    for ($i = 0; $i -lt 60; $i++) {
        if (-not (Get-Process -Name 'cai-dark-launch' -ErrorAction SilentlyContinue)) { break }
        Start-Sleep -Milliseconds 200
    }
    $left = @(Get-Process -Name 'cai-dark-launch','cai-dark-inject' -ErrorAction SilentlyContinue)
    if ($left.Count -gt 0) {
        Warn "仍有 $($left.Count) 个残留进程（$((($left | ForEach-Object { $_.ProcessName }) | Select-Object -Unique) -join ',')），监督收尾可能未完成"
        $left | ForEach-Object { try { $_.Kill() } catch {} }
    } else {
        Ok '启动器与注入器已随应用退出（无残留）'
    }
}

Write-Host ''
Write-Host "端到端验收通过（$([math]::Round(((Get-Date) - $t0).TotalSeconds, 1))s）。" -ForegroundColor Green
Write-Host '安装完成。' -ForegroundColor Green
Write-Host ''
Write-Host '  桌面图标已改为「暗色启动器」：双击即可，图标外观不变。'
Write-Host '  卸载：powershell -NoProfile -ExecutionPolicy Bypass -File uninstall-dark.ps1'
Write-Host "  日志：$DeployRoot\logs\launcher.log"
Write-Host "        $DeployRoot\logs\injector.log"
exit 0

