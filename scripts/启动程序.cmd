@echo off
cd /d "%~dp0.." || exit /b 1
powershell -NoProfile -ExecutionPolicy Bypass -Command ". .\scripts\dev-env.ps1; npm run desktop:dev"
