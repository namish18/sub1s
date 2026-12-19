import { GoogleGenAI, type GenerateContentConfig } from '@google/genai';
import { parseCommands } from './llm.js';
import type { AgentState } from './state.js';

const DEFAULT_MODEL = 'gemini-3.5-flash-lite';

// Kept strictly static and terse (<150 tokens) for implicit prompt caching and low prefill latency.
const SYSTEM_PROMPT = `UI action planner. Given screenshot + command, output ONLY one command per line using normalized 0-1000 coords. No prose or markdown.
CLICK <x> <y>
DOUBLE_CLICK <x> <y>
TYPE <text>
KEY <Enter|Escape|Tab|Backspace|Delete|Space|Up|Down|Left|Right>
SCROLL <pos=down|neg=up>
DONE`;

let cachedClient: GoogleGenAI | null = null;

function getClient(): GoogleGenAI {
  if (!cachedClient) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error('GEMINI_API_KEY is not set in environment variables.');
    }
    cachedClient = new GoogleGenAI({ apiKey });
  }
  return cachedClient;
}

function getModel(): string {
  return process.env.GEMINI_MODEL || DEFAULT_MODEL;
}

function buildConfig(model: string, abortSignal?: AbortSignal): GenerateContentConfig {
  const config: GenerateContentConfig = {
    systemInstruction: SYSTEM_PROMPT,
    temperature: 0,
    maxOutputTokens: 64,
  };

  // gemini-2.5-* supports thinkingBudget: 0; gemini-3.5-flash-lite rejects it with 400 INVALID_ARGUMENT.
  if (model.includes('2.5') || process.env.ENABLE_THINKING_BUDGET_ZERO === 'true') {
    config.thinkingConfig = { thinkingBudget: 0 };
  }

  if (abortSignal) {
    config.abortSignal = abortSignal;
  }

  return config;
}

function formatCommand(cmd: ReturnType<typeof parseCommands>[number]): string {
  switch (cmd.type) {
    case 'CLICK':
    case 'DOUBLE_CLICK':
      return `${cmd.type} ${cmd.x} ${cmd.y}`;
    case 'TYPE':
      return `TYPE ${cmd.text}`;
    case 'KEY':
      return `KEY ${cmd.key}`;
    case 'SCROLL':
      return `SCROLL ${cmd.amount}`;
    case 'DONE':
      return 'DONE';
  }
}

/**
 * Sends a lightweight warm-up request on startup to establish TLS/HTTP2 keep-alive
 * and prime the static system prompt cache.
 */
export async function warmupGemini(): Promise<number> {
  const client = getClient();
  const model = getModel();
  const start = performance.now();

  await client.models.generateContent({
    model,
    contents: 'ping',
    config: buildConfig(model),
  });

  return Number((performance.now() - start).toFixed(2));
}

/**
 * Continuously listens for intentChanged / reInferNeeded events, streams LLM commands,
 * and aborts in-flight streams immediately on barge-in.
 */
export async function infer(state: AgentState, signal: AbortSignal): Promise<void> {
  const client = getClient();
  const model = getModel();

  let currentAbortController: AbortController | null = null;
  let inFlight = false;

  const runInference = async () => {
    const frame = state.latestFrame;
    const intentText = state.intent.text.trim();
    const generationId = state.intent.generationId;

    if (!frame || !intentText || signal.aborted) {
      return;
    }

    const controller = new AbortController();
    currentAbortController = controller;
    inFlight = true;
    state.inferenceCount += 1;

    const onGlobalAbort = () => controller.abort();
    signal.addEventListener('abort', onGlobalAbort, { once: true });

    const inferStart = performance.now();
    let firstCommandEmitted = false;
    let ttfcMs: number | undefined;
    let lineBuffer = '';

    const emitLine = (line: string) => {
      if (controller.signal.aborted || generationId !== state.intent.generationId) {
        return;
      }
      const parsed = parseCommands(line);
      for (const cmd of parsed) {
        if (!firstCommandEmitted) {
          firstCommandEmitted = true;
          ttfcMs = performance.now() - inferStart;
        }
        state.pushAction({
          command: cmd,
          frameId: frame.id,
          frameGrayThumb: frame.grayThumb,
          generationId,
          enqueuedAt: performance.now(),
          ttfcMs,
          encodeMs: frame.encodeMs,
          payloadKB: frame.payloadKB,
        });
        if (process.env.DEBUG_INFER === 'true') {
          console.log(`[INFER] Queued ${formatCommand(cmd)}`);
        }
      }
    };

    try {
      const stream = await client.models.generateContentStream({
        model,
        contents: [
          {
            role: 'user',
            parts: [
              {
                inlineData: {
                  mimeType: 'image/jpeg',
                  data: frame.jpegBuffer.toString('base64'),
                },
              },
              { text: intentText },
            ],
          },
        ],
        config: buildConfig(model, controller.signal),
      });

      for await (const chunk of stream) {
        if (controller.signal.aborted || generationId !== state.intent.generationId) {
          break;
        }

        const text = chunk.text ?? '';
        if (!text) {
          continue;
        }

        lineBuffer += text;
        let newlineIdx = lineBuffer.indexOf('\n');
        while (newlineIdx !== -1) {
          const completeLine = lineBuffer.slice(0, newlineIdx);
          lineBuffer = lineBuffer.slice(newlineIdx + 1);
          emitLine(completeLine);
          newlineIdx = lineBuffer.indexOf('\n');
        }
      }

      if (!controller.signal.aborted && lineBuffer.trim().length > 0) {
        emitLine(lineBuffer);
      }
    } catch (error) {
      if (!controller.signal.aborted && !signal.aborted) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[INFER ERROR] ${message}`);
      }
    } finally {
      signal.removeEventListener('abort', onGlobalAbort);
      if (currentAbortController === controller) {
        currentAbortController = null;
        inFlight = false;
      }
    }
  };

  const triggerInference = (isBargeIn: boolean) => {
    if (inFlight && currentAbortController) {
      currentAbortController.abort();
      if (isBargeIn) {
        state.bargeInCount += 1;
      }
    }
    void runInference();
  };

  const onIntentChanged = () => triggerInference(true);
  const onReInferNeeded = () => triggerInference(false);

  state.on('intentChanged', onIntentChanged);
  state.on('reInferNeeded', onReInferNeeded);

  try {
    await new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
  } finally {
    state.off('intentChanged', onIntentChanged);
    state.off('reInferNeeded', onReInferNeeded);
    (currentAbortController as AbortController | null)?.abort();
  }
}
