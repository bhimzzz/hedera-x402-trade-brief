import { config } from 'dotenv';
import { existsSync } from 'fs';
import { readFile } from 'fs/promises';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { decodePaymentResponseHeader } from '@x402/fetch';

/**
 * External-signing step 3 of 3 — SUBMIT (no private key involved).
 *
 * Wraps a signed Hedera transaction (produced by sign.html on the payer's
 * phone, or by scripts/sign-payment.js in tests) into the x402
 * PAYMENT-SIGNATURE header EXACTLY as the stock client does:
 *
 *   @x402/hedera ExactHederaScheme.createCryptoTransferPayload returns
 *     { x402Version, payload: { transaction } }
 *   @x402/core x402Client.createPaymentPayload wraps it (v2) as
 *     { x402Version, payload, extensions: paymentRequired.extensions,
 *       resource: paymentRequired.resource, accepted: <selected requirements> }
 *   @x402/core x402HTTPClient.encodePaymentSignatureHeader sends it as
 *     PAYMENT-SIGNATURE: base64(JSON.stringify(paymentPayload))
 *
 * The paymentRequired/accepted context comes from payment-request.json
 * (written by build-payment.js). Then this script calls the service's /brief
 * with the header, prints the brief, and decodes PAYMENT-RESPONSE for the
 * settlement transaction id + HashScan link (same format as agent/agent.js).
 *
 * Usage: npm run submit-payment [-- <signed-base64 | path-to-file>]
 * Env:   SERVICE_URL (overrides the URL stored in payment-request.json),
 *        PAYMENT_REQUEST_PATH, PAYMENT_SIGNED_PATH, ENV_FILE.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
config({ path: process.env.ENV_FILE ?? resolve(root, '.env') });

const REQUEST_PATH = process.env.PAYMENT_REQUEST_PATH ?? resolve(root, 'payment-request.json');
const DEFAULT_SIGNED_PATH = process.env.PAYMENT_SIGNED_PATH ?? resolve(root, 'payment-signed.txt');

async function loadSignedBase64() {
  const arg = process.argv[2];
  if (arg && existsSync(arg)) return (await readFile(arg, 'utf8')).trim();
  if (arg && arg.length > 100) return arg.trim(); // raw base64 passed directly
  if (arg) throw new Error(`Argument is neither an existing file nor a base64 transaction: ${arg.slice(0, 60)}…`);
  return (await readFile(DEFAULT_SIGNED_PATH, 'utf8')).trim();
}

async function main() {
  const request = JSON.parse(await readFile(REQUEST_PATH, 'utf8'));
  const { paymentRequired, accepted } = request;
  if (!paymentRequired || !accepted) {
    throw new Error(`${REQUEST_PATH} is missing paymentRequired/accepted — re-run npm run build-payment`);
  }
  const signedB64 = await loadSignedBase64();
  const serviceUrl = (process.env.SERVICE_URL ?? request.serviceUrl ?? 'http://localhost:4021').replace(/\/+$/, '');

  // Rebuild the payload with the same shape/key order as x402Client.
  const paymentPayload = {
    x402Version: paymentRequired.x402Version,
    payload: { transaction: signedB64 },
    extensions: paymentRequired.extensions,
    resource: paymentRequired.resource,
    accepted,
  };
  const header = Buffer.from(JSON.stringify(paymentPayload), 'utf8').toString('base64');

  console.log(`📤 Submitting signed payment to ${serviceUrl}/brief …`);
  const res = await fetch(`${serviceUrl}/brief`, {
    headers: { 'PAYMENT-SIGNATURE': header },
  });
  if (!res.ok) {
    throw new Error(`Brief request failed: HTTP ${res.status} — ${await res.text()}`);
  }
  const brief = await res.json();
  console.log('\n📰 TRADE BRIEF');
  console.log(JSON.stringify(brief, null, 2));

  let settlement = null;
  const responseHeader = res.headers.get('PAYMENT-RESPONSE') ?? res.headers.get('X-PAYMENT-RESPONSE');
  if (responseHeader) {
    try {
      settlement = decodePaymentResponseHeader(responseHeader);
    } catch { /* header present but undecodable — non-fatal */ }
  }
  if (settlement?.transaction) {
    console.log(`\n✅ Settled on ${settlement.network}: tx ${settlement.transaction}`);
    console.log(`   HashScan: https://hashscan.io/testnet/transaction/${settlement.transaction.replace('@', '-')}`);
  } else {
    console.log('\n✅ Paid — no settlement header returned.');
  }
}

main().catch((err) => {
  console.error('✗ submit-payment failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
