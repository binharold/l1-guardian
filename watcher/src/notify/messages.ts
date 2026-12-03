/**
 * Deterministic rendering of every message the watcher sends. Facts come first and are never
 * written by a language model; the model (when enabled) only fills the summary paragraph.
 * Every dynamic value goes through `escapeHtml`.
 */
import { formatUnits, shortAddress, isZeroAddress } from '../chain/encoding.js';
import type { Explanation } from '../explain/explainer.js';
import { cleanText, stripLinks } from '../explain/sanitize.js';
import type { AlertSeverity, RiskLevel } from '../risk/engine.js';
import type { Address, Language, SettingsChangeKind } from '../types.js';
import { formatClock, formatDateTime, formatDuration, levelEmoji, levelLabel, UI } from './i18n.js';
import { callbackData, type InlineButton, type OutgoingMessage } from './notifier.js';

export type TransferAlertStatus = 'pending' | 'cancel-submitted' | 'cancelled' | 'executed' | 'auto-cancel-failed';
export type SettingsAlertStatus = 'pending' | 'cancel-submitted' | 'cancelled' | 'applied' | 'superseded';
export type Canceller = 'guardian' | 'owner' | 'other';

/** Everything needed to (re)render a transfer alert. JSON-safe: amounts are decimal strings. */
export interface TransferAlertView {
  kind: 'transfer';
  alertId: string;
  requestId: string;
  vault: Address;
  token: Address;
  symbol: string;
  decimals: number;
  amount: string;
  to: Address;
  requestedAt: number;
  executableAt: number;
  score: number;
  level: RiskLevel;
  reasons: Array<{ points: number; text: string }>;
  summary: Explanation;
  status: TransferAlertStatus;
  acknowledged: boolean;
  cancelTx?: { hash: string; url?: string; auto: boolean };
  /** Set when the rule engine cancelled automatically. */
  autoCancel?: { score: number; threshold: number };
  cancelledBy?: Canceller;
  error?: string;
}

export interface SettingsAlertView {
  kind: SettingsChangeKind;
  alertId: string;
  vault: Address;
  readyAt: number;
  currentDelay?: number;
  newDelay?: number;
  newGuardian?: Address;
  status: SettingsAlertStatus;
  cancelTx?: { hash: string; url?: string };
  cancelledBy?: Canceller;
  error?: string;
}

export type AlertView = TransferAlertView | SettingsAlertView;

