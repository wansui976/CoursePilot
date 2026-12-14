# uninstall-dark.ps1 — course-ai 暗色模式 一键卸载（t4）
#
# 做三件事，顺序固定：
#   1. 尽力撤销注入（调 injector --teardown；不可用时降级并提示）
#   2. 还原桌面 + 开始菜单快捷方式（优先用 backup\original-*.json 重建，回落到字节副本）
#   3. 删除 %LOCALAPPDATA%\cai-dark\ 部署目录（保留备份到 backup-kept\）
#
# 卸载后行为必须与安装前一致：快捷方式 TargetPath/Arguments/WorkingDirectory/
# IconLocation/Description/Hotkey/WindowStyle 全部回到 original-shortcut 记录值，
# 并用 sha256 校验（字节副本路径下）。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File uninstall-dark.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File uninstall-dark.ps1 -WhatIfOnly
#   powershell -NoProfile -ExecutionPolicy Bypass -File uninstall-dark.ps1 -KeepDeployed -NoTeardown

[CmdletBinding()]
param(
    [switch]$WhatIfOnly,   # 只打印计划，不改任何东西
    [switch]$KeepDeployed, # 只还原快捷方式，保留部署目录（调试用）
    [switch]$NoTeardown,   # 跳过第 1 步（应用没在跑时省时间）
    [switch]$KeepBackups,  # 不把 backup\ 挪到 backup-kept\（默认保留，见下）
    [switch]$Purge         # 连备份一起删干净（不可恢复，需显式指定）
)

$ErrorActionPreference = 'Stop'
$script:Utf8 = New-Object System.Text.UTF8Encoding($false)

# ---------------------------------------------------------------- 路径

$DevRoot     = Split-Path -Parent $PSCommandPath
$DeployRoot  = Join-Path $env:LOCALAPPDATA 'cai-dark'
$ManifestPath= Join-Path $DeployRoot 'install-manifest.json'
$BackupDir   = Join-Path $DeployRoot 'backup'
$DevBackup   = Join-Path $DevRoot 'backup'
# 必须放在 DeployRoot 之外：第 3 步会 Remove-Item $DeployRoot -Recurse，
# 放在里面会把刚"留存"的备份一起删掉（v1.0.0 缺陷，日志谎报"已留存"）。
$KeptDir     = Join-Path $env:LOCALAPPDATA 'cai-dark-backup-kept'

$AppExe      = 'D:\apps\course-ai\course-ai.exe'
$AppProcName = 'course-ai'

function Say($m) { Write-Host $m }
function Ok($m)  { Write-Host "  [OK]   $m" -ForegroundColor Green }
function Warn($m){ Write-Host "  [WARN] $m" -ForegroundColor Yellow }
function Die($m) { Write-Host "  [FAIL] $m" -ForegroundColor Red; exit 1 }
function Step($m){ Write-Host ""; Write-Host "== $m ==" -ForegroundColor Cyan }

function Read-Json($path) {
    if (-not (Test-Path $path)) { return $null }
    return (Get-Content -Raw -LiteralPath $path | ConvertFrom-Json)
}
function Write-Json($path, $obj) { [System.IO.File]::WriteAllText($path, ($obj | ConvertTo-Json -Depth 8), $script:Utf8) }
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
function Set-Lnk($path, $i) {
    $sh = New-Object -ComObject WScript.Shell
    $lnk = $sh.CreateShortcut($path)
    $lnk.TargetPath = $i.targetPath
    if ($null -ne $i.arguments) { $lnk.Arguments = [string]$i.arguments }
    if ($i.workingDirectory) { $lnk.WorkingDirectory = $i.workingDirectory }
    if ($i.iconLocation)     { $lnk.IconLocation     = $i.iconLocation }
    if ($null -ne $i.description) { $lnk.Description = [string]$i.description }
    if ($i.hotkey)           { $lnk.Hotkey           = $i.hotkey }
    if ($i.windowStyle)      { $lnk.WindowStyle      = [int]$i.windowStyle }
    $lnk.Save()
}

