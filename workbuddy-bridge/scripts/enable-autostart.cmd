@echo off
chcp 65001 >nul
setlocal
call "%~dp0_paths.cmd" || (pause & exit /b 1)

set "RUNKEY=HKCU\Software\Microsoft\Windows\CurrentVersion\Run"
set "VBS=%WB_ROOT%\scripts\start-bridge-silent.vbs"
set "VALUE=wscript.exe \"%VBS%\""

if not exist "%VBS%" (
  echo [错误] 找不到 %VBS%
  pause
  exit /b 1
)

reg add "%RUNKEY%" /v WorkBuddyBridge /t REG_SZ /d "%VALUE%" /f >nul 2>&1
if errorlevel 1 (
  echo [失败] 写入注册表失败，请检查是否有权限。
  pause
  exit /b 1
)

echo ============================================================
echo   已启用开机自启
echo ============================================================
echo   位置   HKCU\...\Run\WorkBuddyBridge
echo   命令   %VALUE%
echo.
echo   注意：登录后桥会自己起，但 course-ai 仍要在模型下拉里选
echo         「WorkBuddy 积分」才会走它。
echo   立即试一下，不用等重启：start-bridge-silent.vbs
echo ============================================================
pause
exit /b 0
