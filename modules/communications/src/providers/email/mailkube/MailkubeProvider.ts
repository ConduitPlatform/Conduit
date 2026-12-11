import { ModuleError } from '@conduitplatform/module-tools';
import { Indexable } from '@conduitplatform/grpc-sdk';
import { createTransport, SentMessageInfo } from 'nodemailer';
import { Options } from 'nodemailer/lib/mailer/index.js';
import { errors } from '../../../errors.js';
import { DeleteEmailTemplate, Template } from '../interfaces/index.js';
import { EmailBuilderClass, EmailProviderClass } from '../models/index.js';
import { NodemailerBuilder } from '../nodemailer/nodemailerBuilder.js';
import { MailkubeConfig } from './mailkube.config.js';
import { initialize as initializeMailkube } from './mailkube.js';

export class MailkubeProvider extends EmailProviderClass {
  constructor(mailkubeSettings: MailkubeConfig) {
    super(createTransport(initializeMailkube(mailkubeSettings)));
  }

  listTemplates(): Promise<Template[]> {
    throw new ModuleError(errors.EMAIL_OPERATION_UNSUPPORTED);
  }

  getTemplateInfo(): Promise<Template> {
    throw new ModuleError(errors.EMAIL_OPERATION_UNSUPPORTED);
  }

  createTemplate(): Promise<Template> {
    throw new ModuleError(errors.EMAIL_OPERATION_UNSUPPORTED);
  }

  updateTemplate(): Promise<Template> {
    throw new ModuleError(errors.EMAIL_OPERATION_UNSUPPORTED);
  }

  deleteTemplate(): Promise<DeleteEmailTemplate> {
    throw new ModuleError(errors.EMAIL_OPERATION_UNSUPPORTED);
  }

  getBuilder(): EmailBuilderClass<Options> {
    return new NodemailerBuilder();
  }

  getEmailStatus(): Promise<Indexable> {
    throw new ModuleError(errors.EMAIL_OPERATION_UNSUPPORTED);
  }

  getMessageId(info: SentMessageInfo): string | undefined {
    return info.messageId;
  }
}
