import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

const otherRole = /^\{"role":"(?:observation|user)",/;
const toolResult = /^\{"role":"toolResult",(?:"toolCallId":"[^"\\]*",)?"toolName":"([^"\\]+)",/;
const tools = ['schedule_activity', 'finish_activity', 'update_pursuit', 'set_activity'];

export function unrelatedHeader(prefix: string) {
  const tool = toolResult.exec(prefix)?.[1];
  return otherRole.test(prefix) || Boolean(tool && !tools.includes(tool));
}

// node:sqlite reads the entire TEXT column even for substr(message,1,256).
// Python 3.11+ exposes SQLite's incremental BLOB API for TEXT too. Read the
// content ID and prefix in the same WAL snapshot. Return only matching offsets
// into the caller's list, never message bytes or paths.
const inspect = String.raw`
import json, re, sqlite3, sys
from pathlib import Path
if not hasattr(sqlite3.Connection, 'blobopen'):
    sys.exit(1)
path, rows, other, result, tools = json.load(sys.stdin)
other, result = re.compile(other.encode()), re.compile(result.encode())
tools = {name.encode() for name in tools}
skip = []
with sqlite3.connect(Path(path).as_uri() + '?mode=ro', uri=True, timeout=0.1) as db:
    db.execute('BEGIN')
    for index, (rowid, key) in enumerate(rows):
        if db.execute('SELECT id FROM context_records WHERE rowid=?', (rowid,)).fetchone() != (key,):
            continue
        with db.blobopen('context_records', 'message', rowid, readonly=True) as blob:
            head = blob.read(256)
        tool = result.match(head)
        if other.match(head) or (tool and tool[1] not in tools):
            skip.append(index)
print(json.dumps(skip))
`;

export function inspectChronicleMedia(path: string | null, rows: [number, string][], ids: Set<string>) {
  if (process.platform !== 'linux' || !path || !rows.length) return;
  const python = process.env.QIUYUE_SQLITE_PYTHON ?? '/usr/bin/python3';
  if (!isAbsolute(python)) return;
  try {
    const file = statSync(path, { bigint: true });
    const result = spawnSync(python, ['-I', '-S', '-B', '-c', inspect], {
      input: JSON.stringify([path, rows, otherRole.source, toolResult.source, tools]),
      env: {}, stdio: ['pipe', 'pipe', 'ignore'], timeout: 3000, killSignal: 'SIGKILL',
      encoding: 'utf8', maxBuffer: 256 * 1024,
    });
    if (result.status !== 0 || result.error) return;
    const current = statSync(path, { bigint: true });
    if (file.dev !== current.dev || file.ino !== current.ino || file.birthtimeNs !== current.birthtimeNs) return;
    const skip: unknown = JSON.parse(result.stdout);
    if (!Array.isArray(skip) || !skip.every(index => Number.isInteger(index) && rows[index])) return;
    for (const index of skip) ids.add(rows[index]![1]);
  } catch { /* Optional acceleration. The original reader still handles every unclassified row. */ }
}
