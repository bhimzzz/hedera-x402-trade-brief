import { config } from 'dotenv';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import {
  Client,
  PrivateKey,
  TokenAssociateTransaction,
  TokenId,
} from '@hiero-ledger/sdk';

/**
 * One-time setup helper (live testnet): associate the USDC token with the
 * account named by ASSOCIATE_ACCOUNT_ID / ASSOCIATE_PRIVATE_KEY so it can
 * send/receive x402 payments. Both the agent and the service account need
 * this. Run it yourself with YOUR keys in env — never paste keys into chat
 * or commit them.
 *
 *   ASSOCIATE_ACCOUNT_ID=0.0.x ASSOCIATE_PRIVATE_KEY=0x... npm run associate
 */
const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: resolve(__dirname, '../.env') });

const accountId = process.env.ASSOCIATE_ACCOUNT_ID;
const privateKey = process.env.ASSOCIATE_PRIVATE_KEY;
const tokenId = TokenId.fromString(process.env.USDC_TOKEN_ID ?? '0.0.429274');

if (!accountId || !privateKey) {
  console.error('✗ Set ASSOCIATE_ACCOUNT_ID and ASSOCIATE_PRIVATE_KEY in the environment first.');
  process.exit(1);
}

const client = Client.forTestnet().setOperator(accountId, PrivateKey.fromStringECDSA(privateKey));
try {
  const tx = await new TokenAssociateTransaction()
    .setAccountId(accountId)
    .setTokenIds([tokenId])
    .execute(client);
  const receipt = await tx.getReceipt(client);
  console.log(`✅ Associated token ${tokenId} with ${accountId}: ${receipt.status}`);
} finally {
  client.close();
}