export interface RenderContext {
  lang: Language;
  timeZone: string;
  /** Unix seconds. */
  now: number;
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const b = (text: string) => `<b>${escapeHtml(text)}</b>`;
const code = (text: string) => `<code>${escapeHtml(text)}</code>`;
const link = (url: string, text: string) => `<a href="${escapeHtml(url)}">${escapeHtml(text)}</a>`;

export function formatAmount(amount: string | bigint, decimals: number): string {
  return formatUnits(BigInt(amount), decimals);
}

function relative(seconds: number, lang: Language): string {
  if (seconds <= 0) return lang === 'tr' ? 'şimdi' : 'now';
  const d = formatDuration(seconds, lang);
  return lang === 'tr' ? `${d} sonra` : `in ${d}`;
}

function when(at: number, ctx: RenderContext): string {
  const absolute = Math.abs(at - ctx.now) >= 86_400 ? formatDateTime(at, ctx.timeZone) : formatClock(at, ctx.timeZone);
  return `${absolute} (${ctx.timeZone}) · ${relative(at - ctx.now, ctx.lang)}`;
}

function cancellerLabel(by: Canceller | undefined, lang: Language): string {
  const t = UI[lang];
  if (by === 'guardian') return t.guardianWord;
  if (by === 'owner') return t.ownerWord;
  return lang === 'tr' ? 'bilinmeyen adres' : 'unknown address';
}

function txLink(tx: { hash: string; url?: string } | undefined): string {
  if (!tx) return '';
  return tx.url ? ` · ${link(tx.url, 'tx')}` : ` · ${code(shortAddress(tx.hash))}`;
}

// ------------------------------------------------------------------------------- transfers

export function renderTransferAlert(view: TransferAlertView, ctx: RenderContext): OutgoingMessage {
  const { lang } = ctx;
  const t = UI[lang];
  const tr = lang === 'tr';
  const lines: string[] = [];

  lines.push(
    `${levelEmoji(view.level)} ${b(`${t.transfer} #${view.requestId} · ${levelLabel(view.level, lang)} ${t.risk} (${view.score}/100)`)}`,
    '',
    `${b(`${t.amount}:`)} ${escapeHtml(formatAmount(view.amount, view.decimals))} ${escapeHtml(view.symbol)} ${code(shortAddress(view.token))}`,
    `${b(`${t.to}:`)} ${code(view.to)}`,
    `${b(`${t.vault}:`)} ${code(shortAddress(view.vault))}`,
  );
  if (view.status === 'pending' || view.status === 'auto-cancel-failed') {
    lines.push(`${b(tr ? 'Gerçekleşebilir:' : 'Executable:')} ${when(view.executableAt, ctx)}`);
  }

  lines.push('', b(view.summary.source === 'ai' ? `🤖 ${t.aiSummary}` : t.summary), escapeHtml(view.summary.text));

  lines.push('', b(t.why));
  if (view.reasons.length === 0) lines.push(escapeHtml(t.nothingUnusual));
  for (const reason of view.reasons) lines.push(`• +${reason.points} ${escapeHtml(reason.text)}`);

  const status = transferStatusLines(view, lang);
  if (status.length > 0) lines.push('', ...status);

  return { html: lines.join('\n'), buttons: transferButtons(view, lang) };
}

function transferStatusLines(view: TransferAlertView, lang: Language): string[] {
  const t = UI[lang];
  const tr = lang === 'tr';
  const out: string[] = [];
  if (view.autoCancel) {
    out.push(
      escapeHtml(
        tr
          ? `🛑 Kural motoru otomatik iptal etti (puan ${view.autoCancel.score} ≥ eşik ${view.autoCancel.threshold}).`
          : `🛑 Auto-cancelled by the rule engine (score ${view.autoCancel.score} ≥ threshold ${view.autoCancel.threshold}).`,
      ),
    );
  }
  switch (view.status) {
    case 'pending':
      if (view.acknowledged) out.push(escapeHtml(t.statusAcknowledged));
      break;
    case 'cancel-submitted':
      out.push(`${escapeHtml(t.statusCancelSubmitted)}${txLink(view.cancelTx)}`);
      break;
    case 'cancelled':
      out.push(`${b(`${t.statusCancelled}`)} — ${escapeHtml(`${t.by} ${cancellerLabel(view.cancelledBy, lang)}`)}${txLink(view.cancelTx)}`);
      out.push(escapeHtml(tr ? 'Fonlar kasada kaldı.' : 'The funds stayed in the vault.'));
      break;
    case 'executed':
      out.push(b(t.statusExecuted));
      break;
    case 'auto-cancel-failed':
      out.push(escapeHtml(t.autoCancelFailed));
      break;
  }
  if (view.error) out.push(escapeHtml(`⚠️ ${view.error}`));
  return out;
}

function transferButtons(view: TransferAlertView, lang: Language): InlineButton[][] {
  const t = UI[lang];
  const cancel = { text: t.cancel, data: callbackData('cancel', view.alertId) };
  if (view.status === 'auto-cancel-failed') return [[cancel]];
  if (view.status !== 'pending') return [];
  if (view.acknowledged) return [[cancel]];
  return [[{ text: t.itWasMe, data: callbackData('ack', view.alertId) }, cancel]];
}

// -------------------------------------------------------------------------------- settings

export function renderSettingsAlert(view: SettingsAlertView, ctx: RenderContext): OutgoingMessage {
  const { lang } = ctx;
  const tr = lang === 'tr';
  const t = UI[lang];
  const lines: string[] = [];

  if (view.kind === 'delay') {
    const current = view.currentDelay ?? 0;
    const next = view.newDelay ?? 0;
    const shorter = next < current;
    lines.push(
      `${shorter ? '🚨' : '⚙️'} ${b(tr ? 'Gecikme süresi değişikliği önerildi' : 'Delay change proposed')}`,
      `${b(`${t.vault}:`)} ${code(shortAddress(view.vault))}`,
      `${b(tr ? 'Gecikme:' : 'Delay:')} ${escapeHtml(`${formatDuration(current, lang)} → ${formatDuration(next, lang)}`)}`,
    );
    if (shorter) {
      lines.push(
        escapeHtml(
          tr
            ? 'Daha kısa gecikme, bir hırsızlığı durdurmak için daha az zaman demek.'
            : 'A shorter delay means less time to stop a theft.',
        ),
      );
    }
  } else if (view.kind === 'guardian') {
    const removed = !view.newGuardian || isZeroAddress(view.newGuardian);
    lines.push(
      `🚨 ${b(tr ? 'Guardian değişikliği önerildi' : 'Guardian change proposed')}`,
      `${b(`${t.vault}:`)} ${code(shortAddress(view.vault))}`,
      `${b(tr ? 'Yeni guardian:' : 'New guardian:')} ${
        removed ? escapeHtml(tr ? 'yok — guardian kaldırılacak' : 'none — the guardian would be removed') : code(view.newGuardian as string)
      }`,
    );
  } else {
    const removed = !view.newGuardian || isZeroAddress(view.newGuardian);
    lines.push(
      `🚨 ${b(tr ? 'Guardian escape başlatıldı' : 'Guardian escape started')}`,
      `${b(`${t.vault}:`)} ${code(shortAddress(view.vault))}`,
      `${b(tr ? 'Yeni guardian:' : 'New guardian:')} ${
        removed ? escapeHtml(tr ? 'yok — guardian kaldırılacak' : 'none — the guardian would be removed') : code(view.newGuardian as string)
      }`,
      escapeHtml(
        tr
          ? 'Guardian bunu engelleyemez (tasarım gereği). Yalnızca sahip, cancel_guardian_escape ile iptal edebilir.'
          : 'The guardian cannot block this (by design). Only the owner can cancel it, with cancel_guardian_escape.',
      ),
    );
  }

  if (view.status === 'pending') {
    lines.push(`${b(tr ? 'Yürürlüğe girer:' : 'Takes effect:')} ${when(view.readyAt, ctx)}`);
    lines.push(
      '',
      escapeHtml(
        view.kind === 'escape'
          ? tr
            ? 'Bunu sen başlatmadıysan sahip anahtarın ele geçirilmiş demektir: escape işlemini sahip cüzdanından iptal et ve fonları yeni bir kasaya taşımayı planla.'
            : 'If you did not start this, your owner key is compromised: cancel the escape from your owner wallet and plan to move the funds to a new vault.'
          : tr
            ? 'Bu değişikliği sen önermediysen sahip anahtarın ele geçirilmiş olabilir: değişikliği iptal et.'
            : 'If you did not propose this, your owner key may be compromised: cancel the change.',
      ),
    );
  }

  switch (view.status) {
    case 'cancel-submitted':
      lines.push('', `${escapeHtml(t.statusCancelSubmitted)}${txLink(view.cancelTx)}`);
      break;
    case 'cancelled':
      lines.push('', `${b(t.statusCancelled)} — ${escapeHtml(`${t.by} ${cancellerLabel(view.cancelledBy, lang)}`)}${txLink(view.cancelTx)}`);
      break;
    case 'applied':
      lines.push('', b(tr ? '⚙️ UYGULANDI' : '⚙️ APPLIED'));
      break;
    case 'superseded':
      lines.push('', escapeHtml(tr ? 'Yerine daha yeni bir öneri geldi.' : 'Replaced by a newer proposal.'));
      break;
    case 'pending':
      break;
  }
  if (view.error) lines.push(escapeHtml(`⚠️ ${view.error}`));

  const buttons: InlineButton[][] =
    view.status === 'pending' && view.kind !== 'escape'
      ? [[{ text: t.cancelChange, data: callbackData('cancel', view.alertId) }]]
      : [];
  return { html: lines.join('\n'), buttons };
}

export function renderAlert(view: AlertView, ctx: RenderContext): OutgoingMessage {
  return view.kind === 'transfer' ? renderTransferAlert(view, ctx) : renderSettingsAlert(view, ctx);
}

// ------------------------------------------------------------------- manual cancel guide

export type ManualCall = 'cancel' | 'cancel_delay_change' | 'cancel_guardian_change' | 'cancel_guardian_escape' | 'freeze';

export interface ManualCancelInput {
  vault: Address;
  call: ManualCall;
  /** Transfer id for `cancel`. */
  requestId?: string;
  /** `sepolia` / `mainnet` for sncast's `--network`; otherwise a `--url` placeholder is shown. */
  sncastNetwork?: 'sepolia' | 'mainnet' | undefined;
  /** Optional signing page from CANCEL_URL_TEMPLATE (`{vault}`, `{id}`, `{function}`). */
  cancelUrlTemplate?: string | undefined;
  /** Why the watcher cannot do it itself. */
  why: 'no-guardian-key' | 'guardian-inactive' | 'owner-only';
}

export function renderManualCancel(input: ManualCancelInput, lang: Language): OutgoingMessage {
  const tr = lang === 'tr';
  const id = input.requestId ?? '';
  const title =
    input.call === 'cancel'
      ? tr ? `Transfer #${id} için iptal talimatı` : `How to cancel transfer #${id}`
      : input.call === 'freeze'
        ? tr ? 'Kasayı acil dondurma talimatı' : 'How to emergency-freeze the vault'
        : tr ? 'Değişikliği iptal etme talimatı' : 'How to cancel this change';
  const why = {
    'no-guardian-key': tr
      ? 'Bu izleyicide guardian anahtarı yok; iptali kasa sahibi veya guardian cüzdanı imzalamalı.'
      : 'This watcher has no guardian key, so the vault owner or guardian wallet has to sign the cancel.',
    'guardian-inactive': tr
      ? 'Bu izleyicinin anahtarı artık kasanın guardian\'ı değil; iptali kasa sahibi veya guardian cüzdanı imzalamalı.'
      : "This watcher's key is no longer the vault's guardian, so the vault owner or guardian wallet has to sign the cancel.",
    'owner-only': tr
      ? 'Bunu yalnızca kasa sahibi iptal edebilir; sahip cüzdanıyla imzala.'
      : 'Only the vault owner can cancel this; sign it with the owner wallet.',
  }[input.why];

  const network = input.sncastNetwork ? `--network ${input.sncastNetwork}` : '--url <rpc-url>';
  const args = input.call === 'cancel' ? ` --arguments '${id}'` : '';
  const command = `sncast --account <account> invoke ${network} --contract-address ${input.vault} --function ${input.call}${args}`;

  const lines = [
    `🛑 ${b(title)}`,
    escapeHtml(why),
    '',
    `${b(tr ? 'Kontrat:' : 'Contract:')} ${code(input.vault)}`,
    `${b(tr ? 'Fonksiyon:' : 'Function:')} ${code(input.call)}${input.call === 'cancel' ? ` · ${b(tr ? 'Argüman:' : 'Argument:')} ${code(id)}` : ''}`,
  ];
  if (input.cancelUrlTemplate) {
    const url = input.cancelUrlTemplate
      .replaceAll('{vault}', input.vault)
      .replaceAll('{id}', id)
      .replaceAll('{function}', input.call);
    lines.push(link(url, tr ? 'İmzalama sayfasını aç' : 'Open the signing page'));
  }
  lines.push('', escapeHtml(tr ? 'Starknet Foundry ile:' : 'With Starknet Foundry:'), `<pre>${escapeHtml(command)}</pre>`);
  return { html: lines.join('\n'), buttons: [] };
}

// -------------------------------------------------------------------------- other messages

export interface SecurityAlertMessage {
  team: string;
  alertId: string;
  severity: AlertSeverity;
  title: string;
  description?: string;
  addressCount: number;
  tokenCount: number;
  expiresAt: number;
  /** Pending transfer ids this alert matches. */
  matches: string[];
}

/** A verified alert from an opted-in team. Its text is still untrusted: links are removed. */
export function renderSecurityAlert(alert: SecurityAlertMessage, ctx: RenderContext): OutgoingMessage {
  const tr = ctx.lang === 'tr';
  const lines = [
    `🛡️ ${b(tr ? `Güvenlik uyarısı · ${alert.team}` : `Security alert · ${alert.team}`)} ${levelEmoji(alert.severity)} ${escapeHtml(levelLabel(alert.severity, ctx.lang))}`,
    b(stripLinks(alert.title)),
  ];
  if (alert.description) lines.push(escapeHtml(stripLinks(alert.description)));
  lines.push(
    '',
    escapeHtml(
      tr
        ? `${alert.addressCount} adres ve ${alert.tokenCount} token işaretli.`
        : `Flags ${alert.addressCount} address(es) and ${alert.tokenCount} token(s).`,
    ),
  );
  if (alert.matches.length > 0) {
    const ids = alert.matches.map((id) => `#${id}`).join(', ');
    lines.push(b(tr ? `⚠️ Bekleyen transferinle eşleşiyor: ${ids}` : `⚠️ Matches your pending transfer: ${ids}`));
  }
  lines.push(escapeHtml(`${tr ? 'Uyarı' : 'Alert'} ${alert.alertId} · ${tr ? 'geçerlilik sonu' : 'valid until'} ${when(alert.expiresAt, ctx)}`));
  return { html: lines.join('\n'), buttons: [] };
}

export function renderEscalation(
  view: TransferAlertView,
  team: string,
  ctx: RenderContext,
): OutgoingMessage {
  const tr = ctx.lang === 'tr';
  const lines = [
    `⬆️ ${b(
      tr
        ? `Transfer #${view.requestId} riski yükseldi: ${levelLabel(view.level, ctx.lang)} (${view.score}/100)`
        : `Transfer #${view.requestId} risk raised to ${levelLabel(view.level, ctx.lang)} (${view.score}/100)`,
    )}`,
    escapeHtml(tr ? `Sebep: “${team}” ekibinden güvenlik uyarısı.` : `Reason: a security alert from “${team}”.`),
  ];
  if (view.autoCancel) {
    lines.push(escapeHtml(tr ? '🛑 Kural motoru transferi otomatik iptal etti.' : '🛑 The rule engine cancelled the transfer automatically.'));
  }
  return { html: lines.join('\n'), buttons: view.autoCancel ? [] : transferButtons(view, ctx.lang) };
}

export function renderReminder(view: TransferAlertView, ctx: RenderContext): OutgoingMessage {
  const tr = ctx.lang === 'tr';
  const left = formatDuration(view.executableAt - ctx.now, ctx.lang);
  const html = [
    `⏰ ${b(tr ? `Transfer #${view.requestId} ${left} sonra gerçekleşebilir` : `Transfer #${view.requestId} becomes executable in ${left}`)}`,
    escapeHtml(
      tr
        ? `Risk: ${levelLabel(view.level, ctx.lang)} (${view.score}/100) ve henüz onaylamadın. Sen değilsen şimdi iptal et.`
        : `Risk: ${view.level} (${view.score}/100) and you have not confirmed it. If it was not you, cancel now.`,
    ),
  ].join('\n');
  return { html, buttons: transferButtons(view, ctx.lang) };
}

export interface StartupInfo {
  vault: Address;
  network: string;
  delay: number;
  guardian: 'active' | 'no-key' | 'mismatch';
  autoCancel: { enabled: boolean; threshold: number };
  aiExplanations: boolean;
  securityTeams: string[];
  pendingDelay?: { value: number; readyAt: number } | null;
  pendingGuardian?: { value: Address; readyAt: number } | null;
  guardianEscape?: { value: Address; readyAt: number } | null;
}

export function renderStartup(info: StartupInfo, lang: Language): OutgoingMessage {
  const tr = lang === 'tr';
  const guardian = {
    active: tr ? 'aktif ✅ (yalnızca iptal edebilir)' : 'active ✅ (can only cancel)',
    'no-key': tr ? 'anahtar yok — iptal butonu talimat gösterir' : 'no key — the cancel button shows instructions',
    mismatch: tr ? '⚠️ anahtar kasanın guardian\'ı değil — iptaller kapalı' : "⚠️ key is not the vault's guardian — cancels disabled",
  }[info.guardian];
  const auto = info.autoCancel.enabled
    ? tr ? `açık, puan ≥ ${info.autoCancel.threshold}` : `on, score ≥ ${info.autoCancel.threshold}`
    : tr ? 'kapalı' : 'off';
  const teams = info.securityTeams.length > 0 ? info.securityTeams.join(', ') : tr ? 'yok' : 'none';
  const lines = [
    `🛡️ ${b(tr ? 'L1 Guardian izlemede' : 'L1 Guardian is watching')}`,
    `${b(tr ? 'Kasa:' : 'Vault:')} ${code(info.vault)} (${escapeHtml(info.network)})`,
    `${b(tr ? 'Gecikme:' : 'Delay:')} ${escapeHtml(formatDuration(info.delay, lang))}`,
    `${b('Guardian:')} ${escapeHtml(guardian)}`,
    `${b(tr ? 'Otomatik iptal:' : 'Auto-cancel:')} ${escapeHtml(auto)}`,
    `${b(tr ? 'YZ açıklamaları:' : 'AI explanations:')} ${escapeHtml(info.aiExplanations ? (tr ? 'açık' : 'on') : tr ? 'kapalı (şablon)' : 'off (template)')}`,
    `${b(tr ? 'Güvenlik ekipleri:' : 'Security teams:')} ${escapeHtml(teams)}`,
  ];
  const pendingNotes: string[] = [];
  if (info.pendingDelay) {
    pendingNotes.push(
      `⏳ ${escapeHtml(tr ? 'Bekleyen gecikme değişikliği' : 'Pending delay change')} → ${escapeHtml(formatDuration(info.pendingDelay.value, lang))}`,
    );
  }
  if (info.pendingGuardian) {
    pendingNotes.push(
      `⏳ ${escapeHtml(tr ? 'Bekleyen guardian değişikliği' : 'Pending guardian change')} → ${formatGuardianTarget(info.pendingGuardian.value, lang)}`,
    );
  }
  if (info.guardianEscape) {
    pendingNotes.push(
      `🚨 ${escapeHtml(tr ? 'Aktif guardian escape' : 'Active guardian escape')} → ${formatGuardianTarget(info.guardianEscape.value, lang)}`,
    );
  }
  if (pendingNotes.length > 0) lines.push('', ...pendingNotes);
  return { html: lines.join('\n'), buttons: [] };
}

export function renderGuardianInactive(onChain: Address, ours: Address, lang: Language): OutgoingMessage {
  const tr = lang === 'tr';
  const html = [
    `⚠️ ${b(tr ? 'Guardian anahtarı devre dışı' : 'Guardian key inactive')}`,
    tr
      ? `Kasanın guardian'ı ${code(onChain)}, ama bu izleyici ${code(ours)} anahtarını tutuyor. GUARDIAN_ADDRESS / GUARDIAN_PRIVATE_KEY düzeltilene kadar iptal butonu talimat gösterir ve otomatik iptal çalışmaz.`
      : `The vault's guardian is ${code(onChain)}, but this watcher holds the key for ${code(ours)}. Until GUARDIAN_ADDRESS / GUARDIAN_PRIVATE_KEY are fixed, the cancel button shows instructions and auto-cancel is off.`,
  ].join('\n');
  return { html, buttons: [] };
}

