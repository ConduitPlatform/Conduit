import Mail from 'nodemailer/lib/mailer/index.js';
import { SentMessageInfo } from './interfaces/index.js';
import { MailgunConfig } from './mailgun/mailgun.config.js';
import { isEmpty, isNil } from 'lodash-es';
import { MandrillConfig } from './mandrill/mandrill.config.js';
import { EmailBuilderClass } from './models/EmailBuilderClass.js';
import { SendGridConfig } from './sendgrid/sendgrid.config.js';
import { EmailProviderClass } from './models/EmailProviderClass.js';
import { MailgunProvider } from './mailgun/MailgunProvider.js';
import { MandrillProvider } from './mandrill/MandrilProvider.js';
import { SendgridProvider } from './sendgrid/SendgridProvider.js';
import { SmtpProvider } from './smtp/SmtpProvider.js';
import { ConfigController } from '@conduitplatform/module-tools';
import { Indexable } from '@conduitplatform/grpc-sdk';
import { MailersendConfig } from './mailersend/mailersend.config.js';
import { MailersendProvider } from './mailersend/MailersendProvider.js';
import { AmazonSesProvider } from './amazonSes/AmazonSesProvider.js';
import { MockEmailProvider } from './mock/MockEmailProvider.js';
import { MailkubeProvider } from './mailkube/MailkubeProvider.js';

export class EmailProvider {
  _transport?: EmailProviderClass;
  _transportName?: string;

  constructor(transport: string, transportSettings: any) {
    if (transport === 'mailgun') {
      this._transportName = 'mailgun';
      const { apiKey, proxy, host } = transportSettings.mailgun;
      let domain = ConfigController.getInstance().config.email.sendingDomain;
      if (!isEmpty(transportSettings.mailgun.domain)) {
        domain = transportSettings.mailgun.domain;
      }
      if (isEmpty(apiKey) || isEmpty(domain) || isEmpty(host)) {
        throw new Error('Mailgun transport settings are missing');
      }
      const mailgunSettings: MailgunConfig = {
        auth: {
          api_key: apiKey,
          domain,
        },
        proxy,
        host,
      };
      this._transport = new MailgunProvider(mailgunSettings);
    } else if (transport === 'smtp') {
      this._transportName = 'smtp';

      const { smtp } = transportSettings;
      const { port, host } = smtp;
      if (isNil(port) || port <= 0 || isEmpty(host)) {
        throw new Error('Smtp transport settings are missing');
      }
      smtp.auth.user = smtp.auth.username;
      smtp.auth.pass = smtp.auth.password;
      if (smtp.ignoreTls) {
        smtp.tls = {
          rejectUnauthorized: false,
        };
        delete smtp.ignoreTls;
      }
      delete smtp.auth.method;
      delete smtp.auth.username;
      delete smtp.auth.password;

      this._transport = new SmtpProvider({
        ...smtp,
      });
    } else if (transport === 'mandrill') {
      this._transportName = 'mandrill';
      const { apiKey } = transportSettings.mandrill;
      if (isEmpty(apiKey)) {
        throw new Error('Mandrill transport settings are missing');
      }
      const mandrillSettings: MandrillConfig = {
        auth: { apiKey },
      };
      this._transport = new MandrillProvider(mandrillSettings);
    } else if (transport === 'sendgrid') {
      this._transportName = 'sendgrid';
      const { residency, apiKey } = transportSettings.sendgrid;
      if (isEmpty(apiKey) || isEmpty(residency)) {
        throw new Error('Sendgrid transport settings are missing');
      }
      const sgSettings: SendGridConfig = {
        apiKey,
        residency,
      };
      this._transport = new SendgridProvider(sgSettings);
    } else if (transport === 'mailersend') {
      this._transportName = 'mailersend';
      const { host, port, apiKey } = transportSettings.mailersend;
      if (!host || !port || !apiKey) {
        throw new Error('Mailersend transport settings are missing');
      }
      const mailersendSettings: MailersendConfig = {
        host,
        port,
        apiKey,
      };
      this._transport = new MailersendProvider(mailersendSettings);
    } else if (transport === 'amazonSes') {
      this._transportName = 'amazonSes';
      const { accessKeyId, secretAccessKey, region } = transportSettings.amazonSes;
      if (!accessKeyId || !secretAccessKey || !region) {
        throw new Error('Amazon SES transport settings are missing');
      }
      this._transport = new AmazonSesProvider(transportSettings.amazonSes);
    } else if (transport === 'mailkube') {
      this._transportName = 'mailkube';
      const { apiKey, userAgentSuffix } = transportSettings.mailkube;
      if (isEmpty(apiKey)) {
        throw new Error('Mailkube transport settings are missing');
      }
      this._transport = new MailkubeProvider({ apiKey, userAgentSuffix });
    } else if (transport === 'mock') {
      this._transportName = 'mock';
      this._transport = new MockEmailProvider();
    } else {
      this._transportName = undefined;
      this._transport = undefined;
      throw new Error('You need to specify a correct transport');
    }
  }

  emailBuilder(): EmailBuilderClass<Mail.Options> {
    if (!this._transport) {
      throw new Error('Email  transport not initialized!');
    }
    return this._transport.getBuilder();
  }

  sendEmail(
    email: EmailBuilderClass<Mail.Options>,
  ): Promise<SentMessageInfo> | undefined {
    if (!this._transport) {
      throw new Error('Email  transport not initialized!');
    }
    return this._transport.sendEmail(email.getMailObject());
  }

  getEmailStatus(messageId: string): Promise<Indexable> {
    if (!this._transport) {
      throw new Error('Email transport not initialized!');
    }
    return this._transport.getEmailStatus(messageId);
  }
}
