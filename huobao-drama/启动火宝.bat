@echo off
chcp 65001 >nul
echo 正在检查火宝短剧服务 (http://localhost:5679)...

powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:5679/api/v1/health' -TimeoutSec 2; if ($r.StatusCode -eq 200) { exit 0 } else { exit 1 } } catch { exit 1 }"
if %ERRORLEVEL%==0 (
  echo 火宝服务已在运行，正在打开浏览器...
  start "" "http://localhost:5679"
  exit /b 0
)

echo 正在后台拉起火宝独立常驻服务...
schtasks /run /tn "HuobaoDramaServer" >nul 2>&1
if not %ERRORLEVEL%==0 (
  powershell -NoProfile -WindowStyle Hidden -Command "Start-Process powershell.exe -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','D:\dj\huobao-drama\scripts\huobao-daemon.ps1'"
)

for /L %%i in (1,1,15) do (
  timeout /t 1 /nobreak >nul
  powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:5679/api/v1/health' -TimeoutSec 2; if ($r.StatusCode -eq 200) { exit 0 } else { exit 1 } } catch { exit 1 }"
  if not errorlevel 1 (
    echo 火宝短剧已就绪！正在打开浏览器...
    start "" "http://localhost:5679"
    exit /b 0
  )
)

echo 启动超时，请查看日志：D:\dj\huobao-drama\data\huobao-server.log
pause
