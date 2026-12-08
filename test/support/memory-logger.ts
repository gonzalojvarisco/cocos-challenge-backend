import { vi } from 'vitest';
import { createLogger, type Logger } from '../../src/infrastructure/logging/logger.js';

export type LogEntry = Record<string, unknown>;

export interface MemoryLogger {
  /** The application logger (same serializers and hooks), writing to memory. */
  readonly logger: Logger;
  /** Everything written so far, as raw text: use it to assert what never appears. */
  output(): string;
  /** Everything written so far, one parsed entry per line. */
  entries(): LogEntry[];
  /** Waits until an entry with this message has been written. */
  waitForEntry(msg: string): Promise<LogEntry>;
}

export function memoryLogger(): MemoryLogger {
  const lines: string[] = [];
  const logger = createLogger({
    level: 'info',
    destination: {
      write: (line: string) => {
        lines.push(line);
      },
    },
  });
  const entries = (): LogEntry[] => lines.map((line) => JSON.parse(line) as LogEntry);

  return {
    logger,
    output: () => lines.join(''),
    entries,
    waitForEntry: (msg) =>
      vi.waitFor(() => {
        const entry = entries().find((candidate) => candidate['msg'] === msg);
        if (entry === undefined) throw new Error(`No log entry "${msg}" yet`);
        return entry;
      }),
  };
}
