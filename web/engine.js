/**
 * Pure deterministic risk engine (mirrors watcher/src/risk/engine.ts) +
 * read-only Starknet JSON-RPC vault reader + EN/TR copy dictionary.
 */

export const VAULT_BALANCE_STRK = 118_500;
export const MEDIAN_STRK = 500;

export const DEFAULT_POINTS = {
  newRecipient: 25,
  recipientAmountJump: 25,
  coldStartLarge: 30,
  amountSpike: 20,
  amountSpikeExtreme: 30,
  balanceShareLarge: 20,
  balanceShareNearlyAll: 30,
  unusualHour: 10,
  velocity: 15,
  flaggedRecipient: 60,
  flaggedToken: 20,
  settingsChange: { delay: 25, guardian: 30, escape: 35 },
};

/** Exact sn_keccak entry-point selectors for DelayedVault (verified via starknet.js). */
export const SELECTORS = {
  get_owner: '0x3ee0bfaf5b124501fef19bbd1312e71f6966d186c42eeb91d1bff729b91d1d4',
  get_guardian: '0x24fd89f2d8a7798e705aa5361f39154ca43e03721c05188285138f16018955d',
  get_delay: '0xacc1ce97fa29c78510fefef5d49a55c9c2bfe3fb4a348b189248202bc2ad48',
  get_request_count: '0x15ca9e9c99b8ea2f315a94874bf3921c7ca46260afb9914ebbd68cafd4aff27',
  get_pending_delay: '0xc26d5b0bec578fff2163f319b1af95714dddf37ab8cdf60ed2c738d04f31a0',
  get_pending_guardian: '0x2f0536015f0e4edd020f9227598bf74c9946892dd87e796cc276e9c837fd1cb',
  get_guardian_escape: '0x192801975a3b46fef9b25d663720a91da54f750950f2842257cb3b925b76d2a',
  get_request: '0x34b4949007e6c24b619b2ed03669719cf906f9baea19d758b0b9932b0244304',
  is_frozen: '0xab2d655d13858cd8534256cbba15d06c93fafcc4cf4f17c7b18fc83dc94228',
  get_pending_unfreeze: '0x8fce39f1148dd94e20155810935497a903b4e33751c99f603b8e3a42126ba9',
};

export function levelForScore(score) {
  if (score >= 75) return 'critical';
  if (score >= 50) return 'high';
  if (score >= 25) return 'medium';
  return 'low';
}

export function isActiveHour(hour, start = 7, end = 23) {
  return hour >= start && hour < end;
}

function balanceSharePoints(percent) {
  if (percent >= 85) return DEFAULT_POINTS.balanceShareNearlyAll;
  if (percent >= 35) return DEFAULT_POINTS.balanceShareLarge;
  return 0;
}

/** Pure risk assessment matching watcher/src/risk/engine.ts. */
export function assessSimulatedTransfer(state) {
  const reasons = [];

  if (state.newRecipient) {
    reasons.push({ code: 'NEW_RECIPIENT', points: DEFAULT_POINTS.newRecipient });
  }

  const ratio = Math.floor((state.amount * 100) / MEDIAN_STRK) / 100;
  if (ratio >= 10) {
    reasons.push({ code: 'AMOUNT_SPIKE', points: DEFAULT_POINTS.amountSpikeExtreme, ratio, median: MEDIAN_STRK });
  } else if (ratio >= 3) {
    reasons.push({ code: 'AMOUNT_SPIKE', points: DEFAULT_POINTS.amountSpike, ratio, median: MEDIAN_STRK });
  }

  const singlePct = Math.floor((state.amount * 10_000) / VAULT_BALANCE_STRK) / 100;
  const singlePts = balanceSharePoints(singlePct);
  if (state.pendingSameToken > 0) {
    const cumPct = Math.floor(((state.amount + state.pendingSameToken) * 10_000) / VAULT_BALANCE_STRK) / 100;
    const cumPts = balanceSharePoints(cumPct);
    if (cumPts > singlePts) {
      reasons.push({ code: 'BALANCE_SHARE', points: cumPts, percent: cumPct, cumulative: true });
    } else if (singlePts > 0) {
      reasons.push({ code: 'BALANCE_SHARE', points: singlePts, percent: singlePct, cumulative: false });
    }
  } else if (singlePts > 0) {
    reasons.push({ code: 'BALANCE_SHARE', points: singlePts, percent: singlePct, cumulative: false });
  }

  if (!isActiveHour(state.hour)) {
    reasons.push({ code: 'UNUSUAL_HOUR', points: DEFAULT_POINTS.unusualHour, hour: state.hour });
  }

  if (state.highVelocity) {
    reasons.push({ code: 'VELOCITY', points: DEFAULT_POINTS.velocity, count: 3, windowMinutes: 60 });
  }

  if (state.flaggedRecipient) {
    reasons.push({ code: 'FLAGGED_RECIPIENT', points: DEFAULT_POINTS.flaggedRecipient, team: 'argus', alertId: 'drainer-42' });
  }

  if (state.flaggedToken) {
    reasons.push({ code: 'FLAGGED_TOKEN', points: DEFAULT_POINTS.flaggedToken, team: 'argus', alertId: 'token-warn-7' });
  }

  if (state.recentSettings !== 'none') {
    reasons.push({
      code: 'RECENT_SETTINGS_CHANGE',
      points: DEFAULT_POINTS.settingsChange[state.recentSettings],
      change: state.recentSettings,
    });
  }

  reasons.sort((a, b) => b.points - a.points);
  const score = Math.min(100, reasons.reduce((sum, r) => sum + r.points, 0));
  return { score, level: levelForScore(score), reasons };
}

