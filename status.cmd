@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul

rem status.cmd - databaseMCP durumunu ozetler.

set "ROOT=%~dp0"
cd /d "%ROOT%"

echo == databaseMCP Durum ==

where node >nul 2>nul
if errorlevel 1 (
  echo [x] node bulunamadi
) else (
  for /f "delims=" %%V in ('node -v') do echo [+] node %%V
)

where npm >nul 2>nul
if errorlevel 1 (
  echo [^^!] npm bulunamadi
) else (
  for /f "delims=" %%V in ('npm -v') do echo [*] npm %%V
)

if exist "%ROOT%node_modules" (
  echo [+] node_modules kurulu
) else (
  echo [^^!] node_modules yok. "npm install" calistirin.
)

echo.
echo == Java (Sybase koprusu icin Java 21+) ==
if exist "%ROOT%java.config.json" (
  echo [*] java.config.json mevcut
) else (
  echo [^^!] java.config.json yok ^(ornek: java.config.example.json^)
)
node -e "const j=require('./src/db/java.js'); const r=j.resolveJava(); if(r){ console.log('[+] Java '+r.major+': '+r.bin); } else { console.log('[\u0021] Uygun Java (>=21) bulunamadi. java.config.json icine javaHome yazin.'); }"

echo.
echo == Master anahtar ==
if defined DATABASEMCP_MASTER_KEY (
  echo [+] ortam degiskeni DATABASEMCP_MASTER_KEY ayarli
) else (
  if exist "%USERPROFILE%\.config\databaseMCP\master.key" (
    echo [+] dosya: %USERPROFILE%\.config\databaseMCP\master.key
  ) else (
    echo [^^!] master.key yok: %USERPROFILE%\.config\databaseMCP\master.key
  )
)

echo.
echo == Config ==
if exist "%USERPROFILE%\.config\databaseMCP\config.json" (
  echo [+] global: %USERPROFILE%\.config\databaseMCP\config.json
) else (
  echo [^^!] global config yok: %USERPROFILE%\.config\databaseMCP\config.json
)
if defined DATABASEMCP_CONFIG (
  if exist "%DATABASEMCP_CONFIG%" (
    echo [^^!] proje override: %DATABASEMCP_CONFIG%
  ) else (
    echo [^^!] DATABASEMCP_CONFIG verilmis ama dosya yok: %DATABASEMCP_CONFIG%
  )
)

echo.
echo == Baglantilar ==
node --input-type=module -e "import { loadConfig } from './src/config.mjs'; try { const { connections } = loadConfig(); const byEnv = {}; for (const name of Object.keys(connections)) { const c = connections[name]; const e = c.environment || '?'; (byEnv[e] = byEnv[e] || []).push(name + ' [' + (c.id || '?') + ']'); } const envs = Object.keys(byEnv).sort(); if (envs.length === 0) { console.log('  (baglanti yok)'); } else { console.log('  ortam gruplari: ' + envs.map(e => e + ': ' + byEnv[e].length).join(', ')); for (const e of envs) { for (const line of byEnv[e]) console.log('    - ' + line); } } } catch (e) { console.log('  baglantilar okunamadi: ' + (e && e.message ? e.message : e)); }"

echo.
echo == Web arayuzu ==
set "WEB_PID="
for /f "usebackq delims=" %%P in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter 'Name=''node.exe''' | Where-Object { $_.CommandLine -match 'src[\\/]web[\\/]server\.mjs' } | Select-Object -First 1 -ExpandProperty ProcessId"`) do set "WEB_PID=%%P"
if defined WEB_PID (
  echo [+] Calisiyor ^(PID %WEB_PID%^) - http://localhost:7788
) else (
  echo [^^!] Calismiyor.
)

echo.
set "CMDLINE=!cmdcmdline!"
echo !CMDLINE! | find /i "/c" >nul
if not errorlevel 1 pause
exit /b 0
