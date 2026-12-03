/**
 * GuardianService: the watcher's control loop.
 *
 *   chain events ──► risk engine (pure rules) ──► auto-cancel policy ──► guardian.cancel()
 *                          │
 *                          └──► alert (template facts) ──► Telegram ──► user taps a button
 *                                     ▲
 *                     explainer (optional LLM) only rewrites the summary text, afterwards
 *
 * Protective actions never wait for Telegram or for the language model: an automatic cancel is
 * submitted before the alert is sent, and the model's text arrives as a later message edit.
 */
import { createHash } from 'node:crypto';
import { matchAlerts, verifyAlert, type AlertFeed, type TrustedTeams, type VerifiedAlert } from './alerts/feed.js';
import type { ChainAdapter, GuardianActions, TxOutcome } from './chain/adapter.js';
import { formatUnits } from './chain/encoding.js';
import { templateExplanation, type ExplainInput, type Explainer } from './explain/explainer.js';
import { sanitizeSymbol } from './explain/sanitize.js';
import { errorMessage, type Logger } from './log.js';
import { reasonText } from './notify/i18n.js';
import {
  callbackAnswer,
  formatAmount,
  renderActiveAlerts,
  renderAlert,
  renderEscalation,
  renderFreezeNotice,
  renderGuardianInactive,
  renderHelp,
  renderHistory,
  renderManualCancel,
  renderReminder,
  renderSecurityAlert,
  renderStartup,
  renderStatus,
  userSafeError,
  type Canceller,
  type ManualCall,
  type ManualCancelInput,
  type RenderContext,
  type SettingsAlertView,
  type TransferAlertView,
} from './notify/messages.js';
import type { BotCommand, CallbackPress, MessageRef, Notifier } from './notify/notifier.js';
import { decideAutoCancel, type AutoCancelPolicy } from './policy/auto-cancel.js';
import {
  assessTransfer,
  DEFAULT_RISK_CONFIG,
  type ActiveHours,
  type RiskAssessment,
  type RiskConfig,
  type RiskInput,
} from './risk/engine.js';
import {
  cloneHistory,
  markProcessed,
  recordExecution,
  recordRequest,
  recordSettingsChange,
  toRiskHistory,
} from './state/history.js';
import type { AlertRecord, StateStore, WatcherState } from './state/store.js';
import type { Address, Language, SettingsChangeKind, VaultEvent, VaultSettings } from './types.js';

export interface ServiceOptions {
  language: Language;
  timeZone: string;
  activeHours: ActiveHours;
  autoCancel: AutoCancelPolicy;
  riskConfig?: RiskConfig;
  sncastNetwork?: 'sepolia' | 'mainnet' | undefined;
  cancelUrlTemplate?: string | undefined;
  /** Stripped from any error text before it is shown or logged. */
  secrets?: readonly string[];
  /** Send a "watching" message on start (default true). */
  announceStart?: boolean;
  networkName?: string;
}

export interface ServiceDeps {
  adapter: ChainAdapter;
  notifier: Notifier;
  explainer: Explainer;
  store: StateStore;
  log: Logger;
  alertFeed?: AlertFeed | undefined;
  trustedTeams?: TrustedTeams;
  /** Unix seconds. */
  clock?: () => number;
}

/** Raised when running would break a security rule; the watcher refuses to start. */
export class SafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SafetyError';
  }
}

type GuardianStatus = 'active' | 'no-key' | 'mismatch';
type Ev<K extends VaultEvent['kind']> = Extract<VaultEvent, { kind: K }>;

class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.catch(() => {});
    return result;
  }
}

const UNDELIVERED_RETRY_WINDOW = 24 * 3_600;
const FORWARDED_ALERT_RETENTION = 7 * 86_400;
const AUTO_CANCEL_RETRY_DELAYS = [30, 60, 120, 300, 600, 600] as const;
const ALERT_RETENTION_SECONDS = 30 * 86_400;
const MAX_CLOSED_ALERTS = 500;
const MAX_REJECTED_ALERTS = 5_000;

export class GuardianService {
  private state!: WatcherState;
  private settings!: VaultSettings;
  private guardianStatus: GuardianStatus = 'no-key';
  private activeSecurityAlerts: VerifiedAlert[] = [];
  private readonly rejectedAlerts = new Set<string>();
  private readonly processed = new Set<string>();
  private readonly tasks = new Set<Promise<void>>();
  private readonly lock = new Mutex();
  private readonly shutdown = new AbortController();
  private readonly clock: () => number;
  private readonly riskConfig: RiskConfig;
  private readonly log: Logger;
  private started = false;

  constructor(
    private readonly deps: ServiceDeps,
    private readonly options: ServiceOptions,
  ) {
    this.clock = deps.clock ?? (() => Math.floor(Date.now() / 1_000));
    this.riskConfig = options.riskConfig ?? DEFAULT_RISK_CONFIG;
    this.log = deps.log;
  }

  // ------------------------------------------------------------------------- lifecycle

