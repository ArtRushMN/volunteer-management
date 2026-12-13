// SMS port (REQUIREMENTS §10.3): provider-agnostic adapter interface.
//   send({ to, text, tags }) -> { providerId } | throws
// Implementations: adapters/stubSms.js, adapters/snsSms.js
// Phase 1: SMS stays behind a disabled kill switch (SMS_CHANNEL_ENABLED).
