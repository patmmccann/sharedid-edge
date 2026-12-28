import { describe, expect, it } from 'vitest';
import { createHandler, defineModule, MAX_COOKIE_BYTES, MAX_URL_BYTES, resolveConfig, type HandlerOptions, type ModuleCookie, type PayloadV1, type RateLimitRequest } from '../src/index.js';
import { cookieNamed, publisherTc, setCookies, tcString } from './helpers.js';

const UUID = 'c29cb2ae-769d-42f6-891a-f53cadee823d';
const OTHER = '0f0e6fd3-2a43-4d0b-9e5b-0c6f5a1f8a10';
const MINTED = '11111111-2222-4333-8444-555555555555';
const NOW = new Date('2026-01-01T00:00:00Z');

function handler(env: Record<string, string> = {}, extra: Partial<HandlerOptions> = {}): ReturnType<typeof createHandler> {
  return createHandler({ config: resolveConfig(env), now: () => NOW, mintId: () => MINTED, ...extra });
}

function get(path: string, headers: Record<string, string> = {}): Request {
  return new Request(`https://www.example.com${path}`, { headers });
}

describe('sync (pixelUrl)', () => {
  it('adopts the id Prebid.js sends on the first visit and sets both cookies', async () => {
    const response = await handler()(get(`/_sid/sync?id=pubcid%253A${UUID}`));
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('image/gif');
    expect(new Uint8Array(await response.arrayBuffer()).byteLength).toBe(43);
    expect(response.headers.get('X-SharedID-Source')).toBe('param');
    const id = cookieNamed(response, '_pubcid');
    expect(id?.value).toBe(UUID);
    expect(id?.attributes.get('max-age')).toBe(String(365 * 86_400));
    expect(id?.attributes.get('samesite')).toBe('Lax');
    expect(id?.attributes.has('secure')).toBe(true);
    expect(id?.attributes.has('httponly')).toBe(false);
    expect(id?.attributes.get('path')).toBe('/');
    const recovery = cookieNamed(response, '_pubcid_sv');
    expect(recovery?.value).toBe(UUID);
    expect(recovery?.attributes.has('httponly')).toBe(true);
    expect(response.headers.get('Cache-Control')).toBe('private, max-age=86400');
  });

  it('never replaces an existing valid cookie', async () => {
    const response = await handler()(get(`/_sid/sync?id=pubcid:${OTHER}`, { Cookie: `_pubcid=${UUID}` }));
    expect(response.headers.get('X-SharedID-Source')).toBe('cookie');
    expect(cookieNamed(response, '_pubcid')?.value).toBe(UUID);
  });

  it('restores a capped or cleared cookie from the recovery copy', async () => {
    const response = await handler()(get(`/_sid/sync?id=pubcid:${OTHER}`, { Cookie: `_pubcid_sv=${UUID}` }));
    expect(response.headers.get('X-SharedID-Source')).toBe('recovery');
    expect(cookieNamed(response, '_pubcid')?.value).toBe(UUID);
  });

  it('restores the original id when the page re-minted the script cookie after it was capped', async () => {
    // Prebid.js writes a new id before calling pixelUrl, so the request carries both.
    const response = await handler()(get(`/_sid/sync?id=pubcid:${OTHER}`, { Cookie: `_pubcid=${OTHER}; _pubcid_sv=${UUID}` }));
    expect(response.headers.get('X-SharedID-Source')).toBe('recovery');
    expect(cookieNamed(response, '_pubcid')?.value).toBe(UUID);
  });

  it('adopts the script cookie when there is no recovery copy yet, as when the worker is first turned on', async () => {
    const response = await handler()(get(`/_sid/sync?id=pubcid:${OTHER}`, { Cookie: `_pubcid=${UUID}` }));
    expect(cookieNamed(response, '_pubcid_sv')?.value).toBe(UUID);
  });

  it('mints an id when there is none, unless create is off', async () => {
    expect(cookieNamed(await handler()(get('/_sid/sync')), '_pubcid')?.value).toBe(MINTED);
    const off = await handler({ SID_CREATE: 'false' })(get('/_sid/sync'));
    expect(setCookies(off)).toEqual([]);
    expect(off.headers.get('Cache-Control')).toBe('no-store');
  });

  it('replaces an invalid cookie value', async () => {
    const response = await handler()(get(`/_sid/sync?id=pubcid:${UUID}`, { Cookie: '_pubcid=bad value' }));
    expect(cookieNamed(response, '_pubcid')?.value).toBe(UUID);
  });

  it('uses the configured name, domain and lifetime, and no recovery cookie when disabled', async () => {
    const response = await handler({ SID_COOKIE_NAME: 'sid', SID_COOKIE_DOMAIN: '.example.com', SID_MAX_AGE_DAYS: '30', SID_RECOVERY_COOKIE: 'none' })(get('/_sid/sync'));
    expect(setCookies(response).map(c => c.name)).toEqual(['sid']);
    expect(cookieNamed(response, 'sid')?.attributes.get('domain')).toBe('.example.com');
    expect(cookieNamed(response, 'sid')?.attributes.get('max-age')).toBe(String(30 * 86_400));
  });

  it.each([
    'http://localhost:8787', 'http://app.localhost', 'http://127.0.0.1:4310', 'http://192.168.1.20', 'http://[::1]:8787',
    'http://e2e.sharedid.test', 'http://printer.local', 'http://sid.internal', 'http://www.example', 'http://x.invalid',
    'http://app.test.', 'http://localhost.:8787', 'http://printer.local.'
  ])('omits Secure over plain http in local development (%s)', async origin => {
    const response = await handler()(new Request(`${origin}/_sid/sync`));
    expect(cookieNamed(response, '_pubcid')?.attributes.has('secure')).toBe(false);
  });

  it('keeps Secure for a public hostname seen over http (TLS ended at a proxy in front of the worker)', async () => {
    const response = await handler({ SID_COOKIE_DOMAIN: 'example.com' })(new Request('http://www.example.com/_sid/sync', { headers: { Cookie: `uid1=x` } }));
    expect(cookieNamed(response, '_pubcid')?.attributes.has('secure')).toBe(true);
    expect(cookieNamed(response, '_pubcid_sv')?.attributes.has('secure')).toBe(true);
    // Hostnames that only look local don't count: a public name ending in "test" or "local" isn't one of those TLDs.
    for (const origin of ['http://latest.com', 'http://mylocal.net', 'http://example.localhost.com', 'http://www.example.com.']) {
      expect(cookieNamed(await handler()(new Request(`${origin}/_sid/sync`)), '_pubcid')?.attributes.has('secure')).toBe(true);
    }
  });

  it('expires the cookies and sets none after an opt-out', async () => {
    const response = await handler()(get(`/_sid/sync?id=pubcid:${UUID}`, { Cookie: `_pubcid=${UUID}; _pubcid_optout=1` }));
    expect(response.headers.get('X-SharedID-Status')).toBe('denied: opt-out');
    expect(setCookies(response).map(c => [c.name, c.attributes.get('max-age')])).toEqual([['_pubcid', '0'], ['_pubcid_sv', '0']]);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('sets nothing for a new user without consent, and deletes the cookies of an existing one', async () => {
    const denied = await handler()(get(`/_sid/sync?id=pubcid:${UUID}&gdpr=1&gdpr_consent=${publisherTc([2])}`));
    expect(setCookies(denied)).toEqual([]);
    expect(denied.headers.get('X-SharedID-Status')).toBe('denied: tcf: no publisher consent for purpose 1');
    const existing = await handler()(get('/_sid/sync?gdpr=1', { Cookie: `_pubcid=${UUID}; _pubcid_sv=${UUID}` }));
    expect(setCookies(existing).map(c => [c.name, c.value, c.attributes.get('max-age'), c.attributes.get('expires')])).toEqual([
      ['_pubcid', '', '0', new Date(0).toUTCString()],
      ['_pubcid_sv', '', '0', new Date(0).toUTCString()]
    ]);
    const allowed = await handler()(get(`/_sid/sync?id=pubcid:${UUID}&gdpr=1&gdpr_consent=${publisherTc([1, 2])}`));
    expect(cookieNamed(allowed, '_pubcid')?.value).toBe(UUID);
  });

  it('denies a TC string in a build without the TCF decoder (NO_TCF), whatever gdpr says, and never allows', async () => {
    const flags = globalThis as { __SID_NO_TCF__?: boolean };
    flags.__SID_NO_TCF__ = true;
    try {
      for (const query of ['gdpr=1', 'gdpr=0', '']) {
        const denied = await handler()(get(`/_sid/sync?id=pubcid:${UUID}&${query}&gdpr_consent=${publisherTc([1, 2])}`, { Cookie: `_pubcid=${UUID}` }));
        expect(denied.headers.get('X-SharedID-Status')).toBe('denied: tcf: TC string not decoded (build without TCF)');
        expect(setCookies(denied).map(c => [c.name, c.attributes.get('max-age')])).toEqual([['_pubcid', '0'], ['_pubcid_sv', '0']]);
      }
      const probe = defineModule({ name: 'where', run: ({ consent }) => ({ ortb2: { ext: { tcf: consent.tcf === undefined ? 'none' : 'decoded' } } }) });
      const payload = await (await handler({ SID_MODULES: 'where' }, { modules: [probe] })(get(`/_sid/v1?gdpr=1&gdpr_consent=${publisherTc([1, 2])}`))).json() as PayloadV1;
      expect(payload.ortb2).toEqual({ ext: { tcf: 'none' } });
      // Without a TC string nothing changes: GDPR still denies, and elsewhere the ID is set.
      expect((await handler()(get(`/_sid/sync?id=pubcid:${UUID}&gdpr=1`))).headers.get('X-SharedID-Status')).toBe('denied: tcf: GDPR applies and there is no TC string');
      expect(cookieNamed(await handler()(get(`/_sid/sync?id=pubcid:${UUID}`)), '_pubcid')?.value).toBe(UUID);
    } finally {
      delete flags.__SID_NO_TCF__;
    }
    expect(cookieNamed(await handler()(get(`/_sid/sync?id=pubcid:${UUID}&gdpr=1&gdpr_consent=${publisherTc([1, 2])}`)), '_pubcid')?.value).toBe(UUID);
  });

  it('checks the configured vendor in vendor mode', async () => {
    const vendor = handler({ SID_VENDOR_ID: '755' });
    const allowed = await vendor(get(`/_sid/sync?id=pubcid:${UUID}&gdpr=1&gdpr_consent=${tcString([1, 2], { vendors: [755] })}`));
    expect(cookieNamed(allowed, '_pubcid')?.value).toBe(UUID);
    const denied = await vendor(get(`/_sid/sync?id=pubcid:${UUID}&gdpr=1&gdpr_consent=${tcString([1, 2], { vendors: [754] })}`));
    expect(setCookies(denied)).toEqual([]);
    expect(denied.headers.get('X-SharedID-Status')).toBe('denied: tcf: no consent for vendor 755');
  });

  it('deletes the cookies and sets none with Global Privacy Control', async () => {
    const response = await handler()(get(`/_sid/sync?id=pubcid:${UUID}`, { 'Sec-GPC': '1', Cookie: `_pubcid=${UUID}` }));
    expect(response.headers.get('X-SharedID-Status')).toBe('denied: gpc');
    expect(setCookies(response).map(c => [c.name, c.value, c.attributes.get('max-age')])).toEqual([['_pubcid', '', '0'], ['_pubcid_sv', '', '0']]);
  });

  it('deletes the cookies and sets none for a COPPA request', async () => {
    const response = await handler()(get(`/_sid/sync?id=pubcid:${UUID}&coppa=1`, { Cookie: `_pubcid=${UUID}; _pubcid_sv=${UUID}` }));
    expect(response.headers.get('X-SharedID-Status')).toBe('denied: coppa');
    expect(setCookies(response).map(c => [c.name, c.value, c.attributes.get('max-age')])).toEqual([['_pubcid', '', '0'], ['_pubcid_sv', '', '0']]);
    const payload = await (await handler()(get('/_sid/v1?coppa=1', { Cookie: `_pubcid=${UUID}` }))).json() as PayloadV1;
    expect(payload.sharedid).toBeUndefined();
  });

  it('deletes the cookies and sets none with a us_privacy opt-out of sale, on both routes', async () => {
    for (const path of [`/_sid/sync?id=pubcid:${UUID}&us_privacy=1YYY`, '/_sid/v1?us_privacy=1YYY', '/_sid/v1?us_privacy=1nyn']) {
      const response = await handler()(get(path, { Cookie: `_pubcid=${UUID}; _pubcid_sv=${UUID}` }));
      expect(response.headers.get('X-SharedID-Status')).toBe('denied: us-privacy');
      expect(setCookies(response).map(c => [c.name, c.value, c.attributes.get('max-age')])).toEqual([['_pubcid', '', '0'], ['_pubcid_sv', '', '0']]);
    }
    const payload = await (await handler()(get('/_sid/v1?us_privacy=1YYY', { Cookie: `_pubcid=${UUID}` }))).json() as PayloadV1;
    expect(payload.sharedid).toBeUndefined();
    for (const usp of ['1YNY', '1---', '1NNN', '1Y']) {
      const response = await handler()(get(`/_sid/sync?us_privacy=${usp}`, { Cookie: `_pubcid=${UUID}` }));
      expect(response.headers.get('X-SharedID-Status')).toBeNull();
      expect(cookieNamed(response, '_pubcid')?.value).toBe(UUID);
    }
  });

  it('deletes host-only copies too when a cookie domain is configured', async () => {
    const response = await handler({ SID_COOKIE_DOMAIN: '.example.com' })(get('/_sid/sync', { 'Sec-GPC': '1', Cookie: `_pubcid=${UUID}` }));
    expect(setCookies(response).map(c => [c.name, c.attributes.get('domain'), c.attributes.get('max-age')])).toEqual([
      ['_pubcid', '.example.com', '0'],
      ['_pubcid_sv', '.example.com', '0'],
      ['_pubcid', undefined, '0'],
      ['_pubcid_sv', undefined, '0']
    ]);
  });

  describe('duplicate ID cookies (a host-only copy next to the domain one)', () => {
    const summary = (response: Response): (string | undefined)[][] =>
      setCookies(response).map(c => [c.name, c.value, c.attributes.get('domain'), c.attributes.get('max-age')]);

    it('keeps the first value, sets it on the domain and deletes the host-only copy', async () => {
      const response = await handler({ SID_COOKIE_DOMAIN: 'example.com', SID_RECOVERY_COOKIE: 'none' })(
        get('/_sid/sync', { Cookie: `_pubcid=${UUID}; _pubcid=${OTHER}` })
      );
      expect(summary(response)).toEqual([
        ['_pubcid', UUID, 'example.com', '31536000'],
        ['_pubcid', '', undefined, '0']
      ]);
    });

    it('deletes a duplicated recovery copy\'s host-only cookie too, keeping it HttpOnly', async () => {
      const response = await handler({ SID_COOKIE_DOMAIN: 'example.com' })(
        get('/_sid/v1', { Cookie: `_pubcid=${UUID}; _pubcid_sv=${UUID}; _pubcid_sv=${OTHER}` })
      );
      const cookies = setCookies(response);
      expect(summary(response)).toEqual([
        ['_pubcid', UUID, 'example.com', '31536000'],
        ['_pubcid_sv', UUID, 'example.com', '31536000'],
        ['_pubcid_sv', '', undefined, '0']
      ]);
      expect(cookies[2]?.attributes.has('httponly')).toBe(true);
    });

    it('leaves a single cookie alone', async () => {
      const response = await handler({ SID_COOKIE_DOMAIN: 'example.com', SID_RECOVERY_COOKIE: 'none' })(get('/_sid/sync', { Cookie: `_pubcid=${UUID}` }));
      expect(summary(response)).toEqual([['_pubcid', UUID, 'example.com', '31536000']]);
    });

    it('deletes nothing with host-only cookies (there\'s no other copy to tell apart)', async () => {
      const response = await handler({ SID_COOKIE_DOMAIN: 'host-only', SID_RECOVERY_COOKIE: 'none' })(
        get('/_sid/sync', { Cookie: `_pubcid=${UUID}; _pubcid=${OTHER}` })
      );
      expect(summary(response)).toEqual([['_pubcid', UUID, undefined, '31536000']]);
    });
  });

  it('uses the platform location to decide whether GDPR applies', async () => {
    expect(setCookies(await handler()(get(`/_sid/sync?id=pubcid:${UUID}`), { isEU: true }))).toEqual([]);
    expect(cookieNamed(await handler()(get(`/_sid/sync?id=pubcid:${UUID}`), { isEU: false }), '_pubcid')?.value).toBe(UUID);
  });
});

describe('the revocation marker (_pubcid_rv)', () => {
  const pairs = (response: Response): string[] => setCookies(response).map(c => `${c.name}=${c.value}`);

  it('with consent, never restores the recovery copy: the old ID is replaced and the marker deleted', async () => {
    const response = await handler({ SID_COOKIE_DOMAIN: 'example.com' })(get('/_sid/sync', { Cookie: `_pubcid_sv=${UUID}; _pubcid_rv=1` }));
    expect(response.headers.get('X-SharedID-Source')).toBe('minted');
    // The new ID on the domain; a host-only copy of either, from before the withdrawal, deleted.
    expect(pairs(response)).toEqual([`_pubcid=${MINTED}`, `_pubcid_sv=${MINTED}`, '_pubcid=', '_pubcid_sv=', '_pubcid_rv=', '_pubcid_rv=']);
    const marker = setCookies(response).filter(c => c.name === '_pubcid_rv');
    expect(marker.map(c => [c.attributes.get('max-age'), c.attributes.get('domain')])).toEqual([['0', 'example.com'], ['0', undefined]]);
  });

  it('with SID_COOKIE_DOMAIN=auto, deletes copies on every other domain, so none from before the withdrawal outlives the marker', async () => {
    const response = await handler({ SID_COOKIE_DOMAIN: 'auto' })(get('/_sid/v1', { Cookie: `_pubcid_sv=${UUID}; _pubcid_rv=1` }));
    const where = (name: string): (string | undefined)[] => setCookies(response).filter(c => c.name === name && c.value === '').map(c => c.attributes.get('domain'));
    // Set host-only (no cookie_domain), so every domain copy goes: www.example.com and example.com.
    expect(cookieNamed(response, '_pubcid_sv')?.value).toBe(MINTED);
    expect(where('_pubcid_sv')).toEqual(['www.example.com', 'example.com']);
    expect(where('_pubcid')).toEqual(['www.example.com', 'example.com']);
    // The next request, with what's left (the new host-only copy), keeps the new ID.
    const next = await handler({ SID_COOKIE_DOMAIN: 'auto' })(get('/_sid/v1', { Cookie: `_pubcid_sv=${MINTED}` }));
    expect((await next.json() as PayloadV1).sharedid).toBe(MINTED);
  });

  it('adopts a new ID the page minted since, but never a cookie or id equal to the recovery copy', async () => {
    const fresh = await handler()(get(`/_sid/sync?id=pubcid:${UUID}`, { Cookie: `_pubcid=${OTHER}; _pubcid_sv=${UUID}; _pubcid_rv=1` }));
    expect(fresh.headers.get('X-SharedID-Source')).toBe('cookie');
    expect(cookieNamed(fresh, '_pubcid_sv')?.value).toBe(OTHER);
    const param = await handler()(get(`/_sid/sync?id=pubcid:${OTHER}`, { Cookie: `_pubcid=${UUID}; _pubcid_sv=${UUID}; _pubcid_rv=1` }));
    expect(param.headers.get('X-SharedID-Source')).toBe('param');
    expect(cookieNamed(param, '_pubcid')?.value).toBe(OTHER);
    const old = await handler()(get(`/_sid/v1`, { Cookie: `_pubcid=${UUID}; _pubcid_sv=${UUID}; _pubcid_rv=1` }));
    expect(old.headers.get('X-SharedID-Source')).toBe('minted');
    expect((await old.json() as PayloadV1).sharedid).toBe(MINTED);
  });

  it('never adopts a cookie or id equal to any recovery copy the request carries, on any domain', async () => {
    // A host-only and a parent-domain recovery copy with different IDs: both are from before the withdrawal.
    const cookie = await handler({ SID_COOKIE_DOMAIN: 'auto' })(get('/_sid/v1', { Cookie: `_pubcid_sv=${UUID}; _pubcid_sv=${OTHER}; _pubcid=${OTHER}; _pubcid_rv=1` }));
    expect(cookie.headers.get('X-SharedID-Source')).toBe('minted');
    expect((await cookie.json() as PayloadV1).sharedid).toBe(MINTED);
    const param = await handler({ SID_COOKIE_DOMAIN: 'auto' })(get(`/_sid/sync?id=pubcid:${OTHER}`, { Cookie: `_pubcid_sv=${UUID}; _pubcid_sv=${OTHER}; _pubcid_rv=1` }));
    expect(param.headers.get('X-SharedID-Source')).toBe('minted');
    expect(cookieNamed(param, '_pubcid')?.value).toBe(MINTED);
  });

  it('without consent, deletes the ID cookies and the marker', async () => {
    for (const headers of [{ Cookie: `_pubcid_sv=${UUID}; _pubcid_rv=1`, 'Sec-GPC': '1' }, { Cookie: `_pubcid_sv=${UUID}; _pubcid_rv=1; _pubcid_optout=1` }]) {
      const response = await handler()(get('/_sid/sync', headers));
      expect(pairs(response)).toEqual(['_pubcid=', '_pubcid_sv=', '_pubcid_rv=']);
    }
    const tcf = await handler()(get('/_sid/v1?gdpr=1', { Cookie: '_pubcid_rv=1' }));
    expect(pairs(tcf)).toEqual(['_pubcid_rv=']);
  });

  it('with SID_CREATE=false and nothing new to adopt, deletes the old ID cookies and the marker, and sets no ID', async () => {
    const response = await handler({ SID_CREATE: 'false' })(get('/_sid/v1', { Cookie: `_pubcid=${UUID}; _pubcid_sv=${UUID}; _pubcid_rv=1` }));
    expect((await response.json() as PayloadV1).sharedid).toBeUndefined();
    expect(pairs(response)).toEqual(['_pubcid=', '_pubcid_sv=', '_pubcid_rv=']);
  });

  it('tells modules, which restore no saved copy either', async () => {
    let seen: unknown;
    const spy = defineModule({ name: 'spy', routes: ['v1', 'sync'], run: ({ storage }) => { seen = storage; return undefined; } });
    await handler({ SID_MODULES: 'spy' }, { modules: [spy] })(get('/_sid/sync', { Cookie: '_pubcid_rv=1' }));
    expect(seen).toEqual({ allowed: true, revoked: true });
    await handler({ SID_MODULES: 'spy' }, { modules: [spy] })(get('/_sid/sync'));
    expect(seen).toEqual({ allowed: true });
  });

  it('deletes the saved copies of a module that didn\'t run (SID_SYNC_MODULES) or failed, and only with the marker', async () => {
    const keeper = (run: () => undefined): ReturnType<typeof defineModule> => defineModule({ name: 'keeper', routes: ['v1', 'sync'], run, revokedCookies: () => [{ name: 'kept', value: '', maxAgeSeconds: 0, httpOnly: true }] });
    const quiet = keeper(() => undefined);
    const failing = keeper(() => { throw new Error('boom'); });
    const names = (response: Response): string[] => setCookies(response).map(c => c.name).filter(n => !n.startsWith('_pubcid_s') && n !== '_pubcid');
    expect(names(await handler({ SID_MODULES: 'keeper', SID_SYNC_MODULES: 'none' }, { modules: [quiet] })(get('/_sid/sync', { Cookie: 'kept=x; _pubcid_rv=1' })))).toEqual(['kept', '_pubcid_rv']);
    expect(names(await handler({ SID_MODULES: 'keeper' }, { modules: [failing] })(get('/_sid/sync', { Cookie: 'kept=x; _pubcid_rv=1' })))).toEqual(['kept', '_pubcid_rv']);
    // Denied: the same, since the marker goes either way.
    expect(names(await handler({ SID_MODULES: 'keeper', SID_SYNC_MODULES: 'none' }, { modules: [quiet] })(get('/_sid/sync', { Cookie: 'kept=x; _pubcid_rv=1', 'Sec-GPC': '1' })))).toEqual(['kept', '_pubcid_rv']);
    // It ran: its own run decides. Without the marker, or a cookie the browser didn't send: nothing.
    expect(names(await handler({ SID_MODULES: 'keeper' }, { modules: [quiet] })(get('/_sid/sync', { Cookie: 'kept=x; _pubcid_rv=1' })))).toEqual(['_pubcid_rv']);
    expect(names(await handler({ SID_MODULES: 'keeper', SID_SYNC_MODULES: 'none' }, { modules: [quiet] })(get('/_sid/sync', { Cookie: 'kept=x' })))).toEqual([]);
    expect(names(await handler({ SID_MODULES: 'keeper', SID_SYNC_MODULES: 'none' }, { modules: [quiet] })(get('/_sid/sync', { Cookie: '_pubcid_rv=1' })))).toEqual(['_pubcid_rv']);
  });

  it('on a fixed SID_COOKIE_DOMAIN, deletes a saved copy host-only too, whether the module deletes it or core does, and nothing else', async () => {
    const deletion = (name: string): ModuleCookie => ({ name, value: '', maxAgeSeconds: 0, httpOnly: true });
    const keeper = defineModule({ name: 'keeper', routes: ['v1', 'sync'], run: () => ({ cookies: [deletion('kept'), deletion('other')] }), revokedCookies: () => [deletion('kept')] });
    const where = (response: Response): string[] => setCookies(response).filter(c => c.name === 'kept' || c.name === 'other').map(c => `${c.name} ${c.attributes.get('domain') ?? 'host-only'}`);
    const env = { SID_COOKIE_DOMAIN: 'example.com', SID_MODULES: 'keeper' };
    const call = async (extra: Record<string, string>, cookie: string): Promise<Response> => handler({ ...env, ...extra }, { modules: [keeper] })(get('/_sid/sync', { Cookie: cookie }));
    // The module ran and deleted its saved copy (and another cookie, deleted on the domain only).
    expect(where(await call({}, 'kept=x; other=y; _pubcid_rv=1'))).toEqual(['kept example.com', 'kept host-only', 'other example.com']);
    // It didn't run: core deletes the saved copy.
    expect(where(await call({ SID_SYNC_MODULES: 'none' }, 'kept=x; _pubcid_rv=1'))).toEqual(['kept example.com', 'kept host-only']);
    // Without the marker, the module's deletion only.
    expect(where(await call({}, 'kept=x; other=y'))).toEqual(['kept example.com', 'other example.com']);
  });

  it('restores from the recovery copy as usual without the marker', async () => {
    const response = await handler()(get('/_sid/sync', { Cookie: `_pubcid_sv=${UUID}` }));
    expect(response.headers.get('X-SharedID-Source')).toBe('recovery');
    expect(cookieNamed(response, '_pubcid_rv')).toBeUndefined();
  });

  it('refuses a SharedID cookie name equal to the marker', () => {
    for (const name of ['SID_COOKIE_NAME', 'SID_RECOVERY_COOKIE', 'SID_OPTOUT_COOKIE']) {
      expect(() => resolveConfig({ SID_COOKIE_DOMAIN: 'host-only', [name]: '_pubcid_rv' })).toThrow('revocation marker');
    }
  });
});

describe('routes', () => {
  it('answers only under the base path, and 404s anything else', async () => {
    expect((await handler()(get('/'))).status).toBe(404);
    expect((await handler()(get('/_sid/unknown'))).status).toBe(404);
    expect((await handler()(get('/_sidsync'))).status).toBe(404);
    expect((await handler({ SID_BASE_PATH: '/id' })(get('/id/sync'))).status).toBe(200);
  });
  it('accepts a trailing slash, like the WordPress endpoint requires', async () => {
    expect((await handler()(get('/_sid/sync/'))).status).toBe(200);
  });
  it('stays fast on a path with a long run of slashes', async () => {
    const started = Date.now();
    expect((await handler()(get(`/_sid/${'/'.repeat(100_000)}x`))).status).toBe(404);
    expect((await handler()(get(`/_sid/sync${'/'.repeat(8000)}`))).status).toBe(200);
    expect((await handler()(get(`/_sid/sync${'/'.repeat(100_000)}`))).status).toBe(414);
    expect(Date.now() - started).toBeLessThan(1000);
  });
  it('rejects other methods', async () => {
    const response = await handler()(new Request('https://www.example.com/_sid/sync', { method: 'POST' }));
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET, HEAD');
  });
  it('opts back in by clearing both domain and host-only opt-out cookies', async () => {
    const h = handler({ SID_COOKIE_DOMAIN: '.example.com' });
    const response = await h(get('/_sid/optin', { Cookie: '_pubcid_optout=1' }));
    expect(setCookies(response).map(c => [c.name, c.attributes.get('domain'), c.attributes.get('max-age')])).toEqual([
      ['_pubcid_optout', '.example.com', '0'],
      ['_pubcid_optout', undefined, '0']
    ]);
  });

  it('opts out and back in', async () => {
    const out = await handler()(get('/_sid/optout', { Cookie: `_pubcid=${UUID}` }));
    expect(out.status).toBe(204);
    expect(setCookies(out).map(c => [c.name, c.value, c.attributes.get('max-age')])).toEqual([
      ['_pubcid_optout', '1', String(365 * 86_400)],
      ['_pubcid', '', '0'],
      ['_pubcid_sv', '', '0']
    ]);
    const back = await handler()(get('/_sid/optin', { Cookie: '_pubcid_optout=1' }));
    expect(setCookies(back).map(c => [c.name, c.attributes.get('max-age')])).toEqual([['_pubcid_optout', '0']]);
  });

  it('clears both domain and host-only opt-out copies when a cookie domain is configured', async () => {
    const h = handler({ SID_COOKIE_DOMAIN: '.example.com' });
    const response = await h(get('/_sid/optin', { Cookie: '_pubcid_optout=1' }));
    expect(setCookies(response).map(c => [c.name, c.attributes.get('domain'), c.attributes.get('max-age')])).toEqual([
      ['_pubcid_optout', '.example.com', '0'],
      ['_pubcid_optout', undefined, '0']
    ]);
  });
});

describe('v1 payload', () => {
  it('returns the SharedID as an eid, with the cookie', async () => {
    const response = await handler()(get('/_sid/v1', { Cookie: `_pubcid=${UUID}` }));
    expect(response.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const payload = await response.json() as PayloadV1;
    expect(payload).toEqual({ v: 1, sharedid: UUID, eids: [{ source: 'pubcid.org', uids: [{ id: UUID, atype: 1 }] }], ext: { modules: {} } });
    expect(cookieNamed(response, '_pubcid')?.value).toBe(UUID);
  });

  it('allows credentialed CORS only for configured origins', async () => {
    const h = handler({ SID_ALLOWED_ORIGINS: 'https://www.example.com' });
    const allowed = await h(get('/_sid/v1', { Origin: 'https://www.example.com' }));
    expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe('https://www.example.com');
    expect(allowed.headers.get('Access-Control-Allow-Credentials')).toBe('true');
    expect(allowed.headers.get('Vary')).toBe('Origin');
    const other = await h(get('/_sid/v1', { Origin: 'https://evil.example' }));
    expect(other.headers.get('Access-Control-Allow-Origin')).toBeNull();
    const preflight = await h(new Request('https://www.example.com/_sid/v1', { method: 'OPTIONS', headers: { Origin: 'https://www.example.com' } }));
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toBe('GET, HEAD');
  });

  it('runs the configured modules in order and merges their output', async () => {
    const geo = defineModule({ name: 'geo', run: ({ platform }) => ({ ortb2: { device: { geo: { country: platform.country } } } }) });
    const ids = defineModule({ name: 'ids', run: ({ config }) => ({ eids: [{ source: 'example.com', uids: [{ id: String(config['id']), atype: 1 }] }], ortb2: { device: { ext: { a: 1 } } } }) });
    const h = handler({ SID_MODULES: 'geo,ids,missing', SID_MODULE_CONFIG: '{"ids":{"id":"x1"}}' }, { modules: [geo, ids] });
    const payload = await (await h(get('/_sid/v1'), { country: 'US' })).json() as PayloadV1;
    expect(payload.eids.map(e => e.source)).toEqual(['pubcid.org', 'example.com']);
    expect(payload.ortb2).toEqual({ device: { geo: { country: 'US' }, ext: { a: 1 } } });
    expect(Object.fromEntries(Object.entries(payload.ext.modules).map(([k, v]) => [k, v.status]))).toEqual({ geo: 'ok', ids: 'ok', missing: 'skipped' });
  });

  it('isolates a module that throws or runs too long', async () => {
    const bad = defineModule({ name: 'bad', run: () => { throw new Error('secret request data'); } });
    const slow = defineModule({ name: 'slow', run: () => new Promise(resolve => { setTimeout(() => { resolve({ ortb2: { late: true } }); }, 200); }) });
    const ok = defineModule({ name: 'ok', run: () => ({ ortb2: { fine: true } }) });
    const h = handler({ SID_MODULES: 'bad,slow,ok', SID_MODULE_TIMEOUT_MS: '10' }, { modules: [bad, slow, ok], now: () => new Date() });
    const payload = await (await h(get('/_sid/v1'))).json() as PayloadV1;
    expect(payload.ortb2).toEqual({ fine: true });
    expect(payload.ext.modules['bad']?.status).toBe('error');
    expect(payload.ext.modules['slow']?.status).toBe('timeout');
    expect(JSON.stringify(payload)).not.toContain('secret');
  });

  it("keeps one request's data out of the next through the same handler: module config and secrets are frozen", async () => {
    // A module that tries to remember the last visitor in its config or secrets, nested or not. A handler can serve
    // many requests (a cached handler, a reused Fastly sandbox), so the attempt must fail rather than leak.
    const remembers = defineModule({
      name: 'remembers',
      run: ({ config, secrets, platform }) => {
        const seen = config['seen'];
        const last = (config['nested'] as { last?: string } | undefined)?.last;
        if (Array.isArray(seen)) seen.push(platform.clientIp);
        Object.assign(config['nested'] as object, { last: platform.clientIp });
        Object.assign(secrets, { last: platform.clientIp });
        return { ortb2: { seen, last } };
      }
    });
    const h = handler(
      { SID_MODULES: 'remembers,ok', SID_MODULE_CONFIG: '{"remembers":{"seen":[],"nested":{}}}', SID_MODULE_SECRETS: '{"remembers":{"key":"k"}}' },
      { modules: [remembers, defineModule({ name: 'ok', run: () => ({ ortb2: { fine: true } }) })], mintId: () => crypto.randomUUID() }
    );
    const first = await (await h(get('/_sid/v1', { Cookie: `_pubcid=${UUID}` }), { clientIp: '192.0.2.1' })).json() as PayloadV1;
    expect(first.ext.modules['remembers']?.status).toBe('error');
    // Like a throw: the module's output is dropped, and the rest of the payload is returned.
    expect(first.ortb2).toEqual({ fine: true });
    expect(first.sharedid).toBe(UUID);
    const second = await (await h(get('/_sid/v1'), { clientIp: '198.51.100.2' })).json() as PayloadV1;
    expect(second.ext.modules['remembers']?.status).toBe('error');
    expect(second.sharedid).not.toBe(UUID);
    expect(JSON.stringify(second)).not.toContain('192.0.2.1');
    const config = resolveConfig({ SID_MODULE_CONFIG: '{"m":{"a":{"b":[1]}}}', SID_MODULE_SECRETS: '{"m":{"s":"x"}}' });
    expect(Object.isFrozen(config.moduleConfig['m']?.['a'])).toBe(true);
    expect(Object.isFrozen((config.moduleConfig['m']?.['a'] as { b: unknown }).b)).toBe(true);
    expect(Object.isFrozen(config.moduleSecrets['m'])).toBe(true);
  });

  it('answers two visitors through the same handler independently', async () => {
    const echo = defineModule({ name: 'echo', run: ({ platform, cookies }) => ({ ortb2: { device: { ip: platform.clientIp }, cookies: [...cookies.keys()].sort() } }) });
    const h = handler({ SID_MODULES: 'echo' }, { modules: [echo], mintId: () => crypto.randomUUID() });
    const first = await h(get('/_sid/v1', { Cookie: `_pubcid=${UUID}; first_party=a` }), { clientIp: '192.0.2.1' });
    const firstPayload = await first.json() as PayloadV1;
    expect(firstPayload.sharedid).toBe(UUID);
    const second = await h(get('/_sid/v1'), { clientIp: '198.51.100.2' });
    const secondPayload = await second.json() as PayloadV1;
    expect(secondPayload.sharedid).not.toBe(UUID);
    expect(secondPayload.ortb2).toEqual({ device: { ip: '198.51.100.2' }, cookies: [] });
    expect(second.headers.getSetCookie().join('\n')).not.toContain(UUID);
  });

  it('skips modules whose TCF purposes lack publisher consent, and vendor modules without the vendor\'s consent, when GDPR applies', async () => {
    const needs4 = defineModule({ name: 'needs4', purposes: [1, 4], run: () => ({ ortb2: { a: 1 } }) });
    const vendor = defineModule({ name: 'vendor', gvlid: 131, purposes: [1], run: () => ({ ortb2: { b: 1 } }) });
    const h = handler({ SID_MODULES: 'needs4,vendor' }, { modules: [needs4, vendor] });
    const payload = await (await h(get(`/_sid/v1?gdpr=1&gdpr_consent=${tcString([1, 4], { publisher: [1, 2] })}`))).json() as PayloadV1;
    expect(payload.ext.modules['needs4']).toEqual({ ms: 0, status: 'skipped', reason: 'tcf: no publisher consent for purpose 4' });
    expect(payload.ext.modules['vendor']?.reason).toBe('tcf: no consent for vendor 131');
    const outsideGdpr = await (await h(get('/_sid/v1?gdpr=0'))).json() as PayloadV1;
    expect(outsideGdpr.ortb2).toEqual({ a: 1, b: 1 });
  });

  it('runs a vendor module (gvlid) under GDPR with the vendor\'s consent and its purposes in the core segment', async () => {
    const vendor = defineModule({ name: 'vendor', gvlid: 131, purposes: [1], run: () => ({ ortb2: { b: 1 } }) });
    const h = handler({ SID_MODULES: 'vendor' }, { modules: [vendor] });
    const reason = async (query: string): Promise<string | undefined> => ((await (await h(get(`/_sid/v1?gdpr=1${query}`))).json()) as PayloadV1).ext.modules['vendor']?.reason;
    expect(await reason(`&gdpr_consent=${tcString([1], { vendors: [131] })}`)).toBeUndefined();
    // The publisher TC segment doesn't count for a vendor, and another vendor's consent doesn't either.
    expect(await reason(`&gdpr_consent=${tcString([], { vendors: [131], publisher: [1] })}`)).toBe('tcf: no vendor consent for purpose 1');
    expect(await reason(`&gdpr_consent=${tcString([1], { vendors: [130] })}`)).toBe('tcf: no consent for vendor 131');
    expect(await reason('')).toBe('tcf: GDPR applies and there is no TC string');
    expect(await reason('&gdpr_consent=not-a-tc-string')).toBe('tcf: invalid TC string');
  });

  it('deletes the opt-out cookies of a vendor module that consent skips, when the browser sent them', async () => {
    const vendor = defineModule({
      name: 'vendor', gvlid: 131, run: () => undefined,
      optOutCookies: () => [{ name: 'vendor_id', value: '', maxAgeSeconds: 0, httpOnly: true }]
    });
    const h = handler({ SID_MODULES: 'vendor' }, { modules: [vendor] });
    const withCookie = await h(get('/_sid/v1?gdpr=1', { Cookie: 'vendor_id=abc' }));
    expect(cookieNamed(withCookie, 'vendor_id')?.attributes.get('max-age')).toBe('0');
    expect(cookieNamed(await h(get('/_sid/v1?gdpr=1')), 'vendor_id')).toBeUndefined();
  });

  it('lets modules set cookies, read cookies, secrets and the opt-out state', async () => {
    const seen: unknown[] = [];
    const cookieModule = defineModule({
      name: 'cookie',
      run: ({ cookies, secrets, optedOut, storage }) => {
        seen.push({ existing: cookies.get('mine'), secret: secrets['key'], optedOut, storage });
        return { cookies: [{ name: 'mine', value: 'v1', maxAgeSeconds: 60, httpOnly: true }, { name: 'gone', value: '', maxAgeSeconds: 0, httpOnly: false, domain: '.example.com' }] };
      }
    });
    const h = handler({ SID_MODULES: 'cookie', SID_MODULE_SECRETS: '{"cookie":{"key":"s3cret"}}' }, { modules: [cookieModule] });
    const response = await h(get('/_sid/v1', { Cookie: 'mine=v0' }));
    const body = await response.json() as PayloadV1;
    expect(seen).toEqual([{ existing: 'v0', secret: 's3cret', optedOut: false, storage: { allowed: true } }]);
    expect(body.ext.modules['cookie']?.status).toBe('empty');
    expect(JSON.stringify(body)).not.toContain('s3cret');
    expect(cookieNamed(response, 'mine')?.attributes).toEqual(new Map([['max-age', '60'], ['expires', expect.any(String) as string], ['path', '/'], ['samesite', 'Lax'], ['secure', ''], ['httponly', '']]));
    expect(cookieNamed(response, 'gone')?.attributes.get('domain')).toBe('.example.com');
    expect(cookieNamed(response, 'gone')?.attributes.get('max-age')).toBe('0');
    await h(get('/_sid/v1', { Cookie: '_pubcid_optout=1' }));
    expect(seen[1]).toEqual({ existing: undefined, secret: 's3cret', optedOut: true, storage: { allowed: false, reason: 'opt-out' } });
    await h(get('/_sid/v1', { 'Sec-GPC': '1' }));
    expect(seen[2]).toMatchObject({ optedOut: false, storage: { allowed: false, reason: 'gpc' } });
    await h(get('/_sid/v1?gdpr=1'));
    expect(seen[3]).toMatchObject({ storage: { allowed: false, reason: 'tcf: GDPR applies and there is no TC string' } });
  });

  it('deletes installed modules\' cookies on opt-out, listed in SID_MODULES or not, and skips bad hooks', async () => {
    const owner = defineModule({ name: 'owner', run: () => undefined, optOutCookies: config => [{ name: 'owned', value: '', maxAgeSeconds: 0, httpOnly: true, domain: String(config['domain']) }] });
    const notADeletion = defineModule({ name: 'keeps', run: () => undefined, optOutCookies: () => [{ name: 'kept', value: 'x', maxAgeSeconds: 60, httpOnly: false }] });
    const throws = defineModule({ name: 'throws', run: () => undefined, optOutCookies: () => { throw new Error('secret'); } });
    const h = handler({ SID_MODULE_CONFIG: '{"owner":{"domain":".example.com"}}' }, { modules: [owner, notADeletion, throws] });
    const response = await h(get('/_sid/optout', { Cookie: 'owned=1; kept=1' }));
    expect(response.status).toBe(204);
    // a cookie the browser didn't send isn't deleted
    expect(setCookies(await h(get('/_sid/optout'))).map(c => c.name)).not.toContain('owned');
    expect(setCookies(response).map(c => [c.name, c.attributes.get('max-age'), c.attributes.get('domain')])).toEqual([
      ['_pubcid_optout', String(365 * 86_400), undefined],
      ['_pubcid', '0', undefined],
      ['_pubcid_sv', '0', undefined],
      ['owned', '0', '.example.com']
    ]);
  });

  it('rejects module cookies that clash with the worker\'s or are malformed, leaving the module out', async () => {
    const make = (name: string, value = 'x'): ReturnType<typeof defineModule> => defineModule({
      name: `bad-${String(name.length)}-${String(value.length)}`,
      run: () => ({ ortb2: { leaked: true }, cookies: [{ name, value, maxAgeSeconds: 60, httpOnly: false }] })
    });
    for (const module of [make('_pubcid'), make('_pubcid_optout'), make('bad name'), make('ok', 'semi;colon')]) {
      const response = await handler({ SID_MODULES: module.name }, { modules: [module] })(get('/_sid/v1'));
      const body = await response.json() as PayloadV1;
      expect(body.ext.modules[module.name]?.status).toBe('error');
      expect(body.ortb2).toBeUndefined();
      expect(setCookies(response).map(c => c.name)).toEqual(['_pubcid', '_pubcid_sv']);
    }
  });

  it('omits the SharedID after an opt-out but still runs modules that don\'t need consent', async () => {
    const plain = defineModule({ name: 'plain', run: ({ sharedId }) => ({ ortb2: { hasId: sharedId !== undefined } }) });
    const payload = await (await handler({ SID_MODULES: 'plain' }, { modules: [plain] })(get('/_sid/v1', { Cookie: '_pubcid_optout=1' }))).json() as PayloadV1;
    expect(payload.sharedid).toBeUndefined();
    expect(payload.eids).toEqual([]);
    expect(payload.ortb2).toEqual({ hasId: false });
  });

  it('rejects duplicate and badly named modules', () => {
    const m = defineModule({ name: 'dup', run: () => undefined });
    expect(() => createHandler({ modules: [m, m] })).toThrow(/registered twice/);
    expect(() => defineModule({ name: 'Bad Name', run: () => undefined })).toThrow(/Invalid module name/);
    expect(() => defineModule({ name: 'p', purposes: [25], run: () => undefined })).toThrow(/purpose/);
  });
});

describe('modules on /sync', () => {
  const cookie = (name: string, value = 'x'): { name: string; value: string; maxAgeSeconds: number; httpOnly: boolean } => ({ name, value, maxAgeSeconds: 60, httpOnly: false });

  it('runs only modules whose routes include sync, in SID_MODULES order, and v1-only modules only on /v1', async () => {
    const ran: string[] = [];
    const v1Only = defineModule({ name: 'v1only', run: () => { ran.push('v1only'); return { cookies: [cookie('a')] }; } });
    const both = defineModule({ name: 'both', routes: ['v1', 'sync'], run: () => { ran.push('both'); return { cookies: [cookie('b')] }; } });
    const syncOnly = defineModule({ name: 'synconly', routes: ['sync'], run: () => { ran.push('synconly'); return { cookies: [cookie('c')] }; } });
    const h = handler({ SID_MODULES: 'synconly,v1only,both' }, { modules: [v1Only, both, syncOnly] });

    const sync = await h(get('/_sid/sync'));
    expect(ran).toEqual(['synconly', 'both']);
    expect(setCookies(sync).map(c => c.name)).toEqual(['c', 'b', '_pubcid', '_pubcid_sv']);
    expect(sync.headers.get('X-SharedID-Modules')).toBe('synconly=empty, both=empty');

    ran.length = 0;
    const v1 = await h(get('/_sid/v1'));
    expect(ran).toEqual(['v1only', 'both']);
    expect(((await v1.json()) as PayloadV1).ext.modules['synconly']).toEqual({ ms: 0, status: 'skipped', reason: 'not on /v1' });
  });

  it('tells a module which route it runs on', async () => {
    const routes: string[] = [];
    const both = defineModule({ name: 'both', routes: ['v1', 'sync'], run: ({ route }) => { routes.push(route); return undefined; } });
    const h = handler({ SID_MODULES: 'both' }, { modules: [both] });
    await h(get('/_sid/sync'));
    await h(get('/_sid/v1'));
    expect(routes).toEqual(['sync', 'v1']);
  });

  it('sets only the cookies: eids and ortb2 are ignored, and the pixel response is otherwise unchanged', async () => {
    const mixed = defineModule({
      name: 'mixed',
      routes: ['v1', 'sync'],
      run: () => ({
        eids: [{ source: 'example.com', uids: [{ id: 'eid-value', atype: 1 }] }],
        ortb2: { user: { id: 'ortb2-value' } },
        cookies: [{ ...cookie('kept', 'cookie-value'), httpOnly: true }]
      })
    });
    const plain = await handler()(get(`/_sid/sync?id=pubcid:${UUID}`));
    const response = await handler({ SID_MODULES: 'mixed' }, { modules: [mixed] })(get(`/_sid/sync?id=pubcid:${UUID}`));
    expect(response.status).toBe(200);
    const body = new Uint8Array(await response.arrayBuffer());
    expect(body).toEqual(new Uint8Array(await plain.arrayBuffer()));
    expect(body.byteLength).toBe(43);
    for (const header of ['Content-Type', 'Content-Length', 'Cache-Control', 'X-Robots-Tag', 'X-SharedID-Source']) {
      expect(response.headers.get(header)).toBe(plain.headers.get(header));
    }
    expect(response.headers.get('Cache-Control')).toBe('private, max-age=86400');
    expect(response.headers.get('X-SharedID-Modules')).toBe('mixed=ok');
    expect(setCookies(response)).toContainEqual(expect.objectContaining({ name: 'kept', value: 'cookie-value' }));
    const all = [...response.headers.entries()].map(([k, v]) => `${k}: ${v}`).join('\n');
    expect(all).not.toMatch(/eid-value|ortb2-value/);
  });

  it('adds no X-SharedID-Modules header when no module is selected for /sync', async () => {
    const v1Only = defineModule({ name: 'v1only', run: () => ({ cookies: [cookie('a')] }) });
    expect((await handler()(get('/_sid/sync'))).headers.has('X-SharedID-Modules')).toBe(false);
    expect((await handler({ SID_MODULES: 'v1only' }, { modules: [v1Only] })(get('/_sid/sync'))).headers.has('X-SharedID-Modules')).toBe(false);
  });

  it('follows SID_SYNC_MODULES: none, a subset in SID_MODULES order, and listed modules that are missing or v1-only skipped', async () => {
    const ran: string[] = [];
    const make = (name: string, routes?: readonly ('v1' | 'sync')[]): ReturnType<typeof defineModule> =>
      defineModule({ name, ...(routes === undefined ? {} : { routes }), run: () => { ran.push(name); return { cookies: [cookie(name)] }; } });
    const modules = [make('one', ['v1', 'sync']), make('two', ['v1', 'sync']), make('three', ['v1', 'sync']), make('v1only')];

    const none = await handler({ SID_MODULES: 'one,two', SID_SYNC_MODULES: 'none' }, { modules })(get('/_sid/sync'));
    expect(ran).toEqual([]);
    expect(none.headers.has('X-SharedID-Modules')).toBe(false);
    expect(setCookies(none).map(c => c.name)).toEqual(['_pubcid', '_pubcid_sv']);

    const subset = await handler(
      { SID_MODULES: 'one,two,three,v1only,missing', SID_SYNC_MODULES: 'three,one,v1only,missing' },
      { modules }
    )(get('/_sid/sync'));
    expect(ran).toEqual(['one', 'three']);
    expect(setCookies(subset).map(c => c.name)).toEqual(['one', 'three', '_pubcid', '_pubcid_sv']);
    expect(subset.headers.get('X-SharedID-Modules')).toBe('one=empty, three=empty, v1only=skipped, missing=skipped');
  });

  it('contains failures and timeouts as on /v1: a failed module sets nothing, the rest still do', async () => {
    const bad = defineModule({ name: 'bad', routes: ['sync'], run: () => { throw new Error('secret request data'); } });
    const slow = defineModule({
      name: 'slow',
      routes: ['sync'],
      run: () => new Promise(resolve => { setTimeout(() => { resolve({ cookies: [cookie('late')] }); }, 200); })
    });
    const reserved = defineModule({ name: 'reserved', routes: ['sync'], run: () => ({ cookies: [cookie('fine'), cookie('_pubcid', 'stolen')] }) });
    const ok = defineModule({ name: 'ok', routes: ['sync'], run: () => ({ cookies: [cookie('good')] }) });
    const h = handler({ SID_MODULES: 'bad,slow,reserved,ok', SID_MODULE_TIMEOUT_MS: '20' }, { modules: [bad, slow, reserved, ok] });
    const response = await h(get(`/_sid/sync?id=pubcid:${UUID}`));
    expect(response.status).toBe(200);
    expect(response.headers.get('X-SharedID-Modules')).toBe('bad=error, slow=timeout, reserved=error, ok=empty');
    expect(setCookies(response).map(c => `${c.name}=${c.value}`)).toEqual(['good=x', `_pubcid=${UUID}`, `_pubcid_sv=${UUID}`]);
    expect([...response.headers.values()].join('\n')).not.toContain('secret');
  });

  it('gives modules the same context as /v1', async () => {
    const seen: Record<string, unknown>[] = [];
    const probe = defineModule({
      name: 'probe',
      routes: ['v1', 'sync'],
      run: ({ sharedId, storage, optedOut, consent, cookies, platform, config, secrets }) => {
        seen.push({ sharedId, storage, optedOut, gdprApplies: consent.gdprApplies, gpc: consent.gpc, cookie: cookies.get('other'), platform, config, secrets });
        return undefined;
      }
    });
    const h = handler({ SID_MODULES: 'probe', SID_MODULE_CONFIG: '{"probe":{"a":1}}', SID_MODULE_SECRETS: '{"probe":{"key":"k"}}' }, { modules: [probe] });
    const headers = { Cookie: `_pubcid=${UUID}; other=1`, 'Sec-GPC': '1' };
    await h(get('/_sid/v1?gdpr=0', headers), { clientIp: '192.0.2.1', country: 'US' });
    await h(get('/_sid/sync?gdpr=0', headers), { clientIp: '192.0.2.1', country: 'US' });
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[0]).toMatchObject({ storage: { allowed: false, reason: 'gpc' }, optedOut: false, gdprApplies: false, cookie: '1', config: { a: 1 }, secrets: { key: 'k' } });

    seen.length = 0;
    await h(get('/_sid/v1', { Cookie: `_pubcid=${UUID}` }));
    await h(get('/_sid/sync', { Cookie: `_pubcid=${UUID}` }));
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[0]).toMatchObject({ sharedId: UUID, storage: { allowed: true } });
  });

  it('applies deletions when storage is denied, on a response that stays uncached', async () => {
    const owned = defineModule({
      name: 'owned',
      routes: ['v1', 'sync'],
      run: ({ storage, cookies }) => (storage.allowed || !cookies.has('owned') ? undefined : { cookies: [{ name: 'owned', value: '', maxAgeSeconds: 0, httpOnly: true }] })
    });
    const h = handler({ SID_MODULES: 'owned' }, { modules: [owned] });
    const response = await h(get('/_sid/sync', { Cookie: `_pubcid=${UUID}; owned=abc; _pubcid_optout=1` }));
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('X-SharedID-Status')).toBe('denied: opt-out');
    expect(setCookies(response).find(c => c.name === 'owned')?.attributes.get('max-age')).toBe('0');
  });

  it('keeps a sync out of the browser cache when a module that ran asks (noStore), with everything else unchanged', async () => {
    const fresh = defineModule({ name: 'fresh', routes: ['v1', 'sync'], run: () => ({ noStore: true }) });
    const setting = defineModule({ name: 'setting', routes: ['sync'], run: () => ({ cookies: [cookie('kept')], noStore: true }) });
    const plain = await handler()(get(`/_sid/sync?id=pubcid:${UUID}`));
    for (const [names, modules] of [['fresh', [fresh]], ['setting', [setting]]] as const) {
      const response = await handler({ SID_MODULES: names }, { modules })(get(`/_sid/sync?id=pubcid:${UUID}`));
      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array(await plain.clone().arrayBuffer()));
      for (const header of ['Content-Type', 'Content-Length', 'X-Robots-Tag', 'X-SharedID-Source']) {
        expect(response.headers.get(header)).toBe(plain.headers.get(header));
      }
      expect(response.headers.get('X-SharedID-Modules')).toBe(`${names}=empty`);
      expect(setCookies(response).filter(c => c.name.startsWith('_pubcid')).map(c => c.value)).toEqual([UUID, UUID]);
    }
    // On /v1 the response is no-store anyway, and the payload is unchanged.
    const v1 = await handler({ SID_MODULES: 'fresh' }, { modules: [fresh] })(get('/_sid/v1', { Cookie: `_pubcid=${UUID}` }));
    expect(v1.headers.get('Cache-Control')).toBe('no-store');
    expect(((await v1.json()) as PayloadV1).ext.modules['fresh']?.status).toBe('empty');
  });

  it('ignores noStore from a module that fails, is skipped, or says false; and makes a non-boolean an error', async () => {
    const failing = defineModule({ name: 'failing', routes: ['sync'], run: () => ({ cookies: [cookie('_pubcid', 'stolen')], noStore: true }) });
    const no = defineModule({ name: 'no', routes: ['sync'], run: () => ({ noStore: false }) });
    const v1Only = defineModule({ name: 'v1only', run: () => ({ noStore: true }) });
    const odd = defineModule({ name: 'odd', routes: ['sync'], run: () => JSON.parse('{"noStore":"yes"}') as { noStore?: boolean } });
    const response = await handler({ SID_MODULES: 'failing,no,v1only,odd' }, { modules: [failing, no, v1Only, odd] })(get(`/_sid/sync?id=pubcid:${UUID}`));
    expect(response.headers.get('Cache-Control')).toBe('private, max-age=86400');
    expect(response.headers.get('X-SharedID-Modules')).toBe('failing=error, no=empty, odd=error');
  });

  it('validates routes', () => {
    expect(defineModule({ name: 'r', routes: ['sync', 'v1'], run: () => undefined }).routes).toEqual(['sync', 'v1']);
    expect(defineModule({ name: 'r', run: () => undefined }).routes).toBeUndefined();
    expect(() => defineModule({ name: 'r', routes: [], run: () => undefined })).toThrow(/routes/);
    expect(() => defineModule({ name: 'r', routes: ['v1', 'v1'], run: () => undefined })).toThrow(/routes/);
    // @ts-expect-error: an unknown route, as plain JavaScript could pass
    expect(() => defineModule({ name: 'r', routes: ['optout'], run: () => undefined })).toThrow(/routes/);
  });
});

