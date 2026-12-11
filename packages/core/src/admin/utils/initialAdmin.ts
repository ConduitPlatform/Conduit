import { randomBytes } from 'node:crypto';

export const INITIAL_ADMIN_USERNAME = 'admin';
const LEGACY_DEFAULT_PASSWORD = 'admin';

const MIN_INITIAL_ADMIN_PASSWORD_LENGTH = 12;

type BootstrapLogger = {
  warn(message: string): unknown;
};

export function generateInitialAdminPassword() {
  return randomBytes(24).toString('base64url');
}

export function shouldSeedInitialAdmin(adminCount: number) {
  return adminCount === 0;
}

/** INITIAL_ADMIN_PASSWORD when set (at least 12 characters), otherwise a generated password. */
export function resolveBootstrapPassword(env: NodeJS.ProcessEnv = process.env) {
  const configured = env.INITIAL_ADMIN_PASSWORD;
  if (configured === undefined || configured === '') {
    return { password: generateInitialAdminPassword(), generated: true };
  }
  if (configured.length < MIN_INITIAL_ADMIN_PASSWORD_LENGTH) {
    throw new Error(
      `INITIAL_ADMIN_PASSWORD must be at least ${MIN_INITIAL_ADMIN_PASSWORD_LENGTH} characters long`,
    );
  }
  return { password: configured, generated: false };
}

export function initialAdminCredentialsBanner(password?: string, headline?: string) {
  const separator = '='.repeat(64);
  return [
    separator,
    headline ?? 'Initial admin user created.',
    `  Username: ${INITIAL_ADMIN_USERNAME}`,
    password !== undefined
      ? `  Password: ${password}`
      : '  Password: the value of INITIAL_ADMIN_PASSWORD',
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
  /** Receives the credentials banner, which must not go through the log transports. */
  output: (text: string) => void;
};

/** Creates the first super admin when no admin exists. */
export async function ensureInitialAdmin(deps: InitialAdminDeps): Promise<boolean> {
  if (!shouldSeedInitialAdmin(await deps.countAdmins())) return false;
  const { password, generated } = resolveBootstrapPassword();
  await deps.createAdmin({
    username: INITIAL_ADMIN_USERNAME,
    password: await deps.hashPassword(password),
    isSuperAdmin: true,
    passwordChangeRequired: true,
  });
  deps.output(initialAdminCredentialsBanner(generated ? password : undefined));
  return true;
}

export type DefaultAdminDeps = {
  findDefaultAdmin: () => Promise<{
    _id: string;
    password: string;
    tokenVersion?: number;
  } | null>;
  comparePasswords: (password: string, hashed: string) => Promise<boolean>;
  hashPassword: (password: string) => Promise<string>;
  /** Resolves to true when the admin still had `expectedPasswordHash` and was updated. */
  updateAdmin: (
    adminId: string,
    expectedPasswordHash: string,
    update: { password: string; passwordChangeRequired: true; tokenVersion: number },
  ) => Promise<boolean>;
  output: (text: string) => void;
  logger: BootstrapLogger;
};

/** Replaces the legacy default password of the `admin` user with a new one. */
export async function rotateDefaultAdminPassword(
  deps: DefaultAdminDeps,
): Promise<boolean> {
  const admin = await deps.findDefaultAdmin();
  if (!admin) return false;
  if (!(await deps.comparePasswords(LEGACY_DEFAULT_PASSWORD, admin.password)))
    return false;
  const { password, generated } = resolveBootstrapPassword();
  // Only write when the hash is still the one matched, so concurrent instances rotate once.
  const modified = await deps.updateAdmin(admin._id, admin.password, {
    password: await deps.hashPassword(password),
    passwordChangeRequired: true,
    tokenVersion: (admin.tokenVersion ?? 0) + 1,
  });
  if (!modified) return false;
  deps.logger.warn(
    `Admin user '${INITIAL_ADMIN_USERNAME}' used the legacy default password; it was replaced and must be changed on next login.`,
  );
  deps.output(
    initialAdminCredentialsBanner(
      generated ? password : undefined,
      'Admin password replaced.',
    ),
  );
  return true;
}
