import { useEffect, useRef, useState } from "react";
import { Capacitor } from "@capacitor/core";
import {
  Radio,
  Mic,
  MicOff,
  Video,
  VideoOff,
  Monitor,
  MonitorOff,
  RefreshCw,
  SlidersHorizontal,
  PhoneOff,
  Sparkles,
} from "lucide-react";
import {
  geminiLive,
  useGeminiLive,
  LIVE_VOICES,
  type LiveThinkingLevel,
  type LiveVoiceName,
} from "@/lib/gemini-live";
import { jarvis } from "@/lib/jarvis";
import { cn } from "@/lib/utils";

const THINKING_LEVELS: LiveThinkingLevel[] = ["MINIMAL", "LOW", "MEDIUM", "HIGH"];

export function GeminiLivePanel() {
  const live = useGeminiLive();
  const [showSettings, setShowSettings] = useState(false);
  const camPreviewRef = useRef<HTMLVideoElement | null>(null);
  const screenPreviewRef = useRef<HTMLVideoElement | null>(null);

  const isConnected = live.status === "connected";
  const isBusy = live.status === "connecting" || live.status === "reconnecting";
  const isNative = Capacitor.isNativePlatform();

  // Attach live camera stream to mini preview
  useEffect(() => {
    const el = camPreviewRef.current;
    if (!el) return;
    el.srcObject = live.cameraActive ? geminiLive.getCameraStream() : null;
  }, [live.cameraActive, live.cameraFacing]);

  // Attach live screen-share stream to mini preview
  useEffect(() => {
    const el = screenPreviewRef.current;
    if (!el) return;
    el.srcObject = live.screenActive ? geminiLive.getScreenStream() : null;
  }, [live.screenActive]);

  const statusColor =
    live.status === "connected"
      ? live.isModelSpeaking
        ? "bg-sky-300 animate-pulse"
        : "bg-emerald-400 animate-pulse"
      : live.status === "connecting" || live.status === "reconnecting"
        ? "bg-amber-400 animate-pulse"
        : live.status === "error"
          ? "bg-red-400"
          : "bg-zinc-600";

  const statusText =
    live.status === "connected"
      ? live.isModelSpeaking
        ? "LIVE • SPEAKING"
        : live.micMuted
          ? "LIVE • MUTED"
          : "LIVE • LISTENING"
      : live.status === "connecting"
        ? "CONNECTING…"
        : live.status === "reconnecting"
          ? "RECONNECTING…"
          : live.status === "error"
            ? "ERROR"
            : "LIVE OFF";

  return (
    <div
      className="rounded-xl p-2.5 sm:p-3 transition-all"
      style={{
        background: isConnected ? "rgba(56,189,248,0.06)" : "rgba(125,211,252,0.025)",
        border: isConnected
          ? "1px solid rgba(56,189,248,0.3)"
          : "1px solid rgba(125,211,252,0.09)",
      }}
    >
      {/* Top row: status + primary Live toggle + settings */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className={cn("h-2 w-2 rounded-full shrink-0", statusColor)} />
          <span
            className="truncate font-mono text-[10px] font-bold tracking-[0.14em]"
            style={{ color: isConnected ? "#7DD3FC" : "rgba(125,211,252,0.55)" }}
          >
            {statusText}
          </span>
          {live.lastLatencyMs !== null && isConnected && (
            <span className="font-mono text-[9px] text-emerald-400/80 shrink-0">
              {live.lastLatencyMs}ms
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setShowSettings((v) => !v)}
            title="Live API Settings"
            className={cn(
              "h-7 w-7 rounded-lg flex items-center justify-center transition-colors border",
              showSettings
                ? "border-sky-400/40 bg-sky-400/15 text-sky-300"
                : "border-white/10 bg-white/[0.03] text-sky-200/50 hover:text-sky-200",
            )}
          >
            <SlidersHorizontal size={12} />
          </button>

          <button
            type="button"
            disabled={isBusy}
            onClick={() => (isConnected ? jarvis.stopLive() : void jarvis.startLive())}
            className={cn(
              "h-7 px-2.5 rounded-lg font-mono text-[10px] font-bold tracking-wider flex items-center gap-1.5 transition-all",
              isConnected
                ? "bg-red-500/20 border border-red-400/40 text-red-300 hover:bg-red-500/30"
                : "bg-sky-500/20 border border-sky-400/40 text-sky-200 hover:bg-sky-500/30",
              isBusy && "opacity-60 cursor-wait",
            )}
          >
            {isConnected ? (
              <>
                <PhoneOff size={11} /> END
              </>
            ) : (
              <>
                <Radio size={11} /> LIVE
              </>
            )}
          </button>
        </div>
      </div>

      {/* Connected media controls */}
      {isConnected && (
        <div className="mt-2.5 flex items-center flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => geminiLive.toggleMute()}
            className={cn(
              "h-7 px-2 rounded-lg text-[10px] font-mono flex items-center gap-1 border transition-colors",
              live.micMuted
                ? "border-amber-400/40 bg-amber-500/15 text-amber-300"
                : "border-white/10 bg-white/[0.04] text-sky-200/80 hover:bg-white/[0.08]",
            )}
          >
            {live.micMuted ? <MicOff size={11} /> : <Mic size={11} />}
            {live.micMuted ? "Muted" : "Mic"}
          </button>

          <button
            type="button"
            onClick={() =>
              live.cameraActive ? geminiLive.stopCamera() : void geminiLive.startCamera()
            }
            className={cn(
              "h-7 px-2 rounded-lg text-[10px] font-mono flex items-center gap-1 border transition-colors",
              live.cameraActive
                ? "border-sky-400/40 bg-sky-500/20 text-sky-200"
                : "border-white/10 bg-white/[0.04] text-sky-200/70 hover:bg-white/[0.08]",
            )}
          >
            {live.cameraActive ? <Video size={11} /> : <VideoOff size={11} />}
            Cam
          </button>

          {live.cameraActive && (
            <button
              type="button"
              onClick={() => void geminiLive.flipCamera()}
              title="Switch front/back camera"
              className="h-7 px-2 rounded-lg text-[10px] font-mono flex items-center gap-1 border border-white/10 bg-white/[0.04] text-sky-200/70 hover:bg-white/[0.08]"
            >
              <RefreshCw size={10} />
              Flip
            </button>
          )}

          {!isNative && (
            <button
              type="button"
              onClick={() =>
                live.screenActive
                  ? geminiLive.stopScreenShare()
                  : void geminiLive.startScreenShare()
              }
              className={cn(
                "h-7 px-2 rounded-lg text-[10px] font-mono flex items-center gap-1 border transition-colors",
                live.screenActive
                  ? "border-sky-400/40 bg-sky-500/20 text-sky-200"
                  : "border-white/10 bg-white/[0.04] text-sky-200/70 hover:bg-white/[0.08]",
              )}
            >
              {live.screenActive ? <Monitor size={11} /> : <MonitorOff size={11} />}
              Screen
            </button>
          )}
        </div>
      )}

      {/* Live camera / screen mini previews */}
      {isConnected && (live.cameraActive || live.screenActive) && (
        <div className="mt-2 grid grid-cols-2 gap-1.5">
          {live.cameraActive && (
            <video
              ref={camPreviewRef}
              autoPlay
              playsInline
              muted
              className="w-full h-20 object-cover rounded-lg border border-sky-400/20 bg-black"
            />
          )}
          {live.screenActive && (
            <video
              ref={screenPreviewRef}
              autoPlay
              playsInline
              muted
              className="w-full h-20 object-cover rounded-lg border border-sky-400/20 bg-black"
            />
          )}
        </div>
      )}

      {/* Live transcript preview */}
      {isConnected && (live.userTranscript || live.modelTranscript) && (
        <div className="mt-2 space-y-1 text-[10px] leading-snug rounded-lg bg-black/25 px-2 py-1.5 border border-white/[0.06]">
          {live.userTranscript && (
            <p className="text-zinc-300 truncate">
              <span className="text-sky-400 font-mono mr-1">YOU:</span>
              {live.userTranscript}
            </p>
          )}
          {live.modelTranscript && (
            <p className="text-sky-100/90 truncate">
              <span className="text-emerald-400 font-mono mr-1">JARVIS:</span>
              {live.modelTranscript}
            </p>
          )}
        </div>
      )}

      {/* Error banner */}
      {live.error && (
        <p className="mt-2 text-[10px] text-red-300/90 bg-red-500/10 border border-red-400/20 rounded-md px-2 py-1">
          {live.error}
        </p>
      )}

      {/* Collapsible Live API Feature Settings */}
      {showSettings && (
        <div className="mt-2.5 pt-2.5 border-t border-white/[0.08] space-y-2 text-[10px]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sky-200/60 font-mono">VOICE</span>
            <select
              value={live.config.voice}
              onChange={(e) =>
                geminiLive.updateConfig({ voice: e.target.value as LiveVoiceName })
              }
              className="bg-black/40 border border-white/10 rounded px-1.5 py-0.5 text-sky-200 font-mono text-[10px]"
            >
              {LIVE_VOICES.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center justify-between gap-2">
            <span className="text-sky-200/60 font-mono flex items-center gap-1">
              <Sparkles size={10} /> THINKING
            </span>
            <select
              value={live.config.thinkingLevel}
              onChange={(e) =>
                geminiLive.updateConfig({
                  thinkingLevel: e.target.value as LiveThinkingLevel,
                })
              }
              className="bg-black/40 border border-white/10 rounded px-1.5 py-0.5 text-sky-200 font-mono text-[10px]"
            >
              {THINKING_LEVELS.map((lvl) => (
                <option key={lvl} value={lvl}>
                  {lvl}
                </option>
              ))}
            </select>
          </div>

          {(
            [
              ["affectiveDialog", "Affective Dialog"],
              ["proactiveAudio", "Proactive Audio"],
              ["googleSearch", "Google Search"],
            ] as const
          ).map(([key, label]) => (
            <label
              key={key}
              className="flex items-center justify-between cursor-pointer text-sky-200/70"
            >
              <span>{label}</span>
              <input
                type="checkbox"
                checked={live.config[key]}
                onChange={(e) => geminiLive.updateConfig({ [key]: e.target.checked })}
                className="accent-sky-400"
              />
            </label>
          ))}
        </div>
      )}
    </div>
  );
}
