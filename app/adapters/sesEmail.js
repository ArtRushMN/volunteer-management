// Amazon SES adapter (REQUIREMENTS §10.2 implementation of record). The
// module lazy-imports the SDK client so local runs never touch AWS.
// SES sandbox only delivers to verified addresses — see docs/deployment.md.

let cachedClient = null;

async function client() {
  if (!cachedClient) {
    const { SESv2Client } = await import('@aws-sdk/client-sesv2');
    cachedClient = new SESv2Client({ region: process.env.AWS_REGION || 'us-east-1' });
  }
  return cachedClient;
}

export function createSesEmailAdapter({ fromAddress, fromName }) {
  return {
    name: 'ses',
    async send({ to, subject, text, html, tags }) {
      const { SendEmailCommand } = await import('@aws-sdk/client-sesv2');
      const c = await client();
      const res = await c.send(
        new SendEmailCommand({
          FromEmailAddress: fromName ? `"${fromName}" <${fromAddress}>` : fromAddress,
          Destination: { ToAddresses: [to] },
          Content: {
            Simple: {
              Subject: { Data: subject },
              Body: { Text: { Data: text }, ...(html ? { Html: { Data: html } } : {}) },
            },
          },
          ConfigurationSetName: process.env.SES_CONFIGURATION_SET || undefined,
          EmailTags: tags ? Object.entries(tags).map(([Name, Value]) => ({ Name, Value })) : undefined,
        }),
      );
      return { providerId: res.MessageId };
    },
    async status(providerId) {
      // Delivery status arrives asynchronously via SNS → /webhooks/ses
      // (docs/runbook); a live per-message query needs the event bus.
      return { state: 'unknown', detail: 'SES async feedback' };
    },
  };
}
