/**
 * Guards for text that crosses a trust boundary on its way to the user's screen.
 *
 * Language-model output is treated like any other untrusted input: it is display-only, and if it
 * contains anything that could steer the user somewhere (a link, a handle, an unknown address) or
 * talks about secrets, it is thrown away and the deterministic template is shown instead.
 */
import { toFelt } from '../chain/encoding.js';
import type { Address } from '../types.js';

export const MAX_EXPLANATION_LENGTH = 700;

/** Control characters, bidi overrides and zero-width characters. */
const INVISIBLE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F­؜᠎​-‏‪-‮⁠-⁩﻿]/g;

const URL_LIKE =
  /(?:\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\bt\.me\b|\b[a-z0-9-]+\.(?:com|net|org|io|xyz|app|co|me|gg|ai|dev|link|info|fi|finance|money|wallet|site|online|top|click|ru|cn|tk|zone|exchange|network|claims?|airdrop|gift|support|help|live|pro|biz|cc|to|ly|sh)\b)/i;
const HANDLE = /(?:^|[^\w])@[a-z0-9_]{3,}/i;
const SECRET_TALK =
  /\b(?:seed|mnemonic|recovery|private\s*key|secret\s*(?:key|phrase)|pass(?:word|phrase)|(?:12|24)\s*words)\b|özel\s*anahtar|gizli\s*anahtar|kurtarma|tohum|şifre|parola|(?:12|24)\s*kelime/i;
const HEX = /0x[0-9a-f]+/gi;

export type SanitizeResult = { ok: true; text: string } | { ok: false; reason: string };

/** Strips invisible characters and collapses whitespace. */
export function cleanText(text: string): string {
  return text.replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
}

/**
 * Accepts a model-written explanation only if it is short, plain and refers to nothing but the
 * facts it was given. `knownAddresses` are the addresses already shown in the alert.
 */
export function sanitizeExplanation(raw: string, knownAddresses: readonly Address[]): SanitizeResult {
  // Markdown does not render in the alert; drop its markers instead of showing them.
  const text = cleanText(raw).replace(/[*_`#]+/g, '').trim();
  if (text.length === 0) return { ok: false, reason: 'empty' };
  if (text.length > MAX_EXPLANATION_LENGTH) return { ok: false, reason: 'too long' };
  if (URL_LIKE.test(text)) return { ok: false, reason: 'contains a link' };
  if (HANDLE.test(text)) return { ok: false, reason: 'contains a handle' };
  if (SECRET_TALK.test(text)) return { ok: false, reason: 'mentions secrets' };
  for (const match of text.match(HEX) ?? []) {
    if (!isKnownHex(match, knownAddresses)) return { ok: false, reason: 'contains an unknown address' };
  }
  return { ok: true, text };
}

function isKnownHex(fragment: string, known: readonly Address[]): boolean {
  const lower = fragment.toLowerCase();
  return known.some((address) => {
    const padded = address.toLowerCase();
    const unpadded = `0x${toFelt(address).toString(16)}`;
    return padded.startsWith(lower) || unpadded.startsWith(lower);
  });
}

/**
 * Token symbols come from token contracts anyone can deploy. Only a short run of plain
 * characters is shown; anything else becomes a neutral placeholder.
 */
export function sanitizeSymbol(symbol: string): string {
  const cleaned = cleanText(symbol);
  return /^[A-Za-z0-9._-]{1,16}$/.test(cleaned) ? cleaned : 'TOKEN';
}

/** For forwarded security alerts: links are replaced, never rendered. */
export function stripLinks(text: string): string {
  return cleanText(text)
    .split(' ')
    .map((word) => (URL_LIKE.test(word) || HANDLE.test(word) ? '[link removed]' : word))
    .join(' ');
}
