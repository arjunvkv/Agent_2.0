@echo off
title Proxima Agent 2.0
cd /d "%~dp0"

:: Store paths early (avoids quoting issues inside start commands)
set "ROOT_DIR=%~dp0"
set "FRONTEND_DIR=%~dp0frontend"

echo =====================================================
echo   Proxima Agent 2.0 — Starting Stack
echo =====================================================
echo.

:: ─── Kill any leftovers ────────────────────────────────
echo [1/5] Cleaning up previous processes...
taskkill /f /fi "WINDOWTITLE eq Proxima Backend*" >nul 2>&1
taskkill /f /fi "WINDOWTITLE eq Proxima Frontend*" >nul 2>&1
timeout /t 1 /nobreak >nul

:: ─── Check Python ───────────────────────────────────────
echo [2/5] Checking Python...
python --version >nul 2>&1
if %ERRORLEVEL% neq 0 (
    echo   ! Python not found. Please install Python 3.11+.
    pause
    exit /b 1
)
for /f "delims=" %%v in ('python --version') do echo   + %%v

:: ─── Start Backend ──────────────────────────────────────
echo [3/5] Starting Python Orchestrator (port 8080)...
start "Proxima Backend" cmd /c "title Proxima Backend && cd /d %ROOT_DIR% && python -m uvicorn backend.server:app --host 127.0.0.1 --port 8080 --reload"

:: ─── Wait for backend ───────────────────────────────────
echo [4/5] Waiting for backend to be ready...
:wait_backend
timeout /t 2 /nobreak >nul
python -c "import httpx, sys; sys.exit(0 if httpx.get('http://127.0.0.1:8080/api/health', timeout=2).status_code == 200 else 1)" >nul 2>&1
if %ERRORLEVEL% equ 0 goto backend_ready
goto wait_backend
:backend_ready
echo   + Backend healthy on http://127.0.0.1:8080

:: ─── Start Frontend ─────────────────────────────────────
echo [5/5] Starting Frontend (port 5173)...
start "Proxima Frontend" cmd /c "title Proxima Frontend && cd /d %FRONTEND_DIR% && npx vite --host 127.0.0.1 --port 5173"

:: Wait briefly then open browser
timeout /t 3 /nobreak >nul
start http://127.0.0.1:5173

echo.
echo =====================================================
echo   Proxima Agent 2.0 is running!
echo =====================================================
echo.
echo   Frontend:  http://127.0.0.1:5173
echo   Backend:   http://127.0.0.1:8080/api/health
echo   WebSocket: ws://127.0.0.1:8080/ws/stream
echo.
echo   Two windows should be open:
echo     - "Proxima Backend"  (uvicorn on port 8080)
echo     - "Proxima Frontend" (Vite on port 5173)
echo.
echo   To stop everything, close the server windows
echo   or run:  stop_proxima.bat
echo.
echo   Note: The full lifecycle needs Proxima API (port 3210)
echo   and LLM Mediator (port 8081) to be running.
echo   Without them, tasks will report "FAILED" gracefully.
echo.
echo =====================================================
echo.
echo   Press any key to close this window
echo   (servers will continue running in background)...
pause >nul
