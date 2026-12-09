@echo off
chcp 65001 >nul
set TARGET=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\QwenWorkProxy.vbs
copy /y "%~dp0start-hidden.vbs" "%TARGET%" >nul
echo [ok] 已加入开机自启: %TARGET%
pause
