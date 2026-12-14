const BASE_DEFAULTS = {
  geminiApiKey: '',
  geminiModel: 'gemini-3.5-flash-lite',
  localEndpoint: 'http://localhost:11434/api/chat',
  localModel: 'qwen3.5:4b',
  localApiKey: ''
};

let envConfigPromise = null;
function getEnvConfig() {
  if (!envConfigPromise) {
    envConfigPromise = fetch(chrome.runtime.getURL('config.json'))
      .then((res) => (res.ok ? res.json() : {}))
      .then((json) => ({ ...BASE_DEFAULTS, ...json }))
      .catch(() => ({ ...BASE_DEFAULTS }));
  }
  return envConfigPromise;
}

const MAX_LOGS = 300;
const SKIP_FRAME_RE = /hcaptcha\.com|recaptcha|challenges\.cloudflare\.com|turnstile|doubleclick\.net|googlesyndication|googletagmanager/i;
const GEMINI_FALLBACKS = ['gemini-3.5-flash', 'gemini-3.1-flash-lite'];
const activeTabRuns = new Map();

let logChain = Promise.resolve();

function appendLog(entry) {
  logChain = logChain.then(async () => {
    try {
      const { extensionLogs = [] } = await chrome.storage.local.get('extensionLogs');
      extensionLogs.push({
        ts: new Date().toISOString(),
        source: entry.source || 'background',
        level: entry.level || 'info',
        event: entry.event || 'LOG',
        data: entry.data ?? null
      });
      if (extensionLogs.length > MAX_LOGS) {
        extensionLogs.splice(0, extensionLogs.length - MAX_LOGS);
      }
      await chrome.storage.local.set({ extensionLogs });
    } catch (_err) {
      // Never break execution if logging fails
    }
  });
  return logChain;
}

function buildPrompt(fields, careerProfile, pageContext) {
  return [
    'You are a precise job-application auto-fill engine.',
    'Given the candidate career profile (Markdown) and a list of form fields, return ONLY a JSON object mapping each field "id" to the best value.',
    '',
    'Rules:',
    '- Return valid JSON only: { "<field_id>": <value>, ... }',
    '- Fill as many matching fields as possible grounded in the career profile.',
    '- For select / radio / combobox fields with "options", return the EXACT matching string from "options" (or closest matching option text).',
    '- For combobox fields without options, return the concise standard value (country, city, degree, skill, etc.) matching the form language.',
    '- For checkbox fields: return boolean true/false for single checkboxes, or an array of matching option strings for multi-select checkbox groups.',
    '- For date fields: use YYYY-MM-DD format.',
    '- For number / range fields: return a plain number or numeric string.',
    '- For open-ended textareas: write concise, tailored, professional answers in the language of the form, grounded in the career profile.',
    '- Only omit a field or return null when the profile has no relevant info and the field is optional. Never invent fake credentials.',
    '',
    `Page Title: ${pageContext?.title || ''}`,
    `Page URL: ${pageContext?.url || ''}`,
    '',
    '=== CAREER PROFILE (MARKDOWN) ===',
    careerProfile || '(empty)',
    '',
    '=== FORM FIELDS (JSON) ===',
    JSON.stringify(fields)
  ].join('\n');
}

function extractJson(text) {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  try {
    return JSON.parse(cleaned);
  } catch (_err) {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw _err;
  }
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function callGeminiOnce(prompt, apiKey, model) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetchWithTimeout(
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json'
        }
      })
    },
    25000
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) throw new Error('Gemini returned empty response');
  return extractJson(text);
}

async function callLocalModel(prompt, endpoint, model, apiKey) {
  const isOpenAI = endpoint.includes('/v1/chat/completions');
  const headers = { 'Content-Type': 'application/json' };
  if (isOpenAI && apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

  const isThinkingModel = /qwen3|deepseek|r1|thinking/i.test(model);
  const body = isOpenAI
    ? {
        model,
        temperature: 0.1,
        messages: [{ role: 'user', content: prompt }]
      }
    : {
        model,
        stream: false,
        format: 'json',
        ...(isThinkingModel ? { think: false } : {}),
        options: { temperature: 0.1 },
        messages: [{ role: 'user', content: prompt }]
      };

  const res = await fetchWithTimeout(
    endpoint,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    },
    60000
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Local model HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }
  const data = await res.json();
  const text = isOpenAI
    ? data?.choices?.[0]?.message?.content
    : data?.message?.content || data?.response;
  if (!text) throw new Error('Local model returned empty response');
  return extractJson(text);
}

