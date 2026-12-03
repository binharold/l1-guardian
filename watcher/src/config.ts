/**
 * Configuration from environment variables (see .env.example). Secrets are only ever read from
 * the environment; nothing here writes them anywhere. Invalid or unsafe combinations stop the
 * watcher at startup with a clear message.
 */
import type { KeyObject } from 'node:crypto';
import { isAddress, isZeroAddress, normalizeAddress, toFelt } from './chain/encoding.js';
import { parseTrustedTeams } from './alerts/feed.js';
import type { LogLevel } from './log.js';
import type { AutoCancelPolicy } from './policy/auto-cancel.js';
import type { ActiveHours } from './risk/engine.js';
import type { Address, Language } from './types.js';

export interface WatcherConfig {
  rpcUrl: string;
  /** Optional backup RPC endpoints tried automatically when the primary RPC fails. */
  rpcFallbackUrls: string[];
  vaultAddress: Address;
  network: string;
  /** For the manual-cancel instructions (`sncast --network`). */
  sncastNetwork: 'sepolia' | 'mainnet' | undefined;
  startBlock: number | undefined;
  pollIntervalMs: number;
  /** Optional external dead-man's-switch webhook pinged after healthy poll cycles. */
  heartbeatUrl: string | undefined;
  heartbeatIntervalSec: number;
  /** Cancel-only guardian key. Optional: without it the cancel button shows instructions. */
  guardian: { address: Address; privateKey: string } | undefined;
  telegram: { botToken: string; chatId: string };
  anthropicApiKey: string | undefined;
  anthropicModel: string | undefined;
  autoCancel: AutoCancelPolicy;
  timeZone: string;
  activeHours: ActiveHours;
  language: Language;
  dataDir: string;
  alertFeedFile: string | undefined;
  trustedTeams: Map<string, KeyObject>;
  cancelUrlTemplate: string | undefined;
  explorerTxUrlTemplate: string | undefined;
  logLevel: LogLevel;
  /** Non-fatal notes for the startup log. */
  warnings: string[];
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export const DEFAULT_RISK_THRESHOLD = 75;

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env): WatcherConfig {
  const warnings: string[] = [];
  const get = (name: string): string | undefined => {
    const value = env[name]?.trim();
    return value === undefined || value === '' ? undefined : value;
  };
  const required = (name: string): string => {
    const value = get(name);
    if (value === undefined) throw new ConfigError(`${name} is required (see .env.example)`);
    return value;
  };

  const rpcUrl = required('STARKNET_RPC_URL');
  validateUrl('STARKNET_RPC_URL', rpcUrl, ['http:', 'https:']);

  const rpcFallbackUrls = (get('STARKNET_RPC_FALLBACK_URLS') ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  for (const fallbackUrl of rpcFallbackUrls) {
    validateUrl('STARKNET_RPC_FALLBACK_URLS', fallbackUrl, ['http:', 'https:']);
  }

  const heartbeatUrl = get('HEARTBEAT_URL');
  if (heartbeatUrl !== undefined) {
    validateUrl('HEARTBEAT_URL', heartbeatUrl, ['http:', 'https:']);
  }
  const heartbeatIntervalSec = int('HEARTBEAT_INTERVAL_SEC', get('HEARTBEAT_INTERVAL_SEC'), 300, 30, 86_400);

  const vaultAddress = address('VAULT_ADDRESS', required('VAULT_ADDRESS'));
  if (isZeroAddress(vaultAddress)) throw new ConfigError('VAULT_ADDRESS is zero: set the address of your deployed vault');

  const guardianAddress = get('GUARDIAN_ADDRESS');
  const guardianKey = get('GUARDIAN_PRIVATE_KEY');
  let guardian: WatcherConfig['guardian'];
  if (guardianKey !== undefined) {
    if (guardianAddress === undefined) throw new ConfigError('GUARDIAN_PRIVATE_KEY is set but GUARDIAN_ADDRESS is not');
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(guardianKey)) throw new ConfigError('GUARDIAN_PRIVATE_KEY must be a 0x-prefixed hex key');
    let parsedKey: bigint;
    try {
      parsedKey = toFelt(guardianKey);
    } catch {
      throw new ConfigError('GUARDIAN_PRIVATE_KEY is outside the Stark field range');
    }
    if (parsedKey === 0n) throw new ConfigError('GUARDIAN_PRIVATE_KEY must not be zero');
    guardian = { address: address('GUARDIAN_ADDRESS', guardianAddress), privateKey: guardianKey };
    if (isZeroAddress(guardian.address)) throw new ConfigError('GUARDIAN_ADDRESS must not be zero');
    if (guardian.address === vaultAddress) throw new ConfigError('GUARDIAN_ADDRESS must not be the vault itself');
  } else if (guardianAddress !== undefined) {
    warnings.push('GUARDIAN_ADDRESS is set without GUARDIAN_PRIVATE_KEY: cancels will show manual instructions');
  }

  const botToken = required('TELEGRAM_BOT_TOKEN');
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(botToken)) throw new ConfigError('TELEGRAM_BOT_TOKEN does not look like a bot token');
  const chatId = required('TELEGRAM_CHAT_ID');
  if (!/^-?\d{1,20}$/.test(chatId)) throw new ConfigError('TELEGRAM_CHAT_ID must be a numeric chat id');

  const autoCancelEnabled = bool('AUTO_CANCEL', get('AUTO_CANCEL'), false);
  const threshold = int('RISK_THRESHOLD', get('RISK_THRESHOLD'), DEFAULT_RISK_THRESHOLD, 1, 100);
  if (autoCancelEnabled && !guardian) {
    throw new ConfigError('AUTO_CANCEL=true needs a guardian key (GUARDIAN_ADDRESS and GUARDIAN_PRIVATE_KEY)');
  }

  const timeZone = get('USER_TZ') ?? 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
  } catch {
    throw new ConfigError(`USER_TZ "${timeZone}" is not an IANA time zone (e.g. Europe/Istanbul)`);
  }

  const network = get('NETWORK_NAME') ?? 'starknet-sepolia';
  const sncastNetwork = /sepolia/i.test(network) ? 'sepolia' : /mainnet/i.test(network) ? 'mainnet' : undefined;

  const language = get('ALERT_LANGUAGE') ?? 'tr';
  if (language !== 'tr' && language !== 'en') throw new ConfigError('ALERT_LANGUAGE must be "tr" or "en"');

  let trustedTeams: Map<string, KeyObject>;
  try {
    trustedTeams = parseTrustedTeams(get('SECURITY_TEAM_KEYS') ?? '');
  } catch (error) {
    throw new ConfigError(`SECURITY_TEAM_KEYS: ${(error as Error).message}`);
  }
  const alertFeedFile = get('ALERT_FEED_FILE');
  if (alertFeedFile && trustedTeams.size === 0) {
    warnings.push('ALERT_FEED_FILE is set but SECURITY_TEAM_KEYS is empty: every alert will be rejected');
  }

  const cancelUrlTemplate = get('CANCEL_URL_TEMPLATE');
  if (cancelUrlTemplate !== undefined) {
    if (/\s/.test(cancelUrlTemplate)) throw new ConfigError('CANCEL_URL_TEMPLATE must be an https URL');
    validateUrl(
      'CANCEL_URL_TEMPLATE',
      cancelUrlTemplate.replaceAll('{vault}', '0x0').replaceAll('{id}', '1').replaceAll('{function}', 'cancel'),
      ['https:'],
    );
  }
  const explorerTxUrlTemplate = get('EXPLORER_TX_URL_TEMPLATE');
  if (explorerTxUrlTemplate !== undefined) {
    if (/\s/.test(explorerTxUrlTemplate) || !explorerTxUrlTemplate.includes('{tx}')) {
      throw new ConfigError('EXPLORER_TX_URL_TEMPLATE must be an https URL containing {tx}');
    }
    validateUrl('EXPLORER_TX_URL_TEMPLATE', explorerTxUrlTemplate.replaceAll('{tx}', '0x0'), ['https:']);
  }

  const logLevel = get('LOG_LEVEL') ?? 'info';
  if (!['debug', 'info', 'warn', 'error'].includes(logLevel)) throw new ConfigError('LOG_LEVEL must be debug, info, warn or error');

  const anthropicModel = get('ANTHROPIC_MODEL');
  if (anthropicModel !== undefined && !/^[A-Za-z0-9._:-]{3,80}$/.test(anthropicModel)) {
    throw new ConfigError('ANTHROPIC_MODEL contains invalid characters');
  }

  const startBlockRaw = get('START_BLOCK');
  return {
    rpcUrl,
    rpcFallbackUrls,
    vaultAddress,
    network,
    sncastNetwork,
    startBlock: startBlockRaw === undefined ? undefined : int('START_BLOCK', startBlockRaw, 0, 0, Number.MAX_SAFE_INTEGER),
    pollIntervalMs: int('POLL_INTERVAL_MS', get('POLL_INTERVAL_MS'), 5_000, 1_000, 3_600_000),
    heartbeatUrl,
    heartbeatIntervalSec,
    guardian,
    telegram: { botToken, chatId },
    anthropicApiKey: get('ANTHROPIC_API_KEY'),
    anthropicModel,
    autoCancel: { enabled: autoCancelEnabled, threshold },
    timeZone,
    activeHours: hours(get('ACTIVE_HOURS') ?? '07-23'),
    language,
    dataDir: get('DATA_DIR') ?? './.data',
    alertFeedFile,
    trustedTeams,
    cancelUrlTemplate,
    explorerTxUrlTemplate,
    logLevel: logLevel as LogLevel,
    warnings,
  };
}

