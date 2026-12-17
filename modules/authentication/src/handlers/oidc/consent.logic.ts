import type { ConsentMode } from '../../utils/oauthServer.logic.js';

export type ConsentDecisionInput = {
  mode: ConsentMode;
  firstParty: boolean;
  prompt: readonly string[];
  requestedScopes: readonly string[];
  /** scopes of the stored consent of this user and client, if any */
  consentedScopes: readonly string[] | null;
};

/** Whether the user must be shown the consent screen for this request. */
export function isConsentRequired(input: ConsentDecisionInput): boolean {
  if (input.prompt.includes('consent')) return true;
  switch (input.mode) {
    case 'always':
      return true;
    case 'skipFirstParty':
      return !input.firstParty;
    case 'once':
      return !(
        input.consentedScopes !== null &&
        input.requestedScopes.every(scope => input.consentedScopes!.includes(scope))
      );
  }
}

export type ConsentOutcome =
  { kind: 'granted' } | { kind: 'skipped' } | { kind: 'denied' } | { kind: 'missing' };

/** The decision sent with `complete`, against whether consent is required. */
export function resolveConsent(required: boolean, decision: unknown): ConsentOutcome {
  if (decision === 'denied') return { kind: 'denied' };
  if (!required)
    return decision === 'granted' ? { kind: 'granted' } : { kind: 'skipped' };
  return decision === 'granted' ? { kind: 'granted' } : { kind: 'missing' };
}

export function mergeScopes(
  existing: readonly string[] | null | undefined,
  added: readonly string[],
): string[] {
  return Array.from(new Set([...(existing ?? []), ...added]));
}