export interface StatusInfo {
  vault: Address;
  delay: number;
  guardian: Address;
  guardianActive: boolean;
  frozen?: boolean;
  pendingUnfreeze?: number | null;
  pendingDelay: { value: number; readyAt: number } | null;
  pendingGuardian: { value: Address; readyAt: number } | null;
  guardianEscape: { value: Address; readyAt: number } | null;
  transfers: TransferAlertView[];
  stale: boolean;
}

const MAX_STATUS_TRANSFERS = 25;

export function renderStatus(info: StatusInfo, ctx: RenderContext): OutgoingMessage {
  const tr = ctx.lang === 'tr';
  const lines = [
    `📊 ${b(tr ? 'Kasa durumu' : 'Vault status')}${info.stale ? escapeHtml(tr ? ' (önbellekten)' : ' (cached)') : ''}`,
    `${b(tr ? 'Kasa:' : 'Vault:')} ${code(info.vault)}`,
    `${b(tr ? 'Gecikme:' : 'Delay:')} ${escapeHtml(formatDuration(info.delay, ctx.lang))}`,
    `${b('Guardian:')} ${isZeroAddress(info.guardian) ? escapeHtml(tr ? 'yok' : 'none') : code(shortAddress(info.guardian))} ${
      info.guardianActive ? '✅' : '⚠️'
    }`,
  ];
  if (info.frozen) {
    lines.push(
      `🧊 ${b(tr ? 'KASA DONDURULDU (ACİL DURUM)' : 'VAULT FROZEN (EMERGENCY)')}` +
        (info.pendingUnfreeze
          ? ` — ${escapeHtml(tr ? 'çözülme önerisi:' : 'unfreeze ready:')} ${escapeHtml(relative(info.pendingUnfreeze - ctx.now, ctx.lang))}`
          : ''),
    );
  }
  if (info.pendingDelay) {
    lines.push(escapeHtml(`⏳ ${tr ? 'Gecikme değişikliği' : 'Delay change'} → ${formatDuration(info.pendingDelay.value, ctx.lang)}, ${relative(info.pendingDelay.readyAt - ctx.now, ctx.lang)}`));
  }
  if (info.pendingGuardian) {
    lines.push(`⏳ ${escapeHtml(tr ? 'Guardian değişikliği' : 'Guardian change')} → ${formatGuardianTarget(info.pendingGuardian.value, ctx.lang)}, ${escapeHtml(relative(info.pendingGuardian.readyAt - ctx.now, ctx.lang))}`);
  }
  if (info.guardianEscape) {
    lines.push(`🚨 ${escapeHtml(tr ? 'Guardian escape' : 'Guardian escape')} → ${formatGuardianTarget(info.guardianEscape.value, ctx.lang)}, ${escapeHtml(relative(info.guardianEscape.readyAt - ctx.now, ctx.lang))}`);
  }
  lines.push('', b(tr ? 'Bekleyen transferler' : 'Pending transfers'));
  if (info.transfers.length === 0) lines.push(escapeHtml(tr ? 'Yok.' : 'None.'));
  const shown = info.transfers.slice(0, MAX_STATUS_TRANSFERS);
  for (const view of shown) {
    lines.push(
      `• #${escapeHtml(view.requestId)} · ${escapeHtml(formatAmount(view.amount, view.decimals))} ${escapeHtml(view.symbol)} → ${code(shortAddress(view.to))} · ${levelEmoji(view.level)} ${escapeHtml(`${view.score}/100 · ${relative(view.executableAt - ctx.now, ctx.lang)}`)}`,
    );
  }
  if (info.transfers.length > shown.length) {
    const extra = info.transfers.length - shown.length;
    lines.push(escapeHtml(tr ? `…ve ${extra} bekleyen transfer daha.` : `…and ${extra} more pending transfer(s).`));
  }
  return { html: lines.join('\n'), buttons: [] };
}

