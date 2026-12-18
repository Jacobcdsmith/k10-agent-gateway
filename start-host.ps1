# Start the K10 gateway with a separate, host-local coding agent.
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

if (-not $env:K10_FILESYSTEM_ROOT) {
  $env:K10_FILESYSTEM_ROOT = Join-Path $PSScriptRoot "workspace"
}
New-Item -ItemType Directory -Force $env:K10_FILESYSTEM_ROOT | Out-Null
$env:K10_OLLAMA_URL = "http://127.0.0.1:11434"
$env:K10_LOCAL_MODEL = "qwen2.5-coder:3b"
$env:OLLAMA_HOST = "127.0.0.1:11434"
$env:OLLAMA_NO_CLOUD = "1"

if (-not (Test-Path "logs")) { New-Item -ItemType Directory "logs" | Out-Null }
$ollamaExe = Join-Path $env:LOCALAPPDATA "Programs\Ollama\ollama.exe"
if (-not (Test-Path $ollamaExe)) { throw "Ollama executable not found: $ollamaExe" }

# Restart the service every launch so the loopback bind and no-cloud
# setting are guaranteed, regardless of how the desktop app was started.
Write-Host "Starting isolated local inference service..."
Get-CimInstance Win32_Process | Where-Object { $_.Name -like "ollama*" } | ForEach-Object {
  Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
}
Start-Sleep -Seconds 2
Start-Process -FilePath $ollamaExe -ArgumentList "serve" -WindowStyle Hidden | Out-Null

$ready = $false
for ($i = 0; $i -lt 45; $i++) {
  Start-Sleep -Seconds 1
  try {
    $tags = Invoke-RestMethod -Uri "http://127.0.0.1:11434/api/tags" -TimeoutSec 2
    $ready = $true
    break
  } catch {}
}
if (-not $ready) { throw "Local Ollama API did not become ready on loopback." }

$listeners = @(Get-NetTCPConnection -State Listen -LocalPort 11434 -ErrorAction SilentlyContinue)
$unsafe = @($listeners | Where-Object { $_.LocalAddress -notin @("127.0.0.1", "::1") })
if ($unsafe.Count -gt 0) { throw "Ollama is still listening on a non-loopback interface. Refusing to start the K10 gateway." }

$modelFound = @($tags.models | Where-Object { $_.name -eq $env:K10_LOCAL_MODEL }).Count -gt 0
if (-not $modelFound) { throw "Required local model '$env:K10_LOCAL_MODEL' is not installed. No cloud model fallback is configured." }

Write-Host "LOCAL INFERENCE: $env:K10_LOCAL_MODEL via 127.0.0.1:11434 (cloud features disabled)"
Write-Host "PROJECT ROOT: $env:K10_FILESYSTEM_ROOT"
Write-Host "K10 receives job controls only. Project files and model output remain local."
Write-Host "Filesystem MCP exposure is disabled."
Write-Host "Gateway: 31 tools (17 core + memory 9 + sequential-thinking 1 + local-agent 4)."
Write-Host "Make sure the CLOUD gateway is stopped first - only one connection per endpoint."

$endpoint = Read-Host "Paste the full XiaoZhi MCP endpoint URL (wss://...?token=...)"
if (-not $endpoint) { Write-Host "Nothing pasted. Aborting."; exit 1 }

Write-Host "Starting. Log: logs\gateway.log   Stop: Ctrl+C"
Write-Host "After connection, wake the K10 with a fresh session: 'Hi ESP'."
Write-Host "Ask K10 to call local_agent_submit, then local_agent_status with the returned job ID."
$endpoint | node gateway.mjs --token-stdin 2>&1 | Tee-Object -FilePath "logs\gateway.log" -Append
