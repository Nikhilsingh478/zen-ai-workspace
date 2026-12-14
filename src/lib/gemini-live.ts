/**
 * gemini-live.ts — Full-featured Gemini Live API bidirectional WebSocket engine.
 *
 * Works on both Desktop Web and Android Mobile (Capacitor WebView):
 *   - Real-time PCM16 16 kHz mic streaming in / PCM16 24 kHz audio out
 *   - Native instant barge-in (serverContent.interrupted)
 *   - Affective Dialog (adapts tone/empathy to user's vocal cues)
 *   - Proactive Audio (natural turn-taking / selective chiming in)
 *   - Background Thinking level (MINIMAL | LOW | MEDIUM | HIGH)
 *   - Voice selection (Charon, Fenrir, Puck, Aoede, Kore, Zephyr, Leda, Orus)
 *   - Live Input & Output Transcription (syncs to chat UI & Supabase)
 *   - Mid-conversation Function Calling (Horizon tasks, future dates, Memory)
 *   - Google Search grounding
 *   - Live Camera streaming (front/rear flip on mobile, ~1 fps JPEG)
 *   - Live Screen Share streaming (desktop getDisplayMedia, ~1 fps JPEG)
 *   - Context Window Compression + Session Resumption handle
 */

import { useSyncExternalStore } from "react";
import { Capacitor } from "@capacitor/core";
import { JARVIS_TOOLS, executeToolCall } from "@/lib/gemini";

// ─── Types ────────────────────────────────────────────────────────────────────

export type LiveStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "error";

export type LiveThinkingLevel = "MINIMAL" | "LOW" | "MEDIUM" | "HIGH";

export type LiveVoiceName =
  | "Charon"
  | "Fenrir"
  | "Puck"
  | "Aoede"
  | "Kore"
  | "Zephyr"
  | "Leda"
  | "Orus";

export const LIVE_VOICES: LiveVoiceName[] = [
  "Charon",
  "Fenrir",
  "Puck",
  "Aoede",
  "Kore",
  "Zephyr",
  "Leda",
  "Orus",
];

export const LIVE_MODELS = [
  "models/gemini-3.8-live",
  "models/gemini-2.5-flash-native-audio-preview-09-2025",
  "models/gemini-2.0-flash-live-001",
] as const;

export interface LiveConfig {
  voice: LiveVoiceName;
  thinkingLevel: LiveThinkingLevel;
  affectiveDialog: boolean;
  proactiveAudio: boolean;
  googleSearch: boolean;
  model: string;
}

export interface LiveState {
  status: LiveStatus;
  error: string | null;
  micActive: boolean;
  micMuted: boolean;
  isModelSpeaking: boolean;
  cameraActive: boolean;
  cameraFacing: "user" | "environment";
  screenActive: boolean;
  userTranscript: string;
  modelTranscript: string;
  lastLatencyMs: number | null;
  activeModel: string;
  config: LiveConfig;
}

export interface LiveCallbacks {
  getSystemPrompt: () => string;
  getSessionId: () => Promise<string>;
  onUserTurn?: (text: string) => void;
  onModelTurn?: (text: string) => void;
  onToolExecuted?: (toolName: string, result: string) => void;
  onHardStop?: () => void;
}

// ─── Config persistence ───────────────────────────────────────────────────────

const CONFIG_KEY = "jarvis:live-config";

const DEFAULT_CONFIG: LiveConfig = {
  voice: "Charon",
  thinkingLevel: "LOW",
  affectiveDialog: true,
  proactiveAudio: true,
  googleSearch: true,
  model: LIVE_MODELS[0],
};

function loadConfig(): LiveConfig {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (!raw) return DEFAULT_CONFIG;
    return { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
  } catch {
    return DEFAULT_CONFIG;
  }
}

function saveConfig(config: LiveConfig): void {
  try {
    localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
  } catch {
    /* ignore */
  }
}

// ─── Store ────────────────────────────────────────────────────────────────────

const listeners = new Set<() => void>();

let _state: LiveState = {
  status: "disconnected",
  error: null,
  micActive: false,
  micMuted: false,
  isModelSpeaking: false,
  cameraActive: false,
  cameraFacing: "user",
  screenActive: false,
  userTranscript: "",
  modelTranscript: "",
  lastLatencyMs: null,
  activeModel: DEFAULT_CONFIG.model,
  config: loadConfig(),
};

function emit() {
  listeners.forEach((fn) => fn());
}

