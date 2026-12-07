"""
JARVIS local TTS sidecar — Kokoro-82M (kokoro-onnx, Apache-2.0).
https://github.com/thewh1teagle/kokoro-onnx

Loads the ONNX model once at startup and serves fast, low-latency speech
for the JARVIS web app:

    GET  /health  -> {"status": "ready", "model": "kokoro-v1.0", "voice": ..., "sample_rate": 24000}
    POST /tts     -> audio/wav   body: {"text": "...", "voice": optional, "speed": optional, "lang": optional}

All settings come from environment variables (see README.md).
"""

from __future__ import annotations

import asyncio
import io
import logging
import os
import shutil
import subprocess
import threading
import time
import urllib.request
import wave
from contextlib import asynccontextmanager
from typing import Optional

import numpy as np
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from kokoro_onnx import Kokoro
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

logging.basicConfig(level=logging.INFO, format="%(asctime)s [tts] %(message)s")
log = logging.getLogger("jarvis-tts")


def _env_float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, default))
    except ValueError:
        return default


# ─── Configuration ────────────────────────────────────────────────────────────

VOICE = os.environ.get("KOKORO_VOICE", "bm_george").strip() or "bm_george"
SPEED = _env_float("KOKORO_SPEED", 1.0)
LANG = os.environ.get("KOKORO_LANG", "en-gb").strip() or "en-gb"
DEVICE_PREF = os.environ.get("KOKORO_DEVICE", "auto").strip().lower() or "auto"  # auto | cuda | cpu
HOST = os.environ.get("KOKORO_HOST", "127.0.0.1").strip() or "127.0.0.1"
PORT = int(os.environ.get("KOKORO_PORT", "8765"))
MAX_CHARS = int(os.environ.get("KOKORO_MAX_CHARS", "1000"))
MODEL_DIR = os.environ.get(
    "KOKORO_MODEL_DIR",
    os.path.join(os.path.expanduser("~"), ".cache", "jarvis-kokoro"),
).strip()

# Browser origins allowed to call the server. Default: any localhost port.
ALLOWED_ORIGIN_REGEX = os.environ.get(
    "KOKORO_ALLOWED_ORIGIN_REGEX",
    r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
)

MODEL_FILE = "kokoro-v1.0.onnx"
VOICES_FILE = "voices-v1.0.bin"
RELEASE_BASE = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0"


def _ensure_model_files(model_dir: str) -> tuple[str, str]:
    """Ensure kokoro-v1.0.onnx and voices-v1.0.bin exist locally, downloading if missing."""
    os.makedirs(model_dir, exist_ok=True)
    model_path = os.path.join(model_dir, MODEL_FILE)
    voices_path = os.path.join(model_dir, VOICES_FILE)

    for filename, dest in ((MODEL_FILE, model_path), (VOICES_FILE, voices_path)):
        if os.path.isfile(dest) and os.path.getsize(dest) > 0:
            continue
        url = f"{RELEASE_BASE}/{filename}"
        tmp_dest = f"{dest}.part"
        log.info("Downloading %s -> %s ...", url, dest)
        curl = shutil.which("curl.exe") or shutil.which("curl")
        if curl:
            subprocess.run(
                [curl, "-fL", "-C", "-", "--retry", "5", "--retry-delay", "2", "-o", tmp_dest, url],
                check=True,
            )
        else:
            urllib.request.urlretrieve(url, tmp_dest)
        os.replace(tmp_dest, dest)
        log.info("Downloaded %s (%.1f MB)", filename, os.path.getsize(dest) / (1024 * 1024))

    return model_path, voices_path


def _configure_onnx_provider() -> str:
    """Expose bundled CUDA 12 DLLs (from PyTorch) and select the ONNX execution provider."""
    if DEVICE_PREF == "cpu":
        os.environ["ONNX_PROVIDER"] = "CPUExecutionProvider"
        return "CPUExecutionProvider"

    try:
        import torch

        torch_lib = os.path.join(os.path.dirname(torch.__file__), "lib")
        if os.path.isdir(torch_lib):
            if hasattr(os, "add_dll_directory"):
                os.add_dll_directory(torch_lib)
            os.environ["PATH"] = torch_lib + os.pathsep + os.environ.get("PATH", "")
    except Exception:
        pass

    try:
        import onnxruntime as ort

        if "CUDAExecutionProvider" in ort.get_available_providers():
            os.environ["ONNX_PROVIDER"] = "CUDAExecutionProvider"
            return "CUDAExecutionProvider"
    except Exception:
        pass

    if DEVICE_PREF == "cuda":
        log.warning("KOKORO_DEVICE=cuda requested but CUDAExecutionProvider is unavailable; falling back to CPU")
    os.environ["ONNX_PROVIDER"] = "CPUExecutionProvider"
    return "CPUExecutionProvider"


# ─── Model ────────────────────────────────────────────────────────────────────


