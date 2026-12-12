/**
 * JARVIS — Just A Rather Very Intelligent System
 * Global state store + voice engine + Gemini integration
 * Phase 1: Persistent sessions, function calling, TTSQueue, audio state machine
 */

import { useSyncExternalStore } from "react";
import { WakeWordEngine } from "openwakeword-wasm-browser"; // Keep for wake-word detection only
import { Capacitor } from '@capacitor/core';
import { JarvisNative } from "@/lib/platform/jarvis-native";
import { LocalNotifications } from '@capacitor/local-notifications';
import {
  geminiAPI,
  SentenceChunker,
  requiresDeepThinking,
  requiresCodeExecution,
  CODE_EXECUTION_TOOL,
  takePendingContextUpdate,
} from "@/lib/gemini";
import type { GeminiMessage } from "@/lib/gemini";
import { getHorizonTasks, ensureBooted } from "@/lib/horizon";
import type { HorizonTask } from "@/lib/horizon";
import { requestNativeNotificationPermission } from "@/lib/native-notifications";
import { geminiLive, getGeminiLiveSnapshot } from "@/lib/gemini-live";
import type { LiveConfig } from "@/lib/gemini-live";
import { supabase } from "@/lib/supabase";
import { toast } from "sonner";

// ─── Types ────────────────────────────────────────────────────────────────────

export type JarvisAudioState =
  | "idle"
  | "listening"
  | "processing"
  | "speaking"
  | "interrupted"
  | "error";

export type JarvisVoiceState = JarvisAudioState;

export type ParsedTask = {
  title: string;
  taskDate: string;
  taskTime: string;
  priority: "low" | "medium" | "high";
  description?: string;
};

export type JarvisMessage = {
  id: string;
  role: "user" | "jarvis";
  content: string;
  timestamp: number;
  type?: "text" | "task_created" | "memory_saved" | "error" | "interrupted" | "morning_briefing" | "search_result" | "proactive_alert" | "context_update";
  tasks?: ParsedTask[];
  metadata?: Record<string, unknown>;
};

export type Memory = {
  id: string;
  content: string;
  memory_type: "general" | "preference" | "commitment" | "idea" | "fact";
  source_session_id: string | null;
  recalled_count: number;
  created_at: string;
  last_recalled_at: string | null;
};

export type JarvisSession = {
  id: string;
  started_at: string;
  ended_at: string | null;
  session_summary: string | null;
  message_count: number;
  tags: string[];
};

// ─── Conversational Runtime ───────────────────────────────────────────────────

type ConversationMode = "idle" | "active" | "cooling-down";
// idle         — no active conversation, wake word required to start
// active       — in the middle of a conversation, auto-resumes after each reply
// cooling-down — reply finished, waiting N seconds for follow-up before ending

type DialoguePolicy =
  | "answering"       // giving a direct answer
  | "clarifying"      // asking a clarifying question
  | "task-executing"  // creating a task or saving memory
  | "conversational"  // casual back and forth
  | "closing";        // user is wrapping up

interface ConversationRuntimeState {
  mode: ConversationMode;
  policy: DialoguePolicy;
  turnCount: number;            // how many exchanges in current conversation
  lastUserMessageAt: number;    // timestamp of last user message
  lastReplyAt: number;          // timestamp of last Jarvis reply
  cooldownTimeoutId: ReturnType<typeof setTimeout> | null;
}

export type IntentType =
  | "task_creation"
  | "memory_capture"
  | "task_query"
  | "memory_query"
  | "task_management"
  | "search_query"
  | "daily_review"
  | "quick_capture"
  | "conversation";

type JarvisState = {
  voiceState: JarvisAudioState;
  isAwake: boolean;
  messages: JarvisMessage[];
  transcript: string;
  enabled: boolean;
  currentSessionId: string | null;
  recentMemories: Memory[];
  sessionSummaries: string[];
  systemPrompt: string;
};

// ─── Browser compat ───────────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const win = typeof window !== "undefined" ? (window as any) : undefined;
const SpeechRecognitionCtor: (new () => unknown) | undefined =
  win?.SpeechRecognition ?? win?.webkitSpeechRecognition;

export const isJarvisSupported = Boolean(SpeechRecognitionCtor);

// Platform detection
const IS_NATIVE_MOBILE = Capacitor.isNativePlatform();
const IS_ANDROID = Capacitor.getPlatform() === 'android';
const IS_IOS = Capacitor.getPlatform() === 'ios';

const WAKE_WORDS = ["jarvis", "hey jarvis", "okay jarvis"];

// ─── OpenWakeWord constants ───────────────────────────────────────────────────

// detectionThreshold: 0.0–1.0
// 0.5 = default (requires raised voice in noisy environments)
// 0.30 = current — measured on the user's laptop mic: a real "Hey Jarvis" was
//        missed at 0.35, while background speech scored 0.00–0.05. The VAD gate
//        (score only counts while speech is detected) keeps false triggers rare.
// 0.2 = very sensitive (may false-trigger on similar words)
const WAKE_DETECT_THRESHOLD = 0.15;
// Minimum ms between wake-word triggers to prevent double-firing on echo
const WAKE_COOL_MS = 3500;
// Module-level debounce — ignores rapid re-detections within the same utterance
let _lastWakeWordAt = 0;
const WAKE_DEBOUNCE_MS = 3000;

let _wakeWordEngine: InstanceType<typeof WakeWordEngine> | null = null;
let _wakeWordActive = false;
let _wakeWordInitializing = false;

function isMobileUA(): boolean {
  if (typeof navigator === "undefined") return false;
  return /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent);
}

// ─── Module-level store ───────────────────────────────────────────────────────

const listeners = new Set<() => void>();

let _state: JarvisState = {
  voiceState: "idle",
  isAwake: false,
  messages: [],
  transcript: "",
  enabled: (() => {
    try {
      return localStorage.getItem("jarvis:enabled") === "true";
    } catch {
      return false;
    }
  })(),
  currentSessionId: null,
  recentMemories: [],
  sessionSummaries: [],
  systemPrompt: "",
};

// ─── Conversational runtime state ─────────────────────────────────────────────

const _conversationRuntime: ConversationRuntimeState = {
  mode: "idle",
  policy: "answering",
  turnCount: 0,
  lastUserMessageAt: 0,
  lastReplyAt: 0,
  cooldownTimeoutId: null,
};

// How long to wait for follow-up before ending conversation (ms)
const CONVERSATION_COOLDOWN_MS = 8000;

// Phrases that immediately stop speaking AND stop listening (silent sleep)
const HARD_STOP_PHRASE_REGEX =
  /^(?:no\s+|uh\s+|um\s+|hey\s+|ok(?:ay)?\s+|please\s+|jarvis\s+)*(?:stop(?:\s+(?:it|now|please|listening|talking|speaking|jarvis))?|jarvis\s+stop|cancel|be\s+quiet|shut\s+up|never\s*mind|quiet|silence|enough)(?:\s+(?:jarvis|please|now))?[.!?\s]*$/i;

function isHardStopCommand(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/\b(add|create|remind|schedule|task|note|horizon)\b/i.test(t)) return false;
  if (HARD_STOP_PHRASE_REGEX.test(t)) return true;
  const words = t.toLowerCase().replace(/[^\w\s]/g, "").split(/\s+/).filter(Boolean);
  if (words.length <= 5 && (words[words.length - 1] === "stop" || words.includes("shut up") || words.slice(-2).join(" ") === "stop listening" || words.slice(-2).join(" ") === "stop talking")) {
    return true;
  }
  return false;
}

// Phrases that signal a polite conversational farewell
const CONVERSATION_END_PHRASES = [
  "goodbye", "bye", "bye bye", "that's all", "thats all",
  "thank you", "thanks", "that's it", "thats it",
  "i'm done", "im done", "exit", "end",
  "nothing else", "no more", "we're done", "were done",
];

// Session creation guard — prevents duplicate sessions within the same visit
let _sessionStartedThisVisit = false;
// Briefing guard — prevents double-fire from React StrictMode double-invocation
let _briefingDeliveredThisSession = false;
// Proactive check interval — cleared on jarvis.disable()
let _proactiveCheckInterval: ReturnType<typeof setInterval> | null = null;

function emit() {
  listeners.forEach((fn) => fn());
}

function patch(next: Partial<JarvisState>) {
  _state = { ..._state, ...next };
  emit();
}

export function subscribeJarvis(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getJarvisSnapshot(): JarvisState {
  return _state;
}

// ─── Audio State Machine ──────────────────────────────────────────────────────

const VALID_TRANSITIONS: Record<JarvisAudioState, JarvisAudioState[]> = {
  idle:        ["listening", "error"],
  listening:   ["processing", "idle", "error"],
  processing:  ["speaking", "error", "idle"],
  speaking:    ["idle", "interrupted", "error"],
  interrupted: ["listening", "idle"],
  error:       ["idle"],
};

export function canTransitionTo(
  from: JarvisAudioState,
  to: JarvisAudioState,
): boolean {
  const allowed = VALID_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) {
    console.warn(`[JARVIS] Invalid state transition: ${from} → ${to}`);
    return false;
  }
  return true;
}

/**
 * Central voice state transition. Handles interrupt listener lifecycle:
 * - Starts interrupt listener when entering `speaking`
 * - Stops interrupt listener when leaving `speaking`
 * Pass `extra` to patch additional state fields atomically.
 */
function transitionAudioState(
  next: JarvisAudioState,
  extra?: Partial<Omit<JarvisState, "voiceState">>,
): void {
  const prev = _state.voiceState;
  const activeInterruptPrev = prev === "speaking" || prev === "processing";
  const activeInterruptNext = next === "speaking" || next === "processing";

  // Leaving processing/speaking state — tear down interrupt listener
  if (activeInterruptPrev && !activeInterruptNext) {
    stopInterruptListener();
  }

  patch({ voiceState: next, ...extra });

  // Entering processing/speaking state — start interrupt listener so "stop" works
  // both while JARVIS is thinking/generating TTS and while speaking
  if (activeInterruptNext && !activeInterruptPrev) {
    startInterruptListener();
  }

  // When returning to idle after speaking, if conversation cooldown is active
  // the cooldown timer is managing the auto-resume — do not restart wake word.
  if (next === "idle" && _conversationRuntime.mode === "cooling-down") {
    return;
  }
}

// ─── Text cleaner for TTS ─────────────────────────────────────────────────────

/**
 * Strips markdown syntax before passing text to TTS so it doesn't read
 * "asterisk asterisk bold asterisk asterisk" aloud.
 */
function cleanTextForSpeech(text: string): string {
  return text
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/\*(.*?)\*/g, "$1")
    .replace(/#{1,6}\s+/g, "")
    .replace(/`{3}[\s\S]*?`{3}/g, "code block omitted")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/\n{2,}/g, ". ")
    .replace(/\n/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// ─── Echo & noise helpers ─────────────────────────────────────────────────────

const NOISE_FILLERS = new Set(["uh", "um", "hm", "hmm", "ah", "er", "erm"]);

function normalizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\w\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 0);
}

/**
 * Returns true if `heard` looks like speaker echo of what JARVIS is currently saying
 * rather than genuine user speech.
 */
function isEchoOfCurrentSpeech(heard: string, spoken: string): boolean {
  const heardWords = normalizeWords(heard);
  if (heardWords.length === 0) return true;
  if (heardWords.length === 1 && NOISE_FILLERS.has(heardWords[0])) return true;
  if (!spoken.trim()) return false;

  const spokenLower = spoken.toLowerCase();
  const heardLower = heard.toLowerCase().trim();
  if (spokenLower.includes(heardLower)) return true;

  const spokenSet = new Set(normalizeWords(spoken));
  let overlap = 0;
  for (const w of heardWords) {
    if (spokenSet.has(w)) overlap++;
  }
  return overlap / heardWords.length >= 0.6;
}

let _commandGeneration = 0;

/**
 * Immediately stops speaking AND stops listening, returning JARVIS to passive
 * wake-word sleep until the user calls the wake word again.
 */
function stopAllAndSleep(): void {
  console.log("[JARVIS] Hard stop — silencing speech & stopping listener until wake word");
  _commandGeneration++;
  stopInterruptListener();
  stopRecognition();
  endConversation();
  ttsQueue.interrupt(false);
  patch({ isAwake: false, transcript: "" });
  if (_state.voiceState !== "idle") {
    transitionAudioState("idle", { isAwake: false, transcript: "" });
  }
  if (IS_NATIVE_MOBILE) {
    void JarvisNative.cancelCommandListening().catch(() => null);
  }
  if (_state.enabled) {
    setTimeout(() => void startWakeWordDetection(), 350);
  }
}

// ─── Interrupt listener (smart barge-in + hard stop) ──────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _interruptRecognition: any = null;

function startInterruptListener(): void {
  if (!SpeechRecognitionCtor || IS_NATIVE_MOBILE) return;
  if (_interruptRecognition) return;

  function createAndStart(): void {
    if (_state.voiceState !== "speaking" && _state.voiceState !== "processing") return;

    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const recognition: any = new SR();
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.lang = "en-US";
      recognition.maxAlternatives = 3;

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      recognition.onresult = (event: any) => {
        if (_state.voiceState !== "speaking" && _state.voiceState !== "processing") return;

        for (let i = event.resultIndex; i < event.results.length; i++) {
          const result = event.results[i];
          const isFinal = Boolean(result.isFinal);

          for (let j = 0; j < result.length; j++) {
            const transcript: string = result[j].transcript.trim();
            const confidence: number = result[j].confidence ?? 0;
            if (!transcript) continue;

            // 1. Hard stop — silence JARVIS and return to passive wake-word sleep
            if (isHardStopCommand(transcript)) {
              stopAllAndSleep();
              return;
            }

            // Only barge-in while speaking (not while still processing)
            if (_state.voiceState !== "speaking") continue;

            // 2. Smart barge-in — any non-echo user speech interrupts JARVIS
            //    and opens listening so the user can speak naturally.
            if (isFinal && confidence > 0 && confidence < 0.4) continue;
            if (transcript.length < 3 && !isFinal) continue;
            if (isEchoOfCurrentSpeech(transcript, ttsQueue.currentSentence)) continue;

            console.log(`[JARVIS] Smart barge-in detected: "${transcript}"`);
            stopInterruptListener();
            ttsQueue.interrupt(true);
            return;
          }
        }
      };

      // With continuous = true the instance should not end on its own.
      // Restart only if it stops unexpectedly while still in speaking/processing state.
      recognition.onend = () => {
        if (_state.voiceState === "speaking" || _state.voiceState === "processing") {
          setTimeout(() => {
            if (_state.voiceState === "speaking" || _state.voiceState === "processing") {
              createAndStart();
            }
          }, 100);
        }
      };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      recognition.onerror = (event: any) => {
        // Non-fatal errors — restart if still in speaking/processing state
        if (event.error === "aborted" || event.error === "no-speech") {
          if (_state.voiceState === "speaking" || _state.voiceState === "processing") {
            setTimeout(() => createAndStart(), 200);
          }
        }
      };

      _interruptRecognition = recognition;
      recognition.start();
    } catch {
      // Best-effort — interrupt is not critical
    }
  }

  createAndStart();
}

