@echo off
echo Starting Proxima IDE Development Environment...
echo.
echo Make sure Proxima Desktop is running on localhost:3210
echo.
echo Starting Backend (port 4000)...
start cmd /k "cd /d %~dp0..\backend && npm install && node --watch server.js"
echo Starting Frontend (port 5173)...
start cmd /k "cd /d %~dp0..\frontend && npm install && npx vite"
echo.
echo Proxima IDE is starting up!
echo Backend: http://localhost:4000
echo Frontend: http://localhost:5173
