/**
 * Logging with mandatory redaction.
 *
 * The API key, the résumé, and the personal answers must never reach a log
 * file, a run report, or a workflow artifact. The logger scrubs registered
 * secrets plus anything that looks like an email address or a phone number,
 * and the answers module only ever logs *which* rule fired — never the value
 * that was used.
 */
import fs from 'node:fs';
import path from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Values that are too short to be safe to blanket-replace. */
const MIN_REDACTABLE_LENGTH = 4;

export class Logger {
  private readonly secrets = new Set<string>();
  private readonly stream: fs.WriteStream | null = null;
  private readonly level: LogLevel;

  constructor(opts: { level: LogLevel; file?: string | null }) {
    this.level = opts.level;
    if (opts.file) {
      fs.mkdirSync(path.dirname(opts.file), { recursive: true });
      this.stream = fs.createWriteStream(opts.file, { flags: 'a' });
    }
  }

  /** Register a value that must never appear in output. */
  addSecret(value: string | null | undefined): void {
    if (!value) return;
    const trimmed = value.trim();
    if (trimmed.length < MIN_REDACTABLE_LENGTH) return;
    this.secrets.add(trimmed);
    // A base64 résumé or credential is also worth scrubbing in fragments.
    if (trimmed.length > 40) this.secrets.add(trimmed.slice(0, 40));
  }

  /** Add every value from an answers object that should never be printed. */
  addSecretsFrom(values: unknown): void {
    if (!values || typeof values !== 'object') return;
    for (const value of Object.values(values as Record<string, unknown>)) {
      if (typeof value === 'string') this.addSecret(value);
      else if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item === 'string') this.addSecret(item);
          else if (item && typeof item === 'object') this.addSecretsFrom(item);
        }
      } else if (value && typeof value === 'object') this.addSecretsFrom(value);
    }
  }

  private scrub(input: string): string {
    let text = input;
    for (const secret of this.secrets) {
      text = text.split(secret).join('***');
    }
    text = text.replace(/[\w.+-]+@[\w-]+\.[\w.-]{2,}/g, '***');
    text = text.replace(/\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g, '***');
    return text;
  }

  private write(level: LogLevel, message: string, data?: unknown): void {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.level]) return;
    const scrubbedMessage = this.scrub(message);
    const scrubbedData = data === undefined ? undefined : this.scrub(safeStringify(data));
    const line = scrubbedData
      ? `${scrubbedMessage} ${scrubbedData}`
      : scrubbedMessage;

    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);

    if (this.stream) {
      this.stream.write(
        `${JSON.stringify({ ts: new Date().toISOString(), level, message: scrubbedMessage, data: scrubbedData })}\n`,
      );
    }
  }

  debug(message: string, data?: unknown): void {
    this.write('debug', message, data);
  }

  info(message: string, data?: unknown): void {
    this.write('info', message, data);
  }

  warn(message: string, data?: unknown): void {
    this.write('warn', message, data);
  }

  error(message: string, data?: unknown): void {
    this.write('error', message, data);
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => {
      if (!this.stream) return resolve();
      this.stream.end(() => resolve());
    });
  }
}

/** JSON stringify that never throws on cycles. */
export function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
