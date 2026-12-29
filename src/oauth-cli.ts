import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { OpenAILogins } from './oauth-openai.js';

function openBrowser(url: string) {
  const [command, ...args] = process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler']
    : process.platform === 'darwin' ? ['open'] : ['xdg-open'];
  const opener = spawn(command!, [...args, url], { detached: true, stdio: 'ignore' });
  opener.on('error', () => { /* The printed URL is always available. */ });
  opener.unref();
}

export async function loginOpenAI(file: string, port: number, browser: boolean, print: (text: string) => void) {
  const logins = new OpenAILogins();
  const start = await logins.start(file, port, '/auth/callback');
  const expected = new URL(start.redirectUri);
  const state = new URL(start.authUrl).searchParams.get('state');
  let resolveLogin!: () => void;
  let rejectLogin!: (error: unknown) => void;
  const result = new Promise<void>((resolve, reject) => { resolveLogin = resolve; rejectLogin = reject; });
  let exchanging = false;
  const complete = async (input: string) => {
    if (exchanging || !URL.canParse(input)) return false;
    const url = new URL(input);
    if (url.origin + url.pathname !== start.redirectUri || url.searchParams.get('state') !== state) return false;
    exchanging = true;
    try {
      await logins.complete(file, input, start.sessionId);
      setImmediate(resolveLogin);
      return true;
    } catch (error) { setImmediate(rejectLogin, error); return false; }
  };
  const server = createServer(async (req, res) => {
    const valid = req.method === 'GET' && req.headers.host === expected.host && req.url?.startsWith(expected.pathname + '?');
    const ok = valid && await complete(expected.origin + req.url);
    res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', Connection: 'close' });
    res.end(ok ? 'Signed in to ChatGPT. You may close this page.' : 'Invalid ChatGPT callback.');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', error => {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') return reject(error);
      print(`EADDRINUSE: port ${port} is in use. Choose another --port or paste the final redirect URL below.`);
      resolve();
    });
    server.listen(port, '127.0.0.1', resolve);
  });
  const lines = createInterface({ input: process.stdin, terminal: false });
  lines.on('line', line => {
    void complete(line.trim()).then(ok => { if (!ok && !exchanging) print('Paste the full matching redirect URL.'); });
  });
  const timer = setTimeout(() => rejectLogin(new Error('ChatGPT login timed out.')), 600_000);
  try {
    print(`Open this URL to sign in with ChatGPT:\n${start.authUrl}\nWaiting for the callback, or paste the final redirect URL here.`);
    if (browser && server.listening) openBrowser(start.authUrl);
    await result;
  } finally {
    clearTimeout(timer);
    lines.close();
    if (server.listening) { server.close(); server.closeAllConnections(); }
  }
}
