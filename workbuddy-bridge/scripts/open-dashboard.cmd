@echo off
chcp 65001 >nul
setlocal
call "%~dp0_paths.cmd" || (pause & exit /b 1)

set "URL=http://127.0.0.1:%WB_PORT%/"

curl -s -m 3 "%URL%healthz" >nul 2>&1
if errorlevel 1 (
  echo [提示] 桥好像没在跑，先启动它 ^(start-bridge-silent.vbs^)。
  echo        仍然打开面板 —— 连不上时浏览器会显示空白页。
  echo.
)

start "" "%URL%"
exit /b 0