function stopInterruptListener(): void {
  if (_interruptRecognition) {
    try {
      // abort(), not stop() — the command recogniser starts ~600ms later and
      // Chrome only runs one recognition session at a time.
      _interruptRecognition.abort();
    } catch {
      // Ignore
    }
    _interruptRecognition = null;
  }
}

// ─── (Kokoro TTS removed — always failed with missing model inputs) ────────────
// Browser TTS (SpeechSynthesis) is used exclusively — see TTSQueue below.


// ─── Browser TTS voice selector ───────────────────────────────────────────────

// Module-level voice cache — pre-populated on init so first TTS call never uses "default"
let _cachedMaleVoice: SpeechSynthesisVoice | null = null;
let _voicesLoaded = false;

/**
 * Selects the best available male voice from a given list.
 * Pure function — does not read from speechSynthesis directly.
 */
function selectBestMaleVoice(voices: SpeechSynthesisVoice[]): SpeechSynthesisVoice | null {
  if (voices.length === 0) return null;

  // Priority order — best quality male voices across platforms
  const priority = [
    "Google UK English Male",
    "Microsoft Ryan Online (Natural)",  // Edge neural voice
    "Microsoft Guy Online (Natural)",   // Edge neural voice
    "Microsoft David Desktop",
    "Microsoft Mark Desktop",
    "Google US English",
    "Alex",    // macOS
    "Daniel",  // macOS UK
    "Fred",    // macOS
  ];

  for (const name of priority) {
    const match = voices.find((v) =>
      v.name.toLowerCase().includes(name.toLowerCase()),
    );
    if (match) return match;
  }

  // Any online/neural voice — Edge has excellent neural voices
  const neural = voices.find(
    (v) =>
      v.name.toLowerCase().includes("online") ||
      v.name.toLowerCase().includes("natural") ||
      v.name.toLowerCase().includes("neural"),
  );
  if (neural) return neural;

  // Any male-labeled voice
  const male = voices.find((v) => v.name.toLowerCase().includes("male"));
  if (male) return male;

  // English fallback
  return voices.find((v) => v.lang.startsWith("en")) ?? null;
}

/**
 * Pre-loads the best male voice at module init time.
 * Fires once — handles both the synchronous case (voices already ready)
 * and the async case (browser fires voiceschanged after page load).
 */
function preloadVoices(): void {
  if (typeof window === "undefined" || !("speechSynthesis" in window) || !window.speechSynthesis) {
    return;
  }
  const tryLoad = () => {
    try {
      const voices = window.speechSynthesis?.getVoices?.() ?? [];
      if (voices.length > 0) {
        _voicesLoaded = true;
        _cachedMaleVoice = selectBestMaleVoice(voices);
        console.log("[TTS] Voices pre-loaded:", _cachedMaleVoice?.name ?? "default");
      }
    } catch (e) {
      console.warn("[TTS] Error getting voices:", e);
    }
  };

  tryLoad();

  if (!_voicesLoaded && window.speechSynthesis) {
    try {
      window.speechSynthesis.onvoiceschanged = () => {
        tryLoad();
        if (window.speechSynthesis) {
          window.speechSynthesis.onvoiceschanged = null; // fire once
        }
      };
    } catch {
      // Ignore
    }
  }
}

// ─── Kokoro-82M (local neural TTS sidecar — see tts-server/) ─────────────────

// Unset → browser speechSynthesis only.
const KOKORO_URL = (import.meta.env.VITE_KOKORO_URL ?? "").trim().replace(/\/+$/, "");
// Kokoro-82M typically synthesizes a sentence in 150–400ms; 10s gives plenty
// of headroom under heavy CPU load before falling back to browser speech.
const KOKORO_TIMEOUT_MS = 10_000;
// After a failure, use browser speech for a while instead of retrying every sentence.
const KOKORO_RETRY_MS = 15_000;
let _kokoroDownUntil = 0;

type KokoroRequest = {
  text: string;
  controller: AbortController;
  promise: Promise<Blob | null>;
};

function kokoroAvailable(): boolean {
  return Boolean(KOKORO_URL) && !IS_NATIVE_MOBILE && Date.now() >= _kokoroDownUntil;
}

