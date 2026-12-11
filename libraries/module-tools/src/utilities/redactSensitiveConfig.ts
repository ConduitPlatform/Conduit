const WELL_KNOWN_SECRET_KEYS =
  /(secret|password|passphrase|private_?key|api_?key|access_?key|account_?key|signing_?key|auth_?token|credential|connection_?string|token$)/i;

const NON_SECRET_KEY_SUFFIX = /(Id|ID|Url|URL|Uri|URI|Endpoint|Region)$/;

function isSecretKeyName(key: string) {
  return WELL_KNOWN_SECRET_KEYS.test(key) && !NON_SECRET_KEY_SUFFIX.test(key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSchemaLeaf(value: unknown): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    ('default' in value || 'format' in value || 'type' in value) &&
    !isRecord(value._cvtProperties)
  );
}

function isSensitiveLeaf(value: unknown): boolean {
  return isSchemaLeaf(value) && value.sensitive === true;
}

function unwrapSchema(schema: unknown): unknown {
  if (isRecord(schema) && isRecord(schema._cvtProperties)) {
    return schema._cvtProperties;
  }
  return schema;
}

const REDACTED_MARKER = '[REDACTED]';

export function containsRedactedMarker(value: unknown): boolean {
  if (value === REDACTED_MARKER) return true;
  if (Array.isArray(value)) {
    return value.some(containsRedactedMarker);
  }
  if (!isRecord(value)) return false;
  return Object.values(value).some(containsRedactedMarker);
}

export function redactSensitiveConfig<T>(config: T, schema?: unknown): T {
  if (Array.isArray(config)) {
    return config.map(item => redactSensitiveConfig(item, schema)) as T;
  }
  if (!isRecord(config)) return config;
  const redacted = { ...config };
  const node = unwrapSchema(schema);
  for (const [key, value] of Object.entries(redacted as Record<string, unknown>)) {
    const childSchema = isRecord(node) ? node[key] : undefined;
    if (isSensitiveLeaf(childSchema) || isSecretKeyName(key)) {
      if (typeof value === 'string' && value.length > 0) {
        (redacted as Record<string, unknown>)[key] = REDACTED_MARKER;
        continue;
      }
    }
    if (isRecord(value) || Array.isArray(value)) {
      (redacted as Record<string, unknown>)[key] = redactSensitiveConfig(
        value,
        childSchema,
      );
    }
  }
  return redacted as T;
}

export function restoreRedactedSecrets<T>(incoming: T, current: T, schema?: unknown): T {
  if (Array.isArray(incoming) && Array.isArray(current)) {
    return incoming.map((item, index) =>
      restoreRedactedSecrets(item, current[index], schema),
    ) as T;
  }
  if (!isRecord(incoming) || !isRecord(current)) return incoming;
  const restored: Record<string, unknown> = { ...incoming };
  const node = unwrapSchema(schema);
  for (const [key, value] of Object.entries(restored)) {
    const childSchema = isRecord(node) ? node[key] : undefined;
    const currentValue = current[key];
    if (isSensitiveLeaf(childSchema) || isSecretKeyName(key)) {
      if (
        value === REDACTED_MARKER &&
        typeof currentValue === 'string' &&
        currentValue.length > 0 &&
        currentValue !== REDACTED_MARKER
      ) {
        restored[key] = currentValue;
        continue;
      }
    }
    if (
      (isRecord(value) || Array.isArray(value)) &&
      (isRecord(currentValue) || Array.isArray(currentValue))
    ) {
      restored[key] = restoreRedactedSecrets(value, currentValue, childSchema);
    }
  }
  return restored as T;
}