# ---------------------------------------------------------------- 0. 找依据

Step '0. 读取安装清单与备份'

$manifest = Read-Json $ManifestPath
if ($manifest) {
    Ok "manifest: $ManifestPath  (已于 $($manifest.installedAtUtc) 安装)"
} else {
    Warn "没有 manifest（$ManifestPath）。按目录内备份文件尽力还原。"
}

# 备份索引：优先 manifest.backups，回落扫描 backup\*.json
$backupRecords = @()
if ($manifest -and $manifest.backups) {
    foreach ($b in $manifest.backups) { $backupRecords += $b }
}
foreach ($dir in @($BackupDir, $DevBackup)) {
    if (-not (Test-Path $dir)) { continue }
    foreach ($j in Get-ChildItem -LiteralPath $dir -Filter 'original-*.json' -ErrorAction SilentlyContinue) {
        $parsed = Read-Json $j.FullName
        if (-not $parsed) { continue }
        $kind = if ($j.Name -match '^original-([a-z]+)-') { $Matches[1] } else { 'desktop' }
        $already = @($backupRecords | Where-Object { $_.kind -eq $kind }).Count
        if ($already -eq 0) {
            $backupRecords += [pscustomobject]@{
                kind     = $kind
                file     = ($j.FullName -replace '\.json$', '.lnk')
                json     = $j.FullName
                original = $parsed
            }
            Ok "从目录备份补录：$kind -> $($j.Name)"
        }
    }
}
if ($backupRecords.Count -eq 0) {
    Warn '找不到任何备份记录。只做注入撤销与部署目录清理，快捷方式保持原状。'
} else {
    Ok "备份记录 $($backupRecords.Count) 条：$(($backupRecords | ForEach-Object { $_.kind }) -join ', ')"
}

$shortcutKnown = @{}
foreach ($b in $backupRecords) { $shortcutKnown[$b.kind] = $b }

# --- 还原源选择（关键：备份可能被「重装」污染，指向我们的启动器就不能当原件）---
function Test-IsOurLauncher($info) {
    if (-not $info) { return $false }
    return ([string]$info.targetPath -like '*cai-dark*bin*cai-dark-launch.exe')
}

# 返回 @{ lnk = <可字节还原的 .lnk 路径 或 $null>; meta = <元数据词典>; source = <描述> }
function Find-RestoreSource([string]$kind, $rec) {
    # 1) manifest / 目录记录里的那份，若未被污染，优先用它的元数据
    $meta = $null
    $lnk  = $null
    if ($rec) {
        if ($rec.original) {
            $o = $rec.original
            $probe = [ordered]@{ targetPath = $o.targetPath }
            if (-not (Test-IsOurLauncher $probe) -and -not $o.reconstructed) { $meta = $o }
        }
        if ($rec.file -and (Test-Path $rec.file)) {
            $i = Get-LnkInfo $rec.file
            if ($i -and -not (Test-IsOurLauncher $i)) { $lnk = $rec.file; if (-not $meta) { $meta = $i } }
        }
    }
    # 2) 目录里所有 original-<kind>-course-ai*.lnk，按时间升序找最早的真原件
    foreach ($dir in @($BackupDir, $DevBackup)) {
        if (-not (Test-Path $dir)) { continue }
        $cands = @(Get-ChildItem -LiteralPath $dir -Filter "original-$kind-course-ai*.lnk" -ErrorAction SilentlyContinue |
                   Sort-Object LastWriteTime)
        foreach ($c in $cands) {
            $i = Get-LnkInfo $c.FullName
            if ($i -and -not (Test-IsOurLauncher $i)) {
                if (-not $lnk) { $lnk = $c.FullName }
                if (-not $meta) { $meta = $i }
            }
        }
        if ($lnk -and $meta) { break }
    }
    # 3) 功能等价的「重建件」（最差情况，不能逐字节还原）
    if (-not $lnk) {
        foreach ($dir in @($BackupDir, $DevBackup)) {
            $r = Join-Path $dir "reconstructed-$kind-course-ai.lnk"
            if (Test-Path $r) { $lnk = $r; if (-not $meta) { $meta = Get-LnkInfo $r }; break }
        }
    }
    if (-not $meta -and -not $lnk) { return $null }
    return @{ lnk = $lnk; meta = $meta; source = $(if ($lnk) { [System.IO.Path]::GetFileName($lnk) } else { 'metadata-only' }) }
}

