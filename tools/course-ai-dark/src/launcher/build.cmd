@echo off
rem ==========================================================================
rem  cai-dark-launch build script (t4)
rem  Only needs the system .NET Framework 4.x compiler. No SDK / node / python.
rem  Usage: build.cmd            normal build
rem         build.cmd clean      remove bin\cai-dark-launch.exe
rem ==========================================================================
setlocal
set ROOT=%~dp0..\..
pushd "%ROOT%"

set CSC=C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe
if not exist "%CSC%" set CSC=C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe
if not exist "%CSC%" (
  echo [FATAL] csc.exe not found
  popd ^& exit /b 1
)

if /i "%~1"=="clean" (
  if exist "bin\cai-dark-launch.exe" del /q "bin\cai-dark-launch.exe"
  echo [OK] cleaned
  popd ^& exit /b 0
)

if not exist "bin" mkdir "bin"

echo [..] compiling src\launcher\*.cs to bin\cai-dark-launch.exe
rem /target:winexe  -> double-click shows no console; --console attaches one.
rem /codepage:65001  -> source .cs are UTF-8 without BOM; without this the CJK
rem                      comments are decoded as GBK and land as mojibake.
rem /r:System.Windows.Forms.dll + System.Drawing.dll -> system tray icon (t6).
rem /r:UIAutomationClient + UIAutomationTypes + WindowsBase -> UI Automation, used by
rem   --tray-probe to locate the tray button (Win11 hides new icons in the overflow
rem   flyout, so a plain bottom-right crop shows only the clock).
rem   They are NOT in csc's default search path: they live in the WPF subfolder of
rem   the same framework directory as csc.exe, so the path has to be spelled out.
rem Keep this file pure ASCII: cmd.exe reads .cmd as OEM(936) and UTF-8 CJK
rem   comments get byte-mangled, which can split the csc argument line.
set WPF=%~dp0
for %%D in ("%CSC%") do set WPF=%%~dpDWPF
if not exist "%WPF%\UIAutomationClient.dll" set WPF=C:\Windows\Microsoft.NET\Framework64\v4.0.30319\WPF
if not exist "%WPF%\UIAutomationClient.dll" (
  echo [FATAL] UIAutomationClient.dll not found under "%WPF%"
  popd ^& exit /b 1
)
"%CSC%" /nologo /target:winexe /platform:anycpu /optimize+ /warn:4 /codepage:65001 ^
  /out:"bin\cai-dark-launch.exe" ^
  /r:System.dll /r:System.Core.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll ^
  /r:"%WPF%\UIAutomationClient.dll" /r:"%WPF%\UIAutomationTypes.dll" /r:"%WPF%\WindowsBase.dll" ^
  src\launcher\*.cs
set RC=%ERRORLEVEL%

if not "%RC%"=="0" (
  echo [FAIL] build failed rc=%RC%
  popd ^& exit /b %RC%
)

for %%F in ("bin\cai-dark-launch.exe") do echo [OK]  %%~fF  %%~zF bytes  %%~tF
popd
exit /b 0
