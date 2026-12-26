import { createConnection, type Socket } from 'node:net';
import { controlEndpoint, sameConfigPath } from './platform-io.js';

export interface ControlProfile { configPath: string; database: string }
export class ControlProfileError extends Error {
  constructor() { super('Control endpoint belongs to another or unverified configuration. / 控制地址归属不符或无法确认。'); }
}

/** Check ownership on this connection before sending the command or subscription.
 * A separate status probe could race a different daemon reusing the socket. */
export function connectControl(
  path: string,
  profile: ControlProfile | undefined,
  ready: (socket: Socket) => void,
) {
  const socket = createConnection(controlEndpoint(path));
  socket.setEncoding('utf8');
  if (!profile) return socket.once('connect', () => ready(socket));

  let input = '';
  const refuse = () => socket.destroy(new ControlProfileError());
  const identify = (chunk: string) => {
    input += chunk;
    if (input.length > 64_000) return refuse();
    if (!input.includes('\n')) return;
    try {
      const { owner } = JSON.parse(input);
      if (!owner || typeof owner.configPath !== 'string' || !owner.configPath.trim()
        || !sameConfigPath(profile.configPath, owner.configPath)
        || typeof owner.database !== 'string' || !owner.database.trim() || !sameConfigPath(profile.database, owner.database)) {
        return refuse();
      }
    } catch { return refuse(); }
    socket.off('data', identify);
    socket.off('end', refuse);
    ready(socket);
  };
  socket.once('end', refuse);
  socket.on('data', identify);
  socket.once('connect', () => socket.write('{"args":["status"],"identify":true}\n'));
  return socket;
}
