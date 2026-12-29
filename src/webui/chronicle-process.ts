import { fork, type ChildProcess } from 'node:child_process';
import type { ChronicleConfig, ChronicleDay, ChronicleOptions, ChronicleReport } from './reader.js';

export type ChronicleRead = { limit: number } | { options: ChronicleOptions; preview: boolean };
export type ChronicleJob = { config: ChronicleConfig; read: ChronicleRead };
type Result = ChronicleReport | ChronicleDay[];
export type ChronicleReply = { data: Result } | { error: string };

/** One lazy read-only process per open profile. Serialize historical jobs so a
 * day and its picker share archive classifications without competing for disk. */
export class ChronicleProcess {
  private child?: ChildProcess;
  private pending?: (reply: ChronicleReply) => void;
  private queue = Promise.resolve();
  private outstanding = 0;
  private closed = false;

  constructor(private readonly database: string, private readonly config: () => ChronicleConfig) {}

  get available() { return !!this.child && !this.outstanding; }

  private open() {
    const dev = import.meta.url.endsWith('.ts');
    const entry = new URL(dev ? './chronicle-worker.ts' : './chronicle-worker.js', import.meta.url);
    const env: NodeJS.ProcessEnv = {};
    for (const name of ['SystemRoot', 'WINDIR', 'TMP', 'TEMP', 'TMPDIR', 'LANG', 'QIUYUE_SQLITE_PYTHON']) {
      if (process.env[name]) env[name] = process.env[name];
    }
    const child = fork(entry, [this.database], {
      env, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      execArgv: dev ? ['--import', import.meta.resolve('tsx')] : [],
    });
    const finish = (reply: ChronicleReply) => {
      if (this.child !== child) return;
      this.pending?.(reply);
      this.pending = undefined;
    };
    const interrupted = () => {
      if (this.child !== child) return;
      finish({ error: 'Chronicle reader interrupted.' });
      this.child = undefined;
    };
    child.on('message', finish);
    child.once('error', interrupted);
    child.once('exit', interrupted);
    child.once('disconnect', interrupted);
    return child;
  }

  async run(read: ChronicleRead, obsolete: () => boolean): Promise<Result> {
    if (this.outstanding >= 16) throw new Error('Chronicle reader busy.');
    this.outstanding++;
    const work = this.queue.then(async () => {
      if (this.closed || obsolete()) throw new Error('Chronicle request cancelled.');
      const child = this.child ??= this.open();
      const job: ChronicleJob = { config: this.config(), read };
      const reply = await new Promise<ChronicleReply>(resolve => {
        this.pending = resolve;
        child.send(job);
      });
      if ('error' in reply) throw new Error(reply.error);
      return reply.data;
    });
    this.queue = work.then(() => {}, () => {});
    try { return await work; } finally { this.outstanding--; }
  }

  close() {
    this.closed = true;
    this.child?.kill();
  }
}
