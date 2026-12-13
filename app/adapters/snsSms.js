// Amazon SNS SMS adapter (REQUIREMENTS §10.3 implementation of record).
// Phase 1: SMS stays behind the disabled SMS_CHANNEL_ENABLED flag until
// A2P 10DLC registration completes (docs/deployment.md).

let cachedClient = null;

async function client() {
  if (!cachedClient) {
    const { SNSClient } = await import('@aws-sdk/client-sns');
    cachedClient = new SNSClient({ region: process.env.AWS_REGION || 'us-east-1' });
  }
  return cachedClient;
}

export function createSnsSmsAdapter({ fromNumber }) {
  return {
    name: 'sns',
    async send({ to, text }) {
      const { PublishCommand } = await import('@aws-sdk/client-sns');
      const c = await client();
      const res = await c.send(new PublishCommand({ PhoneNumber: to, Message: text }));
      return { providerId: res.MessageId };
    },
    async status() {
      return { state: 'unknown', detail: 'SNS async feedback' };
    },
  };
}