describe('consent providers (a module\'s consent hook)', () => {
  type Signal = ReturnType<NonNullable<Parameters<typeof defineModule>[0]['consent']>>;
  const provider = (name: string, signal: (cookies: ReadonlyMap<string, string>) => Signal, seen: string[] = []): Parameters<typeof defineModule>[0] => defineModule({
    name,
    consent: ({ cookies, url }) => {
      seen.push(url.pathname);
      return signal(cookies);
    },
    run: () => undefined
  });
  const fromCookie = (cookies: ReadonlyMap<string, string>): Signal => {
    const value = cookies.get('choice');
    return value === 'yes' ? { consent: 'granted' } : value === 'no' ? { consent: 'denied', reason: 'refused' } : undefined;
  };
  const withProvider = (env: Record<string, string> = {}, seen: string[] = []): ReturnType<typeof createHandler> =>
    handler({ SID_MODULES: 'p', ...env }, { modules: [provider('p', fromCookie, seen)] });

  it('allows storage where GDPR applies and there is no TC string, only with a grant', async () => {
    const granted = await withProvider()(get('/_sid/sync?gdpr=1', { Cookie: 'choice=yes' }));
    expect(cookieNamed(granted, '_pubcid')?.value).toBe(MINTED);
    expect(granted.headers.get('X-SharedID-Status')).toBeNull();
    const unknown = await withProvider()(get('/_sid/sync?gdpr=1', { Cookie: `_pubcid=${UUID}` }));
    expect(unknown.headers.get('X-SharedID-Status')).toBe('denied: tcf: GDPR applies and there is no TC string');
    expect(cookieNamed(unknown, '_pubcid')?.value).toBe('');
  });

  it('denies and deletes the ID cookies on a denial, with or without GDPR, on both routes', async () => {
    for (const path of ['/_sid/sync', '/_sid/v1', '/_sid/v1?gdpr=0', `/_sid/v1?gdpr=1&gdpr_consent=${publisherTc([1, 2])}`]) {
      const response = await withProvider()(get(path, { Cookie: `_pubcid=${UUID}; _pubcid_sv=${UUID}; choice=no` }));
      expect(response.headers.get('X-SharedID-Status')).toBe('denied: p: refused');
      expect(cookieNamed(response, '_pubcid')?.attributes.get('max-age')).toBe('0');
      expect(cookieNamed(response, '_pubcid_sv')?.attributes.get('max-age')).toBe('0');
    }
  });

  it('never overrides GPC, COPPA, a US Privacy opt-out of sale, opt-out or a TC string with a grant', async () => {
    const cookie = { Cookie: 'choice=yes' };
    expect((await withProvider()(get('/_sid/sync?gdpr=1', { ...cookie, 'Sec-GPC': '1' }))).headers.get('X-SharedID-Status')).toBe('denied: gpc');
    expect((await withProvider()(get('/_sid/sync?gdpr=1&coppa=1', cookie))).headers.get('X-SharedID-Status')).toBe('denied: coppa');
    const usp = await withProvider()(get('/_sid/v1?gdpr=1&us_privacy=1YYY', { Cookie: `choice=yes; _pubcid=${UUID}` }));
    expect(usp.headers.get('X-SharedID-Status')).toBe('denied: us-privacy');
    expect(cookieNamed(usp, '_pubcid')?.attributes.get('max-age')).toBe('0');
    expect((await withProvider()(get(`/_sid/sync?gdpr=1&gdpr_consent=${publisherTc([2])}`, cookie))).headers.get('X-SharedID-Status')).toBe('denied: tcf: no publisher consent for purpose 1');
    const seen: string[] = [];
    const optedOut = await withProvider({}, seen)(get('/_sid/sync?gdpr=1', { Cookie: 'choice=yes; _pubcid_optout=1' }));
    expect(optedOut.headers.get('X-SharedID-Status')).toBe('denied: opt-out');
    expect(seen).toEqual([]);
  });

  it('runs on /sync whatever the module\'s routes and SID_SYNC_MODULES, and only for modules in SID_MODULES', async () => {
    const seen: string[] = [];
    await withProvider({ SID_SYNC_MODULES: 'none' }, seen)(get('/_sid/sync', { Cookie: 'choice=no' }));
    expect(seen).toEqual(['/_sid/sync']);
    const off = await handler({}, { modules: [provider('p', fromCookie, seen)] })(get('/_sid/sync?gdpr=1', { Cookie: 'choice=yes' }));
    expect(off.headers.get('X-SharedID-Status')).toBe('denied: tcf: GDPR applies and there is no TC string');
    expect(seen).toEqual(['/_sid/sync']);
  });

  it('takes the first denial, in SID_MODULES order, over any grant', async () => {
    const modules = [provider('a', () => ({ consent: 'granted' })), provider('b', () => ({ consent: 'denied', reason: 'b says no' })), provider('c', () => ({ consent: 'denied', reason: 'c says no' }))];
    const response = await handler({ SID_MODULES: 'c,a,b' }, { modules })(get('/_sid/v1?gdpr=1'));
    expect(response.headers.get('X-SharedID-Status')).toBe('denied: c: c says no');
    const granted = await handler({ SID_MODULES: 'a' }, { modules })(get('/_sid/v1?gdpr=1'));
    expect(granted.headers.get('X-SharedID-Status')).toBeNull();
  });

  it('denies when a hook throws or returns something that is not a signal, without the error', async () => {
    const bad: readonly (() => Signal)[] = [
      () => { throw new Error('secret request data'); },
      () => JSON.parse('{"consent":"maybe"}') as Signal,
      () => JSON.parse('{"consent":"denied","reason":7}') as Signal,
      () => JSON.parse('null') as Signal,
      // Not printable ASCII, so it couldn't go in X-SharedID-Status: the denial stands, as an error.
      () => ({ consent: 'denied', reason: '同意なし' }),
      () => ({ consent: 'denied', reason: 'line\nbreak' }),
      () => ({ consent: 'denied', reason: '' })
    ];
    for (const hook of bad) {
      const response = await handler({ SID_MODULES: 'p' }, { modules: [provider('p', hook)] })(get('/_sid/v1', { Cookie: `_pubcid=${UUID}` }));
      expect(response.headers.get('X-SharedID-Status')).toBe('denied: p: error');
      expect(cookieNamed(response, '_pubcid')?.value).toBe('');
    }
  });

  it('gives modules the provider\'s decision as storage', async () => {
    let storage: unknown;
    const reader = defineModule({ name: 'reader', run: ({ storage: s }) => { storage = s; return undefined; } });
    await handler({ SID_MODULES: 'p,reader' }, { modules: [provider('p', fromCookie), reader] })(get('/_sid/v1', { Cookie: 'choice=no' }));
    expect(storage).toEqual({ allowed: false, reason: 'p: refused' });
  });
});

