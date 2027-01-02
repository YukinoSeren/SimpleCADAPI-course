@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set "PY=@PYTHONW@"
if not exist "%PY%" (
  echo SimpleCAD requires Python 3.13 at the deployment path.
  pause
  exit /b 1
)
start "" /D "%~dp0." "%PY%" -BSI -X utf8 "%~dp0desktop\main.py"
