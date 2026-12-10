import type { PeerWatchEdge } from '@conduitplatform/grpc-sdk';

export type PeerEdge = PeerWatchEdge;

/**
 * Builds the declared edge per peer. A peer listed more than once with different
 * edges is watched on both.
 */
export function mergePeerEdges(
  watch: readonly { module: string; edge?: PeerEdge }[],
): Record<string, PeerEdge> {
  const edgeByModule: Record<string, PeerEdge> = {};
  for (const entry of watch) {
    const edge = entry.edge ?? 'rising';
    const existing = edgeByModule[entry.module];
    edgeByModule[entry.module] =
      existing === undefined || existing === edge ? edge : 'both';
  }
  return edgeByModule;
}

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

/**
 * Applies peer status events one at a time, in arrival order, so no transition is
 * lost when several events for the same peer are flushed together.
 */
export function replayPeerEvents(
  prev: Readonly<Record<string, boolean>>,
  events: readonly (readonly [string, boolean])[],
  edgeByModule: Readonly<Record<string, PeerEdge>>,
): { fire: [string, boolean][]; next: Record<string, boolean> } {
  let state: Record<string, boolean> = { ...prev };
  const fire: [string, boolean][] = [];
  for (const [mod, serving] of events) {
    const step = peerTransitionsToFire(state, { [mod]: serving }, edgeByModule);
    fire.push(...step.fire);
    state = step.next;
  }
  return { fire, next: state };
}
