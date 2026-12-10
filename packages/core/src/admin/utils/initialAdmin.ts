import { randomBytes } from 'node:crypto';

export const INITIAL_ADMIN_USERNAME = 'admin';
const LEGACY_DEFAULT_PASSWORD = 'admin';

type BootstrapLogger = {
  info(message: string): unknown;
  warn(message: string): unknown;
};

export function generateInitialAdminPassword() {
  return randomBytes(24).toString('base64url');
}

export function shouldSeedInitialAdmin(adminCount: number) {
  return adminCount === 0;
}

export function initialAdminCredentialsBanner(password: string) {
  const separator = '='.repeat(64);
  return [
    separator,
    'Initial admin user created.',
    `  Username: ${INITIAL_ADMIN_USERNAME}`,
    `  Password: ${password}`,
    '  You will be asked to change this password on first login.',
    separator,
  ].join('\n');
}

export type InitialAdminDeps = {
  countAdmins: () => Promise<number>;
  hashPassword: (password: string) => Promise<string>;
  createAdmin: (admin: {
    username: string;
    password: string;
    isSuperAdmin: boolean;
    passwordChangeRequired: boolean;
  }) => Promise<unknown>;
  logger: BootstrapLogger;
};

/** Creates the first super admin with a random password when no admin exists. */
export async function ensureInitialAdmin(deps: InitialAdminDeps): Promise<boolean> {
  if (!shouldSeedInitialAdmin(await deps.countAdmins())) return false;
  const password = generateInitialAdminPassword();
  await deps.createAdmin({
    username: INITIAL_ADMIN_USERNAME,
    password: await deps.hashPassword(password),
    isSuperAdmin: true,
    passwordChangeRequired: true,
  });
  deps.logger.info(initialAdminCredentialsBanner(password));
  return true;
}

export type DefaultAdminDeps = {
  findDefaultAdmin: () => Promise<{
    _id: string;
    password: string;
    passwordChangeRequired?: boolean;
  } | null>;
  comparePasswords: (password: string, hashed: string) => Promise<boolean>;
  requirePasswordChange: (adminId: string) => Promise<unknown>;
  logger: BootstrapLogger;
};

/** Flags the default admin for a password change while it still uses the old default password. */
export async function flagDefaultAdminPassword(deps: DefaultAdminDeps): Promise<boolean> {
  const admin = await deps.findDefaultAdmin();
  if (!admin || admin.passwordChangeRequired === true) return false;
  if (!(await deps.comparePasswords(LEGACY_DEFAULT_PASSWORD, admin.password)))
    return false;
  await deps.requirePasswordChange(admin._id);
  deps.logger.warn(
    `Admin user '${INITIAL_ADMIN_USERNAME}' still uses the default password; it must be changed on next login.`,
  );
  return true;
}
