import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ConfigController } from '@conduitplatform/module-tools';
import { Config } from '../config/index.js';
import { getDefaultCommunicationsConfig } from '../config/legacyConfigMigration.js';
import { QueueController } from '../controllers/queue.controller.js';
import { EmailRecord } from '../models/index.js';
import { EmailService } from './email.service.js';

const message = { email: 'user@example.com', subject: 'Code', body: '123456' };

async function serviceWith(createFileByUrl: () => Promise<never>) {
  const config: Config = getDefaultCommunicationsConfig();
  config.email.active = true;
  config.email.transport = 'mock';
  config.email.storeEmails.enabled = true;
  config.email.storeEmails.storage.enabled = true;
  ConfigController.getInstance().config = config;
  const service = new EmailService({
    storage: { createFileByUrl },
  } as unknown as ConduitGrpcSdk);
  await service.initEmailProvider(config);
  return service;
}

describe('sendEmail with stored emails', () => {
  it('reports the email as sent when storing it fails', async t => {
    const logged: string[] = [];
    t.mock.method(ConduitGrpcSdk.Logger, 'error', (entry: unknown) => {
      logged.push(String(entry));
    });
    let attempts = 0;
    const service = await serviceWith(() => {
      attempts++;
      return Promise.reject(new Error('Files in public containers must be public'));
    });

    const result = await service.sendEmail(undefined, message);

    assert.match(result.messageId!, /^mock-/);
    assert.equal(attempts, 1);
    assert.deepEqual(logged, [
      'Email sent but not stored: Files in public containers must be public',
    ]);
  });

  it('logs a status check that could not be queued for a stored email', async t => {
    const logged: string[] = [];
    for (const level of ['warn', 'error'] as const) {
      t.mock.method(ConduitGrpcSdk.Logger, level, (entry: unknown) => {
        logged.push(String(entry));
      });
    }
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const create = t.mock.fn(async () => ({ _id: 'record' }));
    t.mock.method(EmailRecord, 'getInstance', () => ({ create }));
    t.mock.method(QueueController, 'getInstance', () => ({
      addEmailStatusJob: () => Promise.reject(new Error('redis down')),
    }));
    const service = await serviceWith(() => Promise.reject(new Error('not reached')));
    const config = ConfigController.getInstance().config as Config;
    config.email.storeEmails.storage.enabled = false;
    // the mock provider stays, but the mock transport name would skip the status check
    config.email.transport = 'mailgun';

    const result = await service.sendEmail(undefined, message);

    assert.match(result.messageId!, /^mock-/);
    assert.equal(create.mock.callCount(), 1);
    // past the wait limit: a finished recording must not be reported as still pending
    t.mock.timers.tick(2000);
    assert.deepEqual(
      logged.filter(entry => entry.startsWith('Email')),
      ['Email stored but its status check was not queued: redis down'],
    );
  });

  it('stops waiting for a stalled upload and logs its later failure', async t => {
    const logged: string[] = [];
    for (const level of ['warn', 'error'] as const) {
      t.mock.method(ConduitGrpcSdk.Logger, level, (entry: unknown) => {
        logged.push(String(entry));
      });
    }
    const upload = Promise.withResolvers<never>();
    const started = Promise.withResolvers<void>();
    const service = await serviceWith(() => {
      started.resolve();
      return upload.promise;
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });

    let sent = false;
    const send = service.sendEmail(undefined, message).then(() => (sent = true));
    await started.promise;
    t.mock.timers.tick(1999);
    await setImmediate();
    assert.equal(sent, false);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(sent, true);
    await send;

    upload.reject(new Error('upload timed out'));
    await setImmediate();
    // node's MockTimers experimental warning reaches the logger too
    assert.deepEqual(
      logged.filter(entry => entry.startsWith('Email')),
      [
        'Email sent, but recording it is still pending after 2000ms',
        'Email sent but not stored: upload timed out',
      ],
    );
  });

  it('keeps the message id when the provider is cleared during the send', async () => {
    const service = await serviceWith(() => Promise.reject(new Error('not reached')));
    (ConfigController.getInstance().config as Config).email.storeEmails.enabled = false;
    const internals = service as unknown as {
      emailer?: { sendEmail: (builder: unknown) => Promise<unknown> };
    };
    const provider = internals.emailer!;
    const sendEmail = provider.sendEmail.bind(provider);
    let delivered: unknown;
    provider.sendEmail = async builder => {
      delivered = await sendEmail(builder);
      internals.emailer = undefined;
      return delivered;
    };

    const result = await service.sendEmail(undefined, message);

    assert.match(result.messageId!, /^mock-/);
    assert.equal(result.messageId, (delivered as { messageId?: string }).messageId);
  });

  it('still fails when the provider rejects the email', async () => {
    const service = await serviceWith(() => Promise.reject(new Error('not reached')));
    const provider = (service as unknown as { emailer: { sendEmail: unknown } }).emailer;
    provider.sendEmail = () => Promise.reject(new Error('provider down'));

    await assert.rejects(() => service.sendEmail(undefined, message));
  });
});
