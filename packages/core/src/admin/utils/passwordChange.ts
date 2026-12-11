import { gql } from 'graphql-tag';
import { graphQlQueryOf, isGraphQlPath } from './graphqlRequest.js';

type GraphQlField = {
  name: string;
  arguments: { name: string; value: { kind: string; value?: unknown } }[];
};

/**
 * Root fields selected by every operation of a GraphQL document, or null when an
 * operation spreads a fragment at its root, whose fields cannot be read from the
 * selections alone.
 */
export function graphQlRootFields(query: string): GraphQlField[] | null {
  const fields: GraphQlField[] = [];
  for (const definition of gql(query).definitions) {
    if (definition.kind === 'FragmentDefinition') continue;
    if (definition.kind !== 'OperationDefinition') return null;
    for (const selection of definition.selectionSet.selections) {
      if (selection.kind !== 'Field') return null;
      fields.push({
        name: selection.name.value,
        arguments: (selection.arguments ?? []).map(arg => ({
          name: arg.name.value,
          value: arg.value,
        })),
      });
    }
  }
  return fields;
}

type PasswordChangeRequest = {
  method: string;
  path: string;
  originalUrl?: string;
  query?: unknown;
  body?: unknown;
};

const allowedRestRoutes = [
  { method: 'POST', path: '/verify-twofa' },
  { method: 'PUT', path: '/change-password' },
  { method: 'GET', path: '/admins/me' },
];
const allowedGqlOperations = ['postVerifytwofa', 'putChangepassword'];

function allowedGqlField(field: GraphQlField) {
  if (allowedGqlOperations.includes(field.name)) return true;
  if (field.name !== 'getAdminsId') return false;
  const id = field.arguments.find(arg => arg.name === 'id')?.value;
  return id?.kind === 'StringValue' && id.value === 'me';
}

/** Whether an admin that must change their password may perform this request. */
export function isAllowedDuringPasswordChange(req: PasswordChangeRequest): boolean {
  if (isGraphQlPath(req.originalUrl)) {
    const query = graphQlQueryOf(req);
    if (query === null) return false;
    const fields = graphQlRootFields(query);
    return !!fields && fields.length > 0 && fields.every(allowedGqlField);
  }
  return allowedRestRoutes.some(
    route => route.method === req.method && route.path === req.path,
  );
}