export function renderFreezeNotice(
  input:
    | { kind: 'submitted'; vault: Address; txHash: string; txUrl?: string }
    | { kind: 'already-frozen'; vault: Address }
    | { kind: 'failed'; vault: Address; error: string }
    | { kind: 'frozen-event'; vault: Address; by: Canceller }
    | { kind: 'unfrozen-event'; vault: Address; by: Canceller }
    | { kind: 'unfreeze-proposed'; vault: Address; readyAt: number }
    | { kind: 'unfreeze-cancelled'; vault: Address; by: Canceller },
  ctx: RenderContext,
): OutgoingMessage {
  const tr = ctx.lang === 'tr';
  const lines: string[] = [];
  switch (input.kind) {
    case 'submitted': {
      const txRef = input.txUrl ? ` (${link(input.txUrl, tr ? 'işlem' : 'tx')})` : ` (${code(shortAddress(input.txHash))})`;
      lines.push(
        `🧊 ${b(tr ? 'Acil dondurma gönderildi' : 'Emergency freeze submitted')}${txRef}`,
        `${b(tr ? 'Kasa:' : 'Vault:')} ${code(shortAddress(input.vault))}`,
        escapeHtml(
          tr
            ? 'Onaylandığında yeni transfer istekleri ve bekleyen transferlerin gerçekleşmesi durdurulacak.'
            : 'Once confirmed, new transfer requests and transfer executions are paused.',
        ),
      );
      break;
    }
    case 'already-frozen':
      lines.push(
        `🧊 ${b(tr ? 'Kasa zaten dondurulmuş durumda' : 'Vault is already frozen')}`,
        `${b(tr ? 'Kasa:' : 'Vault:')} ${code(shortAddress(input.vault))}`,
      );
      break;
    case 'failed':
      lines.push(
        `⚠️ ${b(tr ? 'Kasa dondurulamadı' : 'Could not freeze vault')}`,
        `${b(tr ? 'Kasa:' : 'Vault:')} ${code(shortAddress(input.vault))}`,
        escapeHtml(input.error),
      );
      break;
    case 'frozen-event':
      lines.push(
        `🧊 ${b(tr ? 'Kasa donduruldu' : 'Vault frozen')} — ${escapeHtml(cancellerLabel(input.by, ctx.lang))}`,
        `${b(tr ? 'Kasa:' : 'Vault:')} ${code(shortAddress(input.vault))}`,
        escapeHtml(
          tr
            ? 'Yeni transfer istekleri ve bekleyen transferlerin gerçekleşmesi durduruldu.'
            : 'New transfer requests and pending transfer executions are paused.',
        ),
      );
      break;
    case 'unfrozen-event':
      lines.push(
        `🔓 ${b(tr ? 'Kasa dondurması kaldırıldı' : 'Vault unfrozen')} — ${escapeHtml(cancellerLabel(input.by, ctx.lang))}`,
        `${b(tr ? 'Kasa:' : 'Vault:')} ${code(shortAddress(input.vault))}`,
      );
      break;
    case 'unfreeze-proposed':
      lines.push(
        `⚠️ ${b(tr ? 'Kasa dondurmasını kaldırma önerildi' : 'Vault unfreeze proposed')}`,
        `${b(tr ? 'Kasa:' : 'Vault:')} ${code(shortAddress(input.vault))}`,
        `${b(tr ? 'Yürürlüğe girer:' : 'Takes effect:')} ${when(input.readyAt, ctx)}`,
      );
      break;
    case 'unfreeze-cancelled':
      lines.push(
        `🧊 ${b(tr ? 'Çözülme önerisi iptal edildi' : 'Unfreeze proposal cancelled')} — ${escapeHtml(cancellerLabel(input.by, ctx.lang))}`,
        `${b(tr ? 'Kasa:' : 'Vault:')} ${code(shortAddress(input.vault))}`,
      );
      break;
  }
  return { html: lines.join('\n'), buttons: [] };
}

