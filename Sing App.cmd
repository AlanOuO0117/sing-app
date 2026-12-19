@echo off
rem Double-click to start Sing App (the Electron window starts the Python backend itself).
cd /d "%~dp0frontend"
if not exist "dist\index.html" call npm run build
start "" "node_modules\electron\dist\electron.exe" .
