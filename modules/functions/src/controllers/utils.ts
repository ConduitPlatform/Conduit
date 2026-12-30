import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  Indexable,
  ParsedRouterRequest,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';
import { ModuleError, RouteBuilder } from '@conduitplatform/module-tools';
import { FunctionExecutions, Functions } from '../models/index.js';
import { errors } from '../errors.js';
import type { CompiledUserFunction } from '../sandbox/functionSandbox.js';
import {
  compileUserFunctionScript,
  runUserFunctionInSandbox,
} from '../sandbox/functionSandbox.js';
import { readParams, readReturns } from './definition.utils.js';
import {
  getCronPatternFromInputs,
  getCronTimezone,
  validateCronPattern,
} from './cron.utils.js';

function getOperation(op: string) {
  switch (op) {
    case 'GET':
      return ConduitRouteActions.GET;
    case 'POST':
      return ConduitRouteActions.POST;
    case 'PUT':
    case 'UPDATE':
      return ConduitRouteActions.UPDATE;
    case 'DELETE':
      return ConduitRouteActions.DELETE;
    case 'PATCH':
      return ConduitRouteActions.PATCH;
    default:
      return ConduitRouteActions.GET;
  }
}

/** A function that ran keeps its answer, whatever happens to its metrics. */
function recordMetrics(name: string, duration: number, success: boolean) {
  try {
    ConduitGrpcSdk.Metrics?.increment(
      success ? 'executed_functions_total' : 'failed_functions_total',
    );
    ConduitGrpcSdk.Metrics?.observe('function_execution_time', duration, {
      function_name: name,
    });
  } catch (err) {
    ConduitGrpcSdk.Logger.warn(
      `Could not record the metrics of ${name}: ${(err as Error)?.message ?? err}`,
    );
  }
}

async function executeFunction(
  func: Functions,
  call: ParsedRouterRequest,
  functionCodeCompiled: CompiledUserFunction,
  timeout: number,
  name: string,
  grpcSdk: ConduitGrpcSdk,
): Promise<UnparsedRouterResponse> {
  const logs: string[] | undefined = [];

  let duration;
  const start = process.hrtime();
  try {
    return await new Promise<UnparsedRouterResponse>((resolve, reject) => {
      try {
        runUserFunctionInSandbox({
          compiled: functionCodeCompiled,
          grpcSdk,
          request: call.request,
          timeoutMs: timeout,
          onConsoleLog: line => {
            logs?.push(line);
          },
          onUserCallback: (data: unknown) => {
            const end = process.hrtime(start);
            duration = end[0] * 1e3 + end[1] / 1e6;
            addFunctionExecutions(func._id, duration, true, undefined, logs).catch(err =>
              ConduitGrpcSdk.Logger.warn(
                `Could not record the function execution: ${(err as Error)?.message ?? err}`,
              ),
            );
            recordMetrics(name, duration, true);
            if (func.returns === 'String') {
              resolve({ result: data });
            } else {
              // returns is a Proxy object, so we need to parse it to JSON
              // the values inside proxy are defined by the func.returns object
              const actualReturns: Indexable = {};
              const payload = data as Indexable;
              for (const key in func.returns as Indexable) {
                actualReturns[key] = payload[key];
              }
              resolve(actualReturns);
            }
          },
        });
      } catch (syncErr) {
        reject(syncErr);
      }
    });
  } catch (e) {
    const end = process.hrtime(start);
    duration = end[0] * 1e3 + end[1] / 1e6;
    await addFunctionExecutions(func._id, duration, false, e, logs);
    recordMetrics(name, duration, false);
    if ((e as { code?: string })?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
      throw new ModuleError(errors.FUNCTION_EXECUTION_TIMEOUT, (e as Error).message);
    }
    throw new ModuleError(
      errors.FUNCTION_EXECUTION_FAILED,
      e instanceof Error ? (e.stack ?? e.message) : String(e),
    );
  }
}

export function createRequestOrWebhookFunction(func: Functions, grpcSdk: ConduitGrpcSdk) {
  if (!func.inputs?.method) {
    throw new ModuleError(errors.FUNCTION_METHOD_REQUIRED);
  }
  const compiledFunctionCode = compileFunctionCode(func.functionCode);
  const returns = readReturns(func.returns);
  const served = { ...func, returns } as Functions;
  const route = new RouteBuilder()
    .path(`${func.functionType !== 'request' ? '/hook' : ''}/${func.name}`)
    .method(getOperation(func.inputs?.method))
    .errors(errors.FUNCTION_EXECUTION_TIMEOUT, errors.FUNCTION_EXECUTION_FAILED)
    .handler((call: ParsedRouterRequest) => {
      return executeFunction(
        served,
        call,
        compiledFunctionCode,
        func.timeout,
        func.name,
        grpcSdk,
      );
    });
  if (func.inputs?.auth && func.functionType === 'request') {
    route.middleware('authMiddleware');
  }
  const bodyParams = readParams(func.inputs.bodyParams);
  const urlParams = readParams(func.inputs.urlParams);
  const queryParams = readParams(func.inputs.queryParams);
  if (bodyParams) route.bodyParams(bodyParams);
  if (urlParams) {
    route.urlParams(urlParams);
    let pathPostFix = '';
    Object.keys(urlParams).forEach(key => {
      pathPostFix += `/:${key}`;
    });
    route.path(`/${func.name}` + pathPostFix);
  }
  if (queryParams) route.queryParams(queryParams);
  route.return(getOperation(func.inputs?.method) + func.name, returns);
  return route.build();
}

