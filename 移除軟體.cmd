@echo off
chcp 65001 >nul
setlocal
set "INSTALL_DIR=%LOCALAPPDATA%\Programs\PrivacyTool"
set "UNINSTALLER=%~dp0uninstaller\uninstall_privacy_tool.ps1"
set "CONSOLE_LOG=%TEMP%\PrivacyTool-uninstall-console.log"
set "REMOVAL_LOG=%TEMP%\PrivacyTool-uninstall.log"
>"%CONSOLE_LOG%" echo Removal command started at %DATE% %TIME%
if not exist "%UNINSTALLER%" (
  echo.
  echo Uninstaller is missing. Extract the full package again.
  >>"%CONSOLE_LOG%" echo Missing uninstaller: "%UNINSTALLER%"
  pause
  exit /b 1
)
echo Opening the uninstall confirmation window...
>>"%CONSOLE_LOG%" echo Starting PowerShell uninstaller: "%UNINSTALLER%"
powershell.exe -NoLogo -NoProfile -STA -ExecutionPolicy Bypass -File "%UNINSTALLER%" -InstallDir "%INSTALL_DIR%" >>"%CONSOLE_LOG%" 2>&1
set "UNINSTALL_EXIT=%ERRORLEVEL%"
>>"%CONSOLE_LOG%" echo PowerShell exit code: %UNINSTALL_EXIT%
if not "%UNINSTALL_EXIT%"=="0" (
  echo.
  echo Uninstall was not completed. Review the message above.
  echo Diagnostic log: "%CONSOLE_LOG%"
  type "%CONSOLE_LOG%"
  if exist "%REMOVAL_LOG%" type "%REMOVAL_LOG%"
  pause
)
exit /b %UNINSTALL_EXIT%
