// A reconstruction of the load that crashed a module: two reads of 500 documents with
// 140 KB of related documents each, an aggregate that returns 800 MB, and other modules
// reading small documents. Runs the built module with a small heap, on MongoDB only.
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { Client, credentials, type ServiceError, status } from '@grpc/grpc-js';
import type { Indexable } from '@conduitplatform/grpc-sdk';

const HEAP_MB = 512;
const KB = 1000;
const inMongo = process.env.XR_DB_TYPE === 'mongodb' ? describe : describe.skip;

inMongo('memory of large reads', () => {
  let connection: any;
  let server: ChildProcess;
  let client: Client;
  let exited: number | string | undefined;

  const relation = (model: string) => ({ type: 'Relation', model });
  const schemas = {
    Service: { sections: { type: 'JSON' } },
    Supplier: { sections: { type: 'JSON' } },
    Product: { sections: { type: 'JSON' } },
    Activity: {
      sections: { type: 'JSON' },
      service: relation('Service'),
      supplier: relation('Supplier'),
      product: relation('Product'),
    },
    Booking: { sections: { type: 'JSON' } },
    Small: { sections: { type: 'JSON' } },
  };

  const text = (bytes: number) => randomBytes(bytes).toString('hex');
  // shaped like the data of an application: nested objects, not one long text
  const content = (size: number) => ({
    sections: Array.from({ length: size / 165 }, (_, i) => ({
      title: text(12),
      qty: i,
      active: true,
      note: text(20),
      meta: { code: text(6), price: i / 7 },
    })),
  });

  async function seed(
    schema: string,
    count: number,
    size: number,
    rest: (i: number) => Indexable = () => ({}),
  ) {
    const ids: unknown[] = [];
    while (ids.length < count) {
      const documents = Array.from(
        { length: Math.min(50, count - ids.length) },
        (_, i) => ({
          ...content(size),
          ...rest(ids.length + i),
        }),
      );
      const { insertedIds } = await connection
        .collection(`cnd_${schema.toLowerCase()}`)
        .insertMany(documents);
      ids.push(...Object.values(insertedIds));
    }
    return ids;
  }

  async function call(method: string, request: Indexable): Promise<any[]> {
    const { FindRequest, QueryResponse, RawQueryRequest } =
      await import('../../protoTypes/database.js');
    const type: any = method === 'findMany' ? FindRequest : RawQueryRequest;
    const { result } = await new Promise<{ result: string }>((resolve, reject) =>
      client.makeUnaryRequest(
        `/database.DatabaseProvider/${method}`,
        (message: any) => Buffer.from(type.encode(message).finish()),
        buffer => QueryResponse.decode(buffer),
        type.fromPartial(request),
        (error: ServiceError | null, value) => (error ? reject(error) : resolve(value!)),
      ),
    );
    return JSON.parse(result);
  }

  beforeAll(async () => {
    const { Mongoose } = await import('mongoose');
    const uri = new URL(process.env.XR_DB_URI!);
    uri.pathname = `/memory_${randomUUID().slice(0, 8)}`;
    connection = (await new Mongoose().connect(uri.toString())).connection;

    const [service, supplier, product] = await Promise.all([
      seed('Service', 500, 100 * KB),
      seed('Supplier', 500, 30 * KB),
      seed('Product', 500, 10 * KB),
      seed('Booking', 1650, 50 * KB),
      seed('Small', 2000, 3 * KB),
    ]);
    await seed('Activity', 500, 2 * KB, i => ({
      service: service[i],
      supplier: supplier[i],
      product: product[i],
    }));

    const script = path.resolve('src/__tests__/integration/support/readServer.mjs');
    server = spawn(
      process.execPath,
      [
        `--max-old-space-size=${HEAP_MB}`,
        script,
        uri.toString(),
        JSON.stringify(schemas),
      ],
      { env: { ...process.env, NODE_OPTIONS: '' }, stdio: ['ignore', 'pipe', 'inherit'] },
    );
    const port = await new Promise<string>((resolve, reject) => {
      server.stdout!.on('data', data => {
        const started = /^port (\d+)$/m.exec(String(data));
        if (started) resolve(started[1]);
      });
      server.on('exit', (code, signal) => {
        exited = signal ?? code ?? 0;
        reject(new Error(`the module exited with ${exited}`));
      });
    });
    client = new Client(`127.0.0.1:${port}`, credentials.createInsecure(), {
      'grpc.max_receive_message_length': 100 * 1024 * 1024,
    });
  });

  afterAll(async () => {
    client?.close();
    server?.kill();
    await connection?.dropDatabase();
    await connection?.close();
  });

  it('answers what fits and refuses the rest without crashing', async () => {
    let done = false;
    const readSmall = async () => {
      while (!done) {
        const documents = await call('findMany', {
          schemaName: 'Small',
          query: '{}',
          limit: 500,
        });
        expect(documents).toHaveLength(500);
      }
    };
    const readActivities = () =>
      call('findMany', {
        schemaName: 'Activity',
        query: '{}',
        populate: ['service', 'supplier', 'product'],
      });
    // each stored booking stands for ten
    const pipeline = [{ $set: { copy: { $range: [0, 10] } } }, { $unwind: '$copy' }];
    const readBookings = call('rawQuery', {
      schemaName: 'Booking',
      query: {
        mongoQuery: {
          aggregate: JSON.stringify(pipeline),
        },
      },
    });
    const small = Array.from({ length: 4 }, readSmall);
    const [first, second, bookings] = await Promise.allSettled([
      readActivities(),
      readActivities(),
      readBookings,
    ]);
    done = true;
    await Promise.allSettled(small);

    expect(exited).toBeUndefined();
    for (const read of [first, second]) {
      if (read.status === 'rejected') throw read.reason;
      expect(read.value).toHaveLength(500);
      expect(read.value[0].service.sections.length).toBeGreaterThan(600);
    }
    expect(bookings).toMatchObject({
      status: 'rejected',
      reason: {
        code: status.OUT_OF_RANGE,
        details: expect.stringContaining('RESPONSE_TOO_LARGE'),
      },
    });
    await Promise.all(small);
    const after = await call('findMany', { schemaName: 'Small', query: '{}', limit: 1 });
    expect(after).toHaveLength(1);
  });
});
