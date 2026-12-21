@echo off
setlocal
rem Double-click launcher for Windows: runs scripts\start.mjs and keeps the window open on failure.
node "%~dp0scripts\start.mjs" %*
set "code=%errorlevel%"
if not "%code%"=="0" pause
exit /b %code%
