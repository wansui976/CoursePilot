@echo off
chcp 65001 >nul
setlocal
call "%~dp0_paths.cmd" || (pause & exit /b 1)

set "TITLE=WorkBuddy 桥 %WB_PORT%"
title %TITLE%

echo ============================================================
echo   WorkBuddy 积分桥 —— 前台运行
echo ============================================================
echo   监听   http://127.0.0.1:%WB_PORT%
echo   面板   http://127.0.0.1:%WB_PORT%/
echo   日志   %WB_LOG%
echo   PID    %WB_PIDFILE%
echo.
echo   停止：按 Ctrl+C，或用另一个窗口跑 stop-bridge.cmd
echo ============================================================
echo.

if not exist "%WB_ENTRY%" (
  echo [错误] 找不到启动器 %WB_ENTRY%
  echo        请确认 scripts 目录完整。
  pause
  exit /b 1
)
if not exist "%WB_ROOT%\bridge\src\index.mjs" (
  echo [错误] 找不到桥入口 %WB_ROOT%\bridge\src\index.mjs
  pause
  exit /b 1
)

rem 端口已被占用时直接说明，避免 node 抛出一屏 EADDRINUSE。
netstat -ano | findstr /r /c:"127\.0\.0\.1:%WB_PORT% .*LISTENING" >nul 2>&1
if not errorlevel 1 (
  echo [提示] 端口 %WB_PORT% 已在监听，桥应该已经在跑了。
  echo        要重开请先运行 stop-bridge.cmd。
  pause
  exit /b 0
)

echo [启动] %WB_NODE%
echo.
"%WB_NODE%" "%WB_ENTRY%"
set "RC=%ERRORLEVEL%"

echo.
if "%RC%"=="0" (
  echo [退出] 桥已正常关闭。
) else (
  echo [退出] 桥异常结束，代码 %RC%。日志见 %WB_LOG%
)
pause
exit /b %RC%
