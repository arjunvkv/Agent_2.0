@echo off
REM Proxima Agent 2.0 — Discord Bot Launcher
REM
REM Pre-requisites:
REM   1. Create a Discord bot at https://discord.com/developers/applications
REM   2. Copy its token
REM   3. Set DISCORD_BOT_TOKEN env var OR edit the line below
REM   4. Invite the bot to your server (scope: applications.commands + bot)
REM
REM Run this script to start the bot.

setlocal

REM --- EDIT THESE: ---
set DISCORD_BOT_TOKEN=
set DISCORD_GUILD_ID=

if "%DISCORD_BOT_TOKEN%"=="" (
    echo ERROR: DISCORD_BOT_TOKEN is not set.
    echo.
    echo To set it temporarily:
    echo   set DISCORD_BOT_TOKEN=your_token_here
    echo   run_discord_bot.bat
    echo.
    echo Optional - restrict to one server:
    echo   set DISCORD_GUILD_ID=123456789
    pause
    exit /b 1
)

cd /d "%~dp0"

echo [Proxima Discord Bot]
echo Starting bot...
python -m backend.discord_bot

if %ERRORLEVEL% neq 0 (
    echo Bot exited with error code %ERRORLEVEL%
    pause
)
