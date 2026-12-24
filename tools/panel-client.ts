import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { encodePanel, parsePanelJob } from '../src/panel-wire.ts';
import type { FetchJob, FetchReply } from './contributor-fetch.ts';

export async function requestPanel(path: string, job: FetchJob, permit: () => Promise<string>): Promise<FetchReply> {
  const expires = Date.parse(job.expiresAt ?? '');
  const tagged = parsePanelJob(job.domain);
  if (!tagged || !job.requiresPermit || !(expires > Date.now())) throw Error('Panel requires a live distributed job');
  const socket = createConnection(path);
  const lines = createInterface({ input: socket });
  // Local destroy() can close the socket without emitting 'end'. Wake the
  // readline iterator so the agent can report failure and resume heartbeats.
  socket.once('close', () => lines.close());
  const timer = setTimeout(() => socket.destroy(), 48_000);
  let fetchedAt: string | undefined;
  try {
    socket.write((tagged.profile ? job.domain : tagged.domain) + '\n');
    for await (const line of lines) {
      if (!fetchedAt) {
        if (socket.destroyed || line !== 'ready' || Date.now() >= expires) break;
        const deadline = Math.min(expires, Date.parse(await permit()));
        if (socket.destroyed || !(Date.now() < deadline)) break;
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
