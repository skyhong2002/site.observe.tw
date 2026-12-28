import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('detects stale revisions and a modified worker even when its marker matches the web archive', () => {
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const dirs = ['web', 'worker'].map((name) => mkdtempSync(join(tmpdir(), name + '-')));
  const check = () => spawnSync(process.execPath, ['tools/check-release.ts', revision, ...dirs], { encoding: 'utf8' });
  try {
    const archive = execFileSync(
      'git',
      ['archive', revision, 'src', 'assets', 'tools/xvfb-panel.ts', 'package.json', 'package-lock.json'],
      {
        maxBuffer: 16 * 1024 ** 2,
      },
    );
    for (const dir of dirs) {
      execFileSync('tar', ['-x', '-C', dir], { input: archive });
      writeFileSync(join(dir, '.release-revision'), revision + '\n');
    }
    expect(check().status).toBe(0);
    writeFileSync(join(dirs[1], 'tools/xvfb-panel.ts'), 'changed');
    expect(check()).toMatchObject({ status: 1, stderr: expect.stringContaining('tools/xvfb-panel.ts') });
    writeFileSync(join(dirs[1], 'src/worker.ts'), 'changed');
    expect(check()).toMatchObject({ status: 1, stderr: expect.stringContaining('src/worker.ts') });
    writeFileSync(join(dirs[0], '.release-revision'), 'stale');
    expect(check().stderr).toContain('revision differs');
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});
