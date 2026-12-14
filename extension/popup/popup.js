const FIELDS = ['careerProfile', 'geminiApiKey', 'geminiModel', 'localEndpoint', 'localModel'];

const $ = (id) => document.getElementById(id);

function showStatus(msg, isError = false) {
  const el = $('status');
  el.textContent = msg;
  el.className = `status ${isError ? 'err' : 'ok'}`;
}

function formatRunStatus(res) {
  if (!res?.ok) return { text: res?.error || 'Auto-fill failed.', isError: true };
  const via = res.provider === 'gemini' ? `Gemini (${res.model})` : `Local (${res.model})`;
  return { text: `Filled ${res.filled}/${res.total} fields via ${via}.`, isError: false };
}

async function getEnvConfig() {
  try {
    const res = await fetch(chrome.runtime.getURL('config.json'));
    if (res.ok) return await res.json();
  } catch (_err) {
    // config.json is optional; users can configure keys in the popup UI
  }
  return {};
}

async function loadSettings() {
  const [data, envCfg] = await Promise.all([
    chrome.storage.local.get([...FIELDS, 'lastRunResult']),
    getEnvConfig()
  ]);
  for (const key of FIELDS) {
    if (data[key]) $(key).value = data[key];
  }
  if (data.geminiModel === 'gemini-2.5-flash') $('geminiModel').value = envCfg.geminiModel || 'gemini-3.5-flash-lite';
  if (data.localModel === 'qwen2.5:7b-agent') $('localModel').value = envCfg.localModel || 'qwen3.5:4b';
  if (!$('geminiApiKey').value && envCfg.geminiApiKey) $('geminiApiKey').value = envCfg.geminiApiKey;
  if (!$('geminiModel').value) $('geminiModel').value = envCfg.geminiModel || 'gemini-3.5-flash-lite';
  if (!$('localEndpoint').value) $('localEndpoint').value = envCfg.localEndpoint || 'http://localhost:11434/api/chat';
  if (!$('localModel').value) $('localModel').value = envCfg.localModel || 'qwen3.5:4b';

  if (data.lastRunResult && Date.now() - data.lastRunResult.ts < 60000) {
    const s = formatRunStatus(data.lastRunResult);
    showStatus(s.text, s.isError);
  }
}

async function saveSettings() {
  const payload = {};
  for (const key of FIELDS) payload[key] = $(key).value;
  await chrome.storage.local.set(payload);
  showStatus('Settings saved.');
}

$('importMd').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  $('careerProfile').value = await file.text();
  await saveSettings();
  showStatus(`Imported ${file.name}`);
});

$('saveBtn').addEventListener('click', saveSettings);

$('fillBtn').addEventListener('click', async () => {
  const btn = $('fillBtn');
  if (btn.disabled) return;
  btn.disabled = true;
  showStatus('Scanning & filling form...');
  try {
    await saveSettings();
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error('No active tab found.');
    await chrome.runtime.sendMessage({
      type: 'LOG_EVENT',
      entry: { source: 'popup', level: 'info', event: 'POPUP_AUTOFILL_CLICK', data: { tabId: tab.id, url: tab.url, title: tab.title } }
    }).catch(() => {});
    if (/^(chrome|edge|about|chrome-extension):/i.test(tab.url || '')) {
      throw new Error('Cannot auto-fill browser internal pages.');
    }
    const res = await chrome.runtime.sendMessage({
      type: 'START_TAB_AUTOFILL',
      tabId: tab.id,
      pageContext: { url: tab.url || '', title: tab.title || '' }
    });
    const s = formatRunStatus(res);
    showStatus(s.text, s.isError);
  } catch (err) {
    await chrome.runtime.sendMessage({
      type: 'LOG_EVENT',
      entry: { source: 'popup', level: 'error', event: 'POPUP_AUTOFILL_ERROR', data: { error: err.message } }
    }).catch(() => {});
    showStatus(err.message, true);
  } finally {
    btn.disabled = false;
    await renderLogs();
  }
});

async function renderLogs() {
  const res = await chrome.runtime.sendMessage({ type: 'GET_LOGS' });
  const logs = res?.logs || [];
  if (!logs.length) {
    $('logsView').textContent = 'No logs yet.';
    return;
  }
  $('logsView').textContent = logs
    .slice(-50)
    .reverse()
    .map((l) => `[${l.ts.slice(11, 19)}] ${l.level.toUpperCase()} ${l.source}:${l.event} ${l.data ? JSON.stringify(l.data) : ''}`)
    .join('\n');
}

$('logsDetails').addEventListener('toggle', () => {
  if ($('logsDetails').open) renderLogs();
});
$('refreshLogsBtn').addEventListener('click', renderLogs);
$('clearLogsBtn').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'CLEAR_LOGS' });
  renderLogs();
});
$('exportLogsBtn').addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({ type: 'GET_LOGS' });
  const blob = new Blob([JSON.stringify(res?.logs || [], null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `careerfill-logs-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  a.click();
  URL.revokeObjectURL(url);
});

loadSettings();
