@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul
title databaseMCP Install

rem install.cmd - databaseMCP bagimliliklarini kurar ve master anahtar uretir.
rem Kullanim: install.cmd [--force-key]

set "ROOT=%~dp0"
cd /d "%ROOT%"

set "KEY_FORCE=0"
if /i "%~1"=="--force-key" set "KEY_FORCE=1"
if /i "%~1"=="--help" (
  echo Kullanim: install.cmd [--force-key]
  echo   --force-key  Mevcut master anahtari yeniden uretir ve sifreli degerleri gunceller.
  exit /b 0
)

where node >nul 2>nul
if errorlevel 1 (
  echo [x] node bulunamadi. Once Node.js kurun.
  call :maybe_pause
  exit /b 1
)
where npm >nul 2>nul
if errorlevel 1 (
  echo [x] npm bulunamadi.
  call :maybe_pause
  exit /b 1
)
for /f "delims=" %%V in ('node -v') do echo [+] node %%V
for /f "delims=" %%V in ('npm -v') do echo [*] npm %%V

echo [*] Bagimliliklar kuruluyor...
if exist "package-lock.json" (
  call npm ci
) else (
  echo [^^!] package-lock.json yok, npm install kullaniliyor...
  call npm install
)
if errorlevel 1 (
  echo [x] npm kurulumu basarisiz.
  call :maybe_pause
  exit /b 1
)
echo [+] node_modules kuruldu.

where tsql >nul 2>nul
if errorlevel 1 (
  echo [^^!] tsql ^(FreeTDS^) bulunamadi. Sybase baglantilari icin gerekli.
) else (
  echo [+] tsql bulundu ^(Sybase uyumlu^).
)

rem master anahtar dizini
set "CFG_DIR=%USERPROFILE%\.config\databaseMCP"
if defined XDG_CONFIG_HOME set "CFG_DIR=%XDG_CONFIG_HOME%\databaseMCP"
if not exist "%CFG_DIR%" mkdir "%CFG_DIR%"
set "KEY_PATH=%CFG_DIR%\master.key"

set "OLD_KEY="
if exist "%KEY_PATH%" (
  set /p OLD_KEY=<"%KEY_PATH%"
)

set "NEW_KEY="
if "%KEY_FORCE%"=="1" (
  echo [*] master anahtar yenileniyor ^(--force-key^)...
  for /f "delims=" %%K in ('node -e "console.log(require('./src/crypto').generateMasterKeyHex())"') do set "NEW_KEY=%%K"
) else if defined OLD_KEY (
  echo [+] master anahtar mevcut: %KEY_PATH%
  set "NEW_KEY=!OLD_KEY!"
) else (
  echo [*] master anahtar uretiliyor...
  for /f "delims=" %%K in ('node -e "console.log(require('./src/crypto').generateMasterKeyHex())"') do set "NEW_KEY=%%K"
)

if not defined NEW_KEY (
  echo [x] master anahtar uretilemedi.
  call :maybe_pause
  exit /b 1
)

echo [*] Sifreli degerler yeni anahtarla yenileniyor...
if defined OLD_KEY (
  set "DATABASEMCP_OLD_KEY=!OLD_KEY!"
) else (
  set "DATABASEMCP_OLD_KEY="
)
set "DATABASEMCP_MASTER_KEY=!NEW_KEY!"
node scripts\migrate-keys.js
if errorlevel 1 (
  echo [x] Anahtar gocu basarisiz. master.key degistirilmedi.
  call :maybe_pause
  exit /b 1
)

> "%KEY_PATH%" echo !NEW_KEY!
echo [+] master anahtar kaydedildi: %KEY_PATH%
echo [+] Kurulum tamam.
call :maybe_pause
exit /b 0

:maybe_pause
set "CMDLINE=!cmdcmdline!"
echo !CMDLINE! | find /i "/c" >nul
if not errorlevel 1 pause
exit /b 0
