export default {
  doc: 'The options for the conduit communications provider',
  // Email configuration
  email: {
    active: {
      format: 'Boolean',
      default: false,
    },
    transport: {
      doc: 'Email transport provider. Options: smtp, mailgun, mandrill, sendgrid, mailersend, amazonSes, mailkube, mock (local dev - logs only)',
      format: 'String',
      default: 'smtp',
    },
    sendingDomain: {
      format: 'String',
      default: 'conduit.com',
    },
    transportSettings: {
      mailgun: {
        apiKey: {
          doc: 'The email service API key',
          format: 'String',
          default: '',
        },
        host: {
          doc: 'The host for email service',
          format: 'String',
          default: '',
        },
        proxy: {
          doc: 'The email proxy',
          format: 'String',
          default: '',
        },
      },
      smtp: {
        port: {
          doc: 'The port the SMTP server is listening on',
          format: 'Number',
          default: -1,
        },
        secure: {
          format: 'Boolean',
          default: false,
        },
        ignoreTls: {
          format: 'Boolean',
          default: false,
        },
        host: {
          doc: 'The SMTP server address',
          format: 'String',
          default: '',
        },
        auth: {
          username: {
            format: 'String',
            default: '',
          },
          password: {
            format: 'String',
            default: '',
          },
          method: {
            format: 'String',
            default: 'PLAIN',
          },
        },
      },
      mandrill: {
        apiKey: {
          doc: 'The Mandrill API key',
          format: 'String',
          default: '',
        },
      },
      sendgrid: {
        residency: {
          doc: 'Sets the host for sendgrid provider. SendGrid Default: global',
          format: 'String',
          default: 'global',
        },
        apiKey: {
          doc: 'The SendGrid API key',
          format: 'String',
          default: '',
        },
      },
      mailersend: {
        host: {
          doc: 'The email service API host',
          format: 'String',
          default: '',
        },
        port: {
          doc: 'The port the SMTP server is listening on',
          format: 'Number',
          default: -1,
        },
        apiKey: {
          doc: 'The email service API key',
          format: 'String',
          default: '',
        },
      },
      amazonSes: {
        region: {
          format: 'String',
          default: '',
          doc: 'The email service API region',
        },
        accessKeyId: {
          format: 'String',
          default: '',
          doc: 'The email service access key identifier',
        },
        secretAccessKey: {
          format: 'String',
          default: '',
          doc: 'The email service secret access key',
        },
      },
      mailkube: {
        apiKey: {
          doc: 'The Mailkube API key',
          format: 'String',
          default: '',
        },
        userAgentSuffix: {
          doc: 'Token appended to the User-Agent of Mailkube API requests, empty for none',
          format: 'String',
          default: 'conduit',
        },
      },
    },
    storeEmails: {
      enabled: {
        doc: 'Defines if sent email info should be stored in database',
        format: 'Boolean',
        default: false,
      },
      storage: {
        enabled: {
          doc: 'Defines if email content should be stored in storage',
          format: 'Boolean',
          default: false,
        },
        container: {
          doc: 'The storage container for emails',
          format: 'String',
          default: 'conduit',
        },
        folder: {
          doc: 'The storage folder for emails',
          format: 'String',
          default: 'cnd-stored-emails',
        },
      },
      cleanupSettings: {
        enabled: {
          doc: 'Settings for deleting old stored emails',
          format: 'Boolean',
          default: false,
        },
        repeat: {
          doc: 'Time in milliseconds to repeat the cleanup job',
          format: 'Number',
          default: 6 * 60 * 60 * 1000,
        },
        limit: {
          doc: 'Amount of stored emails to be deleted upon cleanup',
          format: 'Number',
          default: 100,
        },
      },
    },
  },
  // Push Notifications configuration
  pushNotifications: {
    active: {
      format: 'Boolean',
      default: false,
    },
    providerName: {
      format: 'String',
      default: 'basic',
    },
    firebase: {
      projectId: {
        format: 'String',
        default: '',
      },
      privateKey: {
        format: 'String',
        default: '',
      },
      clientEmail: {
        format: 'String',
        default: '',
      },
    },
    onesignal: {
      appId: {
        format: 'String',
        default: '',
      },
      apiKey: {
        format: 'String',
        default: '',
      },
    },
    sns: {
      accessKeyId: {
        format: 'String',
        default: '',
      },
      secretAccessKey: {
        format: 'String',
        default: '',
      },
      region: {
        format: 'String',
        default: '',
      },
      gcmApplicationArn: {
        format: 'String',
        default: '',
      },
      apnsApplicationArn: {
        format: 'String',
        default: '',
      },
    },
  },
  // SMS configuration
  sms: {
    active: {
      format: 'Boolean',
      default: false,
    },
    providerName: {
      doc: 'SMS provider. Options: twilio, awsSns, messageBird, mock (local dev - logs only)',
      format: 'String',
      default: 'twilio',
    },
    twilio: {
      phoneNumber: {
        format: 'String',
        default: '',
        optional: true,
      },
      accountSID: {
        format: 'String',
        default: '',
      },
      authToken: {
        format: 'String',
        default: '',
      },
      verify: {
        active: {
          format: 'Boolean',
          default: false,
        },
        serviceSid: {
          format: 'String',
          default: '',
        },
      },
    },
    awsSns: {
      region: {
        format: 'String',
        default: '',
      },
      accessKeyId: {
        format: 'String',
        default: '',
      },
      secretAccessKey: {
        format: 'String',
        default: '',
      },
    },
    messageBird: {
      accessKeyId: {
        format: 'String',
        default: '',
      },
      originatorName: {
        format: 'String',
        default: '',
      },
    },
  },
  // Orchestration settings
  orchestration: {
    retryAttempts: {
      format: 'Number',
      default: 3,
    },
    retryDelay: {
      format: 'Number',
      default: 1000,
    },
    timeout: {
      format: 'Number',
      default: 30000,
    },
    fallbackTimeout: {
      format: 'Number',
      default: 5000,
    },
  },
};