  async start(): Promise<void> {
    const { adapter } = this.deps;
    this.state = await this.deps.store.load(adapter.vaultAddress);
    for (const key of this.state.processedEvents) this.processed.add(key);
    this.settings = await adapter.getSettings();

    const guardian = adapter.guardian;
    if (guardian && guardian.address === this.settings.owner) {
      throw new SafetyError(
        'GUARDIAN_ADDRESS is the vault owner. The watcher must never hold a key that can move funds: ' +
          'use a separate, cancel-only guardian account.',
      );
    }
    this.guardianStatus = !guardian ? 'no-key' : guardian.address === this.settings.guardian ? 'active' : 'mismatch';
    if (this.guardianStatus === 'mismatch' && guardian) {
      this.log.warn('guardian key is not the vault guardian: cancels disabled', {
        vaultGuardian: this.settings.guardian,
        ours: guardian.address,
      });
    }
    this.started = true;

    if (this.options.announceStart !== false) {
      await this.safeSend(
        renderStartup(
          {
            vault: adapter.vaultAddress,
            network: this.options.networkName ?? adapter.network,
            delay: this.settings.delay,
            guardian: this.guardianStatus,
            autoCancel: this.options.autoCancel,
            aiExplanations: this.deps.explainer.usesModel,
            securityTeams: [...(this.deps.trustedTeams?.keys() ?? [])],
            pendingDelay: this.settings.pendingDelay,
            pendingGuardian: this.settings.pendingGuardian,
            guardianEscape: this.settings.guardianEscape,
          },
          this.options.language,
        ),
      );
    }
    if (this.guardianStatus === 'mismatch' && guardian) {
      await this.safeSend(renderGuardianInactive(this.settings.guardian, guardian.address, this.options.language));
    }
    await this.save();
    if (guardian) {
      for (const { id, view } of Object.values(this.state.alerts)) {
        if (view.status === 'cancel-submitted' && view.cancelTx) {
          this.track(this.confirm(id, view.cancelTx.hash));
        }
      }
    }
  }

  /** Signals in-flight confirmation waits to stop promptly during shutdown. */
  stop(): void {
    this.shutdown.abort();
  }

  /** One polling round: security feed, all new chain events, retries, reminders. */
  async tick(): Promise<void> {
    this.assertStarted();
    await this.refreshSecurityAlerts();
    for (let round = 0; round < 100; round += 1) {
      const batch = await this.deps.adapter.fetchEvents(this.state.cursor);
      for (const event of batch.events) await this.lock.run(() => this.handleEvent(event));
      await this.lock.run(async () => {
        if (this.state.cursor?.lastBlock !== batch.cursor.lastBlock) {
          this.state.cursor = batch.cursor;
          await this.save();
        }
      });
      if (batch.caughtUp) break;
    }
    await this.lock.run(() => this.retryAutoCancels());
    await this.lock.run(() => this.retryUndelivered());
    await this.lock.run(() => this.sendReminders());
    await this.lock.run(() => this.pruneClosedAlerts());
  }

  /** Resolves once background work (explanations, confirmations) has finished. */
  async settle(): Promise<void> {
    while (this.tasks.size > 0) await Promise.allSettled([...this.tasks]);
  }

  get snapshot(): Readonly<WatcherState> {
    return this.state;
  }

  get telegramOffset(): number {
    return this.state.telegramOffset;
  }

  async setTelegramOffset(offset: number): Promise<void> {
    await this.lock.run(async () => {
      if (offset <= this.state.telegramOffset) return;
      this.state.telegramOffset = offset;
      await this.save();
    });
  }

  // --------------------------------------------------------------------------- events

  private async handleEvent(event: VaultEvent): Promise<void> {
    if (this.processed.has(event.meta.key)) return;
    switch (event.kind) {
      case 'TransferRequested':
        await this.onTransferRequested(event);
        break;
      case 'TransferExecuted':
        await this.onTransferExecuted(event);
        break;
      case 'TransferCancelled':
        await this.onTransferCancelled(event);
        break;
      case 'DelayChangeProposed':
        await this.onSettingsProposed('delay', event);
        break;
      case 'GuardianChangeProposed':
        await this.onSettingsProposed('guardian', event);
        break;
      case 'GuardianEscapeTriggered':
        await this.onSettingsProposed('escape', event);
        break;
      case 'DelayChanged':
        this.settings.delay = event.newDelay;
        this.settings.pendingDelay = null;
        await this.closeSettingsAlert('delay', 'applied');
        break;
      case 'GuardianChanged':
        this.settings.guardian = event.newGuardian;
        this.settings.pendingGuardian = null;
        this.settings.guardianEscape = null;
        await this.closeSettingsAlert('guardian', 'applied');
        await this.closeSettingsAlert('escape', 'superseded');
        await this.updateGuardianStatus();
        break;
      case 'GuardianEscaped':
        this.settings.guardian = event.newGuardian;
        this.settings.guardianEscape = null;
        this.settings.pendingGuardian = null;
        await this.closeSettingsAlert('escape', 'applied');
        await this.closeSettingsAlert('guardian', 'superseded');
        await this.updateGuardianStatus();
        break;
      case 'DelayChangeCancelled':
        this.settings.pendingDelay = null;
        await this.closeSettingsAlert('delay', 'cancelled', event.by);
        break;
      case 'GuardianChangeCancelled':
        this.settings.pendingGuardian = null;
        await this.closeSettingsAlert('guardian', 'cancelled', event.by);
        break;
      case 'GuardianEscapeCancelled':
        this.settings.guardianEscape = null;
        await this.closeSettingsAlert('escape', 'cancelled', event.by);
        break;
      case 'VaultFrozen':
        this.settings.frozen = true;
        this.settings.pendingUnfreeze = null;
        await this.safeSend(
          renderFreezeNotice({ kind: 'frozen-event', vault: this.deps.adapter.vaultAddress, by: this.who(event.by) }, this.ctx()),
        );
        break;
      case 'UnfreezeProposed':
        this.settings.pendingUnfreeze = event.readyAt;
        await this.safeSend(
          renderFreezeNotice(
            { kind: 'unfreeze-proposed', vault: this.deps.adapter.vaultAddress, readyAt: event.readyAt },
            this.ctx(),
          ),
        );
        break;
      case 'VaultUnfrozen':
        this.settings.frozen = false;
        this.settings.pendingUnfreeze = null;
        await this.safeSend(
          renderFreezeNotice({ kind: 'unfrozen-event', vault: this.deps.adapter.vaultAddress, by: this.who(event.by) }, this.ctx()),
        );
        break;
      case 'UnfreezeCancelled':
        this.settings.pendingUnfreeze = null;
        await this.safeSend(
          renderFreezeNotice(
            { kind: 'unfreeze-cancelled', vault: this.deps.adapter.vaultAddress, by: this.who(event.by) },
            this.ctx(),
          ),
        );
        break;
    }
    this.processed.add(event.meta.key);
    markProcessed(this.state.processedEvents, event.meta.key);
    if (this.processed.size > this.state.processedEvents.length + 1_000) {
      this.processed.clear();
      for (const key of this.state.processedEvents) this.processed.add(key);
    }
    await this.save();
  }