class Engine:
    def __init__(self) -> None:
        self.model: Optional[Kokoro] = None
        self.provider: str = "CPUExecutionProvider"
        self.sample_rate = 24000
        self.error: Optional[str] = None
        self.lock = threading.Lock()

    def load(self) -> None:
        started = time.perf_counter()
        self.provider = _configure_onnx_provider()
        model_path, voices_path = _ensure_model_files(MODEL_DIR)
        log.info("Loading Kokoro-82M from %s (provider=%s) ...", MODEL_DIR, self.provider)
        self.model = Kokoro(model_path, voices_path)
        active = self.model.sess.get_providers()
        if active:
            self.provider = active[0]
        log.info("Kokoro loaded in %.2fs (provider=%s, voice=%s, lang=%s)", time.perf_counter() - started, self.provider, VOICE, LANG)

        # Warm-up: compiles CUDA kernels / ONNX graph once at startup.
        started = time.perf_counter()
        self.synthesize("JARVIS online.")
        log.info("Warm-up done in %.2fs", time.perf_counter() - started)

    def synthesize(
        self,
        text: str,
        voice: Optional[str] = None,
        speed: Optional[float] = None,
        lang: Optional[str] = None,
    ) -> bytes:
        assert self.model is not None
        use_voice = (voice or VOICE).strip()
        use_speed = speed if speed is not None else SPEED
        # Infer language from voice prefix when caller overrides voice without lang
        if lang:
            use_lang = lang.strip()
        elif voice and use_voice.startswith("a"):
            use_lang = "en-us"
        elif voice and use_voice.startswith("b"):
            use_lang = "en-gb"
        else:
            use_lang = LANG

        with self.lock:
            samples, sample_rate = self.model.create(
                text,
                voice=use_voice,
                speed=use_speed,
                lang=use_lang,
            )
        self.sample_rate = int(sample_rate)
        return _to_wav_bytes(samples, self.sample_rate)


def _to_wav_bytes(samples: np.ndarray, sample_rate: int) -> bytes:
    """Float32 array in [-1, 1] -> 16-bit mono PCM WAV bytes."""
    pcm = (np.clip(samples, -1.0, 1.0) * 32767.0).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        w.writeframes(pcm.tobytes())
    return buf.getvalue()


engine = Engine()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    try:
        await run_in_threadpool(engine.load)
    except Exception as exc:  # keep serving /health so the app can see why
        engine.error = f"{type(exc).__name__}: {exc}"
        log.exception("Failed to load Kokoro — JARVIS will fall back to browser speech")
    yield


app = FastAPI(title="JARVIS TTS (Kokoro-82M)", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=ALLOWED_ORIGIN_REGEX,
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type"],
    # Chrome's Private Network Access: lets the public Vercel site (HTTPS)
    # call this server on 127.0.0.1. Still limited to the allowed origins.
    allow_private_network=True,
)


class TTSRequest(BaseModel):
    text: str = Field(..., min_length=1)
    voice: Optional[str] = None
    speed: Optional[float] = Field(None, ge=0.5, le=2.0)
    lang: Optional[str] = None


@app.get("/health")
def health():
    if engine.error:
        return {"status": "error", "error": engine.error}
    if engine.model is None:
        return {"status": "loading"}
    return {
        "status": "ready",
        "model": "kokoro-v1.0",
        "provider": engine.provider,
        "voice": VOICE,
        "lang": LANG,
        "speed": SPEED,
        "sample_rate": engine.sample_rate,
    }


_queue = asyncio.Lock()


@app.post("/tts")
async def tts(req: TTSRequest, request: Request):
    if engine.model is None:
        raise HTTPException(503, detail=engine.error or "Model is still loading")
    text = req.text.strip()
    if not text:
        raise HTTPException(422, detail="Text must not be empty")
    if len(text) > MAX_CHARS:
        raise HTTPException(413, detail=f"Text longer than {MAX_CHARS} characters — send one sentence at a time")

    queued = time.perf_counter()
    async with _queue:
        if await request.is_disconnected():
            log.info("Skipped (client gave up after %.1fs in queue): %s", time.perf_counter() - queued, text[:60])
            return Response(status_code=204)
        started = time.perf_counter()
        try:
            audio = await run_in_threadpool(
                engine.synthesize,
                text,
                req.voice,
                req.speed,
                req.lang,
            )
        except Exception as exc:
            log.exception("Generation failed")
            raise HTTPException(500, detail=f"Generation failed: {exc}") from exc

    gen_s = time.perf_counter() - started
    wait_s = started - queued
    audio_s = (len(audio) - 44) / 2 / engine.sample_rate
    log.info(
        "%.2fs audio in %.2fs (RTF %.2f, queued %.1fs): %s",
        audio_s,
        gen_s,
        gen_s / max(audio_s, 1e-6),
        wait_s,
        text[:60],
    )
    return Response(content=audio, media_type="audio/wav", headers={"X-Generation-Seconds": f"{gen_s:.3f}"})


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=HOST, port=PORT, log_level="info")
