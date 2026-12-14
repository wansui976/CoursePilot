@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
call "%~dp0_paths.cmd" || (pause & exit /b 1)

echo [WorkBuddy 桥] 正在停止端口 %WB_PORT% 上的实例…
set "KILLED=0"

rem ---- 先停看门狗 ----------------------------------------------------------
rem 顺序不能反：看门狗按 /healthz 探活，桥被杀掉后它会在 20 秒内把桥拉回来，
rem 只杀桥等于什么都没停。
rem 这里读 watchdog.lock 里记录的 PID 而不是遍历命令行 —— cmd 的 for /f 用单引号
rem 包命令，而 -Filter 里再要一层引号时转义会被吃掉（实测该写法一行都拿不到），
rem 读文件则只需要和下面桥 PID 校验完全相同的写法。
if exist "%WB_STATE%\watchdog.lock" (
  set "WPID="
  set /p WPID=<"%WB_STATE%\watchdog.lock"
  if defined WPID (
    set "WCMD="
    for /f "delims=" %%C in ('powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId=!WPID!').CommandLine" 2^>nul') do set "WCMD=%%C"
    if defined WCMD (
      echo !WCMD! | findstr /c:"watchdog.mjs" >nul 2>&1
      if not errorlevel 1 (
        taskkill /pid !WPID! /f >nul 2>&1
        if not errorlevel 1 echo   [ok] 已结束看门狗 PID !WPID!
      )
    )
  )
  del "%WB_STATE%\watchdog.lock" >nul 2>&1
)

rem ---- 主路径：启动器写的 PID 文件 ------------------------------------------
rem 校验命令行，防止 PID 被系统回收复用后杀错进程。
rem 注意：这里必须用单引号包 WQL 字面量。写成 \"ProcessId='x'\" 时 cmd 的转义
rem 会把双引号吃掉，powershell 收到空表达式，for /f 一行都拿不到 —— 实测如此。
if exist "%WB_PIDFILE%" (
  set "PID="
  set /p PID=<"%WB_PIDFILE%"
  if defined PID (
    set "CMDLINE="
    for /f "delims=" %%C in ('powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId=!PID!').CommandLine" 2^>nul') do set "CMDLINE=%%C"
    if defined CMDLINE (
      echo !CMDLINE! | findstr /c:"run-bridge.mjs" >nul 2>&1
      if not errorlevel 1 (
        taskkill /pid !PID! /f >nul 2>&1
        if not errorlevel 1 (
          echo   [ok] 已结束 PID !PID! ^(来自 %WB_PIDFILE%^)
          set "KILLED=1"
        )
      ) else (
        echo   [跳过] PID !PID! 不是本桥，忽略过期的 PID 文件
      )
    ) else (
      echo   [跳过] PID !PID! 已不存在，清理过期的 PID 文件
    )
  )
  del "%WB_PIDFILE%" >nul 2>&1
)

rem ---- 兜底：按监听端口找占用者 --------------------------------------------
if "!KILLED!"=="0" (
  for /f "tokens=5" %%P in ('netstat -ano ^| findstr /r /c:"127\.0\.0\.1:%WB_PORT% .*LISTENING"') do (
    taskkill /pid %%P /f >nul 2>&1
    if not errorlevel 1 (
      echo   [ok] 已结束占用端口 %WB_PORT% 的 PID %%P
      set "KILLED=1"
    )
  )
)

if "!KILLED!"=="0" echo   没有发现运行中的实例（端口 %WB_PORT% 无监听）。

rem ---- 结果核对 ------------------------------------------------------------
timeout /t 1 /nobreak >nul 2>&1
netstat -ano | findstr /r /c:"127\.0\.0\.1:%WB_PORT% .*LISTENING" >nul 2>&1
if errorlevel 1 (
  echo [完成] 端口 %WB_PORT% 已释放。
) else (
  echo [警告] 端口 %WB_PORT% 仍在监听 —— 可能被别的程序占用：
  netstat -ano | findstr /r /c:"127\.0\.0\.1:%WB_PORT% .*LISTENING"
)

rem 端口竞争失败的实例会活着但不占端口，PID 文件里留下的就是它。
echo.
echo 提示：若还有残留的 run-bridge.mjs 进程，用下面这条查（不会误杀别的端口）：
echo   powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter 'Name=''node.exe''' ^| Where-Object { $_.CommandLine -like '*run-bridge.mjs*' } ^| Select-Object ProcessId,CommandLine"

pause
exit /b 0