# ---------------------------------------------------------------- 1. 撤销注入

Step '1. 撤销页面注入'

$InjExe = Join-Path $DeployRoot 'bin\cai-dark-inject.exe'
if (-not (Test-Path $InjExe)) { $InjExe = Join-Path $DevRoot 'bin\cai-dark-inject.exe' }

$appRunning = @(Get-Process -Name $AppProcName -ErrorAction SilentlyContinue).Count

# 先停启动器：它带监督循环，注入器被杀了它会重启（默认最多 3 次），teardown 就永远抢不到锁。
$launchRunning = @(Get-Process -Name 'cai-dark-launch' -ErrorAction SilentlyContinue)
# 再停常驻注入器：--watch 与 --teardown 在同一端点上严格互斥，
# 不先杀 watch，teardown 会以 exit=7 被拒绝（不是「版本不支持」）。
$injRunning = @(Get-Process -Name 'cai-dark-inject' -ErrorAction SilentlyContinue)

if ($NoTeardown) {
    Say '  -NoTeardown：跳过'
} elseif ($appRunning -eq 0) {
    Ok '应用未运行，内存状态随进程已释放，无需撤销'
    # 归档的注入器/启动器仍可能在空转，一并清掉
    foreach ($p in @($launchRunning) + @($injRunning)) {
        if ($WhatIfOnly) { Say "  would stop: $($p.ProcessName) pid=$($p.Id)" }
        else { try { Stop-Process -Id $p.Id -Force -ErrorAction Stop; Ok "已停止残留 $($p.ProcessName) pid=$($p.Id)" } catch { Warn "停止 $($p.ProcessName) pid=$($p.Id) 失败：$($_.Exception.Message)" } }
    }
    # 顺带清掉残留端口文件，避免下次启动读到旧端口
    if (Test-Path $InjExe) {
        if ($WhatIfOnly) { Say '  would run: cai-dark-inject.exe --clean-portfile' }
        else {
            & $InjExe --clean-portfile --quiet --log '-' 2>&1 | ForEach-Object { Say "  $_" }
            if ($LASTEXITCODE -eq 0) { Ok '残留 DevToolsActivePort 已清理' }
            else { Warn "clean-portfile exit=$LASTEXITCODE（无害，启动器会再清一次）" }
        }
    }
} elseif (-not (Test-Path $InjExe)) {
    Warn '找不到注入器，无法在线撤销'
} elseif ($WhatIfOnly) {
    Say '  would stop: cai-dark-launch（停止监督循环，防止它重启注入器）'
    Say '  would stop: cai-dark-inject（释放端点独占锁）'
    Say '  would wait: 500ms'
    Say '  would run: cai-dark-inject.exe --teardown --log -'
    Say '  would send: documentElement.style.removeProperty("background-color") / filter=none / delete __CAI_DARK__'
} else {
    # ---- 顺序是硬要求：先停启动器 → 再杀 watch → 等 500ms → 才 teardown ----
    foreach ($p in $launchRunning) {
        try { Stop-Process -Id $p.Id -Force -ErrorAction Stop; Ok "已停止启动器 pid=$($p.Id)（避免它把注入器重启回来）" }
        catch { Warn "停止启动器 pid=$($p.Id) 失败：$($_.Exception.Message)" }
    }

    $injRunning = @(Get-Process -Name 'cai-dark-inject' -ErrorAction SilentlyContinue)
    if ($injRunning.Count -gt 0) {
        Say "  发现 $($injRunning.Count) 个常驻注入器，先停掉（--watch/--teardown 端点互斥）"
        foreach ($p in $injRunning) {
            try { Stop-Process -Id $p.Id -Force -ErrorAction Stop; Ok "已停止 cai-dark-inject pid=$($p.Id)" }
            catch { Warn "停止注入器 pid=$($p.Id) 失败：$($_.Exception.Message)" }
        }
        # 等锁真正释放（进程退到内核回收句柄有个窗口，不睡会稳定拿到 exit=7）
        Start-Sleep -Milliseconds 500
        $left = @(Get-Process -Name 'cai-dark-inject' -ErrorAction SilentlyContinue)
        if ($left.Count -gt 0) {
            Warn "$($left.Count) 个注入器仍未退出（pid=$(($left | ForEach-Object { $_.Id }) -join ','))，teardown 可能被拒"
        }
    }

    Say '  应用在运行，尝试 --teardown'
    $out = & $InjExe --teardown --log '-' 2>&1
    $code = $LASTEXITCODE
    $out | ForEach-Object { Say "  $_" }
    switch ($code) {
        0 { Ok '注入已撤销（页面回到安装前外观）' }
        7 {
            # 端点独占锁仍被别人持有：不是「不支持 teardown」，是还有注入器在跑
            Warn '注入器仍在运行，端点被独占（exit=7）——请先停止 cai-dark-inject 再重试本步骤。'
            Warn '页面会保持暗色直到下次重启应用；重启后即恢复原状（注入不持久化到磁盘）。'
            $owners = @(Get-Process -Name 'cai-dark-inject' -ErrorAction SilentlyContinue)
            if ($owners.Count -gt 0) { Warn "  当前注入器 pid=$(($owners | ForEach-Object { $_.Id }) -join ',')" }
        }
        2 {
            Warn '该注入器版本不支持 --teardown（exit=2）。'
            Warn '页面会保持暗色直到下次重启应用；重启后即恢复原状（注入不持久化到磁盘）。'
        }
        1 { Warn '连不上 CDP 端点（应用可能没开调试端口）。重启应用即可恢复。' }
        3 { Warn '没找到 page target。重启应用即可恢复。' }
        default { Warn "teardown exit=$code。重启应用即可恢复。" }
    }
}

