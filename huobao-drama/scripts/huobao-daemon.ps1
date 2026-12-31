$ErrorActionPreference = 'Continue'
$mutexName = 'Local\HuobaoDramaServer_5679_Mutex'
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, $mutexName, [ref]$createdNew)
if (-not $createdNew) {
  exit 0
}

try {
  $backendDir = 'D:\dj\huobao-drama\backend'
  $logPath = 'D:\dj\huobao-drama\data\huobao-server.log'
  New-Item -ItemType Directory -Force -Path (Split-Path $logPath) | Out-Null

  $env:NODE_USE_ENV_PROXY = '1'
  $env:HTTP_PROXY = 'http://127.0.0.1:7890'
  $env:HTTPS_PROXY = 'http://127.0.0.1:7890'
  $env:NO_PROXY = '127.0.0.1,localhost'
  $env:PORT = '5679'

  Set-Location $backendDir

  while ($true) {
    if ((Test-Path $logPath) -and ((Get-Item $logPath).Length -gt 5MB)) {
      Move-Item -Force $logPath ($logPath + '.old')
    }
    $ts = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
    Add-Content -Path $logPath -Value "=== [$ts] Starting Huobao Drama server on http://localhost:5679 ==="
    & node --import tsx src/index.ts *>> $logPath
    $exitCode = $LASTEXITCODE
    $tsEnd = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
    Add-Content -Path $logPath -Value "=== [$tsEnd] Server exited (code=$exitCode), restarting in 3s ==="
    Start-Sleep -Seconds 3
  }
} finally {
  $mutex.ReleaseMutex() | Out-Null
  $mutex.Dispose()
}
