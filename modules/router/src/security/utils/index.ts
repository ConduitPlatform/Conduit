import { Request } from 'express';
import bcrypt from 'bcrypt';
import { PlatformTypesEnum } from '@conduitplatform/grpc-sdk';
import { domainMatches, secretMatchesDigest } from '../clientValidation.logic.js';

export async function validateClient(
  req: Request,
  client: {
    platform: string;
    domain?: string;
    clientSecret: string;
  },
  fromRedis: boolean,
) {
  if (client.platform === PlatformTypesEnum.WEB && client.domain) {
    // works for Express requests and raw engine requests
    const sendDomain = req.headers.origin ?? req.hostname ?? req.headers.host ?? '';
    return domainMatches(client.domain, sendDomain);
  }
  const clientsecret = req.headers.clientsecret;
  if (typeof clientsecret !== 'string') return false;
  if (fromRedis) {
    // cached entries hold a sha256 digest of the secret
    return secretMatchesDigest(clientsecret, client.clientSecret);
  }
  return await bcrypt.compare(clientsecret, client.clientSecret);
}
