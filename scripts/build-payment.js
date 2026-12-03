import { config } from 'dotenv';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { writeFile } from 'fs/promises';
import {
  AccountId,
  Client,
  Hbar,
  TokenId,
  Transaction,
  TransactionId,
  TransferTransaction,
} from '@hiero-ledger/sdk';

/**
 * External-signing step 1 of 3 — BUILD (no private key involved).
 *
 * Fetches the live service's x402 402 response, selects the hedera:testnet
 * `exact` requirements (whose extra.feePayer the resource server enriched
 * from the facilitator's /supported), and builds + freezes the
 * TransferTransaction EXACTLY the way @x402/hedera's client signer does in
 * createClientHederaSigner().createPartiallySignedTransferTransaction
 * (node_modules/@x402/hedera/dist/esm/index.mjs):
 *
 *   tx = new TransferTransaction()
 *   HBAR asset ("0.0.0"): addHbarTransfer(payer, -amount) + addHbarTransfer(payTo, +amount)
 *   HTS asset:            addTokenTransfer(token, payer, -amount) + addTokenTransfer(token, payTo, +amount)
 *   tx.setTransactionId(TransactionId.generate(feePayerAccountId))
 *   tx.freezeWith(Client.forTestnet())
 *
 * The only difference from the library signer is that this script stops
 * before `tx.sign(privateKey)`: it serializes the frozen UNSIGNED
 * transaction to payment-request.json so the payer can sign it on another
 * device (sign.html). This script never reads AGENT_PRIVATE_KEY and runs
 * fine with it unset.
 *
 * Env: SERVICE_URL, AGENT_ACCOUNT_ID (required), FACILITATOR_URL (fallback
 * feePayer source + reporting), PAYMENT_REQUEST_PATH, ENV_FILE.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
config({ path: process.env.ENV_FILE ?? resolve(root, '.env') });

const SERVICE_URL = (process.env.SERVICE_URL ?? 'http://localhost:4021').replace(/\/+$/, '');
const AGENT_ACCOUNT_ID = process.env.AGENT_ACCOUNT_ID;
const FACILITATOR_URL = (process.env.FACILITATOR_URL ?? '').replace(/\/+$/, '');
const OUT_PATH = process.env.PAYMENT_REQUEST_PATH ?? resolve(root, 'payment-request.json');
const NETWORK = 'hedera:testnet';

if (!AGENT_ACCOUNT_ID) {
  console.error('✗ AGENT_ACCOUNT_ID is required (the payer account id — public, not a key)');
  process.exit(1);
}

function decodeHeader(b64) {
  return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
}

/** Best-effort feePayer lookup from the facilitator's /supported kinds. */
async function feePayerFromSupported() {
  if (!FACILITATOR_URL) return null;
  try {
    const res = await fetch(`${FACILITATOR_URL}/supported`);
    if (!res.ok) return null;
    const data = await res.json();
    const kind = (data.kinds ?? []).find((k) => k.scheme === 'exact' && k.network === NETWORK);
    return typeof kind?.extra?.feePayer === 'string' ? kind.extra.feePayer : null;
  } catch {
    return null;
  }
}

