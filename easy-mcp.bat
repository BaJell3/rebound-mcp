@echo off
rem durci: without a folder, upstream exposed this tool's own folder (the AI could rewrite server.js).
if "%~1"=="" (
  echo Glisse un dossier de projet sur ce raccourci pour le partager avec Gemini.
  pause
  exit /b 1
)
cd /d "%~dp0"
node easy-mcp.js %*
pause
