import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';

export function isFamilyTimeoutOption(arg: string) {
  return /^--network-family-autoselection-attempt-timeout(?:=|$)/.test(arg.replaceAll('_', '-'));
}

// With no IPv6 route, two IPv4 attempts can both expire at Node's 250 ms
// default before the first SYN retransmission (~1 s). Allow a further 500 ms
// for the round trip. A silently dropped first address now costs up to 1.5 s
// per new connection before fallback, 1.25 s more than before.
if (!process.execArgv.some(isFamilyTimeoutOption) && !process.env.NODE_OPTIONS?.split(/[\s"]+/).some(isFamilyTimeoutOption)) {
  setDefaultAutoSelectFamilyAttemptTimeout(1500);
}
