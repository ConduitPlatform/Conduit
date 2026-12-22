import { EventEmitter } from 'node:events';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { QueryTypes, Sequelize } from 'sequelize';
import { normalizeChangeEvent, type RawChangeEvent } from '../normalize.js';
import { quoteIdent } from '../sql/identifiers.js';
import { syncPublication } from '../sql/publication.js';
import { SqlChangeStream } from '../sql/SqlChangeStream.js';
import type { ReplicationChange, ReplicationFeed } from '../sql/replication.js';
import type { OptedInSchema } from '../types.js';

describe('SqlChangeStream WAL contract', () => {
  it('captures insert/update/delete without document fields', async () => {
    const feed = new FakeFeed();
    const stream = new SqlChangeStream({
      connectionUri: 'postgres://localhost/db',
      idFieldByTable: { orders: '_id' },
      createFeed: () => feed,
    });
    const received: unknown[] = [];
    stream.on('change', change => received.push(change));
    await stream.ready;
    feed.push(row('insert', 'order-1', 'do-not-leak'));
    feed.push(row('update', 'order-1', 'still-secret'));
    feed.push({
      tag: 'delete',
      table: 'orders',
      keyRow: { _id: 'order-1' },
      lsn: '0/3:1:3',
      occurredAt: new Date('2026-03-01T00:00:03.000Z'),
    });
    const events = (received as Parameters<typeof normalizeChangeEvent>[0][]).map(
      change => normalizeChangeEvent(change, 'Order'),
    );
    expect(events.map(event => event?.operation)).toEqual(['insert', 'update', 'delete']);
    for (const event of events) {
      expect(event).toMatchObject({ schema: 'Order', documentId: 'order-1' });
      expect(event).not.toHaveProperty('fullDocument');
      expect(JSON.stringify(event)).not.toContain('do-not-leak');
      expect(JSON.stringify(event)).not.toContain('still-secret');
    }
    await stream.close();
  });
});

// Needs a Postgres server with wal_level=logical.
const logicalUri = process.env.SQL_LOGICAL_URI;
const describeLivePgoutput = logicalUri ? describe : describe.skip;