  private async onTransferRequested(event: Ev<'TransferRequested'>): Promise<void> {
    const { adapter } = this.deps;
    const alertId = `tx-${event.id}`;
    let record = this.state.alerts[alertId];

    if (!record) {
      const now = this.clock();
      const requestedAt = await this.blockTime(event.meta.blockNumber);
      // When catching up on old blocks, transfers that are already final get no alert.
      const current = await adapter.getRequest(event.id).catch(() => null);
      if (current && current.status !== 'pending') {
        recordRequest(this.state.history, requestedAt);
        this.log.info('transfer already final, no alert', { id: event.id, status: current.status });
        return;
      }

      const token = await adapter.getTokenInfo(event.token);
      const symbol = sanitizeSymbol(token.symbol);
      const balance = await adapter.getTokenBalance(event.token, adapter.vaultAddress).catch(() => null);
      const pendingSameTokenAmount = this.pendingAmountForToken(event.token);
      const input: RiskInput = {
        transfer: { id: event.id, token: event.token, to: event.to, amount: event.amount, requestedAt },
        vaultBalance: balance,
        pendingSameTokenAmount,
        history: toRiskHistory(this.state.history, event.token, requestedAt, this.riskConfig.outflowWindowSeconds),
        alertHits: matchAlerts(this.activeSecurityAlerts, { token: event.token, to: event.to }, now),
        timeZone: this.options.timeZone,
        activeHours: this.options.activeHours,
      };
      const assessment = assessTransfer(input, this.riskConfig);
      const storedRisk = {
        requestedAt,
        vaultBalance: balance === null ? null : balance.toString(),
        ...(pendingSameTokenAmount > 0n ? { pendingSameTokenAmount: pendingSameTokenAmount.toString() } : {}),
        history: cloneHistory(this.state.history),
      };
      recordRequest(this.state.history, requestedAt);

      const view: TransferAlertView = {
        kind: 'transfer',
        alertId,
        requestId: event.id.toString(),
        vault: adapter.vaultAddress,
        token: event.token,
        symbol,
        decimals: token.decimals,
        amount: event.amount.toString(),
        to: event.to,
        requestedAt,
        executableAt: event.executableAt,
        score: assessment.score,
        level: assessment.level,
        reasons: this.reasonLines(assessment, symbol, token.decimals),
        summary: { source: 'template', text: '' },
        status: 'pending',
        acknowledged: false,
      };
      record = { id: alertId, view, createdAt: now, risk: storedRisk };
      this.state.alerts[alertId] = record;

      const decision = decideAutoCancel(assessment, this.options.autoCancel, this.guardianStatus === 'active', {
        amount: event.amount,
        vaultBalance: balance,
      });
      this.log.info('transfer requested', {
        id: event.id,
        score: assessment.score,
        level: assessment.level,
        reasons: assessment.reasons.map((r) => r.code),
        autoCancel: decision.why,
      });
      if (decision.cancel) await this.autoCancel(record, assessment);
      view.summary = templateExplanation(this.explainInput(view));
      await this.save();
    }

    if (!record.message) await this.deliver(record);
  }

  private async onTransferExecuted(event: Ev<'TransferExecuted'>): Promise<void> {
    const executedAt = await this.blockTime(event.meta.blockNumber);
    recordExecution(this.state.history, event.token, event.to, event.amount, executedAt);
    const record = this.state.alerts[`tx-${event.id}`];
    if (record?.view.kind !== 'transfer') return;
    record.view.status = 'executed';
    delete record.view.error;
    delete record.risk;
    delete record.nextAutoCancelRetryAt;
    await this.refresh(record);
  }

  private async onTransferCancelled(event: Ev<'TransferCancelled'>): Promise<void> {
    const record = this.state.alerts[`tx-${event.id}`];
    if (record?.view.kind !== 'transfer') return;
    record.view.status = 'cancelled';
    record.view.cancelledBy = this.who(event.by);
    delete record.view.error;
    delete record.risk;
    delete record.nextAutoCancelRetryAt;
    await this.refresh(record);
  }

