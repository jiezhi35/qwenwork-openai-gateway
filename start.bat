@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul || (echo 没找到 node，请先装 Node.js 18+ 并加入 PATH & pause & exit /b 1)
node server.mjs
pause
