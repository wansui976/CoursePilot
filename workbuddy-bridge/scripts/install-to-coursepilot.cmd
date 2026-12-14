@echo off
chcp 65001 >nul
setlocal
call "%~dp0_paths.cmd" || (pause & exit /b 1)

echo ============================================================
echo   把 WorkBuddy 积分接入 CoursePilot
echo ============================================================
echo.

rem ---- 0. 参数预扫描 --------------------------------------------------------
rem  install.mjs 的 --force / --skip-bridge-check 本意是跳过桥探测与占用检查，
rem  但下面的 curl / Get-Process 检查在 .cmd 层就先退出了，参数到不了 node。
rem  这里同步一次，让 --force 真的能绕过。
rem  注意：不要把这些检查写成 if defined X (...) else (...) 的嵌套块 ——
rem  cmd.exe 在二层括号里执行 exit /b N 会丢掉退出码（本机实测 rc=0）。
set "WBSKIP="
for %%A in (%*) do (
  if /i "%%~A"=="--force" set "WBSKIP=1"
  if /i "%%~A"=="--skip-bridge-check" set "WBSKIP=1"
)
if defined WBSKIP goto :skip_precheck

rem ---- 1. 桥必须在线 -------------------------------------------------------
curl -s -m 5 "http://127.0.0.1:%WB_PORT%/healthz" >nul 2>&1
if errorlevel 1 (
  echo [错误] 桥没有响应 http://127.0.0.1:%WB_PORT%/healthz
  echo        先双击 start-bridge-silent.vbs 把桥起起来，再跑本脚本。
  echo        确实要在桥没起的情况下写入，加参数 --force。
  pause
  exit /b 1
)
echo [ok] 桥在线。

rem ---- 2. course-ai 必须退出 ----------------------------------------------
powershell -NoProfile -Command "if (Get-Process course-ai -ErrorAction SilentlyContinue) { exit 1 } else { exit 0 }"
if errorlevel 1 (
  echo [警告] course-ai 正在运行，数据库被它占着，注入器会拒绝写入。
  echo        请完全退出 course-ai（托盘图标右键退出），然后重新运行本脚本。
  echo        确实要硬写就加参数 --force。
  pause
  exit /b 2
)
goto :write

:skip_precheck
echo [跳过] 已指定 --force / --skip-bridge-check：不做桥健康检查，也不查 course-ai 是否在跑。
echo        写入后请自行确认桥在跑，否则 CoursePilot 连不上模型。

rem ---- 3. 写配置 -----------------------------------------------------------
:write
rem  默认值放在 %* 前面：installer 的 parseArgs 是「后出现的同名选项覆盖前面的」，
rem  所以用户自己传 --routing assistant 时能盖掉这里的 all。
echo [执行] 写入 courseai.db（默认 --routing all，可用参数覆盖）
echo.
"%WB_NODE%" "%WB_ROOT%\installer\install.mjs" --yes --routing all %*
set "RC=%ERRORLEVEL%"
echo.

if "%RC%"=="0" (
  echo ============================================================
  echo   完成。重新打开 course-ai，在模型下拉里选「WorkBuddy 积分」。
  echo   积分面板: http://127.0.0.1:%WB_PORT%/
  echo ============================================================
) else (
  echo [失败] 写入没有完成，退出码 %RC%。原因见上面的输出。
  echo        退出码 2 = 前置条件拦截（应用在跑 / 库被占用 / 桥不可达）
)

pause
exit /b %RC%
