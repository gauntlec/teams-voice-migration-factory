/**
 * Where security keys work (docs/SECURITY.md, "Security keys and recovery codes", "Which address a key belongs to").
 *
 * WebAuthn ties every key to a relying-party id: a host name the browser checks against the page's own address. A key registered
 * for `voice.contoso.test` can only ever be used on a page at `voice.contoso.test` (or a name under it). The browser enforces that,
 * not us, so the choice has to be made when the key is registered and kept with it:
 *
 * - A key is registered only at the installation's web address (Administration > Web address; WEB_ORIGIN until one is saved), and
 *   its relying-party id is that address's host name, or WEBAUTHN_RP_ID when that is set to a parent of it.
 * - The id and the exact address are stored with the key. Changing the web address later does not change them: the key keeps working
 *   at the address it was registered at for as long as the installation still answers there, and also at the new web address if that
 *   is the same name or under the stored id.
 * - Nothing else is accepted: not another address the installation happens to answer on, and not the Voxshift Hub's relay address
 *   (`<name>.hub.voxshift.io`), which is a different site as far as the browser is concerned. People use their code there.
 * - Plain http works only for `localhost` (browsers allow security keys on secure pages only), and an IP address can never be an id.
 *
 * Pure functions, no database: unit-tested in key-address.test.ts.
 */

export interface KeyAddress {
  /** The relying-party id: a host name. */
  rpId: string;
  /** The page address, `scheme://host[:port]`. */
  origin: string;
}

export type AddressCheck = ({ ok: true } & KeyAddress) | { ok: false; reason: string };

function parse(address: string): URL | null {
  try {
    return new URL(address);
  } catch {
    return null;
  }
}

const isIp = (host: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':') || host.startsWith('[');

/** `host` is `id` or a name under it. */
export const hostFitsRpId = (host: string, rpId: string) => host === rpId || host.endsWith(`.${rpId}`);

/** The address normalised to `scheme://host[:port]`, or null if it is not one. */
export function originOf(address: string | undefined | null): string | null {
  if (!address) return null;
  const u = parse(address);
  if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:')) return null;
  return u.origin;
}

/**
 * The address and relying-party id a new key is registered with, given the installation's web address and the WEBAUTHN_RP_ID
 * setting. `ok: false` with a reason a person can act on when keys cannot be used at that address at all.
 */
export function registrationAddress(webAddress: string, rpIdSetting: string): AddressCheck {
  const u = parse(webAddress);
  if (!u) return { ok: false, reason: 'The web address of this installation is not a valid address.' };
  const host = u.hostname.toLowerCase();
  if (isIp(host)) {
    return { ok: false, reason: 'Security keys need the installation to be reached by a name, not an IP address. Ask an administrator to set a web address with a name (Administration > Platform settings).' };
  }
  const secure = u.protocol === 'https:' || (u.protocol === 'http:' && (host === 'localhost' || host.endsWith('.localhost')));
  if (!secure) {
    return { ok: false, reason: 'Security keys need the installation to be reached over https. Ask an administrator to set an https web address (Administration > Platform settings).' };
  }
  const setting = (rpIdSetting ?? '').trim().toLowerCase().replace(/\.$/, '');
  const rpId = setting && !isIp(setting) && setting.includes('.') && hostFitsRpId(host, setting) ? setting : host;
  return { ok: true, rpId, origin: u.origin };
}

/**
 * May a key registered at `key` be used from a page at `browserOrigin`? Only at the exact address it was registered at, or at the
 * installation's current web address when that address's host fits the key's id. Never by a name match alone: another installation
 * reached under the same parent name (the hub relay, for example) must not be able to ask for this installation's keys.
 */
export function keyUsableFrom(key: KeyAddress, browserOrigin: string, webAddress: string): boolean {
  const browser = originOf(browserOrigin);
  if (!browser) return false;
  if (browser === key.origin) return true;
  const current = originOf(webAddress);
  if (!current || browser !== current) return false;
  const host = new URL(current).hostname.toLowerCase();
  return hostFitsRpId(host, key.rpId) && registrationAddress(current, '').ok;
}
