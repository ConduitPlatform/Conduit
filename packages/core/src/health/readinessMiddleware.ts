import { NextFunction, Response } from 'express';
import { ConduitRequest } from '@conduitplatform/hermes';
import { ReadinessService } from './ReadinessService.js';
import type { ReadinessReport } from './types.js';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { sendLiveResponse, sendReadyResponse } from './response.js';

export function getReadinessMiddleware(getService: () => ReadinessService) {
  return async function readinessMiddleware(
    req: ConduitRequest,
    res: Response,
    next: NextFunction,
  ) {
    if (req.method !== 'GET') return next();

    if (req.path === '/live') {
      sendLiveResponse(req, res);
      return;
    }

    if (req.path === '/ready') {
      let report: ReadinessReport;
      try {
        report = await getService().evaluate();
      } catch (error) {
        // the probe answers with its own status, not with the generic error response
        const message = error instanceof Error ? error.message : String(error);
        ConduitGrpcSdk.Logger.warn(`Readiness evaluation failed: ${message}`);
        report = {
          status: 'not_ready',
          message: 'Conduit Core is not ready',
          checks: [{ name: 'readiness', status: 'fail', message, latencyMs: 0 }],
          timestamp: new Date().toISOString(),
        };
      }
      sendReadyResponse(req, res, report);
      return;
    }

    next();
  };
}
