import { config } from 'dotenv';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { PrivateKey } from '@hiero-ledger/sdk';
import { createClientHederaSigner } from '@x402/hedera';
import { ExactHederaScheme } from '@x402/hedera/exact/client';
import { wrapFetchWithPayment, x402Client, decodePaymentResponseHeader } from '@x402/fetch';
import { submitReceipt } from './hcs.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: resolve(__dirname, '../.env') });

const DRY_RUN = process.env.DRY_RUN === '1';
const SERVICE_URL = (process.env.SERVICE_URL ?? 'http://localhost:4021').replace(/\/+$/, '');
const WANT_HCS = process.argv.includes('--hcs');

/**
 * Agent credentials. Live mode: real testnet ECDSA account from env.
 * Dry-run: an ephemeral ECDSA key + placeholder account id — the payment is
 * still built and signed by the real @x402/hedera client code (signing a
 * Hedera transaction is fully offline); only the facilitator is mocked.
 */
function loadCredentials() {
  if (DRY_RUN) {
    return {
      accountId: process.env.AGENT_ACCOUNT_ID ?? '0.0.8000001',
      privateKey: PrivateKey.generateECDSA(),
    };
  }
  const accountId = process.env.AGENT_ACCOUNT_ID;
  const key = process.env.AGENT_PRIVATE_KEY;
  if (!accountId || !key) {
    console.error('✗ AGENT_ACCOUNT_ID and AGENT_PRIVATE_KEY are required (see .env.example)');
    process.exit(1);
  }
  return { accountId, privateKey: PrivateKey.fromStringECDSA(key) };
}

async function main() {
  const { accountId, privateKey } = loadCredentials();
  console.log(`🤖 Agent account: ${accountId}${DRY_RUN ? ' (dry-run, ephemeral key)' : ''}`);

  // 1) Discover the service.
  const cardRes = await fetch(`${SERVICE_URL}/.well-known/agent-service.json`);
  if (!cardRes.ok) throw new Error(`Discovery failed: HTTP ${cardRes.status}`);
  const card = await cardRes.json();
  console.log(`🔎 Discovered service "${card.name}": ${card.priceDisplay} per call on ${card.network}, asset ${card.asset}, payTo ${card.payTo}`);

  // 2) Build the x402 client with a Hedera signer (mirrors the reference PoC).
  const signer = createClientHederaSigner(accountId, privateKey, { network: 'hedera:testnet' });
  const client = new x402Client().register('hedera:testnet', new ExactHederaScheme(signer));

  const loggingFetch = async (input, init) => {
    const req = new Request(input, init);
    const isRetry = req.headers.has('PAYMENT-SIGNATURE') || req.headers.has('X-PAYMENT');
    const res = await fetch(req);
    if (!isRetry && res.status === 402) console.log('💳 HTTP 402 — payment required; building + signing Hedera transfer…');
    if (isRetry) console.log('📤 Retrying with PAYMENT-SIGNATURE header (facilitator verifies + settles)…');
    return res;
  };
  const paidFetch = wrapFetchWithPayment(loggingFetch, client);

  // 3) Call the gated endpoint; the wrapper pays automatically on 402.
  const res = await paidFetch(`${SERVICE_URL}${card.endpoints.brief}`);
  if (!res.ok) throw new Error(`Brief request failed: HTTP ${res.status} — ${await res.text()}`);
  const brief = await res.json();

  console.log('\n📰 TRADE BRIEF');
  console.log(JSON.stringify(brief, null, 2));

  // 4) Settlement proof from the PAYMENT-RESPONSE header.
  let settlement = null;
  const header = res.headers.get('PAYMENT-RESPONSE') ?? res.headers.get('X-PAYMENT-RESPONSE');
  if (header) {
    try {
      settlement = decodePaymentResponseHeader(header);
    } catch { /* header present but undecodable — non-fatal */ }
  }
  if (settlement?.transaction) {
    console.log(`\n✅ Settled on ${settlement.network}: tx ${settlement.transaction}`);
    console.log(`   HashScan: https://hashscan.io/testnet/transaction/${settlement.transaction.replace('@', '-')}`);
  } else {
    console.log('\n✅ Paid — no settlement header returned.');
  }

  // 5) Stretch: HCS audit-trail receipt.
  if (WANT_HCS) {
    const receipt = {
      kind: 'x402-payment-receipt',
      service: card.name,
      payer: accountId,
      payTo: card.payTo,
      amountAtomic: card.priceAtomic,
      asset: card.asset,
      network: card.network,
      settlementTx: settlement?.transaction ?? null,
      at: new Date().toISOString(),
    };
    if (DRY_RUN) {
      console.log(`📝 [dry-run] Would submit HCS receipt to topic ${process.env.HCS_TOPIC_ID ?? '0.0.8000999'}: ${JSON.stringify(receipt)}`);
    } else if (process.env.HCS_TOPIC_ID) {
      const hcsTx = await submitReceipt({
        accountId,
        privateKey: process.env.AGENT_PRIVATE_KEY,
        topicId: process.env.HCS_TOPIC_ID,
        receipt,
      });
      console.log(`📝 HCS receipt submitted to topic ${process.env.HCS_TOPIC_ID}: tx ${hcsTx}`);
    } else {
      console.log('📝 --hcs given but HCS_TOPIC_ID is not set; skipping receipt.');
    }
  }
}

main().catch((err) => {
  console.error('✗ Agent failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
