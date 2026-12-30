@echo off
chcp 65001 >nul
setlocal
title Kronos
cd /d "%~dp0" || exit /b 1
set PYTHONUTF8=1
echo Starting Kronos, please wait...
for /f "tokens=1,* delims==" %%A in (.venv\pyvenv.cfg) do if "%%A"=="home " set "base=%%B"
if defined base set "base=%base:~1%"
if exist "%base%\python.exe" (
  set "PYTHONPATH=%CD%\.venv\Lib\site-packages"
  "%base%\python.exe" -s -u kronos_local.py %*
) else (
  ".venv\Scripts\python.exe" -u kronos_local.py %*
)
if errorlevel 1 pause
