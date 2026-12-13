// Stub SMS adapter: records to DevMail (same dev view). Phase 1 keeps SMS
// behind SMS_CHANNEL_ENABLED=false (REQUIREMENTS §12, ARCHITECTURE §11).

import { ulid } from '../lib/ids.js';

export function createStubSmsAdapter(store) {
  return {
    name: 'stub',
    async send({ to, text }) {
      const id = ulid();
      await store.put('DevMail', {
        id,
        to,
        subject: '(SMS)',
        text: text ?? '',
        tags: { channel: 'sms' },
        sentAt: new Date().toISOString(),
      });
      return { providerId: `stub-${id}` };
    },
    async status() {
      return { state: 'delivered', detail: 'stub' };
    },
  };
}
