@echo off
chcp 65001 >nul
setlocal
call "%~dp0_paths.cmd" || (pause & exit /b 1)

set "RUNKEY=HKCU\Software\Microsoft\Windows\CurrentVersion\Run"

reg query "%RUNKEY%" /v WorkBuddyBridge >nul 2>&1
if errorlevel 1 (
  echo [提示] 没有找到开机自启项，可能已经关闭了。
  pause
  exit /b 0
)

reg delete "%RUNKEY%" /v WorkBuddyBridge /f >nul 2>&1
if errorlevel 1 (
  echo [失败] 删除注册表项失败。
  pause
  exit /b 1
)

echo [完成] 已关闭开机自启（HKCU\...\Run\WorkBuddyBridge 已删除）
echo        已经起着的桥不受影响，要停用 stop-bridge.cmd。
pause
exit /b 0
