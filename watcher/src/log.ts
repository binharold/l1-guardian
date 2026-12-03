/**
 * Minimal structured logger. Every line passes through `redact`, so a secret that ends up in an
 * error message (an RPC URL with an API key, a bot token) is never written out.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LoggerOptions {
  level?: LogLevel;
  /** Values that must never appear in output. */
  secrets?: readonly (string | undefined)[];
  sink?: (line: string) => void;
  clock?: () => Date;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const min = ORDER[options.level ?? 'info'];
  const secrets = (options.secrets ?? []).filter((s): s is string => typeof s === 'string' && s.length >= 6);
  const sink = options.sink ?? ((line: string) => process.stderr.write(`${line}\n`));
  const clock = options.clock ?? (() => new Date());

  const write = (level: LogLevel, message: string, fields?: LogFields) => {
    if (ORDER[level] < min) return;
    const extra = fields && Object.keys(fields).length > 0 ? ` ${safeJson(fields)}` : '';
    sink(redact(`${clock().toISOString()} ${level.toUpperCase().padEnd(5)} ${message}${extra}`, secrets));
  };
  return {
    debug: (message, fields) => write('debug', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
  };
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/**
 * Replaces each secret with `[redacted]`. For a URL secret (RPC providers often put the API key in
 * the path or query) the origin stays readable and everything after it — as well as standalone
 * path/query/password fragments — is hidden. Hex secrets are matched case-insensitively and in
 * both padded and unpadded forms.
 */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length < 6) continue;
    const parsed = parseHttpUrl(secret);
    if (parsed) {
      const replacement = `${parsed.origin}/[redacted]`;
      for (const variant of new Set([secret, secret.replace(/\/+$/, ''), parsed.href, parsed.href.replace(/\/+$/, '')])) {
        if (variant.length >= 6) out = out.split(variant).join(replacement);
      }
      if (parsed.password.length >= 4) {
        out = replaceExactAndEncoded(out, parsed.password, '[redacted]');
      }
      const pathAndQuery = `${parsed.pathname}${parsed.search}`;
      if (pathAndQuery.length >= 8 && pathAndQuery !== '/') {
        out = out.split(pathAndQuery).join('/[redacted]');
      }
      for (const value of parsed.searchParams.values()) {
        if (value.length >= 6) out = replaceExactAndEncoded(out, value, '[redacted]');
      }
      for (const segment of parsed.pathname.split('/')) {
        if (segment.length >= 16) out = replaceExactAndEncoded(out, segment, '[redacted]');
      }
      continue;
    }

    out = replaceExactAndEncoded(out, secret, '[redacted]');
    if (/^0x[0-9a-fA-F]{6,64}$/.test(secret)) {
      const unpadded = `0x${BigInt(secret).toString(16)}`;
      for (const hex of new Set([secret, unpadded])) {
        if (hex.length >= 6) {
          out = out.replace(new RegExp(escapeRegex(hex), 'gi'), '[redacted]');
        }
      }
    }
  }
  return out;
}

/** A short, log-safe description of any thrown value. */
export function errorMessage(error: unknown, secrets: readonly string[] = []): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return redact(text, secrets).slice(0, 300);
}

function parseHttpUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

function replaceExactAndEncoded(text: string, secret: string, replacement: string): string {
  let out = text.split(secret).join(replacement);
  const encoded = encodeURIComponent(secret);
  if (encoded !== secret && encoded.length >= 6) out = out.split(encoded).join(replacement);
  return out;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function safeJson(fields: LogFields): string {
  try {
    return JSON.stringify(fields, (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value));
  } catch {
    return '{"_":"unserializable fields"}';
  }
}
