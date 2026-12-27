/** Per-tab drafts survive validation errors, month changes, reloads and sign-in redirects. */
export const MANUAL_FORM_SCRIPT = `<script>
(() => {
  const form = document.querySelector('.manual-form');
  const month = form.elements.namedItem('month');
  const picker = document.getElementById('manual-month-picker');
  const otherMonth = picker.elements.namedItem('month');
  const earlier = picker.parentElement;
  const cancel = picker.querySelector('[data-month-cancel]');
  earlier.close();
  cancel.hidden = false;
  cancel.addEventListener('click', () => earlier.close());
  month.add(new Option('輸入更早月份…', 'earlier'));
  const fields = [...form.querySelectorAll('input[name], textarea[name]')];
  const status = document.getElementById('manual-draft-status');
  const discard = document.getElementById('manual-discard');
  const prefix = 'manual-draft:' + form.getAttribute('action') + ':';
  const drafts = new Map();
  let active = month.value, submitting = false, storageOK = true, reviewPending = false;
  const ensureMonth = (value) => {
    const current = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' }).slice(0, 7).replace('-', '');
    if (typeof value !== 'string' || !/^20\\d{2}(0[1-9]|1[0-2])$/.test(value) || value >= current) return false;
    if (![...month.options].some((option) => option.value === value)) month.add(new Option(value.slice(0, 4) + '/' + value.slice(4), value));
    return true;
  };
  const read = (key) => {
    if (drafts.has(key)) return drafts.get(key);
    try { return JSON.parse(sessionStorage.getItem(prefix + key)); }
    catch { storageOK = false; return null; }
  };
  const write = (key, value) => {
    drafts.set(key, value);
    try {
      if (value === null) sessionStorage.removeItem(prefix + key);
      else sessionStorage.setItem(prefix + key, JSON.stringify(value));
    } catch { storageOK = false; }
  };
  const option = () => [...month.options].find((o) => o.value === active);
  const dirty = () => fields.some((f) => f.value !== (option()?.dataset[f.name.toLowerCase()] ?? ''));
  const notify = (restored = false) => {
    const changed = dirty();
    const message = reviewPending ? '截圖核對尚未填入；請先核對並填入，再儲存。' + (changed ? ' 表單另有未儲存的草稿。' : '') : changed
      ? (restored ? '已還原此月份的草稿。' : '') + (storageOK ? '尚未儲存；草稿暫存在此分頁，按「儲存」成功後才會生效。' : '尚未儲存；瀏覽器無法暫存草稿，請先完成儲存再離開。')
      : '目前沒有尚未儲存的變更。';
    if (status.textContent !== message) status.textContent = message;
    discard.hidden = !changed;
  };
  const remember = () => {
    write(active, dirty() ? Object.fromEntries(fields.map((f) => [f.name, f.value])) : null);
    write('selected', active);
    notify();
  };
  const fill = (draft) => {
    for (const field of fields) field.value = draft && typeof draft[field.name] === 'string'
      ? draft[field.name] : (option()?.dataset[field.name.toLowerCase()] ?? '');
    otherMonth.value = active.slice(0, 4) + '-' + active.slice(4);
    notify(Boolean(draft));
    form.dispatchEvent(new Event('manual:values-changed'));
  };
  form.addEventListener('manual:read-month', (event) => {
    const selected = event.detail.month;
    const saved = [...month.options].find((o) => o.value === selected);
    if (!saved) return;
    const draft = selected === active ? Object.fromEntries(fields.map((f) => [f.name, f.value])) : read(selected);
    event.detail.values = Object.fromEntries(fields.map((f) => [f.name,
      draft && typeof draft[f.name] === 'string' ? draft[f.name] : (saved.dataset[f.name.toLowerCase()] ?? '')]));
  });
  if (form.dataset.completedMonth) {
    write(form.dataset.completedMonth, null);
    // Refreshing after another edit must not replay the success and erase its new draft.
    const url = new URL(window.location.href);
    url.searchParams.delete('done');
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  }
  if (form.dataset.hasError === 'true') {
    remember();
    document.getElementById('manual-error')?.focus();
  } else {
    const selected = form.dataset.completedMonth || form.dataset.selectedMonth || read('selected');
    if (ensureMonth(selected)) month.value = selected;
    active = month.value;
    fill(read(active));
  }
  form.addEventListener('manual:review-state', (event) => { reviewPending = event.detail.pending; notify(); });
  form.addEventListener('input', remember);
  form.addEventListener('change', (event) => {
    if (event.target !== month) { remember(); return; }
    if (month.value === 'earlier') {
      month.value = active;
      otherMonth.value = active.slice(0, 4) + '-' + active.slice(4);
      earlier.showModal();
      otherMonth.focus();
      return;
    }
    if (form.dataset.hasError === 'true') {
      form.dataset.hasError = 'false';
      document.getElementById('manual-error').hidden = true;
    }
    remember();
    active = month.value;
    for (const field of form.querySelectorAll('[aria-invalid]')) field.removeAttribute('aria-invalid');
    fill(read(active));
    write('selected', active);
    const url = new URL(window.location.href);
    url.searchParams.set('month', active);
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  });
  form.addEventListener('manual:select-month', (event) => {
    const selected = event.detail.month;
    if (!ensureMonth(selected)) return;
    if (selected !== month.value) {
      month.value = selected;
      month.dispatchEvent(new Event('change', { bubbles: true }));
    }
    event.detail.accepted = true;
  });
  picker.addEventListener('submit', (event) => {
    event.preventDefault();
    const selection = { month: otherMonth.value.replace('-', ''), accepted: false };
    form.dispatchEvent(new CustomEvent('manual:select-month', { detail: selection }));
    if (selection.accepted) earlier.close();
  });
  discard.addEventListener('click', () => {
    if (!confirm('放棄這個月份尚未儲存的草稿？')) return;
    write(active, null);
    fill(null);
  });
  form.addEventListener('submit', () => { remember(); submitting = true; });
  window.addEventListener('pageshow', () => { submitting = false; });
  window.addEventListener('beforeunload', (event) => {
    if (!submitting && dirty()) { event.preventDefault(); event.returnValue = ''; }
  });
})();
</script>`;
