@echo off
setlocal EnableExtensions
title Garuda AI Dashboard

cd /d "%~dp0"

set "SYSDIR=%~dp0..\disaster-alert-system"
for %%I in ("%SYSDIR%") do set "SYSDIR=%%~fI"

rem Start the local gateway controller (used by the Connect Gateway button) if it is not running.
netstat -ano -p tcp | findstr /R /C:":8791 .*LISTENING" >nul 2>nul
if errorlevel 1 (
  powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath 'node' -ArgumentList 'scripts/gateway-control.js' -WorkingDirectory $env:SYSDIR -WindowStyle Hidden"
)

set "PORT=8790"
set "URL=http://127.0.0.1:%PORT%/"
if /i "%~1"=="alert" set "URL=http://127.0.0.1:%PORT%/alert-center.html"

netstat -ano -p tcp | findstr /R /C:":%PORT% .*LISTENING" >nul 2>nul
if not errorlevel 1 (
  echo Garuda AI Dashboard is already running on %URL%
  call :openbrowser
  exit /b 0
)

set "PY="
for /f "delims=" %%P in ('where python 2^>nul') do if not defined PY set "PY=%%P"
if not defined PY (
  for /f "delims=" %%P in ('where py 2^>nul') do if not defined PY set "PY=%%P"
)
if not defined PY (
  echo [ERROR] Python 3 was not found on PATH.
  echo Install Python 3 and try again.
  pause
  exit /b 1
)

echo ==================================================
echo  Garuda AI - Unified Disaster Dashboard
echo  Local URL: %URL%
echo  Close this window or press Ctrl+C to stop.
echo ==================================================
echo.
call :openbrowser
"%PY%" -m http.server %PORT% --bind 127.0.0.1
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" (
  echo.
  echo [ERROR] Dashboard server exited with code %RC%.
  pause
)
exit /b %RC%

:openbrowser
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "for($i=0;$i -lt 90;$i++){try{$c=New-Object Net.Sockets.TcpClient;$c.Connect('127.0.0.1',%PORT%);$c.Close();Start-Process '%URL%';exit}catch{Start-Sleep -Milliseconds 500}}"
exit /b 0
