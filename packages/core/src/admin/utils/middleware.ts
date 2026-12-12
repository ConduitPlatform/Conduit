export async function isDev(configManager: any) {
  // A missing core config (Redis lost its keys) must not fail the request: the last
  // known value is used, and without one the environment is not development.
  let config: any = null;
  try {
    config = await (typeof configManager.getForRequest === 'function'
      ? configManager.getForRequest('core')
      : configManager.get('core'));
  } catch {
    // unreadable: same as missing
  }
  const env = config?.env;
  if (env !== 'development') return false;
  return (
    process.env.NODE_ENV !== 'production' || process.env.CONDUIT_ALLOW_DEV_ENV === 'true'
  );
}
