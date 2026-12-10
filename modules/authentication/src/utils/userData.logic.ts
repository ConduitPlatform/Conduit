import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import { isRecord } from './common.logic.js';

/** Whether any key, at any depth, is an operator (`$...`) or a dotted path. */
export function hasOperatorKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasOperatorKey);
  if (!isRecord(value)) return false;
  return Object.entries(value).some(
    ([key, nested]) => key.startsWith('$') || key.includes('.') || hasOperatorKey(nested),
  );
}

/**
 * Client supplied user data may only hold extension fields: no base User field and no
 * operator or dotted key at any depth.
 */
export function assertUserData(userData: unknown, baseFields: string[]) {
  if (!isRecord(userData) || hasOperatorKey(userData)) {
    throw new ModuleError(errors.USER_DATA_INVALID);
  }
  if (Object.keys(userData).some(key => baseFields.includes(key))) {
    throw new ModuleError(errors.USER_DATA_INVALID);
  }
}

/** The extension fields of `userData`: top-level keys that are not base User fields. */
export function pickUserExtensionData(
  userData: Record<string, unknown>,
  baseFields: string[],
): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(userData)) {
    if (baseFields.includes(key) || key.startsWith('$') || key.includes('.')) continue;
    if (hasOperatorKey(value)) continue;
    picked[key] = value;
  }
  return picked;
}
