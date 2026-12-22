# install-windows.ps1 - databaseMCP one-command install (Windows / PowerShell).
#
# Usage:
#   irm https://raw.githubusercontent.com/engintalay/databaseMCP/master/install-windows.ps1 | iex
#
# What it does:
#   1. Checks git / node / npm
#   2. Clones the repo to $env:DATABASEMCP_DIR or $HOME\databaseMCP
#      (runs `git pull --ff-only` if the directory is already a clone)
#   3. Installs dependencies (npm ci) and creates the master key if missing
#      (~\.config\databaseMCP\master.key, same format as install.sh)
#
# Environment variables:
#   DATABASEMCP_DIR        Install directory (default: $HOME\databaseMCP)
#   DATABASEMCP_REPO_URL   Repo to clone (default: GitHub)
#
# NOTE: ASCII-only on purpose - Windows PowerShell 5.1 may misread UTF-8
# files without BOM. Also uses `throw`/`return` instead of `exit` because
# `irm | iex` runs inside the user's own PowerShell session.

$ErrorActionPreference = 'Stop'

$RepoUrl = if ($env:DATABASEMCP_REPO_URL) { $env:DATABASEMCP_REPO_URL } else { 'https://github.com/engintalay/databaseMCP.git' }
$TargetDir = if ($env:DATABASEMCP_DIR) { $env:DATABASEMCP_DIR } else { Join-Path $HOME 'databaseMCP' }

foreach ($cmd in 'git', 'node', 'npm') {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
    throw "$cmd not found. Install Git (winget install Git.Git) and Node.js 20.11+ (winget install OpenJS.NodeJS.LTS), then re-run."
  }
}
Write-Host "[*] node $(node -v) | npm $(npm -v)"

if (Test-Path (Join-Path $TargetDir '.git')) {
  Write-Host "[*] Updating existing clone: $TargetDir"
  git -C $TargetDir pull --ff-only
  if ($LASTEXITCODE -ne 0) { throw "git pull failed." }
} elseif ((Test-Path $TargetDir) -and (Get-ChildItem $TargetDir -Force | Select-Object -First 1)) {
  throw "$TargetDir exists and is not a git clone. Set DATABASEMCP_DIR to another directory."
} else {
  Write-Host "[*] Cloning: $RepoUrl -> $TargetDir"
  git clone $RepoUrl $TargetDir
  if ($LASTEXITCODE -ne 0) { throw "git clone failed." }
}

Push-Location $TargetDir
try {
  Write-Host '[*] Installing dependencies...'
  if (Test-Path 'package-lock.json') { npm ci } else { npm install }
  if ($LASTEXITCODE -ne 0) { throw "npm install failed." }

  $KeyPath = Join-Path $HOME '.config\databaseMCP\master.key'
  if (Test-Path $KeyPath) {
    Write-Host "[*] Master key exists: $KeyPath"
  } else {
    New-Item -ItemType Directory -Force (Split-Path $KeyPath) | Out-Null
    $Key = node -e "console.log(require('./src/crypto').generateMasterKeyHex())"
    if ($LASTEXITCODE -ne 0 -or -not $Key) { throw "Master key generation failed." }
    Set-Content -Path $KeyPath -Value $Key.Trim() -Encoding ascii
    Write-Host "[OK] Master key created: $KeyPath (keep it safe)"
  }
} finally {
  Pop-Location
}

Write-Host ""
Write-Host "[OK] Install complete: $TargetDir"
Write-Host "  Web UI     : cd $TargetDir; node src\web\server.mjs   (http://127.0.0.1:7788)"
Write-Host "  MCP server : cd $TargetDir; node src\server.js"
