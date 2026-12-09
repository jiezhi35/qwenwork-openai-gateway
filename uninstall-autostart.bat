@echo off
chcp 65001 >nul
set TARGET=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\QwenWorkProxy.vbs
if exist "%TARGET%" ( del /f /q "%TARGET%" & echo [ok] 已取消开机自启 ) else ( echo [-] 本来就没装 )
pause
