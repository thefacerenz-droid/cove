@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed.
  echo Get the LTS build from https://nodejs.org and run this again.
  pause
  exit /b 1
)

if not exist node_modules (
  echo Installing dependencies...
  call npm install
  if errorlevel 1 (
    echo Install failed.
    pause
    exit /b 1
  )
)

if not exist "%~dp0cloudflared.exe" (
  echo Downloading cloudflared...
  powershell -NoProfile -Command "Invoke-WebRequest -Uri 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' -OutFile '%~dp0cloudflared.exe'"
  if not exist "%~dp0cloudflared.exe" (
    echo Download failed. Check the connection and try again.
    pause
    exit /b 1
  )
)

start "cove server" cmd /c "npm start"
timeout /t 4 >nul

echo.
echo Starting the public tunnel. Your https link appears below in a few seconds.
echo Keep this window open - closing it takes the site offline.
echo.
"%~dp0cloudflared.exe" tunnel --url http://localhost:8787 --no-autoupdate
pause
