import 'dotenv/config';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { stdin as input, stdout as output } from 'node:process';
import readline from 'node:readline/promises';
import { captureScreen } from './capture.js';
import { executeCommands } from './executor.js';
import { inferAction, type AgentCommand } from './llm.js';

interface BenchmarkEntry {
  timestamp: string;
  command: string;
  rawText: string;
  parsedCommands: AgentCommand[];
  dryRun: boolean;
  screen: {
    width: number;
    height: number;
    scaleFactor: number;
  };
  metrics: {
    captureMs: number;
    encodeMs: number;
    llmMs: number;
    executeMs: number;
    totalMs: number;
  };
}

const BENCHMARK_FILE = path.resolve(process.cwd(), 'benchmarks', 'baseline.json');

function roundMs(value: number): number {
  return Number(value.toFixed(2));
}

async function appendBenchmark(entry: BenchmarkEntry): Promise<void> {
  await mkdir(path.dirname(BENCHMARK_FILE), { recursive: true });

  let existing: BenchmarkEntry[] = [];
  try {
    const raw = await readFile(BENCHMARK_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      existing = parsed;
    }
  } catch {
    // File does not exist yet or is empty; start a fresh array.
  }

  existing.push(entry);
  await writeFile(BENCHMARK_FILE, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
}

function printLatencyTable(metrics: BenchmarkEntry['metrics']): void {
  console.table([
    {
      'captureMs': metrics.captureMs,
      'encodeMs': metrics.encodeMs,
      'llmMs': metrics.llmMs,
      'executeMs': metrics.executeMs,
      'totalMs': metrics.totalMs,
    },
  ]);
}

async function runOnce(userCommand: string): Promise<void> {
  const totalStart = performance.now();

  const capture = await captureScreen();
  const llm = await inferAction(capture.buffer, userCommand);
  const execution = await executeCommands(llm.commands, {
    width: capture.width,
    height: capture.height,
    scaleFactor: capture.scaleFactor,
  });

  const totalMs = performance.now() - totalStart;

  console.log(`\nModel output:\n${llm.rawText || '(empty)'}`);

  const metrics: BenchmarkEntry['metrics'] = {
    captureMs: roundMs(capture.captureMs),
    encodeMs: roundMs(capture.encodeMs),
    llmMs: roundMs(llm.llmMs),
    executeMs: roundMs(execution.executeMs),
    totalMs: roundMs(totalMs),
  };

  printLatencyTable(metrics);

  await appendBenchmark({
    timestamp: new Date().toISOString(),
    command: userCommand,
    rawText: llm.rawText,
    parsedCommands: llm.commands,
    dryRun: process.env.DRY_RUN === 'true',
    screen: {
      width: capture.width,
      height: capture.height,
      scaleFactor: capture.scaleFactor,
    },
    metrics,
  });
}

async function main(): Promise<void> {
  const rl = readline.createInterface({ input, output });
  const dryRun = process.env.DRY_RUN === 'true';

  console.log(`Phase 1 Sequential Baseline ready (DRY_RUN=${dryRun}).`);
  console.log('Type a command (e.g. "Click the search bar"), or "exit" to quit.\n');

  try {
    while (true) {
      const line = await rl.question('agent> ');
      const trimmed = line.trim();

      if (!trimmed) {
        continue;
      }

      if (trimmed.toLowerCase() === 'exit' || trimmed.toLowerCase() === 'quit') {
        break;
      }

      try {
        await runOnce(trimmed);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`Error: ${message}\n`);
      }
    }
  } finally {
    rl.close();
  }
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exitCode = 1;
});
