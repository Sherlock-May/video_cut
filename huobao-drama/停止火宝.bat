@echo off
chcp 65001 >nul
echo 正在停止火宝短剧独立常驻服务...
schtasks /end /tn "HuobaoDramaServer" >nul 2>&1
powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'huobao-daemon\.ps1|huobao-drama\\backend.*src/index\.ts|tsx.*src/index\.ts' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
echo 已停止。需要再次使用时双击「启动火宝.bat」即可。
timeout /t 2 /nobreak >nul
