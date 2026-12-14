@echo off
chcp 65001 >nul
setlocal
call "%~dp0_paths.cmd" || exit /b 1

rem ---------------------------------------------------------------------------
rem  这是「隐藏宿主」脚本，正常由 start-bridge-silent.vbs 在无窗口的 cmd 里调用。
rem  它必须在 node 前台跑完整个生命周期 —— 不能写成 start /b，那个进程会随
rem  本 cmd 退出一起被拆掉（本机实测如此）。
rem  直接双击也能用，但会留一个控制台窗口；想要无窗口就用 .vbs。
rem ---------------------------------------------------------------------------

if not exist "%WB_ENTRY%" exit /b 1
if not exist "%WB_ROOT%\bridge\src\index.mjs" exit /b 1

rem 幂等：已经在监听就直接返回，不启动第二个实例。
netstat -ano | findstr /r /c:"127\.0\.0\.1:%WB_PORT% .*LISTENING" >nul 2>&1
if not errorlevel 1 exit /b 0

cd /d "%WB_ROOT%\bridge"
"%WB_NODE%" "%WB_ENTRY%"
exit /b %ERRORLEVEL%
