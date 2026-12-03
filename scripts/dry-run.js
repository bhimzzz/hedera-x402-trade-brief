import { spawn } from 'child_process';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { startMockFacilitator } from './mock-facilitator.js';

/**
 * End-to-end dry-run: mock facilitator + real service + real agent.
 *
 * Everything runs the production code paths — the service's @x402/express
 * payment middleware, the real ExactHederaScheme on both sides, and a real
 * ECDSA-signed Hedera TransferTransaction built by @x402/hedera. Only the
 * facilitator (settlement transport) is local, and the agent signs with an
 * ephemeral key for a placeholder account. No real accounts, no network
 * calls to Hedera, nothing settles on-chain.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVICE_PORT = 14021;
const SERVICE_URL = `http://127.0.0.1:${SERVICE_PORT}`;

const { server: mockFacilitator, url: facilitatorUrl } = await startMockFacilitator();
console.log(`🧪 Mock facilitator: ${facilitatorUrl}`);

const children = [];
function run(file, env, label) {
  const child = spawn(process.execPath, [resolve(root, file)], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => process.stdout.write(`[${label}] ${d}`));
  child.stderr.on('data', (d) => process.stderr.write(`[${label}] ${d}`));
  children.push(child);
  return child;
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

let exitCode = 0;
try {
  run('service/server.js', {
    PORT: String(SERVICE_PORT),
    SERVICE_ACCOUNT_ID: '0.0.8000002',
    FACILITATOR_URL: facilitatorUrl,
    // Pin the asset config: this dry-run exercises the USDC path, and the
    // project .env now carries the HBAR live config (asset 0.0.0), which
    // would otherwise leak into the service child via dotenv.
    USDC_TOKEN_ID: '0.0.429274',
    PRICE_ATOMIC: '10000',
  }, 'service');
  await waitForHealth();
  console.log('🧪 Service healthy — running agent…\n');

  // Run the agent once, with --hcs to exercise the receipt path too.
  const agentHcs = spawn(process.execPath, [resolve(root, 'agent/agent.js'), '--hcs'], {
    env: { ...process.env, DRY_RUN: '1', SERVICE_URL, AGENT_ACCOUNT_ID: '0.0.8000001' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(agentHcs);
  let out = '';
  agentHcs.stdout.on('data', (d) => { out += d; process.stdout.write(`[agent] ${d}`); });
  agentHcs.stderr.on('data', (d) => process.stderr.write(`[agent] ${d}`));
  const code = await new Promise((r) => agentHcs.on('exit', r));

  const checks = [
    ['agent exited 0', code === 0],
    ['brief received', out.includes('"product": "trade-brief"')],
    ['402 handled', out.includes('HTTP 402')],
    ['settlement tx printed', /Settled on hedera:testnet: tx 0\.0\.\d+@\d+\.\d+/.test(out)],
    ['HCS receipt (mock) printed', out.includes('[dry-run] Would submit HCS receipt')],
  ];
  console.log('\n🧪 Dry-run checks:');
  for (const [name, ok] of checks) console.log(`   ${ok ? '✓' : '✗'} ${name}`);
  if (checks.some(([, ok]) => !ok)) exitCode = 1;
} catch (err) {
  console.error('🧪 Dry-run failed:', err);
  exitCode = 1;
} finally {
  for (const c of children) c.kill();
  mockFacilitator.close();
}

console.log(exitCode === 0 ? '\n✅ DRY-RUN PASS — full x402 flow simulated end-to-end (mock facilitator, no real accounts).' : '\n✗ DRY-RUN FAILED');
process.exit(exitCode);