describe('consent restrictions (a module\'s restrict hook)', () => {
  type Restrictions = ReturnType<NonNullable<Parameters<typeof defineModule>[0]['restrict']>>;
  /** A consent module whose restrictions come from the request's `r` parameter (a JSON object). */
  const restricting = (name = 'r', seen: string[] = []): Parameters<typeof defineModule>[0] => defineModule({
    name,
    restrict: ({ url }) => {
      seen.push(url.pathname);
      const given = url.searchParams.get(name);
      return given === null ? undefined : JSON.parse(given) as Restrictions;
    },
    run: () => undefined
  });
  const vendor = defineModule({
    name: 'vendor', gvlid: 131, purposes: [1], run: () => ({ ortb2: { vendor: 1 } }),
    optOutCookies: () => [{ name: 'vendor_id', value: '', maxAgeSeconds: 0, httpOnly: true }]
  });
  const p7 = defineModule({ name: 'p7', purposes: [7], run: () => ({ ortb2: { p7: 1 } }) });
  const p4 = defineModule({ name: 'p4', purposes: [3, 4], run: () => ({ ortb2: { p4: 1 } }) });
  const plain = defineModule({ name: 'plain', run: ({ consent }) => ({ ortb2: { restricted: consent.restricted ?? null } }) });
  const h = handler({ SID_MODULES: 'r,vendor,p7,p4,plain' }, { modules: [restricting(), vendor, p7, p4, plain] });
  const v1 = async (restrictions: unknown, query = '', headers: Record<string, string> = {}): Promise<{ response: Response; payload: PayloadV1 }> => {
    const response = await h(get(`/_sid/v1?r=${encodeURIComponent(JSON.stringify(restrictions))}${query}`, headers));
    return { response, payload: await response.clone().json() as PayloadV1 };
  };
  const reasons = (payload: PayloadV1): Record<string, string | undefined> => Object.fromEntries(Object.entries(payload.ext.modules).map(([name, report]) => [name, report.reason]));

  it('skips vendor modules on vendors, wherever the visitor is and whatever the TC string, and deletes their cookies', async () => {
    const allowing = `&gdpr=1&gdpr_consent=${tcString([1], { vendors: [131], publisher: [1, 3, 4, 7] })}`;
    for (const query of ['', '&gdpr=0', allowing]) {
      const { response, payload } = await v1({ vendors: 'no vendors' }, query, { Cookie: 'vendor_id=abc' });
      expect(payload.ext.modules['vendor']).toEqual({ ms: 0, status: 'skipped', reason: 'r: no vendors' });
      expect(cookieNamed(response, 'vendor_id')?.attributes.get('max-age')).toBe('0');
      expect(payload.ortb2).toMatchObject({ p7: 1, p4: 1 });
    }
    // The storage decision is the consent signals', untouched.
    expect((await v1({ vendors: 'no vendors' })).response.headers.get('X-SharedID-Status')).toBeNull();
  });

  it('skips the modules declaring a restricted purpose; vendors comes first for a vendor module', async () => {
    expect(reasons((await v1({ purposes: { 7: 'no 7' } })).payload)).toMatchObject({ vendor: undefined, p7: 'r: no 7', p4: undefined });
    expect(reasons((await v1({ purposes: { 4: 'no 4', 1: 'no 1' } })).payload)).toMatchObject({ vendor: 'r: no 1', p7: undefined, p4: 'r: no 4' });
    expect(reasons((await v1({ vendors: 'no vendors', purposes: { 1: 'no 1' } })).payload)).toMatchObject({ vendor: 'r: no vendors' });
    // userData alone skips nothing: it's for precise data and forwarding.
    expect(reasons((await v1({ userData: 'no data' })).payload)).toMatchObject({ vendor: undefined, p7: undefined, p4: undefined });
  });

  it('gives modules the restrictions in their consent context, with the module\'s name before each reason', async () => {
    expect((await v1({ userData: 'no data', purposes: { 7: 'no 7' } })).payload.ortb2).toMatchObject({
      restricted: { userData: 'r: no data', purposes: { 7: 'r: no 7' } }
    });
    expect(((await (await h(get('/_sid/v1'))).json()) as PayloadV1).ortb2).toMatchObject({ restricted: null });
  });

  it('keeps the first module\'s reason for each use, in SID_MODULES order', async () => {
    const both = handler({ SID_MODULES: 'b,a,plain' }, { modules: [restricting('a'), restricting('b'), plain] });
    const a = encodeURIComponent(JSON.stringify({ userData: 'a data', purposes: { 1: 'a 1', 2: 'a 2' } }));
    const b = encodeURIComponent(JSON.stringify({ vendors: 'b vendors', purposes: { 2: 'b 2' } }));
    const payload = await (await both(get(`/_sid/v1?a=${a}&b=${b}`))).json() as PayloadV1;
    expect(payload.ortb2).toMatchObject({ restricted: { userData: 'a: a data', vendors: 'b: b vendors', purposes: { 1: 'a: a 1', 2: 'b: b 2' } } });
  });

  it('restricts userData and vendors when a hook throws or returns something else, without the error; a bad reason is an error', async () => {
    const thrower = defineModule({ name: 't', restrict: () => { throw new Error('secret request data'); }, run: () => undefined });
    const thrown = await (await handler({ SID_MODULES: 't,plain' }, { modules: [thrower, plain] })(get('/_sid/v1'))).json() as PayloadV1;
    expect(thrown.ortb2).toMatchObject({ restricted: { userData: 't: error', vendors: 't: error' } });
    for (const bad of [null, 7, 'x', { purposes: 7 }]) {
      expect((await v1(bad)).payload.ortb2).toMatchObject({ restricted: { userData: 'r: error', vendors: 'r: error' } });
    }
    expect((await v1({ userData: 'line\nbreak', purposes: { 7: 3, x: 'ignored' } })).payload.ortb2).toMatchObject({ restricted: { userData: 'r: error', purposes: { 7: 'r: error' } } });
    expect((await v1({})).payload.ortb2).toMatchObject({ restricted: { purposes: {} } });
  });

  it('runs on /sync and on opt-out, and only for modules in SID_MODULES', async () => {
    const seen: string[] = [];
    const reader = defineModule({ name: 'reader', routes: ['v1', 'sync'], run: ({ consent }) => { seen.push(consent.restricted?.userData ?? 'none'); return undefined; } });
    const on = handler({ SID_MODULES: 'r,reader', SID_SYNC_MODULES: 'reader' }, { modules: [restricting('r', seen), reader] });
    const r = encodeURIComponent(JSON.stringify({ userData: 'no data' }));
    await on(get(`/_sid/sync?r=${r}`));
    await on(get(`/_sid/v1?r=${r}`, { Cookie: '_pubcid_optout=1' }));
    expect(seen).toEqual(['/_sid/sync', 'r: no data', '/_sid/v1', 'r: no data']);
    seen.length = 0;
    await handler({ SID_MODULES: 'reader' }, { modules: [restricting('r', seen), reader] })(get(`/_sid/v1?r=${r}`));
    expect(seen).toEqual(['none']);
  });
});

