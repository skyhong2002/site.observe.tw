/* Compact tables: pinned identity, horizontal scroll hints, and a header that
   follows page scrolling, including browsers without scroll-driven CSS.
   Server-rendered tables (data-sortable) sort by their headers the way the
   report's ranking does, reveal rows on scroll, and search boxes
   (data-table-filter) leave out the rows that do not match. */
(() => {
  const tables = new Map();
  const phone = matchMedia('(max-width: 640px)');
  let frame = 0;
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(update);
  };
  const resize = new ResizeObserver(schedule);
  // Vertical scrolling belongs to the browser. Only the height of the sticky navigation can change its inset.
  const nav = document.querySelector('.report-page header.site');
  if (nav) {
    new ResizeObserver(() => {
      document.documentElement.style.setProperty('--nav-height', nav.getBoundingClientRect().height + 'px');
    }).observe(nav);
  }

  // A horizontal scrollport traps a sticky thead. Only when the ranking overflows, paint its
  // headings in a sticky sibling. The original controls still own sorting and keyboard focus.
  function pinRanking(table, scroller, shell) {
    shell.classList.add('ranking-frame');
    const head = table.tHead;
    const cells = [...head.rows[0].cells];
    let rail;
    // Ignore the delayed scroll event from our own write, even after the user has moved again.
    let left = 0;
    const sync = (source, target) => {
      if (!target || source.scrollLeft === left) return;
      left = source.scrollLeft;
      target.scrollLeft = left;
    };
    scroller.addEventListener('scroll', () => sync(scroller, rail), { passive: true });
    const showFocus = () => {
      if (!rail) return;
      rail.querySelector('.key-focus')?.classList.remove('key-focus');
      const focused = head.querySelector('button:focus-visible');
      if (focused) rail.firstChild.tHead.rows[0].cells[focused.closest('th').cellIndex].classList.add('key-focus');
    };
    head.addEventListener('focusin', showFocus);
    head.addEventListener('focusout', showFocus);
    const size = new ResizeObserver(() => {
      const fits = table.offsetWidth <= scroller.clientWidth || !head.offsetHeight;
      scroller.classList.toggle('ranking-fits', fits);
      if (fits) {
        rail?.remove();
        rail = null;
        return;
      }
      if (!rail) {
        rail = document.createElement('div');
        rail.className = 'ranking-rail';
        rail.setAttribute('aria-hidden', 'true');
        const copy = document.createElement('table');
        copy.className = 'with-rank';
        const labels = head.cloneNode(true);
        for (const button of labels.querySelectorAll('button')) {
          button.tabIndex = -1;
          button.removeAttribute('data-sort');
        }
        copy.append(labels);
        rail.append(copy);
        rail.addEventListener('mousedown', (event) => event.preventDefault());
        rail.addEventListener('scroll', (event) => sync(event.currentTarget, scroller), { passive: true });
        rail.addEventListener('click', (event) => {
          const th = event.target.closest('button')?.closest('th');
          if (th) cells[th.cellIndex].querySelector('button')?.click();
        });
        shell.prepend(rail);
        showFocus();
      }
      const widths = cells.map((cell) => cell.getBoundingClientRect().width);
      rail.firstChild.style.width = table.getBoundingClientRect().width + 'px';
      for (const cell of rail.firstChild.tHead.rows[0].cells) cell.style.width = widths[cell.cellIndex] + 'px';
      left = scroller.scrollLeft;
      rail.scrollLeft = left;
    });
    size.observe(scroller);
    for (const cell of cells) size.observe(cell);
    return size;
  }

  function update() {
    frame = 0;
    for (const [table, entry] of tables) {
      if (!table.isConnected) {
        if (entry.ranking) entry.ranking.disconnect();
        resize.unobserve(table);
        tables.delete(table);
        continue;
      }
      const { scroller, shell, head, hint } = entry;
      const max = scroller.scrollWidth - scroller.clientWidth;
      if (hint) hint.hidden = max <= 1;
      // Only compact when enough overflow remains after the 152 → 88px shrink.
      // Include the width already removed so the decision stays stable while
      // animating. Otherwise a barely overflowing table alternates sizes and
      // the browser repeatedly clamps scrollLeft back to zero.
      const leadBox = table.querySelector('tbody .table-lead-box');
      const expandedOverflow = max + Math.max(0, 152 - (leadBox?.offsetWidth ?? 152));
      scroller.dataset.compactLead = String(expandedOverflow > 80);
      const position = max <= 1 ? 'none' : scroller.scrollLeft <= 1 ? 'start' : scroller.scrollLeft >= max - 1 ? 'end' : 'middle';
      scroller.dataset.scrollX = shell.dataset.scrollX = position;
      if (entry.ranking) continue;
      const offset = !table.getClientRects().length
        ? 0
        : Math.max(0, Math.min(-table.getBoundingClientRect().top, table.offsetHeight - head.offsetHeight));
      head.style.setProperty('--head-offset', `${offset}px`);
    }
  }
  /** Pins the identity column of rows not seen yet; the report appends rows as you scroll. */
  function pinRows(table, { lead, hasRank, width }) {
    if (lead < 0) return;
    for (const row of table.rows) {
      // Empty-state cells span the whole table; keep them unpinned.
      if (row.cells.length !== width || row.cells[lead].classList.contains('table-lead')) continue;
      const cell = row.cells[lead];
      cell.classList.add('table-lead');
      if (hasRank) row.cells[0].classList.add('table-rank');
      if (cell.tagName === 'TH') {
        cell.scope = 'col';
      } else {
        const box = document.createElement('span');
        box.className = 'table-lead-box';
        if (!cell.querySelector('[title]')) box.title = cell.textContent.trim();
        box.append(...cell.childNodes);
        cell.append(box);
      }
    }
  }
  /** On phones a .stack table shows each row as a list entry; every value then carries its column's heading. */
  function labelRows(table, { labels, lead, hasRank, width }) {
    if (!labels) return;
    for (const row of table.tBodies[0]?.rows ?? []) {
      if (row.cells.length !== width || row.dataset.labelled) continue;
      row.dataset.labelled = 'true';
      labels.forEach((text, i) => {
        const cell = row.cells[i];
        if (text) cell.dataset.label = text;
        if (!cell.textContent.trim() && !cell.querySelector('img, svg, input, button, .favicon')) cell.classList.add('no-value');
      });
      if (hasRank) row.cells[lead].querySelector('.table-lead-box').dataset.rank = row.cells[0].textContent.trim();
      if (hasRank) row.cells[lead].dataset.rank = 'true';
      // Values marked .more wait behind one button, so a phone can run down the list.
      if (row.querySelector(':scope > .more:not(.no-value)')) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'row-more';
        button.setAttribute('aria-expanded', 'false');
        button.setAttribute('aria-label', `${row.cells[lead].textContent.trim().slice(0, 40)}：更多數字`);
        button.addEventListener('click', () => button.setAttribute('aria-expanded', String(row.classList.toggle('expanded'))));
        row.cells[lead].append(button);
      }
    }
  }
  /** The hidden headings' sorting, as one select above the list. */
  function stackSort(shell, headers) {
    const choices = headers.map((th, i) => ({ th, i, button: th.querySelector('button') })).filter((c) => c.button);
    if (!choices.length) return;
    const label = (th) => (th.querySelector('button').firstChild?.textContent ?? '').trim();
    const box = document.createElement('div');
    box.className = 'stack-sort';
    box.innerHTML = '<label class="select-field"><span>排序</span><select></select></label>';
    const select = box.querySelector('select');
    for (const { th, i } of choices) {
      const text = label(th) === '#' ? '名次' : label(th);
      const [first, second] = th.classList.contains('num') ? ['descending', 'ascending'] : ['ascending', 'descending'];
      for (const direction of [first, second]) {
        const words = th.classList.contains('num')
          ? { descending: '高到低', ascending: '低到高' }
          : 'time' in th.dataset
            ? { descending: '新到舊', ascending: '舊到新' }
            : { ascending: '順序', descending: '反序' };
        select.add(new Option(`${text}：${words[direction]}`, `${i}:${direction}`));
      }
    }
    // Lists in the page's own order (by relevance, by time) say so until a reader sorts them.
    if (!choices.some((c) => c.th.getAttribute('aria-sort') !== 'none'))
      select.add(new Option(shell.querySelector('table').dataset.order ?? '頁面順序', ''), 0);
    const sync = () => {
      const on = choices.find((c) => ['ascending', 'descending'].includes(c.th.getAttribute('aria-sort')));
      select.value = on ? `${on.i}:${on.th.getAttribute('aria-sort')}` : '';
    };
    select.addEventListener('change', () => {
      if (!select.value) return sync();
      const [index, direction] = select.value.split(':');
      const th = headers[Number(index)];
      for (let n = 0; n < 2 && th.getAttribute('aria-sort') !== direction; n++) th.querySelector('button').click();
    });
    shell.closest('section, main')?.addEventListener('click', (e) => e.target.closest?.('th button') && sync());
    sync();
    // The list's count and its order share one line.
    const table = shell.querySelector('table');
    const count = document.querySelector(`[data-table-count="${table.id}"]`);
    if (table.id && count?.parentElement === shell.parentElement) {
      const line = document.createElement('div');
      line.className = 'list-line';
      count.before(line);
      line.append(count, box);
    } else shell.before(box);
  }
  function refresh() {
    for (const table of document.querySelectorAll('.scroll > table')) {
      if (!table.tHead) continue;
      if (tables.has(table)) {
        pinRows(table, tables.get(table).pin);
        labelRows(table, tables.get(table).pin);
        continue;
      }
      const scroller = table.parentElement;
      const shell = document.createElement('div');
      shell.className = 'table-frame';
      let hint = null;
      if (!table.hasAttribute('data-hide-scroll-hint') && !table.matches('.compact-list')) {
        hint = document.createElement('p');
        hint.className = 'table-scroll-hint';
        hint.textContent = '左右捲動查看其餘欄位';
        hint.hidden = true;
        scroller.before(hint);
      }
      scroller.before(shell);
      shell.append(scroller);
      scroller.tabIndex = 0;
      scroller.setAttribute('role', 'region');
      scroller.setAttribute(
        'aria-label',
        `${table.closest('[aria-label]')?.getAttribute('aria-label') || table.closest('section')?.querySelector('h2')?.textContent || '資料表'}，可左右捲動`,
      );
      table.classList.add('data-table');
      const head = table.tHead;
      const ranking = table.matches('.ranking-table');
      if (!ranking) head.classList.add('table-head-follow');
      const headers = [...head.rows[0].cells];
      const lead = table.dataset.pin === 'none' ? -1 : headers.findIndex((cell) => cell.classList.contains('l'));
      const hasRank = lead === 1 && !!table.tBodies[0]?.rows[0]?.cells[0]?.classList.contains('rank');
      if (hasRank) table.classList.add('with-rank');
      const labels = table.classList.contains('stack')
        ? headers.map((cell) => (cell.dataset.short ?? cell.textContent).replace(/[↕↑↓▲▼]/g, '').trim())
        : null;
      const pin = { lead, hasRank, width: headers.length, labels };
      pinRows(table, pin);
      labelRows(table, pin);
      for (const cell of headers) cell.scope = 'col';
      if (table.hasAttribute('data-sortable')) {
        sortable(table, headers);
        // A handful of rows needs no sorting.
        if (labels && table.tBodies[0].rows.length > 5) stackSort(shell, headers);
        paged(table, shell);
      } else if (table.matches('#collection-entries, #report-collection')) {
        const next = shell.nextElementSibling;
        if (next?.matches('a.collection-more')) loadOnScroll(table, next, pin);
      } else if (labels && phone.matches) paged(table, shell);
      scroller.addEventListener('scroll', schedule, { passive: true });
      resize.observe(table);
      tables.set(table, { scroller, shell, head, pin, hint, ranking: ranking && pinRanking(table, scroller, shell) });
    }
    schedule();
  }
  const collator = new Intl.Collator('zh-TW', { numeric: true });
  /** A cell's sort value: data-v when the page gives one, else its text; null when empty. */
  function sortValue(cell, numeric) {
    const raw = (cell?.dataset.v ?? cell?.textContent ?? '').trim();
    if (!raw || raw === '—') return null;
    if (!numeric) return raw;
    const n = Number.parseFloat(raw.replace(/[^\d.eE+-]/g, ''));
    return Number.isFinite(n) ? n : null;
  }
  // A first click sorts numbers high to low (ranks low to high) and text in
  // order; another click reverses. Empty values stay last, ties keep page order.
  function sortable(table, headers) {
    const body = table.tBodies[0];
    const order = new Map([...body.rows].map((row, i) => [row, i]));
    if (body.rows.length < 2 || body.rows[0].cells.length !== headers.length) return;
    const paint = () => {
      for (const th of headers) {
        const arrow = th.querySelector('.arrow');
        if (!arrow) continue;
        const sort = th.getAttribute('aria-sort');
        arrow.textContent = sort === 'ascending' ? '▲' : sort === 'descending' ? '▼' : '↕';
        arrow.classList.toggle('active', sort !== 'none');
      }
    };
    headers.forEach((th, index) => {
      if (th.hasAttribute('data-nosort') || !th.textContent.trim()) return;
      const rank = th.classList.contains('rank');
      const numeric = rank || th.classList.contains('num');
      const button = document.createElement('button');
      button.type = 'button';
      button.append(...th.childNodes);
      const arrow = document.createElement('span');
      arrow.className = 'arrow';
      arrow.setAttribute('aria-hidden', 'true');
      button.append(arrow);
      th.append(button);
      if (!th.hasAttribute('aria-sort')) th.setAttribute('aria-sort', 'none');
      button.addEventListener('click', () => {
        const was = th.getAttribute('aria-sort');
        const dir = was === 'ascending' ? -1 : was === 'descending' ? 1 : rank || !numeric ? 1 : -1;
        for (const other of headers) if (other.hasAttribute('aria-sort')) other.setAttribute('aria-sort', 'none');
        th.setAttribute('aria-sort', dir === 1 ? 'ascending' : 'descending');
        const keyed = [...body.rows].map((row) => ({ row, v: sortValue(row.cells[index], numeric) }));
        keyed.sort((a, b) => {
          const tie = order.get(a.row) - order.get(b.row);
          if (a.v === null || b.v === null) return (a.v === null) - (b.v === null) || tie;
          return (numeric ? a.v - b.v : collator.compare(a.v, b.v)) * dir || tie;
        });
        body.append(...keyed.map((k) => k.row));
        paint();
        restart(table);
      });
    });
    paint();
  }
  // Keep the current rows, focus and scroll position while fetching the next server-sorted batch.
  function loadOnScroll(table, link, pin) {
    const seen = new Set([...table.tBodies[0].rows].map((row) => row.dataset.domain));
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) load();
      },
      { rootMargin: '0px 0px 600px 0px' },
    );
    async function load() {
      if (table.hasAttribute('aria-busy') || !link.isConnected) return;
      observer.disconnect();
      table.setAttribute('aria-busy', 'true');
      link.textContent = '載入中…';
      try {
        const response = await fetch(link.href);
        if (!response.ok || response.redirected) throw Error();
        const page = new DOMParser().parseFromString(await response.text(), 'text/html');
        const batch = page.getElementById(table.id);
        if (!batch || batch.tHead.rows[0].cells.length !== pin.width) throw Error();
        const body = table.tBodies[0];
        for (const row of [...batch.tBodies[0].rows]) {
          if (seen.has(row.dataset.domain)) continue;
          seen.add(row.dataset.domain);
          body.append(row);
        }
        pinRows(table, pin);
        labelRows(table, pin);
        schedule();
        const next = page.querySelector('a.collection-more');
        if (!next) return link.remove();
        link.href = next.getAttribute('href');
        link.textContent = '繼續瀏覽';
        observer.observe(link);
      } catch {
        link.textContent = '載入失敗，重試';
      } finally {
        table.removeAttribute('aria-busy');
      }
    }
    link.addEventListener('click', (event) => {
      event.preventDefault();
      load();
    });
    observer.observe(link);
  }
  // Client-side filtering and sorting reset the number of rows in view.
  const firstRows = (table) => (phone.matches ? Number(table.dataset.phoneRows) || 20 : 50);
  const pages = new Map();
  const nearEnd = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const table = [...pages].find(([, p]) => p.bar === entry.target)?.[0];
        if (entry.isIntersecting && table) grow(table);
      }
    },
    { rootMargin: '0px 0px 600px 0px' },
  );
  function paged(table, shell) {
    const bar = document.createElement('div');
    bar.className = 'table-more';
    bar.setAttribute('role', 'status');
    shell.after(bar);
    const p = { size: firstRows(table), limit: firstRows(table), bar };
    pages.set(table, p);
    // Pages with their own filters (/sites/) set data-out and send this event.
    table.addEventListener('traffic:rows', () => restart(table));
    showRows(table);
  }
  /** Shows the first p.limit rows that no filter leaves out; returns how many match. */
  function showRows(table) {
    const p = pages.get(table);
    let matched = 0;
    for (const row of table.tBodies[0].rows) {
      if (row.cells.length === 1) continue;
      const out = row.hasAttribute('data-out');
      row.hidden = out || matched >= p.limit;
      if (!out) matched++;
    }
    const shown = Math.min(p.limit, matched);
    p.bar.hidden = matched <= p.size;
    p.bar.textContent = `已顯示 ${shown.toLocaleString('zh-TW')}／${matched.toLocaleString('zh-TW')} 列`;
    // Observing again reports at once whether the end is still in view.
    nearEnd.unobserve(p.bar);
    if (shown < matched) nearEnd.observe(p.bar);
    schedule();
    return matched;
  }
  function grow(table) {
    pages.get(table).limit += pages.get(table).size;
    showRows(table);
  }
  function restart(table) {
    const p = pages.get(table);
    if (!p) return null;
    p.limit = p.size;
    return showRows(table);
  }
  // Shrinking a long list can clamp scrollY to the new document bottom and
  // pull a focused domain field out from under the cursor. Reserve just the
  // current viewport until editing ends, without locking the user's scroll.
  document.addEventListener('focusin', (event) => {
    const input = event.target;
    if (!input.matches('input[data-table-filter], #manage-search, #search, #watch-domain, .watch-url input')) return;
    const main = input.closest('main');
    if (!main) return;
    const saved = main.style.minHeight;
    main.style.minHeight = Math.max(0, innerHeight - main.getBoundingClientRect().top) + 'px';
    input.addEventListener(
      'blur',
      () => {
        main.style.minHeight = saved;
      },
      { once: true },
    );
  });
  function filters() {
    for (const input of document.querySelectorAll('[data-table-filter]')) {
      const id = input.dataset.tableFilter;
      const table = document.getElementById(id);
      const ranking = id === 'ranking' && input.form?.id === 'table-form';
      if ((!table && !ranking) || input.dataset.ready) continue;
      input.dataset.ready = 'true';
      const count = document.querySelector(`[data-table-count="${id}"]`);
      const original = count ? [...count.childNodes] : [];
      // The box sits in a GET form on /table/; Enter must not reload the page.
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) e.preventDefault();
      });
      const links = ranking ? document.querySelectorAll('.refine a[href^="/table/?"]') : [];
      const filter = (event) => {
        if (event?.isComposing) return;
        const query = (window.displayDomainText?.(input.value.trim()) ?? input.value.trim()).toLocaleLowerCase();
        if (ranking) {
          // Keep this local search out of requests, including when the month form submits.
          const hash = query ? '#' + new URLSearchParams({ q: input.value.trim() }) : '';
          input.form.action = '/table/' + hash;
          for (const link of links) link.hash = hash;
          if (event) history.replaceState(history.state, '', location.pathname + location.search + hash);
        }
        if (!table) return; // Empty rankings still have a search box and month selector.
        for (const row of table.tBodies[0].rows) {
          if (row.cells.length === 1) continue;
          const text = (row.querySelector('.table-lead') ?? row).textContent.toLocaleLowerCase();
          row.toggleAttribute('data-out', !!query && !text.includes(query));
        }
        const matched = restart(table);
        if (count) {
          if (query) count.textContent = `${matched} 個符合「${input.value.trim()}」・共 ${count.dataset.total} 個`;
          else count.replaceChildren(...original);
        }
      };
      input.addEventListener('compositionend', filter);
      input.addEventListener('input', filter);
      if (ranking) {
        const restore = () => {
          input.value = new URLSearchParams(location.hash.slice(1)).get('q') ?? '';
          filter();
        };
        document.querySelector('.footer-bottom a[href="#"]')?.addEventListener('click', (event) => {
          if (!input.value.trim()) return;
          event.preventDefault();
          scrollTo(0, 0);
        });
        if (location.hash.startsWith('#q=')) restore();
        addEventListener('hashchange', () => {
          if (!location.hash || location.hash.startsWith('#q=')) restore();
        });
      }
    }
  }
  if (!document.body.classList.contains('report-page')) addEventListener('scroll', schedule, { passive: true });
  addEventListener('resize', schedule, { passive: true });
  addEventListener('traffic:tables', refresh);
  document.addEventListener('toggle', schedule, true);
  // Keep More outside the scrolling links so it never covers a focused choice.
  for (const row of document.querySelectorAll('#report-filter .chip-row')) {
    const strip = document.createElement('div');
    strip.className = 'report-options';
    strip.append(...row.querySelectorAll('a'));
    strip.prepend(...strip.querySelectorAll('[aria-current], .excluded'));
    row.prepend(strip);
    new ResizeObserver(() => strip.classList.toggle('scrollable', strip.scrollWidth > strip.clientWidth)).observe(strip);
    strip.addEventListener('focusin', (event) => {
      // Moving a chip on pointer-down can take it out from under the click.
      if (event.target.matches(':focus-visible') && strip.scrollWidth > strip.clientWidth)
        event.target.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'instant' });
    });
    row.querySelector('[data-chip-more]')?.setAttribute('aria-expanded', 'false');
  }
  // 「更多」 shows the rest of a chip row and 「收合」 folds it again.
  const openMethod = () => {
    const note = document.getElementById('method');
    if (note) note.open = true;
  };
  document.addEventListener('click', (e) => {
    const more = e.target.closest?.('[data-chip-more]');
    if (more) {
      const row = more.closest('.chip-row');
      const open = row.classList.toggle('open');
      more.textContent = open ? more.dataset.less : more.dataset.more;
      const strip = row.querySelector('.report-options');
      if (strip) {
        more.setAttribute('aria-expanded', String(open));
        if (open) {
          const first = strip.querySelector('.extra');
          first?.focus({ preventScroll: true });
          first?.scrollIntoView({ inline: 'start', block: 'nearest', behavior: 'instant' });
        } else strip.scrollLeft = 0;
      }
    }
    if (e.target.closest?.('a[href="#method"]')) openMethod();
  });
  addEventListener('hashchange', () => {
    if (location.hash === '#method') openMethod();
  });
  if (location.hash === '#method') openMethod();
  // Filters that lie open on a desktop start folded on a phone.
  const wide = matchMedia('(min-width: 641px)');
  const fold = () => {
    for (const box of document.querySelectorAll('details[data-wide-open]')) {
      box.open = wide.matches;
      // A chart's heading is not a control on desktops, so Tab passes it by.
      if (box.classList.contains('channel-tile')) box.firstElementChild.tabIndex = wide.matches ? -1 : 0;
    }
  };
  fold();
  wide.addEventListener('change', fold);
  // Why a figure is an estimate or a ceiling: a tap, a click or the keyboard opens the reason beside it.
  const why = document.createElement('div');
  why.className = 'why';
  why.id = 'why';
  why.hidden = true;
  why.setAttribute('role', 'status');
  document.body.append(why);
  let asking = null;
  const hush = () => {
    asking?.setAttribute('aria-expanded', 'false');
    asking = null;
    why.hidden = true;
  };
  document.addEventListener('click', (event) => {
    const button = event.target.closest?.('[data-why]');
    if (!button || button === asking) return why.contains(event.target) || hush();
    hush();
    asking = button;
    button.setAttribute('aria-expanded', 'true');
    why.textContent = button.dataset.why;
    why.hidden = false;
    const at = button.getBoundingClientRect();
    why.style.left = `${Math.max(12, Math.min(at.left, innerWidth - why.offsetWidth - 12))}px`;
    why.style.top = `${at.bottom + why.offsetHeight + 12 < innerHeight ? at.bottom + 6 : at.top - why.offsetHeight - 6}px`;
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !asking) return;
    asking.focus();
    hush();
  });
  addEventListener('scroll', hush, { capture: true, passive: true });
  addEventListener('resize', hush);
  // The header's search suggests sites while typing; Enter without a choice opens the full results.
  const finder = document.getElementById('header-search');
  if (finder) {
    const input = finder.querySelector('input');
    const list = document.createElement('ul');
    list.id = 'site-suggest';
    list.className = 'site-suggest';
    list.hidden = true;
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', '符合的網站');
    finder.append(list);
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'false');
    input.setAttribute('aria-controls', list.id);
    let asked = 0;
    let timer;
    let at = -1;
    const close = () => {
      asked++;
      list.hidden = true;
      at = -1;
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
    };
    const choose = (next) => {
      const items = [...list.children];
      at = (next + items.length) % items.length;
      items.forEach((item, i) => {
        item.setAttribute('aria-selected', String(i === at));
      });
      input.setAttribute('aria-activedescendant', items[at].id);
    };
    const option = (site, i) => {
      const show = window.displayDomainText ?? ((text) => text);
      const item = document.createElement('li');
      item.id = `site-suggest-${i}`;
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', 'false');
      const link = document.createElement('a');
      link.href = `/site/${encodeURIComponent(site.domain)}/`;
      link.tabIndex = -1;
      const icon = document.createElement('span');
      icon.className = 'favicon';
      icon.dataset.letter = [...show(site.name).trim()][0]?.toUpperCase() ?? '';
      const image = document.createElement('img');
      image.src = `/icon/${encodeURIComponent(site.domain)}?v=2`;
      image.alt = '';
      image.addEventListener('error', () => image.remove());
      icon.append(image);
      const name = document.createElement('strong');
      name.textContent = show(site.name);
      const domain = document.createElement('span');
      domain.textContent = site.name === site.domain ? '' : show(site.domain);
      link.append(icon, name, domain);
      item.append(link);
      return item;
    };
    const suggest = async () => {
      const q = input.value.trim();
      if (!q) return close();
      const turn = ++asked;
      try {
        const response = await fetch(`/search/suggest?q=${encodeURIComponent(q)}`);
        const { sites } = await response.json();
        if (turn !== asked || document.activeElement !== input) return;
        list.replaceChildren(...sites.map(option));
        at = -1;
        input.removeAttribute('aria-activedescendant');
        list.hidden = !sites.length;
        input.setAttribute('aria-expanded', String(!list.hidden));
      } catch {
        if (turn === asked) close();
      }
    };
    input.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(suggest, 140);
    });
    input.addEventListener('keydown', (event) => {
      if (list.hidden || event.isComposing) return;
      if (event.key === 'ArrowDown') choose(at + 1);
      else if (event.key === 'ArrowUp') choose(at < 0 ? -1 : at - 1);
      else if (event.key === 'Enter' && at >= 0) list.children[at].querySelector('a').click();
      else if (event.key === 'Escape') {
        event.stopPropagation();
        close();
      } else return;
      event.preventDefault();
    });
    // Leave a tapped suggestion time to be followed.
    finder.addEventListener('focusout', (event) => {
      if (!finder.contains(event.relatedTarget)) setTimeout(close, 150);
    });
  }
  // The part of a long page now under the header, marked in its jump row.
  const jump = document.querySelector('.jump');
  if (jump) {
    const links = [...jump.querySelectorAll('a')];
    const parts = links.map((a) => document.getElementById(a.hash.slice(1)));
    const mark = () => {
      const passed = parts.filter((part) => part && part.getBoundingClientRect().top <= jump.getBoundingClientRect().bottom + 24);
      const atEnd = innerHeight + scrollY >= document.documentElement.scrollHeight - 2;
      const current = passed.length ? passed.at(-1) : null;
      links.forEach((a, i) => {
        const on = !!current && parts[i] === current;
        if (on && a.getAttribute('aria-current') !== 'true' && !atEnd)
          jump.scrollTo({ left: a.offsetLeft - jump.clientWidth / 2 + a.offsetWidth / 2 });
        if (on) a.setAttribute('aria-current', 'true');
        else a.removeAttribute('aria-current');
      });
    };
    addEventListener('scroll', () => requestAnimationFrame(mark), { passive: true });
    mark();
  }
  // Update only the tag panel after a vote; plain form posts remain the no-JS fallback.
  document.addEventListener('submit', async (event) => {
    const form = event.target;
    const panel = form.closest?.('#tags');
    if (!panel || !(form instanceof HTMLFormElement)) return;
    event.preventDefault();
    if (panel.getAttribute('aria-busy') === 'true') return;
    const submitter = event.submitter;
    const tag = form.elements.namedItem('tag')?.value;
    const choice = submitter?.dataset.choice;
    const body = new URLSearchParams(new FormData(form));
    if (submitter?.name) body.set(submitter.name, submitter.value);
    panel.setAttribute('aria-busy', 'true');
    const feedback = panel.querySelector('.tag-feedback');
    feedback.setAttribute('role', 'status');
    feedback.textContent = '儲存中…';
    panel.querySelectorAll('button').forEach((button) => {
      button.disabled = true;
    });
    try {
      const response = await fetch(form.action, { method: 'POST', body, credentials: 'same-origin' });
      const page = new DOMParser().parseFromString(await response.text(), 'text/html');
      const updated = page.querySelector('#tags');
      if (!response.ok || !updated) throw Error('無法確認是否儲存，請重新整理查看。');
      const top = panel.getBoundingClientRect().top;
      panel.replaceChildren(...updated.childNodes);
      window.scrollBy(0, panel.getBoundingClientRect().top - top);
      const nextForm = [...panel.querySelectorAll('form')].find((item) => item.elements.namedItem('tag')?.value === tag);
      const next = choice
        ? [...(nextForm?.querySelectorAll('button') || [])].find((button) => button.dataset.choice === choice)
        : panel.querySelector('.tag-propose input');
      next?.focus({ preventScroll: true });
    } catch {
      feedback.setAttribute('role', 'alert');
      feedback.textContent = '無法確認是否儲存，請重新整理查看。';
    } finally {
      panel.removeAttribute('aria-busy');
      panel.querySelectorAll('button').forEach((button) => {
        button.disabled = false;
      });
    }
  });
  refresh();
  filters();
})();