  private async onSettingsProposed(
    kind: SettingsChangeKind,
    event: Ev<'DelayChangeProposed'> | Ev<'GuardianChangeProposed'> | Ev<'GuardianEscapeTriggered'>,
  ): Promise<void> {
    const at = await this.blockTime(event.meta.blockNumber);
    const previousDelay = this.settings.delay;
    if (event.kind === 'DelayChangeProposed') {
      // A longer delay only adds protection; a shorter one is a classic step before a theft.
      if (event.newDelay < previousDelay) recordSettingsChange(this.state.history, 'delay', at);
      this.settings.pendingDelay = { value: event.newDelay, readyAt: event.readyAt };
    } else if (event.kind === 'GuardianChangeProposed') {
      recordSettingsChange(this.state.history, 'guardian', at);
      this.settings.pendingGuardian = { value: event.newGuardian, readyAt: event.readyAt };
    } else {
      recordSettingsChange(this.state.history, 'escape', at);
      this.settings.guardianEscape = { value: event.newGuardian, readyAt: event.readyAt };
    }
    // A new proposal replaces a pending one of the same kind on-chain.
    await this.closeSettingsAlert(kind, 'superseded');

    const id = `${kind}-${createHash('sha256').update(event.meta.key).digest('hex').slice(0, 12)}`;
    if (this.state.alerts[id]) return;
    const view: SettingsAlertView = {
      kind,
      alertId: id,
      vault: this.deps.adapter.vaultAddress,
      readyAt: event.readyAt,
      status: 'pending',
      ...(event.kind === 'DelayChangeProposed'
        ? { currentDelay: previousDelay, newDelay: event.newDelay }
        : { newGuardian: event.newGuardian }),
    };
    const record: AlertRecord = { id, view, createdAt: this.clock() };
    this.state.alerts[id] = record;
    this.log.warn('settings change proposed', { kind, readyAt: event.readyAt });
    await this.deliver(record);
    if (kind === 'escape' && record.message) {
      await this.safeSend(this.manualCancelMessage(record, 'owner-only'), record.message);
    }
  }

  private async closeSettingsAlert(kind: SettingsChangeKind, status: SettingsAlertView['status'], by?: Address) {
    for (const record of Object.values(this.state.alerts)) {
      const view = record.view;
      if (view.kind !== kind || (view.status !== 'pending' && view.status !== 'cancel-submitted')) continue;
      view.status = status;
      if (by) view.cancelledBy = this.who(by);
      delete view.error;
      await this.refresh(record);
    }
  }

  private async updateGuardianStatus(): Promise<void> {
    const ours = this.deps.adapter.guardian?.address;
    if (!ours) return;
    const next: GuardianStatus = ours === this.settings.guardian ? 'active' : 'mismatch';
    if (next === this.guardianStatus) return;
    this.guardianStatus = next;
    this.log.warn('guardian status changed', { status: next });
    if (next === 'mismatch') {
      await this.safeSend(renderGuardianInactive(this.settings.guardian, ours, this.options.language));
    }
  }

  // ------------------------------------------------------------------- cancellations

  private activeGuardian(): GuardianActions | undefined {
    return this.guardianStatus === 'active' ? this.deps.adapter.guardian : undefined;
  }

  /** Called only with the rule engine's decision; never with model output. */
  private async autoCancel(record: AlertRecord, assessment: RiskAssessment): Promise<void> {
    const view = record.view as TransferAlertView;
    if (await this.submitTransferCancel(record, true)) {
      view.autoCancel = { score: assessment.score, threshold: this.options.autoCancel.threshold };
      delete record.nextAutoCancelRetryAt;
      this.log.warn('auto-cancel submitted', { id: view.requestId, score: assessment.score });
    } else {
      view.status = 'auto-cancel-failed';
      this.scheduleAutoCancelRetry(record);
    }
  }

  private scheduleAutoCancelRetry(record: AlertRecord): void {
    const attempts = (record.autoCancelAttempts ?? 0) + 1;
    record.autoCancelAttempts = attempts;
    const delay = AUTO_CANCEL_RETRY_DELAYS[attempts - 1];
    if (delay !== undefined) {
      record.nextAutoCancelRetryAt = this.clock() + delay;
    } else {
      delete record.nextAutoCancelRetryAt;
    }
  }

  private async retryAutoCancels(): Promise<void> {
    if (!this.options.autoCancel.enabled || !this.activeGuardian()) return;
    const now = this.clock();
    for (const record of Object.values(this.state.alerts)) {
      const view = record.view;
      if (view.kind !== 'transfer' || view.status !== 'auto-cancel-failed') continue;
      if (record.nextAutoCancelRetryAt === undefined || now < record.nextAutoCancelRetryAt) continue;

      const onChain = await this.deps.adapter.getRequest(BigInt(view.requestId)).catch(() => null);
      if (onChain && onChain.status !== 'pending') {
        if (onChain.status === 'cancelled' || onChain.status === 'executed') {
          view.status = onChain.status;
          delete view.error;
          delete record.risk;
          delete record.nextAutoCancelRetryAt;
          await this.save();
          await this.refresh(record);
        }
        continue;
      }

      this.log.warn('retrying failed auto-cancel', {
        id: view.requestId,
        attempt: (record.autoCancelAttempts ?? 0) + 1,
      });
      if (await this.submitTransferCancel(record, true)) {
        view.autoCancel = { score: view.score, threshold: this.options.autoCancel.threshold };
        view.summary = templateExplanation(this.explainInput(view));
        delete record.nextAutoCancelRetryAt;
      } else {
        this.scheduleAutoCancelRetry(record);
      }
      await this.save();
      await this.refresh(record);
    }
  }

  private async submitTransferCancel(record: AlertRecord, auto: boolean): Promise<boolean> {
    const view = record.view as TransferAlertView;
    const guardian = this.activeGuardian();
    if (!guardian) return false;
    try {
      const hash = await guardian.cancelTransfer(BigInt(view.requestId));
      const url = this.deps.adapter.txUrl(hash);
      view.status = 'cancel-submitted';
      view.cancelTx = { hash, auto, ...(url ? { url } : {}) };
      delete view.error;
      this.track(this.confirm(record.id, hash));
      return true;
    } catch (error) {
      view.error = this.failure(error);
      this.log.error('guardian cancel failed', { id: view.requestId, error: this.safeError(error) });
      return false;
    }
  }

