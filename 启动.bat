@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0"

rem --- 0) Clear leftover Electron env: otherwise electron runs as plain Node (ipcMain undefined) ---
set "ELECTRON_RUN_AS_NODE="

rem --- 1) Use system Node + npm if both available ---
where node >nul 2>nul
if errorlevel 1 goto FIND_BUNDLED
where npm >nul 2>nul
if errorlevel 1 goto FIND_BUNDLED
goto RUN

rem --- 2) Otherwise use WorkBuddy bundled Node (pick a version dir that actually has npm.cmd) ---
:FIND_BUNDLED
set "NODE_DIR="
for /d %%D in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do (
  if exist "%%~D\npm.cmd" set "NODE_DIR=%%~D"
)
if not defined NODE_DIR (
  echo [ERROR] Node.js not found. Please install Node.js from nodejs.org
  pause
  exit /b 1
)
set "PATH=%NODE_DIR%;%PATH%"
echo [INFO] Using WorkBuddy Node: %NODE_DIR%

:RUN
echo [INFO] Starting ESD Desktop Tool...
echo [INFO] If no hardware connected, click Monitor Mode in the window.
call npm start

if errorlevel 1 (
  echo.
  echo [ERROR] Failed to start. See README.md for help.
  pause
)
