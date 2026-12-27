import { Request } from 'express';
import bcrypt from 'bcrypt';
import { PlatformTypesEnum } from '@conduitplatform/grpc-sdk';
import { secretMatchesDigest, wildcardMatches } from '../clientValidation.logic.js';

export async function validateClient(
  req: Request,
  client: {
    platform: string;
    domain?: string;
    clientSecret: string;
  },
  fromRedis: boolean,
) {
  let match;
  if (client.platform === PlatformTypesEnum.WEB && client.domain) {
    if (client.domain === '*') return true;
    const isRegex = client.domain.includes('*');
    // works for Express requests and raw engine requests
    const sendDomain =
      req.headers.origin ?? req.hostname ?? req.headers.host?.replace(/:\d+$/, '') ?? '';
    if (isRegex) {
      match = wildcardMatches(client.domain, sendDomain);
    } else {
      match = client.domain === sendDomain;
    }
    return match;
  }
  const clientsecret: string = req.headers.clientsecret as string;
  if (fromRedis) {
    // cached entries hold a sha256 digest of the secret
    return secretMatchesDigest(clientsecret, client.clientSecret);
  }
  return await bcrypt.compare(clientsecret, client.clientSecret);
}
