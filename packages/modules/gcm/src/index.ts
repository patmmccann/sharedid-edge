import { defineModule, type ConsentHookContext, type ConsentRestrictions, type ConsentSignal, type EdgeModule } from '@sharedid-edge/core';

/** The Google Consent Mode v2 signals, as Prebid.js names them. */
export type GcmSignal = 'ad_storage' | 'analytics_storage' | 'ad_user_data' | 'ad_personalization';

/** The Google Consent Mode v2 signals, in the order Prebid.js lists them. */
export const GCM_SIGNALS: readonly GcmSignal[] = Object.freeze(['ad_storage', 'analytics_storage', 'ad_user_data', 'ad_personalization'] as const);

/**
 * The signals a request denies: those with a `gcm_<signal>` query parameter whose value is `denied` (after trimming),
 * as Prebid.js's `pixelConsent` sends them from its `consentManagementGcm` module. A signal sent more than once is
 * denied if any copy says so. `granted`, any other value and a missing parameter deny nothing.
 */
export function gcmDenied(params: URLSearchParams): ReadonlySet<GcmSignal> {
  return new Set(GCM_SIGNALS.filter(signal => params.getAll(`gcm_${signal}`).some(value => value.trim() === 'denied')));
}

/** The storage signal: `ad_storage` denied denies the SharedID (reason `ad_storage denied`); nothing else decides it. */
export function gcmSignal(denied: ReadonlySet<GcmSignal>): ConsentSignal | undefined {
  return denied.has('ad_storage') ? { consent: 'denied', reason: 'ad_storage denied' } : undefined;
}

/**
 * The restrictions the denied signals put on everything besides the SharedID, after Prebid.js's `gcmControl` defaults
 * and Google's mapping of TCF purposes to Consent Mode:
 *
 * - `ad_storage`: TCF Purpose 1 (modules declaring it don't run; `clickid` and `ec` store nothing);
 * - `ad_user_data`: user data (no precise location, high-entropy device data or forwarding), vendor modules, and
 *   Purpose 7;
 * - `ad_personalization`: vendor modules, and Purposes 3 and 4.
 *
 * `analytics_storage` restricts nothing. Undefined when nothing is denied.
 */
export function gcmRestrictions(denied: ReadonlySet<GcmSignal>): ConsentRestrictions | undefined {
  const reason = (signal: GcmSignal): string | undefined => denied.has(signal) ? `${signal} denied` : undefined;
  const storage = reason('ad_storage');
  const userData = reason('ad_user_data');
  const personalization = reason('ad_personalization');
  if (storage === undefined && userData === undefined && personalization === undefined) return undefined;
  return { userData, vendors: userData ?? personalization, purposes: { 1: storage, 3: personalization, 4: personalization, 7: userData } };
}

/**
 * The `gcm` module: Google Consent Mode v2 denials from the request's `gcm_*` parameters. `ad_storage` denied denies
 * the SharedID and deletes it, like GPC (a consent provider's denial, which no other provider's grant lifts);
 * `ad_user_data` and `ad_personalization` denied restrict core and the other modules (`gcmRestrictions`). Only
 * `denied` counts: a grant never lifts anything. Opt-in at build time: not in the built-in list. It has no settings
 * and adds nothing to the payload.
 */
export const gcmModule: EdgeModule = defineModule({
  name: 'gcm',
  consent({ url }: ConsentHookContext): ConsentSignal | undefined {
    return gcmSignal(gcmDenied(url.searchParams));
  },
  restrict({ url }: ConsentHookContext): ConsentRestrictions | undefined {
    return gcmRestrictions(gcmDenied(url.searchParams));
  },
  run(): undefined {
    return undefined;
  }
});
