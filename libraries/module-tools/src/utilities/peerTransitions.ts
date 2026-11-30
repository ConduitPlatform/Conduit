export type PeerEdge = 'rising' | 'falling' | 'both';

/**
 * Decides which declared peer hooks fire for a batch of peer statuses.
 *
 * Every state change is recorded, including the ones the declared edge ignores, so a
 * peer that goes down and comes back up fires its rising edge again.
 */
export function peerTransitionsToFire(
  prev: Readonly<Record<string, boolean>>,
  statuses: Readonly<Record<string, boolean>>,
  edgeByModule: Readonly<Record<string, PeerEdge>>,
): { fire: [string, boolean][]; next: Record<string, boolean> } {
  const next = { ...prev };
  const fire: [string, boolean][] = [];
  for (const [mod, serving] of Object.entries(statuses)) {
    if (prev[mod] === serving) continue;
    next[mod] = serving;
    const edge = edgeByModule[mod] ?? 'both';
    if (edge === 'both' || (edge === 'rising') === serving) {
      fire.push([mod, serving]);
    }
  }
  return { fire, next };
}