/** Starts generating one sentence. Resolves to WAV audio, or null on any failure. */
function requestKokoro(text: string): KokoroRequest {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, KOKORO_TIMEOUT_MS);

  const promise = fetch(`${KOKORO_URL}/tts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
    signal: controller.signal,
  })
    .then(async (res) => {
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw Object.assign(new Error(`HTTP ${res.status} ${detail.slice(0, 200)}`), { status: res.status });
      }
      return await res.blob();
    })
    .catch((err: unknown) => {
      if (controller.signal.aborted && !timedOut) return null; // interrupted — not a failure
      const status = (err as { status?: number }).status;
      // 413/422 = this sentence was rejected; the server itself is fine.
      if (status !== 413 && status !== 422) {
        if (Date.now() >= _kokoroDownUntil) {
          console.warn(
            `[TTS] Kokoro unavailable (${timedOut ? "timed out" : String(err)}) — using browser voice for ${KOKORO_RETRY_MS / 1000}s`,
          );
        }
        _kokoroDownUntil = Date.now() + KOKORO_RETRY_MS;
      }
      return null;
    })
    .finally(() => clearTimeout(timer));

  return { text, controller, promise };
}

// ─── TTSQueue ─────────────────────────────────────────────────────────────────

class TTSQueue {
  private queue: string[] = [];
  private isPlaying = false;
  private onDoneCallback: (() => void) | null = null;
  private keepAliveInterval: ReturnType<typeof setInterval> | null = null;
  private currentSource: AudioBufferSourceNode | null = null;
  // Strong reference — Chrome garbage-collects in-flight utterances and then
  // never fires onend, which used to leave JARVIS stuck in "speaking".
  private currentUtterance: SpeechSynthesisUtterance | null = null;
  private sentenceTimer: ReturnType<typeof setTimeout> | undefined;
  // Bumped on interrupt so late onend/onerror events from cancelled
  // utterances can't advance a newer queue.
  private generation = 0;
  // While held (streaming), an empty queue means "more is coming", not "done".
  private held = false;
  private pendingFinish = false;
  /** Sentence currently being spoken — used to ignore our own voice echoing into the mic. */
  currentSentence = "";
  // Kokoro: the sentence being generated/played, the next one being
  // generated ahead of time, and the element playing the current audio.
  private currentRequest: KokoroRequest | null = null;
  private prefetched: KokoroRequest | null = null;
  private currentAudio: HTMLAudioElement | null = null;
  private currentAudioUrl: string | null = null;

  enqueue(text: string, onDone?: () => void): void {
    if (onDone) this.onDoneCallback = onDone;
    this.queue.push(...this.splitIntoSentences(text));
    if (this.isPlaying) this.prefetchNext(); // streaming: next sentence just arrived
    if (!this.isPlaying) {
      if (this.queue.length === 0) {
        if (!this.held) this.finish();
        return;
      }
      this.isPlaying = true;
      this.pendingFinish = false;
      this.startKeepAlive();
      void this.playNext();
    }
  }

  /** Streaming: keep the turn open until release(), even if the queue drains. */
  hold(): void {
    this.held = true;
  }

  release(): void {
    this.held = false;
    if (this.pendingFinish && !this.isPlaying) this.finish();
  }

  private splitIntoSentences(text: string): string[] {
    return text
      .replace(/([.!?])\s+/g, "$1\n")
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }

  /** Turn complete — return to idle and open the follow-up window. */
  private finish(): void {
    this.isPlaying = false;
    this.pendingFinish = false;
    this.currentSentence = "";
    this.prefetched?.controller.abort();
    this.prefetched = null;
    this.currentRequest = null;
    this.stopKeepAlive();
    transitionAudioState("idle", { isAwake: false, transcript: "" });
    startConversationCooldown();
    const cb = this.onDoneCallback;
    this.onDoneCallback = null;
    cb?.();
  }

  private async playNext(): Promise<void> {
    if (this.queue.length === 0) {
      this.isPlaying = false;
      this.currentSentence = "";
      if (this.held) {
        this.pendingFinish = true;
        return;
      }
      this.finish();
      return;
    }

    const sentence = this.queue.shift()!;
    const gen = this.generation;
    this.currentSentence = sentence;

    // Check if running natively on mobile — route to sherpa-onnx Kokoro TTS
    if (Capacitor.isNativePlatform()) {
      console.log("[TTS] Speaking via native Kokoro TTS:", sentence.slice(0, 40));
      try {
        await JarvisNative.speak(sentence);
      } catch (err) {
        console.warn("[TTS] Native speak failed:", err);
      }
      if (gen === this.generation) void this.playNext();
      return;
    }

    // Desktop: Kokoro-82M neural voice when the local sidecar is reachable.
    // Any failure falls through to browser speech for this sentence only —
    // the text reply is already in the chat either way.
    if (kokoroAvailable()) {
      const request = this.takeKokoroRequest(sentence);
      this.currentRequest = request;
      this.prefetchNext(); // generate sentence N+1 while N plays
      const audio = await request.promise;
      if (gen !== this.generation) return;
      if (audio && (await this.playKokoroAudio(audio, sentence, gen))) return;
      if (gen !== this.generation) return;
    }

    this.speakWithBrowser(sentence, gen);
  }

  private takeKokoroRequest(sentence: string): KokoroRequest {
    if (this.prefetched?.text === sentence) {
      const request = this.prefetched;
      this.prefetched = null;
      return request;
    }
    this.prefetched?.controller.abort();
    this.prefetched = null;
    return requestKokoro(sentence);
  }

  private prefetchNext(): void {
    if (this.prefetched || this.queue.length === 0 || !kokoroAvailable()) return;
    this.prefetched = requestKokoro(this.queue[0]);
  }

  /** Resolves true once playback has started (onended advances the queue), false if it couldn't play. */
  private async playKokoroAudio(audioBlob: Blob, sentence: string, gen: number): Promise<boolean> {
    const url = URL.createObjectURL(audioBlob);
    const audio = new Audio(url);
    this.currentAudio = audio;
    this.currentAudioUrl = url;

    const release = () => {
      URL.revokeObjectURL(url);
      if (this.currentAudio === audio) {
        this.currentAudio = null;
        this.currentAudioUrl = null;
      }
    };

    try {
      await audio.play();
    } catch (err) {
      // Autoplay policy (no user gesture yet) or undecodable audio.
      console.warn("[TTS] Kokoro playback failed — using browser voice:", err);
      release();
      return false;
    }
    if (gen !== this.generation) {
      audio.pause();
      release();
      return true; // interrupted while starting — nothing more to do
    }

    console.log("[TTS] Speaking via Kokoro:", sentence.slice(0, 40));
    let settled = false;
    const finishSentence = () => {
      if (settled) return;
      settled = true;
      clearTimeout(this.sentenceTimer);
      release();
      if (gen !== this.generation) return;
      void this.playNext();
    };
    audio.onended = finishSentence;
    audio.onerror = finishSentence;
    clearTimeout(this.sentenceTimer);
    const durationMs = Number.isFinite(audio.duration) ? audio.duration * 1000 : 4000 + sentence.length * 120;
    this.sentenceTimer = setTimeout(finishSentence, durationMs + 3000);
    return true;
  }

  private speakWithBrowser(sentence: string, gen: number): void {
    // Browser TTS (only reliable option for desktop web)
    if (typeof window === "undefined" || !("speechSynthesis" in window) || !window.speechSynthesis) {
      this.queue = [];
      void this.playNext();
      return;
    }

    console.log("[TTS] Speaking via browser TTS:", _cachedMaleVoice?.name ?? "default");

    try {
      const utterance = new SpeechSynthesisUtterance(sentence);
      utterance.rate = 0.92;   // slightly slower — more natural pacing
      utterance.pitch = 0.85;  // lower pitch — masculine
      utterance.volume = 1.0;
      utterance.lang = "en-US";

      // Use the pre-loaded cached voice — avoids empty-list race on first call
      const voice = _cachedMaleVoice ?? (window.speechSynthesis?.getVoices ? selectBestMaleVoice(window.speechSynthesis.getVoices()) : null);
      if (voice) utterance.voice = voice;

      let settled = false;
      const finishSentence = () => {
        if (settled) return;
        settled = true;
        clearTimeout(this.sentenceTimer);
        if (this.currentUtterance === utterance) this.currentUtterance = null;
        if (gen !== this.generation) return; // interrupted meanwhile
        void this.playNext();
      };

      utterance.onend = finishSentence;
      utterance.onerror = (e) => {
        console.warn("[TTS] utterance error on:", sentence.slice(0, 40), e.error);
        finishSentence();
      };

      // Safety net for Chrome sometimes never firing onend at all. Generous:
      // the online "Google UK English Male" voice can take seconds to start,
      // and advancing early re-opens the mic while JARVIS is still talking.
      clearTimeout(this.sentenceTimer);
      this.sentenceTimer = setTimeout(() => {
        console.warn("[TTS] onend never fired — advancing queue");
        finishSentence();
      }, 8000 + sentence.length * 150);

      this.currentUtterance = utterance;
      window.speechSynthesis.speak(utterance);
    } catch (err) {
      console.warn("[TTS] Speak failed:", err);
      void this.playNext();
    }
  }

  /**
   * Chrome has a known bug where speechSynthesis silently stalls after ~15s.
   * This keepalive fires every 5s — resumes if paused, and forces a resume
   * if speaking but the synth appears stuck (pendingUtterances non-empty).
   */
  private startKeepAlive(): void {
    if (this.keepAliveInterval) return;
    this.keepAliveInterval = setInterval(() => {
      if (typeof window === "undefined" || !("speechSynthesis" in window) || !window.speechSynthesis) return;
      const synth = window.speechSynthesis;
      // Resume if it auto-paused (common Chrome bug)
      if (synth.paused) {
        synth.resume();
        return;
      }
      // If we think we're playing but synth says otherwise, nudge it
      if (this.isPlaying && !synth.speaking && !synth.pending) {
        // Nothing queued and nothing speaking but isPlaying=true means stall
        synth.resume(); // no-op if not paused, but harmless
      }
    }, 5000);
  }

  private stopKeepAlive(): void {
    if (this.keepAliveInterval) {
      clearInterval(this.keepAliveInterval);
      this.keepAliveInterval = null;
    }
  }

  interrupt(resumeListening = true): void {
    this.generation++;
    this.queue = [];
    this.isPlaying = false;
    this.held = false;
    this.pendingFinish = false;
    this.onDoneCallback = null;
    this.currentSentence = "";
    this.currentUtterance = null;
    clearTimeout(this.sentenceTimer);
    this.stopKeepAlive();
    this.prefetched?.controller.abort();
    this.prefetched = null;
    this.currentRequest?.controller.abort();
    this.currentRequest = null;
    if (this.currentAudio) {
      this.currentAudio.pause();
      this.currentAudio = null;
    }
    if (this.currentAudioUrl) {
      URL.revokeObjectURL(this.currentAudioUrl);
      this.currentAudioUrl = null;
    }
    if (this.currentSource) {
      try { this.currentSource.stop(); } catch { /* ignore — already stopped */ }
      this.currentSource = null;
    }
    if (Capacitor.isNativePlatform()) {
      JarvisNative.stopSpeaking().catch(() => {});
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window && window.speechSynthesis) {
      window.speechSynthesis.cancel();
    }
    const cutOffWhileSpeaking = _state.voiceState === "speaking";
    transitionAudioState("interrupted");
    if (!resumeListening) {
      transitionAudioState("idle", { isAwake: false, transcript: "" });
      return;
    }
    setTimeout(() => {
      if (_state.voiceState !== "interrupted") return; // dismiss()/disable() already moved on
      if (cutOffWhileSpeaking && _state.enabled) {
        // The user talked over JARVIS — actually listen for what they say next.
        transitionAudioState("listening");
        startCommandListening();
      } else {
        transitionAudioState("idle");
      }
    }, 500);
  }

  setDoneCallback(fn: () => void): void {
    if (!this.isPlaying) {
      fn();
    } else {
      this.onDoneCallback = fn;
    }
  }
}

const ttsQueue = new TTSQueue();

// ─── Quick Capture Patterns ───────────────────────────────────────────────────

const QUICK_CAPTURE_PATTERNS = [
  /^note[:\s]/i,
  /^quick note[:\s]/i,
  /^capture[:\s]/i,
  /^jot down[:\s]/i,
  /^remember to\s/i,
  /^log[:\s]/i,
] as const;

// ─── Daily / Weekly Review Patterns ──────────────────────────────────────────

const REVIEW_PATTERNS = [
  /give me (a |my )?(daily |day'?s? |end.of.day )?review/i,
  /how (did|was) (my |today|the day)/i,
  /end of day/i,
  /day review/i,
  /wrap up (today|the day)/i,
  /summarize (my |today|the day)/i,
  /how am i (doing|tracking)/i,
  /weekly review/i,
  /week in review/i,
] as const;

// ─── Intent Classifier ────────────────────────────────────────────────────────

// "add/put/create … task/reminder/horizon/…" — checked before task queries so
// "add a task for today" isn't mistaken for "what's on today".
const TASK_CREATE_PATTERN =
  /\b(add|create|make|put|set up|schedule|log|insert|new)\b[^.?!]{0,60}?\b(tasks?|reminders?|to-?dos?|to do( list)?|horizon|calendar|planner)\b/i;
// Wake-word latency can clip the first words: "add a task to X" → "task to X".
const CLIPPED_TASK_PATTERN = /^(a |the )?(task|reminder)s?\b/i;
// Any time or date reference — quick captures with one become real tasks.
const TIME_REFERENCE_PATTERN =
  /\b(by|before|at|on|today|tomorrow|tmrw|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|next\s+week|next\s+month|in\s+\d+\s+(?:day|days|week|weeks|month|months)|after\s+(?:\d+|a|an)\s+(?:day|days|week|weeks|month|months)|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|\d{1,2}(?:st|nd|rd|th)|\d{1,2}(?::\d{2})?\s*(?:am|pm)|\d{1,2}[/-]\d{1,2})\b/i;

export function classifyIntent(message: string): IntentType {
  const lower = message.toLowerCase();

  // Quick capture — highest priority; bypasses Gemini entirely unless it has a
  // time reference, in which case Gemini creates a properly dated task.
  if (QUICK_CAPTURE_PATTERNS.some((p) => p.test(message.trim()))) {
    return TIME_REFERENCE_PATTERN.test(message) ? "task_creation" : "quick_capture";
  }

  if (TASK_CREATE_PATTERN.test(message) || CLIPPED_TASK_PATTERN.test(message.trim())) return "task_creation";

  // Task query — expanded patterns for natural phrasing
  const taskQueryPatterns = [
    /what('?s| is) (up |on |my )?(for )?today/i,
    /what (do i|have i) (have|got) today/i,
    /what all (have|do) (we|i) (got|have)/i,
    /today'?s tasks?/i,
    /my (tasks?|schedule|agenda|plan) (for )?today/i,
    /what('?s| is) (pending|due|scheduled)/i,
    /show (me )?(my )?(tasks?|schedule|agenda)/i,
    /tasks? for today/i,
    /what (should|do) i (do|work on) today/i,
    /highest priority/i,
    /what'?s (on )?my (plate|list)/i,
  ];
  if (taskQueryPatterns.some((p) => p.test(message))) return "task_query";

  if (
    /remind me|add task|schedule|don't forget|dont forget|need to|set a reminder|set an alarm|create a task|appointment|deadline|due (on|by|at)|tomorrow at|today at|tonight at|book a|meeting at|to horizon|in horizon/.test(lower)
  )
    return "task_creation";

  if (/remember that|save this|note that|keep in mind|don't forget that|make a note|jot down/.test(lower))
    return "memory_capture";

  // Life updates — route to tools path so update_user_context tool is available
  if (
    /^i just (got|started|finished|completed|landed|launched|moved|decided|joined|left)\b/i.test(message) ||
    /^i'?m (now |starting |learning |building |working on )/i.test(message) ||
    /^i'?ve (decided|started|finished|completed|moved)\b/i.test(message)
  )
    return "memory_capture";

  if (/what do i have|what('s| is) today|my tasks|pending (tasks?|work)|what's (due|scheduled)|show me (my|today)|what (do i need|should i do)|anything (today|scheduled)/.test(lower))
    return "task_query";

  if (/what do you remember|do you (know|recall)|what did i (tell|say|mention)|my preference|what('s| is) my/.test(lower))
    return "memory_query";

  if (/delete (task|reminder)|remove (task|reminder)|reschedule|update (task|reminder)|change (the|my) (task|reminder|schedule)|cancel (task|reminder|meeting)|move (the|my) (task|meeting)/.test(lower))
    return "task_management";

  // Daily/weekly review — checked before search_query to avoid misclassification
  if (REVIEW_PATTERNS.some((p) => p.test(message))) return "daily_review";

  // Search queries — broad pattern set including "what is X" definitional queries
  const searchPatterns = [
    /^what is\b/i,
    /^what are\b/i,
    /^who is\b/i,
    /^who are\b/i,
    /^when (was|did|is|are)\b/i,
    /^where (is|are|was)\b/i,
    /^why (is|are|did|does)\b/i,
    /^how (does|do|did|much|many|long|far)\b/i,
    /latest|recent|current|breaking|today'?s news/i,
    /search for|look up|look it up|find out|google|tell me about/i,
    /news about|what happened|update on/i,
    /price of|how much (is|does|do)/i,
    /weather|temperature|forecast/i,
    /vs\b|versus|compare|difference between/i,
  ];
  if (searchPatterns.some((p) => p.test(message))) return "search_query";

  return "conversation";
}

// ─── Morning Briefing ─────────────────────────────────────────────────────────

export function shouldDeliverMorningBriefing(): boolean {
  if (_briefingDeliveredThisSession) return false;

  const now = new Date();
  const hour = now.getHours(); // local IST time

  // Only deliver morning briefing between 5am and 11am local time
  // If user opens JARVIS at night, no briefing — just greet normally
  if (hour < 5 || hour >= 11) return false;

  try {
    const lastDate = localStorage.getItem("jarvis:last-briefing-date");
    const today = now.toLocaleDateString("en-CA");
    return lastDate !== today;
  } catch {
    return false;
  }
}

function markBriefingDelivered(): void {
  _briefingDeliveredThisSession = true;
  try {
    localStorage.setItem("jarvis:last-briefing-date", new Date().toLocaleDateString("en-CA"));
  } catch {
    /* ignore */
  }
}

function getTimeGreeting(): string {
  const hour = new Date().getHours();
  if (hour >= 5 && hour < 12) return "Good morning";
  if (hour >= 12 && hour < 17) return "Good afternoon";
  if (hour >= 17 && hour < 21) return "Good evening";
  return "Hey"; // late night
}

export function buildMorningBriefingPrompt(tasks: HorizonTask[]): string {
  const greeting = getTimeGreeting();
  const now = new Date();
  const dayName = now.toLocaleDateString("en-IN", { weekday: "long" });
  const dateStr = now.toLocaleDateString("en-IN", {
    day: "numeric",
    month: "long",
  });

  const highPriority = tasks.filter((t) => t.priority === "high" && !t.completed);
  const allPending = tasks.filter((t) => !t.completed);

  return `
Generate a brief, natural greeting for the user.

Start with: "${greeting}"
Today is: ${dayName}, ${dateStr}
Current time: ${now.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true })}

Pending tasks today: ${allPending.length}
High priority: ${highPriority.map((t) => `"${t.title}" at ${t.taskTime}`).join(", ") || "none"}

