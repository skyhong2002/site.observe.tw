import { expect, it } from 'vitest';
import { displaySiteName } from '../src/site-names.ts';

it('uses reviewed titles only when editors and the sheet lack a usable title', () => {
  expect(displaySiteName('hinet.net', 'hinet.net')).toBe('中華電信 HiNet');
  expect(displaySiteName('hinet.net', 'HiNet 光世代', '試算表')).toBe('HiNet 光世代');
  expect(displaySiteName('hinet.net', ' HINET.NET ', '試算表')).toBe('試算表');
  expect(displaySiteName('hinet.net', null, ' ')).toBe('中華電信 HiNet');
  expect(displaySiteName('other.hinet.net')).toBe('other.hinet.net');
});
