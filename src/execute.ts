import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { executeCommands } from './executor.js';
import type { AgentCommand } from './llm.js';
import { computeGrayDiff } from './observe.js';
import type { AgentState } from './state.js';

interface ConcurrentBenchmarkEntry {
  timestamp: string;
  intent: string;
  command: string;
  generationId: number;
  frameId: number;
  dryRun: boolean;
  ttfcMs: number | null;
  executeMs: number;
  totalMs: number;
  droppedFrames: number;
  staleCommandsDropped: number;
  bargeInCount: number;
}

const BENCHMARK_FILE = path.resolve(process.cwd(), 'benchmarks', 'concurrent.json');

function roundMs(value: number): number {
  return Number(value.toFixed(2));
}

function formatCommand(cmd: AgentCommand): string {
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

async function appendBenchmark(entry: ConcurrentBenchmarkEntry): Promise<void> {
  await mkdir(path.dirname(BENCHMARK_FILE), { recursive: true });

  let existing: ConcurrentBenchmarkEntry[] = [];
  try {
    const raw = await readFile(BENCHMARK_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      existing = parsed;
    }
  } catch {
    // Start fresh if file does not exist or is invalid.
  }

  existing.push(entry);
  await writeFile(BENCHMARK_FILE, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
}

function waitForAction(state: AgentState, signal: AbortSignal): Promise<void> {
  if (state.actionQueue.length > 0 || signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onEnqueued = () => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => {
      state.off('actionEnqueued', onEnqueued);
      resolve();
    };
    state.once('actionEnqueued', onEnqueued);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Continuously pops queued actions, enforces barge-in and stale-UI guards,
 * executes valid actions, and logs end-to-end latency metrics.
 */
export async function execute(state: AgentState, signal: AbortSignal): Promise<void> {
  const staleThreshold = Number(process.env.STALE_DIFF_THRESHOLD ?? '0.05');
  const dryRun = process.env.DRY_RUN === 'true';

  while (!signal.aborted) {
    await waitForAction(state, signal);
    if (signal.aborted) {
      break;
    }

    const item = state.popAction();
    if (!item) {
      continue;
    }

    // 1. Barge-in guard
    if (item.generationId !== state.intent.generationId) {
      continue;
    }

    // 2. Stale UI guard
    const latestFrame = state.latestFrame;
    if (latestFrame && latestFrame.id > item.frameId) {
      const diff = computeGrayDiff(item.frameGrayThumb, latestFrame.grayThumb);
      if (diff > staleThreshold) {
        state.staleCommandsDropped += 1;
        console.log(
          `[STALE DROPPED] ${formatCommand(item.command)} (diff=${diff.toFixed(3)} > ${staleThreshold})`,
        );
        state.emit('reInferNeeded');
        continue;
      }
    }

    if (!latestFrame) {
      continue;
    }

    try {
      const { executeMs } = await executeCommands([item.command], {
        width: latestFrame.width,
        height: latestFrame.height,
        scaleFactor: latestFrame.scaleFactor,
      });

      const totalMs = roundMs(performance.now() - state.intent.updatedAt);
      const ttfcMs = item.ttfcMs !== undefined ? roundMs(item.ttfcMs) : null;
      const cmdLabel = formatCommand(item.command);

      console.log(
        `[EXEC] ${cmdLabel} | TTFC: ${ttfcMs ?? '-'}ms | Total: ${totalMs}ms | Dropped frames: ${state.droppedFrames}`,
      );

      await appendBenchmark({
        timestamp: new Date().toISOString(),
        intent: state.intent.text,
        command: cmdLabel,
        generationId: item.generationId,
        frameId: item.frameId,
        dryRun,
        ttfcMs,
        executeMs: roundMs(executeMs),
        totalMs,
        droppedFrames: state.droppedFrames,
        staleCommandsDropped: state.staleCommandsDropped,
        bargeInCount: state.bargeInCount,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[EXEC ERROR] ${message}`);
    }
  }
}
