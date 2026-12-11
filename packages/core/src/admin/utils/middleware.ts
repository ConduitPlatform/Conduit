export async function isDev(configManager: any) {
  // TODO: Optimize me
  const env = await configManager.get('core').then((res: any) => res.env);
  if (env !== 'development') return false;
  return (
    process.env.NODE_ENV !== 'production' || process.env.CONDUIT_ALLOW_DEV_ENV === 'true'
  );
}
