/** The query document the GraphQL endpoint will execute (URL for GET, body for POST), or null. */
export function graphQlQueryOf(req: {
  method?: string;
  query?: unknown;
  body?: unknown;
}) {
  const source =
    req.method === 'GET' ? req.query : req.method === 'POST' ? req.body : null;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const query = (source as { query?: unknown }).query;
  return typeof query === 'string' ? query : null;
}

export function isGraphQlPath(url: string | undefined) {
  return !!url && /^\/graphql(?:[/?]|$)/.test(url);
}