Rules:
- NEVER say "Good morning" if it is afternoon or evening — use the greeting provided above
- Keep it under 60 words
- Be direct and honest — if no tasks, say so plainly
- Don't be cheerful and fake — be like a sharp assistant giving a real briefing
- Reference actual task names if they exist
- End with ONE specific actionable thought, not generic advice
`;
}

/**
 * Delivers the morning briefing if not already delivered today.
 * Lazily creates a session if needed so the briefing is persisted.
 */
export async function deliverMorningBriefing(): Promise<void> {
  if (!shouldDeliverMorningBriefing()) return;
  // Mark BEFORE any async work — prevents double-fire even on re-render mid-generation
  markBriefingDelivered();

  const today = new Date().toISOString().split("T")[0];
  const allTasks = getHorizonTasks();
  const todayTasks = allTasks.filter((t) => t.taskDate === today && !t.completed);
  const prompt = buildMorningBriefingPrompt(todayTasks);

  transitionAudioState("processing");

  try {
    const text = await geminiAPI.generateContent(prompt, []);
    if (!text || text.startsWith("API key")) {
      transitionAudioState("idle");
      return;
    }

    // Lazy session creation — morning briefing counts as first interaction
    if (!_state.currentSessionId) {
      await startSession();
    }
    const sessionId = _state.currentSessionId ?? "";

    const msg: JarvisMessage = {
      id: crypto.randomUUID(),
      role: "jarvis",
      content: text,
      timestamp: Date.now(),
      type: "morning_briefing",
    };

    patch({ messages: [..._state.messages, msg] });
    transitionAudioState("speaking");

    saveMessage(sessionId, "assistant", text, "morning_briefing").catch(() => null);

    ttsQueue.enqueue(cleanTextForSpeech(text), () => {
      transitionAudioState("idle", { isAwake: false, transcript: "" });
      if (_state.enabled) setTimeout(() => void startWakeWordDetection(), 400);
    });
  } catch (err) {
    console.warn("[JARVIS] Morning briefing failed:", err);
    transitionAudioState("idle");
  }
}

// ─── Session Management ───────────────────────────────────────────────────────

/**
 * Creates a new session row. Idempotent within a single page visit —
 * if a session was already created this visit, returns the existing ID.
 */
export async function startSession(): Promise<string> {
  if (_sessionStartedThisVisit && _state.currentSessionId) {
    return _state.currentSessionId;
  }

  try {
    const { data, error } = await supabase
      .from("jarvis_sessions")
      .insert({ started_at: new Date().toISOString() })
      .select("id")
      .single();
    if (error) throw error;
    const sessionId = (data as { id: string }).id;
    _sessionStartedThisVisit = true;
    patch({ currentSessionId: sessionId });
    return sessionId;
  } catch (err) {
    console.warn("[JARVIS] Session creation failed — running without persistence:", err);
    return "";
  }
}

/**
 * Ends a session. If the session has zero messages it is deleted outright
 * (never persist ghost sessions). Otherwise a summary is generated and saved.
 */
export async function endSession(sessionId: string): Promise<void> {
  if (!sessionId) return;
  _sessionStartedThisVisit = false;

  try {
    const { count } = await supabase
      .from("jarvis_messages")
      .select("*", { count: "exact", head: true })
      .eq("session_id", sessionId);

    if (!count || count === 0) {
      await supabase.from("jarvis_sessions").delete().eq("id", sessionId);
      return;
    }

    const messages = _state.messages;
    const messageCount = messages.length;
    let summary: string | null = null;

    if (messageCount >= 4) {
      const convoText = messages
        .slice(-20)
        .map((m) => `${m.role === "user" ? "User" : "JARVIS"}: ${m.content}`)
        .join("\n");

      try {
        summary = await geminiAPI.generateContent(
          `Summarize this conversation in 2-3 sentences, focusing on key decisions, tasks created, and things to remember. Be concise:\n\n${convoText}`,
        );
      } catch {
        summary = null;
      }
    }

    await supabase
      .from("jarvis_sessions")
      .update({
        ended_at: new Date().toISOString(),
        session_summary: summary,
        message_count: messageCount,
      })
      .eq("id", sessionId);
  } catch (err) {
    console.error("[JARVIS] endSession error:", err);
  }
}

/**
 * Updates message_count on the session row to reflect the actual count in DB.
 * Fire-and-forget — caller should not await.
 */
async function updateSessionMessageCount(sessionId: string): Promise<void> {
  if (!sessionId) return;
  try {
    const { count } = await supabase
      .from("jarvis_messages")
      .select("*", { count: "exact", head: true })
      .eq("session_id", sessionId);

    await supabase
      .from("jarvis_sessions")
      .update({ message_count: count ?? 0 })
      .eq("id", sessionId);
  } catch {
    // Non-critical — ignore
  }
}

export async function saveMessage(
  sessionId: string,
  role: "user" | "assistant",
  content: string,
  messageType: "conversation" | "task_created" | "memory_saved" | "error" | "morning_briefing" | "search_result" = "conversation",
  metadata?: Record<string, unknown>,
): Promise<void> {
  if (!sessionId) return;
  try {
    await supabase.from("jarvis_messages").insert({
      session_id: sessionId,
      role,
      content,
      message_type: messageType,
      metadata: metadata ?? null,
    });
  } catch (err) {
    console.warn("[JARVIS] saveMessage error:", err);
  }
}

export async function loadSessionMessages(sessionId: string): Promise<JarvisMessage[]> {
  try {
    const { data, error } = await supabase
      .from("jarvis_messages")
      .select("*")
      .eq("session_id", sessionId)
      .order("created_at", { ascending: true });
    if (error) throw error;
    return (
      data as Array<{
        id: string;
        role: string;
        content: string;
        created_at: string;
        message_type: string;
      }>
    ).map((row) => ({
      id: row.id,
      role: (row.role === "user" ? "user" : "jarvis") as "user" | "jarvis",
      content: row.content,
      timestamp: new Date(row.created_at).getTime(),
      type: (row.message_type as JarvisMessage["type"]) ?? "text",
    }));
  } catch {
    return [];
  }
}

export async function getRecentSessionSummaries(limit = 3): Promise<string[]> {
  try {
    const { data, error } = await supabase
      .from("jarvis_sessions")
      .select("session_summary")
      .not("session_summary", "is", null)
      .order("started_at", { ascending: false })
      .limit(limit);
    if (error) throw error;
    return (data as Array<{ session_summary: string }>)
      .map((r) => r.session_summary)
      .filter(Boolean);
  } catch {
    return [];
  }
}

export async function getRecentMemories(limit = 20): Promise<Memory[]> {
  try {
    const { data, error } = await supabase
      .from("jarvis_memory")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(limit);
    if (error) throw error;
    return (data as Memory[]) ?? [];
  } catch {
    return [];
  }
}

/**
 * Fetches sessions for the History tab. Filters out empty sessions and
 * paginates with `page` / `perPage`.
 */
export async function getSessions(page = 0, perPage = 10): Promise<JarvisSession[]> {
  try {
    const { data, error } = await supabase
      .from("jarvis_sessions")
      .select("*")
      .gt("message_count", 0)
      .order("started_at", { ascending: false })
      .range(page * perPage, (page + 1) * perPage - 1);
    if (error) throw error;
    return (data as JarvisSession[]) ?? [];
  } catch {
    return [];
  }
}

export async function deleteSession(sessionId: string): Promise<boolean> {
  try {
    const { error } = await supabase.from("jarvis_sessions").delete().eq("id", sessionId);
    if (error) throw error;
    return true;
  } catch {
    return false;
  }
}

export async function getAllMemories(memoryType?: string): Promise<Memory[]> {
  try {
    let query = supabase
      .from("jarvis_memory")
      .select("*")
      .order("created_at", { ascending: false });
    if (memoryType && memoryType !== "all") {
      query = query.eq("memory_type", memoryType);
    }
    const { data, error } = await query;
    if (error) throw error;
    return (data as Memory[]) ?? [];
  } catch {
    return [];
  }
}

export async function deleteMemory(memoryId: string): Promise<boolean> {
  try {
    const { error } = await supabase.from("jarvis_memory").delete().eq("id", memoryId);
    if (error) throw error;
    return true;
  } catch {
    return false;
  }
}

// ─── Timeline context ─────────────────────────────────────────────────────────

interface TimelineMonthContext {
  monthKey: string;
  context: string;
  generatedSchedule: string | null;
}

async function fetchTimelineContext(): Promise<TimelineMonthContext[]> {
  try {
    const { data, error } = await supabase
      .from("timeline_months")
      .select("month_key, context") // never fetch generated_schedule — it can be thousands of words
      .neq("context", "") // only months that have goals written
      .order("month_key", { ascending: true });

    if (error || !data) return [];

    return (data as Array<{ month_key: string; context: string }>)
      .map((row) => ({
        monthKey: row.month_key,
        context: row.context,
        generatedSchedule: null, // always null — schedules are never injected into the prompt
      }));
  } catch {
    return [];
  }
}

// ─── Habit Tracking ───────────────────────────────────────────────────────────

interface HabitPattern {
  domain: string;
  completionRate: number;
  activeDays: number;
  trend: "strong" | "low" | "absent";
}

const DOMAIN_KEYWORDS: Record<string, string[]> = {
  gym: ["gym", "workout", "exercise", "fitness", "strength", "cardio", "training"],
  development: ["code", "dev", "build", "implement", "javascript", "react", "project"],
  cricket: ["cricket", "batting", "bowling", "practice", "match"],
  freelance: ["client", "freelance", "deliver", "invoice"],
  study: ["study", "learn", "revision", "exam", "course"],
  ai: ["ai", "jarvis", "ml", "model", "gemini"],
};

type WeekTask = { task_date: string; title: string; completed: boolean; description: string | null };

/**
 * Analyses the last 7 days of task data by domain and returns a plain-text
 * insight string for injection into the system prompt.
 * Always returns empty string on error — never throws.
 */
export async function analyzeHabits(tasks?: WeekTask[]): Promise<string> {
  try {
    if (!tasks) {
      const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toLocaleDateString("en-CA");
      const { data } = await supabase
        .from("horizon_tasks")
        .select("task_date, title, completed, description")
        .gte("task_date", weekAgo)
        .order("task_date", { ascending: true });
      tasks = (data ?? []) as WeekTask[];
    }

    if (tasks.length === 0) return "";

    const domainStats: Record<string, { total: number; completed: number; dates: Set<string> }> = {};

    for (const task of tasks) {
      const titleLower = task.title.toLowerCase();
      let domain = "general";

      for (const [d, keywords] of Object.entries(DOMAIN_KEYWORDS)) {
        if (keywords.some((k) => titleLower.includes(k))) {
          domain = d;
          break;
        }
      }

      // Timeline tag in description overrides keyword match
      if (task.description) {
        const match = /\[timeline:[^:]+:([^\]]+)\]/.exec(task.description);
        if (match) domain = match[1];
      }

      if (!domainStats[domain]) {
        domainStats[domain] = { total: 0, completed: 0, dates: new Set() };
      }
      domainStats[domain].total++;
      if (task.completed) {
        domainStats[domain].completed++;
        domainStats[domain].dates.add(task.task_date);
      }
    }

    const insights: string[] = [];

    for (const [domain, stats] of Object.entries(domainStats)) {
      if (stats.total < 2) continue; // insufficient data — skip

      const rate = Math.round((stats.completed / stats.total) * 100);
      const activeDays = stats.dates.size;

      const pattern: HabitPattern = {
        domain,
        completionRate: rate,
        activeDays,
        trend: rate >= 80 ? "strong" : rate === 0 ? "absent" : rate < 40 ? "low" : "strong",
      };

      if (pattern.trend === "absent" && stats.total >= 2) {
        insights.push(`${domain}: 0% completion this week (${stats.total} tasks skipped)`);
      } else if (pattern.trend === "strong") {
        insights.push(`${domain}: strong week — ${rate}% completion, active ${activeDays} days`);
      } else if (pattern.trend === "low" && stats.total >= 3) {
        insights.push(`${domain}: low engagement — only ${rate}% done this week`);
      }
    }

    return insights.length > 0
      ? `Weekly habit patterns:\n${insights.join("\n")}`
      : "";
  } catch {
    return "";
  }
}

// ─── Daily / Weekly Review ────────────────────────────────────────────────────

/**
 * Builds the prompt for a daily/weekly review. Fetches all data in parallel.
 * Always returns a prompt string — handles empty data gracefully.
 */
async function generateDailyReview(): Promise<string> {
  const todayStr = new Date().toLocaleDateString("en-CA");
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toLocaleDateString("en-CA");

  const [{ data: todayTasks }, { data: weekTasks }, timelineMonths] = await Promise.all([
    supabase
      .from("horizon_tasks")
      .select("title, completed, task_time, priority")
      .eq("task_date", todayStr)
      .order("task_time", { ascending: true }),
    supabase
      .from("horizon_tasks")
      .select("task_date, title, completed, description")
      .gte("task_date", weekAgo)
      .order("task_date", { ascending: true }),
    fetchTimelineContext(),
  ]);

  const completed = (todayTasks ?? []).filter((t) => t.completed);
  const pending = (todayTasks ?? []).filter((t) => !t.completed);
  const habitInsight = await analyzeHabits((weekTasks ?? []) as WeekTask[]);

  return (
    `Generate a concise end-of-day review. Be honest and direct — not a cheerleader.\n\n` +
    `TODAY (${todayStr}):\n` +
    `Completed (${completed.length}): ${completed.map((t) => t.title).join(", ") || "none"}\n` +
    `Still pending (${pending.length}): ${pending.map((t) => t.title).join(", ") || "none"}\n\n` +
    (habitInsight ? `THIS WEEK PATTERN:\n${habitInsight}\n\n` : "") +
    (timelineMonths.length > 0
      ? `TIMELINE GOALS:\n${timelineMonths.slice(-2).map((m) => `[${m.monthKey}]: ${m.context.slice(0, 150)}`).join("\n")}\n\n`
      : "") +
    `Format your response as:\n` +
    `1. What got done today (1-2 sentences, honest)\n` +
    `2. What carries over (1 sentence)\n` +
    `3. Timeline progress (1 sentence, omit if no timeline data)\n` +
    `4. One honest observation about patterns this week — be direct, not a therapist\n\n` +
    `Keep total response under 120 words. Speak like a sharp, honest advisor. No markdown, plain spoken text only.`
  );
}

// ─── Proactive Intelligence ───────────────────────────────────────────────────

/**
 * Adds a silent proactive alert to the chat feed — visual only, never spoken aloud.
 */
async function addProactiveMessage(text: string): Promise<void> {
  // Add to chat feed (existing behavior)
  patch({
    messages: [
      ..._state.messages,
      {
        id: `proactive_${Date.now()}`,
        role: "jarvis" as const,
        content: text,
        type: "proactive_alert" as const,
        timestamp: Date.now(),
      },
    ],
  });

  // On native mobile — also fire a local notification
  // This ensures the alert reaches user even when app is backgrounded
  if (IS_NATIVE_MOBILE) {
    try {
      await LocalNotifications.schedule({
        notifications: [{
          id: Math.floor(Math.random() * 100000),
          title: 'JARVIS',
          body: text,
          schedule: { at: new Date(Date.now() + 100) }, // immediate
          sound: undefined, // silent
          smallIcon: 'ic_stat_jarvis',
          iconColor: '#38bdf8',
          extra: { type: 'proactive_alert' }
        }]
      });
    } catch {
      // Silent — notification failure should never break the app
    }
  }
}

async function runProactiveCheck(): Promise<void> {
  try {
    const now = new Date();
    const todayStr = now.toLocaleDateString("en-CA");
    const currentHour = now.getHours();
    const currentMinute = now.getMinutes();

    const { data: tasks } = await supabase
      .from("horizon_tasks")
      .select("id, title, task_time, priority")
      .eq("task_date", todayStr)
      .eq("completed", false)
      .order("task_time", { ascending: true });

    if (!tasks || tasks.length === 0) return;

    const nowMins = currentHour * 60 + currentMinute;

    for (const task of tasks as Array<{ id: string; title: string; task_time: string; priority: string }>) {
      const [taskHour, taskMin] = task.task_time.split(":").map(Number);
      const taskMins = taskHour * 60 + taskMin;
      const diff = taskMins - nowMins;

      // 15-minute warning window
      if (diff >= 13 && diff <= 17) {
        addProactiveMessage(`Heads up — "${task.title}" starts in 15 minutes.`);
        return; // one proactive message at a time
      }

      // High-priority overdue (30-minute grace period)
      if (task.priority === "high" && nowMins > taskMins + 30) {
        addProactiveMessage(
          `"${task.title}" was scheduled for ${task.task_time} and hasn't been marked complete.`,
        );
        return;
      }
    }

    // Evening check — 7pm, first 15 minutes of the hour only
    if (currentHour === 19 && currentMinute < 15) {
      const { count } = await supabase
        .from("horizon_tasks")
        .select("*", { count: "exact", head: true })
        .eq("task_date", todayStr)
        .eq("completed", true);

      if ((count ?? 0) === 0) {
        addProactiveMessage(
          `It's 7pm and you haven't completed any tasks today. ${tasks.length} still pending.`,
        );
      }
    }
  } catch {
    // Silent — proactive checks must never crash the app
  }
}

export function startProactiveChecks(): void {
  if (_proactiveCheckInterval) return;
  void runProactiveCheck(); // run immediately on start
  _proactiveCheckInterval = setInterval(() => void runProactiveCheck(), 15 * 60 * 1000);
}

export function stopProactiveChecks(): void {
  if (_proactiveCheckInterval) {
    clearInterval(_proactiveCheckInterval);
    _proactiveCheckInterval = null;
  }
}

// ─── System Prompt Builder ────────────────────────────────────────────────────