export interface HistoryInfo {
  vault: Address;
  knownRecipients: number;
  recent: TransferAlertView[];
}

export function renderHistory(info: HistoryInfo, ctx: RenderContext): OutgoingMessage {
  const tr = ctx.lang === 'tr';
  const lines = [
    `📜 ${b(tr ? 'Son transferler' : 'Recent transfers')}`,
    `${b(tr ? 'Kasa:' : 'Vault:')} ${code(shortAddress(info.vault))}`,
    `${b(tr ? 'Tanınan alıcılar:' : 'Known recipients:')} ${escapeHtml(String(info.knownRecipients))}`,
    '',
  ];
  if (info.recent.length === 0) {
    lines.push(escapeHtml(tr ? 'Henüz sonuçlanmış transfer yok.' : 'No completed or cancelled transfers yet.'));
    return { html: lines.join('\n'), buttons: [] };
  }
  for (const view of info.recent.slice(0, 10)) {
    const badge = view.status === 'executed' ? '✅' : '🛑';
    const state =
      view.status === 'executed'
        ? tr ? 'gerçekleşti' : 'executed'
        : tr ? `iptal (${cancellerLabel(view.cancelledBy, ctx.lang)})` : `cancelled (${cancellerLabel(view.cancelledBy, ctx.lang)})`;
    lines.push(
      `${badge} #${escapeHtml(view.requestId)} · ${escapeHtml(formatAmount(view.amount, view.decimals))} ${escapeHtml(view.symbol)} → ${code(shortAddress(view.to))} · ${escapeHtml(`${state} · ${view.score}/100`)}`,
    );
  }
  return { html: lines.join('\n'), buttons: [] };
}

