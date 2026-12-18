import { GoogleGenAI } from '@google/genai';

export type AgentCommand =
  | { type: 'CLICK'; x: number; y: number }
  | { type: 'DOUBLE_CLICK'; x: number; y: number }
  | { type: 'TYPE'; text: string }
  | { type: 'KEY'; key: string }
  | { type: 'SCROLL'; amount: number }
  | { type: 'DONE' };

export interface LlmResult {
  rawText: string;
  commands: AgentCommand[];
  llmMs: number;
}

const DEFAULT_MODEL = 'gemini-3.5-flash-lite';

const SYSTEM_PROMPT = `You are a low-latency computer-use UI action planner.
Given a screenshot and a user instruction, output ONLY compact single-line commands using normalized 0-1000 coordinates (where 0,0 is top-left and 1000,1000 is bottom-right).

Allowed commands (one per line, no explanations, no markdown, no extra text):
CLICK <x> <y>
DOUBLE_CLICK <x> <y>
TYPE <text>
KEY <key_name>
SCROLL <amount>
DONE

Rules:
- Coordinates <x> and <y> must be integers from 0 to 1000.
- For KEY, use standard key names like Enter, Escape, Tab, Backspace, Delete, Space, Up, Down, Left, Right.
- For SCROLL, use positive integers to scroll down and negative integers to scroll up.
- Output DONE when the task is complete or no further action is needed.
- Never include prose, numbering, or code fences.`;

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

function clampCoord(value: number): number {
  return Math.max(0, Math.min(1000, Math.round(value)));
}

/**
 * Parses raw model output lines into typed AgentCommand objects.
 */
export function parseCommands(rawText: string): AgentCommand[] {
  const commands: AgentCommand[] = [];
  const lines = rawText
    .replace(/```[\s\S]*?\n|```/g, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  for (const line of lines) {
    const clickMatch = /^(CLICK|DOUBLE_CLICK)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)$/i.exec(line);
    if (clickMatch) {
      commands.push({
        type: clickMatch[1].toUpperCase() as 'CLICK' | 'DOUBLE_CLICK',
        x: clampCoord(Number(clickMatch[2])),
        y: clampCoord(Number(clickMatch[3])),
      });
      continue;
    }

    const typeMatch = /^TYPE\s+(.+)$/i.exec(line);
    if (typeMatch) {
      commands.push({ type: 'TYPE', text: typeMatch[1] });
      continue;
    }

    const keyMatch = /^KEY\s+(\S+)$/i.exec(line);
    if (keyMatch) {
      commands.push({ type: 'KEY', key: keyMatch[1] });
      continue;
    }

    const scrollMatch = /^SCROLL\s+(-?\d+)$/i.exec(line);
    if (scrollMatch) {
      commands.push({ type: 'SCROLL', amount: Number(scrollMatch[1]) });
      continue;
    }

    if (/^DONE$/i.test(line)) {
      commands.push({ type: 'DONE' });
    }
  }

  return commands;
}

/**
 * Sends a JPEG screenshot and user instruction to Gemini and returns parsed commands + latency.
 */
export async function inferAction(
  imageBuffer: Buffer,
  userCommand: string,
  model = process.env.GEMINI_MODEL || DEFAULT_MODEL,
): Promise<LlmResult> {
  const client = getClient();

  const start = performance.now();
  const response = await client.models.generateContent({
    model,
    contents: [
      {
        role: 'user',
        parts: [
          {
            inlineData: {
              mimeType: 'image/jpeg',
              data: imageBuffer.toString('base64'),
            },
          },
          { text: userCommand },
        ],
      },
    ],
    config: {
      systemInstruction: SYSTEM_PROMPT,
      temperature: 0,
    },
  });
  const llmMs = performance.now() - start;

  const rawText = (response.text ?? '').trim();
  const commands = parseCommands(rawText);

  return {
    rawText,
    commands,
    llmMs,
  };
}
