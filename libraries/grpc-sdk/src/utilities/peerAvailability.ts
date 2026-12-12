/** What `isAvailable` needs to know about a peer client. */
export interface PeerClientState {
  readonly closed: boolean;
  /** Evaluated only when core never reported on the module. */
  readonly active: boolean;
}

/**
 * A peer is available when a client exists, it is not closed and core reports the
 * module as serving. A module core never reported on (a client created directly
 * through `createModuleClient`) falls back to the channel state.
 */
export function isPeerAvailable(
  client: PeerClientState | undefined,
  servingFlag: boolean | undefined,
): boolean {
  if (!client || client.closed) return false;
  if (servingFlag === undefined) return client.active;
  return servingFlag;
}

export interface ListedModule {
  moduleName: string;
  url: string;
  serving: boolean;
}

export interface PeerClientAddress {
  readonly closed: boolean;
  readonly serviceUrl: string;
}

export interface PeerListAction {
  name: string;
  /** the serving flag to record */
  serving: boolean;
  /** set when a client has to be created or moved to this (unresolved) address */
  connectUrl?: string;
  /** whether listeners get a `module-connection-update` event */
  emit: boolean;
}

/**
 * Turns a module list from core into actions. Deliberately has no "close" action: a
 * module that is not serving, or missing from the list, keeps its client (the channel
 * reconnects by itself); a client is only replaced to move to a new address.
 */
export function planModuleListUpdate(input: {
  list: ListedModule[];
  self: string;
  /** modules handled elsewhere (communications' legacy clients) */
  ignore: ReadonlySet<string>;
  clients: Readonly<Record<string, PeerClientAddress | undefined>>;
  flags: ReadonlyMap<string, boolean>;
  resolveUrl: (url: string) => string;
}): PeerListAction[] {
  const { list, self, ignore, clients, flags, resolveUrl } = input;
  const actions: PeerListAction[] = [];
  const listed = new Set<string>();
  for (const m of list) {
    if (m.moduleName === self) continue;
    listed.add(m.moduleName);
    const client = clients[m.moduleName];
    const changed = flags.get(m.moduleName) !== m.serving;
    if (m.serving) {
      const stale = !client || client.closed || client.serviceUrl !== resolveUrl(m.url);
      actions.push({
        name: m.moduleName,
        serving: true,
        connectUrl: m.url,
        emit: changed || stale,
      });
    } else {
      actions.push({
        name: m.moduleName,
        serving: false,
        emit: changed && !!client,
      });
    }
  }
  for (const name of Object.keys(clients)) {
    if (name === self || listed.has(name) || ignore.has(name) || !clients[name]) continue;
    actions.push({
      name,
      serving: false,
      emit: flags.get(name) !== false,
    });
  }
  return actions;
}