export function createSocketFunction(func: Functions, grpcSdk: ConduitGrpcSdk) {
  const compiledFunctionCode = compileFunctionCode(func.functionCode);
  return {
    input: {
      path: `/${func.name}`,
      name: func.name,
      middlewares: func.inputs?.auth ? ['authMiddleware'] : undefined,
    },
    events: {
      [func.inputs.event!]: (call: ParsedRouterRequest) => {
        return executeFunction(
          func,
          call,
          compiledFunctionCode,
          func.timeout,
          func.name,
          grpcSdk,
        );
      },
    },
  };
}

export function createMiddlewareFunction(func: Functions, grpcSdk: ConduitGrpcSdk) {
  const compiledFunctionCode = compileFunctionCode(func.functionCode);
  return {
    input: { path: '/', name: func.name },
    handler: (call: ParsedRouterRequest) => {
      return executeFunction(
        func,
        call,
        compiledFunctionCode,
        func.timeout,
        func.name,
        grpcSdk,
      );
    },
  };
}

export async function executeBackgroundFunction(
  func: Functions,
  requestPayload: unknown,
  functionCodeCompiled: CompiledUserFunction,
  grpcSdk: ConduitGrpcSdk,
): Promise<void> {
  try {
    await executeFunction(
      func,
      { request: requestPayload } as ParsedRouterRequest,
      functionCodeCompiled,
      func.timeout,
      func.name,
      grpcSdk,
    );
  } catch (err) {
    ConduitGrpcSdk.Logger.error(`Execution failed for ${func.name}:`);
    ConduitGrpcSdk.Logger.error(err as Error);
    throw err;
  }
}

export function createEventFunction(func: Functions, grpcSdk: ConduitGrpcSdk) {
  if (!func.inputs?.event) {
    throw new ModuleError(errors.FUNCTION_EVENT_REQUIRED);
  }
  const compiledFunctionCode = compileFunctionCode(func.functionCode);
  grpcSdk.bus?.subscribe(
    func.inputs.event,
    (data: any) => {
      ConduitGrpcSdk.Logger.log(`Received event ${func.inputs.event} for ${func.name}`);
      let parsedData = data;
      if (typeof data === 'string' && (data.startsWith('{') || data.startsWith('['))) {
        parsedData = JSON.parse(data);
      }

      void executeBackgroundFunction(
        func,
        parsedData,
        compiledFunctionCode,
        grpcSdk,
      ).then(
        () => {
          ConduitGrpcSdk.Logger.log(
            `Executed ${func.name} for event ${func.inputs.event}`,
          );
        },
        () => undefined,
      );
    },
    func._id,
  );
}

export function validateCronFunctionConfig(func: Functions): void {
  const pattern = getCronPatternFromInputs(func.inputs);
  if (!pattern) {
    throw new ModuleError(errors.CRON_PATTERN_REQUIRED);
  }
  validateCronPattern(pattern, getCronTimezone(func.inputs));
}

export function tryPrepareCronFunction(func: Functions): CompiledUserFunction {
  validateCronFunctionConfig(func);
  return compileFunctionCode(func.functionCode);
}

export function filterSchedulableCronFunctions(functions: Functions[]): Functions[] {
  const eligible: Functions[] = [];
  for (const func of functions) {
    try {
      tryPrepareCronFunction(func);
      eligible.push(func);
    } catch (err) {
      ConduitGrpcSdk.Logger.error(
        `Failed to prepare cron function ${func.name} (${func._id})`,
      );
      ConduitGrpcSdk.Logger.error(err as Error);
    }
  }
  return eligible;
}

export function createFunctionRoute(func: Functions, grpcSdk: ConduitGrpcSdk) {
  switch (func.functionType) {
    case 'request':
      return createRequestOrWebhookFunction(func, grpcSdk);
    case 'webhook':
      return createRequestOrWebhookFunction(func, grpcSdk);
    case 'cron':
      validateCronFunctionConfig(func);
      return null;
    case 'event':
      createEventFunction(func, grpcSdk);
      return null;
    case 'socket':
      return createSocketFunction(func, grpcSdk);
    case 'middleware':
      return createMiddlewareFunction(func, grpcSdk);
  }
}

async function addFunctionExecutions(
  functionId: string,
  duration: number,
  success: boolean,
  error?: any,
  logs?: string[],
) {
  const query = {
    serverlessFunction: functionId,
    duration,
    success,
    error,
    logs,
  };
  await FunctionExecutions.getInstance().create(query);
}

export function compileFunctionCode(functionCode: string): CompiledUserFunction {
  try {
    return compileUserFunctionScript(functionCode);
  } catch (e) {
    throw ModuleError.from(e, errors.FUNCTION_COMPILATION_FAILED);
  }
}
