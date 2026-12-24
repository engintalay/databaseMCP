@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul
title databaseMCP Web

rem start.cmd - databaseMCP web arayuzunu bu pencerede baslatir.
rem Pencere kapatilinca uygulama da durur. Durdurmak icin: stop.cmd

set "ROOT=%~dp0"
cd /d "%ROOT%"

if not defined PORT set "PORT=7788"
if not defined HOST set "HOST=0.0.0.0"

set "PID_FILE=%ROOT%output\web.pid"
set "ENTRY=src\web\server.mjs"

where node >nul 2>nul
if errorlevel 1 (
  echo [x] node bulunamadi. Node.js kurun.
  pause
  exit /b 1
)

if not exist "%ROOT%output" mkdir "%ROOT%output"

rem Zaten calisan web sunucusu var mi?
call :find_web
if defined WEB_PID (
  echo [^^!] Web arayuzu zaten calisiyor ^(PID %WEB_PID%^): http://localhost:%PORT%
  start "" "http://localhost:%PORT%"
  exit /b 0
)

echo [*] databaseMCP web arayuzu baslatiliyor...
echo [*] Adres: http://localhost:%PORT%
echo [*] Bu pencereyi kapatirsaniz uygulama da durur. Durdurmak icin: stop.cmd
echo.

rem Tarayiciyi kisa bir gecikmeyle ac (sunucu ayaga kalksin)
if not defined NO_BROWSER start "" /B powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Sleep -Milliseconds 1200; Start-Process 'http://localhost:%PORT%'"

rem Sunucuyu bu konsolda on planda calistir; PID dosyasina yaz.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$env:PORT='%PORT%'; $env:HOST='%HOST%'; $p = Start-Process -FilePath 'node' -ArgumentList '%ENTRY%' -WorkingDirectory '%ROOT%' -NoNewWindow -PassThru; Set-Content -Path '%PID_FILE%' -Value $p.Id -Encoding ascii; $p.WaitForExit(); Remove-Item -Path '%PID_FILE%' -ErrorAction SilentlyContinue; exit $p.ExitCode"

set "RC=%errorlevel%"
if exist "%PID_FILE%" del /q "%PID_FILE%" >nul 2>nul
if not "%RC%"=="0" (
  echo.
  echo [x] Sunucu hata ile kapandi ^(kod %RC%^).
  pause
)
exit /b %RC%

:find_web
set "WEB_PID="
for /f "usebackq delims=" %%P in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter 'Name=''node.exe''' | Where-Object { $_.CommandLine -match 'src[\\/]web[\\/]server\.mjs' } | Select-Object -First 1 -ExpandProperty ProcessId"`) do set "WEB_PID=%%P"
exit /b 0
