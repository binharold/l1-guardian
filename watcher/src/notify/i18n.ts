/**
 * User-facing strings (English and Turkish). Pure functions; every dynamic value is passed in
 * already sanitized by the caller and is HTML-escaped by the formatter, not here.
 */
import type { AlertSeverity, RiskLevel, RiskReason } from '../risk/engine.js';
import type { Language, SettingsChangeKind } from '../types.js';

export interface ReasonContext {
  symbol: string;
  /** Formats a raw token amount for display. */
  formatAmount: (amount: bigint) => string;
}

const LEVEL: Record<Language, Record<RiskLevel, string>> = {
  en: { low: 'low', medium: 'medium', high: 'high', critical: 'critical' },
  tr: { low: 'düşük', medium: 'orta', high: 'yüksek', critical: 'kritik' },
};

export function levelLabel(level: RiskLevel | AlertSeverity, lang: Language): string {
  return LEVEL[lang][level];
}

export function levelEmoji(level: RiskLevel | AlertSeverity): string {
  return { low: '🟢', medium: '🟡', high: '🟠', critical: '🔴' }[level];
}

export function formatDuration(seconds: number, lang: Language): string {
  const s = Math.max(0, Math.round(seconds));
  const days = Math.floor(s / 86_400);
  const hours = Math.floor((s % 86_400) / 3_600);
  const minutes = Math.floor((s % 3_600) / 60);
  const u = lang === 'tr' ? { d: 'gün', h: 'sa', m: 'dk', s: 'sn' } : { d: 'd', h: 'h', m: 'min', s: 's' };
  if (days > 0) return `${days} ${u.d} ${hours} ${u.h}`;
  if (hours > 0) return `${hours} ${u.h} ${minutes} ${u.m}`;
  if (minutes > 0) return `${minutes} ${u.m}`;
  return `${s} ${u.s}`;
}

/** Local date and time of a unix timestamp, e.g. "2026-12-03 03:12". */
export function formatDateTime(unixSeconds: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(unixSeconds * 1_000));
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

/** Local wall-clock time of a unix timestamp, e.g. "03:12". */
export function formatClock(unixSeconds: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .format(new Date(unixSeconds * 1_000));
}

export function reasonText(reason: RiskReason, ctx: ReasonContext, lang: Language): string {
  const tr = lang === 'tr';
  switch (reason.code) {
    case 'NEW_RECIPIENT':
      return tr
        ? 'Bu alıcıya daha önce hiç transfer yapılmamış.'
        : 'No transfer has ever been made to this recipient.';
    case 'RECIPIENT_AMOUNT_JUMP': {
      const prev = `${ctx.formatAmount(reason.previousMax)} ${ctx.symbol}`;
      return tr
        ? `Bu alıcıya daha önce gönderilen en yüksek tutarın ${reason.ratio} katı (önceki en yüksek ${prev}).`
        : `Amount is ${reason.ratio}× the largest previous transfer to this recipient (prior max ${prev}).`;
    }
    case 'COLD_START_LARGE':
      return tr
        ? `Yeni kasa koruması: yeterli geçmiş yokken kasadaki ${ctx.symbol} bakiyesinin %${reason.percent} kadarını taşıyor.`
        : `New-vault guard: moves ${reason.percent}% of the vault's ${ctx.symbol} balance before baseline history exists.`;
    case 'AMOUNT_SPIKE': {
      const median = `${ctx.formatAmount(reason.median)} ${ctx.symbol}`;
      return tr
        ? `Tutar, alışık olunan miktarın ${reason.ratio} katı (medyan ${median}).`
        : `Amount is ${reason.ratio}× the usual (median ${median}).`;
    }
    case 'BALANCE_SHARE':
      if (reason.window24h) {
        return tr
          ? `Son 24 saatteki çıkışlarla birlikte kasadaki ${ctx.symbol} bakiyesinin %${reason.percent} kadarını taşıyor.`
          : `Combined with 24h outflows, moves ${reason.percent}% of the vault's ${ctx.symbol} balance.`;
      }
      if (reason.cumulative) {
        return tr
          ? `Bekleyen diğer transferlerle birlikte kasadaki ${ctx.symbol} bakiyesinin %${reason.percent} kadarını taşıyor.`
          : `Combined with other pending transfers, moves ${reason.percent}% of the vault's ${ctx.symbol} balance.`;
      }
      return tr
        ? `Kasadaki ${ctx.symbol} bakiyesinin %${reason.percent} kadarını taşıyor.`
        : `Moves ${reason.percent}% of the vault's ${ctx.symbol} balance.`;
    case 'UNUSUAL_HOUR': {
      const hh = String(reason.hour).padStart(2, '0');
      return tr
        ? `İstek senin saatinle ${hh}:00 civarında (${reason.timeZone}) geldi; olağan saatlerinin dışında.`
        : `Requested around ${hh}:00 your time (${reason.timeZone}), outside your usual hours.`;
    }
    case 'VELOCITY':
      return tr
        ? `${reason.windowMinutes} dakika içinde ${reason.count} transfer isteği.`
        : `${reason.count} transfer requests within ${reason.windowMinutes} minutes.`;
    case 'FLAGGED_RECIPIENT':
      return tr
        ? `Alıcı, “${reason.team}” güvenlik ekibince işaretlenmiş (uyarı ${reason.alertId}, önem: ${levelLabel(reason.severity, lang)}).`
        : `Recipient is flagged by security team “${reason.team}” (alert ${reason.alertId}, ${reason.severity}).`;
    case 'FLAGGED_TOKEN':
      return tr
        ? `Bu token, “${reason.team}” ekibinin bir uyarısında geçiyor (${reason.alertId}, önem: ${levelLabel(reason.severity, lang)}).`
        : `This token appears in an alert from “${reason.team}” (${reason.alertId}, ${reason.severity}).`;
    case 'RECENT_SETTINGS_CHANGE': {
      const when = reason.hoursAgo === 0
        ? (tr ? 'bir saatten kısa süre önce' : 'less than an hour ago')
        : (tr ? `${reason.hoursAgo} saat önce` : `${reason.hoursAgo} h ago`);
      return tr ? `${capitalize(when)} ${SETTINGS_TR[reason.change]}.` : `${SETTINGS_EN[reason.change]} ${when}.`;
    }
  }
}

