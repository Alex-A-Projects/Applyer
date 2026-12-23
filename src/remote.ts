/**
 * The phone console.
 *
 * A challenge belongs to the candidate. When one appears, the candidate needs
 * to see it and click it — but the browser is on the machine running the
 * assistant, which is often not the phone in their hand.
 *
 * So the page is served: a small web server on this machine shows the live
 * page, and a tap on the phone is delivered to that page as a real click. The
 * candidate does the challenge; the assistant only keeps the run going.
 *
 * The server listens on the local network and needs the random token in the
 * address, so only the phone that was sent the link can open it.
 */
import http from 'node:http';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import type { Page } from 'playwright';

import type { Logger } from './logger';

export interface PhoneConsoleOptions {
  /** The port to listen on. 0 disables the console. */
  port: number;
  logger: Logger;
}

export class PhoneConsole {
  private readonly token = randomBytes(12).toString('hex');
  private server: http.Server | null = null;
  private page: Page | null = null;
  private readonly logger: Logger;
  private readonly port: number;

  constructor(options: PhoneConsoleOptions) {
    this.logger = options.logger;
    this.port = options.port;
  }

  /** The address the candidate opens on their phone. */
  get url(): string {
    return `http://${lanAddress()}:${this.port}/?token=${this.token}`;
  }

  /**
   * Serve the given page.
   *
   * @param page the page with the challenge on it.
   */
  async open(page: Page): Promise<void> {
    if (this.port <= 0) return;
    this.page = page;

    this.server = http.createServer((request, response) => {
      void this.handle(request, response);
    });

    await new Promise<void>((resolve) => {
      this.server?.listen(this.port, '0.0.0.0', () => resolve());
    });
    this.logger.info(`The challenge is being served for the candidate at ${this.url}`);
  }

  /** Stop serving. The console lives only as long as the challenge does. */
  close(): void {
    this.server?.close();
    this.server = null;
    this.page = null;
  }

  private async handle(
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ): Promise<void> {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    if (url.searchParams.get('token') !== this.token) {
      response.writeHead(403).end('This console is not for you.');
      return;
    }

    if (url.pathname === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(this.html());
      return;
    }

    if (url.pathname === '/frame') {
      const picture = await this.frame();
      if (!picture) {
        response.writeHead(503).end('No frame');
        return;
      }
      response.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
      response.end(picture);
      return;
    }

    if (url.pathname === '/tap') {
      await this.tap(url.searchParams.get('x'), url.searchParams.get('y'));
      response.writeHead(204).end();
      return;
    }

    response.writeHead(404).end('Not found');
  }

  /** A screenshot of the page, as JPEG. */
  private async frame(): Promise<Buffer | null> {
    if (!this.page) return null;
    return this.page.screenshot({ type: 'jpeg', quality: 60 }).catch(() => null);
  }

  /** Deliver a tap on the phone to the page as a click. */
  private async tap(x: string | null, y: string | null): Promise<void> {
    if (!this.page) return;
    const width = this.page.viewportSize()?.width ?? 1600;
    const height = this.page.viewportSize()?.height ?? 1000;
    const px = Number(x ?? '0') * width;
    const py = Number(y ?? '0') * height;
    if (!Number.isFinite(px) || !Number.isFinite(py)) return;
    await this.page.mouse.click(px, py).catch(() => undefined);
    this.logger.info(`A tap from the phone was delivered at ${Math.round(px)},${Math.round(py)}`);
  }

  /** The page the candidate sees. */
  private html(): string {
    return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,user-scalable=no">
<title>Indeed challenge</title>
<style>
 body{margin:0;background:#111;font:16px -apple-system,sans-serif;color:#eee}
 header{padding:10px 14px;background:#1c1c1e;font-weight:600}
 #view{position:relative;width:100%}
 #shot{width:100%;display:block}
 #hint{padding:10px 14px;color:#bbb}
</style></head>
<body>
<header>Indeed challenge - tap to answer</header>
<div id="view"><img id="shot" src="/frame?token=${this.token}"></div>
<div id="hint">This is the live page. Tap where you would tap on a computer.</div>
<script>
 const shot = document.getElementById('shot');
 const view = document.getElementById('view');
 function refresh(){ shot.src = '/frame?token=${this.token}' + '&t=' + Date.now(); }
 setInterval(refresh, 900);
 refresh();
 function send(ev){
   ev.preventDefault();
   const rect = shot.getBoundingClientRect();
   const x = (ev.clientX - rect.left) / rect.width;
   const y = (ev.clientY - rect.top) / rect.height;
   fetch('/tap?token=${this.token}&x=' + x + '&y=' + y, { method: 'POST' });
   setTimeout(refresh, 400);
 }
 for (const name of ['click','touchend']) {
   view.addEventListener(name, send, { passive: false });
 }
 view.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
</script>
</body></html>`;
  }
}

/** The address of this machine on the local network. */
export function lanAddress(): string {
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address;
    }
  }
  return '127.0.0.1';
}
