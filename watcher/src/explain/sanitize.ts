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
const INVISIBLE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

const URL_LIKE =
  /(?:\b(?:[a-z][a-z0-9+.-]*|hxxps?):\/\/|\bwww\.|\bt\.me\b|\btelegram\.(?:me|dog|org)\b|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[a-z0-9-]+\s*(?:\[\.\]|\(\.\))\s*[a-z]{2,}\b|\b[a-z0-9-]+\.[a-z]{2,24}\/\S|\b[a-z0-9-]+\.(?:com|net|org|io|xyz|app|co|me|gg|ai|dev|link|info|fi|finance|money|wallet|vault|site|online|top|click|ru|cn|tk|tr|uk|de|fr|nl|ch|eu|us|ca|au|jp|kr|in|br|es|it|pl|se|no|is|tv|zone|exchange|network|claims?|airdrop|gift|support|help|live|pro|biz|cc|to|ly|sh|gl|gd|gy|eth|stark|crypto|dao|nft|web3|defi|security|safe|cash|pay|trade|cloud|tech|page|vip|icu|cfd|sbs|cyou|fun|run|lol|wtf|bot|store|shop|club|team|pw|ws|so|vc|im|ac|fm|example)\b)/i;
const HANDLE = /(?:^|[^\w])@[a-z0-9_]{3,}/i;
const SECRET_TALK =
  /\b(?:seed(?:\s*phrase)?|mnemonic|recovery(?:\s*(?:phrase|key|words))?|private\s*key|secret\s*(?:key|phrase)|pass(?:word|phrase|code)|keystore|backup\s*phrase|wallet\s*key|signing\s*key|(?:12|24)\s*words)\b|(?:ö|o)zel\s*anahtar|gizli\s*(?:anahtar|kelime|c(?:ü|u)mle)|kurtarma|tohum|(?:ş|s)ifre|parola|c(?:ü|u)zdan\s*anahtar|yedek\s*kelime|(?:12|24)\s*kelime/i;
const HEX = /0x[0-9a-f]+/gi;
const BARE_HEX = /\b[0-9a-f]{32,}\b/gi;

export type SanitizeResult = { ok: true; text: string } | { ok: false; reason: string };

/** Normalizes NFKC fullwidth lookalikes, strips invisible characters and collapses whitespace. */
export function cleanText(text: string): string {
  return text.normalize('NFKC').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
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
  // Use Turkish lowercasing so uppercase dotted `İ` (e.g. "ŞİFRE", "GİZLİ") is matched reliably.
  if (SECRET_TALK.test(text.toLocaleLowerCase('tr'))) return { ok: false, reason: 'mentions secrets' };
  for (const match of text.match(HEX) ?? []) {
    if (!isKnownHex(match, knownAddresses)) return { ok: false, reason: 'contains an unknown address' };
  }
  for (const match of text.match(BARE_HEX) ?? []) {
    if (!isKnownHex(`0x${match}`, knownAddresses)) return { ok: false, reason: 'contains an unknown address' };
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