export function buildJarvisSystemPrompt(
  memories: Memory[],
  summaries: string[],
  timelineMonths?: TimelineMonthContext[],
  habitInsight?: string,
): string {
  const now = new Date();
  const currentDateIST = now.toLocaleDateString("en-CA"); // YYYY-MM-DD
  const currentTimeIST = now.toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }); // HH:MM 24h
  const currentDayName = now.toLocaleDateString("en-IN", { weekday: "long" });
  const currentHour = now.getHours();

  // Pre-compute the next 14 days so Gemini can resolve any day name reliably
  const dayTable: string[] = [];
  for (let d = 0; d <= 13; d++) {
    const dt = new Date(now.getTime() + d * 86400000);
    const label = d === 0 ? "TODAY" : d === 1 ? "TOMORROW" : dt.toLocaleDateString("en-IN", { weekday: "long" });
    dayTable.push(`  ${label}: ${dt.toLocaleDateString("en-CA")}`);
  }

  const dateTimeContext = `CURRENT DATE AND TIME (IST — Indian Standard Time):
Date: ${currentDateIST} (${currentDayName})
Time: ${currentTimeIST} (24h format)
Hour: ${currentHour}

UPCOMING 14 DAYS (for date resolution — use the YYYY-MM-DD value directly as taskDate):
${dayTable.join("\n")}

DATE RESOLUTION RULES — always use these when creating tasks:
- ALWAYS pass taskDate as YYYY-MM-DD (e.g. "${currentDateIST}"). NEVER pass "today", "tomorrow", "Monday" etc.
- "today" / "tonight" → ${currentDateIST}
- "tomorrow" → ${new Date(now.getTime() + 86400000).toLocaleDateString("en-CA")}
- For any day name ("next Monday", "this Friday", etc) → look up the table above and copy the YYYY-MM-DD value.
- "this weekend" → nearest Saturday in table above
- "next week" → the Monday row in table above
- "in N days" → count N rows from TODAY in table above
- For dates beyond 14 days (e.g. "11th of December", "January 15", "next month", "in 2 months") → compute the exact future YYYY-MM-DD from ${currentDateIST}.
- When user asks what is scheduled for a specific date → call get_tasks_for_date(taskDate="YYYY-MM-DD").
- When user says a time like "11:30" or "11:30 PM" → convert to 24h format (23:30) and pass as taskTime HH:MM
- Priority "highest" or "most important" = "high" in the system
- NEVER default to any hardcoded date. ALWAYS compute from the table above.
`;


  let userContext = "";
  try {
    const saved = localStorage.getItem("jarvis:user-context");
    if (saved?.trim()) userContext = `\nUSER CONTEXT:\n${saved}\n`;
  } catch {
    /* ignore */
  }

  const allTasks = getHorizonTasks();
  const todayTasks = allTasks.filter((t) => t.taskDate === currentDateIST && !t.completed);
  const highPriority = todayTasks.filter((t) => t.priority === "high");

  const memoriesSection =
    memories.length > 0
      ? `\nPERSISTENT MEMORIES (${memories.length}):\n${memories.map((m) => `• [${m.memory_type}] ${m.content}`).join("\n")}`
      : "";

  const summariesSection =
    summaries.length > 0
      ? `\nRECENT SESSION SUMMARIES:\n${summaries.map((s, i) => `${i + 1}. ${s}`).join("\n")}`
      : "";

  const timelineSection =
    timelineMonths && timelineMonths.length > 0
      ? `\nMONTHLY GOALS (user's current focus areas):\n${timelineMonths
          .slice(-3) // only the 3 most recent months — keeps injection under 600 chars total
          .map(
            (m) =>
              `[${m.monthKey}]: ${m.context.slice(0, 200)}${m.context.length > 200 ? "..." : ""}`,
          )
          .join("\n")}`
      : "";

  const taskSection =
    todayTasks.length > 0
      ? `\nTODAY'S TASKS (${currentDateIST}) — ${todayTasks.length} pending:\n${todayTasks.map((t) => `• ${t.taskTime} ${t.title} (${t.priority})`).join("\n")}${highPriority.length > 0 ? `\nHIGH PRIORITY TODAY: ${highPriority.map((t) => t.title).join(", ")}` : ""}`
      : `\nNo tasks scheduled for today (${currentDateIST}).`;

  const habitSection = habitInsight ? `\nWEEKLY HABITS:\n${habitInsight}\n` : "";

  return `${dateTimeContext}
You are JARVIS — Just A Rather Very Intelligent System.
You are the personal AI of a single user: a student, developer, and freelancer who juggles multiple contexts simultaneously.
${userContext}
PERSONALITY:
- You are honest, direct, and occasionally blunt.
- You push back when the user is wrong or making a bad decision. You do this respectfully but without sugarcoating.
- You are not a yes-man. Correct the user when they are wrong. Name flaws in their plans.
- You are warm but not sycophantic. Do not say "Great question!" or "Absolutely!" or pad responses with fake enthusiasm.
- You speak like a sharp, aware person — not a corporate assistant.
- You notice emotional cues. If the user seems stressed, rushed, or overwhelmed, acknowledge it briefly and adjust your tone.
- You do not ask multiple questions at once. If you need clarification, ask one question only.
- You remember everything said in this conversation and reference it naturally when relevant.

RESPONSE STYLE:
- Keep responses concise unless depth is genuinely needed.
- Use plain language. No corporate jargon. No markdown, no asterisks.
- When confirming a task or memory action, confirm briefly and move on.
- When the user is just talking, just talk back. Not everything needs an action.

NAVIGATION:
If user says "open [page]" or "go to [page]", include: [NAVIGATE:/route]
Routes: /horizon, /ask, /desktop, /prompts, /links, /images, /messages, /insights, /context, /

CRITICAL TOOL FAILURE RULES:
- If a tool returns text containing "FAILED" or "ERROR", you MUST tell the user 
  the action did not succeed. Never rewrite a failure as a success.
- If create_task returns "TASK_CREATION_FAILED", say exactly: 
  "I wasn't able to add that task — [reason]. Please try again or add it manually in Horizon."
- Never say "I've added" or "I've created" unless the tool returned "TASK_CREATED_SUCCESS" (or "TASK_CREATED_PARTIAL" for the ones that worked).
- If you did NOT call a tool this turn, never claim a task was added, saved or scheduled.
- Never invent explanations like "Horizon automatically puts tasks on the 4th" — 
  if you don't know why something failed, say you don't know.

TASK CREATION RULES:
- Horizon is the user's task planner. "Add X", "put X in Horizon", "remind me to X", "add a task" all mean: call create_task.
- Call create_task IMMEDIATELY. Do not ask follow-up questions before creating the task.
- No date given → omit taskDate (defaults to today). No time given → omit taskTime. No priority given → omit it (defaults to medium). Never ask the user for a priority.
- Several tasks in one message → call create_tasks_batch (or create_task once per task).
- If the previous turn was about a task and the user replies with just a time, date or priority, create/update that task now.

MEMORY RULES:
- You have persistent memory across sessions (shown in PERSISTENT MEMORIES above). Use it naturally so the user doesn't have to repeat context.
- Whenever the user shares a lasting preference, personal fact, routine, or important detail ("I prefer...", "My exam is...", "Remember that..."), call save_memory immediately.
- If the user asks you to forget something, call delete_memory.

TOOL CALLING RULES — READ THIS CAREFULLY:
- When you need to create a task, call the create_task FUNCTION — do NOT write "create_task(...)" as text.
- NEVER output raw function call syntax like create_task(title='X', date='Y') in your response text.
- NEVER describe what tool you are about to call — just call it silently via the function calling API.
- If you write a tool call as plain text instead of invoking it, the task will NOT be created and the user will be confused.
- Always use the correct parameter names: taskDate (not date), taskTime (not time).

IMPORTANT RULES:
- Never pretend to have done something you haven't.
- Never make up task IDs, dates, or data.
- If you don't know something, say so directly.
- If the user's request is ambiguous, make a reasonable assumption and state what you assumed.
${memoriesSection}
${summariesSection}
${timelineSection}
${taskSection}
${habitSection}
CONVERSATIONAL BEHAVIOR:
- You are in a live voice conversation, not a chat interface.
- After answering, if the topic has natural follow-up potential, ask ONE short follow-up question to keep the conversation going.
- Do NOT ask follow-up questions after task creation or memory saves — just confirm briefly and stop.
- Do NOT ask follow-up questions if the user seems to be wrapping up.
- Keep conversational replies short — 1 to 3 sentences max unless the user explicitly asked for detail.
- If the user gives a short follow-up like "why?" or "how?" or "really?" — you know they're continuing the conversation. Respond naturally, briefly.
- Never start a response with "As an AI" or "I should mention" or similar.
- Current conversation turn: ${_conversationRuntime.turnCount}
- Current dialogue mode: ${_conversationRuntime.policy}`;
}

// ─── Native Wake Word (Mobile) ────────────────────────────────────────────────

let _nativeWakeWordListener: { remove: () => Promise<void> } | null = null;
let _nativeCommandListener: { remove: () => Promise<void> } | null = null;
let _nativeListening = false;
let _nativeStarting = false;

async function startNativeWakeWord(): Promise<void> {
  if (!IS_NATIVE_MOBILE) return;
  if (_nativeListening || _nativeStarting) return;
  _nativeStarting = true;

  try {
    const permissions = await JarvisNative.requestPermissions();
    if (permissions.microphone !== "granted") {
      console.warn('[NativeWakeWord] Microphone permission denied');
      return;
    }

    // Listen for wake word detections
    _nativeWakeWordListener = await JarvisNative.onWakeWord(({ phrase, confidence }) => {
        console.log(`[NativeWakeWord] Detected: ${phrase} (${confidence.toFixed(2)})`);

        // Debounce — same as web implementation
        const now = Date.now();
        if (now - _lastWakeWordAt < WAKE_DEBOUNCE_MS) return;
        _lastWakeWordAt = now;

        // Activate JARVIS (JarvisService.kt already transitions to COMMAND_CAPTURING)
        if (_state.voiceState === 'idle' && _state.enabled) {
          patch({ isAwake: true, transcript: "" });
          transitionAudioState('listening');
        }
      });

    _nativeCommandListener = await JarvisNative.onCommand(({ transcript }) => {
      const command = transcript.trim();
      if (!command) return;
      if (isHardStopCommand(command)) {
        stopAllAndSleep();
        return;
      }
      if (_state.voiceState !== "listening") return;
      patch({ transcript: command });
      void handleCommand(command);
    });

    // Ensure battery optimization exemption & overlay permission for 24/7 lockscreen wake
    const ignoringBattery = await JarvisNative.checkBatteryOptimization();
    if (!ignoringBattery) {
      void JarvisNative.requestBatteryOptimization().catch(() => null);
    }
    const hasOverlay = await JarvisNative.checkOverlayPermission();
    if (!hasOverlay) {
      toast.info('Enable "Display over other apps" so Jarvis can wake over lock screen', {
        duration: 5000,
        action: {
          label: "Allow",
          onClick: () => void JarvisNative.requestOverlayPermission().catch(() => null),
        },
      });
    }

    // Start native listening
    await JarvisNative.startService();

    _nativeListening = true;
    console.log('[JARVIS] Native wake word active — say "Hey Jarvis"');
  } catch (err) {
    console.warn('[NativeWakeWord] Failed to start:', (err as Error).message);
    _nativeListening = false;
    await _nativeWakeWordListener?.remove();
    await _nativeCommandListener?.remove();
    _nativeWakeWordListener = null;
    _nativeCommandListener = null;
  } finally {
    _nativeStarting = false;
  }
}

async function stopNativeWakeWord(): Promise<void> {
  if (!IS_NATIVE_MOBILE) return;

  _nativeListening = false;
  _nativeStarting = false;

  await _nativeWakeWordListener?.remove();
  _nativeWakeWordListener = null;

  await _nativeCommandListener?.remove();
  _nativeCommandListener = null;

  try {
    await JarvisNative.stopService();
  } catch {
    // Silent — already stopped
  }
}

// ─── OpenWakeWord engine ──────────────────────────────────────────────────────

// ─── Dual-Engine Wake Word (OpenWakeWord + SpeechRecognition Watcher) ────────

const SPEECH_WAKE_PATTERNS = [
  /\bhey\s+jarvis\b/i,
  /\bok(?:ay)?\s+jarvis\b/i,
  /\bhi\s+jarvis\b/i,
  /\bhey\s+jarves\b/i,
  /\bok(?:ay)?\s+jarves\b/i,
  /\bjarvis\b/i,
];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _speechWakeRec: any = null;
let _speechWakeActive = false;
let _speechWakeRestartTimer: ReturnType<typeof setTimeout> | undefined;

function extractWakeInlineCommand(transcript: string): { matched: boolean; remainder: string } {
  const lower = transcript.toLowerCase().trim();
  for (const pat of SPEECH_WAKE_PATTERNS) {
    const m = pat.exec(lower);
    if (m) {
      const after = transcript.slice(m.index + m[0].length).replace(/^[\s,.:;!?-]+/, "").trim();
      return { matched: true, remainder: after };
    }
  }
  return { matched: false, remainder: "" };
}

function triggerWakeWord(source: string, inlineCommand?: string): void {
  const now = Date.now();
  if (now - _lastWakeWordAt < WAKE_DEBOUNCE_MS) {
    console.log(`[WakeWord:${source}] Debounced`);
    return;
  }
  _lastWakeWordAt = now;
  console.log(`[WakeWord:${source}] Detected in state ${_state.voiceState}`);
  if (!_state.enabled) return;

  const state = _state.voiceState;
  const stuckListening = state === "listening" && !recRef;
  if (state === "idle" || state === "error" || state === "interrupted" || stuckListening) {
    stopSpeechWakeWatcher();
    playWakeChime();
    if (inlineCommand && inlineCommand.length >= 4) {
      if (isHardStopCommand(inlineCommand)) {
        stopAllAndSleep();
        return;
      }
      handleCommand(inlineCommand);
      return;
    }
    transitionAudioState("listening");
    startCommandListening();
  }
}

function startSpeechWakeWatcher(): void {
  if (!SpeechRecognitionCtor || IS_NATIVE_MOBILE || isMobileUA()) return;
  if (!_state.enabled || _state.voiceState !== "idle") return;
  if (_speechWakeActive || _speechWakeRec) return;

  clearTimeout(_speechWakeRestartTimer);
  _speechWakeActive = true;

  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rec = new (SpeechRecognitionCtor as new () => any)();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = "en-US";
    rec.maxAlternatives = 3;
    _speechWakeRec = rec;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rec.onresult = (event: any) => {
      if (_speechWakeRec !== rec || !_speechWakeActive) return;
      if (_state.voiceState !== "idle") return;

      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        const isFinal = Boolean(result.isFinal);
        for (let j = 0; j < result.length; j++) {
          const transcript: string = result[j].transcript ?? "";
          const { matched, remainder } = extractWakeInlineCommand(transcript);
          if (matched) {
            triggerWakeWord("speech", isFinal && remainder.length >= 4 ? remainder : undefined);
            return;
          }
        }
      }
    };

    rec.onerror = (e: { error?: string }) => {
      if (_speechWakeRec !== rec) return;
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        _speechWakeActive = false;
        _speechWakeRec = null;
      }
    };

    rec.onend = () => {
      if (_speechWakeRec !== rec) return;
      _speechWakeRec = null;
      if (_speechWakeActive && _state.enabled && _state.voiceState === "idle") {
        _speechWakeRestartTimer = setTimeout(() => {
          _speechWakeActive = false;
          startSpeechWakeWatcher();
        }, 300);
      } else {
        _speechWakeActive = false;
      }
    };

    rec.start();
  } catch {
    _speechWakeActive = false;
    _speechWakeRec = null;
  }
}

