<#
.SYNOPSIS
  Prepares docchase-backend for local development on Windows. Safe to run again.
  Run it from anywhere: it works in the docchase-backend folder (the parent of this scripts folder).
.PARAMETER PortableTools
  Downloads portable copies of PostgreSQL and Mailpit into .tools\ (about 350 MB). Nothing is installed system-wide.
.PARAMETER SkipSeed
  Does not load the demo data.
#>
param([switch]$PortableTools, [switch]$SkipSeed)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$pgVersion = '17.10-1'

function Stop-WithHelp([string]$Problem, [string]$Fix) { Write-Host "`nProblem: $Problem" -ForegroundColor Red; Write-Host "Fix:     $Fix`n" -ForegroundColor Yellow; exit 1 }
function Test-Port([int]$Port) { $c = New-Object Net.Sockets.TcpClient; try { $c.Connect('127.0.0.1', $Port); $true } catch { $false } finally { $c.Dispose() } }
function Invoke-Step([string]$Title, [scriptblock]$Action) { Write-Host "`n== $Title" -ForegroundColor Cyan; & $Action; if ($LASTEXITCODE -ne 0) { Stop-WithHelp "$Title did not finish." 'Read the message above, fix the cause and run this script again.' } }

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Stop-WithHelp 'Node.js is not installed.' 'winget install OpenJS.NodeJS.LTS   then open a new terminal' }
$node = [version]((node --version).TrimStart('v'))
if ($node -lt [version]'22.12.0') { Stop-WithHelp "Node.js $node is too old. DocChase needs 22.12 or newer." 'winget upgrade OpenJS.NodeJS.LTS' }
if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) { Stop-WithHelp 'pnpm is not installed.' 'npm install --global pnpm' }
Write-Host "Node.js $node, pnpm $(pnpm --version)"

if ($PortableTools) {
  # Invoke-WebRequest is many times slower while it draws a progress bar.
  $ProgressPreference = 'SilentlyContinue'
  $tools = Join-Path $root '.tools'; $downloads = Join-Path $tools 'dl'
  New-Item -ItemType Directory -Force $downloads | Out-Null
  if (-not (Test-Path "$tools\pgsql\bin\pg_ctl.exe")) {
    Write-Host 'Downloading PostgreSQL (about 330 MB)...'
    Invoke-WebRequest "https://get.enterprisedb.com/postgresql/postgresql-$pgVersion-windows-x64-binaries.zip" -OutFile "$downloads\pg.zip" -UseBasicParsing
    & "$env:SystemRoot\System32\tar.exe" -xf "$downloads\pg.zip" -C $tools pgsql/bin pgsql/lib pgsql/share
    if ($LASTEXITCODE -ne 0) { Stop-WithHelp 'PostgreSQL could not be unpacked.' "Delete $downloads\pg.zip and run this script again." }
    Remove-Item "$downloads\pg.zip"
  }
  if (-not (Test-Path "$tools\mailpit\mailpit.exe")) {
    Write-Host 'Downloading Mailpit...'
    New-Item -ItemType Directory -Force "$tools\mailpit" | Out-Null
    Invoke-WebRequest 'https://github.com/axllent/mailpit/releases/latest/download/mailpit-windows-amd64.zip' -OutFile "$downloads\mailpit.zip" -UseBasicParsing
    & "$env:SystemRoot\System32\tar.exe" -xf "$downloads\mailpit.zip" -C "$tools\mailpit"
    Remove-Item "$downloads\mailpit.zip"
  }
  Invoke-Step 'Starting PostgreSQL and Mailpit' { node scripts/services.mjs start }
}
if (-not (Test-Port 5432)) { Stop-WithHelp 'PostgreSQL is not running on localhost:5432.' 'Start your PostgreSQL service, or run:  pnpm setup:local -PortableTools' }
if (-not (Test-Port 1025)) { Write-Host "`nNote: Mailpit is not running on localhost:1025. Emails wait in the outbox until it is.`n      Get it with  pnpm setup:local -PortableTools  or  winget install axllent.mailpit" -ForegroundColor Yellow }

$backendEnv = Join-Path $root '.env'
if (-not (Test-Path $backendEnv)) {
  $bytes = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $secret = -join ($bytes | ForEach-Object { $_.ToString('x2') })
  $text = (Get-Content .env.example -Raw) -replace '(?m)^SESSION_SECRET=.*$', "SESSION_SECRET=$secret"
  [IO.File]::WriteAllText($backendEnv, $text)
  Write-Host 'Created .env with a new session secret. If your PostgreSQL password is not "postgres", change DATABASE_URL and TEST_DATABASE_URL in .env and run this script again.'
}
Invoke-Step 'Installing packages' { pnpm install }
Invoke-Step 'Creating databases' { pnpm db:create }
Invoke-Step 'Running migrations' { pnpm db:migrate }
if (-not $SkipSeed) {
  Write-Host "`n== Loading demo data" -ForegroundColor Cyan
  pnpm db:seed
  if ($LASTEXITCODE -ne 0) { Write-Host 'Demo data was not loaded (it may already be there). To start over: pnpm db:reset' -ForegroundColor Yellow }
}
Write-Host "`nReady. Start the backend with:  pnpm services  then  pnpm dev`n" -ForegroundColor Green
exit 0
