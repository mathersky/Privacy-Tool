@echo off
setlocal
set "SETUP_DIR=%~dp0"
set "SETUP_SCRIPT=%SETUP_DIR%installer\setup_python.ps1"
if not exist "%SETUP_SCRIPT%" (
  echo Setup script is missing: "%SETUP_SCRIPT%"
  pause
  exit /b 1
)
powershell.exe -NoLogo -NoProfile -STA -ExecutionPolicy Bypass -File "%SETUP_SCRIPT%"
set "SETUP_EXIT=%ERRORLEVEL%"
if not "%SETUP_EXIT%"=="0" (
  echo.
  echo Setup failed with exit code %SETUP_EXIT%.
  pause
)
exit /b %SETUP_EXIT%
