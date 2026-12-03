import {
  Client,
  PrivateKey,
  TopicMessageSubmitTransaction,
} from '@hiero-ledger/sdk';

/**
 * Stretch feature: write a payment receipt to a Hedera Consensus Service
 * topic, giving the service an on-chain audit trail of paid calls.
 * Live mode only — the dry-run prints a mock line instead of submitting.
 */
export async function submitReceipt({ accountId, privateKey, topicId, receipt }) {
  const client = Client.forTestnet().setOperator(
    accountId,
    PrivateKey.fromStringECDSA(privateKey),
  );
  try {
    const tx = await new TopicMessageSubmitTransaction()
      .setTopicId(topicId)
      .setMessage(JSON.stringify(receipt))
      .execute(client);
    const record = await tx.getRecord(client);
    return record.transactionId.toString();
  } finally {
    client.close();
  }
}
