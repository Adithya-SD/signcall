@echo off
rem Runs GestureOS from source. The single-file GestureOS.exe needs none of
rem this; use it if you have it. This is for a machine with Node installed
rem where you want the actual source running.
setlocal
cd /d "%~dp0"

if not exist node_modules (
  echo Installing dependencies. This happens once and takes a minute...
  call npm install --omit=optional
  if errorlevel 1 (
    echo.
    echo npm install failed. Is Node installed?  node --version
    pause
    exit /b 1
  )
)

rem Start the server first, then open the browser once it actually answers.
rem Opening straight away lands on "cannot reach this page", and the natural
rem reaction is to assume it is broken rather than to press refresh.
start "GestureOS server" /min cmd /c "node server\index.js & pause"

rem The server moves to the next free port when 8080 is taken, so waiting on
rem 8080 alone would sit here for thirty seconds and then declare a failure
rem while the thing is running perfectly well one port over.
echo Waiting for the server...
set "PORT="
set /a tries=0
:wait
set /a tries+=1
for %%p in (8080 8081 8082 8083 8084) do (
  if not defined PORT (
    powershell -NoProfile -Command "try{ (New-Object Net.Sockets.TcpClient('127.0.0.1',%%p)).Close(); exit 0 } catch { exit 1 }" >nul 2>&1
    if not errorlevel 1 set "PORT=%%p"
  )
)
if defined PORT goto ready
if %tries% GEQ 30 goto giveup
timeout /t 1 /nobreak >nul
goto wait

:ready
echo Opening http://localhost:%PORT%
start "" http://localhost:%PORT%
exit /b 0

:giveup
echo.
echo The server did not come up on 8080-8084.
echo Check the server window that just opened for what went wrong.
pause
exit /b 1
