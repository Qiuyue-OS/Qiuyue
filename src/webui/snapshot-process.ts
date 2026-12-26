import { fork, type ChildProcess } from 'node:child_process';
import type { SnapshotReply, SnapshotRequest } from './snapshot-worker.js';

/** One offline operation at a time. Keep the interpreter warm between list, preview and confirm.
 * Never repeat a request if the process exits without confirming the outcome. */
export class SnapshotProcess {
  private child?: ChildProcess;
  private idle?: NodeJS.Timeout;
  private pending?: { resolve: (reply: SnapshotReply) => void; reject: (error: Error) => void };
  private closed = false;

  constructor(private readonly configPath: string) {}

  private open() {
    const dev = import.meta.url.endsWith('.ts');
    const entry = new URL(dev ? './snapshot-worker.ts' : './snapshot-worker.js', import.meta.url);
    // No shell, management token, model credentials, proxy credentials or inherited Node flags.
    const env: NodeJS.ProcessEnv = {};
    for (const key of ['SystemRoot', 'WINDIR', 'TMP', 'TEMP', 'TMPDIR', 'LANG']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const child = fork(entry, [this.configPath], {
      env, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      execArgv: dev ? ['--import', import.meta.resolve('tsx')] : [],
    });
    const interrupted = () => {
      if (this.child !== child) return;
      this.child = undefined;
      this.pending?.reject(new Error('Offline snapshot process interrupted. Verify state before retrying.'));
      this.pending = undefined;
      if (child.connected) child.disconnect();
    };
    child.once('error', interrupted);
    child.once('exit', interrupted);
    child.once('disconnect', interrupted);
    child.on('message', (reply: SnapshotReply) => {
      if (this.child !== child) return;
      this.pending?.resolve(reply);
      this.pending = undefined;
      if (this.closed) this.close();
      else this.idle = setTimeout(() => this.disconnect(), 30_000).unref();
    });
    return child;
  }

  async run(request: SnapshotRequest): Promise<SnapshotReply> {
    if (this.closed || this.pending) throw new Error('Offline snapshot process unavailable.');
    clearTimeout(this.idle);
    const child = this.child ??= this.open();
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      child.send(request);
    });
  }

  private disconnect() {
    clearTimeout(this.idle);
    if (this.child?.connected) this.child.disconnect();
    this.child = undefined;
  }

  close() {
    this.closed = true;
    if (!this.pending) this.disconnect();
  }
}