  private async submitSettingsCancel(record: AlertRecord): Promise<boolean> {
    const view = record.view as SettingsAlertView;
    const guardian = this.activeGuardian();
    if (!guardian || view.kind === 'escape') return false;
    try {
      const hash = view.kind === 'delay' ? await guardian.cancelDelayChange() : await guardian.cancelGuardianChange();
      const url = this.deps.adapter.txUrl(hash);
      view.status = 'cancel-submitted';
      view.cancelTx = { hash, ...(url ? { url } : {}) };
      delete view.error;
      this.track(this.confirm(record.id, hash));
      return true;
    } catch (error) {
      view.error = this.failure(error);
      this.log.error('guardian cancel failed', { kind: view.kind, error: this.safeError(error) });
      return false;
    }
  }

  private async confirm(alertId: string, hash: string): Promise<void> {
    const guardian = this.deps.adapter.guardian;
    if (!guardian) return;
    const outcome: TxOutcome = await guardian
      .waitForConfirmation(hash, this.shutdown.signal)
      .catch(() => 'unknown' as const);
    await this.lock.run(async () => {
      const record = this.state.alerts[alertId];
      // The chain event may already have settled it.
      if (!record || record.view.status !== 'cancel-submitted' || record.view.cancelTx?.hash !== hash) return;
      const view = record.view;
      if (outcome === 'succeeded') {
        view.status = 'cancelled';
        view.cancelledBy = 'guardian';
        delete record.risk;
        delete record.nextAutoCancelRetryAt;
      } else if (outcome === 'reverted') {
        if (view.kind === 'transfer' && view.cancelTx?.auto) {
          view.status = 'auto-cancel-failed';
          delete view.autoCancel;
          this.scheduleAutoCancelRetry(record);
        } else {
          view.status = 'pending';
        }
        view.error = this.options.language === 'tr' ? 'İptal işlemi geri döndü (revert).' : 'The cancel transaction reverted.';
        this.log.error('cancel transaction reverted', { alertId, hash });
      } else {
        // Unknown: keep waiting for the chain event to settle it.
        return;
      }
      await this.save();
      await this.refresh(record);
    });
  }

  // --------------------------------------------------------------------- user input

  async handleCallback(press: CallbackPress): Promise<void> {
    this.assertStarted();
    await this.lock.run(async () => {
      const record = this.state.alerts[press.alertId];
      if (!record) return this.answer(press, 'unknown');
      const view = record.view;

      if (press.action === 'ack') {
        if (view.kind !== 'transfer') return this.answer(press, 'not-applicable');
        if (view.status !== 'pending') return this.answer(press, 'final');
        // Acknowledging never whitelists anything: it only records that the user saw it.
        view.acknowledged = true;
        this.log.info('transfer acknowledged by user', { id: view.requestId });
        await this.save();
        await this.answer(press, 'ack');
        await this.refresh(record);
        return;
      }

      if (view.kind === 'transfer') {
        if (view.status !== 'pending' && view.status !== 'auto-cancel-failed') return this.answer(press, 'final');
        if (!this.activeGuardian()) {
          await this.answer(press, 'manual');
          await this.safeSend(this.manualCancelMessage(record), press.message);
          return;
        }
        await this.answer(press, 'cancelling');
        this.log.warn('user requested cancel', { id: view.requestId });
        const ok = await this.submitTransferCancel(record, false);
        if (ok) delete record.nextAutoCancelRetryAt;
        await this.save();
        await this.refresh(record);
        if (!ok) await this.safeSend(this.manualCancelMessage(record), press.message);
        return;
      }

      if (view.kind === 'escape') {
        await this.answer(press, 'manual');
        await this.safeSend(this.manualCancelMessage(record, 'owner-only'), press.message);
        return;
      }
      if (view.status !== 'pending') return this.answer(press, 'final');
      if (!this.activeGuardian()) {
        await this.answer(press, 'manual');
        await this.safeSend(this.manualCancelMessage(record), press.message);
        return;
      }
      await this.answer(press, 'cancelling');
      const ok = await this.submitSettingsCancel(record);
      await this.save();
      await this.refresh(record);
      if (!ok) await this.safeSend(this.manualCancelMessage(record), press.message);
    });
  }

