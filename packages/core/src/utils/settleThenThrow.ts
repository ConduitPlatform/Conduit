/**
 * Like Promise.all, but waits for every promise to settle before rejecting with the
 * first rejection reason, so a failed attempt leaves no sibling calls in flight when
 * the next attempt starts.
 */
export async function settleThenThrow(promises: Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(promises);
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
}
