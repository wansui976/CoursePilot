@echo off
rem ============================================================================
rem  cai-dark-inject build script (ASCII only on purpose)
rem  Only needs the .NET Framework 4.x compiler shipped with Windows.
rem  NOTE: keep this file pure ASCII. cmd.exe reads .cmd as OEM(936); UTF-8
rem  Chinese comments get byte-mangled and can split the csc argument line
rem  (seen: "/r:Sys" + "tem.dll is not recognized").
rem  Usage: build.cmd        compile
rem         build.cmd clean  remove bin\cai-dark-inject.exe
rem ============================================================================
setlocal
set ROOT=%~dp0..\..
pushd "%ROOT%"

set CSC=C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe
if not exist "%CSC%" set CSC=C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe
if not exist "%CSC%" (
  echo [FATAL] csc.exe not found
  popd
  exit /b 1
)

if /i "%~1"=="clean" (
  if exist "bin\cai-dark-inject.exe" del /q "bin\cai-dark-inject.exe"
  echo [OK] cleaned
  popd
  exit /b 0
)

if not exist "bin" mkdir "bin"
if not exist "logs" mkdir "logs"

echo [..] compiling src\injector\*.cs -^> bin\cai-dark-inject.exe
"%CSC%" /nologo /target:exe /platform:anycpu /optimize+ /warn:4 /codepage:65001 /out:"bin\cai-dark-inject.exe" /r:System.dll /r:System.Core.dll /r:System.Net.dll /r:System.Web.Extensions.dll /r:System.Management.dll src\injector\*.cs
set RC=%ERRORLEVEL%

if not "%RC%"=="0" (
  echo [FAIL] build failed rc=%RC%
  popd
  exit /b %RC%
)

for %%F in ("bin\cai-dark-inject.exe") do echo [OK]  %%~fF  %%~zF bytes  %%~tF
popd
exit /b 0
