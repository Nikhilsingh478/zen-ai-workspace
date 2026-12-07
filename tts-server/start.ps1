# Starts the JARVIS Kokoro-82M TTS sidecar. (Keep this file ASCII-only:
# Windows PowerShell 5.1 misreads UTF-8 without a BOM.)
# Override settings before running, e.g.:
#   $env:KOKORO_VOICE = "bm_daniel"; .\tts-server\start.ps1
param(
    [string]$Root = "D:\jarvis-tts"   # venv + models live here (C: is nearly full)
)

$python = Join-Path $Root ".venv\Scripts\python.exe"
if (-not (Test-Path $python)) {
    Write-Error "Python venv not found at $python - see tts-server/README.md for setup."
    exit 1
}

# Keep model downloads and temp files off the system drive.
if (-not $env:KOKORO_MODEL_DIR) { $env:KOKORO_MODEL_DIR = Join-Path $Root "kokoro-models" }
if (-not $env:KOKORO_VOICE) { $env:KOKORO_VOICE = "bm_george" }
if (-not $env:KOKORO_LANG) { $env:KOKORO_LANG = "en-gb" }
if (-not $env:KOKORO_SPEED) { $env:KOKORO_SPEED = "1.0" }
if (-not $env:KOKORO_DEVICE) { $env:KOKORO_DEVICE = "auto" }

# Web pages allowed to use this server: local dev (any localhost port) and the
# Vercel deployment opened on this laptop. Everything else is refused.
if (-not $env:KOKORO_ALLOWED_ORIGIN_REGEX) {
    $env:KOKORO_ALLOWED_ORIGIN_REGEX = '^(https?://(localhost|127\.0\.0\.1)(:\d+)?|https://nikhilaimatrix-eta\.vercel\.app)$'
}

$env:TMP = Join-Path $Root "tmp"; $env:TEMP = $env:TMP
New-Item -ItemType Directory -Force $env:TMP, $env:KOKORO_MODEL_DIR | Out-Null

& $python (Join-Path $PSScriptRoot "server.py")
