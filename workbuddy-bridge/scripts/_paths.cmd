@echo off
chcp 65001 >nul
rem ---------------------------------------------------------------------------
rem  Shared path resolution. Meant to be `call`ed by the other scripts.
rem  Every value can be overridden by defining the same-named env var first.
rem  NOTE: keep this file ASCII-only outside echo strings. cmd.exe decodes the
rem  batch file with the console codepage in force when each line is read, and
rem  a UTF-8 Chinese `rem` line can be mis-paired into stray tokens under cp936.
rem ---------------------------------------------------------------------------

if "%WB_ROOT%"=="" set "WB_ROOT=%~dp0.."
for %%I in ("%WB_ROOT%") do set "WB_ROOT=%%~fI"

rem Default to the node bundled with this project, else `where node`.
if "%WB_NODE%"=="" set "WB_NODE=%WB_ROOT%\runtime\node\node.exe"
if not exist "%WB_NODE%" set "WB_NODE="
if not defined WB_NODE for /f "delims=" %%N in ('where node 2^>nul') do if not defined WB_NODE set "WB_NODE=%%N"
if not defined WB_NODE goto :no_node

if "%WB_PORT%"=="" set "WB_PORT=8797"
if "%WB_STATE%"=="" set "WB_STATE=%USERPROFILE%\.workbuddy-bridge"
if "%WB_PIDFILE%"=="" set "WB_PIDFILE=%WB_STATE%\bridge.pid"
if "%WB_LOG%"=="" set "WB_LOG=%WB_STATE%\bridge.log"
if "%WB_ENTRY%"=="" set "WB_ENTRY=%WB_ROOT%\scripts\run-bridge.mjs"
if "%WB_URL%"=="" set "WB_URL=http://127.0.0.1:%WB_PORT%/"

rem The bridge binds the port from config.json, so the env override has to be
rem forwarded as well, otherwise WB_PORT only affects netstat checks.
set "WORKBUDDY_BRIDGE_PORT=%WB_PORT%"

exit /b 0

:no_node
echo [错误] 找不到 node。请设置环境变量 WB_NODE 指向 node.exe 后重试。
exit /b 1