  async handleCommand(command: BotCommand, ref: MessageRef): Promise<void> {
    this.assertStarted();
    if (command === 'help') {
      await this.safeSend(renderHelp(this.options.language), ref);
      return;
    }
    if (command === 'history') {
      await this.lock.run(async () => {
        const recent = Object.values(this.state.alerts)
          .map((record) => record.view)
          .filter((view): view is TransferAlertView => view.kind === 'transfer')
          .filter((view) => view.status === 'executed' || view.status === 'cancelled')
          .sort((a, b) => Number(BigInt(b.requestId) - BigInt(a.requestId)))
          .slice(0, 10);
        await this.safeSend(
          renderHistory(
            {
              vault: this.deps.adapter.vaultAddress,
              knownRecipients: this.state.history.knownRecipients.length,
              recent,
            },
            this.ctx(),
          ),
          ref,
        );
      });
      return;
    }
    if (command === 'alerts') {
      const now = this.clock();
      const active = this.activeSecurityAlerts
        .filter((alert) => now < alert.expiresAt)
        .map((alert) => ({
          team: alert.team,
          id: alert.id,
          severity: alert.severity,
          title: alert.title,
          addressCount: alert.addresses.length,
          tokenCount: alert.tokens.length,
          expiresAt: alert.expiresAt,
        }));
      await this.safeSend(
        renderActiveAlerts(active, [...(this.deps.trustedTeams?.keys() ?? [])], this.ctx()),
        ref,
      );
      return;
    }
    if (command === 'freeze') {
      await this.lock.run(async () => {
        const guardian = this.activeGuardian();
        if (!guardian || !guardian.freezeVault) {
          await this.safeSend(
            renderManualCancel(
              {
                vault: this.deps.adapter.vaultAddress,
                call: 'freeze',
                sncastNetwork: this.options.sncastNetwork,
                cancelUrlTemplate: this.options.cancelUrlTemplate,
                why: this.guardianStatus === 'mismatch' ? 'guardian-inactive' : 'no-guardian-key',
              },
              this.options.language,
            ),
            ref,
          );
          return;
        }
        try {
          const settings = await this.deps.adapter.getSettings();
          this.settings = settings;
          if (settings.frozen) {
            await this.safeSend(
              renderFreezeNotice({ kind: 'already-frozen', vault: this.deps.adapter.vaultAddress }, this.ctx()),
              ref,
            );
            return;
          }
        } catch {
          // Proceed to attempt on-chain freeze even if pre-check RPC call failed.
        }
        try {
          const txHash = await guardian.freezeVault();
          const txUrl = this.deps.adapter.txUrl(txHash);
          this.log.warn('emergency vault freeze submitted via command', { txHash });
          await this.safeSend(
            renderFreezeNotice(
              { kind: 'submitted', vault: this.deps.adapter.vaultAddress, txHash, ...(txUrl ? { txUrl } : {}) },
              this.ctx(),
            ),
            ref,
          );
        } catch (error) {
          const msg = userSafeError(this.safeError(error));
          this.log.error('emergency vault freeze failed', { error: this.safeError(error) });
          await this.safeSend(
            renderFreezeNotice({ kind: 'failed', vault: this.deps.adapter.vaultAddress, error: msg }, this.ctx()),
            ref,
          );
        }
      });
      return;
    }
    await this.lock.run(async () => {
      let stale = false;
      try {
        this.settings = await this.deps.adapter.getSettings();
        this.guardianStatusFromSettings();
      } catch {
        stale = true;
      }
      const transfers = Object.values(this.state.alerts)
        .map((record) => record.view)
        .filter((view): view is TransferAlertView => view.kind === 'transfer')
        .filter((view) => ['pending', 'cancel-submitted', 'auto-cancel-failed'].includes(view.status))
        .sort((a, b) => a.executableAt - b.executableAt);
      await this.safeSend(
        renderStatus(
          {
            vault: this.deps.adapter.vaultAddress,
            delay: this.settings.delay,
            guardian: this.settings.guardian,
            guardianActive: this.guardianStatus === 'active',
            ...(this.settings.frozen !== undefined ? { frozen: this.settings.frozen } : {}),
            ...(this.settings.pendingUnfreeze !== undefined ? { pendingUnfreeze: this.settings.pendingUnfreeze } : {}),
            pendingDelay: this.settings.pendingDelay,
            pendingGuardian: this.settings.pendingGuardian,
            guardianEscape: this.settings.guardianEscape,
            transfers,
            stale,
          },
          this.ctx(),
        ),
        ref,
      );
    });
  }

  // ------------------------------------------------------------------ security alerts

  private async refreshSecurityAlerts(): Promise<void> {
    const feed = this.deps.alertFeed;
    if (!feed) return;
    let candidates: unknown[];
    try {
      candidates = await feed.load();
    } catch (error) {
      this.log.warn('security alert feed unreadable', { error: this.safeError(error) });
      return;
    }
    const now = this.clock();
    const verified: VerifiedAlert[] = [];
    for (const candidate of candidates) {
      const verdict = verifyAlert(candidate, this.deps.trustedTeams ?? new Map(), now);
      if (verdict.ok) {
        verified.push(verdict.alert);
        continue;
      }
      const fingerprint = createHash('sha256').update(JSON.stringify(candidate) ?? 'undefined').digest('hex').slice(0, 16);
      if (!this.rejectedAlerts.has(fingerprint)) {
        if (this.rejectedAlerts.size >= MAX_REJECTED_ALERTS) this.rejectedAlerts.clear();
        this.rejectedAlerts.add(fingerprint);
        this.log.warn('security alert rejected', { reason: verdict.reason, fingerprint });
      }
    }
    this.activeSecurityAlerts = verified;

    await this.lock.run(async () => {
      let dirty = false;
      for (const alert of verified) {
        const key = `${alert.team}:${alert.id}`;
        if (key in this.state.forwardedSecurityAlerts) continue;
        const matching = this.openTransfers().filter(
          (record) => matchAlerts([alert], { token: record.view.token, to: record.view.to }, now).length > 0,
        );
        // Protect first: re-score and submit any auto-cancels before waiting on Telegram.
        const escalated: Array<{ record: AlertRecord & { view: TransferAlertView }; raised: boolean }> = [];
        for (const record of matching) {
          const outcome = await this.reassessProtect(record);
          if (outcome) {
            escalated.push({ record, raised: outcome.raised });
            dirty = true;
          }
        }
        const sent = await this.safeSend(
          renderSecurityAlert(
            {
              team: alert.team,
              alertId: alert.id,
              severity: alert.severity,
              title: alert.title,
              ...(alert.description ? { description: alert.description } : {}),
              addressCount: alert.addresses.length,
              tokenCount: alert.tokens.length,
              expiresAt: alert.expiresAt,
              matches: matching.map((record) => record.view.requestId),
            },
            this.ctx(),
          ),
        );
        if (sent) {
          this.state.forwardedSecurityAlerts[key] = alert.expiresAt;
          dirty = true;
        }
        this.log.warn('security alert received', { team: alert.team, id: alert.id, matches: matching.length });
        for (const { record, raised } of escalated) {
          await this.refresh(record);
          if (raised && record.message) await this.safeSend(renderEscalation(record.view, alert.team, this.ctx()), record.message);
          this.track(this.enrich(record.id));
        }
      }
      for (const [key, expiresAt] of Object.entries(this.state.forwardedSecurityAlerts)) {
        if (expiresAt < now - FORWARDED_ALERT_RETENTION) {
          delete this.state.forwardedSecurityAlerts[key];
          dirty = true;
        }
      }
      if (dirty) await this.save();
    });
  }

