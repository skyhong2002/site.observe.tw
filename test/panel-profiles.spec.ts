import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PanelReply } from '../src/panel-wire.ts';
import { withPanelProfile } from '../tools/xvfb-panel.ts';

const ok = {
  status: 200,
  retryAt: null,
  summary:
    'a.tw Visits Over Time All Traffic Nov 2026 Bounce Rate 54% Pages per Visit 3.25 Monthly Visits 3.2B Avg. Visit Duration 00:03:04',
};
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
  await withPanelProfile(dir, false, 'a.tw', read);
  await prepare('profile');
  await prepare('profile-b');
  await withPanelProfile(dir, true, 'a.tw', read);
  expect(await readFile(join(dir, 'profile', '.last-panel-profile'), 'utf8')).toBe('profile-b');
  await withPanelProfile(dir, true, 'a.tw', read);
  await withPanelProfile(dir, true, 'a.tw', read);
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
    { ...ok, summary: ok.summary.replace('3.2B', 'N/A').replace('00:03:04', '00:00:00') },
    { ...ok, summary: ok.summary.replace('a.tw', 'b.tw') },
  ]) {
    read.mockResolvedValueOnce(failure);
    await expect(withPanelProfile(dir, true, 'a.tw', read)).resolves.toBe(failure);
  }
  await expect(
    withPanelProfile(dir, true, 'a.tw', async () => {
      throw Error('denied');
    }),
  ).rejects.toThrow('denied');
  await withPanelProfile(dir, true, 'a.tw', read);
  expect(read.mock.calls).toEqual(Array(7).fill([join(dir, 'profile-b')]));
});
it('rejects missing and aliased profiles before starting a browser', async () => {
  await prepare('profile');
  const read = vi.fn(async () => ok);
  await expect(withPanelProfile(dir, true, 'a.tw', read)).rejects.toThrow();
  await symlink(join(dir, 'profile'), join(dir, 'profile-b'));
  await expect(withPanelProfile(dir, true, 'a.tw', read)).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});

it('keeps the response when the marker cannot be committed after the call', async () => {
  await prepare('profile');
  await prepare('profile-b');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(
      withPanelProfile(dir, true, 'a.tw', async () => {
        await rm(join(dir, 'profile'), { recursive: true });
        return ok;
      }),
    ).resolves.toBe(ok);
    expect(log).toHaveBeenCalledOnce();
  } finally {
    log.mockRestore();
  }
});