async function handleAutofill(fields, pageContext) {
  const cfg = await chrome.storage.local.get([
    'careerProfile',
    'geminiApiKey',
    'geminiModel',
    'localEndpoint',
    'localModel',
    'localApiKey'
  ]);

  if (!cfg.careerProfile || !cfg.careerProfile.trim()) {
    return { ok: false, error: 'Career profile is empty. Open the extension popup and add your career-profile.md.' };
  }

  const defaults = await getEnvConfig();
  let geminiModel = cfg.geminiModel || defaults.geminiModel;
  if (geminiModel === 'gemini-2.5-flash') geminiModel = defaults.geminiModel;
  const geminiApiKey = (cfg.geminiApiKey || defaults.geminiApiKey || '').trim();
  const localEndpoint = cfg.localEndpoint || defaults.localEndpoint;
  let localModel = cfg.localModel || defaults.localModel;
  if (localModel === 'qwen2.5:7b-agent') localModel = defaults.localModel;
  const localApiKey = cfg.localApiKey || defaults.localApiKey;

  const prompt = buildPrompt(fields, cfg.careerProfile, pageContext);
  let fallbackReason = null;

  if (geminiApiKey) {
    const candidates = [geminiModel, ...GEMINI_FALLBACKS].filter((m, i, arr) => m && arr.indexOf(m) === i);
    for (const model of candidates) {
      const t0 = Date.now();
      await appendLog({ source: 'background', level: 'info', event: 'LLM_GEMINI_TRY', data: { model, fields: fields.length } });
      try {
        const answers = await callGeminiOnce(prompt, geminiApiKey, model);
        await appendLog({
          source: 'background',
          level: 'info',
          event: 'LLM_GEMINI_OK',
          data: { model, ms: Date.now() - t0, answered: Object.keys(answers || {}).length }
        });
        return { ok: true, answers, provider: 'gemini', model };
      } catch (err) {
        fallbackReason = err.message;
        await appendLog({
          source: 'background',
          level: 'warn',
          event: 'LLM_GEMINI_FAIL',
          data: { model, ms: Date.now() - t0, error: fallbackReason }
        });
        // Retry next Gemini model only for transient availability or deprecated model IDs
        if (err.status !== 503 && err.status !== 404) break;
      }
    }
  } else {
    fallbackReason = 'No Gemini API key configured';
    await appendLog({ source: 'background', level: 'warn', event: 'LLM_GEMINI_SKIP', data: { reason: fallbackReason } });
  }

  const t1 = Date.now();
  await appendLog({ source: 'background', level: 'info', event: 'LLM_LOCAL_TRY', data: { model: localModel, endpoint: localEndpoint } });
  try {
    const answers = await callLocalModel(prompt, localEndpoint, localModel, localApiKey);
    await appendLog({
      source: 'background',
      level: 'info',
      event: 'LLM_LOCAL_OK',
      data: { model: localModel, ms: Date.now() - t1, answered: Object.keys(answers || {}).length }
    });
    return { ok: true, answers, provider: 'local', model: localModel, fallbackReason };
  } catch (err) {
    await appendLog({
      source: 'background',
      level: 'error',
      event: 'LLM_LOCAL_FAIL',
      data: { model: localModel, ms: Date.now() - t1, error: err.message }
    });
    return {
      ok: false,
      error: `Primary (Gemini) failed: ${fallbackReason}. Secondary (Local) failed: ${err.message}`
    };
  }
}

async function scanFrame(tabId, frameId) {
  try {
    return await chrome.tabs.sendMessage(tabId, { type: 'SCAN_FIELDS' }, { frameId });
  } catch (err) {
    const msg = String(err?.message || '');
    if (!msg.includes('Receiving end does not exist') && !msg.includes('Could not establish connection')) {
      throw err;
    }
    await appendLog({ source: 'background', level: 'warn', event: 'CONTENT_INJECT_RETRY', data: { tabId, frameId } });
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: ['content.js'] });
    return await chrome.tabs.sendMessage(tabId, { type: 'SCAN_FIELDS' }, { frameId });
  }
}

