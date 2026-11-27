@echo off
chcp 65001 >nul
title Bac a sable Gemini - installation
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0installer\installer.ps1" %*
