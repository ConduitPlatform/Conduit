import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ConfigController, ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';

const MIB = 1024 * 1024;
/** Modules cannot send a larger gRPC message, so a higher limit would have no effect. */
const DEFAULT_MAX_RESPONSE_BYTES = 100 * MIB;
/** Core reads the config through this module: a very low limit could not be raised again. */
const LOWEST_MAX_RESPONSE_BYTES = MIB;
/** Larger responses are logged, so oversized reads can be traced to their caller. */
const LARGE_RESPONSE_BYTES = 16 * MIB;
/** Reads with a `limit` up to this are loaded at once and checked afterwards. */
const MAX_DOCUMENTS_AT_ONCE = 1000;

/** What the log says about a read. Never its filter, which can hold personal data. */
export interface ResponseSource {
  operation: 'findMany' | 'findOne' | 'rawQuery' | 'vectorSearch';
  schema: string;
  /** The calling module, or the part of this module that reads for a client. */
  caller?: string;
  limit?: number;
}

/** The configured limit in bytes of the response as JSON, 0 when there is none. */
export function maxResponseBytes(): number {
  // config stored before `reads` existed has no such section: fall back to the default
  const configured = ConfigController.getInstance().config.reads?.maxResponseBytes;
  if (configured === 0) return 0;
  if (typeof configured !== 'number' || !(configured > 0)) {
    return DEFAULT_MAX_RESPONSE_BYTES;
  }
  return Math.min(
    Math.max(configured, LOWEST_MAX_RESPONSE_BYTES),
    DEFAULT_MAX_RESPONSE_BYTES,
  );
}

function inMib(bytes: number): string {
  return `${Number((bytes / MIB).toFixed(1))} MiB`;
}

function report(
  outcome: 'rejected' | 'warned',
  { operation, schema, caller, limit }: ResponseSource,
  size: string,
) {
  ConduitGrpcSdk.Logger.warn(
    `${outcome === 'rejected' ? 'Rejected' : 'Large'} ${operation} result on ${schema} ` +
      `for ${caller ?? 'unknown'}: ${size}, limit ${limit ?? 'not set'}`,
  );
  ConduitGrpcSdk.Metrics?.increment('database_oversized_responses_total', 1, {
    operation,
    outcome,
  });
}

function reject(source: ResponseSource, maxBytes: number, documents?: number): never {
  const read = documents === undefined ? '' : ` after ${documents} documents`;
  report('rejected', source, `over ${inMib(maxBytes)}${read}`);
  throw new ModuleError({
    ...errors.RESPONSE_TOO_LARGE,
    message:
      `The result is larger than the ${inMib(maxBytes)} limit for one database response. ` +
      'Request fewer documents with `limit` and `skip`, select fewer fields, or narrow the filter.',
  });
}

/**
 * Checks a response that is complete already. With `reject: false` it is only logged when
 * it is large, for operations that may have written something.
 */
export function checkResponseSize(
  json: string | undefined,
  source: ResponseSource,
  options: { reject: boolean } = { reject: true },
) {
  if (json === undefined) return;
  const bytes = Buffer.byteLength(json);
  const maxBytes = maxResponseBytes();
  if (options.reject && maxBytes > 0 && bytes > maxBytes) reject(source, maxBytes);
  if (bytes > LARGE_RESPONSE_BYTES) report('warned', source, inMib(bytes));
}

/** Takes the documents of a read and fails it once they are more than one response can hold. */
export class ResponseCollector {
  private readonly documents: any[] = [];
  private readonly json: string[] = ['['];
  private readonly maxBytes = maxResponseBytes();
  private count = 0;
  private bytes = '[]'.length;

  /**
   * `json` keeps the documents as text only, so that they can be freed while reading;
   * `documents` is for callers inside the module, which need the objects.
   */
  constructor(
    private readonly source: ResponseSource,
    private readonly keep: 'json' | 'documents',
  ) {}

  /** For the ids that an authorized read looks up first. */
  forIds() {
    return new ResponseCollector(this.source, 'documents');
  }

  /** Whether a read with this `limit` has to be able to stop before it is complete. */
  readsInBatches(limit?: number | null): boolean {
    return this.maxBytes > 0 && !(limit && Math.abs(limit) <= MAX_DOCUMENTS_AT_ONCE);
  }

  add(document: any) {
    if (this.keep === 'documents') this.documents.push(document);
    if (this.keep === 'documents' && this.maxBytes === 0) return;
    const text = JSON.stringify(document);
    this.bytes += Buffer.byteLength(text) + (this.count > 0 ? 1 : 0);
    this.count++;
    if (this.maxBytes > 0 && this.bytes > this.maxBytes) {
      reject(this.source, this.maxBytes, this.count);
    }
    if (this.keep === 'json') {
      if (this.count > 1) this.json.push(',');
      this.json.push(text);
    }
  }

  addAll(documents: any[]) {
    for (const document of documents) this.add(document);
  }

  /** Ends the read. Returns the documents, or none when only their text was kept. */
  end(): any[] {
    if (this.bytes > LARGE_RESPONSE_BYTES) {
      report('warned', this.source, `${this.count} documents, ${inMib(this.bytes)}`);
    }
    return this.documents;
  }

  /** The documents as one JSON array. */
  text(): string {
    return this.json.concat(']').join('');
  }
}
