import { readFile, writeFile } from 'fs/promises';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { PrivateKey, Transaction } from '@hiero-ledger/sdk';

/**
 * TEST HARNESS ONLY — a Node stand-in for sign.html, used by
 * `npm run dry-run-split` to exercise the external-signing flow without a
 * browser. It performs exactly what the phone page does:
 *
 *   Transaction.fromBytes(unsigned) → sign(privateKey) → base64(toBytes)
 *
 * The real flow signs in sign.html on the user's phone, where the key never
 * leaves the device. Here the key comes from the SIGNER_PRIVATE_KEY env var
 * (the dry-run passes an ephemeral key; never put a real key in your shell
 * history — and never in chat or git).
 *
 * Env: SIGNER_PRIVATE_KEY (required), PAYMENT_REQUEST_PATH, PAYMENT_SIGNED_PATH.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REQUEST_PATH = process.env.PAYMENT_REQUEST_PATH ?? resolve(root, 'payment-request.json');
const SIGNED_PATH = process.env.PAYMENT_SIGNED_PATH ?? resolve(root, 'payment-signed.txt');

async function main() {
  const keyHex = process.env.SIGNER_PRIVATE_KEY;
  if (!keyHex) {
    console.error('✗ SIGNER_PRIVATE_KEY is required (hex ECDSA key, with or without 0x)');
    process.exit(1);
  }
  const request = JSON.parse(await readFile(REQUEST_PATH, 'utf8'));
  const unsignedB64 = request.unsignedTransaction;
  if (typeof unsignedB64 !== 'string' || !unsignedB64) {
    throw new Error(`No unsignedTransaction in ${REQUEST_PATH}`);
  }

  const key = PrivateKey.fromStringECDSA(keyHex.trim().replace(/^0x/i, ''));
  const tx = Transaction.fromBytes(Buffer.from(unsignedB64, 'base64'));
  const signed = await tx.sign(key);
  const signedB64 = Buffer.from(signed.toBytes()).toString('base64');

  const check = Transaction.fromBytes(Buffer.from(signedB64, 'base64'));
  const verified = key.publicKey.verifyTransaction(check);
  await writeFile(SIGNED_PATH, `${signedB64}\n`, 'utf8');

  console.log(`✍️  Signed transaction ${check.transactionId?.toString()}`);
  console.log(`   Signer public key: ${key.publicKey.toStringRaw()}`);
  console.log(`   Signature verified against signer key: ${verified ? '✓ yes' : '✗ NO'}`);
  console.log(`   Written: ${SIGNED_PATH}`);
  if (!verified) process.exit(1);
}

main().catch((err) => {
  console.error('✗ sign-payment failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
