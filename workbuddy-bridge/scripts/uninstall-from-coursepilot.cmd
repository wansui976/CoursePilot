@echo off
chcp 65001 >nul
setlocal
call "%~dp0_paths.cmd" || (pause & exit /b 1)

echo ============================================================
echo   从 CoursePilot 移除 WorkBuddy 配置
echo ============================================================
echo.

powershell -NoProfile -Command "if (Get-Process course-ai -ErrorAction SilentlyContinue) { exit 1 } else { exit 0 }"
if errorlevel 1 (
  echo [警告] course-ai 正在运行，数据库被它占着。
  echo        请完全退出 course-ai（托盘图标右键退出），然后重新运行本脚本。
  echo.
  pause
  exit /b 2
)

echo [执行] 按清单还原到安装前的原文
echo.
"%WB_NODE%" "%WB_ROOT%\installer\uninstall.mjs" --yes %*
set "RC=%ERRORLEVEL%"
echo.

if "%RC%"=="0" (
  echo ============================================================
  echo   完成。course-ai 的模型列表已恢复原样，DeepSeek 条目未改动。
  echo ============================================================
) else (
  echo [失败] 还原没有完成，退出码 %RC%。
  echo        若要整库回滚: 先运行 uninstall-from-coursepilot.cmd --list 看可用备份，
  echo        再运行 uninstall-from-coursepilot.cmd --backup-file "<备份路径>"
)

pause
exit /b %RC%
