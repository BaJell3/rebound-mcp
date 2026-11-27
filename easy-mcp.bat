@echo off
rem hardened: without a folder, upstream exposed this tool's own folder (the AI could rewrite server.js).
if "%~1"=="" (
  echo Drop a project folder onto this shortcut to share it with Gemini.
  pause
  exit /b 1
)
cd /d "%~dp0"
node easy-mcp.js %*
pause
