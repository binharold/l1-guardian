/**
 * The messaging boundary. The service talks to a `Notifier`; Telegram is one implementation, the
 * in-memory recorder (tests, demo) is another.
 */
export interface InlineButton {
  text: string;
  /** Callback payload, see `callbackData`. */
  data: string;
}

export interface OutgoingMessage {
  /** Telegram-flavoured HTML: every dynamic value must already be escaped. */
  html: string;
  /** Rows of buttons; empty removes the keyboard. */
  buttons: InlineButton[][];
}

export interface MessageRef {
  chatId: string;
  messageId: number;
}

export type CallbackAction = 'ack' | 'cancel';

/** A button press that already passed `authorizeCallback`. */
export interface CallbackPress {
  callbackId: string;
  action: CallbackAction;
  alertId: string;
  message: MessageRef;
}

export type BotCommand = 'status' | 'history' | 'alerts' | 'freeze' | 'help';

export interface Notifier {
  send(message: OutgoingMessage, replyTo?: MessageRef): Promise<MessageRef>;
  edit(ref: MessageRef, message: OutgoingMessage): Promise<void>;
  answerCallback(callbackId: string, text: string): Promise<void>;
}

const CALLBACK_RE = /^(ack|cancel):([A-Za-z0-9_-]{1,40})$/;

export function callbackData(action: CallbackAction, alertId: string): string {
  const data = `${action}:${alertId}`;
  if (!CALLBACK_RE.test(data)) throw new Error(`invalid alert id for a button: ${alertId}`);
  return data;
}

export function parseCallbackData(data: unknown): { action: CallbackAction; alertId: string } | null {
  if (typeof data !== 'string') return null;
  const match = CALLBACK_RE.exec(data);
  if (!match) return null;
  return { action: match[1] as CallbackAction, alertId: match[2] as string };
}

/** Records everything; used by tests and by `npm run demo`. */
export class RecordingNotifier implements Notifier {
  readonly messages: Array<{ ref: MessageRef; message: OutgoingMessage; replyTo?: MessageRef; edits: number }> = [];
  readonly answers: Array<{ callbackId: string; text: string }> = [];
  /** Called after each send/edit; the demo prints from here. */
  onChange?: (event: 'send' | 'edit', ref: MessageRef, message: OutgoingMessage) => void;
  private nextId = 1;

  constructor(readonly chatId = '1001') {}

  async send(message: OutgoingMessage, replyTo?: MessageRef): Promise<MessageRef> {
    const ref = { chatId: this.chatId, messageId: this.nextId++ };
    this.messages.push({ ref, message, ...(replyTo ? { replyTo } : {}), edits: 0 });
    this.onChange?.('send', ref, message);
    return ref;
  }

  async edit(ref: MessageRef, message: OutgoingMessage): Promise<void> {
    const entry = this.messages.find((m) => m.ref.messageId === ref.messageId && m.ref.chatId === ref.chatId);
    if (!entry) throw new Error(`no message ${ref.messageId}`);
    entry.message = message;
    entry.edits += 1;
    this.onChange?.('edit', ref, message);
  }

  async answerCallback(callbackId: string, text: string): Promise<void> {
    this.answers.push({ callbackId, text });
  }

  /** The latest version of a message. */
  get(messageId: number): OutgoingMessage {
    const entry = this.messages.find((m) => m.ref.messageId === messageId);
    if (!entry) throw new Error(`no message ${messageId}`);
    return entry.message;
  }

  last(): { ref: MessageRef; message: OutgoingMessage } {
    const entry = this.messages[this.messages.length - 1];
    if (!entry) throw new Error('no messages sent');
    return entry;
  }

  /** Simulates the user pressing a button on a message. */
  press(messageId: number, buttonText: string, callbackId = `cb-${messageId}-${this.answers.length}`): CallbackPress {
    const message = this.get(messageId);
    const button = message.buttons.flat().find((b) => b.text === buttonText);
    if (!button) throw new Error(`no button "${buttonText}" on message ${messageId}`);
    const parsed = parseCallbackData(button.data);
    if (!parsed) throw new Error(`bad callback data ${button.data}`);
    return { callbackId, ...parsed, message: { chatId: this.chatId, messageId } };
  }
}