  /** Re-scores a pending transfer and triggers auto-cancel if crossed. Scores only ever go up. */
  private async reassessProtect(
    record: AlertRecord & { view: TransferAlertView },
  ): Promise<{ raised: boolean } | null> {
    const view = record.view;
    if (!record.risk || (view.status !== 'pending' && view.status !== 'auto-cancel-failed')) return null;
    const now = this.clock();
    const vaultBalance = record.risk.vaultBalance === null ? null : BigInt(record.risk.vaultBalance);
    const amount = BigInt(view.amount);
    const assessment = assessTransfer(
      {
        transfer: {
          id: BigInt(view.requestId),
          token: view.token,
          to: view.to,
          amount,
          requestedAt: record.risk.requestedAt,
        },
        vaultBalance,
        pendingSameTokenAmount: record.risk.pendingSameTokenAmount ? BigInt(record.risk.pendingSameTokenAmount) : 0n,
        history: toRiskHistory(
          record.risk.history,
          view.token,
          record.risk.requestedAt,
          this.riskConfig.outflowWindowSeconds,
        ),
        alertHits: matchAlerts(this.activeSecurityAlerts, { token: view.token, to: view.to }, now),
        timeZone: this.options.timeZone,
        activeHours: this.options.activeHours,
      },
      this.riskConfig,
    );
    const reasons = this.reasonLines(assessment, view.symbol, view.decimals);
    const raised = assessment.score > view.score;
    if (!raised && JSON.stringify(reasons) === JSON.stringify(view.reasons)) return null;
    if (assessment.score < view.score) return null;

    view.score = assessment.score;
    view.level = assessment.level;
    view.reasons = reasons;
    const decision = decideAutoCancel(assessment, this.options.autoCancel, this.guardianStatus === 'active', {
      amount,
      vaultBalance,
    });
    this.log.warn('transfer re-scored', { id: view.requestId, score: view.score, autoCancel: decision.why });
    if (decision.cancel) await this.autoCancel(record, assessment);
    view.summary = templateExplanation(this.explainInput(view));
    await this.save();
    return { raised };
  }

  // ---------------------------------------------------------------------- messaging

  private async deliver(record: AlertRecord): Promise<void> {
    const ref = await this.safeSend(renderAlert(record.view, this.ctx()));
    if (!ref) return;
    record.message = ref;
    await this.save();
    this.track(this.enrich(record.id));
  }

  private async retryUndelivered(): Promise<void> {
    const now = this.clock();
    for (const record of Object.values(this.state.alerts)) {
      if (record.message || now - record.createdAt > UNDELIVERED_RETRY_WINDOW) continue;
      await this.deliver(record);
    }
  }

  private async sendReminders(): Promise<void> {
    const now = this.clock();
    for (const record of Object.values(this.state.alerts)) {
      const view = record.view;
      if (view.kind !== 'transfer' || record.reminderSent || !record.message) continue;
      if ((view.status !== 'pending' && view.status !== 'auto-cancel-failed') || view.acknowledged) continue;
      if (view.level !== 'high' && view.level !== 'critical') continue;
      const window = Math.max(0, view.executableAt - view.requestedAt);
      const lead = Math.min(Math.max(window * 0.1, 300), window * 0.5);
      if (now < view.executableAt - lead || now >= view.executableAt || now - record.createdAt < 60) continue;
      if (await this.safeSend(renderReminder(view, this.ctx()), record.message)) {
        record.reminderSent = true;
        await this.save();
      }
    }
  }

  private async pruneClosedAlerts(): Promise<void> {
    const now = this.clock();
    const closed = Object.values(this.state.alerts)
      .filter((record) => isClosedAlert(record))
      .sort((a, b) => b.createdAt - a.createdAt);
    let pruned = false;
    for (let i = 0; i < closed.length; i += 1) {
      const record = closed[i]!;
      if (i >= MAX_CLOSED_ALERTS || now - record.createdAt > ALERT_RETENTION_SECONDS) {
        delete this.state.alerts[record.id];
        pruned = true;
      }
    }
    if (pruned) await this.save();
  }

