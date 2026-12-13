@echo off
chcp 65001 >nul
set TARGET=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\QwenWorkProxy.vbs
if exist "%TARGET%" del /f /q "%TARGET%" && echo 已取消开机自启
pause
