param(
  [string]$ExtensionId = "",
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$DataDir = Join-Path $RepoRoot "apps\server\data"
$ManifestPath = Join-Path $DataDir "com.cinemaflow.host.json"
$CmdPath = Join-Path $DataDir "cinemaflow-native-host.cmd"
$NativeHostJs = Join-Path $RepoRoot "apps\server\dist\native-host.js"

$RegistryPaths = @(
  "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.cinemaflow.host",
  "HKCU:\Software\Chromium\NativeMessagingHosts\com.cinemaflow.host",
  "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.cinemaflow.host"
)

if ($Uninstall) {
  foreach ($regPath in $RegistryPaths) {
    if (Test-Path $regPath) {
      Remove-Item -Path $regPath -Force
    }
  }
  if (Test-Path $ManifestPath) { Remove-Item -Path $ManifestPath -Force }
  if (Test-Path $CmdPath) { Remove-Item -Path $CmdPath -Force }
  Write-Host "CinemaFlow Native Messaging host uninstalled cleanly." -ForegroundColor Yellow
  exit 0
}

if (-not (Test-Path $NativeHostJs)) {
  Write-Host "Building CinemaFlow backend so native-host.js exists..." -ForegroundColor Cyan
  Set-Location $RepoRoot
  npm run build -w packages/shared
  npm run build -w apps/server
}

$NodeCmd = (Get-Command node -ErrorAction Stop).Source
New-Item -ItemType Directory -Path $DataDir -Force | Out-Null

if (-not $ExtensionId) {
  throw "Please pass your Chrome extension ID: .\scripts\install-native-host.ps1 -ExtensionId <your-32-char-id>"
}

$Ids = $ExtensionId.Split(',') | ForEach-Object { $_.Trim().ToLower() } | Where-Object { $_ -match '^[a-p]{32}$' }
if ($Ids.Count -eq 0) {
  throw "Invalid Chrome Extension ID '$ExtensionId'. Expected 32 lowercase characters (a-p)."
}

$Origins = $Ids | ForEach-Object { "chrome-extension://$_/" }

# Write CMD launcher using exact resolved Node.js executable path so Chrome finds it cleanly outside shells
$CmdBody = "@echo off`r`n`"$NodeCmd`" `"$NativeHostJs`" %*`r`n"
Set-Content -Path $CmdPath -Value $CmdBody -Encoding Ascii -NoNewline

$ManifestObj = [ordered]@{
  name = "com.cinemaflow.host"
  description = "CinemaFlow Local Subtitle Engine Launcher"
  path = $CmdPath
  type = "stdio"
  allowed_origins = @($Origins)
}
$ManifestJson = $ManifestObj | ConvertTo-Json -Depth 4
Set-Content -Path $ManifestPath -Value $ManifestJson -Encoding Utf8

foreach ($regPath in $RegistryPaths) {
  New-Item -Path $regPath -Force | Out-Null
  Set-Item -Path $regPath -Value $ManifestPath
}

Write-Host "CinemaFlow Native Messaging host installed successfully!" -ForegroundColor Green
Write-Host "Allowed origins: $($Origins -join ', ')"
Write-Host "Manifest: $ManifestPath"
