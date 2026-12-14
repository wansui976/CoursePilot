@echo off
chcp 65001 >nul
setlocal
call "%~dp0_paths.cmd" || (pause & exit /b 1)

rem ---------------------------------------------------------------------------
rem  Bridge + watchdog, in the foreground of this hidden host.
rem  run-bridge.mjs runs as the watchdog's child, so killing this cmd takes both
rem  down (use stop-bridge.cmd), and the watchdog restarts the bridge by probing
rem  /healthz rather than by watching child exit.
rem
rem  ASCII ONLY in this file. cmd.exe re-seeks by byte offset after chcp 65001,
rem  and any multi-byte character before a command makes it read garbage from the
rem  middle of a line (observed: '01' / 'dge' / 'althz' is not recognized).
rem  See the header note in _paths.cmd.
rem ---------------------------------------------------------------------------

if not exist "%WB_NODE%" (
  echo [ERROR] node not found: %WB_NODE%
  pause
  exit /b 1
)

echo [%date% %time%] watchdog host starting
"%WB_NODE%" "%WB_ROOT%\scripts\watchdog.mjs"
echo [%date% %time%] watchdog host exited with %errorlevel%
