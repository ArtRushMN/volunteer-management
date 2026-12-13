// Stub email adapter (ARCHITECTURE §10.1): records "sent" mail to the
// DevMail table, rendered at /dev/outbox. This + the memory store is what
// makes zero-credential local development work (§10.4).

import { ulid } from '../lib/ids.js';

export function createStubEmailAdapter(store) {
  return {
    name: 'stub',
    async send({ to, subject, text, tags }) {
      const id = ulid();
      await store.put('DevMail', {
        id,
        to,
        subject: subject ?? '',
        text: text ?? '',
        tags: tags ?? null,
        sentAt: new Date().toISOString(),
      });
      return { providerId: `stub-${id}` };
    },
    async status(providerId) {
      return { state: 'delivered', detail: 'stub always delivers' };
    },
  };
}
