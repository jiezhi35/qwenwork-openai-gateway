@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not "%NODE_EXE%"=="" (
  "%NODE_EXE%" server.mjs
  goto :eof
)
where node >nul 2>nul && (
  node server.mjs
  goto :eof
)
if exist "%ProgramFiles%\nodejs\node.exe" (
  "%ProgramFiles%\nodejs\node.exe" server.mjs
  goto :eof
)
echo [x] 没找到 node.exe
echo     装 Node.js 18+ (https://nodejs.org)，或设环境变量 NODE_EXE 指向 node.exe
pause
