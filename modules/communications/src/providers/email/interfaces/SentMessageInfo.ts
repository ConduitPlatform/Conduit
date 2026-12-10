/**
 * Provider-agnostic result of sending an email.
 *
 * Every provider resolves with its own response shape (nodemailer transport info,
 * SES / Mailersend / Sendgrid API responses, ...) and extracts the message id through
 * its own `getMessageId`, so this is intentionally loose.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type SentMessageInfo = any;
