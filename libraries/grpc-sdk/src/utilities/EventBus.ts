import { RedisManager } from './RedisManager.js';
import { Cluster, Redis } from 'ioredis';
import crypto from 'crypto';
import { getLogger } from './GrpcSdkContext.js';

type ChannelCallbacks = Map<string, (message: string) => void>;

export class EventBus {
  private _clientSubscriber: Redis | Cluster;
  private _clientPublisher: Redis | Cluster;
  /** channelName -> subscriberId -> callback */
  private _channelCallbacks: Map<string, ChannelCallbacks>;
  /** subscriberId -> channelName */
  private _subscriberChannels: Map<string, string>;
  /** channels with a successful Redis SUBSCRIBE */
  private _redisSubscribedChannels: Set<string>;
  private _subscribeInFlight = new Map<string, Promise<void>>();
  private _signature: string;
  private _anonymousSubscriberSeq = 0;
  private _shuttingDown = false;
  /** ioredis keyPrefix does not apply to pub/sub channels */
  private readonly _channelPrefix: string;

  constructor(redisManager: RedisManager) {
    this._channelCallbacks = new Map();
    this._subscriberChannels = new Map();
    this._redisSubscribedChannels = new Set();
    this._channelPrefix = redisManager.prefix;
    // INFO (the ready check) is refused once a connection is in subscriber mode, and a
    // reconnecting subscriber can be there before its ready check runs; this client only
    // subscribes, and ioredis resubscribes by itself when it is ready again.
    this._clientSubscriber = redisManager.getClient({
      keyPrefix: 'bus_',
      enableReadyCheck: false,
    });
    this._clientPublisher = redisManager.getClient({ keyPrefix: 'bus_' });
    this._signature = crypto.randomBytes(20).toString('hex');
    this._clientSubscriber.on('ready', () => {
      getLogger().log('The Bus is in the station...hehe');
    });
    this._clientSubscriber.on('message', (channel: string, message: string) => {
      if (!channel.startsWith(this._channelPrefix)) return;
      this.dispatch(channel.slice(this._channelPrefix.length), message);
    });
    process.on('exit', () => {
      this.quit();
    });
  }

  quit(): void {
    if (this._shuttingDown) return;
    this._shuttingDown = true;
    // quit() rejects when the connection is already gone, e.g. Redis was away
    Promise.resolve(this._clientSubscriber.quit()).catch(() => {});
    Promise.resolve(this._clientPublisher.quit()).catch(() => {});
  }

  unsubscribe(subscriberId: string): void {
    const channelName = this._subscriberChannels.get(subscriberId);
    if (!channelName) {
      return;
    }
    const callbacks = this._channelCallbacks.get(channelName);
    callbacks?.delete(subscriberId);
    this._subscriberChannels.delete(subscriberId);
    if (callbacks && callbacks.size === 0) {
      this._channelCallbacks.delete(channelName);
      if (this._redisSubscribedChannels.delete(channelName)) {
        this._clientSubscriber.unsubscribe(this.redisChannel(channelName), () => {});
      }
    }
  }

  subscribe(
    channelName: string,
    callback: (message: string) => void,
    subscriberId?: string,
  ): void {
    void this.subscribeAck(channelName, callback, subscriberId).catch(err => {
      getLogger().error(
        `EventBus subscribe failed for ${channelName}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
  }

  async subscribeAck(
    channelName: string,
    callback: (message: string) => void,
    subscriberId?: string,
  ): Promise<void> {
    if (this._shuttingDown) {
      return;
    }
    const id =
      subscriberId ??
      `anon:${channelName}:${++this._anonymousSubscriberSeq}:${crypto.randomBytes(4).toString('hex')}`;
    if (subscriberId) {
      this.unsubscribe(subscriberId);
    }

    let callbacks = this._channelCallbacks.get(channelName);
    if (!callbacks) {
      callbacks = new Map();
      this._channelCallbacks.set(channelName, callbacks);
    }
    callbacks.set(id, callback);
    this._subscriberChannels.set(id, channelName);

    if (this._redisSubscribedChannels.has(channelName)) {
      return;
    }

    let inFlight = this._subscribeInFlight.get(channelName);
    if (!inFlight) {
      const redisSubscribe = () =>
        new Promise<void>((resolve, reject) => {
          // every subscriber left while we waited for the connection
          if (this._shuttingDown || !this._channelCallbacks.has(channelName)) {
            resolve();
            return;
          }
          this._clientSubscriber.subscribe(this.redisChannel(channelName), err => {
            if (err) {
              reject(err);
              return;
            }
            this._redisSubscribedChannels.add(channelName);
            resolve();
          });
        });
      inFlight = (
        this.subscriberReady()
          ? redisSubscribe()
          : this.waitForSubscriber().then(redisSubscribe)
      ).finally(() => {
        this._subscribeInFlight.delete(channelName);
      });
      this._subscribeInFlight.set(channelName, inFlight);
    }

    try {
      await inFlight;
    } catch (err) {
      if (!this._redisSubscribedChannels.has(channelName)) {
        this.removeChannelCallbacks(channelName);
      }
      this.unsubscribe(id);
      throw err;
    }
  }

  publish(channelName: string, message: string) {
    message = message + `CND_Signature:${this._signature}`;
    this._clientPublisher
      .publish(this.redisChannel(channelName), message)
      .catch((err: Error) => {
        getLogger().error(`EventBus publish failed for ${channelName}: ${err.message}`);
      });
  }

  /**
   * ioredis writes SUBSCRIBE while the connection is still in the handshake
   * ('connect') because the command carries the 'loading' flag. The ready check
   * then sends INFO on a connection already in subscriber mode, which fails.
   * SUBSCRIBE must wait for 'ready'; ioredis resubscribes by itself on reconnects.
   */
  private subscriberReady(): boolean {
    const status = (this._clientSubscriber as { status?: string }).status;
    return status === undefined || status === 'ready';
  }

  private waitForSubscriber(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const client = this._clientSubscriber;
      const onReady = () => {
        client.off('end', onEnd);
        resolve();
      };
      const onEnd = () => {
        client.off('ready', onReady);
        reject(new Error('Redis subscriber connection closed'));
      };
      client.once('ready', onReady);
      client.once('end', onEnd);
    });
  }

  private redisChannel(channelName: string): string {
    return this._channelPrefix + channelName;
  }

  private removeChannelCallbacks(channelName: string): void {
    const callbacks = this._channelCallbacks.get(channelName);
    if (!callbacks) {
      return;
    }
    for (const subId of callbacks.keys()) {
      this._subscriberChannels.delete(subId);
    }
    this._channelCallbacks.delete(channelName);
  }

  private dispatch(channel: string, message: string): void {
    const callbacks = this._channelCallbacks.get(channel);
    if (!callbacks || callbacks.size === 0) {
      return;
    }
    let payload = message;
    if (message.indexOf('CND_Signature') !== -1) {
      if (message.indexOf(this._signature) !== -1) {
        return;
      }
      payload = message.split('CND_Signature:')[0];
    }
    for (const fn of callbacks.values()) {
      try {
        const result: unknown = fn(payload);
        if (isPromise(result)) {
          void result.catch(err => {
            this.logHandlerError(channel, err);
          });
        }
      } catch (err) {
        this.logHandlerError(channel, err);
      }
    }
  }

  private logHandlerError(channel: string, err: unknown): void {
    const detail = err instanceof Error ? err.message : String(err);
    getLogger().error(`EventBus dropped handler error on ${channel}: ${detail}`);
  }
}

function isPromise(value: unknown): value is Promise<unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as Promise<unknown>).then === 'function'
  );
}
