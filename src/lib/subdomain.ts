/**
 * Every host has their own address: `serenity.example.co.ke` is Serenity's.
 *
 * This is the first thing that runs for a host's request, and the value it
 * produces decides whose listings, guests and money the rest of the request
 * may touch. So it parses strictly and returns null rather than guessing.
 */

/**
 * How the web app names the site a page is for, when it asks for the page's
 * data on the server.
 *
 * It calls this API at an internal address, and `fetch` in Node will not send
 * any other `Host` than that one: it drops the header without an error. So the
 * address the visitor opened comes in a header of our own, and wins over `Host`.
 *
 * Believing it gives nobody anything. A caller who can send it can send any
 * `Host` too, and naming a site only chooses which one is asked: what staff may
 * do there still comes from their membership of it.
 */
export const SITE_HEADER = "X-Site-Host";

/**
 * Subdomains that can never be a host's: ones we may need, and ones a guest
 * would take for us or for Safaricom. Anybody can open a site under a name they
 * choose, and `mpesa.` or `support.` would be a good place to ask for a PIN.
 */
export const RESERVED_SUBDOMAINS = new Set([
  "www",
  "api",
  "admin",
  "app",
  "static",
  "assets",
  "cdn",
  "mail",
  "email",
  "smtp",
  "platform",
  "hosts",
  "account",
  "accounts",
  "login",
  "signin",
  "sign-in",
  "secure",
  "security",
  "verify",
  "billing",
  "pay",
  "payment",
  "payments",
  "help",
  "support",
  "status",
  "blog",
  "docs",
  "brixa",
  "mpesa",
  "m-pesa",
  "safaricom",
]);

/** A host's subdomain: lowercase letters and digits, hyphens only inside. */
const SUBDOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * The addresses people sign in from, as a Better Auth origin pattern.
 *
 * Every host has their own subdomain, and so their own origin, which Better
 * Auth refuses unless told about it: trusting only BETTER_AUTH_URL would lock
 * out every host's guests. The protocol and port are the ones that URL uses,
 * so `http://` is not trusted where the site is served over TLS.
 *
 * A pattern rather than a list of the hosts on file: every name under the root
 * domain is ours, by the same wildcard DNS and certificate that make the
 * subdomains work at all.
 */
export function hostOriginPattern(baseUrl: string, rootDomain: string): string {
  const { protocol, port } = new URL(baseUrl);
  return `${protocol}//*.${rootDomain.trim().toLowerCase()}${port ? `:${port}` : ""}`;
}

/** The full address of a page on a host's site, to put in an email. */
export function siteUrl(subdomain: string, path: string, baseUrl: string, rootDomain: string): string {
  const url = new URL(path, baseUrl);
  url.hostname = `${subdomain}.${rootDomain.trim().toLowerCase()}`;
  return url.toString();
}

/**
 * The subdomain in a Host header, or null if there isn't a usable one.
 *
 * Null covers every case the caller must treat alike: the root domain, an
 * unknown domain, a reserved name, a nested subdomain, a malformed label.
 *
 * @param hostHeader the raw header, which may carry a port
 * @param rootDomain the domain hosts live under, e.g. `example.co.ke`
 */
export function subdomainFrom(
  hostHeader: string | undefined,
  rootDomain: string,
): string | null {
  if (!hostHeader)
    return null;

  // Strip the port. IPv6 literals arrive bracketed (`[::1]:9999`) and never
  // carry a subdomain, so they fall out as null below either way.
  const hostname = hostHeader.trim().toLowerCase().replace(/:\d+$/, "");
  const root = rootDomain.trim().toLowerCase();

  if (!hostname || !root || !hostname.endsWith(`.${root}`))
    return null;

  const label = hostname.slice(0, -(root.length + 1));

  // A nested subdomain is not a host. Treating `evil.serenity.example.co.ke`
  // as Serenity would let anyone who can create a DNS record there inherit
  // that host's cookies.
  if (!SUBDOMAIN_PATTERN.test(label) || RESERVED_SUBDOMAINS.has(label))
    return null;

  return label;
}

/**
 * Moves a link we are about to email onto the address the person is using.
 *
 * Better Auth builds its links on BETTER_AUTH_URL, the root domain, and a
 * session cookie belongs to one address. Opened there, "confirm your email"
 * would sign a guest in at an address with no homes on it, and leave them
 * signed out at the host's.
 *
 * `origin` is the request's own header, so it is believed only when it is one
 * of ours. Anything else gets the link unchanged: a link on a stranger's domain
 * would hand them the token inside it.
 */
export function linkAtCallersAddress(
  link: string,
  origin: string | null | undefined,
  baseUrl: string,
  rootDomain: string,
): string {
  if (!origin)
    return link;

  try {
    const from = new URL(origin);
    const base = new URL(baseUrl);
    const sameSite = from.protocol === base.protocol
      && from.port === base.port
      && subdomainFrom(from.host, rootDomain) !== null;

    if (!sameSite)
      return link;

    const moved = new URL(link);
    moved.host = from.host;
    return moved.toString();
  }
  catch {
    return link;
  }
}
