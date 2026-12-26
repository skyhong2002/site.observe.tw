/** Large numbers read as k, m, b (the default) or as 萬 and 億; each reader's choice stays in their browser. */
export const UNITS_SCRIPT = `<script>
(() => {
  const root = document.documentElement;
  const SIZE = { k: 1e3, m: 1e6, b: 1e9 };
  // Figures written as plain text rather than with a .unit element.
  const TEXT = '.tick, .share-visits, .hero-change .muted, .highlights small, .results-line, .tip, .figure-text';
  let zh = false;
  try { zh = localStorage.getItem('units') === 'zh'; } catch {}
  root.dataset.units = zh ? 'zh' : 'en';
  const say = (text, unit) => {
    const digits = Math.max(1, text.replace('.', '').replace(/^0+/, '').length);
    const n = Number(text) * SIZE[unit];
    const [size, name] = n >= 1e8 ? [1e8, '億'] : n >= 1e4 ? [1e4, '萬'] : [1, ''];
    return [Number((n / size).toPrecision(digits)).toLocaleString('en-US', { maximumFractionDigits: 3 }), name];
  };
  const converted = (_, text, unit) => {
    const [value, name] = say(text, unit);
    return name ? value + ' ' + name : value;
  };
  const kept = new WeakMap();
  // Only the parts of the page that changed: the full table has thousands of figures.
  const within = (root, selector) => [...(root.matches(selector) ? [root] : []), ...root.querySelectorAll(selector)];
  const convert = (root) => {
    for (const unit of within(root, 'main .unit')) {
      const number = unit.previousSibling;
      if (number?.nodeType !== 3) continue;
      const was = kept.get(unit) ?? { number: number.data, unit: unit.textContent };
      const found = SIZE[was.unit] && /^(.*?)([\\d.]+)$/s.exec(was.number);
      if (!found) continue;
      kept.set(unit, was);
      const [value, name] = zh ? say(found[2], was.unit) : [found[2], was.unit];
      if (number.data !== found[1] + value) number.data = found[1] + value;
      if (unit.textContent !== name) unit.textContent = name;
    }
    // Only the final visit count, never a number in the tag name or domain.
    for (const link of within(root, '.cloud a[title], .leaders a[title]')) {
      const original = kept.get(link) ?? link.title;
      kept.set(link, original);
      link.title = zh ? original.replace(/(\\d[\\d.]*)([kmb])$/, converted) : original;
    }
    const inside = root.closest(TEXT);
    for (const host of inside ? [root] : within(root, TEXT)) {
      const walk = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
      for (let node = walk.nextNode(); node; node = walk.nextNode()) {
        if (node.parentElement.closest('.unit')) continue;
        const was = kept.get(node);
        // Text written again since the last pass is a new original.
        const original = was && node.data === was.shown ? was.original : node.data;
        const shown = zh
          ? original.replace(/(?<![\\w.-])(\\d[\\d.]*)([kmb])(?![\\w.-])/g, converted)
          : original;
        if (shown !== original || was) kept.set(node, { original, shown });
        if (node.data !== shown) node.data = shown;
      }
    }
  };
  let frame = 0;
  const changed = new Set();
  const later = (records) => {
    for (const { type, target, addedNodes } of records)
      for (const node of type === 'childList' ? addedNodes : [target]) {
        const element = node.nodeType === 1 ? node : node.parentElement;
        if (element) changed.add(element);
      }
    if (changed.size && !frame) frame = requestAnimationFrame(() => {
      frame = 0;
      watch.disconnect();
      for (const element of changed) if (element.isConnected) convert(element);
      changed.clear();
      observe();
    });
  };
  const watch = new MutationObserver(later);
  const observe = () => { if (zh) watch.observe(document.body, { childList: true, subtree: true, characterData: true }); };
  document.addEventListener('DOMContentLoaded', () => {
    for (const button of document.querySelectorAll('[data-units-toggle]')) button.hidden = false;
    if (zh) convert(document.body);
    observe();
  });
  document.addEventListener('click', (event) => {
    if (!event.target.closest('[data-units-toggle]')) return;
    zh = !zh;
    root.dataset.units = zh ? 'zh' : 'en';
    try { if (zh) localStorage.setItem('units', 'zh'); else localStorage.removeItem('units'); } catch {}
    watch.disconnect();
    changed.clear();
    convert(document.body);
    observe();
  });
})();
</script>`;

/** The units in use, above their figures, with the switch between k, m, b and 萬, 億. `marks` adds the signs for estimates. */
export const unitLine = (marks = false) =>
  `<p class="unit-line"><span>單位：<span class="units-en">k、m、b</span><span class="units-zh">萬、億</span></span> <button type="button" data-units-toggle title="k、m、b 與萬、億" hidden>切換單位</button>${
    marks ? '<span class="unit-marks">≈ 推估、&lt; 上限，點數字看原因</span>' : ''
  }</p>`;