async function main() {
  // 1) Get the 402 + payment requirements from the live service.
  const res = await fetch(`${SERVICE_URL}/brief`);
  if (res.status !== 402) {
    throw new Error(`Expected HTTP 402 from ${SERVICE_URL}/brief, got ${res.status} — is the service running?`);
  }
  const header = res.headers.get('PAYMENT-REQUIRED');
  if (!header) throw new Error('402 response is missing the PAYMENT-REQUIRED header');
  const paymentRequired = decodeHeader(header);

  // Mirror x402Client.selectPaymentRequirements: the agent registers only
  // hedera:testnet + exact, so pick that entry from accepts[].
  const accepted = (paymentRequired.accepts ?? []).find(
    (a) => a.scheme === 'exact' && a.network === NETWORK,
  );
  if (!accepted) throw new Error(`No exact/${NETWORK} entry in the 402 accepts[]`);

  // 2) feePayer: the 402's extra.feePayer (enriched by the server scheme
  //    from /supported) wins; /supported is only a fallback.
  let feePayer = accepted.extra?.feePayer;
  let feePayerSource = '402 payment requirements';
  if (typeof feePayer !== 'string') {
    feePayer = await feePayerFromSupported();
    feePayerSource = 'facilitator /supported';
  }
  if (typeof feePayer !== 'string') {
    throw new Error('feePayer not found in the 402 requirements or facilitator /supported');
  }

  // 3) Build + freeze the transfer — line-for-line the @x402/hedera signer
  //    construction, minus the signing step.
  const amount = BigInt(accepted.amount);
  if (amount <= 0n) throw new Error('amount must be greater than zero');
  const payer = AccountId.fromString(AGENT_ACCOUNT_ID);
  const payTo = AccountId.fromString(accepted.payTo);
  const tx = new TransferTransaction();
  if (accepted.asset === '0.0.0') {
    tx.addHbarTransfer(payer, Hbar.fromTinybars((-amount).toString()));
    tx.addHbarTransfer(payTo, Hbar.fromTinybars(amount.toString()));
  } else {
    const tokenId = TokenId.fromString(accepted.asset);
    tx.addTokenTransfer(tokenId, payer, -amount);
    tx.addTokenTransfer(tokenId, payTo, amount);
  }
  tx.setTransactionId(TransactionId.generate(AccountId.fromString(feePayer)));
  const client = Client.forTestnet();
  try {
    tx.freezeWith(client);
  } finally {
    client.close();
  }

  // 4) Summarize from the frozen transaction itself (source of truth).
  const unsignedTransaction = Buffer.from(tx.toBytes()).toString('base64');
  const check = Transaction.fromBytes(Buffer.from(unsignedTransaction, 'base64'));
  if (!(check instanceof TransferTransaction)) throw new Error('built transaction is not a TransferTransaction');
  const validStartSec = Number(tx.transactionId.validStart.seconds.toString());
  const validStartNanos = Number(tx.transactionId.validStart.nanos.toString());
  const validDurationSeconds = Number(tx.transactionValidDuration ?? 120);
  const expiresAt = new Date(validStartSec * 1000 + Math.floor(validStartNanos / 1e6) + validDurationSeconds * 1000);

  const request = {
    kind: 'hedera-x402-external-signing-request',
    version: 1,
    createdAt: new Date().toISOString(),
    serviceUrl: SERVICE_URL,
    resourceUrl: `${SERVICE_URL}/brief`,
    network: NETWORK,
    scheme: accepted.scheme,
    asset: accepted.asset,
    assetName: accepted.asset === '0.0.0' ? 'HBAR' : `HTS token ${accepted.asset}`,
    from: AGENT_ACCOUNT_ID,
    to: accepted.payTo,
    amount: accepted.amount,
    amountTinybar: accepted.asset === '0.0.0' ? accepted.amount : undefined,
    feePayer,
    transactionId: tx.transactionId.toString(),
    nodeAccountIds: tx.nodeAccountIds.map((id) => id.toString()),
    validStart: new Date(validStartSec * 1000 + Math.floor(validStartNanos / 1e6)).toISOString(),
    validDurationSeconds,
    expiresAt: expiresAt.toISOString(),
    unsignedTransaction,
    // Full 402 context so submit-payment.js can rebuild the PAYMENT-SIGNATURE
    // header exactly as the x402 client would.
    paymentRequired,
    accepted,
  };
  await writeFile(OUT_PATH, `${JSON.stringify(request, null, 2)}\n`, 'utf8');

  console.log('🧾 Payment request built (UNSIGNED — no private key used or needed)');
  console.log(`   Service : ${SERVICE_URL}/brief`);
  console.log(`   From    : ${request.from} (agent / payer)`);
  console.log(`   To      : ${request.to} (service / payTo)`);
  console.log(`   Amount  : ${request.amount} ${request.asset === '0.0.0' ? 'tinybar (0.1 HBAR)' : `atomic units of ${request.asset}`}`);
  console.log(`   Asset   : ${request.asset} (${request.assetName}) on ${NETWORK}`);
  console.log(`   FeePayer: ${feePayer} (from ${feePayerSource}; generates the transaction id)`);
  console.log(`   Tx id   : ${request.transactionId}`);
  console.log(`   Expires : ${request.expiresAt} (${validDurationSeconds}s validity — sign promptly, or re-run this script)`);
  console.log(`   Written : ${OUT_PATH}`);
  console.log('\nNext: open sign.html, paste this file\'s contents, sign with the agent key on that device,');
  console.log('save the signed transaction to payment-signed.txt, then run: npm run submit-payment');
}

main().catch((err) => {
  console.error('✗ build-payment failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