describeLivePgoutput('SqlChangeStream live pgoutput (set SQL_LOGICAL_URI)', () => {
  const suffix = `${process.pid}_${Date.now()}`;
  const publicationName = `cnd_rt_test_${suffix}`;
  const orders = `rt_orders_${suffix}`;
  const notes = `rt_notes_${suffix}`;
  const unpublished = `rt_unpublished_${suffix}`;
  let sequelize: Sequelize;

  beforeAll(async () => {
    sequelize = new Sequelize(logicalUri!, { logging: false });
    await sequelize.query(
      `CREATE TABLE ${orders} (_id text PRIMARY KEY, secret text, big text)`,
    );
    // Stored out of line, so updates of other columns send it as "unchanged".
    await sequelize.query(`ALTER TABLE ${orders} ALTER COLUMN big SET STORAGE EXTERNAL`);
    // No primary key: deletes carry an id only if the replica identity is set up.
    await sequelize.query(`CREATE TABLE ${notes} (note_id text, secret text)`);
    await sequelize.query(`CREATE TABLE ${unpublished} (_id text PRIMARY KEY)`);
    const skipped = await syncPublication(
      sequelize,
      [optedIn('Order', orders), optedIn('Note', notes)],
      { schemaName: 'public', publicationName },
    );
    expect(skipped).toEqual([]);
  });

  afterAll(async () => {
    await sequelize.query(`DROP PUBLICATION IF EXISTS ${quoteIdent(publicationName)}`);
    await sequelize.query(`DROP TABLE IF EXISTS ${orders}, ${notes}, ${unpublished}`);
    await sequelize.close();
  });

  it('emits each committed change once, in order, without field values', async () => {
    const stream = openStream();
    try {
      const events = collectUntilTruncate(stream);
      await stream.ready;

      await sequelize.query(
        `INSERT INTO ${orders} VALUES ('o1', 'do-not-leak', repeat('x', 100000))`,
      );
      await sequelize.query(`UPDATE ${orders} SET secret = 'still-secret'`);
      await sequelize.query(`INSERT INTO ${unpublished} VALUES ('u1')`);
      await sequelize.transaction(async transaction => {
        await sequelize.query(`INSERT INTO ${orders} VALUES ('o2'), ('o3')`, {
          transaction,
        });
        await sequelize.query(`INSERT INTO ${notes} VALUES ('n1', 'do-not-leak')`, {
          transaction,
        });
      });
      const rolledBack = await sequelize.transaction();
      await sequelize.query(`INSERT INTO ${orders} VALUES ('rolled-back')`, {
        transaction: rolledBack,
      });
      await rolledBack.rollback();
      await sequelize.query(`DELETE FROM ${orders} WHERE _id = 'o1'`);
      await sequelize.query(`DELETE FROM ${notes}`);
      await sequelize.query(`TRUNCATE ${orders}`);

      const received = await events;
      expect(
        received.map(e => [e.operationType, e.ns?.coll, e.documentKey?._id]),
      ).toEqual([
        ['insert', orders, 'o1'],
        ['update', orders, 'o1'],
        ['insert', orders, 'o2'],
        ['insert', orders, 'o3'],
        ['insert', notes, 'n1'],
        ['delete', orders, 'o1'],
        ['delete', notes, 'n1'],
        ['truncate', orders, undefined],
      ]);
      expect(new Set(received.map(e => e._id)).size).toBe(received.length);
      const serialized = JSON.stringify(received);
      expect(serialized).not.toContain('do-not-leak');
      expect(serialized).not.toContain('still-secret');
      expect(serialized).not.toContain('xxx');
    } finally {
      await stream.close();
    }
  });

  it('holds a replication slot while open and drops it on close', async () => {
    await waitForNoSlots();
    const stream = openStream();
    try {
      await stream.ready;
      expect(await slotCount()).toBe(1);
    } finally {
      await stream.close();
    }
    await waitForNoSlots();
  });

  function openStream(): SqlChangeStream {
    return new SqlChangeStream({
      connectionUri: logicalUri!,
      publicationName,
      idFieldByTable: { [notes]: 'note_id' },
    });
  }

  // The server drops a temporary slot once it notices the closed connection.
  async function waitForNoSlots(): Promise<void> {
    const deadline = Date.now() + 10_000;
    while ((await slotCount()) > 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(await slotCount()).toBe(0);
  }

  async function slotCount(): Promise<number> {
    const rows = await sequelize.query(
      `SELECT slot_name FROM pg_replication_slots WHERE starts_with(slot_name, :prefix)`,
      {
        type: QueryTypes.SELECT,
        replacements: { prefix: `cnd_rt_${process.pid}_` },
      },
    );
    return rows.length;
  }
});

function optedIn(name: string, collectionName: string): OptedInSchema {
  return { name, collectionName, authorizationEnabled: false, cmsReadEnabled: true };
}

function collectUntilTruncate(stream: SqlChangeStream): Promise<RawChangeEvent[]> {
  const received: RawChangeEvent[] = [];
  const done = new Promise<RawChangeEvent[]>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timed out; received ${JSON.stringify(received)}`)),
      15_000,
    );
    stream.on('change', event => {
      received.push(event as RawChangeEvent);
      if ((event as RawChangeEvent).operationType !== 'truncate') return;
      clearTimeout(timer);
      resolve(received);
    });
    stream.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });
  });
  // Reported by the caller's await; this only avoids an unhandled rejection before it.
  done.catch(() => undefined);
  return done;
}

function row(tag: 'insert' | 'update', id: string, secret: string): ReplicationChange {
  const seq = tag === 'insert' ? '1' : '2';
  return {
    tag,
    table: 'orders',
    newRow: { _id: id, secret },
    lsn: `0/${seq}:1:${seq}`,
    occurredAt: new Date(`2026-03-01T00:00:0${seq}.000Z`),
  };
}

class FakeFeed implements ReplicationFeed {
  readonly emitter = new EventEmitter();
  started = false;

  on(event: 'change', listener: (change: ReplicationChange) => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
  on(event: string, listener: (...args: never[]) => void): void {
    this.emitter.on(event, listener);
  }

  async start(): Promise<void> {
    this.started = true;
  }

  async stop(): Promise<void> {
    return;
  }

  push(change: ReplicationChange): void {
    this.emitter.emit('change', change);
  }
}
