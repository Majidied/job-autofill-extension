# CareerFill AI — Job Application Auto-Fill Extension

Chrome Extension (Manifest V3) that scans job application forms across frames and Shadow DOMs, maps form fields against your Markdown career profile (`career-profile.md`), and fills them using **Google Gemini** (primary) with automatic fallback to a **local LLM** (**Ollama** or **LiteLLM / OpenAI-compatible** endpoint).

---

## Architecture

- **`extension/manifest.json`** — MV3 manifest (`storage`, `activeTab`, `scripting`, `tabs`; host permissions for Gemini API, `localhost:11434`, `localhost:4000`, and `*://*/*`).
- **`extension/content.js`** — Injected into all frames:
  - Traverses open Shadow DOM (`querySelectorAllDeep`) to detect visible inputs, textareas, `<select>`, radio groups, checkboxes, `contenteditable` editors, and ARIA comboboxes.
  - Highlights `<input type="file">` elements with a blue dashed border (browsers block programmatic file attachment for security).
  - Dispatches native value setters and `input`/`change`/`blur` events so React, Vue, and Angular forms register updates.
- **`extension/background.js`** — Service worker orchestrating:
  - Multi-frame scanning (skipping CAPTCHA/ad iframes: hCaptcha, reCAPTCHA, Turnstile, DoubleClick, Google Ads).
  - Prompt construction and JSON response parsing.
  - Primary provider: Gemini (`gemini-3.5-flash-lite`, with fallback to `gemini-3.5-flash` and `gemini-3.1-flash-lite` on 404/503).
  - Secondary provider: Local Ollama (`/api/chat`) or OpenAI-compatible/LiteLLM (`/v1/chat/completions`).
  - Rolling in-extension debug logs (`MAX_LOGS = 300`) stored in `chrome.storage.local`.
- **`extension/popup/`** — Extension popup UI for importing/editing your career profile, configuring model settings, running **Auto-Fill Page**, and inspecting/exporting debug logs.
- **`scripts/sync-env.mjs`** — Zero-dependency Node script that reads `.env` and generates `extension/config.json` (both gitignored) so no API keys are hardcoded in source control.

---

## Prerequisites

- **Google Chrome** or **Chromium-based browser** (Edge, Brave, etc.)
- **Node.js** (v18+ recommended, used only by `scripts/sync-env.mjs` to generate `extension/config.json` from `.env`)
- **Primary AI Provider**: A [Google Gemini API key](https://aistudio.google.com/apikey)
- **Secondary AI Provider (Optional, local fallback)**:
  - [Ollama](https://ollama.com/) running at `http://localhost:11434` (e.g. `ollama pull qwen3.5:4b`), **or**
  - [LiteLLM Proxy](https://docs.litellm.ai/) running at `http://localhost:4000`

---

## Step-by-Step Setup (Zero to Production)

### 1. Clone the repository

```bash
git clone <your-repo-url>
cd job-autofill-extension
```

### 2. Create your `.env` file

Copy the template and add your keys (never commit `.env`):

```bash
cp .env.example .env
```

Edit `.env`:

```env
# Primary Cloud Provider (Google Gemini API)
GEMINI_API_KEY=your_gemini_api_key_here
GEMINI_MODEL=gemini-3.5-flash-lite

# Secondary Local Fallback (Ollama or LiteLLM)
LOCAL_ENDPOINT=http://localhost:11434/api/chat
LOCAL_MODEL=qwen3.5:4b
LOCAL_API_KEY=
```

> **Using LiteLLM instead of Ollama directly?**
> Set `LOCAL_ENDPOINT=http://localhost:4000/v1/chat/completions`, set `LOCAL_MODEL` to your LiteLLM model alias, and set `LOCAL_API_KEY=sk-litellm` (or your proxy key).

### 3. Generate `extension/config.json` from `.env`

Run the sync script so the extension reads your `.env` defaults without hardcoding secrets:

```bash
node scripts/sync-env.mjs
```

This creates `extension/config.json` (gitignored). Re-run this command whenever you update `.env`, then reload the extension in `chrome://extensions`.

> **Alternative (No `.env` / Node required):** Skip steps 2–3, load `extension/` in Chrome, open the popup, expand **Model Settings**, and paste your Gemini API key directly into the UI (saved in `chrome.storage.local`).

### 4. Prepare your Career Profile

Copy the example profile and fill in your real details:

```bash
cp career-profile.example.md career-profile.md
```

Edit `career-profile.md` with your contact info, work authorization, experience, education, skills, and standard application answers. (`career-profile.md` is gitignored to protect your personal data.)

### 5. (Optional) Start Local Fallback Model

If using Ollama as fallback when Gemini is unavailable or rate-limited:

```bash
ollama pull qwen3.5:4b
ollama serve
```

> **Note for Chrome extensions calling local Ollama:** If Ollama rejects extension requests with `403 Forbidden` due to origin checks, start Ollama with `OLLAMA_ORIGINS="chrome-extension://*"`.

### 6. Load the Extension in Chrome

1. Open `chrome://extensions` in Chrome.
2. Toggle **Developer mode** ON (top-right).
3. Click **Load unpacked**.
4. Select the `extension/` directory inside this repository.
5. Pin **CareerFill AI** from the Chrome toolbar puzzle icon.

### 7. Configure & Verify

1. Click the **CareerFill AI** icon in the toolbar.
2. Click **Import .md** and select your `career-profile.md` (or paste its contents).
3. Expand **Model Settings** to confirm your `Gemini API Key` and `Local Model Endpoint` are populated from `config.json`.
4. Click **Save Settings**.

---

## Usage

1. Navigate to any job application page (Workday, Greenhouse, Lever, Ashby, LinkedIn Easy Apply, etc.).
2. Click **CareerFill AI** -> **Auto-Fill Page**.
3. Review the filled fields and manually attach your resume/CV to any `<input type="file">` highlighted with a blue dashed border.
4. If something does not fill as expected, expand **Debug Logs** in the popup to inspect scan counts, provider latency, and errors, or click **Export JSON** to download logs.

---

## Packaging for Production Distribution

To bundle the extension for internal distribution or Chrome Web Store submission (excluding local secrets):

```bash
# Ensure no personal config.json is bundled if distributing publicly
rm -f extension/config.json
zip -r careerfill-ai.zip extension/
```

For personal production use with `.env` pre-configured, keep `extension/config.json` generated via `node scripts/sync-env.mjs` and load `extension/` unpacked.

---

## Security & Privacy

- `.env`, `extension/config.json`, and `career-profile.md` are all listed in `.gitignore`.
- API keys are never committed to Git.
- Password inputs (`<input type="password">`) are skipped automatically during form scanning.
- CAPTCHA and ad iframes are excluded from frame scanning.
