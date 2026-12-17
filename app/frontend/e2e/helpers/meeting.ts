import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Page } from '../fixtures';

type Response = { status: number; body: string; contentType: string; headers?: Record<string, string> };
type Pending = { resolve: (value: Response) => void; reject: (error: Error) => void };
type Profile = {
  intro?: boolean;
  configured?: boolean;
  real?: boolean;
  legacy?: boolean;
  pristine?: boolean;
  tts?: boolean;
  delayedReply?: boolean;
  searchQuery?: string;
};

const backend = resolve(process.cwd(), '../backend');
const python = join(backend, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const routes = /^\/api\/(?:onboarding|state|chat|checkpoints|memories|life|meeting)(?:\/|$)/;

// A stream of chat responses, heartbeats and receipts must share the same
// coordinator. A new Python process for each POST loses the active lease.
export class IsolatedMeeting {
  private readonly directory = mkdtempSync(join(tmpdir(), 'momo-first-meeting-'));
  private readonly process = spawn(python, [join(backend, 'tests/helpers/onboarding_request.py')], {
    env: { ...process.env, MOMO_DATA_DIR: this.directory, PYTHONIOENCODING: 'utf-8', MOMO_ONBOARDING_BRIDGE: '1' },
  });
  private readonly pending: Pending[] = [];
  private readonly closed: Promise<void>;
  private failure?: Error;

  constructor() {
    const worker = this.process;
    // Never copy private provider configuration or response text into errors.
    worker.stderr.resume();
    const fail = (error: Error) => {
      this.failure ??= error;
      for (const request of this.pending.splice(0)) request.reject(this.failure);
    };
    worker.on('error', fail);
    worker.stdin.on('error', fail);
    this.closed = new Promise(resolve => worker.once('close', code => {
      fail(new Error('Meeting test process exited with code ' + code));
      resolve();
    }));
    createInterface({ input: worker.stdout }).on('line', line => {
      const request = this.pending.shift();
      if (!request) return;
      try { request.resolve(JSON.parse(line)); }
      catch { request.reject(new Error('Invalid test bridge response')); }
    });
  }

  call(path: string, method = 'GET', body?: unknown, profile: Profile = {}): Promise<Response> {
    if (this.failure) return Promise.reject(this.failure);
    const line = JSON.stringify({ directory: this.directory, path, method, body, ...profile });
    return new Promise((resolve, reject) => {
      this.pending.push({resolve, reject});
      this.process.stdin.write(line + '\n');
    });
  }

  async attach(page: Page, options: Profile = {}) {
    await page.route('**/api/**', async route => {
      const req = route.request();
      const { pathname, search } = new URL(req.url());
      if (pathname === '/api/probe/llm' && !options.real) return route.fulfill({json: {ok: true, detail: '1ms'}});
      // The phone event stream is long lived. Only the web server handles it.
      const intro = options.intro && pathname.startsWith('/api/intro');
      if (!intro && !routes.test(pathname)) return route.continue();
      const result = await this.call(pathname + search, req.method(), req.postData() ? req.postDataJSON() : undefined, options);
      if (pathname === '/api/chat' && options.delayedReply) await new Promise(r => setTimeout(r, 1800));
      if (!page.isClosed()) await route.fulfill(result);
    });
  }

  async close(page: Page) {
    // Stop page timers before detaching routes so delayed writes cannot leak.
    try {
      await page.close();
    } finally {
      if (!this.process.stdin.destroyed) this.process.stdin.end();
      await this.closed;
      rmSync(this.directory, { recursive: true, force: true });
    }
  }
}
