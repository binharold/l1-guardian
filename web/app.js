import {
  assessSimulatedTransfer,
  COPY,
  formatDuration,
  formatNumber,
  formatUnits,
  inspectVaultOnChain,
  RISK_TABLE_ROWS,
  sampleVaultSnapshot,
  shortAddress,
} from './engine.js';

const PRESETS = {
  routine: {
    mode: 'transfer',
    amount: 400,
    pendingSameToken: 0,
    hour: 14,
    newRecipient: false,
    highVelocity: false,
    flaggedRecipient: false,
    flaggedToken: false,
    recentSettings: 'none',
    autoCancel: false,
    threshold: 75,
    to: '0x0000e8c4a6e000000000000000000000000000000000000000000000000000aa',
  },
  drain: {
    mode: 'transfer',
    amount: 118_000,
    pendingSameToken: 0,
    hour: 3,
    newRecipient: true,
    highVelocity: false,
    flaggedRecipient: false,
    flaggedToken: false,
    recentSettings: 'none',
    autoCancel: false,
    threshold: 75,
    to: '0x000dead00000000000000000000000000000000000000000000000000000beef',
  },
  split: {
    mode: 'transfer',
    amount: 58_000,
    pendingSameToken: 58_000,
    hour: 14,
    newRecipient: true,
    highVelocity: false,
    flaggedRecipient: false,
    flaggedToken: false,
    recentSettings: 'none',
    autoCancel: true,
    threshold: 75,
    to: '0x000dead00000000000000000000000000000000000000000000000000000cafe',
  },
  vigilance: {
    mode: 'transfer',
    amount: 400,
    pendingSameToken: 0,
    hour: 15,
    newRecipient: true,
    highVelocity: false,
    flaggedRecipient: true,
    flaggedToken: false,
    recentSettings: 'none',
    autoCancel: true,
    threshold: 75,
    to: '0x000dead00000000000000000000000000000000000000000000000000000beef',
  },
  delay: {
    mode: 'settings',
    amount: 400,
    pendingSameToken: 0,
    hour: 4,
    newRecipient: false,
    highVelocity: false,
    flaggedRecipient: false,
    flaggedToken: false,
    recentSettings: 'delay',
    autoCancel: false,
    threshold: 75,
    to: '0x000dead00000000000000000000000000000000000000000000000000000beef',
  },
};

const appState = {
  lang: navigator.language?.toLowerCase().startsWith('tr') ? 'tr' : 'en',
  preset: 'drain',
  sim: { ...PRESETS.drain },
  interaction: { acknowledged: false, cancelled: false, toast: '' },
  inspectorData: null,
};

const $ = (id) => document.getElementById(id);

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function levelEmoji(level) {
  return { low: '🟢', medium: '🟡', high: '🟠', critical: '🔴' }[level];
}

function levelLabel(level, lang) {
  return {
    en: { low: 'low', medium: 'medium', high: 'high', critical: 'critical' },
    tr: { low: 'düşük', medium: 'orta', high: 'yüksek', critical: 'kritik' },
  }[lang][level];
}