/** Values that must never be printed; passed to the logger's redaction. */
export function secretsOf(config: WatcherConfig): string[] {
  return [
    config.telegram.botToken,
    config.guardian?.privateKey,
    config.anthropicApiKey,
    config.rpcUrl,
    ...config.rpcFallbackUrls,
    config.heartbeatUrl,
  ].filter((s): s is string => typeof s === 'string');
}

/** A printable summary with every secret left out. */
export function describeConfig(config: WatcherConfig): Record<string, unknown> {
  return {
    network: config.network,
    vault: config.vaultAddress,
    rpcFallbacks: config.rpcFallbackUrls.length,
    heartbeat: config.heartbeatUrl ? `every ${config.heartbeatIntervalSec}s` : 'off',
    guardian: config.guardian ? config.guardian.address : 'none (no key)',
    autoCancel: config.autoCancel.enabled ? `on (score >= ${config.autoCancel.threshold})` : 'off',
    aiExplanations: config.anthropicApiKey ? `on (${config.anthropicModel ?? 'default'})` : 'off (template)',
    timeZone: config.timeZone,
    activeHours: `${config.activeHours.start}-${config.activeHours.end}`,
    language: config.language,
    securityTeams: [...config.trustedTeams.keys()],
    alertFeed: config.alertFeedFile ?? 'none',
    pollIntervalMs: config.pollIntervalMs,
    dataDir: config.dataDir,
  };
}

