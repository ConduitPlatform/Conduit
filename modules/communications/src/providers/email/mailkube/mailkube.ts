import { Mailkube, type Attachment, type SendEmailParams } from '@mailkube/mailkube-node';
import type { SentMessageInfo, Transport } from 'nodemailer';
import { MailkubeConfig } from './mailkube.config.js';

type MailkubeMailMessage = Parameters<Transport<SentMessageInfo>['send']>[0];

type Address = { name?: string; address: string };

type NormalizedAttachment = {
  filename: string;
  content: unknown;
  contentType: string;
  encoding?: string;
};

// mail.normalize() turns every address field into a list except `from`, and leaves attachment
// content base64-encoded unless the caller passed it as a utf-8 string.
export type NormalizedMail = {
  from?: Address;
  to?: Address[] | null;
  cc?: Address[] | null;
  replyTo?: Address[] | null;
  subject?: string;
  text?: string;
  html?: string;
  attachments?: NormalizedAttachment[];
};

function formatAddress({ name, address }: Address): string {
  return name ? `"${name.replace(/["\\]/g, '\\$&')}" <${address}>` : address;
}

function formatAddresses(entries?: Address[] | null): string[] | undefined {
  return entries?.length ? entries.map(formatAddress) : undefined;
}

function toAttachment(entry: NormalizedAttachment): Attachment {
  // An attachment with no content, path or href comes back with itself as its content.
  const content = typeof entry.content === 'string' ? entry.content : '';
  return {
    filename: entry.filename,
    content: entry.encoding === 'base64' ? content : Buffer.from(content),
    contentType: entry.contentType,
  };
}

export function buildSendParams(source: NormalizedMail): SendEmailParams {
  return {
    from: source.from ? formatAddress(source.from) : '',
    to: formatAddresses(source.to) ?? [],
    subject: source.subject ?? '',
    html: source.html || undefined,
    text: source.text || undefined,
    cc: formatAddresses(source.cc),
    replyTo: formatAddresses(source.replyTo),
    attachments: source.attachments?.length
      ? source.attachments.map(toAttachment)
      : undefined,
  };
}

class MailkubeTransport implements Transport<SentMessageInfo> {
  readonly name = 'mailkube';
  readonly version = '1.0.0';
  private readonly client: Mailkube;

  constructor(config: MailkubeConfig) {
    this.client = new Mailkube({
      apiKey: config.apiKey,
      userAgentSuffix: config.userAgentSuffix,
    });
  }

  send(
    mail: MailkubeMailMessage,
    callback: (err: Error | null, info?: SentMessageInfo) => void,
  ): void {
    mail.normalize((err, source) => {
      if (err) {
        callback(err);
        return;
      }
      // Keeps a mapping error inside the chain, so it reaches the callback.
      Promise.resolve()
        .then(() => this.client.emails.send(buildSendParams(source as NormalizedMail)))
        .then(
          email => callback(null, email),
          error => callback(error),
        );
    });
  }
}

export function initialize(config: MailkubeConfig): MailkubeTransport {
  return new MailkubeTransport(config);
}
