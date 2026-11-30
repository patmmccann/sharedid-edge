import {
  defineModule,
  preciseLocationDenial,
  type ConsentContext,
  type EdgeModule,
  type ModuleContext,
  type ModuleResult,
  type PlatformInfo,
  type PreciseLocationDenial
} from '@sharedid-edge/core';
import { formatIpv4, formatIpv6, parseIp, type ParsedIp } from './ip.js';

export { formatIpv4, formatIpv6, parseIp, type ParsedIp } from './ip.js';

/** Why the address is left out, or undefined to send it. */
export type OmissionReason = PreciseLocationDenial;

/**
 * Whether to leave the address out. A truncated address is worse than none (it looks like a real one but places the
 * user in the wrong network), so the module sends the full address or nothing. It's left out:
 *
 * - with Global Privacy Control, for a request subject to COPPA, or with a `us_privacy` string that opts out of sale;
 * - when there is a TC string without opt-in to Special Feature 1 (precise geolocation data), or GDPR applies and
 *   there is no TC string.
 *
 * These are core's `preciseLocationDenial` rules, shared with the `geo` module's precise fields.
 */
export function omissionReason(consent: ConsentContext): OmissionReason | undefined {
  return preciseLocationDenial(consent);
}

/** The OpenRTB `device` field for an address: `ip` for IPv4 (including IPv4-mapped IPv6), `ipv6` otherwise. */
export function deviceFields(ip: ParsedIp): { readonly ip: string } | { readonly ipv6: string } {
  return ip.version === 4 ? { ip: formatIpv4(ip.octets) } : { ipv6: formatIpv6(ip.hextets) };
}

/**
 * Whether an address is routable on the public internet: never a private, loopback, link-local, shared (CGNAT),
 * reserved or documentation one. IPv4 outside 0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.0.0/24,
 * 192.0.2/24, 192.88.99/24, 192.168/16, 198.18/15, 198.51.100/24, 203.0.113/24 and 224/3; IPv6 in 2000::/3 outside
 * 2001::/23, 2001:db8::/32, 2002::/16 and 3fff::/20. For modules that send the address to a vendor (`id5`,
 * `intentiq`), which would otherwise see the worker's own address.
 */
export function isRoutableIp(ip: ParsedIp): boolean {
  if (ip.version === 4) {
    const [a = 0, b = 0, c = 0] = ip.octets;
    return !(a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 0 && (c === 0 || c === 2))
      || (a === 192 && b === 88 && c === 99)
      || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19))
      || (a === 198 && b === 51 && c === 100)
      || (a === 203 && b === 0 && c === 113));
  }
  const [h0 = 0, h1 = 0] = ip.hextets;
  // Global unicast (2000::/3) only, without the documentation ranges, IETF protocol assignments (Teredo among them) and 6to4.
  if ((h0 & 0xe000) !== 0x2000) return false;
  if (h0 === 0x2001 && (h1 === 0x0db8 || h1 < 0x0200)) return false;
  if (h0 === 0x2002) return false;
  return !(h0 === 0x3fff && h1 < 0x1000);
}

/**
 * The platform's client address as `deviceFields` gives it, for a module that sends it to a vendor: undefined when
 * there's none, it isn't routable (`isRoutableIp`), or consent doesn't allow a full IP address (`omissionReason`).
 */
export function routableClientAddress(platform: Pick<PlatformInfo, 'clientIp'>, consent: ConsentContext): { readonly ip: string } | { readonly ipv6: string } | undefined {
  if (platform.clientIp === undefined || omissionReason(consent) !== undefined) return undefined;
  const ip = parseIp(platform.clientIp);
  return ip === undefined || !isRoutableIp(ip) ? undefined : deviceFields(ip);
}

function run({ platform, consent }: ModuleContext): ModuleResult | undefined {
  if (omissionReason(consent) !== undefined) return undefined;
  const ip = platform.clientIp === undefined ? undefined : parseIp(platform.clientIp);
  return ip === undefined ? undefined : { ortb2: { device: deviceFields(ip) } };
}

/**
 * The `ip` module: adds the connecting client's full IP address to the `/v1` payload's `ortb2.device`, so the page can
 * pass the user's real address to the auction instead of a proxy's or a server's, or nothing when consent signals rule
 * it out. It runs only when listed in `SID_MODULES`. The address is echoed back to the same browser; it isn't stored
 * or logged.
 */
export const ipModule: EdgeModule = defineModule({ name: 'ip', run });