export interface ActiveSecurityAlertSummary {
  team: string;
  id: string;
  severity: AlertSeverity;
  title: string;
  addressCount: number;
  tokenCount: number;
  expiresAt: number;
}

export function renderActiveAlerts(
  alerts: readonly ActiveSecurityAlertSummary[],
  trustedTeams: readonly string[],
  ctx: RenderContext,
): OutgoingMessage {
  const tr = ctx.lang === 'tr';
  const teamsText = trustedTeams.length > 0 ? trustedTeams.join(', ') : tr ? 'yok' : 'none';
  const lines = [
    `🛡️ ${b(tr ? 'Aktif güvenlik uyarıları' : 'Active security alerts')}`,
    `${b(tr ? 'Güvenilen ekipler:' : 'Trusted teams:')} ${escapeHtml(teamsText)}`,
    '',
  ];
  if (alerts.length === 0) {
    lines.push(escapeHtml(tr ? 'Aktif uyarı yok.' : 'No active security alerts.'));
    return { html: lines.join('\n'), buttons: [] };
  }
  for (const alert of alerts.slice(0, 15)) {
    lines.push(
      `${levelEmoji(alert.severity)} ${b(alert.team)} · ${escapeHtml(stripLinks(alert.title))} (${escapeHtml(alert.id)})`,
      `  ${escapeHtml(tr ? `${alert.addressCount} adres, ${alert.tokenCount} token · bitiş:` : `${alert.addressCount} address(es), ${alert.tokenCount} token(s) · ends`)} ${escapeHtml(relative(alert.expiresAt - ctx.now, ctx.lang))}`,
    );
  }
  if (alerts.length > 15) {
    lines.push(escapeHtml(tr ? `…ve ${alerts.length - 15} uyarı daha.` : `…and ${alerts.length - 15} more alert(s).`));
  }
  return { html: lines.join('\n'), buttons: [] };
}