describe('request limits', () => {
  /** A path and query of exactly `bytes` bytes on `route`. */
  const sized = (route: string, bytes: number): string => `${route}?x=${'a'.repeat(bytes - route.length - 3)}`;

  it('answers a /sync or /v1 URL over MAX_URL_BYTES with a 414, no cookies and no-store, before any module runs', async () => {
    let ran = false;
    const spy = defineModule({ name: 'spy', routes: ['v1', 'sync'], run: () => { ran = true; } });
    const h = handler({ SID_MODULES: 'spy' }, { modules: [spy] });
    for (const route of ['/_sid/sync', '/_sid/v1']) {
      const response = await h(get(sized(route, MAX_URL_BYTES + 1), { Cookie: `_pubcid=${UUID}` }));
      expect(response.status).toBe(414);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(await response.text()).toBe('');
      expect((await h(get(sized(route, MAX_URL_BYTES)))).status).toBe(200);
    }
    // Only the requests within the limit ran it.
    expect(ran).toBe(true);
    ran = false;
    await h(get(sized('/_sid/v1', MAX_URL_BYTES + 1)));
    expect(ran).toBe(false);
  });

  it('answers a /sync or /v1 Cookie header over MAX_COOKIE_BYTES with a 431, no cookies and no-store', async () => {
    const big = `_pubcid=${UUID}; pad=${'a'.repeat(MAX_COOKIE_BYTES)}`;
    for (const route of ['/_sid/sync', '/_sid/v1']) {
      const response = await handler()(get(route, { Cookie: big }));
      expect(response.status).toBe(431);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(await response.text()).not.toContain(UUID);
      const fits = `_pubcid=${UUID}; pad=${'a'.repeat(MAX_COOKIE_BYTES - UUID.length - 14)}`;
      expect(fits.length).toBe(MAX_COOKIE_BYTES);
      expect((await handler()(get(route, { Cookie: fits }))).status).toBe(200);
    }
  });

  it('never refuses opt-out or opt-in for size', async () => {
    const out = await handler()(get(sized('/_sid/optout', MAX_URL_BYTES + 1), { Cookie: `_pubcid=${UUID}; pad=${'a'.repeat(MAX_COOKIE_BYTES)}` }));
    expect(out.status).toBe(204);
    expect(cookieNamed(out, '_pubcid_optout')?.value).toBe('1');
    expect((await handler()(get(sized('/_sid/optin', MAX_URL_BYTES + 1)))).status).toBe(204);
  });

  it('keeps 404 for unknown routes and 405 for other methods, whatever the size', async () => {
    expect((await handler()(get(sized('/_sid/other', MAX_URL_BYTES + 1)))).status).toBe(404);
    const post = await handler()(new Request(`https://www.example.com${sized('/_sid/sync', MAX_URL_BYTES + 1)}`, { method: 'POST', body: 'x' }));
    expect(post.status).toBe(405);
  });
});

