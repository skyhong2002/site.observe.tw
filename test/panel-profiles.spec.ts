import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PanelReply } from '../src/panel-wire.ts';
import { withPanelProfile } from '../tools/xvfb-panel.ts';

const ok = { status: 200, retryAt: null, summary: 'Monthly Visits\n3.2B\nAvg. Visit Duration\n00:03:04' };
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'xvfb-pair-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});
async function prepare(profile: string) {
  await mkdir(join(dir, profile, 'Default'), { recursive: true });
  await writeFile(join(dir, profile, 'Default', 'Preferences'), '{}');
}

it('keeps single-profile installs unchanged and persists alternating successful panels across calls', async () => {
  const read = vi.fn(async (_path: string): Promise<PanelReply> => ok);
  await withPanelProfile(dir, false, read);
  await prepare('profile');
  await prepare('profile-b');
  await withPanelProfile(dir, true, read);
  expect(await readFile(join(dir, 'profile', '.last-panel-profile'), 'utf8')).toBe('profile-b');
  await withPanelProfile(dir, true, read);
  await withPanelProfile(dir, true, read);
  expect(read.mock.calls.map(([p]) => p)).toEqual(['profile', 'profile-b', 'profile', 'profile-b'].map((p) => join(dir, p)));
});

it('neither retries nor switches a refused, limited or failed panel', async () => {
  await prepare('profile');
  await prepare('profile-b');
  const read = vi.fn(async (_path: string): Promise<PanelReply> => ok);
  for (const failure of [
    { ...ok, status: 403 },
    { ...ok, status: 429 },
    { ...ok, retryAt: '2026-12-01T10:00:00Z' },
    { ...ok, summary: 'Weekly limit reached' },
  ]) {
    read.mockResolvedValueOnce(failure);
    await expect(withPanelProfile(dir, true, read)).resolves.toBe(failure);
  }
  await expect(
    withPanelProfile(dir, true, async () => {
      throw Error('denied');
    }),
  ).rejects.toThrow('denied');
  await withPanelProfile(dir, true, read);
  expect(read.mock.calls).toEqual(Array(5).fill([join(dir, 'profile-b')]));
});
it('rejects missing and aliased profiles before starting a browser', async () => {
  await prepare('profile');
  const read = vi.fn(async () => ok);
  await expect(withPanelProfile(dir, true, read)).rejects.toThrow();
  await symlink(join(dir, 'profile'), join(dir, 'profile-b'));
  await expect(withPanelProfile(dir, true, read)).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});

it('keeps the response when the marker cannot be committed after the call', async () => {
  await prepare('profile');
  await prepare('profile-b');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(
      withPanelProfile(dir, true, async () => {
        await rm(join(dir, 'profile'), { recursive: true });
        return ok;
      }),
    ).resolves.toBe(ok);
    expect(log).toHaveBeenCalledOnce();
  } finally {
    log.mockRestore();
  }
});
