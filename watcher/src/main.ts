/**
 * Entry point: `npm start`. Reads configuration from the environment (and `.env` if present),
 * then runs two loops until SIGINT/SIGTERM: chain polling and Telegram long polling.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { FileAlertFeed } from './alerts/feed.js';
import { StarknetVaultAdapter } from './chain/starknet-adapter.js';
import { ConfigError, describeConfig, loadConfig, secretsOf, type WatcherConfig } from './config.js';
import { createExplainer } from './explain/explainer.js';
import { createLogger, errorMessage } from './log.js';
import { TelegramApiError, TelegramClient, TelegramNotifier, TelegramPoller } from './notify/telegram.js';
import { GuardianService, SafetyError } from './service.js';
import { JsonStateStore } from './state/store.js';

/** Filled once the configuration is read, so even a fatal error is printed without secrets. */
let knownSecrets: string[] = [];

async function main(): Promise<number> {
  if (existsSync('.env')) process.loadEnvFile('.env');

  let config: WatcherConfig;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`Configuration error: ${error.message}`);
      return 2;
    }
    throw error;
  }
  const secrets = secretsOf(config);
  knownSecrets = secrets;
  const log = createLogger({ level: config.logLevel, secrets });
  log.info('starting L1 Guardian watcher', describeConfig(config));
  for (const warning of config.warnings) log.warn(warning);

  const telegram = new TelegramClient(config.telegram.botToken);
  try {
    const me = await telegram.getMe();
    log.info('telegram bot ready', { username: me.username ?? me.id });
  } catch (error) {
    if (error instanceof TelegramApiError && (error.code === 401 || error.code === 404)) {
      log.error('Telegram rejected TELEGRAM_BOT_TOKEN');
      return 2;
    }
    log.warn('telegram not reachable yet; continuing', { error: errorMessage(error, secrets) });
  }

  const adapter = new StarknetVaultAdapter({
    rpcUrl: config.rpcUrl,
    ...(config.rpcFallbackUrls.length > 0 ? { rpcFallbackUrls: config.rpcFallbackUrls } : {}),
    vaultAddress: config.vaultAddress,
    network: config.network,
    ...(config.startBlock !== undefined ? { startBlock: config.startBlock } : {}),
    ...(config.guardian ? { guardian: config.guardian } : {}),
    ...(config.explorerTxUrlTemplate ? { txUrlTemplate: config.explorerTxUrlTemplate } : {}),
    onDecodeError: (error) => log.warn('undecodable vault event', { error: error.message }),
    onRpcFailover: (fromIndex, toIndex, error) =>
      log.warn('RPC failover triggered', { fromIndex, toIndex, error: errorMessage(error, secrets) }),
  });
  const service = new GuardianService(
    {
      adapter,
      notifier: new TelegramNotifier(telegram, config.telegram.chatId),
      explainer: createExplainer({
        apiKey: config.anthropicApiKey,
        ...(config.anthropicModel ? { model: config.anthropicModel } : {}),
        log,
      }),
      store: new JsonStateStore(join(config.dataDir, `state-${config.vaultAddress.slice(2, 14)}.json`)),
      log,
      alertFeed: config.alertFeedFile ? new FileAlertFeed(config.alertFeedFile) : undefined,
      trustedTeams: config.trustedTeams,
    },
    {
      language: config.language,
      timeZone: config.timeZone,
      activeHours: config.activeHours,
      autoCancel: config.autoCancel,
      sncastNetwork: config.sncastNetwork,
      cancelUrlTemplate: config.cancelUrlTemplate,
      secrets,
      networkName: config.network,
    },
  );

  try {
    await service.start();
  } catch (error) {
    if (error instanceof SafetyError) {
      log.error(`refusing to start: ${error.message}`);
      return 3;
    }
    throw error;
  }

  const controller = new AbortController();
  const stop = () => {
    log.info('stopping');
    controller.abort();
    service.stop();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  let exitCode = 0;
  const poller = new TelegramPoller(
    telegram,
    config.telegram.chatId,
    {
      onCallback: (press) => service.handleCallback(press),
      onCommand: (command, ref) => service.handleCommand(command, ref),
    },
    {
      log,
      offset: service.telegramOffset,
      onOffset: (offset) => {
        service.setTelegramOffset(offset).catch((error: unknown) => {
          log.error('could not save telegram offset', { error: errorMessage(error, secrets) });
        });
      },
      rejectedText: config.language === 'tr' ? 'Yetkisiz.' : 'Not authorized.',
    },
  );

  let lastHeartbeatMs = 0;
  const pingHeartbeat = async () => {
    if (!config.heartbeatUrl) return;
    const nowMs = Date.now();
    if (nowMs - lastHeartbeatMs < config.heartbeatIntervalSec * 1_000) return;
    try {
      const response = await fetch(config.heartbeatUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(8_000),
      });
      if (response.ok) {
        lastHeartbeatMs = nowMs;
      } else {
        log.warn('heartbeat webhook returned non-2xx', { status: response.status });
      }
    } catch (error) {
      log.warn('heartbeat ping failed', { error: errorMessage(error, secrets) });
    }
  };

  const chainLoop = async () => {
    let failures = 0;
    while (!controller.signal.aborted) {
      try {
        await service.tick();
        failures = 0;
        await pingHeartbeat();
      } catch (error) {
        failures += 1;
        log.error('poll failed', { error: errorMessage(error, secrets), failures });
      }
      const waitMs = failures === 0 ? config.pollIntervalMs : Math.min(config.pollIntervalMs * 2 ** failures, 300_000);
      await sleep(waitMs, undefined, { signal: controller.signal }).catch(() => {});
    }
  };
  const telegramLoop = poller.run(controller.signal).catch((error: unknown) => {
    log.error(errorMessage(error, secrets));
    exitCode = 1;
    controller.abort();
    service.stop();
  });

  await Promise.all([chainLoop(), telegramLoop]);
  await service.settle();
  return exitCode;
}

process.on('unhandledRejection', (reason: unknown) => {
  console.error(`unhandled rejection: ${errorMessage(reason, knownSecrets)}`);
  process.exitCode = 1;
});

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`fatal: ${errorMessage(error, knownSecrets)}`);
    process.exitCode = 1;
  },
);