function reasonLine(reason, lang) {
  const tr = lang === 'tr';
  switch (reason.code) {
    case 'NEW_RECIPIENT':
      return tr
        ? 'Bu alıcıya daha önce hiç transfer yapılmamış.'
        : 'No transfer has ever been made to this recipient.';
    case 'AMOUNT_SPIKE':
      return tr
        ? `Tutar, alışık olunan miktarın ${reason.ratio} katı (medyan ${formatNumber(reason.median)} STRK).`
        : `Amount is ${reason.ratio}× the usual (median ${formatNumber(reason.median)} STRK).`;
    case 'BALANCE_SHARE':
      if (reason.cumulative) {
        return tr
          ? `Bekleyen diğer transferlerle birlikte kasadaki STRK bakiyesinin %${reason.percent} kadarını taşıyor.`
          : `Combined with other pending transfers, moves ${reason.percent}% of the vault's STRK balance.`;
      }
      return tr
        ? `Kasadaki STRK bakiyesinin %${reason.percent} kadarını taşıyor.`
        : `Moves ${reason.percent}% of the vault's STRK balance.`;
    case 'UNUSUAL_HOUR': {
      const hh = String(reason.hour).padStart(2, '0');
      return tr
        ? `İstek senin saatinle ${hh}:00 civarında (Europe/Istanbul) geldi; olağan saatlerinin dışında.`
        : `Requested around ${hh}:00 your time (Europe/Istanbul), outside your usual hours.`;
    }
    case 'VELOCITY':
      return tr
        ? `${reason.windowMinutes} dakika içinde ${reason.count} transfer isteği.`
        : `${reason.count} transfer requests within ${reason.windowMinutes} minutes.`;
    case 'FLAGGED_RECIPIENT':
      return tr
        ? `Alıcı, “${reason.team}” güvenlik ekibince işaretlenmiş (uyarı ${reason.alertId}, önem: kritik).`
        : `Recipient is flagged by security team “${reason.team}” (alert ${reason.alertId}, critical).`;
    case 'FLAGGED_TOKEN':
      return tr
        ? `Bu token, “${reason.team}” ekibinin bir uyarısında geçiyor (${reason.alertId}).`
        : `This token appears in an alert from “${reason.team}” (${reason.alertId}).`;
    case 'RECENT_SETTINGS_CHANGE': {
      const map = tr
        ? {
            delay: 'Bir saatten kısa süre önce gecikme süresini değiştirme önerisi yapıldı.',
            guardian: 'Bir saatten kısa süre önce guardian değişikliği önerildi.',
            escape: "Bir saatten kısa süre önce guardian'ı devreden çıkarma (escape) süreci başlatıldı.",
          }
        : {
            delay: 'A delay change was proposed less than an hour ago.',
            guardian: 'A guardian change was proposed less than an hour ago.',
            escape: 'A guardian escape was started less than an hour ago.',
          };
      return map[reason.change];
    }
  }
  return '';
}

function templateSummary(level, autoCancelled, lang) {
  const tr = lang === 'tr';
  if (autoCancelled) {
    return tr
      ? 'Kural motoru bu transferi otomatik olarak iptal etti; fonlar kasada. Transferi sen istediysen yeniden isteyebilirsin.'
      : 'The rule engine cancelled this transfer automatically; the funds are still in the vault. If you requested it, you can request it again.';
  }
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
    ? `${lead} Transfer 1 sa 0 dk sonra gerçekleştirilebilir hâle gelecek.`
    : `${lead} It becomes executable in 1 h 0 min.`;
}

function applyCopy() {
  const t = COPY[appState.lang];
  document.documentElement.lang = appState.lang;
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const key = el.getAttribute('data-i18n');
    if (key && typeof t[key] === 'string') el.textContent = t[key];
  });
  document.querySelectorAll('.lang-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.lang === appState.lang);
  });
  renderRiskTable();
  renderSimulator();
  if (appState.inspectorData) renderInspectorResult(appState.inspectorData);
}

function syncControlsFromState() {
  const s = appState.sim;
  $('sim-amount').value = String(s.amount);
  $('sim-pending').value = String(s.pendingSameToken);
  $('sim-hour').value = String(s.hour);
  $('sim-new-recipient').checked = s.newRecipient;
  $('sim-velocity').checked = s.highVelocity;
  $('sim-flagged-recipient').checked = s.flaggedRecipient;
  $('sim-flagged-token').checked = s.flaggedToken;
  $('sim-settings').value = s.recentSettings;
  $('sim-autocancel').checked = s.autoCancel;
  $('sim-threshold').value = String(s.threshold);

  document.querySelectorAll('.preset-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.preset === appState.preset);
  });
}