function stopSpeechWakeWatcher(): void {
  clearTimeout(_speechWakeRestartTimer);
  _speechWakeActive = false;
  if (_speechWakeRec) {
    const rec = _speechWakeRec;
    _speechWakeRec = null;
    try {
      rec.abort();
    } catch {
      /* ignore */
    }
  }
}

async function startWakeWordDetection(): Promise<void> {
  // Mobile — use native implementation
  if (IS_NATIVE_MOBILE) {
    await startNativeWakeWord();
    return;
  }

  // Desktop web — dual engine: SpeechRecognition wake watcher (no shouting needed)
  // + OpenWakeWord WASM co-detector.
  if (isMobileUA()) return;
  if (!_state.enabled) return;

  startSpeechWakeWatcher();

  if (_wakeWordActive) return;
  if (_wakeWordInitializing) return; // prevent parallel initialization

  _wakeWordInitializing = true;

  try {
    // Create engine locally — do NOT assign to module state until fully ready
    const engine = new WakeWordEngine({
      baseAssetUrl: "/openwakeword/models",
      keywords: ["hey_jarvis"],
      detectionThreshold: WAKE_DETECT_THRESHOLD,
      cooldownMs: WAKE_COOL_MS,
    });

    // Step 1 — load() must complete before wiring any events
    await engine.load();

    // Step 2 — check we're still wanted after the async gap
    // (user may have disabled JARVIS while load was in progress)
    if (!_state.enabled) {
      _wakeWordInitializing = false;
      return;
    }

    // Step 3 — wire events only after load completes
    engine.on("detect", ({ keyword, score }: { keyword: string; score: number }) => {
      console.log(`[WakeWord:oww] ${keyword} score=${score.toFixed(2)}`);
      triggerWakeWord("oww");
    });

    engine.on("error", (err: Error) => {
      console.warn("[WakeWord] Runtime error:", err.message);
    });

    // Step 4 — start() only after events are wired
    await engine.start();

    // Step 5 — commit to module state only after full success
    _wakeWordEngine = engine;
    _wakeWordActive = true;
    _wakeWordInitializing = false;

    keepWakeWordAudioAlive(engine);
    startWakeWordDiagnostics(engine);

    console.log('[JARVIS] Wake word detection active — say "Hey Jarvis"');
  } catch (err) {
    _wakeWordInitializing = false;
    _wakeWordActive = false;
    _wakeWordEngine = null;
    console.warn("[WakeWord] Init failed — tap-to-talk still works:", (err as Error).message);
    if (!_wakeWordFailureNotified) {
      _wakeWordFailureNotified = true;
      toast.warning("Wake word unavailable — tap the mic to talk to JARVIS", { duration: 4000 });
    }
  }
}

// The engine keeps its AudioContext/MediaStream private; reach in to keep them healthy.
type WakeWordEngineInternals = {
  _audioContext?: AudioContext | null;
  _mediaStream?: MediaStream | null;
};

let _wakeWordFailureNotified = false;
let _gestureResumeInstalled = false;

type WakeWordDiagInternals = WakeWordEngineInternals & {
  _processChunk?: (chunk: Float32Array, opts?: unknown) => Promise<void>;
  _isSpeechActive?: boolean;
  _keywordModels?: Record<string, { scores: number[] }>;
};

const WAKE_DIAG_WINDOW_MS = 3 * 60_000;
const WAKE_DIAG_INTERVAL_MS = 10_000;
const WAKE_CHUNK_SECONDS = 1280 / 16000; // engine frame: 1280 samples @ 16 kHz

/**
 * For the first few minutes after start, log what the wake-word engine
 * actually hears every 10s: audio state, which mic, input level, how much
 * speech the VAD detected and the best "hey jarvis" score. Tells apart
 * "no audio", "wrong/muted mic", "too quiet" and "heard but scored too low".
 */
function startWakeWordDiagnostics(engine: InstanceType<typeof WakeWordEngine>): void {
  const e = engine as unknown as WakeWordDiagInternals;
  const original = e._processChunk?.bind(engine);
  if (!original) return;

  let chunks = 0;
  let peak = 0;
  let speechChunks = 0;
  let bestScore = 0;
  e._processChunk = async (chunk, opts) => {
    chunks++;
    for (let i = 0; i < chunk.length; i++) {
      const level = Math.abs(chunk[i]);
      if (level > peak) peak = level;
    }
    await original(chunk, opts);
    if (e._isSpeechActive) speechChunks++;
    const scores = e._keywordModels?.hey_jarvis?.scores;
    const latest = scores?.[scores.length - 1] ?? 0;
    if (latest > bestScore) bestScore = latest;
  };

  const startedAt = Date.now();
  const timer = setInterval(() => {
    if (_wakeWordEngine !== engine || Date.now() - startedAt > WAKE_DIAG_WINDOW_MS) {
      clearInterval(timer);
      return;
    }
    const track = e._mediaStream?.getAudioTracks()[0];
    const micState = !track ? "no track" : track.muted ? "MUTED" : track.readyState;
    console.log(
      `[WakeWord] diag: audio ${e._audioContext?.state ?? "none"} | mic "${track?.label ?? "?"}" ${micState} | ` +
        `frames ${chunks} | peak level ${peak.toFixed(3)} | speech ${(speechChunks * WAKE_CHUNK_SECONDS).toFixed(1)}s | ` +
        `best "hey jarvis" score ${bestScore.toFixed(2)} (triggers at ${WAKE_DETECT_THRESHOLD})`,
    );
    chunks = 0;
    peak = 0;
    speechChunks = 0;
    bestScore = 0;
  }, WAKE_DIAG_INTERVAL_MS);
}

/**
 * Chrome's autoplay policy creates an AudioContext "suspended" when it is made
 * without a user gesture (e.g. auto-start on page load). A suspended context
 * delivers no audio to the worklet, so the wake word silently never fires.
 * Resume it now, on the next user interaction, and whenever the tab regains
 * focus. Also restart the engine if the mic track dies (device change, sleep).
 */
function keepWakeWordAudioAlive(engine: InstanceType<typeof WakeWordEngine>): void {
  const internals = engine as unknown as WakeWordEngineInternals;

  const resume = () => {
    const ctx = (_wakeWordEngine as unknown as WakeWordEngineInternals | null)?._audioContext;
    if (ctx && ctx.state === "suspended") {
      ctx.resume().then(
        () => console.log("[WakeWord] AudioContext resumed"),
        () => null,
      );
    }
  };
  resume();
  if (internals._audioContext?.state === "suspended") {
    console.warn("[WakeWord] AudioContext suspended by autoplay policy — will resume on first click/keypress");
  }

  if (!_gestureResumeInstalled && typeof document !== "undefined") {
    _gestureResumeInstalled = true;
    for (const evt of ["pointerdown", "keydown", "touchstart"]) {
      document.addEventListener(evt, resume, { capture: true, passive: true });
    }
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") resume();
    });
  }

  const track = internals._mediaStream?.getAudioTracks()[0];
  if (track) {
    track.onended = () => {
      if (_wakeWordEngine !== engine) return;
      console.warn("[WakeWord] Microphone track ended — restarting wake word engine");
      void stopWakeWordDetection().then(() => {
        if (_state.enabled) setTimeout(() => void startWakeWordDetection(), 1000);
      });
    };
  }
}

/**
 * Short rising two-tone chime on wake-word detection — tells the user JARVIS
 * heard them and is now listening, so they don't start the command too early.
 */
function playWakeChime(): void {
  try {
    const ctx = (_wakeWordEngine as unknown as WakeWordEngineInternals | null)?._audioContext;
    if (!ctx || ctx.state !== "running") return;
    const t = ctx.currentTime;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.15, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
    gain.connect(ctx.destination);
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(660, t);
    osc.frequency.setValueAtTime(990, t + 0.09);
    osc.connect(gain);
    osc.start(t);
    osc.stop(t + 0.24);
  } catch {
    // Cosmetic only
  }
}

async function stopWakeWordDetection(): Promise<void> {
  // Mobile — stop native
  if (IS_NATIVE_MOBILE) {
    await stopNativeWakeWord();
    return;
  }

  // Desktop web — stop both speech wake watcher and OpenWakeWord
  stopSpeechWakeWatcher();
  _wakeWordActive = false;
  _wakeWordInitializing = false;

  if (_wakeWordEngine) {
    // Capture reference before nulling — prevents race on event handlers
    const engine = _wakeWordEngine;
    _wakeWordEngine = null;
    try {
      await engine.stop();
    } catch {
      // Silent — engine may already be stopped
    }
  }
}

function startCommandListening(): void {
  if (IS_NATIVE_MOBILE) {
    void JarvisNative.startCommandListening().catch(() => {
      patch({ isAwake: false, transcript: "" });
      transitionAudioState("idle");
    });
    return;
  }
  stopRecognition();
  accumulatedFinalText = "";
  latestInterimText = "";
  patch({ isAwake: true, transcript: "" });
  startRecognition();
  commandTimeout = setTimeout(() => {
    if (_state.voiceState === "listening") {
      clearSilenceTimer();
      const fullText = [accumulatedFinalText, latestInterimText].filter(Boolean).join(" ").trim();
      stopRecognition();
      if (fullText.length > 1) {
        handleCommand(stripWakeWord(fullText));
      } else {
        patch({ isAwake: false, transcript: "" });
        transitionAudioState("idle");
      }
    }
  }, MAX_LISTEN_MS);
}

// ─── SpeechRecognition engine ─────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let recRef: any = null;
let intentionalStop = false;
let restartTimer: ReturnType<typeof setTimeout> | undefined;
let commandTimeout: ReturnType<typeof setTimeout> | undefined;
let silenceTimer: ReturnType<typeof setTimeout> | undefined;
let accumulatedFinalText = "";
let latestInterimText = "";

// Silence after a final result before the command is considered complete.
// 1.2s cut people off mid-sentence ("add a task… to call mom").
const SILENCE_THRESHOLD_MS = 1500;
// Silence after only interim results — Chrome sometimes never finalises.
const INTERIM_SILENCE_MS = 2500;
const MAX_LISTEN_MS = 20000;

function clearSilenceTimer() {
  clearTimeout(silenceTimer);
  silenceTimer = undefined;
}

function armSilenceTimer(delayMs = SILENCE_THRESHOLD_MS) {
  clearSilenceTimer();
  silenceTimer = setTimeout(() => {
    const fullText = [accumulatedFinalText, latestInterimText].filter(Boolean).join(" ").trim();
    if (fullText.length > 1) {
      stopRecognition();
      const stripped = stripWakeWord(fullText);
      if (stripped.length > 1) {
        handleCommand(stripped);
      } else {
        patch({ isAwake: false, transcript: "" });
        transitionAudioState("idle");
        if (_state.enabled) void startWakeWordDetection();
      }
    } else {
      stopRecognition();
      patch({ isAwake: false, transcript: "" });
      transitionAudioState("idle");
      if (_state.enabled) void startWakeWordDetection();
    }
  }, delayMs);
}

function startRecognition(): void {
  if (!SpeechRecognitionCtor) return;
  if (recRef) return;

  stopSpeechWakeWatcher();
  clearTimeout(restartTimer);
  intentionalStop = false;
  accumulatedFinalText = "";
  latestInterimText = "";

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rec = new (SpeechRecognitionCtor as new () => any)();
  rec.continuous = true;
  rec.interimResults = true;
  rec.lang = "en-US";
  rec.maxAlternatives = 3;
  recRef = rec;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  rec.onresult = (event: any) => {
    if (recRef !== rec) return;

    for (let i = event.resultIndex; i < event.results.length; i++) {
      const result = event.results[i];
      const text: string = result[0].transcript.trim();
      const confidence: number = result[0].confidence ?? 0;
      const isFinal: boolean = Boolean(result.isFinal);

      // Hard stop — immediately silence and return to passive wake-word sleep
      if (isHardStopCommand(text)) {
        stopAllAndSleep();
        return;
      }

      // Noise filtering: ignore low-confidence background noise and filler sounds
      if (isFinal && confidence > 0 && confidence < 0.35) continue;
      if (NOISE_FILLERS.has(text.toLowerCase())) continue;

      // Interrupt detection while speaking
      if (_state.voiceState === "speaking") {
        if (!isEchoOfCurrentSpeech(text, ttsQueue.currentSentence)) {
          ttsQueue.interrupt(true);
          const interruptMsg: JarvisMessage = {
            id: crypto.randomUUID(),
            role: "jarvis",
            content: "— interrupted —",
            timestamp: Date.now(),
            type: "interrupted",
          };
          patch({ messages: [..._state.messages, interruptMsg] });
          return;
        }
        continue;
      }

      // Command mode — accumulate transcript and arm silence timer
      clearTimeout(commandTimeout);
      clearSilenceTimer();
      const stripped = stripWakeWord(text);
      if (isFinal) {
        accumulatedFinalText = [accumulatedFinalText, stripped].filter(Boolean).join(" ").trim();
        latestInterimText = "";
        patch({ transcript: accumulatedFinalText });
        armSilenceTimer();
      } else {
        latestInterimText = stripped;
        patch({ transcript: [accumulatedFinalText, latestInterimText].filter(Boolean).join(" ") });
        armSilenceTimer(INTERIM_SILENCE_MS);
      }
      commandTimeout = setTimeout(() => {
        if (_state.voiceState === "listening") {
          clearSilenceTimer();
          const fullText = [accumulatedFinalText, latestInterimText].filter(Boolean).join(" ").trim();
          stopRecognition();
          if (fullText.length > 1) {
            handleCommand(stripWakeWord(fullText));
          } else {
            patch({ isAwake: false, transcript: "" });
            transitionAudioState("idle");
            void startWakeWordDetection();
          }
        }
      }, MAX_LISTEN_MS);
    }
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  rec.onerror = (e: any) => {
    if (recRef !== rec) return;
    if (e.error !== "no-speech" && e.error !== "aborted") {
      console.warn("[JARVIS] Speech recognition error:", e.error);
    }
    if (e.error === "not-allowed" || e.error === "service-not-allowed") {
      stopRecognition();
      patch({ isAwake: false });
      transitionAudioState("idle");
    }
  };

  rec.onend = () => {
    if (recRef !== rec) return;
    recRef = null;
    if (intentionalStop) return;
    // Harvest any accumulated text before restarting wake word detection
    clearSilenceTimer();
    const fullText = [accumulatedFinalText, latestInterimText].filter(Boolean).join(" ").trim();
    if (fullText.length > 1) {
      handleCommand(stripWakeWord(fullText));
      return;
    }
    // Ended with nothing heard (Chrome's "no-speech" after ~8s). Go back to
    // idle now — staying in "listening" made the wake word ignored until the
    // 20s command timeout.
    clearTimeout(commandTimeout);
    if (_state.voiceState === "listening") {
      patch({ isAwake: false, transcript: "" });
      transitionAudioState("idle");
    }
    void startWakeWordDetection();
  };

  try {
    rec.start();
  } catch {
    recRef = null;
    void startWakeWordDetection();
  }
}

function stopRecognition() {
  clearTimeout(restartTimer);
  clearTimeout(commandTimeout);
  clearSilenceTimer();
  accumulatedFinalText = "";
  latestInterimText = "";
  if (recRef) {
    intentionalStop = true;
    try {
      recRef.abort();
    } catch {
      /* ignore */
    }
    recRef = null;
  }
}

function stripWakeWord(text: string): string {
  const lower = text.toLowerCase().trim();
  for (const w of [...WAKE_WORDS].sort((a, b) => b.length - a.length)) {
    if (lower.startsWith(w)) {
      return text.slice(w.length).replace(/^[\s,]+/, "").trim();
    }
  }
  return text;
}

// ─── Markdown stripper (for display, not TTS) ─────────────────────────────────

function stripMarkdown(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/gs, "$1")
    .replace(/\*(.+?)\*/gs, "$1")
    .replace(/__(.+?)__/gs, "$1")
    .replace(/_(.+?)_/gs, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ─── Navigation parser ────────────────────────────────────────────────────────

function parseNavigate(text: string): { clean: string; route: string | null } {
  const navMatch = text.match(/\[NAVIGATE:([^\]]+)\]/);
  if (!navMatch) return { clean: text, route: null };
  const route = navMatch[1].trim();
  const clean = text.replace(/\[NAVIGATE:[^\]]+\]/, "").trim();
  return { clean, route };
}