function validateUrl(name: string, value: string, protocols: readonly string[]): void {
  if (/\s/.test(value)) throw new ConfigError(`${name} must be a valid URL`);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigError(`${name} must be a valid ${protocols.join('/')} URL`);
  }
  if (!protocols.includes(parsed.protocol)) {
    throw new ConfigError(`${name} must use ${protocols.join(' or ')}`);
  }
}

function address(name: string, value: string): Address {
  if (!isAddress(value)) throw new ConfigError(`${name} must be a 0x-prefixed hex address`);
  return normalizeAddress(value);
}

function bool(name: string, value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (/^(true|1|yes|on)$/i.test(value)) return true;
  if (/^(false|0|no|off)$/i.test(value)) return false;
  throw new ConfigError(`${name} must be true or false`);
}

function int(name: string, value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) throw new ConfigError(`${name} must be a whole number`);
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new ConfigError(`${name} must be between ${min} and ${max}`);
  return n;
}

function hours(value: string): ActiveHours {
  const match = /^(\d{1,2})-(\d{1,2})$/.exec(value);
  const start = Number(match?.[1]);
  const end = Number(match?.[2]);
  if (!match || start > 23 || end > 24) throw new ConfigError('ACTIVE_HOURS must look like 07-23 (local hours)');
  return { start, end: end % 24 };
}