export function formatNumber(n) {
  return new Intl.NumberFormat('en-US').format(n);
}

export function normalizeHexAddress(hex) {
  const clean = String(hex).trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(clean)) throw new Error('Invalid 0x Starknet address');
  return `0x${BigInt(clean).toString(16).padStart(64, '0')}`;
}

export function shortAddress(hex) {
  const padded = normalizeHexAddress(hex);
  return `${padded.slice(0, 6)}…${padded.slice(-4)}`;
}

export function formatDuration(seconds, lang) {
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

export function formatUnits(rawBigInt, decimals = 18) {
  const base = 10n ** BigInt(decimals);
  const whole = (rawBigInt / base).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = (rawBigInt % base).toString().padStart(decimals, '0').slice(0, 4).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

/** Direct read-only JSON-RPC call against a Starknet node (no keys, no wallet). */
async function starknetCall(rpcUrl, contractAddress, entryPointSelector, calldata = []) {
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'starknet_call',
      params: {
        request: {
          contract_address: contractAddress,
          entry_point_selector: entryPointSelector,
          calldata,
        },
        block_id: 'latest',
      },
    }),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error(data.error.message || `RPC error ${data.error.code}`);
  if (!Array.isArray(data.result)) throw new Error('Unexpected RPC response');
  return data.result;
}

export async function inspectVaultOnChain(rpcUrl, vaultAddressInput) {
  const url = new URL(rpcUrl);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('RPC URL must start with https:// or http://');
  }
  const vault = normalizeHexAddress(vaultAddressInput);
  const [owner, guardian, delay, count, pendingDelay, pendingGuardian, escape] = await Promise.all([
    starknetCall(rpcUrl, vault, SELECTORS.get_owner),
    starknetCall(rpcUrl, vault, SELECTORS.get_guardian),
    starknetCall(rpcUrl, vault, SELECTORS.get_delay),
    starknetCall(rpcUrl, vault, SELECTORS.get_request_count),
    starknetCall(rpcUrl, vault, SELECTORS.get_pending_delay),
    starknetCall(rpcUrl, vault, SELECTORS.get_pending_guardian),
    starknetCall(rpcUrl, vault, SELECTORS.get_guardian_escape),
  ]);
  const [frozenRaw, unfreezeRaw] = await Promise.all([
    starknetCall(rpcUrl, vault, SELECTORS.is_frozen).catch(() => null),
    starknetCall(rpcUrl, vault, SELECTORS.get_pending_unfreeze).catch(() => null),
  ]);

  const totalRequests = Number(BigInt(count[0]));
  const startId = Math.max(1, totalRequests - 4);
  const requests = [];
  for (let id = totalRequests; id >= startId; id -= 1) {
    const felts = await starknetCall(rpcUrl, vault, SELECTORS.get_request, [`0x${id.toString(16)}`]);
    if (felts.length === 7) {
      const amount = (BigInt(felts[3]) << 128n) + BigInt(felts[2]);
      const statusIdx = Number(BigInt(felts[6]));
      const status = ['none', 'pending', 'executed', 'cancelled'][statusIdx] ?? 'unknown';
      requests.push({
        id,
        token: normalizeHexAddress(felts[0]),
        to: normalizeHexAddress(felts[1]),
        amount,
        requestedAt: Number(BigInt(felts[4])),
        executableAt: Number(BigInt(felts[5])),
        status,
      });
    }
  }

  return {
    simulated: false,
    vault,
    owner: normalizeHexAddress(owner[0]),
    guardian: normalizeHexAddress(guardian[0]),
    delay: Number(BigInt(delay[0])),
    frozen: frozenRaw !== null && frozenRaw.length >= 1 ? BigInt(frozenRaw[0]) !== 0n : false,
    pendingUnfreeze: unfreezeRaw !== null && unfreezeRaw.length >= 1 && BigInt(unfreezeRaw[0]) !== 0n ? Number(BigInt(unfreezeRaw[0])) : null,
    requestCount: totalRequests,
    pendingDelay: Number(BigInt(pendingDelay[1])) === 0 ? null : { value: Number(BigInt(pendingDelay[0])), readyAt: Number(BigInt(pendingDelay[1])) },
    pendingGuardian: Number(BigInt(pendingGuardian[1])) === 0 ? null : { value: normalizeHexAddress(pendingGuardian[0]), readyAt: Number(BigInt(pendingGuardian[1])) },
    guardianEscape: Number(BigInt(escape[1])) === 0 ? null : { value: normalizeHexAddress(escape[0]), readyAt: Number(BigInt(escape[1])) },
    requests,
  };
}

