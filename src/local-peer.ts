import { readFileSync } from 'node:fs';
import { endianness } from 'node:os';

/** A container sees the host's connections to a published port as coming from its network gateway.
 * docker-compose.yml and website/install.sh set this to `1` beside a publish on the host's 127.0.0.1.
 * Published on any other address, other machines can arrive from the gateway too. */
export const PUBLISHED_ON_LOOPBACK = 'QIUYUE_PUBLISHED_ON_LOOPBACK';

/** The gateway of the IPv4 default route with the lowest metric in `/proc/net/route`. */
export function defaultGateway(routes: string) {
  let found: string | undefined, lowest = Infinity;
  for (const line of routes.split('\n')) {
    const [, destination, gateway, flags, , , metric, mask] = line.split(/\s+/);
    // Flags 1 and 2: the route is up and goes through a gateway.
    if (destination !== '00000000' || mask !== '00000000' || (parseInt(flags!, 16) & 3) !== 3
      || !/^[\dA-F]{8}$/.test(gateway!) || Number(metric) >= lowest) continue;
    const bytes = Buffer.from(gateway!, 'hex');
    // The kernel prints the address as a number in the host's byte order.
    if (endianness() === 'LE') bytes.reverse();
    found = bytes.join('.');
    lowest = Number(metric);
  }
  return found;
}

/** Whether `peer` is the host, reaching a port it publishes on its loopback address only.
 * The callers accept loopback peers themselves and keep their other requirements. */
export function isPublishedLoopbackPeer(peer: string | undefined) {
  if (process.env[PUBLISHED_ON_LOOPBACK] !== '1' || !peer) return false;
  try { return peer.replace(/^::ffff:/, '') === defaultGateway(readFileSync('/proc/net/route', 'utf8')); }
  catch { return false; }
}