  /** Background: ask the explainer for a better summary and, if it gives one, edit the alert. */
  private async enrich(alertId: string): Promise<void> {
    if (!this.deps.explainer.usesModel) return;
    const record = this.state.alerts[alertId];
    if (record?.view.kind !== 'transfer') return;
    const input = this.explainInput(record.view);
    const explanation = await this.deps.explainer.explain(input).catch(() => null);
    if (explanation?.source !== 'ai') return;
    await this.lock.run(async () => {
      const current = this.state.alerts[alertId];
      if (current?.view.kind !== 'transfer') return;
      // Only if the facts the text was written from are still the current ones.
      if (current.view.score !== input.score || Boolean(current.view.autoCancel) !== input.autoCancelled) return;
      if (!input.autoCancelled && current.view.status !== 'pending' && current.view.status !== 'auto-cancel-failed') return;
      current.view.summary = explanation;
      await this.save();
      await this.refresh(current);
    });
  }

  private async refresh(record: AlertRecord): Promise<void> {
    if (!record.message) return;
    try {
      await this.deps.notifier.edit(record.message, renderAlert(record.view, this.ctx()));
    } catch (error) {
      this.log.warn('could not update alert message', { alertId: record.id, error: this.safeError(error) });
    }
  }

  private async safeSend(message: Parameters<Notifier['send']>[0], replyTo?: MessageRef): Promise<MessageRef | null> {
    try {
      return await this.deps.notifier.send(message, replyTo);
    } catch (error) {
      this.log.error('could not send message', { error: this.safeError(error) });
      return null;
    }
  }

  private async answer(press: CallbackPress, key: Parameters<typeof callbackAnswer>[0]): Promise<void> {
    try {
      await this.deps.notifier.answerCallback(press.callbackId, callbackAnswer(key, this.options.language));
    } catch (error) {
      this.log.warn('could not answer button press', { error: this.safeError(error) });
    }
  }

  private manualCancelMessage(record: AlertRecord, why?: ManualCancelInput['why']) {
    const view = record.view;
    const call: ManualCall =
      view.kind === 'transfer'
        ? 'cancel'
        : view.kind === 'delay'
          ? 'cancel_delay_change'
          : view.kind === 'guardian'
            ? 'cancel_guardian_change'
            : 'cancel_guardian_escape';
    return renderManualCancel(
      {
        vault: this.deps.adapter.vaultAddress,
        call,
        ...(view.kind === 'transfer' ? { requestId: view.requestId } : {}),
        sncastNetwork: this.options.sncastNetwork,
        cancelUrlTemplate: this.options.cancelUrlTemplate,
        why: why ?? (this.guardianStatus === 'mismatch' ? 'guardian-inactive' : 'no-guardian-key'),
      },
      this.options.language,
    );
  }

  // ------------------------------------------------------------------------- helpers

  private explainInput(view: TransferAlertView): ExplainInput {
    return {
      lang: this.options.language,
      requestId: view.requestId,
      amount: formatAmount(view.amount, view.decimals),
      symbol: view.symbol,
      vault: view.vault,
      token: view.token,
      recipient: view.to,
      secondsLeft: Math.max(0, view.executableAt - this.clock()),
      score: view.score,
      level: view.level,
      signals: view.reasons,
      autoCancelled: view.autoCancel !== undefined,
      guardianCanCancel: this.guardianStatus === 'active',
    };
  }

  private reasonLines(assessment: RiskAssessment, symbol: string, decimals: number) {
    const ctx = { symbol, formatAmount: (amount: bigint) => formatUnits(amount, decimals) };
    return assessment.reasons.map((reason) => ({
      points: reason.points,
      text: reasonText(reason, ctx, this.options.language),
    }));
  }

  private openTransfers(): Array<AlertRecord & { view: TransferAlertView }> {
    return Object.values(this.state.alerts).filter(
      (record): record is AlertRecord & { view: TransferAlertView } =>
        record.view.kind === 'transfer' &&
        (record.view.status === 'pending' || record.view.status === 'auto-cancel-failed'),
    );
  }

  private pendingAmountForToken(token: Address): bigint {
    let total = 0n;
    for (const record of this.openTransfers()) {
      if (record.view.token === token) total += BigInt(record.view.amount);
    }
    return total;
  }

  private who(address: Address): Canceller {
    if (address === this.deps.adapter.guardian?.address || address === this.settings.guardian) return 'guardian';
    if (address === this.settings.owner) return 'owner';
    return 'other';
  }

  private guardianStatusFromSettings(): void {
    const ours = this.deps.adapter.guardian?.address;
    if (ours) this.guardianStatus = ours === this.settings.guardian ? 'active' : 'mismatch';
  }

  private async blockTime(blockNumber: number): Promise<number> {
    try {
      return await this.deps.adapter.getBlockTimestamp(blockNumber);
    } catch {
      return this.clock();
    }
  }

  private ctx(): RenderContext {
    return { lang: this.options.language, timeZone: this.options.timeZone, now: this.clock() };
  }

  private failure(error: unknown): string {
    const prefix = this.options.language === 'tr' ? 'İptal gönderilemedi' : 'Cancel failed';
    return `${prefix}: ${userSafeError(this.safeError(error))}`;
  }

  private safeError(error: unknown): string {
    return errorMessage(error, this.options.secrets ?? []);
  }

  private track(task: Promise<void>): void {
    const tracked = task.catch((error: unknown) => {
      this.log.error('background task failed', { error: this.safeError(error) });
    });
    this.tasks.add(tracked);
    void tracked.finally(() => this.tasks.delete(tracked));
  }

  private save(): Promise<void> {
    return this.deps.store.save(this.state);
  }

  private assertStarted(): void {
    if (!this.started) throw new Error('GuardianService.start() has not been called');
  }
}

function isClosedAlert(record: AlertRecord): boolean {
  const { status } = record.view;
  return status === 'executed' || status === 'cancelled' || status === 'applied' || status === 'superseded';
}
