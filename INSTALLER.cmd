@echo off
chcp 65001 >nul
title Gemini Sandbox - Setup
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0installer\installer.ps1" %*
