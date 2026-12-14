/** A sleep that does not keep the process alive. */
export const sleepUnref = (ms: number) =>
  new Promise<void>(resolve => {
    setTimeout(resolve, ms).unref();
  });
