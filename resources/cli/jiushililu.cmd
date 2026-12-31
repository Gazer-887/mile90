@echo off
setlocal
set "ELECTRON_RUN_AS_NODE=1"
"%~dp0九十里路.exe" "%~dp0resources\app.asar\out\cli\bin.js" %*
exit /b %ERRORLEVEL%