describe('rate limiting (the rateLimit option)', () => {
  it('asks the limiter about /sync and /v1 with the route, host and client IP, and answers a refusal with a 429', async () => {
    const asked: RateLimitRequest[] = [];
    let allow = true;
    const h = handler({}, { rateLimit: request => { asked.push(request); return allow; } });
    expect((await h(get('/_sid/sync'), { clientIp: '203.0.113.7' })).status).toBe(200);
    expect((await h(new Request('https://WWW.Example.com./_sid/v1'))).status).toBe(200);
    expect(asked).toEqual([
      { route: 'sync', host: 'www.example.com', clientIp: '203.0.113.7' },
      { route: 'v1', host: 'www.example.com', clientIp: undefined }
    ]);
    allow = false;
    for (const route of ['/_sid/sync', '/_sid/v1']) {
      const response = await h(get(route, { Cookie: `_pubcid=${UUID}` }), { clientIp: '203.0.113.7' });
      expect(response.status).toBe(429);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(await response.text()).toBe('Too many requests');
    }
  });

  it('never limits opt-out, opt-in, preflights, other methods or unknown routes', async () => {
    let asked = 0;
    const h = handler({}, { rateLimit: () => { asked++; return false; } });
    expect((await h(get('/_sid/optout'))).status).toBe(204);
    expect((await h(get('/_sid/optin'))).status).toBe(204);
    expect((await h(new Request('https://www.example.com/_sid/v1', { method: 'OPTIONS' }))).status).toBe(204);
    expect((await h(new Request('https://www.example.com/_sid/v1', { method: 'POST' }))).status).toBe(405);
    expect((await h(get('/_sid/other'))).status).toBe(404);
    expect(asked).toBe(0);
  });

  it('checks the request limits first, so an oversized request costs no limiter call', async () => {
    let asked = 0;
    const h = handler({}, { rateLimit: () => { asked++; return true; } });
    expect((await h(get(`/_sid/sync?x=${'a'.repeat(MAX_URL_BYTES)}`))).status).toBe(414);
    expect(asked).toBe(0);
  });

  it('lets the request through when the limiter throws or rejects', async () => {
    const throwing = handler({}, { rateLimit: () => { throw new Error('down'); } });
    expect((await throwing(get('/_sid/sync'))).status).toBe(200);
    const rejecting = handler({}, { rateLimit: () => Promise.reject(new Error('down')) });
    expect((await rejecting(get('/_sid/v1'))).status).toBe(200);
  });

  it('runs no module and sets no ID for a refused request', async () => {
    let ran = false;
    const spy = defineModule({ name: 'spy', routes: ['v1', 'sync'], run: () => { ran = true; } });
    const minted: string[] = [];
    const h = handler({ SID_MODULES: 'spy' }, { modules: [spy], rateLimit: () => false, mintId: () => { minted.push(MINTED); return MINTED; } });
    expect((await h(get('/_sid/v1'))).status).toBe(429);
    expect(ran).toBe(false);
    expect(minted).toEqual([]);
  });
});
