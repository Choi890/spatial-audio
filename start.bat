@echo off
chcp 65001 >nul
cd /d "%~dp0"

set "NODE=node"
where node >nul 2>nul
if errorlevel 1 (
  if exist "%ProgramFiles%\nodejs\node.exe" (
    set "NODE=%ProgramFiles%\nodejs\node.exe"
  ) else (
    echo Node.js를 찾을 수 없습니다. https://nodejs.org 에서 설치한 뒤 다시 실행하세요.
    pause
    exit /b 1
  )
)

"%NODE%" server.js
if errorlevel 1 (
  echo.
  echo 서버를 시작하지 못했습니다. 위 메시지를 확인하세요.
  pause
)
