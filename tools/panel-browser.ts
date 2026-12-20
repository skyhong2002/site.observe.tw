// Only this container has access to the profile. No node key or TCP listener.
import { rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright-core';
import { runPanel } from './xvfb-panel.ts';

const path = '/ipc/panel.sock';
rmSync(path, { force: true });
let busy = false;
createServer(async (socket) => {
  socket.on('error', () => socket.destroy());
  if (busy) return socket.destroy();
  busy = true;
  // Restart the whole browser container if Chrome hangs, including its children.
  const timer = setTimeout(() => process.exit(1), 55_000);
  const lines = createInterface({ input: socket });
  const input = lines[Symbol.asyncIterator]();
  try {
    const domain = (await input.next()).value;
    if (!domain) throw Error('Missing panel domain');
    const result = await runPanel(
      domain,
      async () => {
        if (socket.destroyed) throw Error('Agent disconnected');
        socket.write('ready\n');
        const next = await input.next();
        if (next.done) throw Error('Missing panel permit');
        return next.value;
      },
      chromium.executablePath(),
    );
    socket.end(JSON.stringify(result) + '\n');
  } catch {
    socket.destroy();
  } finally {
    lines.close();
    clearTimeout(timer);
    busy = false;
  }
}).listen(path);