export function renderHelp(lang: Language): OutgoingMessage {
  const html =
    lang === 'tr'
      ? [
          `🛡️ ${b('L1 Guardian')}`,
          escapeHtml('Kasandan çıkan her transferi izler, riskini puanlar ve gerçekleşmeden önce seni uyarır.'),
          escapeHtml('/status — kasa durumu ve bekleyen transferler'),
          escapeHtml('/history — son gerçekleşen ve iptal edilen transferler'),
          escapeHtml('/alerts — aktif güvenlik ekibi uyarıları'),
          escapeHtml('/freeze — kasayı tek işlemle acil dondur (spam / saldırı durdur)'),
          escapeHtml('Bu bot asla seed phrase, özel anahtar veya şifre istemez.'),
        ].join('\n')
      : [
          `🛡️ ${b('L1 Guardian')}`,
          escapeHtml('Watches every transfer leaving your vault, scores its risk and warns you before it executes.'),
          escapeHtml('/status — vault status and pending transfers'),
          escapeHtml('/history — recent executed and cancelled transfers'),
          escapeHtml('/alerts — active verified security team alerts'),
          escapeHtml('/freeze — emergency-freeze the vault in one tx (stops spam / thefts)'),
          escapeHtml('This bot never asks for a seed phrase, private key or password.'),
        ].join('\n');
  return { html, buttons: [] };
}

