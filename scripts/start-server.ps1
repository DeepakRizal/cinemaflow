$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

if (-not (Test-Path ".env")) {
  Write-Warning ".env file not found. Copy .env.example to .env and add your GEMINI_API_KEY first."
}

Write-Host "Starting CinemaFlow local backend on 127.0.0.1:47831..." -ForegroundColor Cyan
npm run start -w apps/server

