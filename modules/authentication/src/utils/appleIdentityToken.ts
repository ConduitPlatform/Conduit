import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import jwt, { JwtPayload } from 'jsonwebtoken';

export function verifyAppleIdentityToken(
  applePublicKey: string,
  id_token: string,
  expectedAudience: string,
): JwtPayload {
  try {
    return jwt.verify(id_token, applePublicKey, {
      // Apple signs ID tokens with RS256. ES256 is only for the client secret we
      // sign and send to Apple; don't confuse the two.
      algorithms: ['RS256'],
      issuer: 'https://appleid.apple.com',
      audience: expectedAudience,
    }) as JwtPayload;
  } catch {
    throw new ModuleError(errors.APPLE_TOKEN_INVALID);
  }
}
