import { Button, Key, Point, keyboard, mouse, screen, straightTo } from '@nut-tree-fork/nut-js';
import type { AgentCommand } from './llm.js';

export interface ScreenInfo {
  width: number;
  height: number;
  scaleFactor: number;
}

export interface ExecuteResult {
  executeMs: number;
}

mouse.config.mouseSpeed = 2000;
mouse.config.autoDelayMs = 0;
keyboard.config.autoDelayMs = 0;

const KEY_MAP: Record<string, Key> = {
  enter: Key.Enter,
  return: Key.Return,
  escape: Key.Escape,
  esc: Key.Escape,
  tab: Key.Tab,
  space: Key.Space,
  backspace: Key.Backspace,
  delete: Key.Delete,
  del: Key.Delete,
  up: Key.Up,
  down: Key.Down,
  left: Key.Left,
  right: Key.Right,
  home: Key.Home,
  end: Key.End,
  pageup: Key.PageUp,
  pagedown: Key.PageDown,
  ctrl: Key.LeftControl,
  control: Key.LeftControl,
  alt: Key.LeftAlt,
  shift: Key.LeftShift,
  win: Key.LeftWin,
  super: Key.LeftSuper,
};

function resolveKey(keyName: string): Key {
  const normalized = keyName.trim().toLowerCase();
  const mapped = KEY_MAP[normalized];
  if (mapped !== undefined) {
    return mapped;
  }

  // Fallback: match nut-js Key enum member names case-insensitively (e.g. F1, A, C)
  for (const [enumName, enumValue] of Object.entries(Key)) {
    if (typeof enumValue === 'number' && enumName.toLowerCase() === normalized) {
      return enumValue;
    }
  }

  throw new Error(`Unsupported key name: "${keyName}"`);
}

/**
 * Maps normalized 0-1000 coordinates to actual screen pixel coordinates,
 * accounting for Windows DPI scaling when nut-js screen dimensions differ from capture dimensions.
 */
export async function mapNormalizedToScreen(
  normX: number,
  normY: number,
  screenInfo: ScreenInfo,
): Promise<{ x: number; y: number }> {
  let targetWidth = screenInfo.width;
  let targetHeight = screenInfo.height;

  try {
    const [nutWidth, nutHeight] = await Promise.all([screen.width(), screen.height()]);
    if (nutWidth > 0 && nutHeight > 0) {
      targetWidth = nutWidth;
      targetHeight = nutHeight;
    }
  } catch {
    // Fallback to capture dimensions scaled by scaleFactor if nut-js screen query fails
    if (screenInfo.scaleFactor > 1) {
      targetWidth = Math.round(screenInfo.width / screenInfo.scaleFactor);
      targetHeight = Math.round(screenInfo.height / screenInfo.scaleFactor);
    }
  }

  const x = Math.round((Math.max(0, Math.min(1000, normX)) / 1000) * targetWidth);
  const y = Math.round((Math.max(0, Math.min(1000, normY)) / 1000) * targetHeight);
  return { x, y };
}

/**
 * Executes a list of AgentCommands via nut-js (or logs them when DRY_RUN=true).
 */
export async function executeCommands(
  commands: AgentCommand[],
  screenInfo: ScreenInfo,
): Promise<ExecuteResult> {
  const dryRun = process.env.DRY_RUN === 'true';
  const start = performance.now();

  for (const cmd of commands) {
    switch (cmd.type) {
      case 'CLICK':
      case 'DOUBLE_CLICK': {
        const { x, y } = await mapNormalizedToScreen(cmd.x, cmd.y, screenInfo);
        if (dryRun) {
          console.log(`[DRY_RUN] ${cmd.type} norm=(${cmd.x}, ${cmd.y}) -> px=(${x}, ${y})`);
          break;
        }
        await mouse.move(straightTo(new Point(x, y)));
        if (cmd.type === 'DOUBLE_CLICK') {
          await mouse.doubleClick(Button.LEFT);
        } else {
          await mouse.leftClick();
        }
        break;
      }

      case 'TYPE': {
        if (dryRun) {
          console.log(`[DRY_RUN] TYPE "${cmd.text}"`);
          break;
        }
        await keyboard.type(cmd.text);
        break;
      }

      case 'KEY': {
        const key = resolveKey(cmd.key);
        if (dryRun) {
          console.log(`[DRY_RUN] KEY ${cmd.key} (code=${key})`);
          break;
        }
        await keyboard.pressKey(key);
        await keyboard.releaseKey(key);
        break;
      }

      case 'SCROLL': {
        if (dryRun) {
          console.log(`[DRY_RUN] SCROLL ${cmd.amount}`);
          break;
        }
        if (cmd.amount > 0) {
          await mouse.scrollDown(cmd.amount);
        } else if (cmd.amount < 0) {
          await mouse.scrollUp(Math.abs(cmd.amount));
        }
        break;
      }

      case 'DONE': {
        if (dryRun) {
          console.log('[DRY_RUN] DONE');
        }
        break;
      }
    }
  }

  const executeMs = performance.now() - start;
  return { executeMs };
}