export function sampleVaultSnapshot() {
  const now = Math.floor(Date.now() / 1000);
  const STRK = 10n ** 18n;
  return {
    simulated: true,
    vault: normalizeHexAddress('0x0babe000000000000000000000000000000000000000000000000000000003'),
    owner: normalizeHexAddress('0x0a11ce00000000000000000000000000000000000000000000000000000001'),
    guardian: normalizeHexAddress('0x06a2d1a400000000000000000000000000000000000000000000000000002'),
    delay: 3_600,
    requestCount: 6,
    pendingDelay: { value: 60, readyAt: now + 3_120 },
    pendingGuardian: null,
    guardianEscape: null,
    requests: [
      {
        id: 6,
        token: normalizeHexAddress('0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d'),
        to: normalizeHexAddress('0x0dead00000000000000000000000000000000000000000000000000000cafe'),
        amount: 20_000n * STRK,
        requestedAt: now - 900,
        executableAt: now + 2_700,
        status: 'cancelled',
      },
      {
        id: 5,
        token: normalizeHexAddress('0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d'),
        to: normalizeHexAddress('0x0dead00000000000000000000000000000000000000000000000000000beef'),
        amount: 118_000n * STRK,
        requestedAt: now - 2_400,
        executableAt: now + 1_200,
        status: 'cancelled',
      },
      {
        id: 4,
        token: normalizeHexAddress('0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d'),
        to: normalizeHexAddress('0x0e8c4a6e000000000000000000000000000000000000000000000000000aa'),
        amount: 400n * STRK,
        requestedAt: now - 86_400,
        executableAt: now - 82_800,
        status: 'executed',
      },
    ],
  };
}

