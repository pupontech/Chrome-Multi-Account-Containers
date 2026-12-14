@echo off
rem Double-click to install or update Multi-Account Containers in Chrome or Edge.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-windows.ps1" %*
echo.
pause