async function runTabAutofill(tabId, pageMeta) {
  const t0 = Date.now();
  let frameResults = [];
  try {
    frameResults = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => ({ href: location.href })
    });
  } catch (err) {
    await appendLog({ source: 'background', level: 'error', event: 'FRAME_ENUM_FAIL', data: { tabId, error: err.message } });
    throw new Error(`Cannot inspect page frames: ${err.message}`);
  }

  const targetFrames = frameResults.filter((fr) => {
    const href = fr?.result?.href || '';
    return href && !SKIP_FRAME_RE.test(href);
  });

  const frameScans = [];
  const allFields = [];

  for (const fr of targetFrames) {
    const frameId = fr.frameId;
    try {
      const scan = await scanFrame(tabId, frameId);
      if (scan?.ok && Array.isArray(scan.fields) && scan.fields.length > 0) {
        frameScans.push({ frameId, scanToken: scan.scanToken, url: scan.url, count: scan.fields.length });
        for (const f of scan.fields) {
          allFields.push({ ...f, id: `f${frameId}__${f.id}` });
        }
      }
    } catch (err) {
      await appendLog({
        source: 'background',
        level: 'warn',
        event: 'FRAME_SCAN_FAIL',
        data: { frameId, url: fr?.result?.href, error: err.message }
      });
    }
  }

  await appendLog({
    source: 'background',
    level: 'info',
    event: 'TAB_SCAN_TOTAL',
    data: {
      tabId,
      framesScanned: targetFrames.length,
      framesWithFields: frameScans.length,
      totalFields: allFields.length,
      kinds: allFields.map((f) => f.kind)
    }
  });

  if (allFields.length === 0) {
    const result = { ok: false, error: 'No fillable form fields detected on this page.' };
    await chrome.storage.local.set({ lastRunResult: { ...result, ts: Date.now() } });
    return result;
  }

  const llmResp = await handleAutofill(allFields, {
    title: pageMeta?.title || '',
    url: pageMeta?.url || ''
  });

  if (!llmResp?.ok) {
    await appendLog({ source: 'background', level: 'error', event: 'AUTOFILL_ABORT', data: { error: llmResp?.error } });
    const result = { ok: false, error: llmResp?.error || 'Auto-fill failed.' };
    await chrome.storage.local.set({ lastRunResult: { ...result, ts: Date.now() } });
    return result;
  }

  let totalFilled = 0;
  for (const fs of frameScans) {
    const prefix = `f${fs.frameId}__`;
    const frameAnswers = {};
    for (const [k, v] of Object.entries(llmResp.answers || {})) {
      if (k.startsWith(prefix)) {
        frameAnswers[k.slice(prefix.length)] = v;
      }
    }
    if (Object.keys(frameAnswers).length === 0) continue;
    try {
      const applyResp = await chrome.tabs.sendMessage(
        tabId,
        { type: 'APPLY_ANSWERS', scanToken: fs.scanToken, answers: frameAnswers },
        { frameId: fs.frameId }
      );
      if (applyResp?.ok) totalFilled += applyResp.filled || 0;
    } catch (err) {
      await appendLog({
        source: 'background',
        level: 'warn',
        event: 'FRAME_APPLY_FAIL',
        data: { frameId: fs.frameId, error: err.message }
      });
    }
  }

  const finalResult = {
    ok: true,
    total: allFields.length,
    filled: totalFilled,
    provider: llmResp.provider,
    model: llmResp.model,
    fallbackReason: llmResp.fallbackReason
  };

  await appendLog({
    source: 'background',
    level: 'info',
    event: 'FILL_DONE',
    data: {
      url: pageMeta?.url || '',
      filled: totalFilled,
      total: allFields.length,
      provider: llmResp.provider,
      model: llmResp.model,
      ms: Date.now() - t0
    }
  });
  await chrome.storage.local.set({ lastRunResult: { ...finalResult, ts: Date.now() } });
  return finalResult;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'START_TAB_AUTOFILL') {
    const tabId = msg.tabId;
    if (!tabId) {
      sendResponse({ ok: false, error: 'Missing tabId' });
      return false;
    }
    let promise = activeTabRuns.get(tabId);
    if (!promise) {
      promise = runTabAutofill(tabId, msg.pageContext).finally(() => activeTabRuns.delete(tabId));
      activeTabRuns.set(tabId, promise);
    }
    promise
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
  if (msg?.type === 'AUTOFILL_FIELDS') {
    handleAutofill(msg.fields, msg.pageContext)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
  if (msg?.type === 'LOG_EVENT') {
    appendLog(msg.entry || {}).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg?.type === 'GET_LOGS') {
    logChain
      .then(() => chrome.storage.local.get('extensionLogs'))
      .then(({ extensionLogs = [] }) => sendResponse({ ok: true, logs: extensionLogs }));
    return true;
  }
  if (msg?.type === 'CLEAR_LOGS') {
    logChain = logChain.then(() => chrome.storage.local.set({ extensionLogs: [] }));
    logChain.then(() => sendResponse({ ok: true }));
    return true;
  }
});