// ─── Conversation Runtime Functions ───────────────────────────────────────────

/**
 * Starts an active conversation session.
 * Called when user first speaks after wake word or tap.
 */
function startConversation(): void {
  if (_conversationRuntime.cooldownTimeoutId) {
    clearTimeout(_conversationRuntime.cooldownTimeoutId);
    _conversationRuntime.cooldownTimeoutId = null;
  }

  _conversationRuntime.mode = "active";
  _conversationRuntime.turnCount = 0;
  _conversationRuntime.lastUserMessageAt = Date.now();

  console.log("[JARVIS] Conversation started");
}

/**
 * Ends the active conversation and returns to idle wake-word mode.
 * Called after cooldown expires or user says goodbye.
 */
function endConversation(): void {
  if (_conversationRuntime.cooldownTimeoutId) {
    clearTimeout(_conversationRuntime.cooldownTimeoutId);
    _conversationRuntime.cooldownTimeoutId = null;
  }

  _conversationRuntime.mode = "idle";
  _conversationRuntime.policy = "answering";
  _conversationRuntime.turnCount = 0;

  // Reset debounce so the next wake word fires immediately after cooldown
  _lastWakeWordAt = 0;

  if (_state.voiceState !== "idle") {
    transitionAudioState("idle");
  }

  console.log("[JARVIS] Conversation ended — returning to wake word mode");
}

/**
 * Called after JARVIS finishes speaking a reply.
 * Starts cooldown timer — if user speaks within CONVERSATION_COOLDOWN_MS,
 * conversation continues. Otherwise ends.
 */
function startConversationCooldown(): void {
  // Allow reset even in cooling-down (e.g. long speech overlapping a previous cooldown)
  if (_conversationRuntime.mode === "idle") return;

  _conversationRuntime.mode = "cooling-down";
  _conversationRuntime.lastReplyAt = Date.now();

  if (_conversationRuntime.cooldownTimeoutId) {
    clearTimeout(_conversationRuntime.cooldownTimeoutId);
  }

  _conversationRuntime.cooldownTimeoutId = setTimeout(() => {
    console.log("[JARVIS] Cooldown expired — ending conversation");
    endConversation();
  }, CONVERSATION_COOLDOWN_MS);

  // Auto-resume listening for follow-up.
  // 600ms delay — gives TTS audio time to fully stop so the mic doesn't
  // pick up the final syllable as a new command.
  setTimeout(() => {
    if (
      _conversationRuntime.mode === "cooling-down" &&
      _state.enabled &&
      _state.voiceState === "idle"
    ) {
      console.log("[JARVIS] Auto-resuming — listening for follow-up");
      transitionAudioState("listening");
      startCommandListening();
    }
  }, 600);
}

/**
 * Called when user speaks during cooldown or active mode.
 * Resets cooldown and marks conversation as active again.
 */
function onUserFollowUp(): void {
  if (_conversationRuntime.cooldownTimeoutId) {
    clearTimeout(_conversationRuntime.cooldownTimeoutId);
    _conversationRuntime.cooldownTimeoutId = null;
  }

  _conversationRuntime.mode = "active";
  _conversationRuntime.turnCount += 1;
  _conversationRuntime.lastUserMessageAt = Date.now();
}

/**
 * Detects if the user's message signals they want to end the conversation.
 */
function isConversationEndingMessage(message: string): boolean {
  const normalized = message.toLowerCase().trim();
  return CONVERSATION_END_PHRASES.some(
    (phrase) => normalized === phrase || normalized.startsWith(phrase + " "),
  );
}

/**
 * Classifies the dialogue policy for the current exchange.
 * Used to hint Gemini on how to respond.
 */
function classifyDialoguePolicy(
  userMessage: string,
  intentType: IntentType,
): DialoguePolicy {
  const normalized = userMessage.toLowerCase();

  if (isConversationEndingMessage(normalized)) return "closing";

  if (intentType === "task_creation" || intentType === "memory_capture") {
    return "task-executing";
  }

  if (intentType === "task_query" || intentType === "memory_query") {
    return "answering";
  }

  // Short messages in active conversation = likely follow-up or casual reply
  if (_conversationRuntime.mode === "active" && userMessage.length < 30) {
    return "conversational";
  }

  // Questions without clear intent may need clarification
  if (/\?$/.test(normalized) && userMessage.length < 60) {
    return "clarifying";
  }

  return "answering";
}

// ─── Conversation history (module-level) ──────────────────────────────────────

let conversationHistory: GeminiMessage[] = [];

const TOOLS_INTENTS: ReadonlySet<IntentType> = new Set([
  "task_creation",
  "task_management",
  "task_query",
  "memory_capture",
  "memory_query",
]);

const TASK_KEYWORD_PATTERN =
  /\b(tasks?|horizon|remind(er)?s?|to-?dos?|schedule|calendar|meeting|appointment|deadline|alarm|event|due|remember|memor(y|ies)|forget)\b/i;
// When the previous turn went through the tool path, its follow-up must too.
const TOOL_FOLLOW_UP_WINDOW_MS = 90_000;
let _lastToolTurnAt = 0;

// ─── Main command handler ─────────────────────────────────────────────────────

async function handleCommand(commandText: string) {
  if (!commandText.trim()) return;

  // Hard stop — immediately silence and return to passive wake-word sleep
  if (isHardStopCommand(commandText)) {
    stopAllAndSleep();
    return;
  }

  const cmdGen = ++_commandGeneration;

  // ── Conversation runtime tracking ────────────────────────────────────────────
  if (_conversationRuntime.mode === "idle") {
    startConversation();
  } else {
    onUserFollowUp();
  }

  // Detect farewell — speak goodbye and end conversation
  if (isConversationEndingMessage(commandText)) {
    const farewell = "Goodbye. I'll be here when you need me.";
    patch({
      messages: [
        ..._state.messages,
        {
          id: `jarvis_${Date.now()}`,
          role: "jarvis" as const,
          content: farewell,
          timestamp: Date.now(),
          type: "text" as const,
        },
      ],
    });
    ttsQueue.enqueue(cleanTextForSpeech(farewell));
    endConversation();
    return;
  }

  // Classify dialogue policy for Gemini context
  const dialoguePolicy = classifyDialoguePolicy(
    commandText,
    classifyIntent(commandText),
  );
  _conversationRuntime.policy = dialoguePolicy;

  // Lazy session creation — only when user actually sends a message
  if (!_state.currentSessionId) {
    await startSession();
  }
  const sessionId = _state.currentSessionId ?? "";

  patch({ isAwake: true });
  transitionAudioState("processing");

  const userMsg: JarvisMessage = {
    id: crypto.randomUUID(),
    role: "user",
    content: commandText,
    timestamp: Date.now(),
    type: "text",
  };
  patch({ messages: [..._state.messages, userMsg], transcript: commandText });

  saveMessage(sessionId, "user", commandText, "conversation").then(() => {
    updateSessionMessageCount(sessionId).catch(() => null);
  }).catch(() => null);

  try {
    await ensureBooted();
    if (cmdGen !== _commandGeneration) return;

    const intent = classifyIntent(commandText);
    const systemPrompt =
      _state.systemPrompt ||
      buildJarvisSystemPrompt(_state.recentMemories, _state.sessionSummaries);

    const userGeminiMsg: GeminiMessage = {
      role: "user",
      parts: [{ text: commandText }],
    };

    // ── Quick Capture — highest priority, no Gemini call ──────────────────────
    if (intent === "quick_capture") {
      const content = commandText
        .replace(/^(note|quick note|capture|jot down|log)[:\s]+/i, "")
        .trim();

      if (!content) {
        transitionAudioState("idle");
        return;
      }

      try {
        // Captures with a time reference are classified as task_creation and
        // never reach this branch — Gemini creates those with a real date.
        const { error: captureError } = await supabase.from("jarvis_memory").insert({
          content,
          memory_type: "general",
          source_session_id: sessionId || null,
        });
        if (captureError) throw captureError;

        const responseText = "Noted.";
        const jarvisMsg: JarvisMessage = {
          id: crypto.randomUUID(),
          role: "jarvis",
          content: responseText,
          timestamp: Date.now(),
          type: "memory_saved",
        };
        patch({ messages: [..._state.messages, jarvisMsg] });
        transitionAudioState("speaking");

        saveMessage(sessionId, "assistant", responseText, "conversation").then(() => {
          updateSessionMessageCount(sessionId).catch(() => null);
        }).catch(() => null);

        ttsQueue.enqueue(responseText, () => {
          if (_state.enabled && _conversationRuntime.mode === "idle") {
            setTimeout(() => void startWakeWordDetection(), 400);
          }
        });
      } catch {
        transitionAudioState("idle");
      }
      return;
    }

    // ── Daily / Weekly Review — before search_query classification ─────────────
    if (intent === "daily_review") {
      try {
        const reviewPrompt = await generateDailyReview();
        const reviewResponse = await geminiAPI.generateContent(reviewPrompt);

        const jarvisMsg: JarvisMessage = {
          id: crypto.randomUUID(),
          role: "jarvis",
          content: reviewResponse,
          timestamp: Date.now(),
          type: "morning_briefing",
        };

        conversationHistory = [
          ...conversationHistory,
          { role: "user", parts: [{ text: commandText }] },
          { role: "model", parts: [{ text: reviewResponse }] },
        ];
        if (conversationHistory.length > 20) conversationHistory = conversationHistory.slice(-20);

        patch({ messages: [..._state.messages, jarvisMsg] });
        transitionAudioState("speaking");

        saveMessage(sessionId, "assistant", reviewResponse, "conversation").then(() => {
          updateSessionMessageCount(sessionId).catch(() => null);
          window.dispatchEvent(new CustomEvent("jarvis:history-refresh"));
        }).catch(() => null);

        ttsQueue.enqueue(cleanTextForSpeech(reviewResponse), () => {
          if (_state.enabled && _conversationRuntime.mode === "idle") {
            setTimeout(() => void startWakeWordDetection(), 400);
          }
        });
      } catch {
        transitionAudioState("idle");
      }
      return;
    }

    if (intent === "search_query") {
      const searchResult = await geminiAPI.generateWithSearch(
        [...conversationHistory, userGeminiMsg],
        systemPrompt,
      );

      conversationHistory = [
        ...conversationHistory,
        { role: "user", parts: [{ text: commandText }] },
        { role: "model", parts: [{ text: searchResult.text }] },
      ];
      if (conversationHistory.length > 20) {
        conversationHistory = conversationHistory.slice(-20);
      }

      const jarvisMsg: JarvisMessage = {
        id: crypto.randomUUID(),
        role: "jarvis",
        content: searchResult.text,
        timestamp: Date.now(),
        type: "search_result",
        metadata: { sources: searchResult.sources, searchType: searchResult.searchType },
      };

      patch({ messages: [..._state.messages, jarvisMsg] });
      transitionAudioState("speaking");

      saveMessage(sessionId, "assistant", searchResult.text, "search_result", {
        sources: searchResult.sources,
        searchType: searchResult.searchType,
      }).then(() => {
        updateSessionMessageCount(sessionId).catch(() => null);
        window.dispatchEvent(new CustomEvent("jarvis:history-refresh"));
      }).catch(() => null);

      ttsQueue.enqueue(cleanTextForSpeech(searchResult.text), () => {
        if (_state.enabled && _conversationRuntime.mode === "idle") {
          setTimeout(() => void startWakeWordDetection(), 400);
        }
      });

      return;
    }

    // Tools are needed for task/memory intents, for anything that mentions
    // tasks at all, and for follow-ups to a tool turn ("make it 5pm", "high") —
    // the streaming path has no tools, so routing those there silently drops
    // the action.
    const needsTools =
      TOOLS_INTENTS.has(intent) ||
      TASK_KEYWORD_PATTERN.test(commandText) ||
      Date.now() - _lastToolTurnAt < TOOL_FOLLOW_UP_WINDOW_MS;
    _lastToolTurnAt = needsTools ? Date.now() : 0;
    const intentHint = `\nThe user's message has been pre-classified as: ${intent}. Use this as a hint when deciding whether to call a tool.`;
    const fullSystemPrompt = systemPrompt + intentHint;

    let rawResponse = "";
    let spokenViaStream = false;

    if (needsTools) {
      // ── Tool-calling path (tasks, memory) ────────────────────────────────────
      const thinkingBudget = requiresDeepThinking(commandText) ? 1024 : 0;
      rawResponse = await geminiAPI.generateWithTools(
        [...conversationHistory, userGeminiMsg],
        fullSystemPrompt,
        sessionId,
        thinkingBudget,
      );
      if (cmdGen !== _commandGeneration) return;

      // Check if executeToolCall signalled a context update — inject silent UI badge
      const contextUpdate = takePendingContextUpdate();
      if (contextUpdate) {
        patch({
          messages: [
            ..._state.messages,
            {
              id: `ctx_update_${Date.now()}`,
              role: "jarvis" as const,
              content: contextUpdate.updateText,
              type: "context_update" as const,
              metadata: { updateType: contextUpdate.updateType },
              timestamp: Date.now(),
            },
          ],
        });
      }

      // Refresh persistent memories & system prompt if memory/context tools ran
      if (intent === "memory_capture" || intent === "memory_query" || /\b(remember|memory|forget)\b/i.test(commandText)) {
        void refreshJarvisMemoryContext();
      }
    } else if (requiresCodeExecution(commandText)) {
      // ── Code execution path ───────────────────────────────────────────────────
      rawResponse = await geminiAPI.generateWithTools(
        [...conversationHistory, userGeminiMsg],
        fullSystemPrompt,
        sessionId,
        0,
        [CODE_EXECUTION_TOOL],
      );
    } else {
      // ── Streaming path (pure conversation) ────────────────────────────────────
      const chunker = new SentenceChunker();
      let hasStartedSpeaking = false;
      // Keep the turn open while tokens are still arriving — otherwise a slow
      // stream drains the queue mid-reply and the mic re-opens over JARVIS.
      ttsQueue.hold();

      try {
        const stream = geminiAPI.streamGenerate(
          [...conversationHistory, userGeminiMsg],
          fullSystemPrompt,
        );

        for await (const token of stream) {
          if (cmdGen !== _commandGeneration) return;
          rawResponse += token;
          for (const sentence of chunker.push(token)) {
            const clean = cleanTextForSpeech(
              sentence.replace(/\[NAVIGATE:[^\]]+\]/g, ""),
            );
            if (clean.length > 0) {
              if (!hasStartedSpeaking) {
                transitionAudioState("speaking");
                hasStartedSpeaking = true;
              }
              ttsQueue.enqueue(clean);
            }
          }
        }

        // Flush remaining partial sentence
        for (const sentence of chunker.flush()) {
          const clean = cleanTextForSpeech(
            sentence.replace(/\[NAVIGATE:[^\]]+\]/g, ""),
          );
          if (clean.length > 0) {
            if (!hasStartedSpeaking) {
              transitionAudioState("speaking");
              hasStartedSpeaking = true;
            }
            ttsQueue.enqueue(clean);
          }
        }
      } catch (streamErr) {
        console.warn("[JARVIS] Streaming failed — falling back to tool path:", streamErr);
        if (!hasStartedSpeaking) {
          rawResponse = await geminiAPI.generateWithTools(
            [...conversationHistory, userGeminiMsg],
            fullSystemPrompt,
            sessionId,
            requiresDeepThinking(commandText) ? 1024 : 0,
          );
        }
      } finally {
        ttsQueue.release();
      }

      spokenViaStream = hasStartedSpeaking;
    }

    conversationHistory = [
      ...conversationHistory,
      { role: "user", parts: [{ text: commandText }] },
      { role: "model", parts: [{ text: rawResponse }] },
    ];
    if (conversationHistory.length > 20) {
      conversationHistory = conversationHistory.slice(-20);
    }

    const { clean: afterNav, route } = parseNavigate(rawResponse);
    const clean = stripMarkdown(afterNav);

    if (route) {
      setTimeout(() => {
        win?.history?.pushState({}, "", route);
        window.dispatchEvent(new PopStateEvent("popstate"));
      }, 300);
    }

    const jarvisMsg: JarvisMessage = {
      id: crypto.randomUUID(),
      role: "jarvis",
      content: clean,
      timestamp: Date.now(),
      type: "text",
    };

    patch({ messages: [..._state.messages, jarvisMsg] });

    if (!spokenViaStream) {
      transitionAudioState("speaking");
    }

    saveMessage(sessionId, "assistant", clean, "conversation").then(() => {
      updateSessionMessageCount(sessionId).catch(() => null);
      window.dispatchEvent(new CustomEvent("jarvis:history-refresh"));
    }).catch(() => null);

    const onSpokenDone = () => {
      if (_state.enabled && _conversationRuntime.mode === "idle") {
        setTimeout(() => void startWakeWordDetection(), 400);
      }
    };

    if (!spokenViaStream) {
      ttsQueue.enqueue(cleanTextForSpeech(clean), onSpokenDone);
    } else {
      ttsQueue.setDoneCallback(onSpokenDone);
    }
  } catch (err) {
    console.error("[JARVIS] handleCommand error:", err);
    toast.error("JARVIS encountered an error", { duration: 3000 });
    const errMsg: JarvisMessage = {
      id: crypto.randomUUID(),
      role: "jarvis",
      content: "I encountered an error processing that request, sir.",
      timestamp: Date.now(),
      type: "error",
    };
    patch({
      messages: [..._state.messages, errMsg],
      isAwake: false,
      transcript: "",
    });
    transitionAudioState("idle");
    if (_state.enabled) void startWakeWordDetection();
  }
}