function renderSimulator() {
  const t = COPY[appState.lang];
  const tr = appState.lang === 'tr';
  const s = appState.sim;

  $('val-amount').textContent = `${formatNumber(s.amount)} STRK`;
  $('val-pending').textContent = `${formatNumber(s.pendingSameToken)} STRK`;
  $('val-hour').textContent = `${String(s.hour).padStart(2, '0')}:12`;
  $('val-threshold').textContent = `${s.threshold}/100`;

  const thresholdMarker = $('meter-threshold');
  thresholdMarker.style.left = `${s.threshold}%`;
  thresholdMarker.classList.toggle('hidden', !s.autoCancel || s.mode === 'settings');

  const bubble = $('tg-bubble');
  const buttonsEl = $('tg-buttons');
  const toastEl = $('tg-toast');
  const scoreEl = $('score-number');
  const levelEl = $('level-tag');
  const meterFill = $('meter-fill');
  const verdictEl = $('policy-verdict');

  if (s.mode === 'settings') {
    scoreEl.innerHTML = `🚨 <span class="score-denom">${tr ? 'Ayar' : 'Settings'}</span>`;
    levelEl.className = 'level-tag level-critical';
    levelEl.textContent = tr ? 'KORUMA SALDIRISI' : 'SETTINGS ATTACK';
    meterFill.style.width = '100%';
    meterFill.style.backgroundColor = 'var(--critical)';
    verdictEl.textContent = t.verdictSettings;

    const cancelled = appState.interaction.cancelled;
    bubble.innerHTML = [
      `<div class="tg-head">🚨 ${escapeHtml(tr ? 'Gecikme süresi değişikliği önerildi' : 'Delay change proposed')}</div>`,
      `<div class="tg-kv"><strong>${tr ? 'Kasa:' : 'Vault:'}</strong> <code>0x000b…0003</code></div>`,
      `<div class="tg-kv"><strong>${tr ? 'Gecikme:' : 'Delay:'}</strong> ${tr ? '1 sa 0 dk → 1 dk' : '1 h 0 min → 1 min'}</div>`,
      `<div>${escapeHtml(tr ? 'Daha kısa gecikme, bir hırsızlığı durdurmak için daha az zaman demek.' : 'A shorter delay means less time to stop a theft.')}</div>`,
      cancelled
        ? `<div class="tg-status"><strong>${tr ? '🛑 İPTAL EDİLDİ' : '🛑 CANCELLED'}</strong> — ${tr ? 'iptal eden: guardian · <code>0x9f1e…a402</code>' : 'by guardian · <code>0x9f1e…a402</code>'}</div>`
        : `<div class="tg-kv"><strong>${tr ? 'Yürürlüğe girer:' : 'Takes effect:'}</strong> 05:05 (Europe/Istanbul) · ${tr ? '1 sa 0 dk sonra' : 'in 1 h 0 min'}</div><div class="tg-section-label">${escapeHtml(tr ? 'Bu değişikliği sen önermediysen sahip anahtarın ele geçirilmiş olabilir: değişikliği iptal et.' : 'If you did not propose this, your owner key may be compromised: cancel the change.')}</div>`,
    ].join('\n');

    buttonsEl.innerHTML = cancelled
      ? ''
      : `<button type="button" class="tg-btn" id="tg-btn-cancel">${escapeHtml(t.btnCancelChange)}</button>`;
    toastEl.textContent = appState.interaction.toast;
    bindTelegramButtons(false);
    return;
  }

  const assessment = assessSimulatedTransfer(s);
  const autoTriggered = s.autoCancel && assessment.score >= s.threshold;
  const cancelled = autoTriggered || appState.interaction.cancelled;
  const acked = !cancelled && appState.interaction.acknowledged;

  scoreEl.innerHTML = `${assessment.score}<span class="score-denom">/100</span>`;
  levelEl.className = `level-tag level-${assessment.level}`;
  levelEl.textContent = `${levelEmoji(assessment.level)} ${levelLabel(assessment.level, appState.lang)}`;

  const colorMap = {
    low: 'var(--low)',
    medium: 'var(--medium)',
    high: 'var(--high)',
    critical: 'var(--critical)',
  };
  meterFill.style.width = `${Math.max(4, assessment.score)}%`;
  meterFill.style.backgroundColor = colorMap[assessment.level];

  if (!s.autoCancel) {
    verdictEl.textContent = t.verdictDisabled;
  } else if (autoTriggered) {
    verdictEl.textContent = t.verdictAuto(assessment.score, s.threshold);
  } else {
    verdictEl.textContent = t.verdictManual(assessment.score, s.threshold);
  }

  const execHour = `${String((s.hour + 1) % 24).padStart(2, '0')}:12`;
  const reasonItems =
    assessment.reasons.length === 0
      ? `<div>${escapeHtml(tr ? 'Risk sinyali yok.' : 'No risk signals.')}</div>`
      : `<ul class="tg-reasons">${assessment.reasons
          .map((r) => `<li>+${r.points} ${escapeHtml(reasonLine(r, appState.lang))}</li>`)
          .join('')}</ul>`;

  let statusHtml = '';
  if (autoTriggered) {
    statusHtml = `<div class="tg-status">${escapeHtml(
      tr
        ? `🛑 Kural motoru otomatik iptal etti (puan ${assessment.score} ≥ eşik ${s.threshold}).`
        : `🛑 Auto-cancelled by the rule engine (score ${assessment.score} ≥ threshold ${s.threshold}).`,
    )}<br/><strong>${tr ? '🛑 İPTAL EDİLDİ' : '🛑 CANCELLED'}</strong> — ${tr ? 'iptal eden: guardian' : 'by guardian'} · <code>0x4c21…89ef</code><br/>${escapeHtml(
      tr ? 'Fonlar kasada kaldı.' : 'The funds stayed in the vault.',
    )}</div>`;
  } else if (cancelled) {
    statusHtml = `<div class="tg-status"><strong>${tr ? '🛑 İPTAL EDİLDİ' : '🛑 CANCELLED'}</strong> — ${tr ? 'iptal eden: guardian' : 'by guardian'} · <code>0x7b09…31aa</code><br/>${escapeHtml(
      tr ? 'Fonlar kasada kaldı.' : 'The funds stayed in the vault.',
    )}</div>`;
  } else if (acked) {
    statusHtml = `<div class="tg-status">${escapeHtml(tr ? '✅ Bunun sen olduğunu onayladın' : '✅ You confirmed this was you')}</div>`;
  }

  bubble.innerHTML = [
    `<div class="tg-head">${levelEmoji(assessment.level)} ${escapeHtml(
      `${tr ? 'Transfer' : 'Transfer'} #5 · ${levelLabel(assessment.level, appState.lang)} risk (${assessment.score}/100)`,
    )}</div>`,
    `<div class="tg-kv"><strong>${tr ? 'Tutar:' : 'Amount:'}</strong> ${escapeHtml(formatNumber(s.amount))} STRK <code>0x0471…938d</code></div>`,
    `<div class="tg-kv"><strong>${tr ? 'Alıcı:' : 'To:'}</strong> <code>${escapeHtml(s.to)}</code></div>`,
    `<div class="tg-kv"><strong>${tr ? 'Kasa:' : 'Vault:'}</strong> <code>0x000b…0003</code></div>`,
    cancelled
      ? ''
      : `<div class="tg-kv"><strong>${tr ? 'Gerçekleşebilir:' : 'Executable:'}</strong> ${execHour} (Europe/Istanbul) · ${tr ? '1 sa 0 dk sonra' : 'in 1 h 0 min'}</div>`,
    `<div class="tg-section-label">${tr ? 'Özet' : 'Summary'}</div>`,
    `<div>${escapeHtml(templateSummary(assessment.level, autoTriggered, appState.lang))}</div>`,
    `<div class="tg-section-label">${tr ? 'Neden' : 'Why'}</div>`,
    reasonItems,
    statusHtml,
  ]
    .filter(Boolean)
    .join('\n');

  if (cancelled) {
    buttonsEl.innerHTML = '';
  } else if (acked) {
    buttonsEl.innerHTML = `<button type="button" class="tg-btn" id="tg-btn-cancel">${escapeHtml(t.btnCancel)}</button>`;
  } else {
    buttonsEl.innerHTML = `
      <button type="button" class="tg-btn" id="tg-btn-ack">${escapeHtml(t.btnItWasMe)}</button>
      <button type="button" class="tg-btn" id="tg-btn-cancel">${escapeHtml(t.btnCancel)}</button>
    `;
  }

  toastEl.textContent = autoTriggered ? t.toastAutoCancelled : appState.interaction.toast;
  bindTelegramButtons(true);
}

function bindTelegramButtons(isTransfer) {
  const t = COPY[appState.lang];
  const ackBtn = $('tg-btn-ack');
  const cancelBtn = $('tg-btn-cancel');
  if (ackBtn) {
    ackBtn.addEventListener('click', () => {
      appState.interaction.acknowledged = true;
      appState.interaction.toast = t.toastAck;
      renderSimulator();
    });
  }
  if (cancelBtn) {
    cancelBtn.addEventListener('click', () => {
      appState.interaction.cancelled = true;
      appState.interaction.toast = isTransfer ? t.toastCancelled : t.toastSettingsCancelled;
      renderSimulator();
    });
  }
}

function renderRiskTable() {
  const tbody = $('risk-table-body');
  const lang = appState.lang;
  tbody.innerHTML = RISK_TABLE_ROWS.map(
    (row) => `
      <tr>
        <td><strong>${escapeHtml(row[lang][0])}</strong></td>
        <td>${escapeHtml(row[lang][1])}</td>
        <td class="num-col">${escapeHtml(row.pts)}</td>
      </tr>
    `,
  ).join('');
}

function renderInspectorResult(data) {
  const t = COPY[appState.lang];
  const container = $('inspector-result');
  container.classList.remove('hidden');

  const isZero = (addr) => BigInt(addr) === 0n;
  const warnings = [];
  if (data.pendingDelay) {
    warnings.push(`<div class="warning-banner">⏳ ${escapeHtml(t.inspPendingDelayWarn(formatDuration(data.pendingDelay.value, appState.lang)))}</div>`);
  }
  if (data.pendingGuardian) {
    const target = isZero(data.pendingGuardian.value) ? '0x0 (remove)' : shortAddress(data.pendingGuardian.value);
    warnings.push(`<div class="warning-banner">⏳ ${escapeHtml(t.inspPendingGuardianWarn(target))}</div>`);
  }
  if (data.guardianEscape) {
    const target = isZero(data.guardianEscape.value) ? '0x0 (remove)' : shortAddress(data.guardianEscape.value);
    warnings.push(`<div class="warning-banner">🚨 ${escapeHtml(t.inspEscapeWarn(target))}</div>`);
  }

  const reqRows =
    data.requests.length === 0
      ? `<tr><td colspan="4">${escapeHtml(t.inspNoReqs)}</td></tr>`
      : data.requests
          .map(
            (r) => `
          <tr>
            <td class="mono">#${r.id}</td>
            <td class="mono">${escapeHtml(formatUnits(r.amount, 18))}</td>
            <td class="mono">${escapeHtml(shortAddress(r.to))}</td>
            <td><span class="level-tag ${
              r.status === 'cancelled'
                ? 'level-critical'
                : r.status === 'executed'
                  ? 'level-low'
                  : 'level-medium'
            }">${escapeHtml(r.status)}</span></td>
          </tr>
        `,
          )
          .join('');

  container.innerHTML = `
    <div class="inspector-status">${escapeHtml(data.simulated ? t.inspSimulatedNote : t.inspLiveNote)}</div>
    <div class="kv-grid">
      <div class="kv-cell"><span>${escapeHtml(t.inspOwner)}</span><strong>${escapeHtml(shortAddress(data.owner))}</strong></div>
      <div class="kv-cell"><span>${escapeHtml(t.inspGuardian)}</span><strong>${isZero(data.guardian) ? 'none' : escapeHtml(shortAddress(data.guardian))}</strong></div>
      <div class="kv-cell"><span>${escapeHtml(t.inspDelay)}</span><strong>${escapeHtml(formatDuration(data.delay, appState.lang))}</strong></div>
      <div class="kv-cell"><span>${escapeHtml(t.inspCount)}</span><strong>${data.requestCount}</strong></div>
    </div>
    ${warnings.join('')}
    <div class="data-table-wrap">
      <table>
        <thead>
          <tr>
            <th>${escapeHtml(t.inspReqId)}</th>
            <th>${escapeHtml(t.inspReqAmount)}</th>
            <th>${escapeHtml(t.inspReqTo)}</th>
            <th>${escapeHtml(t.inspReqStatus)}</th>
          </tr>
        </thead>
        <tbody>${reqRows}</tbody>
      </table>
    </div>
  `;
}

function initEvents() {
  document.querySelectorAll('.lang-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      appState.lang = btn.dataset.lang === 'tr' ? 'tr' : 'en';
      applyCopy();
    });
  });

  document.querySelectorAll('.preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.preset;
      if (!key || !(key in PRESETS)) return;
      appState.preset = key;
      appState.sim = { ...PRESETS[key] };
      appState.interaction = { acknowledged: false, cancelled: false, toast: '' };
      syncControlsFromState();
      renderSimulator();
    });
  });

  const onManualEdit = () => {
    appState.sim.mode = 'transfer';
    appState.preset = '';
    appState.interaction = { acknowledged: false, cancelled: false, toast: '' };
    appState.sim.amount = Number($('sim-amount').value);
    appState.sim.pendingSameToken = Number($('sim-pending').value);
    appState.sim.hour = Number($('sim-hour').value);
    appState.sim.newRecipient = $('sim-new-recipient').checked;
    appState.sim.highVelocity = $('sim-velocity').checked;
    appState.sim.flaggedRecipient = $('sim-flagged-recipient').checked;
    appState.sim.flaggedToken = $('sim-flagged-token').checked;
    appState.sim.recentSettings = $('sim-settings').value;
    appState.sim.autoCancel = $('sim-autocancel').checked;
    appState.sim.threshold = Number($('sim-threshold').value);
    document.querySelectorAll('.preset-btn').forEach((b) => b.classList.remove('active'));
    renderSimulator();
  };

  for (const id of [
    'sim-amount',
    'sim-pending',
    'sim-hour',
    'sim-new-recipient',
    'sim-velocity',
    'sim-flagged-recipient',
    'sim-flagged-token',
    'sim-settings',
    'sim-autocancel',
    'sim-threshold',
  ]) {
    $(id).addEventListener('input', onManualEdit);
    $(id).addEventListener('change', onManualEdit);
  }

  $('tg-reset-btn').addEventListener('click', () => {
    appState.interaction = { acknowledged: false, cancelled: false, toast: '' };
    renderSimulator();
  });

  $('inspector-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const status = $('inspector-status');
    status.className = 'inspector-status';
    status.textContent = COPY[appState.lang].inspLoading;
    try {
      const rpcUrl = $('insp-rpc').value.trim();
      const vaultAddr = $('insp-vault').value.trim();
      const data = await inspectVaultOnChain(rpcUrl, vaultAddr);
      appState.inspectorData = data;
      status.textContent = '';
      renderInspectorResult(data);
    } catch (error) {
      status.className = 'inspector-status error';
      status.textContent = error instanceof Error ? error.message : String(error);
    }
  });

  $('insp-sample-btn').addEventListener('click', () => {
    $('inspector-status').textContent = '';
    appState.inspectorData = sampleVaultSnapshot();
    renderInspectorResult(appState.inspectorData);
  });

  document.querySelectorAll('.copy-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const targetId = btn.dataset.copy;
      const text = $(targetId)?.textContent ?? '';
      try {
        await navigator.clipboard.writeText(text.trim());
        btn.textContent = COPY[appState.lang].qsCopied;
        setTimeout(() => {
          btn.textContent = COPY[appState.lang].qsCopy;
        }, 1600);
      } catch {
        // Clipboard unavailable in restricted contexts.
      }
    });
  });
}

syncControlsFromState();
initEvents();
applyCopy();
