@echo off
setlocal
set "action="
for %%A in (start stop status check test usage) do if /i "%~1"=="%%A" set "action=%%A"
if defined action goto run
echo Kirara - chat assistant
echo.
choice /C 123456 /N /M "1 Start   2 Status   3 Stop   4 Check access   5 Run tests   6 API usage   "
if errorlevel 255 exit /b 1
if errorlevel 1 set "action=start"
if errorlevel 2 set "action=status"
if errorlevel 3 set "action=stop"
if errorlevel 4 set "action=check"
if errorlevel 5 set "action=test"
if errorlevel 6 set "action=usage"
if not defined action exit /b 1

:run
powershell.exe -NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0Kirara.ps1" -Action %action%
set "result=%errorlevel%"
if "%~1"=="" pause
exit /b %result%
