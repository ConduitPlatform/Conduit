import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ConfigController } from '@conduitplatform/module-tools';
import { Config } from '../config/index.js';
import { getDefaultCommunicationsConfig } from '../config/legacyConfigMigration.js';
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

  it('still fails when the provider rejects the email', async () => {
    const service = await serviceWith(() => Promise.reject(new Error('not reached')));
    const provider = (service as unknown as { emailer: { sendEmail: unknown } }).emailer;
    provider.sendEmail = () => Promise.reject(new Error('provider down'));

    await assert.rejects(() => service.sendEmail(undefined, message));
  });
});