const SETTINGS_EN: Record<SettingsChangeKind, string> = {
  delay: 'A delay change was proposed',
  guardian: 'A guardian change was proposed',
  escape: 'A guardian escape was started',
};

const SETTINGS_TR: Record<SettingsChangeKind, string> = {
  delay: 'gecikme süresini değiştirme önerisi yapıldı',
  guardian: 'guardian değişikliği önerildi',
  escape: "guardian'ı devreden çıkarma (escape) süreci başlatıldı",
};

/** The deterministic summary paragraph, also used when no language model is available. */
export function templateSummary(
  level: RiskLevel,
  secondsLeft: number,
  autoCancelled: boolean,
  lang: Language,
): string {
  const tr = lang === 'tr';
  if (autoCancelled) {
    return tr
      ? 'Kural motoru bu transferi otomatik olarak iptal etti; fonlar kasada. Transferi sen istediysen yeniden isteyebilirsin.'
      : 'The rule engine cancelled this transfer automatically; the funds are still in the vault. If you requested it, you can request it again.';
  }
  const time = formatDuration(secondsLeft, lang);
  const lead = {
    critical: tr
      ? 'Bu bir hırsızlık girişimine benziyor. Bu transferi sen istemediysen hemen iptal et.'
      : 'This looks like a theft attempt. If you did not request this transfer, cancel it now.',
    high: tr
      ? 'Bu transfer şüpheli görünüyor. Sen istemediysen hemen iptal et.'
      : 'This transfer looks suspicious. If you did not request it, cancel it now.',
    medium: tr
      ? 'Bu transferde olağandışı bir şey var. Ayrıntıları kontrol et; sen değilsen iptal et.'
      : 'Something about this transfer is unusual. Check the details; if it was not you, cancel it.',
    low: tr
      ? 'Olağandışı bir şey görünmüyor, ama her giden transfer bildirilir. Sen değilsen iptal et.'
      : 'Nothing looks unusual, but every outgoing transfer is reported. If it was not you, cancel it.',
  }[level];
  return tr
    ? `${lead} Transfer ${time} sonra gerçekleştirilebilir hâle gelecek.`
    : `${lead} It becomes executable in ${time}.`;
}

export const UI = {
  en: {
    transfer: 'Transfer',
    risk: 'risk',
    vault: 'Vault',
    amount: 'Amount',
    to: 'To',
    token: 'Token',
    executableIn: 'Executable in',
    executableNow: 'Executable now',
    score: 'Risk score',
    why: 'Why',
    nothingUnusual: 'No risk signals.',
    aiSummary: 'AI summary',
    summary: 'Summary',
    itWasMe: '✅ It was me',
    cancel: '🛑 Cancel',
    cancelChange: '🛑 Cancel change',
    autoCancelled: '🛑 Auto-cancelled by the rule engine',
    autoCancelFailed: '⚠️ Auto-cancel failed — cancel manually',
    statusCancelled: '🛑 CANCELLED',
    statusExecuted: '✅ EXECUTED',
    statusAcknowledged: '✅ You confirmed this was you',
    statusCancelSubmitted: '⏳ Cancel submitted',
    by: 'by',
    guardianWord: 'guardian',
    ownerWord: 'owner',
  },
  tr: {
    transfer: 'Transfer',
    risk: 'risk',
    vault: 'Kasa',
    amount: 'Tutar',
    to: 'Alıcı',
    token: 'Token',
    executableIn: 'Gerçekleşmesine kalan',
    executableNow: 'Şu an gerçekleştirilebilir',
    score: 'Risk puanı',
    why: 'Neden',
    nothingUnusual: 'Risk sinyali yok.',
    aiSummary: 'YZ özeti',
    summary: 'Özet',
    itWasMe: '✅ Bendim',
    cancel: '🛑 İptal et',
    cancelChange: '🛑 Değişikliği iptal et',
    autoCancelled: '🛑 Kural motoru tarafından otomatik iptal edildi',
    autoCancelFailed: '⚠️ Otomatik iptal başarısız — elle iptal et',
    statusCancelled: '🛑 İPTAL EDİLDİ',
    statusExecuted: '✅ GERÇEKLEŞTİ',
    statusAcknowledged: '✅ Bunun sen olduğunu onayladın',
    statusCancelSubmitted: '⏳ İptal gönderildi',
    by: 'iptal eden:',
    guardianWord: 'guardian',
    ownerWord: 'sahip (owner)',
  },
} as const;

function capitalize(text: string): string {
  return text.charAt(0).toLocaleUpperCase('tr') + text.slice(1);
}
