# JARVIS voice — Kokoro-82M TTS (local)

JARVIS speaks with [Kokoro-82M](https://github.com/thewh1teagle/kokoro-onnx) (`kokoro-onnx`, Apache-2.0), running locally via ONNX Runtime. Nothing is sent to a paid TTS service, and it leaves your RTX 2050 VRAM free.

- **If the server is running:** JARVIS uses the Kokoro neural voice (`bm_george` by default).
- **If it isn't (or it fails):** JARVIS falls back to the browser voice. Text replies are never affected.

## Daily use

```powershell
cd C:\Users\neels\Desktop\ai_matrix
.\tts-server\start.ps1
```

Wait for `Warm-up done` (~1–3 s), keep the window open, then use JARVIS as normal (`npm run dev`).
Close the window to stop it.

If PowerShell blocks the script, run once: `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.

## Where things live (all outside the repo, on D:)

| Path | What |
| --- | --- |
| `D:\jarvis-tts\.venv` | Python 3.11 environment (`kokoro-onnx` + FastAPI) |
| `D:\jarvis-tts\kokoro-models` | `kokoro-v1.0.onnx` (~310 MB) + `voices-v1.0.bin` (~27 MB) |

## Available male JARVIS voices

Set `KOKORO_VOICE` before running `start.ps1`:

- `bm_george` (default) — British male, warm & authoritative
- `bm_daniel` — British male, crisp & clear
- `bm_lewis` — British male, deeper tone
- `am_michael` / `am_adam` — American male (set `$env:KOKORO_LANG = "en-us"`)

Example:
```powershell
$env:KOKORO_VOICE = "bm_daniel"; .\tts-server\start.ps1
```

## Settings (optional, set before `start.ps1`)

| Variable | Default | Effect |
| --- | --- | --- |
| `KOKORO_VOICE` | `bm_george` | Voice ID from `voices-v1.0.bin` |
| `KOKORO_LANG` | `en-gb` | Phonemizer language (`en-gb` for `bm_*`, `en-us` for `am_*`) |
| `KOKORO_SPEED` | `1.0` | Speech rate (`0.5`–`2.0`) |
| `KOKORO_DEVICE` | `auto` | `auto`, `cuda` (RTX 2050 GPU), or `cpu` |
| `KOKORO_MODEL_DIR` | `D:\jarvis-tts\kokoro-models` | Directory storing ONNX model & voices |
| `KOKORO_HOST` | `127.0.0.1` | Bind host |
| `KOKORO_PORT` | `8765` | Port the app talks to |
| `KOKORO_MAX_CHARS` | `1000` | Max characters per `/tts` request |
| `KOKORO_ALLOWED_ORIGIN_REGEX` | localhost + Vercel URL | Allowed web origins |

The app side needs `VITE_KOKORO_URL=http://127.0.0.1:8765` in `.env` (restart `npm run dev` after changing it). Leave it unset to disable local Kokoro TTS.

## Fresh install (new machine)

```powershell
py -3.11 -m venv D:\jarvis-tts\.venv
D:\jarvis-tts\.venv\Scripts\python -m pip install -r tts-server\requirements.txt
.\tts-server\start.ps1    # first start downloads ~337 MB of model files
```

## Using it from the deployed site (https://nikhilaimatrix-eta.vercel.app)

1. Vercel → Project → Settings → Environment Variables:
   - Remove `VITE_CHATTERBOX_URL`
   - Add `VITE_KOKORO_URL` = `http://127.0.0.1:8765` (Production), then redeploy.
2. Start the server locally (`.\tts-server\start.ps1`).
3. First visit: if Chrome asks to let the site access devices on your local network, click Allow.

## API

- `GET /health` → `{"status": "ready" | "loading" | "error", "model": "kokoro-v1.0", ...}`
- `POST /tts` with `{"text": "...", "voice": "bm_george", "speed": 1.0}` (overrides optional) → `audio/wav`
