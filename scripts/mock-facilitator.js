import http from 'http';
import { TokenId, Transaction, TransferTransaction } from '@hiero-ledger/sdk';

/**
 * Local mock x402 facilitator for the dry-run.
 *
 * Implements the exact HTTP surface @x402/core's HTTPFacilitatorClient uses:
 *   GET  /supported  → payment kinds (mirrors Blocky402 testnet's real reply,
 *                      incl. extra.feePayer the Hedera scheme enriches from)
 *   POST /verify     → decodes the partially-signed TransferTransaction and
 *                      checks it against the payment requirements
 *   POST /settle     → "settles" by returning the transaction id embedded in
 *                      the signed transaction (a real facilitator co-signs as
 *                      fee payer and submits it to Hedera at this point)
 *
 * This is a transport/facilitator-layer stand-in only: the payment payload it
 * receives is built and ECDSA-signed by the real @x402/hedera client code.
 */
export const MOCK_FEE_PAYER = '0.0.7162784'; // Blocky402 testnet fee payer (public, from its /supported)

export function startMockFacilitator() {
  const server = http.createServer(async (req, res) => {
    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    try {
      if (req.method === 'GET' && req.url === '/supported') {
        return send(200, {
          kinds: [
            {
              x402Version: 2,
              scheme: 'exact',
              network: 'hedera:testnet',
              extra: {
                feePayer: MOCK_FEE_PAYER,
                assetTransferMethods: ['cryptoTransfer', 'transferExecutor'],
                executors: ['0.0.11141171', '0.0.11223704', '0.0.11426068'],
              },
            },
          ],
          extensions: ['bazaar'],
          signers: { 'hedera:*': [MOCK_FEE_PAYER] },
        });
      }

      if (req.method === 'POST' && (req.url === '/verify' || req.url === '/settle')) {
        const body = JSON.parse(await readBody(req));
        const check = inspectPayment(body);
        if (!check.ok) {
          if (req.url === '/verify') return send(200, { isValid: false, invalidReason: check.reason, payer: check.payer ?? '' });
          return send(200, { success: false, errorReason: check.reason, transaction: '', network: 'hedera:testnet', payer: check.payer ?? '' });
        }
        if (req.url === '/verify') return send(200, { isValid: true, payer: check.payer });
        return send(200, {
          success: true,
          transaction: check.transactionId,
          network: 'hedera:testnet',
          payer: check.payer,
          amount: body.paymentRequirements.amount,
        });
      }

      return send(404, { error: 'not found' });
    } catch (err) {
      return send(500, { error: String(err) });
    }
  });

  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolvePromise({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

function readBody(req) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** Decode the signed transfer and validate it against the requirements. */
function inspectPayment({ paymentPayload, paymentRequirements }) {
  const b64 = paymentPayload?.payload?.transaction;
  if (typeof b64 !== 'string' || !b64) return { ok: false, reason: 'missing_transaction' };

  let tx;
  try {
    tx = Transaction.fromBytes(Buffer.from(b64, 'base64'));
  } catch {
    return { ok: false, reason: 'undecodable_transaction' };
  }
  if (!(tx instanceof TransferTransaction)) return { ok: false, reason: 'not_a_transfer_transaction' };

  const { asset, amount, payTo, extra } = paymentRequirements;
  const want = BigInt(amount);
  const transfers = tokenTransfersOf(tx, asset);
  const credit = transfers.find((t) => t.accountId === payTo);
  const debit = transfers.find((t) => t.amount < 0n);
  if (!credit || credit.amount !== want) return { ok: false, reason: 'payto_amount_mismatch', payer: debit?.accountId };
  if (!debit || debit.amount !== -want) return { ok: false, reason: 'payer_amount_mismatch', payer: debit?.accountId };

  const txId = tx.transactionId;
  if (!txId) return { ok: false, reason: 'missing_transaction_id', payer: debit.accountId };
  if (extra?.feePayer && txId.accountId.toString() !== extra.feePayer) {
    return { ok: false, reason: 'transaction_id_not_from_fee_payer', payer: debit.accountId };
  }
  return { ok: true, payer: debit.accountId, transactionId: txId.toString() };
}

function tokenTransfersOf(tx, tokenId) {
  if (tokenId === '0.0.0') {
    // HBAR transfers live in tx.hbarTransfers (ObjectMap<AccountId, Hbar>).
    if (!tx.hbarTransfers) return [];
    return [...tx.hbarTransfers].map(([accountId, amount]) => ({
      accountId: accountId.toString(),
      amount: BigInt(amount.toTinybars().toString()),
    }));
  }
  // tx.tokenTransfers is an ObjectMap<TokenId, ObjectMap<AccountId, Long>>.
  const perToken = tx.tokenTransfers?.get(TokenId.fromString(tokenId));
  if (!perToken) return [];
  return [...perToken].map(([accountId, amount]) => ({
    accountId: accountId.toString(),
    amount: BigInt(amount.toString()),
  }));
}
