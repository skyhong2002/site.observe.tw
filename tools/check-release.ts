import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Running services may use a merged archive even when the checkout is on main.
// Compare Git blobs directly without following the archive's data/node_modules links.
const [expected, ...archives] = process.argv.slice(2);
if (!expected || !archives.length) throw Error('Usage: node tools/check-release.ts <commit> <archive> [...]');
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' });
const revision = git('rev-parse', '--verify', '--end-of-options', expected + '^{commit}').trim();
const tree = git('ls-tree', '-r', '-z', revision, '--', 'src', 'assets', 'tools/xvfb-panel.ts', 'package.json', 'package-lock.json')
  .split('\0')
  .filter(Boolean);
if (!tree.length) throw Error('No release files found. Run from the project root.');
for (const archive of archives) {
  const actual = readFileSync(join(archive, '.release-revision'), 'utf8').trim();
  if (actual !== revision) {
    console.error(archive, 'revision differs from', revision);
    process.exitCode = 1;
  }
  for (const entry of tree) {
    const [meta, path] = entry.split('\t');
    const file = join(archive, path);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    const hash =
      stat?.isFile() &&
      createHash('sha1')
        .update('blob ' + stat.size + '\0')
        .update(readFileSync(file))
        .digest('hex');
    if (hash !== meta.split(' ')[2]) {
      console.error(archive, 'missing or changed', path);
      process.exitCode = 1;
    }
  }
  console.log(archive, 'checked', tree.length, 'files against', revision);
}