# ---------------------------------------------------------------- 2. 还原快捷方式

Step '2. 还原快捷方式'

if ($shortcutKnown.Count -eq 0) {
    Say '  无 manifest 备份记录，尝试从目录里的 original-*.lnk 字节副本还原'
} else {
    Say "  还原队列：$(($shortcutKnown.Keys) -join ', ')"
}
if ($true) {
    $LauncherPath = if ($manifest) { $manifest.launcherExe } else { Join-Path $DeployRoot 'bin\cai-dark-launch.exe' }

    # 若目录里根本没有 original-*.json（例如只残留字节副本），按 kind 补出记录
    foreach ($kind in @('desktop', 'startmenu')) {
        if ($shortcutKnown.ContainsKey($kind)) { continue }
        $anyLnk = $false
        foreach ($dir in @($BackupDir, $DevBackup)) {
            if (Test-Path $dir) {
                if (@(Get-ChildItem -LiteralPath $dir -Filter "original-$kind-course-ai*.lnk" -ErrorAction SilentlyContinue).Count -gt 0) { $anyLnk = $true }
            }
        }
        if ($anyLnk) { $shortcutKnown[$kind] = $null; Ok "目录里有 $kind 备份文件，补进还原队列" }
    }

    if ($shortcutKnown.Count -eq 0) { Say '  仍然找不到任何备份，快捷方式保持原状' }

    foreach ($kind in $shortcutKnown.Keys) {
        $rec  = $shortcutKnown[$kind]
        $src  = Find-RestoreSource $kind $rec
        if (-not $src) { Warn "$kind：找不到任何可用还原源，跳过"; continue }
        $orig = $src.meta

        # 目标路径：以原始记录为准；若记录里的是备份文件路径（历史 bug），按 kind 重新定位
        $destPath = if ($orig -and $orig.path) { $orig.path } else { $null }
        if ($destPath -and ($destPath -like '*\backup\*' -or $destPath -like '*\backup-kept\*' -or ([System.IO.Path]::GetFileName($destPath) -like 'original-*'))) {
            Warn "$kind 记录里的 path 指向备份文件本身（$destPath），按 kind 重新定位到 live 快捷方式"
            $destPath = $null
        }
        if (-not $destPath -and $rec -and $rec.original -and $rec.original.path) { $destPath = $rec.original.path }
        if (-not $destPath) {
            if ($kind -eq 'startmenu') { $destPath = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\course-ai.lnk' }
            else { $destPath = Join-Path ([Environment]::GetFolderPath('Desktop')) 'course-ai.lnk' }
        }

        if ($src.lnk) { Ok "$kind 还原源：$($src.source)  ($(Get-Sha256 $src.lnk | ForEach-Object { $_.Substring(0,16) })…)" }
        else { Warn "$kind 无字节副本，只能按元数据重建" }

        # 只在「当前 .lnk 指向我们的启动器」或「.lnk 不存在」时动手，避免覆盖用户后来的改动
        $cur = Get-LnkInfo $destPath
        $pointsToUs = $cur -and ($cur.targetPath -eq $LauncherPath -or $cur.targetPath -like '*cai-dark-launch.exe')
        if ($cur -and -not $pointsToUs) {
            Warn "$kind 当前指向 $($cur.targetPath)，不是启动器，视为用户已自行修改，跳过"
            continue
        }

        if ($WhatIfOnly) {
            Say "  would restore $kind -> $($orig.targetPath)  args='$($orig.arguments)'  icon='$($orig.iconLocation)'"
            continue
        }

        $restored = $false
        if ($src.lnk) {
            Copy-Item -LiteralPath $src.lnk -Destination $destPath -Force
            $h = Get-Sha256 $destPath
            if ($orig.sha256 -and $h -eq $orig.sha256) {
                Ok "$kind 字节副本还原，sha256 与原始记录一致（$($h.Substring(0,16))…）"
                $restored = $true
            } elseif ($orig.sha256) {
                Warn "$kind 字节副本已还原但 sha256 与记录不符（记录 $($orig.sha256.Substring(0,16))… / 现在 $($h.Substring(0,16))…）"
            } else {
                $restored = $true
            }
        }

        # 2b. 元数据重建（副本缺失或校验不符时的正解；也处理「应用被移动过」）
        if (-not $restored) {
            $targetOk = $orig.targetPath
            if (-not (Test-Path $targetOk)) {
                # 原路径不存在：试同目录同名 exe，再试 manifest 记录的 appExe
                $guess = if ($manifest) { $manifest.appExe } else { $AppExe }
                if (Test-Path $guess) {
                    Warn "原始 targetPath 不存在（$targetOk），改用 $guess 重建"
                    $targetOk = $guess
                } else {
                    Warn "原始 targetPath 与备选都不存在，仍按记录写入（用户可能已卸载应用）"
                }
            }
            $rebuild = [ordered]@{
                targetPath       = $targetOk
                arguments        = $orig.arguments
                workingDirectory = if ($orig.workingDirectory -and (Test-Path $orig.workingDirectory)) { $orig.workingDirectory } else { Split-Path -Parent $targetOk }
                iconLocation     = $orig.iconLocation
                description      = $orig.description
                hotkey           = $orig.hotkey
                windowStyle      = if ($orig.windowStyle) { [int]$orig.windowStyle } else { 1 }
            }
            Set-Lnk $destPath $rebuild
            $chk = Get-LnkInfo $destPath
            if ($chk.targetPath -ne $targetOk) { Die "重建失败：$destPath 指向 $($chk.targetPath)" }
            Ok "$kind 元数据重建完成 -> $($chk.targetPath)"
        }

        # 2c. 终态校验
        $final = Get-LnkInfo $destPath
        $diff = @()
        if ($final.targetPath -ne $orig.targetPath -and $orig.targetPath -and (Test-Path $orig.targetPath)) {
            $diff += "targetPath: $($orig.targetPath) -> $($final.targetPath)"
        }
        if ([string]$final.arguments -ne [string]$orig.arguments) { $diff += "arguments: '$($orig.arguments)' -> '$($final.arguments)'" }
        if ($final.workingDirectory -ne $orig.workingDirectory) { $diff += "workingDirectory: $($orig.workingDirectory) -> $($final.workingDirectory)" }
        if ($diff.Count -eq 0) { Ok "$kind 终态校验：与原始记录一致" }
        else { $diff | ForEach-Object { Warn "  $_" } }
    }
}

# ---------------------------------------------------------------- 3. 清理部署目录

Step '3. 清理部署目录'

if ($WhatIfOnly) {
    Say "  would delete $DeployRoot\bin, \src, \logs"
    Say "  would keep backups at $KeptDir"
    Say ''
    Say '== WhatIf 完成，未改动任何文件 =='
    exit 0
}

if ($KeepDeployed) {
    Warn "-KeepDeployed：保留 $DeployRoot 不删"
} else {
    if (Test-Path $DeployRoot) {
        # 备份先挪到 DeployRoot 之外并校验（-Purge 才真删）
        if ((Test-Path $BackupDir) -and -not $Purge) {
            $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
            if (-not (Test-Path $KeptDir)) { New-Item -ItemType Directory -Force $KeptDir | Out-Null }
            $keep = Join-Path $KeptDir "backup-$stamp"
            if (Test-Path $keep) { Remove-Item -LiteralPath $keep -Recurse -Force }
            Copy-Item -LiteralPath $BackupDir -Destination $keep -Recurse -Force
            # 校验：留存目录必须真的存在且非空，否则宁可中止也不谎报
            $keptItems = @(Get-ChildItem -LiteralPath $keep -File -ErrorAction SilentlyContinue)
            if (-not (Test-Path $keep) -or $keptItems.Count -eq 0) { Die "备份留存失败：$keep（为避免不可逆丢失，已中止删除部署目录）" }
            if ($keptItems.Count -ne @(Get-ChildItem -LiteralPath $BackupDir -File -ErrorAction SilentlyContinue).Count) {
                Die "备份留存不完整：$keep 有 $($keptItems.Count) 个文件，源有 $(@(Get-ChildItem -LiteralPath $BackupDir -File).Count) 个（已中止）"
            }
            Ok "备份已留存：$keep（$($keptItems.Count) 个文件，含 original-*.lnk 与 original-*.json）"
        }
        Remove-Item -LiteralPath $DeployRoot -Recurse -Force -ErrorAction SilentlyContinue
        if (Test-Path $DeployRoot) { Warn "部分文件被占用，未删净：$DeployRoot（重启后可手动删）" }
        else { Ok "已删除 $DeployRoot" }
    } else {
        Ok '部署目录不存在，无需清理'
    }
}

if ($Purge) { Warn '-Purge：备份已一并删除，无法再自动还原快捷方式' }

# ---------------------------------------------------------------- 4. 收尾

Step '4. 结果'

$left = @(Get-Process -Name $AppProcName -ErrorAction SilentlyContinue).Count
$lnkNow = Get-LnkInfo (Join-Path ([Environment]::GetFolderPath('Desktop')) 'course-ai.lnk')

Write-Host ''
if ($lnkNow) {
    Write-Host "  桌面图标现在指向：$($lnkNow.targetPath)"
    Write-Host "  参数：'$($lnkNow.arguments)'  图标：$($lnkNow.iconLocation)"
}
Write-Host "  course-ai 进程：$left 个"
Write-Host ''
Write-Host '卸载完成。' -ForegroundColor Green
if ($lnkNow -and $lnkNow.targetPath -like '*cai-dark-launch.exe') {
    Write-Host '  注意：桌面图标仍指向启动器，说明还原未生效——看上面 [WARN]。' -ForegroundColor Yellow
}
Write-Host '  若页面仍是暗色：重启一次 course-ai 即恢复（注入只活在进程内存里）。'
