@echo off
cd /d "%~dp0"
echo Starting Neighbor Gatherings... (close this window to stop)
start "Neighbor Gatherings server" /min node --env-file-if-exists=.env server.js
timeout /t 2 >nul
where cloudflared >nul 2>nul
if errorlevel 1 (
  echo.
  echo Running on this PC only: http://localhost:8787
  echo To let neighbors reach it from their phones, install cloudflared ^(winget install Cloudflare.cloudflared^) and run this again.
  pause
  exit /b
)
echo.
echo Look for the https://....trycloudflare.com address below. Open it, log in, and create events: the QR codes will use that address.
cloudflared tunnel --url http://localhost:8787
