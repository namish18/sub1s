import { EventEmitter } from 'node:events';
import type { AgentCommand } from './llm.js';

export interface FrameSnapshot {
  id: number;
  jpegBuffer: Buffer;
  grayThumb: Buffer;
  width: number;
  height: number;
  scaleFactor: number;
  timestamp: number;
}

export interface IntentState {
  text: string;
  isFinal: boolean;
  generationId: number;
  updatedAt: number;
}

export interface ActionItem {
  command: AgentCommand;
  frameId: number;
  frameGrayThumb: Buffer;
  generationId: number;
  enqueuedAt: number;
  ttfcMs?: number;
}

/**
 * Central shared state for the concurrent Phase 2 agent loops.
 */
export class AgentState extends EventEmitter {
  latestFrame: FrameSnapshot | null = null;
  capturedFrames = 0;
  droppedFrames = 0;

  intent: IntentState = {
    text: '',
    isFinal: false,
    generationId: 0,
    updatedAt: 0,
  };

  actionQueue: ActionItem[] = [];

  staleCommandsDropped = 0;
  bargeInCount = 0;
  inferenceCount = 0;

  /**
   * Overwrites the single-slot frame buffer, tracking dropped frames for backpressure metrics.
   */
  updateFrame(frame: FrameSnapshot): void {
    this.capturedFrames += 1;
    if (this.latestFrame !== null) {
      this.droppedFrames += 1;
    }
    this.latestFrame = frame;
  }

  /**
   * Updates the active user intent, increments generationId, flushes queued actions, and notifies listeners.
   */
  updateIntent(text: string, isFinal: boolean): void {
    this.intent = {
      text,
      isFinal,
      generationId: this.intent.generationId + 1,
      updatedAt: performance.now(),
    };
    this.actionQueue.length = 0;
    this.emit('intentChanged', this.intent);
  }

  /**
   * Enqueues a parsed action and wakes the execution loop.
   */
  pushAction(item: ActionItem): void {
    this.actionQueue.push(item);
    this.emit('actionEnqueued');
  }

  /**
   * Dequeues the next pending action, or returns undefined if empty.
   */
  popAction(): ActionItem | undefined {
    return this.actionQueue.shift();
  }
}
