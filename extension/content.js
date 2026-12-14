(() => {
  if (window.__careerFillLoaded) return;
  if (/hcaptcha\.com|recaptcha|challenges\.cloudflare\.com/i.test(window.location.hostname)) return;
  window.__careerFillLoaded = true;

  const SKIP_INPUT_TYPES = new Set(['hidden', 'submit', 'button', 'reset', 'image', 'password']);
  const scanRegistries = new Map();
  let scanSeq = 0;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function cleanText(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }

  function normalize(s) {
    return String(s || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function isVisible(el) {
    if (!el || el.disabled || el.getAttribute('aria-hidden') === 'true') return false;
    const win = el.ownerDocument?.defaultView || window;
    const style = win.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 || rect.height > 0;
  }

  function querySelectorAllDeep(selector, root = document, seen = new Set()) {
    const results = [];
    if (!root || seen.has(root)) return results;
    seen.add(root);
    try {
      results.push(...root.querySelectorAll(selector));
    } catch (_err) {
      // Ignore invalid selector contexts
    }
    const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (const el of all) {
      if (el.shadowRoot) {
        results.push(...querySelectorAllDeep(selector, el.shadowRoot, seen));
      }
    }
    return results;
  }

  function resolveIdText(el, idAttr) {
    const ids = (el.getAttribute(idAttr) || '').trim().split(/\s+/).filter(Boolean);
    if (!ids.length) return '';
    const root = el.getRootNode?.() || document;
    const doc = el.ownerDocument || document;
    const parts = ids.map((id) => {
      const escaped = `#${CSS.escape(id)}`;
      const node = (root.querySelector && root.querySelector(escaped)) || doc.getElementById(id);
      return node?.innerText || '';
    });
    return cleanText(parts.join(' '));
  }

  function getLabel(el) {
    const root = el.getRootNode?.() || document;
    const doc = el.ownerDocument || document;

    if (el.id) {
      const sel = `label[for="${CSS.escape(el.id)}"]`;
      const lbl = (root.querySelector && root.querySelector(sel)) || doc.querySelector(sel);
      if (lbl && cleanText(lbl.innerText)) return cleanText(lbl.innerText);
    }

    const parentLabel = el.closest('label');
    if (parentLabel && cleanText(parentLabel.innerText)) return cleanText(parentLabel.innerText);

    const ariaLabel = cleanText(el.getAttribute('aria-label'));
    if (ariaLabel) return ariaLabel;

    const labelledBy = resolveIdText(el, 'aria-labelledby');
    if (labelledBy) return labelledBy;

    const prev = el.previousElementSibling;
    if (prev && /^(LABEL|SPAN|DIV|STRONG|P|DT)$/i.test(prev.tagName)) {
      const t = cleanText(prev.innerText);
      if (t && t.length < 180) return t;
    }

    let cur = el.parentElement;
    for (let depth = 0; cur && depth < 4; depth++) {
      const controlCount = cur.querySelectorAll('input:not([type="hidden"]), textarea, select, [role="combobox"]').length;
      if (controlCount > 2) break;
      const heading = cur.querySelector('label, legend, .label, [class*="label" i], h1, h2, h3, h4, p, th, span');
      if (heading && !heading.contains(el) && !el.contains(heading)) {
        const t = cleanText(heading.innerText);
        if (t && t.length < 180) return t;
      }
      cur = cur.parentElement;
    }

    const describedBy = resolveIdText(el, 'aria-describedby');
    if (describedBy && describedBy.length < 180) return describedBy;

    return cleanText(el.getAttribute('title') || el.placeholder || el.name || el.id || '');
  }

  function setNativeValue(el, value, { blur = true } = {}) {
    const win = el.ownerDocument?.defaultView || window;
    const tag = el.tagName.toUpperCase();
    const proto = tag === 'TEXTAREA'
      ? win.HTMLTextAreaElement.prototype
      : tag === 'SELECT'
        ? win.HTMLSelectElement.prototype
        : win.HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && descriptor.set) {
      descriptor.set.call(el, value);
    } else {
      el.value = value;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    if (blur) el.dispatchEvent(new Event('blur', { bubbles: true }));
  }

  function bestOptionMatch(options, target) {
    if (target == null) return null;
    const tNorm = normalize(target);
    if (!tNorm) return null;

    for (const opt of options) {
      const oText = normalize(opt.text);
      const oVal = normalize(opt.value);
      if (oText === tNorm || (oVal && oVal === tNorm)) return opt;
    }

    if (tNorm.length >= 2) {
      for (const opt of options) {
        const oText = normalize(opt.text);
        if (oText && (oText.includes(tNorm) || tNorm.includes(oText))) return opt;
      }
    }

    const tWords = new Set(tNorm.split(' ').filter((w) => w.length >= 2));
    if (tWords.size > 0) {
      let best = null;
      let bestScore = 0;
      for (const opt of options) {
        const oWords = normalize(opt.text).split(' ').filter((w) => w.length >= 2);
        if (!oWords.length) continue;
        const overlap = oWords.filter((w) => tWords.has(w)).length;
        const score = overlap / Math.max(tWords.size, oWords.length);
        if (score > bestScore && score >= 0.5) {
          bestScore = score;
          best = opt;
        }
      }
      if (best) return best;
    }

    return null;
  }

  function extractComboboxOptions(el) {
    const doc = el.ownerDocument || document;
    const options = [];
    const listId = el.getAttribute('list');
    if (listId) {
      const dl = doc.getElementById(listId);
      if (dl) {
        options.push(...Array.from(dl.querySelectorAll('option')).map((o) => cleanText(o.value || o.text)));
      }
    }
    const ctrlIds = (el.getAttribute('aria-controls') || el.getAttribute('aria-owns') || '').trim().split(/\s+/).filter(Boolean);
    for (const cid of ctrlIds) {
      const lb = doc.getElementById(cid);
      if (lb) {
        options.push(...Array.from(lb.querySelectorAll('[role="option"], li')).map((o) => cleanText(o.innerText)));
      }
    }
    return options.filter(Boolean).slice(0, 60);
  }

  function scanFields() {
    const fields = [];
    const registry = new Map();
    const seenEls = new WeakSet();
    const skipped = [];
    let idx = 0;

    logEvent('info', 'SCAN_START', {
      url: window.location.href,
      title: document.title,
      rawInputs: document.querySelectorAll('input, textarea, select').length,
      rawContentEditable: document.querySelectorAll('[contenteditable="true"]').length,
      rawCombobox: document.querySelectorAll('[role="combobox"], [aria-haspopup="listbox"]').length
    });

    // 1. Radio groups
    const radioGroups = new Map();
    querySelectorAllDeep('input[type="radio"]').forEach((el) => {
      if (!isVisible(el)) return;
      seenEls.add(el);
      const key = el.name || `__anon_radio_${idx++}`;
      if (!radioGroups.has(key)) radioGroups.set(key, []);
      radioGroups.get(key).push(el);
    });

    for (const [groupName, radios] of radioGroups.entries()) {
      const id = `cf_${idx++}`;
      const options = radios.map((r) => getLabel(r) || r.value).filter(Boolean);
      const fieldset = radios[0].closest('fieldset, [role="radiogroup"], div');
      const groupLabel = fieldset ? cleanText(fieldset.querySelector('legend, label, p, span')?.innerText) : groupName;
      const label = groupLabel || groupName;
      fields.push({ id, kind: 'radio', label, options, required: radios.some((r) => r.required) });
      registry.set(id, { kind: 'radio', label, els: radios });
    }

    // 2. Standard inputs, textareas, selects
    querySelectorAllDeep('input, textarea, select').forEach((el) => {
      if (seenEls.has(el)) return;
      if (!isVisible(el)) {
        skipped.push({ tag: el.tagName, type: el.type || '', name: el.name || el.id || '', reason: 'not-visible-or-disabled' });
        return;
      }
      const tag = el.tagName.toLowerCase();
      const type = (el.type || '').toLowerCase();
      if (tag === 'input' && (SKIP_INPUT_TYPES.has(type) || type === 'radio')) {
        skipped.push({ tag, type, name: el.name || el.id || '', reason: 'skip-type' });
        return;
      }

      if (type === 'file') {
        seenEls.add(el);
        el.style.outline = '2px dashed #2563eb';
        el.title = 'CareerFill AI: Please attach your resume/file manually (browser security restriction).';
        return;
      }

      seenEls.add(el);
      const id = `cf_${idx++}`;
      const label = getLabel(el);

      if (tag === 'select') {
        const options = Array.from(el.options)
          .filter((o) => o.value !== '' && !o.disabled)
          .map((o) => cleanText(o.text));
        fields.push({ id, kind: 'select', label, options, required: el.required });
        registry.set(id, { kind: 'select', label, el });
        return;
      }

      if (type === 'checkbox') {
        fields.push({ id, kind: 'checkbox', label, required: el.required });
        registry.set(id, { kind: 'checkbox', label, el });
        return;
      }

      if (el.getAttribute('role') === 'combobox' || el.getAttribute('aria-haspopup') === 'listbox' || el.getAttribute('list')) {
        const options = extractComboboxOptions(el);
        fields.push({ id, kind: 'combobox', label, ...(options.length ? { options } : {}), required: el.required });
        registry.set(id, { kind: 'combobox', label, el });
        return;
      }

      const kind = tag === 'textarea' ? 'textarea' : type || 'text';
      fields.push({ id, kind, label, placeholder: el.placeholder || '', required: el.required });
      registry.set(id, { kind, label, el });
    });

    // 3. Contenteditable rich text editors
    querySelectorAllDeep('[contenteditable="true"]').forEach((el) => {
      if (seenEls.has(el) || !isVisible(el)) return;
      seenEls.add(el);
      const id = `cf_${idx++}`;
      const label = getLabel(el);
      fields.push({ id, kind: 'contenteditable', label });
      registry.set(id, { kind: 'contenteditable', label, el });
    });

    // 4. Custom ARIA comboboxes (non-input/non-select wrappers)
    querySelectorAllDeep('[role="combobox"], [aria-haspopup="listbox"]').forEach((el) => {
      if (seenEls.has(el) || !isVisible(el) || el.tagName.toLowerCase() === 'select') return;
      seenEls.add(el);
      const id = `cf_${idx++}`;
      const label = getLabel(el);
      const options = extractComboboxOptions(el);
      fields.push({ id, kind: 'combobox', label, ...(options.length ? { options } : {}) });
      registry.set(id, { kind: 'combobox', label, el });
    });

    logEvent('info', 'SCAN_SUMMARY', {
      url: window.location.href,
      detected: fields.length,
      skippedCount: skipped.length,
      skippedSample: skipped.slice(0, 15)
    });
    return { fields, registry };
  }

  function clickElement(el) {
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
    el.click();
  }

  function collectVisibleListboxOptions(el) {
    const doc = el.ownerDocument || document;
    const ctrlIds = (el.getAttribute('aria-controls') || el.getAttribute('aria-owns') || '').trim().split(/\s+/).filter(Boolean);
    const containers = ctrlIds.map((cid) => doc.getElementById(cid)).filter(Boolean);
    const nodes = [];

    for (const c of containers) {
      nodes.push(...c.querySelectorAll('[role="option"], li'));
    }
    if (!nodes.length) {
      nodes.push(
        ...doc.querySelectorAll(
          '[role="listbox"] [role="option"], [role="option"], .select2-results__option:not(.select2-results__message), ul[role="listbox"] li, .dropdown-menu.show .dropdown-item'
        )
      );
    }

    return nodes
      .filter((n) => isVisible(n) && n.getAttribute('aria-disabled') !== 'true')
      .map((n) => ({ el: n, text: cleanText(n.innerText), value: n.getAttribute('data-value') || cleanText(n.innerText) }))
      .filter((o) => o.text);
  }

  async function applyCombobox(el, value) {
    const doc = el.ownerDocument || document;
    const textVal = String(value);

    el.focus();
    clickElement(el);
    await sleep(120);

    const searchInput = el.tagName.toLowerCase() === 'input'
      ? el
      : Array.from(doc.querySelectorAll('.select2-search__field, [role="listbox"] input, [role="dialog"] input, input[aria-autocomplete]')).find(isVisible);

    if (searchInput) {
      searchInput.focus();
      setNativeValue(searchInput, textVal, { blur: false });
      searchInput.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'a' }));
      await sleep(220);
    }

    const opts = collectVisibleListboxOptions(el);
    const match = bestOptionMatch(opts, textVal);
    if (match?.el) {
      match.el.scrollIntoView({ block: 'nearest' });
      clickElement(match.el);
      await sleep(60);
      return { ok: true };
    }

    if (el.tagName.toLowerCase() === 'input' && textVal.trim()) {
      el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', code: 'Enter' }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
      return { ok: Boolean(el.value && el.value.trim()), reason: el.value?.trim() ? undefined : 'value_cleared_on_blur' };
    }

    doc.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape', code: 'Escape' }));
    return { ok: false, reason: opts.length ? 'no_option_match' : 'no_listbox_options' };
  }

  function logEvent(level, event, data) {
    chrome.runtime.sendMessage({ type: 'LOG_EVENT', entry: { source: 'content', level, event, data } }).catch(() => {});
  }

  async function applyAnswers(answers, registry) {
    let filled = 0;
    const failed = [];
    for (const [id, value] of Object.entries(answers || {})) {
      if (value === null || value === undefined || value === '') continue;
      const entry = registry.get(id);
      if (!entry) continue;

      try {
        if (entry.kind === 'select') {
          const match = bestOptionMatch(Array.from(entry.el.options).filter((o) => o.value !== '' && !o.disabled), value);
          if (match) {
            setNativeValue(entry.el, match.value);
            filled++;
          } else {
            failed.push({ id, kind: 'select', label: entry.label, reason: 'no_option_match', value });
          }
        } else if (entry.kind === 'radio') {
          const target = normalize(value);
          const match = entry.els.find((r) => {
            const lbl = normalize(getLabel(r));
            const val = normalize(r.value);
            return lbl === target || val === target || (target.length >= 2 && (lbl.includes(target) || target.includes(lbl)));
          });
          if (match) {
            match.click();
            match.checked = true;
            match.dispatchEvent(new Event('change', { bubbles: true }));
            filled++;
          } else {
            failed.push({ id, kind: 'radio', label: entry.label, reason: 'no_option_match', value });
          }
        } else if (entry.kind === 'checkbox') {
          const s = String(value).trim().toLowerCase();
          const want = value === true || s === 'true' || s === 'yes' || s === 'oui' || s === '1';
          if (entry.el.checked !== want) entry.el.click();
          filled++;
        } else if (entry.kind === 'contenteditable') {
          entry.el.focus();
          entry.el.innerText = String(value);
          entry.el.dispatchEvent(new Event('input', { bubbles: true }));
          entry.el.dispatchEvent(new Event('blur', { bubbles: true }));
          filled++;
        } else if (entry.kind === 'combobox') {
          const res = await applyCombobox(entry.el, value);
          if (res.ok) {
            filled++;
          } else {
            failed.push({ id, kind: 'combobox', label: entry.label, reason: res.reason, value });
          }
        } else {
          setNativeValue(entry.el, String(value));
          filled++;
        }
      } catch (err) {
        failed.push({ id, kind: entry.kind, label: entry.label, reason: err.message });
      }
    }
    if (failed.length) {
      logEvent('warn', 'FILL_PARTIAL_FAIL', { failed });
    }
    return { filled, failed };
  }

  async function runAutofill() {
    const t0 = Date.now();
    const { fields, registry } = scanFields();
    logEvent('info', 'SCAN_DONE', { url: location.href, count: fields.length, kinds: fields.map((f) => f.kind) });
    if (fields.length === 0) {
      return { ok: false, error: 'No fillable form fields detected on this page.' };
    }
    const resp = await chrome.runtime.sendMessage({
      type: 'AUTOFILL_FIELDS',
      fields,
      pageContext: { title: document.title, url: location.href }
    });
    if (!resp?.ok) {
      logEvent('error', 'AUTOFILL_ABORT', { error: resp?.error });
      return resp;
    }
    const { filled } = await applyAnswers(resp.answers, registry);
    logEvent('info', 'FILL_DONE', { url: location.href, filled, total: fields.length, provider: resp.provider, model: resp.model, ms: Date.now() - t0 });
    return {
      ok: true,
      total: fields.length,
      filled,
      provider: resp.provider,
      model: resp.model,
      fallbackReason: resp.fallbackReason
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'SCAN_FIELDS') {
      try {
        const { fields, registry } = scanFields();
        const scanToken = `scan_${Date.now()}_${++scanSeq}`;
        scanRegistries.clear();
        scanRegistries.set(scanToken, registry);
        logEvent('info', 'SCAN_DONE', { url: location.href, count: fields.length, kinds: fields.map((f) => f.kind) });
        sendResponse({ ok: true, scanToken, url: location.href, title: document.title, fields });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
      return false;
    }
    if (msg?.type === 'APPLY_ANSWERS') {
      const registry = scanRegistries.get(msg.scanToken);
      if (!registry) {
        sendResponse({ ok: false, error: 'Scan state expired; please run Auto-Fill again.' });
        return false;
      }
      applyAnswers(msg.answers, registry)
        .then(({ filled, failed }) => sendResponse({ ok: true, filled, failedCount: failed.length }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }
    if (msg?.type === 'RUN_AUTOFILL') {
      runAutofill()
        .then(sendResponse)
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }
  });
})();
