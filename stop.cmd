@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul

rem stop.cmd - calisan databaseMCP web arayuzunu durdurur:
rem   - web arayuzu (node src\web\server.mjs)
rem   - Sybase Java koprusu (JavaSybaseLink.jar)
rem "stop.cmd all" ek olarak MCP stdio sunucusunu da durdurur
rem (node src\mcp\stdio.mjs / src\server.js).

set "ROOT=%~dp0"
cd /d "%ROOT%"

echo [*] databaseMCP durduruluyor...

rem 1) Web arayuzu (PID dosyasi)
if exist "%ROOT%output\web.pid" (
  set /p OLD_PID=<"%ROOT%output\web.pid"
  if defined OLD_PID (
    taskkill /PID !OLD_PID! /T /F >nul 2>nul
    echo [+] Web arayuzu durduruldu ^(PID !OLD_PID!^).
  )
  del /q "%ROOT%output\web.pid" >nul 2>nul
)

rem 2) Komut satirindan web sunucusu (PID dosyasi olmasa bile)
call :kill_node "src[\\/]web[\\/]server\.mjs" "web"

rem 3) MCP stdio sunucusu (yalnizca "stop.cmd all" ile)
if /i "%~1"=="all" call :kill_node "src[\\/](mcp[\\/]stdio\.mjs|server\.js)" "MCP"

rem 4) Sybase Java koprusu (yetim kalmasin)
call :kill_java "JavaSybaseLink\.jar"

echo [+] Islem tamam.
call :maybe_pause
exit /b 0

:kill_node
for /f "usebackq delims=" %%P in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter 'Name=''node.exe''' | Where-Object { $_.CommandLine -match '%~1' } | ForEach-Object { $_.ProcessId }"`) do (
  taskkill /PID %%P /T /F >nul 2>nul
  echo [+] Durduruldu: %~2 node PID %%P
)
exit /b 0

:kill_java
for /f "usebackq delims=" %%P in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter 'Name=''java.exe''' | Where-Object { $_.CommandLine -match '%~1' } | ForEach-Object { $_.ProcessId }"`) do (
  taskkill /PID %%P /T /F >nul 2>nul
  echo [+] Durduruldu: java PID %%P
)
exit /b 0

:maybe_pause
set "CMDLINE=!cmdcmdline!"
echo !CMDLINE! | find /i "/c" >nul
if not errorlevel 1 pause
exit /b 0
