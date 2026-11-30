import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, IncomingHttpHeaders, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConduitGrpcSdk, hasConduitCode } from '@conduitplatform/grpc-sdk';
import { ConfigController, ModuleError } from '@conduitplatform/module-tools';
import { Config } from '../../../config/index.js';
import { errors } from '../../../errors.js';
import { EmailService } from '../../../services/email.service.js';

type Recorded = {
  method?: string;
  path?: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
};

const SENT = {
  id: '8f1d2c3b-4a5e-6f70-8910-a1b2c3d4e5f6',
  message_id: '<8f1d2c3b-4a5e-6f70-8910-a1b2c3d4e5f6@msg.mailkube.com>',
};

// A fake of the Mailkube API: records every request and answers with `answer`.
let server: Server;
let requests: Recorded[] = [];
let answer: { status: number; body: unknown };
let dir: string;

before(async () => {
  server = createServer((req, res) => {
    let data = '';
    req.on('data', chunk => (data += chunk));
    req.on('end', () => {
      requests.push({
        method: req.method,
        path: req.url,
        headers: req.headers,
        body: data ? JSON.parse(data) : {},
      });
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer.body));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  process.env.MAILKUBE_BASE_URL = `http://127.0.0.1:${port}/mta/v1/`;
  dir = await mkdtemp(join(tmpdir(), 'mailkube-'));
  ConfigController.getInstance().config = {
    email: { sendingDomain: 'example.com', storeEmails: { enabled: false } },
  };
});

after(async () => {
  server.close();
  delete process.env.MAILKUBE_BASE_URL;
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  requests = [];
  answer = { status: 200, body: SENT };
});

async function emailService(apiKey = 'mk_test', userAgentSuffix = 'conduit') {
  const service = new EmailService({} as ConduitGrpcSdk);
  await service.initEmailProvider({
    email: {
      active: true,
      transport: 'mailkube',
      transportSettings: { mailkube: { apiKey, userAgentSuffix } },
    },
  } as unknown as Config);
  return service;
}

describe('Mailkube through EmailService', () => {
  it('sends a raw email', async () => {
    const service = await emailService();

    const result = await service.sendEmail(undefined, {
      email: 'user@example.com',
      subject: 'Welcome',
      body: '<p>Hi</p>',
      sender: 'no-reply',
    });

    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.equal(request.method, 'POST');
    assert.equal(request.path, '/mta/v1/emails');
    assert.equal(request.headers.authorization, 'Bearer mk_test');
    assert.match(request.headers['user-agent']!, /^mailkube-node\/\S+ conduit$/);
    assert.deepEqual(request.body, {
      from: 'no-reply@example.com',
      to: ['user@example.com'],
      subject: 'Welcome',
      html: '<p>Hi</p>',
    });
    assert.equal(result.messageId, SENT.message_id);
  });

  it('sends a channel message with cc, reply-to and a file attachment', async () => {
    const service = await emailService();
    const file = join(dir, 'report.txt');
    await writeFile(file, 'Quarterly figures');

    const result = await service.send({
      recipient: 'user@example.com',
      subject: 'Report',
      body: 'See attached',
      cc: ['a@example.com'],
      replyTo: 'support@example.com',
      attachments: [file],
    });

    assert.deepEqual(result, {
      success: true,
      messageId: SENT.message_id,
      channel: 'email',
    });
    // checkIfHTML matches every non-empty body, so the builder always sets html.
    assert.deepEqual(requests[0].body, {
      from: 'no-reply@example.com',
      to: ['user@example.com'],
      subject: 'Report',
      html: 'See attached',
      cc: ['a@example.com'],
      reply_to: ['support@example.com'],
      attachments: [
        {
          filename: 'report.txt',
          content: Buffer.from('Quarterly figures').toString('base64'),
          content_type: 'text/plain',
        },
      ],
    });
  });

  it('sends the SDK token alone when the suffix is empty', async () => {
    const service = await emailService('mk_test', '');

    await service.sendEmail(undefined, {
      email: 'user@example.com',
      subject: 'Welcome',
      body: 'Hi',
    });

    assert.match(requests[0].headers['user-agent']!, /^mailkube-node\/\S+$/);
  });

  it('reports a send the API refuses', async () => {
    const service = await emailService();
    answer = {
      status: 403,
      body: { name: 'invalid_api_key', message: 'API key is invalid.', statusCode: 403 },
    };
    const params = { email: 'user@example.com', subject: 'Welcome', body: 'Hi' };

    await assert.rejects(service.sendEmail(undefined, params), (err: unknown) => {
      assert.ok(err instanceof ModuleError);
      assert.ok(hasConduitCode(err, errors.EMAIL_PROVIDER_ERROR));
      assert.equal(err.debugLogInfo, 'API key is invalid.');
      return true;
    });

    const result = await service.send({
      recipient: 'user@example.com',
      subject: 'Welcome',
      body: 'Hi',
    });
    assert.equal(result.success, false);
    assert.equal(result.conduitCode, 'EMAIL_PROVIDER_ERROR');
  });

  it('fails before any request when an attachment cannot be read', async () => {
    const service = await emailService();

    const result = await service.send({
      recipient: 'user@example.com',
      subject: 'Report',
      body: 'See attached',
      attachments: [join(dir, 'missing.txt')],
    });

    assert.equal(result.success, false);
    assert.equal(result.conduitCode, 'EMAIL_PROVIDER_ERROR');
    assert.equal(requests.length, 0);
  });

  it('sends an attachment that has no content as an empty file', async () => {
    const service = await emailService();

    await service.sendEmail(undefined, {
      email: 'user@example.com',
      subject: 'Report',
      body: 'See attached',
      attachments: [{ filename: 'empty.txt' }],
    });

    assert.deepEqual(requests[0].body.attachments, [
      { filename: 'empty.txt', content: '', content_type: 'text/plain' },
    ]);
  });

  it('refuses templates and status lookups', async () => {
    const service = await emailService();
    const unsupported = (err: unknown) =>
      hasConduitCode(err, errors.EMAIL_OPERATION_UNSUPPORTED);

    await assert.rejects(service.getExternalTemplates(), unsupported);
    await assert.rejects(service.getEmailStatus('x'), unsupported);
  });

  it('stays unavailable without an API key', async t => {
    const logged = t.mock.method(ConduitGrpcSdk.Logger, 'error', () => {});

    const service = await emailService('');

    assert.equal(service.isAvailable(), false);
    assert.equal(logged.mock.callCount(), 1);
    assert.equal(requests.length, 0);
  });
});
