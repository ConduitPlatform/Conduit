import {
  ConduitReturn,
  ConduitRouteOptions,
  ConduitRouteParameters,
  ConduitRouteReturnDefinition,
} from '@conduitplatform/grpc-sdk';

export class ConduitRoute {
  private _returnType: ConduitRouteReturnDefinition;
  private _input: ConduitRouteOptions;
  private _handler: (request: ConduitRouteParameters) => Promise<any>;

  constructor(
    input: ConduitRouteOptions,
    type: ConduitRouteReturnDefinition,
    handler: (request: ConduitRouteParameters) => Promise<any>,
  ) {
    this._input = input;
    this._returnType = type;
    this._handler = handler;
  }

  get returnTypeName(): string {
    return this._returnType.name;
  }

  get input(): ConduitRouteOptions {
    return this._input;
  }

  get returnTypeFields(): ConduitReturn {
    return this._returnType.fields;
  }

  /** Serves requests like the given route, e.g. the same one at another module address. */
  useHandlerOf(route: ConduitRoute) {
    this._handler = route._handler;
  }

  executeRequest(request: ConduitRouteParameters) {
    return this._handler(request);
  }
}
