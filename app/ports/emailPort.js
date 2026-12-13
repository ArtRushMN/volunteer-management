// Email port (REQUIREMENTS §10.2): provider-agnostic adapter interface.
//   send({ to, subject, text, html, tags }) -> { providerId } | throws
// Implementations never contain business rules and never import domain.
//
// Implementations: adapters/stubEmail.js, adapters/sesEmail.js
