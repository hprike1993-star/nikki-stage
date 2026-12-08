@echo off
rem ---- No delayed expansion here: an exclamation mark in the project path would get eaten by it
setlocal
cd /d "%~dp0"
set PORT=18920
rem ---- Server and tools read NIKKI_STAGE_PORT; keep it the same as PORT above
set "NIKKI_STAGE_PORT=%PORT%"

rem ---- Where is node?
rem ---- 1) runtime\node.exe next to this file   2) whatever is in PATH
set "NODE="
if exist "%~dp0runtime\node.exe" (
  set "NODE=%~dp0runtime\node.exe"
  goto checkNode
)
for /f "delims=" %%i in ('where node 2^>nul') do (
  set "NODE=%%i"
  goto checkNode
)
goto noNode

:checkNode
"%NODE%" -v >nul 2>nul
if errorlevel 1 goto badNode

echo ==========================================
echo   NikkiStage  Birthday Stage Controller
echo   Control : http://127.0.0.1:%PORT%/
echo   Screen  : http://127.0.0.1:%PORT%/screen
echo ==========================================

netstat -ano | findstr ":%PORT% " | findstr LISTENING >nul
if not errorlevel 1 (
  rem ---- 端口被占：先问清楚跑着的是不是这一版。旧进程最坑人——
  rem ---- 代码换了、界面还是老的，怎么查都查不出原因。
  rem ---- If ANOTHER program holds the port, stop and say so instead of killing it.
  "%NODE%" "tools\vercheck.js"
  if errorlevel 3 goto portBusy
  if errorlevel 2 (
    echo [INFO] Running server is an older build. Restarting it.
    for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":%PORT% " ^| findstr LISTENING') do taskkill /F /PID %%a >nul 2>nul
    ping -n 2 127.0.0.1 >nul 2>nul
    goto launch
  )
  echo [WARN] Port %PORT% already in use. Reusing existing server.
  goto openwin
)

:launch
start "NikkiStage Server" "%NODE%" "app\server.js"
ping -n 3 127.0.0.1 >nul 2>nul

:openwin
start "" "http://127.0.0.1:%PORT%/"
call "%~dp0open_screen.bat"
exit /b 0

:portBusy
echo [ERROR] Port %PORT% is used by another program. NikkiStage will not start.
echo         Close that program, or set another port in start.bat.
pause
exit /b 1

:noNode
echo [ERROR] Node.js not found.
echo         Put node.exe into the "runtime" folder next to this file,
echo         or install Node.js LTS from https://nodejs.org
pause
exit /b 1

:badNode
echo [ERROR] Found node but it will not run: "%NODE%"
echo         If it is the bundled one, re-copy the runtime folder.
pause
exit /b 1
