import { describe, expect, it, jest } from '@jest/globals';
import { ConduitSchema, TYPE } from '@conduitplatform/grpc-sdk';
import { CmsHandlers } from '../../../handlers/cms/crud.handler.js';
import { sortAndConstructRoutes } from '../utils.js';

const handlers = new Proxy({}, { get: () => jest.fn() }) as unknown as CmsHandlers;

const op = { enabled: true, authenticated: false };
const makeSchema = (name: string) => {
  const schema = new ConduitSchema(name, { title: TYPE.String }, {
    conduit: {
      cms: {
        enabled: true,
        crudOperations: {
          create: op,
          read: op,
          update: op,
          delete: op,
        },
      },
    },
  } as any);
  schema.ownerModule = 'database';
  return schema;
};

describe('sortAndConstructRoutes collision checks', () => {
  it('applies collision checks to every schema when the registry is a Map iterator', () => {
    const registry = new Map<string, { name: string; ownerModule?: string }>([
      ['User', { name: 'User', ownerModule: 'authentication' }],
      ['Orders', { name: 'Orders', ownerModule: 'database' }],
    ]);
    const schemas = {
      Alpha: makeSchema('Alpha'),
      user: makeSchema('user'),
      Beta: makeSchema('Beta'),
      USER: makeSchema('USER'),
    };
    const routes = sortAndConstructRoutes(schemas as any, handlers, {
      registered: registry.values(),
      getCollectionName: s => s.collectionName || `${s.name.toLowerCase()}s`,
    });
    const paths = routes.map(r => r.input.path.toLowerCase());
    expect(paths).toContain('/alpha');
    expect(paths).toContain('/beta');
    expect(paths.filter(p => p.startsWith('/user'))).toEqual([]);
  });
});
