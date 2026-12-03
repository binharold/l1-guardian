/**
 * Telegram Bot API over plain `fetch`: sending and editing alerts, and long-polling button
 * presses with `getUpdates`. A press is acted on only if it comes from the registered chat.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from '../log.js';
import {
  parseCallbackData,
  type BotCommand,
  type CallbackPress,
  type InlineButton,
  type MessageRef,
  type Notifier,
  type OutgoingMessage,
} from './notifier.js';

export class TelegramApiError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    readonly description: string,
    readonly retryAfter?: number,
  ) {
    super(`Telegram ${method} failed (${code}): ${description}`);
    this.name = 'TelegramApiError';
  }
}

export interface TelegramClientOptions {
  apiBase?: string;
  fetch?: typeof fetch;
  /** Per-request timeout, on top of the long-poll wait. */
  timeoutMs?: number;
}

export class TelegramClient {
  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(
    private readonly token: string,
    options: TelegramClientOptions = {},
  ) {
    if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) throw new Error('invalid Telegram bot token format');
    this.apiBase = (options.apiBase ?? 'https://api.telegram.org').replace(/\/+$/, '');
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  async call<T>(method: string, params: Record<string, unknown>, waitSeconds = 0, signal?: AbortSignal): Promise<T> {
    let response: Response;
    const timeout = AbortSignal.timeout(this.timeoutMs + waitSeconds * 1_000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      response = await this.fetchImpl(`${this.apiBase}/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: combined,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      // Never include the request URL: it contains the bot token.
      const cause = (error as { cause?: { code?: string } }).cause?.code;
      throw new Error(`Telegram ${method}: network error${cause ? ` (${cause})` : ''}`);
    }
    let payload: {
      ok?: boolean;
      result?: unknown;
      error_code?: number;
      description?: string;
      parameters?: { retry_after?: number };
    };
    try {
      payload = (await response.json()) as typeof payload;
    } catch {
      throw new TelegramApiError(method, response.status, 'response is not JSON');
    }
    if (!payload.ok) {
      throw new TelegramApiError(
        method,
        payload.error_code ?? response.status,
        String(payload.description ?? 'unknown error').slice(0, 200),
        payload.parameters?.retry_after,
      );
    }
    return payload.result as T;
  }

  getMe(): Promise<{ id: number; username?: string }> {
    return this.call('getMe', {});
  }

  getUpdates(offset: number, timeoutSeconds: number, signal?: AbortSignal): Promise<TgUpdate[]> {
    return this.call(
      'getUpdates',
      { offset, timeout: timeoutSeconds, allowed_updates: ['message', 'callback_query'] },
      timeoutSeconds,
      signal,
    );
  }
}

function keyboard(buttons: InlineButton[][]) {
  return { inline_keyboard: buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))) };
}

export class TelegramNotifier implements Notifier {
  constructor(
    private readonly client: TelegramClient,
    private readonly chatId: string,
  ) {}

  async send(message: OutgoingMessage, replyTo?: MessageRef): Promise<MessageRef> {
    const result = await this.client.call<{ message_id: number }>('sendMessage', {
      chat_id: this.chatId,
      text: message.html,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...(message.buttons.length > 0 ? { reply_markup: keyboard(message.buttons) } : {}),
      ...(replyTo ? { reply_parameters: { message_id: replyTo.messageId, allow_sending_without_reply: true } } : {}),
    });
    return { chatId: this.chatId, messageId: result.message_id };
  }

  async edit(ref: MessageRef, message: OutgoingMessage): Promise<void> {
    try {
      await this.client.call('editMessageText', {
        chat_id: ref.chatId,
        message_id: ref.messageId,
        text: message.html,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        // An empty keyboard removes the buttons.
        reply_markup: keyboard(message.buttons),
      });
    } catch (error) {
      if (error instanceof TelegramApiError && error.code === 400 && /not modified/i.test(error.description)) return;
      throw error;
    }
  }

  async answerCallback(callbackId: string, text: string): Promise<void> {
    await this.client.call('answerCallbackQuery', { callback_query_id: callbackId, text: text.slice(0, 200) });
  }
}

// ----------------------------------------------------------------------- inbound updates

/** The subset of Telegram's update objects the watcher reads. */
export interface TgUser {
  id: number;
  is_bot?: boolean;
}
export interface TgChat {
  id: number;
  type: string;
}
export interface TgMessage {
  message_id: number;
  chat: TgChat;
  from?: TgUser;
  text?: string;
}
export interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
}
export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallbackQuery;
}

export type Rejection = 'malformed' | 'no-message' | 'wrong-chat' | 'wrong-user' | 'from-bot' | 'bad-data';
export type CallbackVerdict = { ok: true; press: CallbackPress } | { ok: false; reason: Rejection };

/**
 * A button press is accepted only if it was made on a message in the registered chat, by the
 * chat's own user (in a private chat), and carries one of our callback payloads.
 */
export function authorizeCallback(query: unknown, expectedChatId: string): CallbackVerdict {
  if (!isRecord(query) || typeof query.id !== 'string' || !isRecord(query.from) || !Number.isSafeInteger(query.from.id)) {
    return { ok: false, reason: 'malformed' };
  }
  if (query.from.is_bot === true) return { ok: false, reason: 'from-bot' };
  const message = query.message;
  if (!isRecord(message) || !isRecord(message.chat) || !Number.isSafeInteger(message.message_id)) {
    return { ok: false, reason: 'no-message' };
  }
  const chatId = message.chat.id;
  if (!Number.isSafeInteger(chatId) || String(chatId) !== expectedChatId) return { ok: false, reason: 'wrong-chat' };
  if (message.chat.type === 'private' && query.from.id !== chatId) return { ok: false, reason: 'wrong-user' };
  const parsed = parseCallbackData(query.data);
  if (!parsed) return { ok: false, reason: 'bad-data' };
  return {
    ok: true,
    press: { callbackId: query.id, ...parsed, message: { chatId: expectedChatId, messageId: message.message_id as number } },
  };
}

export type CommandVerdict =
  | { ok: true; command: BotCommand; ref: MessageRef }
  | { ok: false; reason: Rejection | 'not-a-command' };

export function authorizeCommand(message: unknown, expectedChatId: string): CommandVerdict {
  if (!isRecord(message) || !isRecord(message.chat) || !Number.isSafeInteger(message.message_id)) {
    return { ok: false, reason: 'malformed' };
  }
  if (!Number.isSafeInteger(message.chat.id) || String(message.chat.id) !== expectedChatId) {
    return { ok: false, reason: 'wrong-chat' };
  }
  if (isRecord(message.from) && message.from.is_bot === true) return { ok: false, reason: 'from-bot' };
  if (message.chat.type === 'private' && (!isRecord(message.from) || message.from.id !== message.chat.id)) {
    return { ok: false, reason: 'wrong-user' };
  }
  const text = typeof message.text === 'string' ? message.text.trim() : '';
  const match = /^\/([a-z]+)(?:@\w+)?$/i.exec(text);
  const name = match?.[1]?.toLowerCase();
  const command: BotCommand | undefined =
    name === 'status'
      ? 'status'
      : name === 'history'
        ? 'history'
        : name === 'alerts'
          ? 'alerts'
          : name === 'freeze'
            ? 'freeze'
            : name === 'start' || name === 'help'
              ? 'help'
              : undefined;
  if (!command) return { ok: false, reason: 'not-a-command' };
  return { ok: true, command, ref: { chatId: expectedChatId, messageId: message.message_id as number } };
}

export interface UpdateHandlers {
  onCallback(press: CallbackPress): Promise<void>;
  onCommand(command: BotCommand, ref: MessageRef): Promise<void>;
}

export interface PollerOptions {
  log: Logger;
  /** First update id to fetch (persisted across restarts). */
  offset?: number;
  onOffset?: (offset: number) => void;
  timeoutSeconds?: number;
  /** Answer shown when a press is rejected. */
  rejectedText?: string;
}

/** Long-polls `getUpdates` and dispatches authorized presses and commands. */
export class TelegramPoller {
  private offset: number;
  private readonly timeoutSeconds: number;

  constructor(
    private readonly client: TelegramClient,
    private readonly chatId: string,
    private readonly handlers: UpdateHandlers,
    private readonly options: PollerOptions,
  ) {
    this.offset = options.offset ?? 0;
    this.timeoutSeconds = options.timeoutSeconds ?? 30;
  }

  /** One `getUpdates` round. Handler errors are logged and never stop the loop. */
  async pollOnce(timeoutSeconds = this.timeoutSeconds, signal?: AbortSignal): Promise<number> {
    const updates = await this.client.getUpdates(this.offset, timeoutSeconds, signal);
    for (const update of updates) {
      this.offset = Math.max(this.offset, update.update_id + 1);
      try {
        await this.dispatch(update);
      } catch (error) {
        this.options.log.error('telegram: handler failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      this.options.onOffset?.(this.offset);
    }
    return updates.length;
  }

  async run(signal: AbortSignal): Promise<void> {
    let backoffMs = 1_000;
    while (!signal.aborted) {
      try {
        await this.pollOnce(this.timeoutSeconds, signal);
        backoffMs = 1_000;
      } catch (error) {
        if (signal.aborted) break;
        if (error instanceof TelegramApiError && (error.code === 401 || error.code === 404)) {
          throw new Error('Telegram rejected the bot token (check TELEGRAM_BOT_TOKEN)');
        }
        let waitMs = backoffMs;
        if (error instanceof TelegramApiError && error.code === 409) {
          this.options.log.error('telegram: another getUpdates client or a webhook is active for this bot');
          waitMs = 30_000;
        } else if (error instanceof TelegramApiError && error.retryAfter) {
          waitMs = error.retryAfter * 1_000;
        } else {
          this.options.log.warn('telegram: polling failed, retrying', {
            error: error instanceof Error ? error.message : String(error),
            waitMs,
          });
        }
        backoffMs = Math.min(backoffMs * 2, 60_000);
        await sleep(waitMs, undefined, { signal }).catch(() => {});
      }
    }
  }

  private async dispatch(update: TgUpdate): Promise<void> {
    if (update.callback_query) {
      const verdict = authorizeCallback(update.callback_query, this.chatId);
      if (!verdict.ok) {
        this.options.log.warn('telegram: rejected button press', { reason: verdict.reason });
        if (typeof update.callback_query.id === 'string') {
          await this.client
            .call('answerCallbackQuery', {
              callback_query_id: update.callback_query.id,
              text: this.options.rejectedText ?? 'Not authorized.',
            })
            .catch(() => {});
        }
        return;
      }
      await this.handlers.onCallback(verdict.press);
      return;
    }
    if (update.message) {
      const verdict = authorizeCommand(update.message, this.chatId);
      if (!verdict.ok) {
        if (verdict.reason !== 'not-a-command') {
          this.options.log.debug('telegram: ignored message', { reason: verdict.reason });
        }
        return;
      }
      await this.handlers.onCommand(verdict.command, verdict.ref);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
