<#
.SYNOPSIS
  Installs (or updates) Multi-Account Containers for Chrome or Edge on this Windows PC.

.DESCRIPTION
  Copies the extension to %LOCALAPPDATA%\MultiAccountContainers, puts that folder path on the
  clipboard and opens the browser's extensions page. Chrome and Edge only accept extensions from
  outside their stores through "Load unpacked", so the last three clicks are yours:
    1. Turn on "Developer mode".
    2. Click "Load unpacked".
    3. Paste the folder path (Ctrl+V) and press Select Folder.
  Running it again later updates the files; then press the extension's reload button.

.PARAMETER Browser
  chrome, edge, or auto (the default browser, else Chrome, else Edge).
#>
param(
    [ValidateSet('auto', 'chrome', 'edge')]
    [string]$Browser = 'auto'
)

$ErrorActionPreference = 'Stop'
$source = $PSScriptRoot
$target = Join-Path $env:LOCALAPPDATA 'MultiAccountContainers'

$parts = 'manifest.json', 'background', 'content', 'popup', 'icons', 'hold', 'LICENSE'
foreach ($part in $parts) {
    if (-not (Test-Path (Join-Path $source $part))) { throw "Missing '$part' next to this script. Run it from the extension folder." }
}

New-Item -ItemType Directory -Force -Path $target | Out-Null
foreach ($part in $parts) {
    $dest = Join-Path $target $part
    if (Test-Path $dest) { Remove-Item -Recurse -Force -Path $dest }
    Copy-Item -Recurse -Force -Path (Join-Path $source $part) -Destination $target
}
Write-Host "Extension files copied to $target" -ForegroundColor Green

$chrome = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1
$edge = @(
    "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if ($Browser -eq 'auto') {
    $progId = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice' -ErrorAction SilentlyContinue).ProgId
    if ($progId -like 'MSEdge*' -and $edge) { $Browser = 'edge' }
    elseif ($chrome) { $Browser = 'chrome' }
    elseif ($edge) { $Browser = 'edge' }
    else { throw 'Neither Chrome nor Edge was found.' }
}

Set-Clipboard -Value $target

if ($Browser -eq 'edge') {
    if (-not $edge) { throw 'Edge was not found.' }
    Start-Process -FilePath $edge -ArgumentList 'edge://extensions/'
    $toggle = 'Turn on "Developer mode" (left side, near the bottom).'
} else {
    if (-not $chrome) { throw 'Chrome was not found.' }
    Start-Process -FilePath $chrome -ArgumentList 'chrome://extensions/'
    $toggle = 'Turn on "Developer mode" (top right).'
}

Write-Host ''
Write-Host "The extensions page is opening. If it did not, type $(if ($Browser -eq 'edge') { 'edge' } else { 'chrome' })://extensions in the address bar." -ForegroundColor Cyan
Write-Host "  1. $toggle"
Write-Host '  2. Click "Load unpacked".'
Write-Host "  3. Paste the folder path (already copied: $target) and click Select Folder."
Write-Host ''
Write-Host 'Already installed? Click the reload arrow on the Multi-Account Containers card instead.'
Write-Host 'Then pin the extension: puzzle-piece icon in the toolbar > pin "Multi-Account Containers".'
