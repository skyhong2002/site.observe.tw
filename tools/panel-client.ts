import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { encodePanel, PANEL_JOB } from '../src/panel-wire.ts';
import type { FetchJob, FetchReply } from './contributor-fetch.ts';

export async function requestPanel(path: string, job: FetchJob, permit: () => Promise<string>): Promise<FetchReply> {
  const expires = Date.parse(job.expiresAt ?? '');
  if (!job.domain.startsWith(PANEL_JOB) || !job.requiresPermit || !(expires > Date.now()))
    throw Error('Panel requires a live distributed job');
  const socket = createConnection(path);
  const lines = createInterface({ input: socket });
  const timer = setTimeout(() => socket.destroy(), 48_000);
  let fetchedAt: string | undefined;
  try {
    socket.write(job.domain.slice(PANEL_JOB.length) + '\n');
    for await (const line of lines) {
      if (!fetchedAt) {
        if (line !== 'ready' || Date.now() >= expires) break;
        const deadline = Math.min(expires, Date.parse(await permit()));
        if (!(Date.now() < deadline)) break;
        fetchedAt = new Date().toISOString();
        socket.write(new Date(deadline).toISOString() + '\n');
      } else {
        return { domain: job.domain, requestId: job.requestId, fetchedAt, ...encodePanel(JSON.parse(line)) };
      }
    }
    throw Error('Missing panel response');
  } finally {
    clearTimeout(timer);
    lines.close();
    socket.destroy();
  }
}
