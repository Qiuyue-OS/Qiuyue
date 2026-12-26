// Observe the real viewer without stopping it or keeping its control socket alive.
// An unsolicited exit(0) cannot produce this acknowledgement.
process.once('SIGINT', () => {
  process.once('beforeExit', () => process.stderr.write('follow: drained after SIGINT\n'));
});
