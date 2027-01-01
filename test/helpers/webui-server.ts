import type { Server } from 'node:http';
import type { TestContext } from 'node:test';
import { WebUi, type WebUiOptions } from '../../src/webui/server.js';
import { deferCleanup } from './cleanup.js';

// Closing a client socket does not finish an async handler. A cancelled page
// read can still hold the profile's SQLite guard until handle() settles.
export class TestWebUi extends WebUi {
  private readonly pending = new Set<ReturnType<WebUi['handle']>>();

  override async handle(...args: Parameters<WebUi['handle']>) {
    const request = super.handle(...args);
    this.pending.add(request);
    try { return await request; }
    finally { this.pending.delete(request); }
  }

  async closeServer(server: Server) {
    const closed = server[Symbol.asyncDispose]();
    server.closeAllConnections();
    try {
      await closed;
      // listen() handles request errors. Wait for both success and failure paths.
      await Promise.allSettled(this.pending);
    } finally {
      await this.closeAsync();
    }
  }
}

export async function startTestWebUi(t: TestContext, configPath: string, token: string, options?: WebUiOptions) {
  const app = new TestWebUi(configPath, token, WebUi.paths(configPath), options);
  const server = await app.listen('127.0.0.1', 0);
  deferCleanup(t, () => app.closeServer(server));
  return { app, server };
}