// The technology catalog is a compact link grid, independent of site tables.
(() => {
  const catalog = document.getElementById('tech-catalog');
  const input = document.querySelector('[data-tech-search]');
  if (!catalog || !input) return;
  const items = [...catalog.children];
  const count = document.querySelector('[data-table-count="tech-catalog"]');
  const empty = document.querySelector('[data-tech-empty]');
  const sort = document.querySelector('[data-tech-sort]');
  const filter = () => {
    const query = input.value.trim().toLocaleLowerCase();
    let matched = 0;
    for (const item of items) {
      item.hidden = !item.dataset.techName.toLocaleLowerCase().includes(query);
      if (!item.hidden) matched++;
    }
    count.textContent = query
      ? `${matched} 項符合「${input.value.trim()}」・共 ${items.length} 項`
      : `${items.length} 項技術 · 網站數 / 比例`;
    empty.hidden = matched !== 0;
  };
  const order = () => {
    const byName = sort.value === 'name';
    items.sort((a, b) =>
      byName ? a.dataset.techName.localeCompare(b.dataset.techName) : Number(b.dataset.techCount) - Number(a.dataset.techCount),
    );
    catalog.append(...items);
    catalog.setAttribute('aria-label', byName ? '技術，依名稱排序' : '技術，依網站數排序');
  };
  // Keep the catalog controls on this history entry only. Never add the search to a URL.
  const remember = () => {
    try {
      history.replaceState({ ...history.state, techCatalog: { query: input.value, sort: sort.value } }, '');
    } catch {
      // Filtering still works if the browser refuses a history update.
    }
  };
  input.addEventListener('input', () => {
    filter();
    remember();
  });
  sort.addEventListener('change', () => {
    order();
    remember();
  });
  // On a cold Back the browser can restore the select without firing change, after pageshow.
  addEventListener('pageshow', (event) => {
    if (event.persisted) return;
    requestAnimationFrame(() => {
      const saved = history.state?.techCatalog;
      if (typeof saved?.query === 'string') input.value = saved.query;
      if (saved?.sort === 'name' || saved?.sort === 'count') sort.value = saved.sort;
      if (input.value) filter();
      if (sort.value === 'name') order();
    });
  });
})();
