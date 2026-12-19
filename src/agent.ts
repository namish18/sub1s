import 'dotenv/config';
import { execute } from './execute.js';
import { infer } from './infer.js';
import { listen } from './listen.js';
import { observe } from './observe.js';
import { AgentState } from './state.js';

async function main(): Promise<void> {
  const state = new AgentState();
  const controller = new AbortController();
  const { signal } = controller;

  const shutdown = (reason: string) => {
    if (signal.aborted) {
      return;
    }
    console.log(`\n[AGENT] Shutting down (${reason})...`);
    controller.abort();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  console.log(
    `Phase 2 Concurrent Agent starting (INPUT_MODE=${process.env.INPUT_MODE ?? 'voice'}, DRY_RUN=${process.env.DRY_RUN === 'true'})`,
  );

  try {
    await Promise.all([
      observe(state, signal),
      listen(state, signal).then(() => shutdown('listen exited')),
      infer(state, signal),
      execute(state, signal),
    ]);
  } finally {
    console.log(
      `[AGENT] Stopped. Captured: ${state.capturedFrames}, Dropped: ${state.droppedFrames}, Inferences: ${state.inferenceCount}, Barge-ins: ${state.bargeInCount}, Stale dropped: ${state.staleCommandsDropped}`,
    );
  }
}

main().catch((error) => {
  console.error('Fatal agent error:', error);
  process.exitCode = 1;
});
