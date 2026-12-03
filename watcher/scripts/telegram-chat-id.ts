/**
 * Prints the chats that recently wrote to your bot, so you can fill TELEGRAM_CHAT_ID.
 * Send /start to the bot first, then: `npm run chat-id`.
 */
import { existsSync } from 'node:fs';
import { TelegramClient } from '../src/notify/telegram.js';

async function main(): Promise<void> {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) throw new Error('Set TELEGRAM_BOT_TOKEN (in .env or the environment) first.');
  const client = new TelegramClient(token);
  const me = await client.getMe();
  // timeout 0 and no offset: reads pending updates without acknowledging them.
  const updates = await client.getUpdates(0, 0);
  const chats = new Map<number, string>();
  for (const update of updates) {
    const message = update.message ?? update.callback_query?.message;
    if (message) chats.set(message.chat.id, message.chat.type);
  }
  if (chats.size === 0) {
    console.log(`No messages yet. Open a chat with @${me.username ?? me.id}, send /start and run this again.`);
    return;
  }
  for (const [id, type] of chats) console.log(`TELEGRAM_CHAT_ID=${id}   (${type} chat)`);
  console.log('Use a private chat: in a group, every member can press the buttons.');
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