function patch(next: Partial<LiveState>) {
  _state = { ..._state, ...next };
  emit();
}

export function subscribeGeminiLive(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getGeminiLiveSnapshot(): LiveState {
  return _state;
}

export function useGeminiLive(): LiveState {
  return useSyncExternalStore(
    subscribeGeminiLive,
    getGeminiLiveSnapshot,
    getGeminiLiveSnapshot,
  );
}

// ─── Audio helpers ────────────────────────────────────────────────────────────

function float32ToPcm16Base64(samples: Float32Array, inputRate: number, targetRate = 16000): string {
  let resampled = samples;
  if (inputRate !== targetRate) {
    const ratio = inputRate / targetRate;
    const outLen = Math.max(1, Math.floor(samples.length / ratio));
    resampled = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const idx = i * ratio;
      const idx0 = Math.floor(idx);
      const idx1 = Math.min(idx0 + 1, samples.length - 1);
      const frac = idx - idx0;
      resampled[i] = samples[idx0] * (1 - frac) + samples[idx1] * frac;
    }
  }

  const buffer = new ArrayBuffer(resampled.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < resampled.length; i++) {
    const s = Math.max(-1, Math.min(1, resampled[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }

  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64Pcm16ToFloat32(base64: string): Float32Array {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer);
  const sampleCount = Math.floor(len / 2);
  const out = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

const THINKING_BUDGETS: Record<LiveThinkingLevel, number> = {
  MINIMAL: 0,
  LOW: 256,
  MEDIUM: 1024,
  HIGH: 4096,
};

const HARD_STOP_LIVE_REGEX =
  /^(?:no\s+|hey\s+|ok(?:ay)?\s+|please\s+|jarvis\s+)*(?:stop(?:\s+(?:it|now|please|listening|talking|speaking|jarvis))?|jarvis\s+stop|be\s+quiet|shut\s+up|end\s+(?:live|session|call))[.!?\s]*$/i;

// ─── Client Manager ───────────────────────────────────────────────────────────

class GeminiLiveManager {
  private ws: WebSocket | null = null;
  private callbacks: LiveCallbacks | null = null;
  private intentionalClose = false;
  private resumeHandle: string | null = null;
  private modelIndex = 0;
  private unsupportedFields = new Set<string>();
  private userSpeechEndedAt = 0;
  private firstAudioReceived = false;

  // Audio capture (16 kHz PCM16)
  private micStream: MediaStream | null = null;
  private micContext: AudioContext | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private micProcessor: ScriptProcessorNode | null = null;

  // Audio playback (24 kHz PCM16)
  private playContext: AudioContext | null = null;
  private nextPlayTime = 0;
  private activeSources = new Set<AudioBufferSourceNode>();

  // Video capture (Camera / Screen Share ~1 fps JPEG)
  private cameraStream: MediaStream | null = null;
  private cameraTimer: ReturnType<typeof setInterval> | null = null;
  private cameraVideo: HTMLVideoElement | null = null;

  private screenStream: MediaStream | null = null;
  private screenTimer: ReturnType<typeof setInterval> | null = null;
  private screenVideo: HTMLVideoElement | null = null;

  private captureCanvas: HTMLCanvasElement | null = null;

  // Accumulated turn text
  private pendingUserText = "";
  private pendingModelText = "";

  registerCallbacks(callbacks: LiveCallbacks): void {
    this.callbacks = callbacks;
  }

  updateConfig(partial: Partial<LiveConfig>): void {
    const next = { ..._state.config, ...partial };
    saveConfig(next);
    patch({ config: next });
  }

  getCameraStream(): MediaStream | null {
    return this.cameraStream;
  }

  getScreenStream(): MediaStream | null {
    return this.screenStream;
  }

  async connect(overrideConfig?: Partial<LiveConfig>): Promise<boolean> {
    if (overrideConfig) this.updateConfig(overrideConfig);

    const apiKey = (import.meta.env.VITE_GEMINI_API_KEY ?? "") as string;
    if (!apiKey) {
      patch({ status: "error", error: "Missing VITE_GEMINI_API_KEY" });
      return false;
    }

    if (_state.status === "connected" || _state.status === "connecting") {
      return true;
    }

    this.intentionalClose = false;
    this.unsupportedFields.clear();
    this.modelIndex = Math.max(0, LIVE_MODELS.indexOf(_state.config.model as (typeof LIVE_MODELS)[number]));
    return this.openSocket(apiKey, false);
  }

  private async openSocket(apiKey: string, isReconnect: boolean): Promise<boolean> {
    const model = LIVE_MODELS[this.modelIndex] ?? _state.config.model;
    const useAlpha =
      (_state.config.affectiveDialog && !this.unsupportedFields.has("enableAffectiveDialog")) ||
      (_state.config.proactiveAudio && !this.unsupportedFields.has("proactivity"));
    const apiVersion = useAlpha ? "v1alpha" : "v1beta";
    patch({
      status: isReconnect ? "reconnecting" : "connecting",
      error: null,
      activeModel: model,
    });

    const url = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.${apiVersion}.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(apiKey)}`;

    try {
      const ws = new WebSocket(url);
      this.ws = ws;

      return await new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (ok: boolean) => {
          if (!settled) {
            settled = true;
            resolve(ok);
          }
        };

        const timeout = setTimeout(() => {
          if (_state.status === "connecting" || _state.status === "reconnecting") {
            ws.close();
            patch({ status: "error", error: "Live connection timed out" });
            finish(false);
          }
        }, 12_000);

        ws.onopen = async () => {
          clearTimeout(timeout);
          this.sendSetupMessage(model);
          await this.startMicrophone();
          patch({ status: "connected", error: null });
          finish(true);
        };

        ws.onmessage = (event) => {
          void this.handleServerMessage(event.data);
        };

        ws.onerror = () => {
          clearTimeout(timeout);
          console.warn(`[GeminiLive] WebSocket error on ${model}`);
        };

        ws.onclose = async (ev) => {
          clearTimeout(timeout);
          if (this.ws !== ws) return;
          this.ws = null;

          if (this.intentionalClose) {
            this.cleanupAllMedia();
            patch({
              status: "disconnected",
              isModelSpeaking: false,
              micActive: false,
            });
            finish(false);
            return;
          }

          // If server rejected a specific unknown field in setup, strip it and retry immediately
          const unknownMatch = /Unknown name "([^"]+)"/.exec(ev.reason || "");
          if (unknownMatch && !this.unsupportedFields.has(unknownMatch[1])) {
            const badField = unknownMatch[1];
            this.unsupportedFields.add(badField);
            console.warn(`[GeminiLive] Stripping unsupported field "${badField}" and retrying ${model}`);
            const ok = await this.openSocket(apiKey, false);
            finish(ok);
            return;
          }

          // If initial setup failed due to model name/not found, fall back automatically
          const reason = (ev.reason || "").toLowerCase();
          if (
            !isReconnect &&
            this.modelIndex < LIVE_MODELS.length - 1 &&
            (ev.code === 1007 || ev.code === 1008 || reason.includes("model") || reason.includes("not found") || reason.includes("unsupported"))
          ) {
            this.modelIndex++;
            console.warn(`[GeminiLive] Falling back to ${LIVE_MODELS[this.modelIndex]}`);
            const ok = await this.openSocket(apiKey, false);
            finish(ok);
            return;
          }

          // Auto-resume if we have a session handle (network drop / mobile handoff)
          if (this.resumeHandle) {
            console.log("[GeminiLive] Connection dropped — attempting session resumption");
            setTimeout(() => {
              if (!this.intentionalClose && this.resumeHandle) {
                void this.openSocket(apiKey, true);
              }
            }, 1200);
            finish(false);
            return;
          }

          this.cleanupAllMedia();
          patch({
            status: "error",
            error: ev.reason || `Live session closed (${ev.code})`,
            isModelSpeaking: false,
            micActive: false,
          });
          finish(false);
        };
      });
    } catch (err) {
      patch({
        status: "error",
        error: err instanceof Error ? err.message : "Failed to connect to Gemini Live",
      });
      return false;
    }
  }

  private sendSetupMessage(model: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const cfg = _state.config;
    const systemPrompt = this.callbacks?.getSystemPrompt() ?? "You are JARVIS, a concise, intelligent voice assistant.";

    const tools: Array<Record<string, unknown>> = [{ functionDeclarations: JARVIS_TOOLS }];
    if (cfg.googleSearch) {
      tools.push({ googleSearch: {} });
    }

    const generationConfig: Record<string, unknown> = {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: cfg.voice,
          },
        },
      },
    };
    if (!this.unsupportedFields.has("thinkingConfig")) {
      generationConfig.thinkingConfig = {
        thinkingBudget: THINKING_BUDGETS[cfg.thinkingLevel],
      };
    }
    if (cfg.affectiveDialog && !this.unsupportedFields.has("enableAffectiveDialog")) {
      generationConfig.enableAffectiveDialog = true;
    }

    const setupPayload: Record<string, unknown> = {
      model,
      generationConfig,
      systemInstruction: {
        parts: [{ text: systemPrompt }],
      },
      tools,
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      contextWindowCompression: {
        slidingWindow: {},
      },
      sessionResumption: this.resumeHandle ? { handle: this.resumeHandle } : {},
    };

    if (cfg.proactiveAudio && !this.unsupportedFields.has("proactivity")) {
      setupPayload.proactivity = { proactiveAudio: true };
    }

    this.ws.send(JSON.stringify({ setup: setupPayload }));
  }

  private async handleServerMessage(data: unknown): Promise<void> {
    try {
      const text = data instanceof Blob ? await data.text() : String(data);
      const msg = JSON.parse(text) as Record<string, unknown>;

      // Session resumption handle update
      const resumption = msg.sessionResumptionUpdate as { newHandle?: string; resumable?: boolean } | undefined;
      if (resumption?.resumable && resumption.newHandle) {
        this.resumeHandle = resumption.newHandle;
      }

      // Tool calls mid-conversation
      const toolCall = msg.toolCall as {
        functionCalls?: Array<{ id: string; name: string; args?: Record<string, unknown> }>;
      } | undefined;
      if (toolCall?.functionCalls?.length) {
        await this.handleToolCalls(toolCall.functionCalls);
        return;
      }

      const serverContent = msg.serverContent as {
        interrupted?: boolean;
        turnComplete?: boolean;
        inputTranscription?: { text?: string };
        outputTranscription?: { text?: string };
        modelTurn?: {
          parts?: Array<{
            text?: string;
            inlineData?: { mimeType?: string; data?: string };
          }>;
        };
      } | undefined;

      if (!serverContent) return;

      // Native instant barge-in
      if (serverContent.interrupted) {
        this.stopPlayback();
        this.flushModelTurn();
        return;
      }

      // Live user transcription
      if (serverContent.inputTranscription?.text) {
        const chunk = serverContent.inputTranscription.text;
        this.pendingUserText += chunk;
        this.userSpeechEndedAt = performance.now();
        this.firstAudioReceived = false;
        patch({ userTranscript: this.pendingUserText.trim() });

        if (HARD_STOP_LIVE_REGEX.test(this.pendingUserText.trim())) {
          console.log("[GeminiLive] Hard stop heard in live transcript");
          this.disconnect();
          this.callbacks?.onHardStop?.();
          return;
        }
      }

      // Live model transcription
      if (serverContent.outputTranscription?.text) {
        this.pendingModelText += serverContent.outputTranscription.text;
        patch({ modelTranscript: this.pendingModelText.trim() });
      }

      // Streamed 24 kHz PCM audio chunks
      const parts = serverContent.modelTurn?.parts;
      if (parts?.length) {
        for (const part of parts) {
          if (part.inlineData?.data && part.inlineData.mimeType?.startsWith("audio/pcm")) {
            if (!this.firstAudioReceived && this.userSpeechEndedAt > 0) {
              this.firstAudioReceived = true;
              patch({ lastLatencyMs: Math.round(performance.now() - this.userSpeechEndedAt) });
            }
            this.enqueuePcm24k(part.inlineData.data);
          } else if (part.text) {
            this.pendingModelText += part.text;
            patch({ modelTranscript: this.pendingModelText.trim() });
          }
        }
      }

      if (serverContent.turnComplete) {
        this.flushUserTurn();
        this.flushModelTurn();
      }
    } catch (err) {
      console.warn("[GeminiLive] Message parse error:", err);
    }
  }

  private flushUserTurn(): void {
    const text = this.pendingUserText.trim();
    this.pendingUserText = "";
    if (text) {
      this.callbacks?.onUserTurn?.(text);
    }
  }

  private flushModelTurn(): void {
    const text = this.pendingModelText.trim();
    this.pendingModelText = "";
    if (text) {
      this.callbacks?.onModelTurn?.(text);
    }
  }

  private async handleToolCalls(
    calls: Array<{ id: string; name: string; args?: Record<string, unknown> }>,
  ): Promise<void> {
    const sessionId = (await this.callbacks?.getSessionId()) ?? "";
    const functionResponses: Array<{ id: string; name: string; response: { result: string } }> = [];

    for (const call of calls) {
      try {
        const result = await executeToolCall(call.name, call.args ?? {}, sessionId);
        this.callbacks?.onToolExecuted?.(call.name, result);
        functionResponses.push({
          id: call.id,
          name: call.name,
          response: { result },
        });
      } catch (err) {
        const msg = `Tool execution failed: ${err instanceof Error ? err.message : String(err)}`;
        functionResponses.push({
          id: call.id,
          name: call.name,
          response: { result: msg },
        });
      }
    }

    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ toolResponse: { functionResponses } }));
    }
  }

  // ── Microphone streaming (16 kHz PCM16) ───────────────────────────────────

  private async startMicrophone(): Promise<void> {
    if (this.micStream) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
        video: false,
      });
      this.micStream = stream;

      const ctx = new AudioContext();
      this.micContext = ctx;
      if (ctx.state === "suspended") await ctx.resume();

      const source = ctx.createMediaStreamSource(stream);
      this.micSource = source;

      // ScriptProcessorNode works universally across desktop Chrome and Android WebView
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      this.micProcessor = processor;

      processor.onaudioprocess = (ev) => {
        if (_state.micMuted || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        const input = ev.inputBuffer.getChannelData(0);
        const pcmB64 = float32ToPcm16Base64(input, ctx.sampleRate, 16000);
        this.ws.send(
          JSON.stringify({
            realtimeInput: {
              mediaChunks: [{ mimeType: "audio/pcm;rate=16000", data: pcmB64 }],
            },
          }),
        );
      };

      source.connect(processor);
      processor.connect(ctx.destination);
      patch({ micActive: true, micMuted: false });
    } catch (err) {
      console.error("[GeminiLive] Microphone start failed:", err);
      patch({ error: "Microphone access denied", micActive: false });
    }
  }

  toggleMute(): void {
    patch({ micMuted: !_state.micMuted });
  }

  // ── Speaker playback (24 kHz PCM16) ───────────────────────────────────────

  private enqueuePcm24k(base64: string): void {
    if (!this.playContext) {
      this.playContext = new AudioContext({ sampleRate: 24000 });
      this.nextPlayTime = this.playContext.currentTime;
    }
    const ctx = this.playContext;
    if (ctx.state === "suspended") void ctx.resume();

    const samples = base64Pcm16ToFloat32(base64);
    if (samples.length === 0) return;

    const buffer = ctx.createBuffer(1, samples.length, 24000);
    buffer.getChannelData(0).set(samples);

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);

    const startAt = Math.max(ctx.currentTime + 0.01, this.nextPlayTime);
    src.start(startAt);
    this.nextPlayTime = startAt + buffer.duration;

    this.activeSources.add(src);
    if (!_state.isModelSpeaking) patch({ isModelSpeaking: true });

    src.onended = () => {
      this.activeSources.delete(src);
      if (this.activeSources.size === 0 && _state.isModelSpeaking) {
        patch({ isModelSpeaking: false });
      }
    };
  }

  private stopPlayback(): void {
    for (const src of this.activeSources) {
      try {
        src.stop();
      } catch {
        /* ignore */
      }
    }
    this.activeSources.clear();
    if (this.playContext) {
      this.nextPlayTime = this.playContext.currentTime;
    }
    if (_state.isModelSpeaking) patch({ isModelSpeaking: false });
  }

  // ── Text injection inside live session ────────────────────────────────────

  sendText(text: string): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    const trimmed = text.trim();
    if (!trimmed) return false;
    this.userSpeechEndedAt = performance.now();
    this.firstAudioReceived = false;
    this.ws.send(
      JSON.stringify({
        clientContent: {
          turns: [{ role: "user", parts: [{ text: trimmed }] }],
          turnComplete: true,
        },
      }),
    );
    this.callbacks?.onUserTurn?.(trimmed);
    return true;
  }

  // ── Video frame sender (~1 fps JPEG) ──────────────────────────────────────

  private sendVideoFrame(video: HTMLVideoElement): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (video.videoWidth === 0 || video.videoHeight === 0) return;

    if (!this.captureCanvas) {
      this.captureCanvas = document.createElement("canvas");
    }
    const maxDim = 768;
    const scale = Math.min(1, maxDim / Math.max(video.videoWidth, video.videoHeight));
    const w = Math.max(1, Math.round(video.videoWidth * scale));
    const h = Math.max(1, Math.round(video.videoHeight * scale));
    this.captureCanvas.width = w;
    this.captureCanvas.height = h;
    const ctx = this.captureCanvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, w, h);

    const dataUrl = this.captureCanvas.toDataURL("image/jpeg", 0.65);
    const b64 = dataUrl.split(",")[1];
    if (!b64) return;

    this.ws.send(
      JSON.stringify({
        realtimeInput: {
          mediaChunks: [{ mimeType: "image/jpeg", data: b64 }],
        },
      }),
    );
  }

  // ── Live Camera (Desktop + Mobile front/rear) ─────────────────────────────

  async startCamera(facing?: "user" | "environment"): Promise<boolean> {
    const mode = facing ?? _state.cameraFacing;
    this.stopCamera();

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: mode, width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false,
      });
      this.cameraStream = stream;
      const video = document.createElement("video");
      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;
      await video.play();
      this.cameraVideo = video;

      this.cameraTimer = setInterval(() => this.sendVideoFrame(video), 1000);
      patch({ cameraActive: true, cameraFacing: mode });
      return true;
    } catch (err) {
      console.warn("[GeminiLive] Camera failed:", err);
      patch({ error: "Camera permission denied or unavailable", cameraActive: false });
      return false;
    }
  }

  async flipCamera(): Promise<void> {
    const next = _state.cameraFacing === "user" ? "environment" : "user";
    if (_state.cameraActive) {
      await this.startCamera(next);
    } else {
      patch({ cameraFacing: next });
    }
  }

  stopCamera(): void {
    if (this.cameraTimer) {
      clearInterval(this.cameraTimer);
      this.cameraTimer = null;
    }
    if (this.cameraVideo) {
      this.cameraVideo.srcObject = null;
      this.cameraVideo = null;
    }
    if (this.cameraStream) {
      this.cameraStream.getTracks().forEach((t) => t.stop());
      this.cameraStream = null;
    }
    if (_state.cameraActive) patch({ cameraActive: false });
  }

  // ── Live Screen Share (Desktop + Mobile-safe) ─────────────────────────────

  async startScreenShare(): Promise<boolean> {
    if (Capacitor.isNativePlatform() || !navigator.mediaDevices?.getDisplayMedia) {
      patch({ error: "Screen share is available on desktop browsers" });
      return false;
    }
    this.stopScreenShare();

    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      this.screenStream = stream;
      const video = document.createElement("video");
      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;
      await video.play();
      this.screenVideo = video;

      stream.getVideoTracks()[0]?.addEventListener("ended", () => {
        this.stopScreenShare();
      });

      this.screenTimer = setInterval(() => this.sendVideoFrame(video), 1000);
      patch({ screenActive: true });
      return true;
    } catch {
      patch({ screenActive: false });
      return false;
    }
  }

  stopScreenShare(): void {
    if (this.screenTimer) {
      clearInterval(this.screenTimer);
      this.screenTimer = null;
    }
    if (this.screenVideo) {
      this.screenVideo.srcObject = null;
      this.screenVideo = null;
    }
    if (this.screenStream) {
      this.screenStream.getTracks().forEach((t) => t.stop());
      this.screenStream = null;
    }
    if (_state.screenActive) patch({ screenActive: false });
  }

  // ── Shutdown ──────────────────────────────────────────────────────────────

  private cleanupAllMedia(): void {
    this.stopPlayback();
    this.stopCamera();
    this.stopScreenShare();

    if (this.micProcessor) {
      this.micProcessor.disconnect();
      this.micProcessor = null;
    }
    if (this.micSource) {
      this.micSource.disconnect();
      this.micSource = null;
    }
    if (this.micStream) {
      this.micStream.getTracks().forEach((t) => t.stop());
      this.micStream = null;
    }
    if (this.micContext) {
      this.micContext.close().catch(() => null);
      this.micContext = null;
    }
    if (this.playContext) {
      this.playContext.close().catch(() => null);
      this.playContext = null;
    }
  }

  disconnect(): void {
    this.intentionalClose = true;
    this.resumeHandle = null;
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
    this.cleanupAllMedia();
    this.pendingUserText = "";
    this.pendingModelText = "";
    patch({
      status: "disconnected",
      micActive: false,
      micMuted: false,
      isModelSpeaking: false,
      userTranscript: "",
      modelTranscript: "",
    });
  }
}

export const geminiLive = new GeminiLiveManager();
