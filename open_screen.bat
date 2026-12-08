@echo off
setlocal
set PROJ=%~dp0
set PORT=18920

rem ---- Second display origin. Default 1920,0 (screen 2 is right of screen 1). ----
rem ---- If screen 2 is on the left use -1920,0; for stacked layout use real size. ----
set POS=1920,0
if not "%~1"=="" set POS=%~1

set CHROME=C:\Program Files\Google\Chrome\Application\chrome.exe
if not exist "%CHROME%" set CHROME=C:\Program Files (x86)\Google\Chrome\Application\chrome.exe
if not exist "%CHROME%" set CHROME=C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe
if not exist "%CHROME%" (
  echo [WARN] Chrome/Edge not found, opening in default browser instead.
  start "" "http://127.0.0.1:%PORT%/screen"
  exit /b 0
)

start "" "%CHROME%" ^
 --app=http://127.0.0.1:%PORT%/screen ^
 --window-position=%POS% ^
 --window-size=1920,1080 ^
 --start-fullscreen ^
 --autoplay-policy=no-user-gesture-required ^
 --user-data-dir="%PROJ%data\chrome-screen" ^
 --no-first-run ^
 --no-default-browser-check ^
 --disable-features=CalculateNativeWinOcclusion

exit /b 0