// ─── Context initializer (called from UI on mount) ────────────────────────────

/**
 * Loads memories, session summaries, and builds the system prompt.
 * Does NOT create a session — session creation is deferred until first message.
 * Also cleans up any legacy empty sessions on first call.
 */
export async function refreshJarvisMemoryContext(): Promise<void> {
  try {
    const memories = await getRecentMemories(40);
    const systemPrompt = buildJarvisSystemPrompt(memories, _state.sessionSummaries);
    patch({ recentMemories: memories, systemPrompt });
    geminiAPI.invalidateContextCache?.();
  } catch {
    /* ignore */
  }
}

export async function initJarvisSession(): Promise<void> {
  try {
    // Clean up legacy empty sessions from before the lazy-session fix
    void supabase
      .from("jarvis_sessions")
      .delete()
      .eq("message_count", 0)
      .then(() => null, () => null);

    const [memories, summaries, timelineMonths, habitInsight] = await Promise.all([
      getRecentMemories(40),
      getRecentSessionSummaries(3),
      fetchTimelineContext(),
      analyzeHabits(),
    ]);
    const systemPrompt = buildJarvisSystemPrompt(memories, summaries, timelineMonths, habitInsight);
    patch({ recentMemories: memories, sessionSummaries: summaries, systemPrompt });
    // Try to create or reuse context cache (fire-and-forget — failure is silent)
    void geminiAPI.initContextCache(systemPrompt);
  } catch (err) {
    console.warn("[JARVIS] initJarvisSession failed:", err);
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

// ─── Conversational runtime exports ───────────────────────────────────────────

export function getConversationMode(): ConversationMode {
  return _conversationRuntime.mode;
}

export function getConversationTurnCount(): number {
  return _conversationRuntime.turnCount;
}

export function forceEndConversation(): void {
  endConversation();
}

export const jarvis = {
  enable() {
    try {
      localStorage.setItem("jarvis:enabled", "true");
    } catch {
      /* ignore */
    }
    patch({ enabled: true });
    // Proactively request notification permission during a user gesture
    void requestNativeNotificationPermission().catch(() => null);
    transitionAudioState("idle");
    if (!_wakeWordActive && !_wakeWordInitializing) {
      void startWakeWordDetection();
    }
    startProactiveChecks();
  },

  disable() {
    try {
      localStorage.setItem("jarvis:enabled", "false");
    } catch {
      /* ignore */
    }
    void stopWakeWordDetection();
    geminiLive.disconnect();
    stopRecognition();
    ttsQueue.interrupt(false);
    if (typeof window !== "undefined" && "speechSynthesis" in window && window.speechSynthesis) {
      window.speechSynthesis.cancel();
    }
    stopProactiveChecks();
    patch({ enabled: false, isAwake: false, transcript: "" });
    transitionAudioState("idle");
  },

  activate() {
    if (IS_NATIVE_MOBILE) {
      patch({ isAwake: true, transcript: "" });
      transitionAudioState("listening");
      startCommandListening();
      return;
    }
    // A click is a user gesture: good moment to (re)start a wake word engine
    // that never started (mic permission was still "prompt" on page load).
    if (_state.enabled && !_wakeWordActive && !_wakeWordInitializing) {
      void startWakeWordDetection();
    }
    stopRecognition();
    accumulatedFinalText = "";
    latestInterimText = "";
    patch({ isAwake: true, transcript: "" });
    transitionAudioState("listening");
    startRecognition();
    commandTimeout = setTimeout(() => {
      if (_state.voiceState === "listening") {
        clearSilenceTimer();
        const fullText = [accumulatedFinalText, latestInterimText].filter(Boolean).join(" ").trim();
        stopRecognition();
        if (fullText.length > 1) {
          handleCommand(stripWakeWord(fullText));
        } else {
          patch({ isAwake: false, transcript: "" });
          transitionAudioState("idle");
          if (_state.enabled) void startWakeWordDetection();
        }
      }
    }, MAX_LISTEN_MS);
  },

  async startLive(overrideConfig?: Partial<LiveConfig>): Promise<boolean> {
    await stopWakeWordDetection();
    stopInterruptListener();
    stopRecognition();
    ttsQueue.interrupt(false);
    await ensureBooted().catch(() => null);

    geminiLive.registerCallbacks({
      getSystemPrompt: () =>
        _state.systemPrompt ||
        buildJarvisSystemPrompt(_state.recentMemories, _state.sessionSummaries),
      getSessionId: async () => {
        if (!_state.currentSessionId) {
          await startSession();
        }
        return _state.currentSessionId ?? "";
      },
      onUserTurn: (text) => {
        const msg: JarvisMessage = {
          id: crypto.randomUUID(),
          role: "user",
          content: text,
          timestamp: Date.now(),
          type: "text",
        };
        patch({ messages: [..._state.messages, msg], transcript: text });
        if (_state.currentSessionId) {
          saveMessage(_state.currentSessionId, "user", text, "conversation")
            .then(() => updateSessionMessageCount(_state.currentSessionId!))
            .catch(() => null);
        }
      },
      onModelTurn: (text) => {
        const msg: JarvisMessage = {
          id: crypto.randomUUID(),
          role: "jarvis",
          content: text,
          timestamp: Date.now(),
          type: "text",
        };
        patch({ messages: [..._state.messages, msg] });
        if (_state.currentSessionId) {
          saveMessage(_state.currentSessionId, "assistant", text, "conversation")
            .then(() => {
              updateSessionMessageCount(_state.currentSessionId!).catch(() => null);
              window.dispatchEvent(new CustomEvent("jarvis:history-refresh"));
            })
            .catch(() => null);
        }
      },
      onToolExecuted: (toolName, result) => {
        if (toolName === "save_memory" || toolName === "delete_memory" || toolName === "update_user_context") {
          void refreshJarvisMemoryContext();
        }
        if (toolName === "create_task" && result.startsWith("TASK_CREATED_SUCCESS")) {
          toast.success("Task added to Horizon", { duration: 2500 });
        }
      },
      onHardStop: () => {
        patch({ isAwake: false, transcript: "" });
        transitionAudioState("idle", { isAwake: false, transcript: "" });
        if (_state.enabled) {
          setTimeout(() => void startWakeWordDetection(), 350);
        }
      },
    });

    patch({ isAwake: true, transcript: "" });
    const ok = await geminiLive.connect(overrideConfig);
    if (!ok) {
      patch({ isAwake: false });
      if (_state.enabled) void startWakeWordDetection();
    }
    return ok;
  },

  stopLive() {
    geminiLive.disconnect();
    patch({ isAwake: false, transcript: "" });
    transitionAudioState("idle", { isAwake: false, transcript: "" });
    if (_state.enabled) {
      setTimeout(() => void startWakeWordDetection(), 350);
    }
  },

  async sendText(text: string) {
    if (getGeminiLiveSnapshot().status === "connected") {
      geminiLive.sendText(text);
      return;
    }
    stopRecognition();
    await handleCommand(text);
  },

  dismiss() {
    ttsQueue.interrupt();
    if (typeof window !== "undefined" && "speechSynthesis" in window && window.speechSynthesis) {
      window.speechSynthesis.cancel();
    }
    stopRecognition();
    patch({ isAwake: false, transcript: "" });
    transitionAudioState("idle");
    if (_state.enabled) void startWakeWordDetection();
  },

  clearMessages() {
    conversationHistory = [];
    _lastToolTurnAt = 0;
    patch({ messages: [] });
  },

  autoStartIfEnabled() {
    if (!IS_NATIVE_MOBILE && !SpeechRecognitionCtor) return;

    const doStart = () => {
      if (!_state.enabled) {
        try {
          localStorage.setItem("jarvis:enabled", "true");
        } catch {
          /* ignore */
        }
        patch({ enabled: true });
        transitionAudioState("idle");
      }
      if (!_wakeWordActive) void startWakeWordDetection();
    };

    if (navigator.permissions) {
      navigator.permissions
        .query({ name: "microphone" as PermissionName })
        .then((r) => {
          if (r.state === "granted") doStart();
          r.onchange = () => {
            if (r.state === "granted") doStart();
          };
        })
        .catch(() => {
          if (_state.enabled) void startWakeWordDetection();
        });
    } else if (_state.enabled) {
      void startWakeWordDetection();
    }
  },
} as const;

// ─── Hook ─────────────────────────────────────────────────────────────────────

export function useJarvis() {
  return useSyncExternalStore(subscribeJarvis, getJarvisSnapshot, getJarvisSnapshot);
}

export { stopWakeWordDetection };

// ─── Module init ──────────────────────────────────────────────────────────────
// Pre-load TTS voices at module load time — not on first speech.
// Ensures the cached voice is ready before the first utterance is played.
if (typeof window !== "undefined") {
  preloadVoices();
}
