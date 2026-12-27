@echo off
rem Starts the local server (if it is not already running) and opens the terminal in the browser.
cd /d "%~dp0"
where python >nul 2>nul || (echo Python 3 is needed: https://www.python.org/downloads/ & pause & exit /b 1)
powershell -NoProfile -Command "try { (New-Object Net.Sockets.TcpClient('127.0.0.1', 8080)).Close(); exit 0 } catch { exit 1 }"
if errorlevel 1 (
  start "Kilotty - server (close this window to stop it)" /min python serve.py 8080
  timeout /t 1 /nobreak >nul
)
start "" "http://127.0.0.1:8080/nativo/index.html"
