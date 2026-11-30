import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { hasConduitCode } from '@conduitplatform/grpc-sdk';
import { errors } from '../../../errors.js';
import { getDefaultCommunicationsConfig } from '../../../config/legacyConfigMigration.js';
import { EmailProvider } from '../index.js';
import { NodemailerBuilder } from '../nodemailer/nodemailerBuilder.js';
import { buildSendParams, initialize } from './mailkube.js';
import { MailkubeProvider } from './MailkubeProvider.js';

const unsupported = (err: unknown) =>
  hasConduitCode(err, errors.EMAIL_OPERATION_UNSUPPORTED);

describe('buildSendParams addresses', () => {
  it('keeps a bare address bare', () => {
    const params = buildSendParams({
      from: { name: '', address: 'no-reply@example.com' },
      to: [{ name: '', address: 'user@example.com' }],
    });
    assert.equal(params.from, 'no-reply@example.com');
    assert.deepEqual(params.to, ['user@example.com']);
  });

  it('quotes a display name', () => {
    const params = buildSendParams({
      from: { name: 'Acme', address: 'no-reply@example.com' },
    });
    assert.equal(params.from, '"Acme" <no-reply@example.com>');
  });

  it('escapes quotes and backslashes in a display name', () => {
    const params = buildSendParams({
      from: { name: 'Acme "Ops" \\ Billing', address: 'no-reply@example.com' },
    });
    assert.equal(params.from, '"Acme \\"Ops\\" \\\\ Billing" <no-reply@example.com>');
  });

  it('keeps the order of to, cc and replyTo', () => {
    const params = buildSendParams({
      to: [
        { name: '', address: 'a@example.com' },
        { name: 'B', address: 'b@example.com' },
      ],
      cc: [
        { name: '', address: 'c@example.com' },
        { name: '', address: 'd@example.com' },
      ],
      replyTo: [{ name: 'Support', address: 'support@example.com' }],
    });
    assert.deepEqual(params.to, ['a@example.com', '"B" <b@example.com>']);
    assert.deepEqual(params.cc, ['c@example.com', 'd@example.com']);
    assert.deepEqual(params.replyTo, ['"Support" <support@example.com>']);
  });

  it('omits an empty or null cc and replyTo', () => {
    assert.equal(buildSendParams({ cc: [], replyTo: null }).cc, undefined);
    assert.equal(buildSendParams({ cc: null, replyTo: [] }).replyTo, undefined);
  });

  it('leaves a missing from, to or subject for the API to refuse', () => {
    const params = buildSendParams({});
    assert.equal(params.from, '');
    assert.deepEqual(params.to, []);
    assert.equal(params.subject, '');
  });
});

describe('buildSendParams content', () => {
  it('drops an empty text next to HTML', () => {
    const params = buildSendParams({ subject: 'Welcome', html: '<p>Hi</p>', text: '' });
    assert.equal(params.subject, 'Welcome');
    assert.equal(params.html, '<p>Hi</p>');
    assert.equal(params.text, undefined);
  });

  it('drops an empty HTML next to text', () => {
    const params = buildSendParams({ html: '', text: 'Hi' });
    assert.equal(params.html, undefined);
    assert.equal(params.text, 'Hi');
  });
});

describe('buildSendParams attachments', () => {
  it('passes base64 content through untouched', () => {
    const [attachment] = buildSendParams({
      attachments: [
        {
          filename: 'report.pdf',
          content: 'JVBERi0=',
          contentType: 'application/pdf',
          encoding: 'base64',
        },
      ],
    }).attachments!;
    assert.deepEqual(attachment, {
      filename: 'report.pdf',
      content: 'JVBERi0=',
      contentType: 'application/pdf',
    });
  });

  it('turns utf-8 string content into bytes', () => {
    const [attachment] = buildSendParams({
      attachments: [
        { filename: 'note.txt', content: 'héllo', contentType: 'text/plain' },
      ],
    }).attachments!;
    assert.deepEqual(attachment.content, Buffer.from('héllo'));
    assert.equal(attachment.filename, 'note.txt');
    assert.equal(attachment.contentType, 'text/plain');
  });

  it('sends an attachment without content as an empty file', () => {
    // normalize() leaves the attachment object itself as content when it has no source.
    const entry = { filename: 'empty.txt', contentType: 'text/plain', content: {} };
    entry.content = entry;
    const [attachment] = buildSendParams({ attachments: [entry] }).attachments!;
    assert.deepEqual(attachment.content, Buffer.alloc(0));
  });

  it('omits attachments when there are none', () => {
    assert.equal(buildSendParams({ attachments: [] }).attachments, undefined);
    assert.equal(buildSendParams({}).attachments, undefined);
  });
});

describe('MailkubeTransport', () => {
  type Mail = Parameters<ReturnType<typeof initialize>['send']>[0];
  const transport = initialize({ apiKey: 'mk_test', userAgentSuffix: 'conduit' });
  const mailWith = (err: Error | null, source?: unknown) =>
    ({
      normalize: (done: (e: Error | null, s?: unknown) => void) => done(err, source),
    }) as unknown as Mail;

  it('hands a normalize error to the callback', async () => {
    const failure = new Error('unreadable');
    const err = await new Promise(resolve => transport.send(mailWith(failure), resolve));
    assert.equal(err, failure);
  });

  it('hands a mapping error to the callback instead of throwing', async () => {
    const err = await new Promise(resolve =>
      transport.send(mailWith(null, { attachments: [null] }), resolve),
    );
    assert.ok(err instanceof TypeError);
  });
});

describe('MailkubeProvider', () => {
  const provider = new MailkubeProvider({
    apiKey: 'mk_test',
    userAgentSuffix: 'conduit',
  });

  it('refuses the template and status operations', () => {
    assert.throws(() => provider.listTemplates(), unsupported);
    assert.throws(() => provider.getTemplateInfo(), unsupported);
    assert.throws(() => provider.createTemplate(), unsupported);
    assert.throws(() => provider.updateTemplate(), unsupported);
    assert.throws(() => provider.deleteTemplate(), unsupported);
    assert.throws(() => provider.getEmailStatus(), unsupported);
  });

  it('builds mail with the shared nodemailer builder', () => {
    const builder = provider.getBuilder();
    assert.ok(builder instanceof NodemailerBuilder);
    assert.throws(
      () => builder.setTemplate({ id: 'welcome', variables: {} }),
      unsupported,
    );
  });

  it('reports the RFC Message-ID as the message id', () => {
    assert.equal(
      provider.getMessageId({ id: '8f1d2c3b', messageId: '<8f1d2c3b@msg.mailkube.com>' }),
      '<8f1d2c3b@msg.mailkube.com>',
    );
  });
});

describe('EmailProvider factory', () => {
  it('builds a Mailkube provider', () => {
    const emailer = new EmailProvider('mailkube', {
      mailkube: { apiKey: 'mk_test', userAgentSuffix: 'conduit' },
    });
    assert.equal(emailer._transportName, 'mailkube');
    assert.ok(emailer._transport instanceof MailkubeProvider);
  });

  it('refuses an empty API key', () => {
    assert.throws(
      () =>
        new EmailProvider('mailkube', { mailkube: { apiKey: '', userAgentSuffix: '' } }),
      { message: 'Mailkube transport settings are missing' },
    );
  });
});

describe('Mailkube configuration', () => {
  it('defaults to no key and the conduit User-Agent token', () => {
    assert.deepEqual(getDefaultCommunicationsConfig().email.transportSettings.mailkube, {
      apiKey: '',
      userAgentSuffix: 'conduit',
    });
  });
});
