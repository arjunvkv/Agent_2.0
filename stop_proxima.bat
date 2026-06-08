@echo off
title Proxima Agent 2.0 — Stopper
cd /d "%~dp0"

echo Stopping Proxima Agent 2.0 services...

:: Kill the server windows by title
taskkill /f /fi "WINDOWTITLE eq Proxima Backend*" >nul 2>&1
if %ERRORLEVEL% equ 0 (echo   + Backend stopped) else (echo   - Backend was not running)

taskkill /f /fi "WINDOWTITLE eq Proxima Frontend*" >nul 2>&1
if %ERRORLEVEL% equ 0 (echo   + Frontend stopped) else (echo   - Frontend was not running)

:: Also kill any lingering uvicorn or vite processes
taskkill /f /im "uvicorn" >nul 2>&1
taskkill /f /im "node.exe" /fi "CPUTIME gt 00:00:05" >nul 2>&1

echo.
echo All services stopped.
timeout /t 2 /nobreak >nul
