# Hedera x402 Trade Brief — Agentic Payments on Hedera Testnet

An **x402-gated API service** that sells a short market/trade brief per call, and an
**autonomous agent** that discovers it, pays per call on **Hedera Testnet**
(x402 `exact` scheme, settled through a facilitator), receives the brief, and can
write a payment receipt to an **HCS topic** as an audit trail.

**Current configuration: HBAR settlement** — 0.1 HBAR per call (asset `0.0.0`,
`PRICE_ATOMIC=10000000`) through the **x402.org facilitator**. (The original USDC
configuration — HTS token `0.0.429274` via the Blocky402 facilitator — remains
available by changing `USDC_TOKEN_ID` / `PRICE_ATOMIC` / `FACILITATOR_URL`; see
Notes. It was dropped from the live config because the Circle testnet-USDC faucet
was unreachable for the user.)

**External signing:** the agent's private key never has to exist on the machine
running the agent. The primary live flow is the **browser agent** (`agent.html`):
one page on the user's phone runs the whole payment in a single click. A
three-step split flow — `build-payment` → `sign.html` (on the user's phone) →
`submit-payment` — remains as a fallback. See *Browser agent* and
*External signing* below.

Built for ETHGlobal **Agentic Markets** — Hedera track *🤖 AI & Agentic Payments on
Hedera*. It is a Hedera port of the proven Stoa x402 agent flow
(402 → sign → pay → proof header → result), reimplemented with the official x402
Hedera packages, mirroring the reference PoC
[hedera-dev/x402-inference-pay-per-request-poc](https://github.com/hedera-dev/x402-inference-pay-per-request-poc).

## Live proof (Hedera Testnet)

Settled end-to-end through the split flow above (build → sign on the phone →
submit), with the x402.org facilitator co-signing as fee payer:

| | |
| --- | --- |
| Agent (payer) | `0.0.11678708` |
| Service (payTo) | `0.0.11597469` |
| Amount | 0.1 HBAR per call |
| Settlement tx 1 | [`0.0.9185802@1796279638.039844708`](https://hashscan.io/testnet/transaction/0.0.9185802-1796279638-039844708) — SUCCESS |
| Settlement tx 2 | [`0.0.9185802@1796281185.449435774`](https://hashscan.io/testnet/transaction/0.0.9185802-1796281185-449435774) — SUCCESS (recorded in the demo video) |

## Architecture

```
┌────────────┐   1. GET /.well-known/agent-service.json (discovery, free)
│            │ ───────────────────────────────────────────────► ┌──────────────┐
│   Agent    │   2. GET /brief                                   │   Service    │
│ (payer,    │ ◄─────────────────────────────────────────────── │  (Express +  │
│  @x402/    │        HTTP 402 + payment requirements            │  @x402/      │
│  fetch +   │        (network hedera:testnet, asset HBAR         │  express     │
│  @x402/    │         0.0.0, amount 10000000 tinybar, payTo,      │  payment     │
│  hedera)   │         extra.feePayer from facilitator)          │  middleware) │
│            │   3. Build Hedera TransferTransaction (agent −0.1 │      │       │
│            │      HBAR / service +0.1 HBAR, tx id generated    │      │ verify│
│            │      from feePayer), sign with agent ECDSA key     │      ▼       │
│            │   4. Retry GET /brief with base64 tx in           │  Facilitator │
│            │      PAYMENT-SIGNATURE header                     │  (x402.org,  │
│            │ ───────────────────────────────────────────────► │   testnet)   │
│            │   5. Service returns the brief + PAYMENT-RESPONSE │  /verify     │
│            │      header with the settlement transaction id    │  /settle     │
│            │ ◄─────────────────────────────────────────────── └──────────────┘
│            │   6. (stretch, --hcs) Submit receipt JSON to an HCS topic
└────────────┘      via @hiero-ledger/sdk → on-chain audit trail
```

**Payment flow (per request)**

1. Agent fetches the discovery card at `/.well-known/agent-service.json`.
2. Agent calls `GET /brief` unpaid → service replies **402** with x402 v2 payment
   requirements (the `@x402/hedera` server scheme enriches them with the
   facilitator's `feePayer`).
3. The agent's `@x402/hedera` client signer builds a Hedera `TransferTransaction`
   moving 0.1 HBAR (10,000,000 tinybar, asset `0.0.0`) from the agent account to
   the service account, generates the transaction id from the fee payer account,
   freezes and **signs it with the agent's ECDSA key** (partially signed — the
   facilitator co-signs as fee payer).
4. Agent retries with the base64 transaction in the `PAYMENT-SIGNATURE` header.
5. The service's resource server asks the facilitator to `/verify`, serves the
   brief, then the facilitator `/settle`s: it co-signs and submits the transfer to
   Hedera Testnet. The settlement transaction id comes back in the
   `PAYMENT-RESPONSE` header, which the agent prints with a HashScan link.
6. With `--hcs` and `HCS_TOPIC_ID` set, the agent submits a receipt (payer, payTo,
   amount, settlement tx) to the HCS topic as an audit trail.

Pay-per-call metering: every call is priced and settled individually — no
subscriptions, no flat rate.

## External signing (the key never leaves the phone)

The flow above signs inside the agent process. The split flow produces the
**identical** payment in three steps, so the agent's private key only ever
exists on the user's phone:

```bash
npm run start:service        # terminal 1 — the gated service

npm run build-payment        # terminal 2 — step 1: BUILD (no key involved)
# → writes payment-request.json: the frozen UNSIGNED TransferTransaction
#   (built line-for-line like @x402/hedera's createPartiallySignedTransferTransaction:
#   transfers, feePayer-generated transaction id, freezeWith(Client.forTestnet()))
#   plus a human-readable summary (from / to / amount / feePayer / expiry).

# Step 2: SIGN on the phone — open sign.html (project root) in the phone
# browser, paste payment-request.json, enter the agent ECDSA key (hex).
# The page signs locally with @noble/curves only — no Hedera SDK in the
# browser (its CDN bundles fail at sign time in multiple browsers). It
# reproduces the SDK's signature byte-for-byte: ECDSA over
# keccak256(bodyBytes) for each frozen SignedTransaction, assembled with a
# minimal hand-rolled protobuf encoder (verified identical to
# @hiero-ledger/sdk 2.90.1 output in Node, and SDK-verified).
# Copy the signed transaction into payment-signed.txt.

npm run submit-payment       # step 3: SUBMIT (no key involved)
# → wraps the signed tx in the PAYMENT-SIGNATURE header exactly as the
#   stock x402 client does, calls /brief, prints the brief + settlement tx.
```

⚠️ **Sign promptly:** a Hedera transaction is valid for only **120 seconds**
from the moment `build-payment` generates its id (that is the SDK/scheme
default, kept identical on purpose). If it expires, just re-run
`npm run build-payment` — it is free and signs nothing.

`npm run dry-run-split` exercises this whole split flow end-to-end against the
mock facilitator and cross-checks the built transaction against the real
`@x402/hedera` scheme (identical transfers + feePayer origin).

## Browser agent (the live flow — no chat round-trip)

The split flow above has one weakness: a Hedera transaction is only valid for
~120 s, which is tight for *build → send to phone → sign → send back → submit*
through a chat. The **browser agent** removes the round-trip entirely:
`agent.html` (project root, served by the service itself at `GET /agent.html`)
runs the **whole flow in one page on the phone** — discovery → 402 → build +
freeze the same `TransferTransaction` construction as `build-payment.js` →
sign with the key entered on the page → rebuild the `PAYMENT-SIGNATURE` header
exactly as `submit-payment.js` does → paid retry → brief + settlement tx id +
HashScan link, with a live status log and validity countdown. The page's only
network calls are the CDN SDK import and same-origin service calls; the key
never leaves the device.

Live session:

```bash
bash scripts/serve-live.sh
# starts the service with the project .env and a cloudflared quick tunnel,
# then prints the public URL. On the phone, open:
#
#   https://<tunnel-host>/agent.html?agent=0.0.11678708
#
# → enter the agent ECDSA key → tap "Pay & Get Brief" → brief + HashScan link.
```

The chat split-flow (build-payment → sign.html → submit-payment) remains as a
fallback for when the tunnel/page route is unavailable.

## Packages (mirroring the reference PoC)

| Layer | Package |
| --- | --- |
| Service gate | `@x402/express` (`paymentMiddleware`), `@x402/core` (`x402ResourceServer`, `HTTPFacilitatorClient`) |
| Hedera scheme (server + client) | `@x402/hedera` (`ExactHederaScheme`, `createClientHederaSigner`) |
| Agent HTTP | `@x402/fetch` (`wrapFetchWithPayment`, `x402Client`) |
| Hedera SDK | `@hiero-ledger/sdk` (pinned to `2.90.1`, the version `@x402/hedera` pins, so there is a single SDK copy) |
| HTTP / env | `express`, `dotenv` |

No substitutions were needed — all reference packages are published and current
(`@x402/*` resolved to v2.33.x). The payment logic is the real library code on
both sides; nothing about the payment construction is stubbed.

## Setup (live testnet run)

### 1. Create two Hedera **testnet ECDSA** accounts

At [portal.hedera.com](https://portal.hedera.com): one **agent** (payer) account and
one **service** (receiver) account. Save both account ids and private keys —
**keys never go into chat or git** — with the external-signing flow the agent
key never leaves your phone at all; only the internal-signing agent reads a key
from your local `.env`.

### 2. Fund both with testnet HBAR

Use the portal faucet (or [faucet.hedera.com](https://faucet.hedera.com)). In the
current HBAR configuration that is all the funding needed: the agent pays
0.1 HBAR per call out of its balance, and HBAR also covers transaction fees.

### 3. (USDC variant only) Associate the USDC token with BOTH accounts

Only needed if you switch the asset back to USDC (`USDC_TOKEN_ID=0.0.429274`).
An HTS token must be associated before an account can hold it:

```bash
ASSOCIATE_ACCOUNT_ID=0.0.<agent>   ASSOCIATE_PRIVATE_KEY=0x... npm run associate
ASSOCIATE_ACCOUNT_ID=0.0.<service> ASSOCIATE_PRIVATE_KEY=0x... npm run associate
```

### 4. (USDC variant only) Fund the AGENT account with testnet USDC

At [faucet.circle.com](https://faucet.circle.com) choose **Hedera Testnet** and send
USDC to the agent account (it lands as HTS token `0.0.429274`). The service account
only receives, so it needs no starting USDC.

### 5. Configure environment

```bash
cp .env.example .env   # fill in AGENT_* and SERVICE_ACCOUNT_ID
npm install
```

### 6. Run

Internal signing (agent holds the key from `.env`):

```bash
npm run start:service   # terminal 1 — http://localhost:4021
npm run start:agent     # terminal 2 — discovers, pays, prints the brief + settlement tx
node agent/agent.js --hcs   # optional: also write the HCS audit-trail receipt
```

Browser agent (key stays on the phone — the live setup): run
`bash scripts/serve-live.sh` and open the printed
`https://<tunnel-host>/agent.html?agent=<AGENT_ACCOUNT_ID>` URL on the phone,
as described in *Browser agent* above. The fallback is the split flow:
`npm run build-payment` → sign in `sign.html` → `npm run submit-payment`.
In both modes the `.env` key fields can stay as placeholders.

Verify the settlement on HashScan testnet with the transaction id the agent prints.

## Dry-run (no accounts, no network settlement)

```bash
npm run dry-run
```

Runs the **full production flow** locally: a mock facilitator
(`scripts/mock-facilitator.js`) implements the facilitator's `/supported`,
`/verify` and `/settle` endpoints — `/supported` mirrors Blocky402 testnet's real
reply (including `extra.feePayer 0.0.7162784`), `/verify` decodes the agent's
signed `TransferTransaction` and checks amount/asset/parties against the
requirements, and `/settle` returns the transaction id embedded in the signed
transaction. The service runs the real `@x402/express` middleware and the agent
signs with an ephemeral ECDSA key for a placeholder account — payment
*construction* is the real `@x402/hedera` code; only the facilitator transport is
mocked. Exits non-zero if any check fails.

Expected tail:

```
🧪 Dry-run checks:
   ✓ agent exited 0
   ✓ brief received
   ✓ 402 handled
   ✓ settlement tx printed
   ✓ HCS receipt (mock) printed
✅ DRY-RUN PASS
```

### Split-flow dry-run (external signing, HBAR config)

```bash
npm run dry-run-split
```

Runs the three-step external-signing flow against the mock facilitator with the
service in the live HBAR configuration (asset `0.0.0`, 0.1 HBAR): build-payment
runs with **no private key anywhere in its environment** (its env file contains
none), a Node stand-in (`scripts/sign-payment.js`, simulating `sign.html`) signs
with an ephemeral key, and submit-payment delivers the brief + settlement tx.
It also builds a payload with the real `@x402/hedera` scheme for the same
requirements and asserts the transfers and feePayer origin match the split-built
transaction. All 10 checks must pass.

## Layout

```
service/server.js   Express service: discovery card, /health, 402-gated GET /brief
service/x402.js     x402ResourceServer factory (facilitator URL from env)
service/brief.js    The trade brief product (deterministic per-day demo data)
agent/agent.js      Discovery → 402 → sign → paid retry → brief + settlement tx id
agent/hcs.js        HCS receipt submission (stretch)
agent.html          Single-page browser agent (served at GET /agent.html) — full flow on the phone
sign.html           Phone signing page (external signing, step 2)
scripts/serve-live.sh        Live session: service + cloudflared quick tunnel, prints the agent URL
scripts/build-payment.js     External signing step 1: build the unsigned payment
scripts/sign-payment.js      Test-only Node stand-in for sign.html (dry-run-split)
scripts/submit-payment.js    External signing step 3: submit a signed payment
scripts/mock-facilitator.js  Local facilitator for the dry-runs
scripts/dry-run.js           Dry-run orchestrator + checks (internal signing, USDC)
scripts/dry-run-split.js     Dry-run for the split flow (external signing, HBAR)
scripts/associate-token.js   One-time USDC token association helper
```

## Notes

- Current live configuration: network `hedera:testnet`, asset **HBAR** (`0.0.0`),
  price 0.1 HBAR/call (`PRICE_ATOMIC=10000000` tinybar), facilitator
  `https://x402.org/facilitator` (set in `.env` via `FACILITATOR_URL`).
- Code defaults (no `.env` overrides): asset testnet USDC `0.0.429274`
  (6 decimals), price 0.01 USDC/call (`PRICE_ATOMIC=10000`), facilitator
  `https://api.testnet.blocky402.com`.
- The stock `@x402/core` client's default spend controls only allow "default
  assets" (the USDC tokens) — an internal-signing agent paying in HBAR must
  relax them (`setSpendControls(false)` or an `allowedAssets` entry). The
  external-signing flow is unaffected: build/submit do not run spend controls.
- Brief content is deterministic demo data; swap `service/brief.js` for a real
  market-data feed for production.
