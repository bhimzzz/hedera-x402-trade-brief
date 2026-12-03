import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server';
import { ExactHederaScheme } from '@x402/hedera/exact/server';

/**
 * Build the x402 resource server for the Hedera testnet route.
 *
 * Mirrors the reference PoC (hedera-dev/x402-inference-pay-per-request-poc):
 * an HTTPFacilitatorClient talks to the facilitator's /supported, /verify and
 * /settle endpoints, and the ExactHederaScheme enriches the 402 requirements
 * with the facilitator's feePayer (extra.feePayer) that the client signer
 * needs to build the partially-signed TransferTransaction.
 *
 * Default facilitator is Blocky402 testnet; FACILITATOR_URL overrides it
 * (the dry-run points it at a local mock facilitator).
 */
export function createResourceServer() {
  const facilitatorUrl = process.env.FACILITATOR_URL ?? 'https://api.testnet.blocky402.com';
  const facilitatorClient = new HTTPFacilitatorClient({ url: facilitatorUrl });
  return new x402ResourceServer(facilitatorClient).register(
    'hedera:*',
    new ExactHederaScheme({}),
  );
}
