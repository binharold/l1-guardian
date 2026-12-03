/**
 * Tooling for the Vigilance MVP: a security team creates an ed25519 key pair and signs alerts
 * into a local feed file that the watcher reads (ALERT_FEED_FILE).
 *
 *   npm run sign-alert -- keygen --team demo-team --out ./demo-team.pem
 *   npm run sign-alert -- sign --key ./demo-team.pem --team demo-team --id drainer-1 \
 *       --severity critical --title "Drainer wallet" --address 0x... --feed ./alerts.json
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { rawPublicKey, signAlert, verifyAlert, type SecurityAlertPayload } from '../src/alerts/feed.js';
import { normalizeAddress } from '../src/chain/encoding.js';

const USAGE = `Usage:
  sign-alert keygen --team <name> --out <private-key.pem>
  sign-alert sign --key <private-key.pem> --team <name> --id <id> --severity <low|medium|high|critical>
                  --title <text> [--description <text>] [--address 0x..]... [--token 0x..]...
                  [--expires-in <seconds, default 86400>] --feed <alerts.json>`;

const TEAM_RE = /^[a-z0-9][a-z0-9_.-]{0,39}$/;

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      team: { type: 'string' },
      out: { type: 'string' },
      key: { type: 'string' },
      id: { type: 'string' },
      severity: { type: 'string' },
      title: { type: 'string' },
      description: { type: 'string' },
      address: { type: 'string', multiple: true },
      token: { type: 'string', multiple: true },
      'expires-in': { type: 'string' },
      feed: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help || !command) {
    console.log(USAGE);
    return;
  }

  if (command === 'keygen') {
    if (!values.team || !values.out) throw new Error(USAGE);
    if (!TEAM_RE.test(values.team)) {
      throw new Error('invalid --team: use 1-40 lowercase letters, digits, dots, underscores or hyphens');
    }
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    // 'wx': never overwrite an existing key file.
    await writeFile(values.out, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' });
    console.log(`Private key written to ${values.out} (keep it secret, do not commit it).`);
    console.log('Users who trust this team add to their .env:');
    console.log(`SECURITY_TEAM_KEYS=${values.team}=${rawPublicKey(publicKey)}`);
    return;
  }

  if (command === 'sign') {
    const { key, team, id, severity, title, feed } = values;
    if (!key || !team || !id || !severity || !title || !feed) throw new Error(USAGE);
    if (!['low', 'medium', 'high', 'critical'].includes(severity)) throw new Error('invalid --severity');
    const expiresIn = values['expires-in'] === undefined ? 86_400 : Number(values['expires-in']);
    if (!Number.isSafeInteger(expiresIn) || expiresIn <= 0) {
      throw new Error('--expires-in must be a positive whole number of seconds');
    }
    const privateKey = createPrivateKey(await readFile(key, 'utf8'));
    const publicKey = createPublicKey(privateKey);
    const now = Math.floor(Date.now() / 1_000);
    const payload: SecurityAlertPayload = {
      version: 1,
      id,
      team,
      severity: severity as SecurityAlertPayload['severity'],
      title,
      ...(values.description ? { description: values.description } : {}),
      addresses: (values.address ?? []).map((a) => normalizeAddress(a)),
      tokens: (values.token ?? []).map((t) => normalizeAddress(t)),
      issuedAt: now,
      expiresAt: now + expiresIn,
    };
    const signed = signAlert(payload, privateKey);
    const check = verifyAlert(signed, new Map([[team, publicKey]]), now);
    if (!check.ok) throw new Error(`invalid alert payload: ${check.reason}`);

    let alerts: unknown[] = [];
    try {
      alerts = JSON.parse(await readFile(feed, 'utf8')) as unknown[];
      if (!Array.isArray(alerts)) throw new Error(`${feed} is not a JSON array`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    alerts.push(signed);
    const tmp = `${feed}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify(alerts, null, 2)}\n`);
      await rename(tmp, feed);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
    console.log(`Signed alert ${id} appended to ${feed} (public key ${rawPublicKey(publicKey)}).`);
    return;
  }

  throw new Error(USAGE);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
