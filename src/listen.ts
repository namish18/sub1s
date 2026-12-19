import { spawn, type ChildProcess } from 'node:child_process';
import { stdin as input, stdout as output } from 'node:process';
import readline from 'node:readline/promises';
import WebSocket from 'ws';
import type { AgentState } from './state.js';

const DEEPGRAM_URL =
  'wss://api.deepgram.com/v1/listen?encoding=linear16&sample_rate=16000&channels=1&interim_results=true&endpointing=250&vad_events=true';
const SPECULATIVE_DEBOUNCE_MS = 150;
const SPECULATIVE_MIN_WORDS = 3;

function normalizeTranscript(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

async function runTextMode(state: AgentState, signal: AbortSignal): Promise<void> {
  const rl = readline.createInterface({ input, output });
  const onAbort = () => rl.close();
  signal.addEventListener('abort', onAbort, { once: true });

  console.log('[LISTEN] Text mode active. Type commands (press Enter) or "exit" to quit.');

  try {
    while (!signal.aborted) {
      let line: string;
      try {
        line = await rl.question('agent> ');
      } catch {
        break;
      }

      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      if (trimmed.toLowerCase() === 'exit' || trimmed.toLowerCase() === 'quit') {
        break;
      }

      state.lastSpeculativeHit = null;
      state.updateIntent(trimmed, true, false);
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    rl.close();
  }
}

async function runVoiceMode(state: AgentState, signal: AbortSignal): Promise<void> {
  const apiKey = process.env.DEEPGRAM_API_KEY;
  const micDevice = process.env.MIC_DEVICE_NAME;
  const speculativeEnabled = process.env.SPECULATIVE_INFER === 'true';

  if (!apiKey) {
    throw new Error('DEEPGRAM_API_KEY is required when INPUT_MODE=voice.');
  }
  if (!micDevice) {
    throw new Error('MIC_DEVICE_NAME is required when INPUT_MODE=voice.');
  }

  return new Promise<void>((resolve, reject) => {
    let ffmpeg: ChildProcess | null = null;
    let settled = false;
    let speculativeTimer: NodeJS.Timeout | null = null;
    let pendingSpeculativeText = '';

    const clearSpeculativeTimer = () => {
      if (speculativeTimer) {
        clearTimeout(speculativeTimer);
        speculativeTimer = null;
      }
    };

    const ws = new WebSocket(DEEPGRAM_URL, {
      headers: {
        Authorization: `Token ${apiKey}`,
      },
    });

    const cleanup = () => {
      clearSpeculativeTimer();
      signal.removeEventListener('abort', onAbort);
      if (ffmpeg && !ffmpeg.killed) {
        ffmpeg.kill('SIGTERM');
      }
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    };

    const onAbort = () => {
      cleanup();
      if (!settled) {
        settled = true;
        resolve();
      }
    };

    signal.addEventListener('abort', onAbort, { once: true });

    ws.on('open', () => {
      console.log(
        `[LISTEN] Connected to Deepgram (SPECULATIVE_INFER=${speculativeEnabled}). Capturing mic: "${micDevice}"`,
      );
      ffmpeg = spawn(
        'ffmpeg',
        [
          '-loglevel',
          'error',
          '-f',
          'dshow',
          '-i',
          `audio=${micDevice}`,
          '-ar',
          '16000',
          '-ac',
          '1',
          '-f',
          's16le',
          'pipe:1',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );

      ffmpeg.stdout?.on('data', (chunk: Buffer) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(chunk);
        }
      });

      ffmpeg.stderr?.on('data', (errChunk: Buffer) => {
        const msg = errChunk.toString().trim();
        if (msg) {
          console.error(`[FFMPEG] ${msg}`);
        }
      });

      ffmpeg.on('error', (err) => {
        cleanup();
        if (!settled) {
          settled = true;
          reject(new Error(`Failed to start ffmpeg: ${err.message}`));
        }
      });
    });

    ws.on('message', (data: WebSocket.RawData) => {
      try {
        const payload = JSON.parse(data.toString());
        const transcript: string = payload?.channel?.alternatives?.[0]?.transcript?.trim() ?? '';
        const isFinal = Boolean(payload?.is_final);

        if (!transcript) {
          return;
        }

        const normalizedIncoming = normalizeTranscript(transcript);
        const normalizedCurrent = normalizeTranscript(state.intent.text);

        if (isFinal) {
          clearSpeculativeTimer();
          pendingSpeculativeText = '';

          if (state.intent.speculative && normalizedIncoming === normalizedCurrent) {
            state.confirmSpeculativeIntent();
            console.log(`[SPECULATIVE HIT] Confirmed "${transcript}" without abort`);
            return;
          }

          if (state.intent.speculative && normalizedIncoming !== normalizedCurrent) {
            state.recordSpeculativeMiss();
            console.log(
              `[SPECULATIVE MISS] "${state.intent.text}" -> "${transcript}" (barge-in)`,
            );
            state.updateIntent(transcript, true, false);
            return;
          }

          if (normalizedIncoming !== normalizedCurrent || !state.intent.isFinal) {
            state.lastSpeculativeHit = null;
            state.updateIntent(transcript, true, false);
          }
          return;
        }

        // Interim transcript
        if (!speculativeEnabled) {
          return;
        }

        if (countWords(transcript) < SPECULATIVE_MIN_WORDS) {
          clearSpeculativeTimer();
          return;
        }

        if (normalizedIncoming === pendingSpeculativeText) {
          return;
        }

        pendingSpeculativeText = normalizedIncoming;
        clearSpeculativeTimer();
        speculativeTimer = setTimeout(() => {
          speculativeTimer = null;
          if (signal.aborted) {
            return;
          }
          if (normalizeTranscript(state.intent.text) === normalizedIncoming) {
            return;
          }
          console.log(`[SPECULATIVE] Triggering "${transcript}"`);
          state.updateIntent(transcript, false, true);
        }, SPECULATIVE_DEBOUNCE_MS);
      } catch {
        // Ignore malformed or non-transcript events (e.g. VAD/Metadata)
      }
    });

    ws.on('error', (err) => {
      cleanup();
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    ws.on('close', () => {
      cleanup();
      if (!settled) {
        settled = true;
        resolve();
      }
    });
  });
}

/**
 * Continuously listens for user commands via Deepgram streaming voice or readline text fallback.
 */
export async function listen(state: AgentState, signal: AbortSignal): Promise<void> {
  const mode = (process.env.INPUT_MODE ?? 'voice').toLowerCase();
  if (mode === 'text') {
    await runTextMode(state, signal);
    return;
  }
  await runVoiceMode(state, signal);
}
