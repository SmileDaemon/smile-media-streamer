@echo off
rem Runs Smile Media Streamer as a desktop app from the source folder.
rem (Or just double-click the SmileMediaStreamer-*-portable.exe in the dist folder; no Node.js needed for that.)
cd /d "%~dp0"
if exist "node_modules\electron\dist\electron.exe" (
  start "" "node_modules\electron\dist\electron.exe" .
) else (
  echo Desktop runtime not installed. Run:  npm install
  pause
)
