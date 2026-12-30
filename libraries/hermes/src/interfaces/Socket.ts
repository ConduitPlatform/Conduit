import {
  ConduitRouteReturnDefinition,
  Indexable,
  TYPE,
  UntypedArray,
} from '@conduitplatform/grpc-sdk';

export interface ConduitSocketParameters {
  event: string;
  socketId: string;
  params?: UntypedArray;
  context?: Indexable;
  recoveredRooms?: string[];
}

export type ConduitSocketParamTypes = (TYPE | ConduitSocketParamTypes)[];

export interface ConduitSocketOptions {
  path: string;
  name?: string;
  description?: string;
  middlewares?: string[];
  onRecovered?: ConduitSocketEventHandler;
}

export type EventResponse = {
  event: string;
  data: string;
  receivers?: string[];
  rooms?: string[];
};

export function isInstanceOfEventResponse(object: Indexable): object is EventResponse {
  if (!('receivers' in object)) return false;
  if (!('data' in object)) return false;

  return 'event' in object && object.event !== '';
}

export type JoinRoomResponse = {
  event: 'join-room';
  rooms: string[];
};

export type LeaveRoomResponse = {
  event: 'leave-room';
  rooms: string[];
};

export type ConduitSocketHandlerResponse = Promise<
  EventResponse | JoinRoomResponse | LeaveRoomResponse
>;

export type ConduitSocketEventHandler = (
  request: ConduitSocketParameters,
) => ConduitSocketHandlerResponse;

export interface ConduitSocketEvent {
  name: string;
  params?: ConduitSocketParamTypes;
  returnType?: ConduitRouteReturnDefinition;
  handler: ConduitSocketEventHandler;
}

export class ConduitSocket {
  private _input: ConduitSocketOptions;
  private _events: Map<string, ConduitSocketEvent>;

  constructor(input: ConduitSocketOptions, events: Map<string, ConduitSocketEvent>) {
    this._input = input;
    this._events = events;
  }

  get events(): Map<string, ConduitSocketEvent> {
    return this._events;
  }

  get input(): ConduitSocketOptions {
    return this._input;
  }

  /** Handles events like the given socket, e.g. the same one at another module address. */
  useHandlersOf(socket: ConduitSocket) {
    this._input = socket._input;
    this._events = socket._events;
  }

  executeRequest(request: ConduitSocketParameters): ConduitSocketHandlerResponse {
    if (this._events.has(request.event)) {
      return this._events.get(request.event)!.handler(request);
    } else if (this._events.has('any')) {
      return this._events.get('any')!.handler(request);
    }
    return Promise.reject('no such event registered');
  }

  executeRecovered(
    request: ConduitSocketParameters,
  ): ConduitSocketHandlerResponse | null {
    if (this._input.onRecovered) {
      return this._input.onRecovered(request);
    }
    if (this._events.has('recovered')) {
      return this._events.get('recovered')!.handler(request);
    }
    return null;
  }
}

export interface EventsProtoDescription {
  [name: string]: {
    grpcFunction: string;
    params: string;
    returns: {
      name: string;
      fields: string;
    };
  };
}

export interface SocketProtoDescription {
  options: ConduitSocketOptions;
  // JSON stringify EventsProtoDescription
  events: string;
}

export function instanceOfSocketProtoDescription(
  object: Indexable,
): object is SocketProtoDescription {
  if (!('options' in object)) {
    return false;
  }

  return 'events' in object && object.events !== '';
}
