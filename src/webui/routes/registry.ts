import type { IncomingMessage, ServerResponse } from 'node:http';
import type { LifeSession } from '../life/access.js';

export type Access = 'operator' | 'life' | 'public';
type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
type Request = { url: URL; params: string[]; session?: LifeSession };
export type Handler = (input: Request & {
  origin?: string; port?: number; body: any; obsolete?: () => boolean;
}) => unknown | Promise<unknown>;
export type ResponseHandler = (input: Request & {
  request: IncomingMessage; response: ServerResponse;
}) => void | Promise<void>;

type Endpoint =
  | { kind: 'api'; handler: Handler; local?: boolean; startup?: boolean }
  | { kind: 'response'; handler: ResponseHandler }
  | { kind: 'media'; resolve: (session: LifeSession, path: string) => string };

export interface RouteDescription {
  method: Method;
  path: string;
  access: Access;
}

type Route = RouteDescription & Endpoint & { pattern: RegExp };

function routePattern(path: string) {
  const parts = path.split('/').map(part => {
    if (part === '*') return '.*';
    if (part.startsWith(':')) return '([^/]+)';
    return part.replaceAll('.', '\\.');
  });
  return new RegExp('^' + parts.join('/') + '$');
}

/** The first match determines both authorization and dispatch. Specific assets
 * and named paths must be registered before wildcards and parameters. */
export class Routes {
  private readonly entries: Route[] = [];

  on(method: Method, path: string, handler: Handler, options: {
    access?: 'operator' | 'life'; local?: boolean; startup?: boolean;
  } = {}) {
    const { access = 'operator', local, startup } = options;
    this.entries.push({ method, path, pattern: routePattern(path), kind: 'api', handler, access, local, startup });
  }

  /** Pages, streams and downloads write their own headers and body. */
  direct(method: Method, path: string, handler: ResponseHandler, access: Access = 'operator', pattern = routePattern(path)) {
    this.entries.push({ method, path, pattern, kind: 'response', handler, access });
  }

  /** A paired browser can request an opaque reference, never the underlying URL. */
  lifeMedia(path: string, pattern: RegExp, resolve: (session: LifeSession, path: string) => string) {
    this.entries.push({ method: 'GET', path, pattern, kind: 'media', resolve, access: 'life' });
  }

  match(method: string | undefined, pathname: string) {
    for (const route of this.entries) {
      if (route.method !== method) continue;
      const match = route.pattern.exec(pathname);
      if (match) return { route, params: match.slice(1) };
    }
  }

  list(): RouteDescription[] {
    return this.entries.map(({ method, path, access }) => ({ method, path, access }));
  }
}