export const COPY = {
  en: {
    navSimulator: 'Simulator',
    navInspector: 'Vault Inspector',
    navRules: 'Risk Rules',
    navSecurity: 'Security',
    navQuickStart: 'Quick Start',
    heroEyebrow: 'Starknet L1 Deliberation & Vigilance Infrastructure',
    heroTitle: 'Deliberation is the lock. L1 Guardian is the alarm system.',
    heroLead:
      'A timelocked transfer only protects funds if someone watches the window. L1 Guardian monitors your Starknet vault by public address, scores every request with deterministic rules, alerts you on Telegram, and stops thefts with a cancel-only guardian key.',
    ctaSim: 'Launch Theft Simulator',
    ctaInspect: 'Inspect a Vault',
    metaTests: '163 automated tests',
    metaDeps: '2 runtime deps',
    metaLicense: 'Apache-2.0',
    metaStatus: 'Sepolia Prototype',
    pipeTitle: 'Protect first · Talk second · Explain last',
    pipe1Title: 'Watch by public address',
    pipe1Body: 'Reads DelayedVault events and balances over JSON-RPC. Never touches a seed phrase or spending key.',
    pipe2Title: 'Score with pure rules (0–100)',
    pipe2Body: 'Deterministic checks for recipient history, amount spikes, cumulative split drains, unusual hours, velocity, and signed security alerts.',
    pipe3Title: 'Cancel before talking',
    pipe3Body: 'When auto-cancel is enabled and score crosses threshold, the cancel-only guardian submits cancel(id) before waiting on Telegram.',
    pipe4Title: 'Alert & optional AI summary',
    pipe4Body: 'Sends a Telegram card with one-tap Cancel. Optional Claude summary arrives later as sanitized, non-authoritative display text.',
    prototypeNote: 'Prototype on Starknet Sepolia · Not externally audited · Do not use with mainnet funds.',

    simEyebrow: 'Interactive Theft Simulator',
    simTitle: 'Test the rule engine in your browser',
    simDesc:
      'Runs the exact deterministic risk rules from watcher/src/risk/engine.ts (vault balance 118,500 STRK, median 500 STRK, active hours 07–23). Pick an attack scenario or tune every parameter live.',
    presetRoutine: 'Routine Payment',
    presetDrain: '03:12 Vault Drain',
    presetSplit: 'Split Drain (2 × 49%)',
    presetVigilance: 'Vigilance Drainer Alert',
    presetDelay: 'Settings Attack',
    controlsTitle: 'Transfer & Policy Controls',
    labelAmount: 'Transfer amount',
    labelPending: 'Other pending transfers (same token)',
    hintPending: 'Catches split-transfer structuring drains (e.g. 2 × 49% of vault).',
    labelHour: 'Local request hour (Europe/Istanbul)',
    hintHour: 'Normal active window: 07:00 – 23:00',
    chkNewRecipient: 'Unknown recipient address',
    chkNewRecipientSub: 'No previously executed transfer to this address',
    chkVelocity: 'High request velocity',
    chkVelocitySub: '3 or more transfer requests within 60 minutes',
    chkFlaggedRecipient: 'Vigilance alert: flagged recipient',
    chkFlaggedRecipientSub: 'ed25519-signed alert from trusted team “argus”',
    chkFlaggedToken: 'Vigilance alert: flagged token',
    chkFlaggedTokenSub: 'Token mentioned in an active trusted security alert',
    labelSettings: 'Recent vault settings change (< 72h)',
    optNone: 'None',
    optDelay: 'Delay shortened (+25)',
    optGuardian: 'Guardian change proposed (+30)',
    optEscape: 'Guardian escape triggered (+35)',
    chkAutoCancel: 'Enable Auto-Cancel policy',
    chkAutoCancelSub: 'Rule engine (never AI) cancels automatically at or above threshold',
    labelThreshold: 'Auto-cancel threshold',
    verdictAuto: (score, threshold) => `Auto-cancel fires BEFORE Telegram (score ${score} ≥ ${threshold}).`,
    verdictManual: (score, threshold) => `Alert sent with one-tap Cancel button (score ${score} < threshold ${threshold}).`,
    verdictDisabled: 'Auto-cancel is off by default — alerts owner with one-tap Cancel.',
    verdictSettings: 'Settings proposal alerted — guardian can cancel delay/guardian changes; escape is owner-only.',
    tgBotSub: 'cancel-only guardian · private chat',
    tgReset: 'Reset',
    btnItWasMe: '✅ It was me',
    btnCancel: '🛑 Cancel',
    btnCancelChange: '🛑 Cancel change',
    toastAck: 'Noted. It can still be cancelled until it executes. Never whitelists the recipient.',
    toastCancelled: 'Guardian submitted cancel(id) — funds stayed safely in the vault.',
    toastAutoCancelled: 'Rule engine submitted cancel(id) before the Telegram alert was even sent.',
    toastSettingsCancelled: 'Guardian called cancel_delay_change() — 1-hour delay preserved.',

    inspEyebrow: 'Read-Only On-Chain Tool',
    inspTitle: 'Starknet Sepolia Vault Inspector',
    inspDesc:
      'Queries any deployed DelayedVault directly from your browser over Starknet JSON-RPC. Read-only, zero keys, zero wallet prompts.',
    inspRpcLabel: 'Starknet Sepolia RPC URL',
    inspVaultLabel: 'DelayedVault Address',
    inspBtnInspect: 'Inspect Live Vault',
    inspBtnSample: 'Load Sample Vault',
    inspLoading: 'Querying Starknet RPC…',
    inspSimulatedNote: 'Showing simulated Sepolia vault snapshot (no RPC required). Paste your RPC URL and vault address to inspect live on-chain state.',
    inspLiveNote: 'Live on-chain state read directly from Starknet JSON-RPC.',
    inspOwner: 'Owner',
    inspGuardian: 'Guardian',
    inspDelay: 'Current Delay',
    inspCount: 'Total Requests',
    inspPendingDelayWarn: (val) => `Pending delay change detected → ${val}. Guardian can cancel it before it takes effect.`,
    inspPendingGuardianWarn: (val) => `Pending guardian change detected → ${val}. Guardian can cancel it.`,
    inspEscapeWarn: (val) => `Guardian escape in progress → ${val}. Guardian cannot block this; only the owner can call cancel_guardian_escape.`,
    inspReqId: 'ID',
    inspReqAmount: 'Amount (18 dec)',
    inspReqTo: 'Recipient',
    inspReqStatus: 'Status',
    inspNoReqs: 'No transfer requests found on this vault.',

    rulesEyebrow: 'Transparent Scoring',
    rulesTitle: 'Every point has a deterministic reason',
    rulesDesc: 'Zero black-box models. Scores are capped at 100 and every single point is explained in the alert.',
    thSignal: 'Signal',
    thCondition: 'Trigger Condition',
    thPoints: 'Points',

    secEyebrow: 'Hard Invariants',
    secTitle: 'Five rules that cannot be weakened',
    secDesc: 'Enforced in Cairo contract access control and TypeScript service boundaries, verified by 163 automated tests.',
    inv1Title: 'No seed phrase, no spending key',
    inv1Body: 'Monitoring uses public addresses only. The watcher raises SafetyError and refuses to start if GUARDIAN_ADDRESS equals the vault owner.',
    inv2Title: 'Cancel-only guardian role',
    inv2Body: 'On DelayedVault, the guardian can only call cancel, cancel_delay_change, and cancel_guardian_change. A compromised guardian can never move funds.',
    inv3Title: '7-day escape hatch & clean state',
    inv3Body: 'A rogue guardian can be removed after max(7 days, delay) via trigger_guardian_escape. Applying a normal guardian change also clears any stale escape.',
    inv4Title: 'AI never decides or acts',
    inv4Body: 'Auto-cancel depends solely on the rule engine score. Optional Claude summaries are NFKC-normalized, filtered against links/handles/secret-talk/hex, and displayed as read-only text.',
    inv5Title: 'Burst-safe nonces & secret firewall',
    inv5Body: 'Guardian submissions serialize monotonic nonces with backoff retries. State files are atomic 0600 JSON, and logs redact tokens, keys, and RPC URL credentials.',

    qsEyebrow: 'Run It Yourself',
    qsTitle: 'Quick start & self-hosting',
    qsDesc: 'Try the full end-to-end simulation in seconds, run the Cairo Foundry suite, or self-host the 24/7 watcher with Docker.',
    qsCard1: '1. Zero-Setup Terminal Demo',
    qsCard2: '2. Cairo Contract Suite',
    qsCard3: '3. Self-Host Watcher (Docker)',
    qsCopy: 'Copy',
    qsCopied: 'Copied',
    deployNote:
      'Architecture note: this interactive showcase & read-only Vault Inspector is a static site (Netlify-ready via netlify.toml). The 24/7 watcher service runs in Node.js or Docker so it can maintain a persistent Telegram long-poll connection and local 0600 state.',
    footerLeft: 'L1 Guardian · Open-source security infrastructure for Starknet L1',
  },
  tr: {
    navSimulator: 'Simülatör',
    navInspector: 'Kasa İnceleyici',
    navRules: 'Risk Kuralları',
    navSecurity: 'Güvenlik',
    navQuickStart: 'Hızlı Başlangıç',
    heroEyebrow: 'Starknet L1 Deliberation & Vigilance Altyapısı',
    heroTitle: 'Deliberation kilittir. L1 Guardian alarm sistemidir.',
    heroLead:
      'Gecikmeli bir transfer ancak o süreyi birileri izliyorsa fonları korur. L1 Guardian, Starknet kasanı yalnızca açık adresiyle izler, her isteği şeffaf kurallarla puanlar, Telegram’dan bildirir ve yalnızca iptal yetkili guardian anahtarıyla hırsızlıkları durdurur.',
    ctaSim: 'Hırsızlık Simülatörünü Dene',
    ctaInspect: 'Kasa İncele',
    metaTests: '163 otomatik test',
    metaDeps: '2 çalışma bağımlılığı',
    metaLicense: 'Apache-2.0',
    metaStatus: 'Sepolia Prototip',
    pipeTitle: 'Önce koru · Sonra bildir · En son açıkla',
    pipe1Title: 'Yalnızca açık adresle izle',
    pipe1Body: 'DelayedVault olaylarını ve bakiyeleri JSON-RPC üzerinden okur. Asla seed phrase veya harcama anahtarı istemez.',
    pipe2Title: 'Saf kurallarla puanla (0–100)',
    pipe2Body: 'Alıcı geçmişi, tutar sıçraması, bölünmüş transfer kümülatif oranı, olağandışı saat, hız ve imzalı güvenlik uyarıları.',
    pipe3Title: 'Bildirmeden önce iptal et',
    pipe3Body: 'Otomatik iptal açıksa ve puan eşiği aşarsa, yalnızca iptal yetkili guardian Telegram’ı beklemeden cancel(id) gönderir.',
    pipe4Title: 'Uyar ve isteğe bağlı YZ özeti ekle',
    pipe4Body: 'Tek dokunuşla İptal butonlu Telegram kartı yollar. İsteğe bağlı Claude özeti sonradan temizlenmiş salt-metin olarak eklenir.',
    prototypeNote: 'Starknet Sepolia prototipi · Henüz harici denetimden geçmedi · Mainnet fonlarıyla kullanma.',

    simEyebrow: 'Etkileşimli Hırsızlık Simülatörü',
    simTitle: 'Kural motorunu tarayıcıda test et',
    simDesc:
      'watcher/src/risk/engine.ts içindeki birebir deterministik risk kuralları çalışır (kasa bakiyesi 118.500 STRK, medyan 500 STRK, aktif saatler 07–23). Bir saldırı senaryosu seç veya her parametreyi canlı değiştir.',
    presetRoutine: 'Rutin Ödeme',
    presetDrain: '03:12 Kasa Boşaltma',
    presetSplit: 'Bölünmüş Saldırı (2 × %49)',
    presetVigilance: 'Vigilance Drainer Uyarısı',
    presetDelay: 'Ayar Saldırısı',
    controlsTitle: 'Transfer ve Politika Kontrolleri',
    labelAmount: 'Transfer tutarı',
    labelPending: 'Diğer bekleyen transferler (aynı token)',
    hintPending: 'Bölünmüş boşaltma saldırılarını (örn. 2 × %49) kümülatif yakalar.',
    labelHour: 'Yerel istek saati (Europe/Istanbul)',
    hintHour: 'Normal aktif saat aralığı: 07:00 – 23:00',
    chkNewRecipient: 'Bilinmeyen alıcı adresi',
    chkNewRecipientSub: 'Bu adrese daha önce gerçekleşmiş transfer yok',
    chkVelocity: 'Yüksek istek sıklığı',
    chkVelocitySub: '60 dakika içinde 3 veya daha fazla transfer isteği',
    chkFlaggedRecipient: 'Vigilance uyarısı: işaretli alıcı',
    chkFlaggedRecipientSub: 'Güvenilen “argus” ekibinden ed25519 imzalı uyarı',
    chkFlaggedToken: 'Vigilance uyarısı: işaretli token',
    chkFlaggedTokenSub: 'Aktif ve doğrulanmış bir güvenlik uyarısında geçen token',
    labelSettings: 'Son 72 saatteki kasa ayar değişikliği',
    optNone: 'Yok',
    optDelay: 'Gecikme kısaltma önerisi (+25)',
    optGuardian: 'Guardian değişikliği önerisi (+30)',
    optEscape: 'Guardian escape başlatıldı (+35)',
    chkAutoCancel: 'Otomatik İptal politikasını aç',
    chkAutoCancelSub: 'Kural motoru (asla YZ değil) eşik ve üstünde otomatik iptal eder',
    labelThreshold: 'Otomatik iptal eşiği',
    verdictAuto: (score, threshold) => `Otomatik iptal Telegram’dan ÖNCE tetiklenir (puan ${score} ≥ ${threshold}).`,
    verdictManual: (score, threshold) => `Tek dokunuşla İptal butonlu uyarı gönderilir (puan ${score} < eşik ${threshold}).`,
    verdictDisabled: 'Otomatik iptal varsayılan olarak kapalı — kullanıcıya tek tıkla İptal butonu gönderilir.',
    verdictSettings: 'Ayar değişikliği bildirilir — guardian gecikme/guardian önerisini iptal edebilir; escape yalnızca sahip yetkisindedir.',
    tgBotSub: 'yalnızca iptal yetkili guardian · özel sohbet',
    tgReset: 'Sıfırla',
    btnItWasMe: '✅ Bendim',
    btnCancel: '🛑 İptal et',
    btnCancelChange: '🛑 Değişikliği iptal et',
    toastAck: 'Not alındı. Gerçekleşene kadar iptal edilebilir. Alıcıyı asla beyaz listeye eklemez.',
    toastCancelled: 'Guardian cancel(id) gönderdi — fonlar güvenle kasada kaldı.',
    toastAutoCancelled: 'Kural motoru daha Telegram mesajı gitmeden cancel(id) işlemini gönderdi.',
    toastSettingsCancelled: 'Guardian cancel_delay_change() çağırdı — 1 saatlik gecikme korundu.',

    inspEyebrow: 'Salt-Okunur Zincir Aracı',
    inspTitle: 'Starknet Sepolia Kasa İnceleyici',
    inspDesc:
      'Dağıtılmış herhangi bir DelayedVault kontratını doğrudan tarayıcıdan Starknet JSON-RPC ile okur. Salt-okunur, anahtarsız ve cüzdan bağlantısı gerektirmez.',
    inspRpcLabel: 'Starknet Sepolia RPC URL',
    inspVaultLabel: 'DelayedVault Adresi',
    inspBtnInspect: 'Canlı Kasayı İncele',
    inspBtnSample: 'Örnek Kasa Yükle',
    inspLoading: 'Starknet RPC sorgulanıyor…',
    inspSimulatedNote: 'Örnek Sepolia kasası gösteriliyor (RPC gerekmez). Gerçek kontratı sorgulamak için RPC URL ve kasa adresini gir.',
    inspLiveNote: 'Canlı zincir verisi doğrudan Starknet JSON-RPC üzerinden okundu.',
    inspOwner: 'Sahip (Owner)',
    inspGuardian: 'Guardian',
    inspDelay: 'Mevcut Gecikme',
    inspCount: 'Toplam İstek',
    inspPendingDelayWarn: (val) => `Bekleyen gecikme değişikliği var → ${val}. Guardian yürürlüğe girmeden iptal edebilir.`,
    inspPendingGuardianWarn: (val) => `Bekleyen guardian değişikliği var → ${val}. Guardian bunu iptal edebilir.`,
    inspEscapeWarn: (val) => `Aktif guardian escape süreci → ${val}. Guardian bunu durduramaz; yalnızca sahip cancel_guardian_escape çağırabilir.`,
    inspReqId: 'ID',
    inspReqAmount: 'Tutar (18 ond.)',
    inspReqTo: 'Alıcı',
    inspReqStatus: 'Durum',
    inspNoReqs: 'Bu kasada henüz transfer isteği bulunmuyor.',

    rulesEyebrow: 'Şeffaf Puanlama',
    rulesTitle: 'Her puanın deterministik bir nedeni var',
    rulesDesc: 'Kara kutu model yok. Puan en fazla 100 olur ve her tekil puan uyarı mesajında gerekçesiyle gösterilir.',
    thSignal: 'Sinyal',
    thCondition: 'Tetiklenme Koşulu',
    thPoints: 'Puan',

    secEyebrow: 'Değişmez Kurallar',
    secTitle: 'Ayarla zayıflatılamayan 5 güvenlik ilkesi',
    secDesc: 'Cairo kontrat erişim kontrolü ve TypeScript servis sınırlarıyla zorunlu kılınır; 163 otomatik testle doğrulanır.',
    inv1Title: 'Seed phrase yok, harcama anahtarı yok',
    inv1Body: 'İzleme yalnızca açık adresle yapılır. GUARDIAN_ADDRESS kasa sahibine eşitse izleyici SafetyError ile başlamayı reddeder.',
    inv2Title: 'Yalnızca iptal yetkili guardian',
    inv2Body: 'DelayedVault üzerinde guardian yalnızca cancel, cancel_delay_change ve cancel_guardian_change çağırabilir. Anahtarı çalınsa bile fon taşıyamaz.',
    inv3Title: '7 günlük kaçış kapısı ve temiz durum',
    inv3Body: 'Kötü niyetli bir guardian max(7 gün, gecikme) sonunda trigger_guardian_escape ile çıkarılır. Normal apply_guardian da eski escape kaydını temizler.',
    inv4Title: 'YZ asla karar vermez veya işlem yapmaz',
    inv4Body: 'Otomatik iptal yalnızca kural motoru puanına dayanır. İsteğe bağlı Claude özeti NFKC normalizasyonu ve link/sır filtresinden geçer.',
    inv5Title: 'Çakışmasız nonce ve sır güvenlik duvarı',
    inv5Body: 'Guardian işlemleri monotonik nonce kuyruğu ve backoff tekrar denemesiyle çalışır. State dosyası atomik 0600, loglar tüm sırları maskeler.',

    qsEyebrow: 'Kendin Çalıştır',
    qsTitle: 'Hızlı başlangıç ve self-hosting',
    qsDesc: 'Saniyeler içinde terminal demosunu izle, Cairo Foundry testlerini çalıştır veya 7/24 izleyiciyi Docker ile ayağa kaldır.',
    qsCard1: '1. Kurulumsuz Terminal Demosu',
    qsCard2: '2. Cairo Kontrat Testleri',
    qsCard3: '3. İzleyiciyi Docker ile Çalıştır',
    qsCopy: 'Kopyala',
    qsCopied: 'Kopyalandı',
    deployNote:
      'Mimari not: Bu etkileşimli vitrin ve salt-okunur Kasa İnceleyici statiktir (netlify.toml ile Netlify’a tek tıkla dağıtılır). 7/24 çalışan izleyici servisi ise kalıcı Telegram long-poll ve yerel 0600 state dosyası nedeniyle Node.js veya Docker üzerinde çalışır.',
    footerLeft: 'L1 Guardian · Starknet L1 için açık kaynaklı güvenlik altyapısı',
  },
};