function formatGuardianTarget(address: Address, lang: Language): string {
  if (isZeroAddress(address)) {
    return escapeHtml(lang === 'tr' ? 'yok (guardian kaldırılacak)' : 'none (remove guardian)');
  }
  return code(shortAddress(address));
}

/** Short texts shown as the answer to a button press (≤ 200 characters). */
export function callbackAnswer(
  key: 'ack' | 'cancelling' | 'manual' | 'final' | 'unknown' | 'not-applicable' | 'failed',
  lang: Language,
): string {
  const tr = lang === 'tr';
  return {
    ack: tr ? 'Not alındı. Gerçekleşene kadar iptal edilebilir.' : 'Noted. It can still be cancelled until it executes.',
    cancelling: tr ? 'İptal işlemi gönderiliyor…' : 'Submitting the cancel transaction…',
    manual: tr ? 'İptali cüzdanından imzalaman gerekiyor; talimat aşağıda.' : 'Sign the cancel from your wallet; instructions below.',
    final: tr ? 'Bu işlem zaten sonuçlanmış.' : 'This is already final.',
    unknown: tr ? 'Bilinmeyen veya eski uyarı.' : 'Unknown or outdated alert.',
    'not-applicable': tr ? 'Bu buton burada geçerli değil.' : 'This button does nothing here.',
    failed: tr ? 'İptal gönderilemedi; ayrıntı mesajda.' : 'The cancel could not be submitted; see the message.',
  }[key];
}

/** Plain-text rendering of a message, for terminals (demo) and logs. */
export function toPlainText(html: string): string {
  return html
    .replace(/<a href="[^"]*">([^<]*)<\/a>/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

/** Used for error details shown to the user: short, single line, no links. */
export function userSafeError(text: string): string {
  return stripLinks(cleanText(text)).slice(0, 160);
}
