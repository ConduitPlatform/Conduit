import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { SMTPServer } from 'smtp-server';
import type { DatabaseProvider } from '@conduitplatform/grpc-sdk';
import { ConfigController, RoutingManager } from '@conduitplatform/module-tools';
import * as models from '../models/index.js';
import { EmailProvider } from './index.js';

process.env.CONDUIT_SERVER = '127.0.0.1:1';
process.env.GRPC_KEY ||= 'x'.repeat(64);

const received: string[] = [];
const server = new SMTPServer({
  allowInsecureAuth: true,
  disabledCommands: ['STARTTLS'],
  onAuth: ({ username, password }, _session, callback) =>
    username === 'user' && password === 'secret'
      ? callback(null, { user: username })
      : callback(new Error('Invalid login')),
  onData: (stream, _session, callback) => {
    let mail = '';
    stream
      .on('data', chunk => (mail += chunk))
      .on('end', () => {
        received.push(/^Subject: (.*)$/m.exec(mail)![1].trim());
        callback();
      });
  },
});
let settings: any;

before(async () => {
  server.on('error', () => {});
  server.listen(0, '127.0.0.1');
  await once(server.server, 'listening');
  const { port } = server.server.address() as AddressInfo;
  const auth = { username: 'user', password: 'secret', method: 'PLAIN' };
  settings = {
    smtp: { host: '127.0.0.1', port, secure: false, ignoreTls: false, auth },
  };
});
after(() => server.close());

const send = (provider: EmailProvider, subject: string) =>
  provider.sendEmail(
    provider
      .emailBuilder()
      .setSender('a@example.com')
      .setReceiver('b@example.com')
      .setSubject(subject)
      .setContent('text'),
  );

it('sends mails over SMTP, also when the same settings are applied again', async () => {
  for (const subject of ['first', 'second']) {
    await send(new EmailProvider('smtp', settings), subject);
  }
  assert.deepEqual(received, ['first', 'second']);
});

it('refuses SMTP settings without a port or a host', () => {
  for (const missing of [{ port: undefined }, { port: -1 }, { host: '' }]) {
    const smtp = { ...settings.smtp, ...missing };
    assert.throws(() => new EmailProvider('smtp', { smtp }), /settings are missing/);
  }
});

it('uses the settings it is activated with, which core may not have stored yet', async () => {
  const { default: Email } = await import('../Email.js');
  Object.values(models).forEach(model => model.getInstance({} as DatabaseProvider));
  RoutingManager.ClientController = { setRoutes: () => {} } as any;
  const email: any = new Email();
  const outdated = { transport: 'smtp', transportSettings: { smtp: { port: -1 } } };
  email._grpcSdk = {
    isAvailable: () => true,
    admin: { register: async () => {} },
    config: { get: async () => outdated },
  };
  email.updateHealth = () => {};
  ConfigController.getInstance().config = {
    active: true,
    transport: 'smtp',
    transportSettings: settings,
    storeEmails: { enabled: false, storage: { enabled: false } },
  };
  await email.onConfig();
  await send(email.emailProvider, 'activated');
  assert.equal(received.at(-1), 'activated');
});
