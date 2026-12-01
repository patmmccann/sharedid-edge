import type { Page } from '@playwright/test';

/**
 * Records the page's own `document.cookie` writes to some cookies: which script-side writes a vendor's or Prebid.js's
 * code makes, page view by page view, so a test can check that a cookie SharedID Edge sets from the server isn't
 * written again from page script (which would bring back the browser's cap on script-set cookies). Server-set cookies
 * (`Set-Cookie`) aren't writes here.
 *
 * Install it before the first navigation: it wraps `document.cookie`'s setter in every page the context loads, before
 * any page script runs. Each page view starts a new log; read it with {@link cookieWrites} before the next navigation.
 * Writes are only observed, never changed.
 */
export interface CookieWrite {
  /** The cookie's name. */
  readonly name: string;
  /** Its value, as written (still encoded). */
  readonly value: string;
  /** The attributes as written, lower-cased names (`expires`, `max-age`, `domain`, `path`, …). */
  readonly attributes: Readonly<Record<string, string>>;
  /** True for a deletion: an expiry in the past, or `max-age` of 0 or less. */
  readonly deletion: boolean;
  /** When it was written: `performance.now()`, comparable with the page's resource timing (a pixel call's `responseEnd`). */
  readonly at: number;
}

const LOG = '__sidCookieWrites';

/** Starts recording writes to the cookies whose names match `names` (a regular expression's source and flags). */
export async function recordCookieWrites(page: Page, names: RegExp): Promise<void> {
  await page.addInitScript(({ source, flags, log }) => {
    const pattern = new RegExp(source, flags);
    const writes: unknown[] = [];
    (window as unknown as Record<string, unknown>)[log] = writes;
    const descriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
    const get = descriptor?.get;
    const set = descriptor?.set;
    if (get === undefined || set === undefined) return;
    Object.defineProperty(document, 'cookie', {
      configurable: true,
      get(this: Document) { return get.call(this) as string; },
      set(this: Document, text: string) {
        const [pair = '', ...rest] = String(text).split(';');
        const at = pair.indexOf('=');
        const name = (at < 0 ? pair : pair.slice(0, at)).trim();
        if (pattern.test(name)) {
          const attributes: Record<string, string> = {};
          for (const part of rest) {
            const eq = part.indexOf('=');
            attributes[(eq < 0 ? part : part.slice(0, eq)).trim().toLowerCase()] = eq < 0 ? '' : part.slice(eq + 1).trim();
          }
          const maxAge = attributes['max-age'];
          const expires = attributes['expires'];
          const deletion = (maxAge !== undefined && Number(maxAge) <= 0) || (expires !== undefined && Date.parse(expires) < Date.now());
          writes.push({ name, value: at < 0 ? '' : pair.slice(at + 1).trim(), attributes, deletion, at: performance.now() });
        }
        set.call(this, text);
      }
    });
  }, { source: names.source, flags: names.flags, log: LOG });
}

/** This page view's recorded writes, in order. */
export async function cookieWrites(page: Page): Promise<CookieWrite[]> {
  return page.evaluate(log => ((window as unknown as Record<string, unknown>)[log] ?? []) as CookieWrite[], LOG);
}
