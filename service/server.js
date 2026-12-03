import { config } from 'dotenv';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import { paymentMiddleware } from '@x402/express';
import { createResourceServer } from './x402.js';
import { buildBrief } from './brief.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: resolve(__dirname, '../.env') });

const PORT = parseInt(process.env.PORT ?? '4021', 10);
const NETWORK = 'hedera:testnet';
const USDC_TOKEN_ID = process.env.USDC_TOKEN_ID ?? '0.0.429274'; // testnet USDC (HTS)
const PRICE_ATOMIC = process.env.PRICE_ATOMIC ?? '10000'; // 0.01 USDC @ 6 decimals
const SERVICE_ACCOUNT_ID = process.env.SERVICE_ACCOUNT_ID ?? '';
const FACILITATOR_URL = process.env.FACILITATOR_URL ?? 'https://api.testnet.blocky402.com';

if (!SERVICE_ACCOUNT_ID) {
  console.error('✗ SERVICE_ACCOUNT_ID is required (see .env.example)');
  process.exit(1);
}

const app = express();
app.use(express.json());

// --- Service discovery card (ungated) -------------------------------------
app.get('/.well-known/agent-service.json', (_req, res) => {
  res.json({
    name: 'hedera-trade-brief',
    description:
      'x402-gated trade brief service. Pay per call in testnet USDC on Hedera via the exact scheme; settled by a facilitator.',
    version: '1',
    network: NETWORK,
    scheme: 'exact',
    asset: USDC_TOKEN_ID,
    assetSymbol: 'USDC (Hedera testnet)',
    priceAtomic: PRICE_ATOMIC,
    priceDisplay: '0.01 USDC',
    payTo: SERVICE_ACCOUNT_ID,
    facilitator: FACILITATOR_URL,
    endpoints: { brief: '/brief', health: '/health' },
  });
});

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', network: NETWORK, asset: USDC_TOKEN_ID, port: PORT });
});

// --- Browser agent page (ungated, static single file) ---------------------
// The single-page browser agent: it runs the whole x402 flow client-side
// (discover → 402 → build + sign in-page → paid retry) so the payer's key
// never leaves their device and no chat round-trip is needed inside the
// transaction's ~120 s validity window.
app.get('/agent.html', (_req, res) => {
  res.sendFile(resolve(__dirname, '../agent.html'));
});

// --- x402 payment gate -----------------------------------------------------
app.use(
  paymentMiddleware(
    {
      'GET /brief': {
        accepts: [
          {
            scheme: 'exact',
            // Explicit AssetAmount: 10000 atomic units of the HTS USDC token.
            price: { amount: PRICE_ATOMIC, asset: USDC_TOKEN_ID },
            network: NETWORK,
            payTo: SERVICE_ACCOUNT_ID,
          },
        ],
        description: 'One trade brief — pay per call',
        mimeType: 'application/json',
      },
    },
    createResourceServer(),
  ),
);

// --- The paid resource -----------------------------------------------------
app.get('/brief', (_req, res) => {
  res.json(buildBrief());
});

app.listen(PORT, () => {
  console.log(`🚀 Trade-brief service on http://localhost:${PORT}`);
  console.log(`   GET /brief — 402-gated, ${PRICE_ATOMIC} atomic USDC (${USDC_TOKEN_ID}) on ${NETWORK}`);
  console.log(`   payTo: ${SERVICE_ACCOUNT_ID} · facilitator: ${FACILITATOR_URL}`);
  console.log(`   Discovery: http://localhost:${PORT}/.well-known/agent-service.json`);
});
