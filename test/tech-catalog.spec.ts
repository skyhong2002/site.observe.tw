import { strict as assert } from 'node:assert';
import { runInNewContext } from 'node:vm';
import { it } from 'vitest';
import { TABLES_SCRIPT } from '../src/style.ts';

// Run the catalog script without a browser or requests for site icons.
function openCatalog(state: unknown = { other: 1 }, blocked = false) {
  const input = Object.assign(new EventTarget(), { value: '' });
  const sort = Object.assign(new EventTarget(), { value: 'count' });
  const page = new EventTarget();
  const count = { textContent: '' };
  const empty = { hidden: true };
  const elements = new Map<string, unknown>([
    ['[data-tech-search]', input],
    ['[data-tech-sort]', sort],
    ['[data-table-count="tech-catalog"]', count],
    ['[data-tech-empty]', empty],
  ]);
  const children = ['Google Tag Manager', 'LiteSpeed', 'Google AdSense'].map((techName, i) => ({
    dataset: { techName, techCount: String(3 - i) },
    hidden: false,
  }));
  const catalog = {
    children,
    label: '技術，依網站數排序',
    append(...items: typeof children) {
      this.children = items;
    },
    setAttribute(_: string, label: string) {
      this.label = label;
    },
  };
  const history = {
    state,
    replaceState(next: unknown, _: string, url?: string) {
      if (blocked) throw Error('history disabled');
      assert.equal(url, undefined);
      this.state = structuredClone(next);
    },
  };
  const start = TABLES_SCRIPT.indexOf('// The technology catalog');
  assert.ok(start >= 0);
  runInNewContext(TABLES_SCRIPT.slice(start), {
    document: { getElementById: () => catalog, querySelector: (selector: string) => elements.get(selector) },
    history,
    addEventListener: page.addEventListener.bind(page),
    requestAnimationFrame: (fn: () => void) => fn(),
  });
  const shown = () => catalog.children.filter((item) => !item.hidden).map((item) => item.dataset.techName);
  return { input, sort, page, count, empty, catalog, history, shown };
}

it('restores the catalog search, order, accessible label and count on Back', () => {
  const before = openCatalog();
  before.sort.value = 'name';
  before.sort.dispatchEvent(new Event('change'));
  before.input.value = 'Google';
  before.input.dispatchEvent(new Event('input'));
  assert.deepEqual(before.shown(), ['Google AdSense', 'Google Tag Manager']);
  const back = openCatalog(before.history.state);
  back.page.dispatchEvent(new Event('pageshow'));
  assert.equal(back.input.value, 'Google');
  assert.equal(back.sort.value, 'name');
  assert.deepEqual(back.shown(), before.shown());
  assert.equal(back.count.textContent, before.count.textContent);
  assert.equal(back.catalog.label, '技術，依名稱排序');
  assert.equal((back.history.state as { other: number }).other, 1);
  back.input.value = '';
  back.input.dispatchEvent(new Event('input'));
  const cleared = openCatalog(back.history.state);
  cleared.page.dispatchEvent(new Event('pageshow'));
  assert.equal(cleared.shown().length, 3);
  assert.equal(cleared.sort.value, 'name');
});

it('reapplies a browser-restored sort without saved state and keeps filters usable if history is blocked', () => {
  const back = openCatalog(null, true);
  back.sort.value = 'name';
  back.page.dispatchEvent(new Event('pageshow'));
  assert.equal(back.shown()[0], 'Google AdSense');
  back.input.value = 'not in the list';
  back.input.dispatchEvent(new Event('input'));
  assert.equal(back.empty.hidden, false);
  assert.deepEqual(back.shown(), []);
});
