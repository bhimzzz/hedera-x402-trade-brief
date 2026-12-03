import { spawn } from 'child_process';
import { mkdtemp, readFile, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { PrivateKey, Transaction } from '@hiero-ledger/sdk';
import { createClientHederaSigner } from '@x402/hedera';
import { ExactHederaScheme } from '@x402/hedera/exact/client';
import { x402Client } from '@x402/fetch';
import { startMockFacilitator, MOCK_FEE_PAYER } from './mock-facilitator.js';

/**
 * Acceptance test for the EXTERNAL-SIGNING flow (HBAR settlement config):
 *
 *   build-payment.js  (no private key anywhere in its environment)
 *     → sign-payment.js  (Node stand-in for sign.html; ephemeral key)
 *       → submit-payment.js  (wraps the signed tx in PAYMENT-SIGNATURE)
 *         → service /brief via the mock facilitator
 *
 * It also cross-checks the split construction against the real
 * @x402/hedera client scheme: a payload built by ExactHederaScheme with the
 * same key + requirements must carry identical transfers and the same
 * feePayer transaction-id origin as the split-built transaction.
 *
 * Everything else mirrors scripts/dry-run.js: real service, real scheme
 * code, mock facilitator transport, placeholder accounts, nothing on-chain.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVICE_PORT = 14031;
const SERVICE_URL = `http://127.0.0.1:${SERVICE_PORT}`;
const AGENT_ID = '0.0.8000001';
const SERVICE_ID = '0.0.8000002';
const PRICE = '10000000'; // 0.1 HBAR in tinybar

const ephemeralKey = PrivateKey.generateECDSA();
const tmp = await mkdtemp(join(tmpdir(), 'x402-split-'));
const requestPath = join(tmp, 'payment-request.json');
const signedPath = join(tmp, 'payment-signed.txt');
const splitEnvPath = join(tmp, 'split.env');
// NOTE: split.env deliberately contains NO private key of any kind —
// build-payment must succeed in this environment.
await writeFile(splitEnvPath, `AGENT_ACCOUNT_ID=${AGENT_ID}\n`, 'utf8');

const { server: mockFacilitator, url: facilitatorUrl } = await startMockFacilitator();
console.log(`🧪 Mock facilitator: ${facilitatorUrl}`);
console.log(`🧪 Split workdir: ${tmp}`);

const children = [];
function spawnTracked(file, args, env, label) {
  const child = spawn(process.execPath, [resolve(root, file), ...args], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  return child;
}

function runCapture(file, args, env, label) {
  return new Promise((resolvePromise) => {
    const child = spawnTracked(file, args, env, label);
    let out = '';
    child.stdout.on('data', (d) => { out += d; process.stdout.write(`[${label}] ${d}`); });
    child.stderr.on('data', (d) => process.stderr.write(`[${label}] ${d}`));
    const timer = setTimeout(() => child.kill('SIGKILL'), 90000);
    child.on('exit', (code) => { clearTimeout(timer); resolvePromise({ code, out }); });
  });
}

async function waitForHealth(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${SERVICE_URL}/health`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('Service did not become healthy in time');
}

function hbarTransferMap(tx) {
  const map = {};
  for (const [accountId, amount] of tx.hbarTransfers) {
    map[accountId.toString()] = amount.toTinybars().toString();
  }
  return map;
}

const checks = [];
const check = (name, ok) => checks.push([name, !!ok]);

let exitCode = 0;
try {
  spawnTracked('service/server.js', [], {
    ...process.env,
    PORT: String(SERVICE_PORT),
    SERVICE_ACCOUNT_ID: SERVICE_ID,
    FACILITATOR_URL: facilitatorUrl,
    USDC_TOKEN_ID: '0.0.0',
    PRICE_ATOMIC: PRICE,
  }, 'service');
  await waitForHealth();
  console.log('🧪 Service healthy — running split flow…\n');

  // ── Step 1: build (keyless) ─────────────────────────────────────────────
  const buildEnv = { ...process.env };
  delete buildEnv.AGENT_PRIVATE_KEY;
  delete buildEnv.SIGNER_PRIVATE_KEY;
  const build = await runCapture('scripts/build-payment.js', [], {
    ...buildEnv,
    ENV_FILE: splitEnvPath,
    SERVICE_URL,
    AGENT_ACCOUNT_ID: AGENT_ID,
    FACILITATOR_URL: facilitatorUrl,
    PAYMENT_REQUEST_PATH: requestPath,
  }, 'build');
  check('build-payment exited 0 with AGENT_PRIVATE_KEY unset', build.code === 0);

  const request = JSON.parse(await readFile(requestPath, 'utf8'));
  check(
    'payment-request summary (from/to/amount/feePayer)',
    request.from === AGENT_ID &&
      request.to === SERVICE_ID &&
      request.amount === PRICE &&
      request.asset === '0.0.0' &&
      request.feePayer === MOCK_FEE_PAYER,
  );

  const unsignedTx = Transaction.fromBytes(Buffer.from(request.unsignedTransaction, 'base64'));
  check(
    'unsigned tx: transfers match requirements, tx id originates from feePayer',
    hbarTransferMap(unsignedTx)[AGENT_ID] === `-${PRICE}` &&
      hbarTransferMap(unsignedTx)[SERVICE_ID] === PRICE &&
      unsignedTx.transactionId.accountId.toString() === MOCK_FEE_PAYER,
  );
  check(
    'unsigned tx carries no payer signature yet',
    ephemeralKey.publicKey.verifyTransaction(unsignedTx) === false,
  );

  // ── Equivalence with the real @x402/hedera scheme ───────────────────────
  const signer = createClientHederaSigner(AGENT_ID, ephemeralKey, { network: 'hedera:testnet' });
  // Spend controls off for the comparison client only: the stock client's
  // default spend controls reject non-default assets (HBAR 0.0.0 is not a
  // "default asset"), which is a selection policy, not part of the scheme's
  // transaction construction being cross-checked here.
  const client = new x402Client()
    .setSpendControls(false)
    .register('hedera:testnet', new ExactHederaScheme(signer));
  const schemePayload = await client.createPaymentPayload(request.paymentRequired);
  const schemeTx = Transaction.fromBytes(Buffer.from(schemePayload.payload.transaction, 'base64'));
  check(
    'split construction matches @x402/hedera scheme (transfers + feePayer origin + accepted)',
    JSON.stringify(hbarTransferMap(schemeTx)) === JSON.stringify(hbarTransferMap(unsignedTx)) &&
      schemeTx.transactionId.accountId.toString() === unsignedTx.transactionId.accountId.toString() &&
      JSON.stringify(schemePayload.accepted) === JSON.stringify(request.accepted),
  );

  // ── Step 2: sign (simulating sign.html) ─────────────────────────────────
  const sign = await runCapture('scripts/sign-payment.js', [], {
    ...process.env,
    SIGNER_PRIVATE_KEY: ephemeralKey.toStringRaw(),
    PAYMENT_REQUEST_PATH: requestPath,
    PAYMENT_SIGNED_PATH: signedPath,
  }, 'sign');
  check('sign-payment exited 0 + signature verified', sign.code === 0 && sign.out.includes('Signature verified'));

  const signedB64 = (await readFile(signedPath, 'utf8')).trim();
  const signedTx = Transaction.fromBytes(Buffer.from(signedB64, 'base64'));
  check('signed tx verifies against the payer key', ephemeralKey.publicKey.verifyTransaction(signedTx) === true);

  // ── Step 3: submit ──────────────────────────────────────────────────────
  const submit = await runCapture('scripts/submit-payment.js', [], {
    ...process.env,
    SERVICE_URL,
    PAYMENT_REQUEST_PATH: requestPath,
    PAYMENT_SIGNED_PATH: signedPath,
  }, 'submit');
  check('submit-payment exited 0', submit.code === 0);
  check('brief received', submit.out.includes('"product": "trade-brief"'));
  check(
    'settlement tx printed',
    /Settled on hedera:testnet: tx 0\.0\.\d+@\d+\.\d+/.test(submit.out),
  );
} catch (err) {
  console.error('🧪 Split dry-run failed:', err);
  exitCode = 1;
} finally {
  for (const c of children) c.kill();
  mockFacilitator.close();
}

console.log('\n🧪 Split-flow checks:');
for (const [name, ok] of checks) console.log(`   ${ok ? '✓' : '✗'} ${name}`);
if (checks.some(([, ok]) => !ok)) exitCode = 1;

console.log(exitCode === 0
  ? '\n✅ SPLIT DRY-RUN PASS — build (keyless) → sign (external) → submit works end-to-end.'
  : '\n✗ SPLIT DRY-RUN FAILED');
process.exit(exitCode);
