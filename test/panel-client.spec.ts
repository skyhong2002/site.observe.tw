import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { decodePanel, PANEL_AGENT } from '../src/panel-wire.ts';
import { fetchContributorJob } from '../tools/contributor-fetch.ts';
import { requestPanel } from '../tools/panel-client.ts';

it.each(['before permit', 'after permit'])('ends a stalled panel request %s when the socket times out', async (stage) => {
  const path = await mkdtemp(join(tmpdir(), 'panel-'));
  const socketPath = join(path, 'panel.sock');
  const server = createServer();
  const permit = vi.fn(async () => new Date(Date.now() + 5000).toISOString());
  const job = { domain: 'xv50:a.tw', requestId: '42', requiresPermit: true, expiresAt: new Date(Date.now() + 45000).toISOString() };
  try {
    server.listen(socketPath);
    await once(server, 'listening');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const connected = once(server, 'connection');
    const result = expect(requestPanel(socketPath, job, permit)).rejects.toThrow('Missing panel response');
    const [peer] = await connected;
    await once(peer, 'data');
    if (stage === 'after permit') {
      peer.write('ready\n');
      await once(peer, 'data');
    }
    await vi.advanceTimersByTimeAsync(48_000);
    await result;
    expect(permit).toHaveBeenCalledTimes(stage === 'after permit' ? 1 : 0);
  } finally {
    vi.useRealTimers();
    server.close();
    await rm(path, { recursive: true, force: true });
  }
});

it.each(['xvfb:', 'xv01:', 'xv56:'])('journals one %s refusal without fallback', async (tag) => {
  const path = await mkdtemp(join(tmpdir(), 'panel-'));
  const socketPath = join(path, 'panel.sock');
  const retryAt = new Date(Date.now() + 60000).toISOString();
  const panel = { status: 403, summary: '', retryAt };
  const server = createServer((socket) => {
    socket.once('data', (domain) => {
      expect(domain.toString()).toBe((tag === 'xvfb:' ? '' : tag) + 'a.tw\n');
      socket.write('ready\n');
      socket.once('data', (deadline) => {
        expect(Date.parse(deadline.toString().trim())).toBeGreaterThan(Date.now());
        socket.end(JSON.stringify(panel) + '\n');
      });
    });
  });
  try {
    server.listen(socketPath);
    await once(server, 'listening');
    const job = { domain: tag + 'a.tw', requestId: '42', requiresPermit: true, expiresAt: new Date(Date.now() + 45000).toISOString() };
    const permit = vi.fn(async () => new Date(Date.now() + 5000).toISOString());
    const direct = vi.fn(async () => {
      throw Error('unexpected direct request');
    });
    const run = () => fetchContributorJob(job, path, direct, new Date(), () => requestPanel(socketPath, job, permit));
    await expect(fetchContributorJob(job, path, direct)).rejects.toThrow('transport');
    await expect(requestPanel(socketPath, { ...job, domain: 'a.tw' }, permit)).rejects.toThrow();
    const reply = await run();
    expect(decodePanel(reply, PANEL_AGENT + 'test')).toEqual(panel);
    expect(await run()).toEqual(reply);
    expect(() => decodePanel(reply, 'old-agent')).toThrow();
    await expect(requestPanel(socketPath, { ...job, requiresPermit: false }, permit)).rejects.toThrow();
    await expect(requestPanel(socketPath + '.unavailable', job, permit)).rejects.toThrow();
    expect(permit).toHaveBeenCalledTimes(1);
    expect(direct).not.toHaveBeenCalled();
  } finally {
    server.close();
    await rm(path, { recursive: true, force: true });
  }
});
