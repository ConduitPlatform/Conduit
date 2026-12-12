export type ModelsInitializerOptions = {
  /** Schema registration and migration; only repeated until it has succeeded once. */
  register: () => Promise<unknown>;
  /** The first DB -> Redis config sync; runs on every attempt. */
  sync: () => Promise<unknown>;
  /** Called once, when the first attempt starts. */
  onFirstAttempt: () => void;
};

/**
 * Takes its steps as parameters so that this module has no runtime imports: the tests
 * load it through node's type stripping, which cannot resolve the `.js` specifiers
 * used in src.
 */
export function createModelsInitializer(options: ModelsInitializerOptions) {
  const { register, sync, onFirstAttempt } = options;
  let registered = false;
  let started = false;
  return async function initializeModels() {
    if (!started) {
      started = true;
      onFirstAttempt();
    }
    // Retried when only the sync failed; the schemas are already in place.
    if (!registered) {
      await register();
      registered = true;
    }
    await sync();
  };
}