export const RISK_TABLE_ROWS = [
  { en: ['Flagged recipient', 'Recipient matches a verified, unexpired Vigilance security alert'], tr: ['İşaretli alıcı', 'Alıcı doğrulanmış, süresi dolmamış bir Vigilance uyarısıyla eşleşiyor'], pts: '+60' },
  { en: ['Recent settings change', 'Escape (+35), guardian change (+30), or delay decrease (+25) within 72h'], tr: ['Yakın ayar değişikliği', 'Son 72 saatte escape (+35), guardian (+30) veya gecikme kısaltma (+25)'], pts: '+25–35' },
  { en: ['Extreme amount spike', 'Amount ≥ 10× median of past executed transfers (≥ 3 samples)'], tr: ['Aşırı tutar sıçraması', 'Tutar, geçmiş gerçekleşen transfer medyanının ≥ 10 katı (≥ 3 örnek)'], pts: '+30' },
  { en: ['Nearly all balance (single or split)', 'Single transfer or cumulative pending transfers ≥ 90% of vault balance'], tr: ['Neredeyse tüm bakiye (tekil veya bölünmüş)', 'Tekil veya bekleyenlerle kümülatif toplam kasa bakiyesinin ≥ %90’ı'], pts: '+30' },
  { en: ['New recipient', 'Recipient has never received a previously executed transfer'], tr: ['Yeni alıcı', 'Bu alıcıya daha önce hiç gerçekleşmiş transfer yapılmamış'], pts: '+25' },
  { en: ['Amount spike', 'Amount ≥ 3× median of past executed transfers'], tr: ['Tutar sıçraması', 'Tutar, geçmiş gerçekleşen transfer medyanının ≥ 3 katı'], pts: '+20' },
  { en: ['Flagged token', 'Token appears in a verified Vigilance security alert'], tr: ['İşaretli token', 'Token doğrulanmış bir Vigilance güvenlik uyarısında geçiyor'], pts: '+20' },
  { en: ['Large balance share (single or split)', 'Single transfer or cumulative pending transfers ≥ 50% of vault balance'], tr: ['Büyük bakiye payı (tekil veya bölünmüş)', 'Tekil veya bekleyenlerle kümülatif toplam kasa bakiyesinin ≥ %50’si'], pts: '+15' },
  { en: ['High velocity', '3+ transfer requests within 60 minutes'], tr: ['Yüksek istek hızı', '60 dakika içinde 3+ transfer isteği'], pts: '+15' },
  { en: ['Unusual local hour', 'Requested outside ACTIVE_HOURS (default 07–23) in USER_TZ'], tr: ['Olağandışı yerel saat', 'USER_TZ içinde ACTIVE_HOURS (varsayılan 07–23) dışında istek'], pts: '+10' },
];
