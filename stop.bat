@echo off
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
 "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" ^| Where-Object { $_.CommandLine -like '*server.mjs*' } ^| ForEach-Object { Write-Host ('kill ' + $_.ProcessId); Stop-Process -Id $_.ProcessId -Force }"
