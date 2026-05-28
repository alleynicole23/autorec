'use strict';

// ── API key management ────────────────────────────────────────────────────────
const KEY_STORAGE = 'autorec_api_key';
function getApiKey() { return localStorage.getItem(KEY_STORAGE) || ''; }
function setApiKey(k) { if (k) localStorage.setItem(KEY_STORAGE, k); else localStorage.removeItem(KEY_STORAGE); }

// ── Constants ────────────────────────────────────────────────────────────────
const STORAGE_KEY = 'autorec_v2';
const STAGE_NAMES = ['', 'Job Intake', 'Boolean Generator', 'Candidate Screener', 'Outreach', 'Clarification', 'Writeup', 'Interview Prep'];
const STAGE_SHORT = ['', 'Job Intake', 'Booleans', 'Screener', 'Outreach', 'Clarify', 'Writeup', 'Interview Prep'];
const BOOL_LABELS = ['Title Search 1', 'Title Search 2', 'Keyword Search 1', 'Keyword Search 2', 'Keyword Search 3'];

// ── State ────────────────────────────────────────────────────────────────────
function createRole(name) {
  return {
    id: crypto.randomUUID(),
    name: name || 'New Search',
    jd: '',
    stages: {
      1: { output: '' },
      2: { outputs: ['', '', '', '', ''] },
      3: { batches: [] },
      4: { output: '' },
      5: { output: '', profile: '' },
      6: { output: '', name: '', title: '', company: '', citizenship: '', comp: '', notes: '' },
      7: { output: '', resume: '', jdOverride: '', hmProfile: '', format: '', hmPrefs: '', priorRounds: '', companyAbout: '', comp: '', logistics: '' }
    }
  };
}

let state = { roles: {}, order: [], activeId: null, activeStage: 1 };

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const saved = JSON.parse(raw);
      state = Object.assign(state, saved);
      // migration: ensure all roles have full stage data
      for (const id of state.order) {
        if (!state.roles[id]) continue;
        const defaults = createRole(state.roles[id].name);
        state.roles[id] = deepMerge(defaults, state.roles[id]);
      }
    }
  } catch (e) { console.warn('State load failed:', e); }

  if (!state.order.length) {
    const r = createRole('Software Engineer');
    state.roles[r.id] = r;
    state.order.push(r.id);
    state.activeId = r.id;
  }
  if (!state.activeId || !state.roles[state.activeId]) {
    state.activeId = state.order[0];
  }
}

function saveState() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (e) {}
}

function deepMerge(defaults, override) {
  const out = Object.assign({}, defaults);
  for (const k of Object.keys(override)) {
    if (override[k] !== null && typeof override[k] === 'object' && !Array.isArray(override[k])) {
      out[k] = deepMerge(defaults[k] || {}, override[k]);
    } else if (override[k] !== undefined) {
      out[k] = override[k];
    }
  }
  return out;
}

function active() { return state.roles[state.activeId]; }

function stageHasOutput(role, n) {
  if (n === 2) return role.stages[2].outputs.some(s => s.trim().length > 0);
  if (n === 3) return role.stages[3].batches.length > 0;
  return (role.stages[n] && role.stages[n].output && role.stages[n].output.trim().length > 0);
}

// ── Stream sequence (cancel stale streams on navigation) ─────────────────────
let streamSeq = 0;

// Two-step approach that works in StackBlitz WebContainers:
// 1. Ask our server to build the prompt (no outbound calls needed server-side)
// 2. Call the Anthropic API directly from the browser
async function streamGenerate(params, { onChunk, onDone, onError }) {
  const mySeq = ++streamSeq;
  const apiKey = getApiKey();

  if (!apiKey) {
    onError('No API key — enter your Anthropic key in the sidebar.');
    return;
  }

  try {
    // Step 1: Get the compiled prompt from our server
    const promptResp = await fetch('/api/prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params)
    });
    if (!promptResp.ok) {
      const err = await promptResp.json().catch(() => ({ error: 'Prompt build failed' }));
      if (streamSeq === mySeq) onError(err.error || 'Prompt build failed');
      return;
    }
    const { prompt } = await promptResp.json();

    // Step 2: Stream directly from the Anthropic API in the browser
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 2000,
        stream: true,
        system: 'You are an expert recruiting assistant. Follow all instructions precisely. Return only the requested output with no additional commentary or preamble.',
        messages: [{ role: 'user', content: prompt }]
      })
    });

    if (!resp.ok) {
      const errData = await resp.json().catch(() => ({ error: { message: 'API request failed' } }));
      if (streamSeq === mySeq) onError(errData.error?.message || `API error ${resp.status}`);
      return;
    }

    // Parse Anthropic's SSE stream format
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const payload = line.slice(6).trim();
        if (!payload) continue;
        try {
          const event = JSON.parse(payload);
          if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
            if (streamSeq === mySeq) onChunk(event.delta.text);
          } else if (event.type === 'message_stop') {
            if (streamSeq === mySeq) onDone();
            return;
          } else if (event.type === 'error') {
            if (streamSeq === mySeq) onError(event.error?.message || 'Stream error');
            return;
          }
        } catch {}
      }
    }
    if (streamSeq === mySeq) onDone();
  } catch (err) {
    if (streamSeq === mySeq) onError(err.message || 'Connection error');
  }
}

async function uploadFile(file) {
  const fd = new FormData();
  fd.append('file', file);
  const resp = await fetch('/api/upload', { method: 'POST', body: fd });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || 'Upload failed');
  return data.text;
}

// ── Helpers ──────────────────────────────────────────────────────────────────
function copyText(text, btn) {
  navigator.clipboard.writeText(text).then(() => {
    if (btn) {
      btn.classList.add('copied');
      btn.textContent = 'Copied!';
      setTimeout(() => {
        btn.classList.remove('copied');
        btn.innerHTML = copyIcon() + ' Copy';
      }, 2000);
    }
    toast('Copied to clipboard');
  });
}

function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 2200);
}

function copyIcon() {
  return `<svg width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
}

function spinnerHtml() {
  return `<span class="dot-pulse"><span></span><span></span><span></span></span> Generating...`;
}

function refinementSection(stageNum, refineBtnId, refineInputId) {
  return `
    <div class="refinement-section">
      <p class="refinement-hint">Describe what to change and hit Refine (or Cmd+Enter).</p>
      <textarea id="${refineInputId}" class="small-textarea" placeholder="e.g. Make the subject line more specific, shorten the bullets..."></textarea>
      <div class="row" style="margin-top:8px">
        <button id="${refineBtnId}" class="btn btn-secondary">Refine</button>
      </div>
    </div>`;
}

function noJdNotice() {
  return `<div class="no-jd-notice">
    <svg width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
    No job description yet. Go to <strong>&nbsp;Stage 1&nbsp;</strong> to paste or upload a JD first.
  </div>`;
}

// ── Sidebar ──────────────────────────────────────────────────────────────────
function renderSidebar() {
  const el = document.getElementById('sidebar');
  const items = state.order.map(id => {
    const role = state.roles[id];
    const active = id === state.activeId;
    const hasJd = role.jd && role.jd.trim().length > 0;
    return `
      <div class="role-item ${active ? 'active' : ''} ${hasJd ? 'has-jd' : ''}" data-role-id="${id}">
        <div class="role-dot"></div>
        <div class="role-name-wrap">
          <input class="role-name-input" data-role-id="${id}" value="${escHtml(role.name)}" ${active ? '' : 'readonly tabindex="-1"'} maxlength="40">
        </div>
        <button class="role-delete" data-delete-id="${id}" title="Delete search" ${state.order.length === 1 ? 'disabled' : ''}>
          <svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>
        </button>
      </div>`;
  }).join('');

  el.innerHTML = `
    <div class="sb-brand">
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="${'#38bdf8'}" stroke-width="2.2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
      AutoRec
    </div>
    <div class="sb-section">
      <div class="sb-label">Searches</div>
      <div id="roleList">${items}</div>
    </div>
    <div class="sb-footer">
      <button id="addRoleBtn" class="btn-new-role">
        <svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
        New Search
      </button>
      <div class="key-section">
        <div class="key-label">
          <svg width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/></svg>
          Anthropic API Key
        </div>
        <div class="key-input-row">
          <input type="password" id="apiKeyInput" class="key-input" placeholder="sk-ant-..." value="${escHtml(getApiKey())}" autocomplete="off" spellcheck="false">
          <button id="saveKeyBtn" class="key-save-btn" title="Save key">${getApiKey() ? '✓' : 'Save'}</button>
        </div>
        ${!getApiKey() ? '<div class="key-warning">Required to generate output</div>' : ''}
      </div>
    </div>`;

  attachSidebarEvents();
}

function attachSidebarEvents() {
  document.getElementById('addRoleBtn').addEventListener('click', () => {
    const r = createRole();
    state.roles[r.id] = r;
    state.order.push(r.id);
    state.activeId = r.id;
    state.activeStage = 1;
    saveState();
    render();
    // focus the name input of the new role
    setTimeout(() => {
      const inp = document.querySelector(`.role-name-input[data-role-id="${r.id}"]`);
      if (inp) { inp.removeAttribute('readonly'); inp.select(); }
    }, 50);
  });

  document.getElementById('roleList').addEventListener('click', (e) => {
    const deleteBtn = e.target.closest('[data-delete-id]');
    if (deleteBtn) {
      e.stopPropagation();
      const id = deleteBtn.dataset.deleteId;
      if (state.order.length <= 1) return;
      if (!confirm(`Delete "${state.roles[id].name}"?`)) return;
      state.order = state.order.filter(x => x !== id);
      delete state.roles[id];
      if (state.activeId === id) state.activeId = state.order[0];
      saveState();
      render();
      return;
    }
    const item = e.target.closest('[data-role-id]');
    if (item && !e.target.classList.contains('role-name-input')) {
      const id = item.dataset.roleId;
      if (id !== state.activeId) {
        state.activeId = id;
        saveState();
        render();
      }
    }
  });

  document.querySelectorAll('.role-name-input').forEach(inp => {
    inp.addEventListener('blur', () => {
      const id = inp.dataset.roleId;
      if (state.roles[id]) {
        state.roles[id].name = inp.value.trim() || 'New Search';
        saveState();
        renderSidebar();
        renderTopBar();
      }
    });
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') inp.blur();
    });
    inp.addEventListener('focus', () => inp.removeAttribute('readonly'));
  });

  // API key save
  const saveKeyBtn = document.getElementById('saveKeyBtn');
  const apiKeyInput = document.getElementById('apiKeyInput');
  if (saveKeyBtn && apiKeyInput) {
    const saveKey = () => {
      const val = apiKeyInput.value.trim();
      setApiKey(val);
      toast(val ? 'API key saved' : 'API key cleared');
      renderSidebar(); // refresh to remove/show warning
    };
    saveKeyBtn.addEventListener('click', saveKey);
    apiKeyInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') saveKey(); });
  }
}

// ── Top bar ───────────────────────────────────────────────────────────────────
function renderTopBar() {
  const role = active();
  const el = document.getElementById('topBar');
  const tabs = Array.from({ length: 7 }, (_, i) => {
    const n = i + 1;
    const isActive = state.activeStage === n;
    const hasOut = stageHasOutput(role, n);
    return `<button class="stage-tab ${isActive ? 'active' : ''} ${hasOut && !isActive ? 'has-output' : ''}" data-stage="${n}">
      <span class="tab-num">${n}</span>${STAGE_SHORT[n]}
    </button>`;
  }).join('');

  el.innerHTML = `
    <div class="topbar-role">Current search: <strong>${escHtml(role.name)}</strong></div>
    <nav class="stage-tabs" id="stageTabs">${tabs}</nav>`;

  document.getElementById('stageTabs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-stage]');
    if (!btn) return;
    state.activeStage = Number(btn.dataset.stage);
    saveState();
    renderTopBar();
    renderMain();
  });
}

// ── Main render dispatch ──────────────────────────────────────────────────────
function renderMain() {
  const role = active();
  const el = document.getElementById('stageArea');
  switch (state.activeStage) {
    case 1: el.innerHTML = stage1Html(role); attachStage1(); break;
    case 2: el.innerHTML = stage2Html(role); attachStage2(); break;
    case 3: el.innerHTML = stage3Html(role); attachStage3(); break;
    case 4: el.innerHTML = stage4Html(role); attachStage4(); break;
    case 5: el.innerHTML = stage5Html(role); attachStage5(); break;
    case 6: el.innerHTML = stage6Html(role); attachStage6(); break;
    case 7: el.innerHTML = stage7Html(role); attachStage7(); break;
  }
}

function render() {
  renderSidebar();
  renderTopBar();
  renderMain();
}

// ── Stage 1 – Job Intake ──────────────────────────────────────────────────────
function stage1Html(role) {
  const s = role.stages[1];
  const hasOutput = s.output.trim().length > 0;
  return `<div class="stage-panel">
    <div class="stage-heading">
      <h2>Stage 1 – Job Intake</h2>
      <p>Paste a JD and/or brief notes, or upload a file. Claude will auto-populate the confirmation email template.</p>
    </div>

    <div class="card">
      <label class="field-label">Job Description / Brief Notes</label>
      <label class="upload-zone" for="jdFileInput">
        <input type="file" id="jdFileInput" accept=".pdf,.doc,.docx,.txt">
        <svg width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
        <div>Upload PDF, Word (.docx), or .txt — or paste below</div>
        <div style="font-size:11px;margin-top:2px" id="fileNameDisplay"></div>
      </label>
      <textarea id="jdInput" class="jd-textarea" placeholder="Paste job description or call notes here...">${escHtml(role.jd)}</textarea>
      <div class="row" style="margin-top:12px">
        <button id="generateBtn1" class="btn btn-primary">Generate Confirmation Email</button>
      </div>
    </div>

    ${hasOutput ? `
    <div class="card" id="outputCard1">
      <div class="output-header">
        <span class="output-label">Confirmation Email</span>
        <button class="btn-copy" id="copyBtn1">${copyIcon()} Copy</button>
      </div>
      <textarea id="outputArea1" class="output-textarea large-textarea">${escHtml(s.output)}</textarea>
      ${refinementSection(1, 'refineBtn1', 'refineInput1')}
    </div>` : '<div id="outputCard1"></div>'}
  </div>`;
}

function attachStage1() {
  const role = active();
  const jdInput = document.getElementById('jdInput');
  const fileInput = document.getElementById('jdFileInput');
  const fileDisplay = document.getElementById('fileNameDisplay');
  const genBtn = document.getElementById('generateBtn1');

  // sync jd textarea to state on change
  jdInput.addEventListener('input', () => {
    role.jd = jdInput.value;
    saveState();
  });

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files[0];
    if (!file) return;
    fileDisplay.textContent = `Loading ${file.name}…`;
    try {
      const text = await uploadFile(file);
      jdInput.value = text;
      role.jd = text;
      saveState();
      fileDisplay.textContent = file.name + ' ✓';
    } catch (err) {
      fileDisplay.textContent = 'Error: ' + err.message;
    }
  });

  genBtn.addEventListener('click', () => runStage1Generate(role, false));
  setupRefine(1, 'refineBtn1', 'refineInput1', (prev, ref) => runStage1Generate(role, false, prev, ref));
  setupCopy('copyBtn1', 'outputArea1');
  setupRefineEnter('refineInput1', 'refineBtn1');
}

function runStage1Generate(role, _unused, prevOutput, refinement) {
  const jd = document.getElementById('jdInput')?.value || role.jd;
  if (!jd.trim()) { toast('Please enter a job description first'); return; }
  role.jd = jd;
  saveState();

  const card = document.getElementById('outputCard1');
  card.innerHTML = `<div class="card"><div class="streaming-indicator">${spinnerHtml()}</div></div>`;

  let full = '';
  const genBtn = document.getElementById('generateBtn1');
  if (genBtn) { genBtn.disabled = true; genBtn.textContent = 'Generating…'; }

  streamGenerate(
    { stage: 1, jd, previousOutput: prevOutput, refinement },
    {
      onChunk(text) {
        full += text;
        const inner = card.querySelector('.card');
        if (inner) inner.innerHTML = `
          <div class="output-header">
            <span class="output-label">Confirmation Email</span>
          </div>
          <textarea id="outputArea1" class="output-textarea large-textarea" style="white-space:pre-wrap">${escHtml(full)}</textarea>`;
      },
      onDone() {
        role.stages[1].output = full;
        saveState();
        const inner = card.querySelector('.card');
        if (inner) inner.innerHTML = `
          <div class="output-header">
            <span class="output-label">Confirmation Email</span>
            <button class="btn-copy" id="copyBtn1">${copyIcon()} Copy</button>
          </div>
          <textarea id="outputArea1" class="output-textarea large-textarea">${escHtml(full)}</textarea>
          ${refinementSection(1, 'refineBtn1', 'refineInput1')}`;
        setupCopy('copyBtn1', 'outputArea1');
        setupRefine(1, 'refineBtn1', 'refineInput1', (p, r) => runStage1Generate(role, false, p, r));
        setupRefineEnter('refineInput1', 'refineBtn1');
        if (genBtn) { genBtn.disabled = false; genBtn.textContent = 'Regenerate'; }
        renderTopBar();
      },
      onError(msg) {
        card.innerHTML = `<div class="card"><p style="color:var(--no)">Error: ${escHtml(msg)}</p></div>`;
        if (genBtn) { genBtn.disabled = false; genBtn.textContent = 'Generate Confirmation Email'; }
      }
    }
  );
}

// ── Stage 2 – Boolean Generator ───────────────────────────────────────────────
function stage2Html(role) {
  const s = role.stages[2];
  const hasOutput = s.outputs.some(o => o.trim().length > 0);

  let boolBlocks = '';
  if (hasOutput) {
    boolBlocks = s.outputs.map((val, i) => `
      <div class="bool-block">
        <div class="bool-label">
          <span>${BOOL_LABELS[i]}</span>
          <button class="btn-copy" data-bool-copy="${i}">${copyIcon()} Copy</button>
        </div>
        <textarea class="output-textarea" id="boolOut${i}" style="min-height:80px">${escHtml(val)}</textarea>
      </div>`).join('');
  }

  return `<div class="stage-panel">
    <div class="stage-heading">
      <h2>Stage 2 – Boolean Generator</h2>
      <p>Generates 5 LinkedIn Recruiter Boolean strings from your stored JD. No inputs needed.</p>
    </div>

    ${!role.jd.trim() ? noJdNotice() : ''}

    <div class="card">
      <button id="generateBtn2" class="btn btn-primary" ${!role.jd.trim() ? 'disabled' : ''}>Generate Boolean Strings</button>
    </div>

    <div id="boolStreamCard"></div>

    ${hasOutput ? `
    <div class="card" id="boolResultCard">
      ${boolBlocks}
      ${refinementSection(2, 'refineBtn2', 'refineInput2')}
    </div>` : '<div id="boolResultCard"></div>'}
  </div>`;
}

function attachStage2() {
  const role = active();
  document.getElementById('generateBtn2')?.addEventListener('click', () => runStage2Generate(role));

  // copy buttons for each boolean string
  document.querySelectorAll('[data-bool-copy]').forEach(btn => {
    btn.addEventListener('click', () => {
      const i = Number(btn.dataset.boolCopy);
      const ta = document.getElementById('boolOut' + i);
      if (ta) copyText(ta.value, btn);
    });
  });

  // save edits to outputs
  for (let i = 0; i < 5; i++) {
    const ta = document.getElementById('boolOut' + i);
    if (ta) {
      ta.addEventListener('input', () => {
        role.stages[2].outputs[i] = ta.value;
        saveState();
      });
    }
  }

  setupRefine(2, 'refineBtn2', 'refineInput2', (prev, ref) => {
    const combined = role.stages[2].outputs.map((v, i) => `${BOOL_LABELS[i]}: ${v}`).join('\n\n');
    runStage2Refine(role, combined, ref);
  });
  setupRefineEnter('refineInput2', 'refineBtn2');
}

function runStage2Generate(role) {
  const streamCard = document.getElementById('boolStreamCard');
  const resultCard = document.getElementById('boolResultCard');
  const genBtn = document.getElementById('generateBtn2');

  streamCard.innerHTML = `<div class="card"><div class="streaming-indicator">${spinnerHtml()}</div></div>`;
  if (resultCard) resultCard.innerHTML = '';
  if (genBtn) { genBtn.disabled = true; genBtn.textContent = 'Generating…'; }

  let full = '';

  streamGenerate(
    { stage: 2, jd: role.jd },
    {
      onChunk(text) {
        full += text;
        const inner = streamCard.querySelector('.card');
        if (inner) inner.innerHTML = `<div class="streaming-indicator">${spinnerHtml()}</div><pre style="font-size:12px;white-space:pre-wrap;margin-top:8px;color:var(--text-muted)">${escHtml(full)}</pre>`;
      },
      onDone() {
        const parsed = parseBooleans(full);
        role.stages[2].outputs = parsed;
        saveState();
        streamCard.innerHTML = '';
        const rc = document.getElementById('boolResultCard');
        if (rc) {
          rc.innerHTML = `<div class="card" id="boolResultCard">
            ${parsed.map((val, i) => `
              <div class="bool-block">
                <div class="bool-label">
                  <span>${BOOL_LABELS[i]}</span>
                  <button class="btn-copy" data-bool-copy="${i}">${copyIcon()} Copy</button>
                </div>
                <textarea class="output-textarea" id="boolOut${i}" style="min-height:80px">${escHtml(val)}</textarea>
              </div>`).join('')}
            ${refinementSection(2, 'refineBtn2', 'refineInput2')}
          </div>`;
        }
        if (genBtn) { genBtn.disabled = false; genBtn.textContent = 'Regenerate'; }
        attachStage2();
        renderTopBar();
      },
      onError(msg) {
        streamCard.innerHTML = `<div class="card"><p style="color:var(--no)">Error: ${escHtml(msg)}</p></div>`;
        if (genBtn) { genBtn.disabled = false; genBtn.textContent = 'Generate Boolean Strings'; }
      }
    }
  );
}

function runStage2Refine(role, combined, refinement) {
  const rc = document.getElementById('boolResultCard');
  if (!rc) return;
  const inner = rc.querySelector('.card') || rc;
  inner.innerHTML = `<div class="streaming-indicator">${spinnerHtml()}</div>`;
  let full = '';
  streamGenerate(
    { stage: 2, jd: role.jd, previousOutput: combined, refinement },
    {
      onChunk(text) { full += text; },
      onDone() {
        const parsed = parseBooleans(full);
        role.stages[2].outputs = parsed;
        saveState();
        // re-render stage
        document.getElementById('stageArea').innerHTML = stage2Html(role);
        attachStage2();
        renderTopBar();
      },
      onError(msg) {
        inner.innerHTML = `<p style="color:var(--no)">Error: ${escHtml(msg)}</p>`;
      }
    }
  );
}

function parseBooleans(text) {
  const result = ['', '', '', '', ''];
  const prefixes = ['Title Search 1', 'Title Search 2', 'Keyword Search 1', 'Keyword Search 2', 'Keyword Search 3'];
  const lines = text.split('\n');

  // find each prefix and extract value on same line
  for (let i = 0; i < prefixes.length; i++) {
    for (const line of lines) {
      const clean = line.replace(/\*\*/g, '').trim();
      if (clean.toLowerCase().startsWith(prefixes[i].toLowerCase())) {
        const afterColon = clean.indexOf(':');
        if (afterColon !== -1) {
          result[i] = clean.slice(afterColon + 1).trim();
          break;
        }
      }
    }
  }

  // fallback: if we got nothing useful, split by blank lines
  const nonEmpty = result.filter(r => r.trim().length > 0);
  if (nonEmpty.length === 0) {
    const sections = text.split(/\n\n+/).filter(s => s.trim());
    for (let i = 0; i < Math.min(5, sections.length); i++) {
      result[i] = sections[i].replace(/^[^:]+:\s*/m, '').trim();
    }
  }

  return result;
}

// ── Stage 3 – Candidate Screener ──────────────────────────────────────────────
function stage3Html(role) {
  const s = role.stages[3];
  const total = s.batches.reduce((acc, b) => acc + b.candidates.length, 0);

  let batchesHtml = '';
  if (s.batches.length > 0) {
    batchesHtml = s.batches.map((batch, bi) => {
      const rows = batch.candidates.map((c, ci) => `
        <div class="candidate-row">
          <div class="candidate-name">${escHtml(c.name)}</div>
          <div><span class="rating-badge rating-${c.rating}">${c.rating}</span></div>
          <div class="candidate-reason">${escHtml(c.reason)}</div>
        </div>`).join('');
      return `
        <div class="batch-divider">Batch ${bi + 1} – ${batch.candidates.length} candidate${batch.candidates.length === 1 ? '' : 's'}</div>
        <div class="candidate-list">${rows}</div>`;
    }).join('');
  }

  return `<div class="stage-panel">
    <div class="stage-heading">
      <h2>Stage 3 – Candidate Screener</h2>
      <p>Paste raw LinkedIn results (up to 25 profiles per batch). Claude rates each YES, MAYBE, or NO. Results accumulate across batches.</p>
    </div>

    ${!role.jd.trim() ? noJdNotice() : ''}

    <div class="card">
      <label class="field-label">Raw LinkedIn profiles (paste up to 25)</label>
      <textarea id="profilesInput" class="medium-textarea" placeholder="Paste raw LinkedIn search results here..."></textarea>
      <div class="row" style="margin-top:12px">
        <button id="screenBtn" class="btn btn-primary" ${!role.jd.trim() ? 'disabled' : ''}>Screen Candidates</button>
      </div>
    </div>

    <div id="screeningStream"></div>

    ${total > 0 ? `
    <div class="card">
      <div class="row-between" style="margin-bottom:14px">
        <div class="screener-counter" style="flex:0">
          <div>
            <div class="counter-num">${total}</div>
            <div class="counter-label">Total screened</div>
          </div>
        </div>
        <button id="clearScreenBtn" class="btn btn-danger">Clear All</button>
      </div>
      <div id="batchContainer">${batchesHtml}</div>
    </div>` : '<div id="clearWrapper"></div>'}
  </div>`;
}

function attachStage3() {
  const role = active();
  document.getElementById('screenBtn')?.addEventListener('click', () => runStage3Screen(role));
  document.getElementById('clearScreenBtn')?.addEventListener('click', () => {
    if (!confirm('Clear all screened candidates?')) return;
    role.stages[3].batches = [];
    saveState();
    document.getElementById('stageArea').innerHTML = stage3Html(role);
    attachStage3();
    renderTopBar();
  });
}

function runStage3Screen(role) {
  const profiles = document.getElementById('profilesInput')?.value?.trim();
  if (!profiles) { toast('Paste some LinkedIn profiles first'); return; }

  const streamEl = document.getElementById('screeningStream');
  const screenBtn = document.getElementById('screenBtn');
  streamEl.innerHTML = `<div class="card"><div class="streaming-indicator">${spinnerHtml()}</div></div>`;
  if (screenBtn) { screenBtn.disabled = true; screenBtn.textContent = 'Screening…'; }

  let full = '';
  streamGenerate(
    { stage: 3, jd: role.jd, inputs: { profiles } },
    {
      onChunk(text) {
        full += text;
        const inner = streamEl.querySelector('.card');
        if (inner) inner.innerHTML = `<div class="streaming-indicator">${spinnerHtml()}</div><pre style="font-size:12px;white-space:pre-wrap;margin-top:8px;color:var(--text-muted)">${escHtml(full)}</pre>`;
      },
      onDone() {
        const candidates = parseCandidates(full);
        role.stages[3].batches.push({ candidates });
        saveState();
        streamEl.innerHTML = '';
        document.getElementById('stageArea').innerHTML = stage3Html(role);
        attachStage3();
        renderTopBar();
      },
      onError(msg) {
        streamEl.innerHTML = `<div class="card"><p style="color:var(--no)">Error: ${escHtml(msg)}</p></div>`;
        if (screenBtn) { screenBtn.disabled = false; screenBtn.textContent = 'Screen Candidates'; }
      }
    }
  );
}

function parseCandidates(text) {
  const candidates = [];
  const lines = text.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.toUpperCase().startsWith('CANDIDATE:')) continue;
    const nameM = trimmed.match(/CANDIDATE:\s*([^|]+)/i);
    const ratingM = trimmed.match(/RATING:\s*(YES|MAYBE|NO)/i);
    const reasonM = trimmed.match(/REASON:\s*(.+)/i);
    if (nameM && ratingM) {
      candidates.push({
        name: nameM[1].trim(),
        rating: ratingM[1].toUpperCase(),
        reason: reasonM ? reasonM[1].trim() : ''
      });
    }
  }
  // fallback: any line with YES/MAYBE/NO
  if (candidates.length === 0) {
    for (const line of lines) {
      const m = line.match(/(.+?)\s*[|-]\s*(YES|MAYBE|NO)\s*[|-]?\s*(.*)/i);
      if (m) {
        candidates.push({ name: m[1].trim(), rating: m[2].toUpperCase(), reason: m[3].trim() });
      }
    }
  }
  return candidates;
}

// ── Stage 4 – Outreach Generator ──────────────────────────────────────────────
function stage4Html(role) {
  const s = role.stages[4];
  const hasOutput = s.output.trim().length > 0;
  return `<div class="stage-panel">
    <div class="stage-heading">
      <h2>Stage 4 – Outreach Generator</h2>
      <p>Generates a LinkedIn outreach message from your stored JD. No inputs needed.</p>
    </div>

    ${!role.jd.trim() ? noJdNotice() : ''}

    <div class="card">
      <button id="generateBtn4" class="btn btn-primary" ${!role.jd.trim() ? 'disabled' : ''}>Generate Outreach Message</button>
    </div>

    ${hasOutput ? `
    <div class="card" id="outputCard4">
      <div class="output-header">
        <span class="output-label">Outreach Message</span>
        <button class="btn-copy" id="copyBtn4">${copyIcon()} Copy</button>
      </div>
      <textarea id="outputArea4" class="output-textarea large-textarea">${escHtml(s.output)}</textarea>
      ${refinementSection(4, 'refineBtn4', 'refineInput4')}
    </div>` : '<div id="outputCard4"></div>'}
  </div>`;
}

function attachStage4() {
  const role = active();
  document.getElementById('generateBtn4')?.addEventListener('click', () => runSimpleGenerate(4, role));
  setupOutputEdit(4, 'outputArea4');
  setupCopy('copyBtn4', 'outputArea4');
  setupRefine(4, 'refineBtn4', 'refineInput4', (p, r) => runSimpleGenerate(4, role, p, r));
  setupRefineEnter('refineInput4', 'refineBtn4');
}

// ── Stage 5 – Clarification Message ───────────────────────────────────────────
function stage5Html(role) {
  const s = role.stages[5];
  const hasOutput = s.output.trim().length > 0;
  return `<div class="stage-panel">
    <div class="stage-heading">
      <h2>Stage 5 – Clarification Message</h2>
      <p>For MAYBE candidates. Paste their LinkedIn profile or background. Claude writes a direct pre-call message that names the gap.</p>
    </div>

    ${!role.jd.trim() ? noJdNotice() : ''}

    <div class="card">
      <label class="field-label">Candidate Profile / Background</label>
      <textarea id="profileInput5" class="medium-textarea" placeholder="Paste the candidate's LinkedIn profile, background info, or notes...">${escHtml(s.profile)}</textarea>
      <div class="row" style="margin-top:12px">
        <button id="generateBtn5" class="btn btn-primary" ${!role.jd.trim() ? 'disabled' : ''}>Generate Clarification Message</button>
      </div>
    </div>

    ${hasOutput ? `
    <div class="card" id="outputCard5">
      <div class="output-header">
        <span class="output-label">Pre-Call Message</span>
        <button class="btn-copy" id="copyBtn5">${copyIcon()} Copy</button>
      </div>
      <textarea id="outputArea5" class="output-textarea">${escHtml(s.output)}</textarea>
      ${refinementSection(5, 'refineBtn5', 'refineInput5')}
    </div>` : '<div id="outputCard5"></div>'}
  </div>`;
}

function attachStage5() {
  const role = active();
  const profileInput = document.getElementById('profileInput5');
  if (profileInput) {
    profileInput.addEventListener('input', () => {
      role.stages[5].profile = profileInput.value;
      saveState();
    });
  }
  document.getElementById('generateBtn5')?.addEventListener('click', () => {
    const profile = profileInput?.value?.trim();
    if (!profile) { toast('Paste a candidate profile first'); return; }
    role.stages[5].profile = profile;
    runInputGenerate(5, role, { profile });
  });
  setupOutputEdit(5, 'outputArea5');
  setupCopy('copyBtn5', 'outputArea5');
  setupRefine(5, 'refineBtn5', 'refineInput5', (p, r) => {
    const profile = document.getElementById('profileInput5')?.value || role.stages[5].profile;
    runSimpleGenerate(5, role, p, r, { profile });
  });
  setupRefineEnter('refineInput5', 'refineBtn5');
}

// ── Stage 6 – Candidate Writeup ───────────────────────────────────────────────
function stage6Html(role) {
  const s = role.stages[6];
  const hasOutput = s.output.trim().length > 0;
  return `<div class="stage-panel">
    <div class="stage-heading">
      <h2>Stage 6 – Candidate Writeup</h2>
      <p>Fill in candidate details. Claude generates a 6-bullet shortlist writeup mapped to the JD.</p>
    </div>

    ${!role.jd.trim() ? noJdNotice() : ''}

    <div class="card">
      <div class="fields-grid">
        <div>
          <label class="field-label">Full Name</label>
          <input type="text" id="s6Name" placeholder="Jane Smith" value="${escHtml(s.name)}">
        </div>
        <div>
          <label class="field-label">Current Title</label>
          <input type="text" id="s6Title" placeholder="Senior Product Manager" value="${escHtml(s.title)}">
        </div>
        <div>
          <label class="field-label">Current Company</label>
          <input type="text" id="s6Company" placeholder="Acme Corp" value="${escHtml(s.company)}">
        </div>
        <div>
          <label class="field-label">Citizenship Status</label>
          <input type="text" id="s6Citizenship" placeholder="US Citizen, requires visa..." value="${escHtml(s.citizenship)}">
        </div>
        <div>
          <label class="field-label">Comp Expectation</label>
          <input type="text" id="s6Comp" placeholder="$180k base + equity" value="${escHtml(s.comp)}">
        </div>
        <div class="full">
          <label class="field-label">Call Notes</label>
          <textarea id="s6Notes" class="medium-textarea" placeholder="Paste raw call notes...">${escHtml(s.notes)}</textarea>
        </div>
      </div>
      <div class="row" style="margin-top:12px">
        <button id="generateBtn6" class="btn btn-primary" ${!role.jd.trim() ? 'disabled' : ''}>Generate Writeup</button>
      </div>
    </div>

    ${hasOutput ? `
    <div class="card" id="outputCard6">
      <div class="output-header">
        <span class="output-label">Candidate Writeup</span>
        <button class="btn-copy" id="copyBtn6">${copyIcon()} Copy</button>
      </div>
      <textarea id="outputArea6" class="output-textarea">${escHtml(s.output)}</textarea>
      ${refinementSection(6, 'refineBtn6', 'refineInput6')}
    </div>` : '<div id="outputCard6"></div>'}
  </div>`;
}

function attachStage6() {
  const role = active();
  const s = role.stages[6];
  const fields = { s6Name: 'name', s6Title: 'title', s6Company: 'company', s6Citizenship: 'citizenship', s6Comp: 'comp' };
  for (const [id, key] of Object.entries(fields)) {
    document.getElementById(id)?.addEventListener('input', (e) => { s[key] = e.target.value; saveState(); });
  }
  document.getElementById('s6Notes')?.addEventListener('input', (e) => { s.notes = e.target.value; saveState(); });

  document.getElementById('generateBtn6')?.addEventListener('click', () => {
    const inputs = getS6Inputs(role);
    if (!inputs.name.trim() || !inputs.notes.trim()) { toast('Name and call notes are required'); return; }
    Object.assign(s, inputs);
    runInputGenerate(6, role, inputs);
  });
  setupOutputEdit(6, 'outputArea6');
  setupCopy('copyBtn6', 'outputArea6');
  setupRefine(6, 'refineBtn6', 'refineInput6', (p, r) => runSimpleGenerate(6, role, p, r, getS6Inputs(role)));
  setupRefineEnter('refineInput6', 'refineBtn6');
}

function getS6Inputs(role) {
  return {
    name: document.getElementById('s6Name')?.value || role.stages[6].name,
    title: document.getElementById('s6Title')?.value || role.stages[6].title,
    company: document.getElementById('s6Company')?.value || role.stages[6].company,
    citizenship: document.getElementById('s6Citizenship')?.value || role.stages[6].citizenship,
    comp: document.getElementById('s6Comp')?.value || role.stages[6].comp,
    notes: document.getElementById('s6Notes')?.value || role.stages[6].notes,
  };
}

// ── Stage 7 – Interview Prep Email ────────────────────────────────────────────
function stage7Html(role) {
  const s = role.stages[7];
  const jdVal = s.jdOverride || role.jd;
  const hasOutput = s.output.trim().length > 0;
  return `<div class="stage-panel">
    <div class="stage-heading">
      <h2>Stage 7 – Interview Prep Email</h2>
      <p>Generates a long, thorough interview prep document for the candidate. The JD is pre-populated from Stage 1.</p>
    </div>

    <div class="card">
      <div class="fields-grid">
        <div class="full">
          <label class="field-label">Candidate Resume <span class="optional">(text paste)</span></label>
          <textarea id="s7Resume" class="medium-textarea" placeholder="Paste resume text...">${escHtml(s.resume)}</textarea>
        </div>
        <div class="full">
          <label class="field-label">Job Description <span class="optional">(pre-filled from Stage 1, editable)</span></label>
          <textarea id="s7Jd" class="medium-textarea" placeholder="JD auto-populated from Stage 1...">${escHtml(jdVal)}</textarea>
        </div>
        <div class="full">
          <label class="field-label">Hiring Manager LinkedIn Profile <span class="optional">(text paste)</span></label>
          <textarea id="s7HmProfile" class="medium-textarea" placeholder="Paste their LinkedIn profile text...">${escHtml(s.hmProfile)}</textarea>
        </div>
        <div>
          <label class="field-label">Interview Format</label>
          <input type="text" id="s7Format" placeholder="e.g. 45-min video, panel, case study..." value="${escHtml(s.format)}">
        </div>
        <div>
          <label class="field-label">Candidate Comp Expectation</label>
          <input type="text" id="s7Comp" placeholder="e.g. $200k base" value="${escHtml(s.comp)}">
        </div>
        <div>
          <label class="field-label">Logistics to reinforce <span class="optional">(optional)</span></label>
          <input type="text" id="s7Logistics" placeholder="e.g. 3 days on-site, Sep 1 start, no reloc..." value="${escHtml(s.logistics)}">
        </div>
        <div>
          <label class="field-label">HM Preferences / Rejected feedback <span class="optional">(optional)</span></label>
          <textarea id="s7HmPrefs" class="small-textarea" placeholder="Notes on what HM has flagged...">${escHtml(s.hmPrefs)}</textarea>
        </div>
        <div>
          <label class="field-label">Intel from prior rounds <span class="optional">(optional)</span></label>
          <textarea id="s7PriorRounds" class="small-textarea" placeholder="What happened in earlier rounds...">${escHtml(s.priorRounds)}</textarea>
        </div>
        <div class="full">
          <label class="field-label">Company About page <span class="optional">(optional)</span></label>
          <textarea id="s7CompanyAbout" class="small-textarea" placeholder="Paste company about/mission text...">${escHtml(s.companyAbout)}</textarea>
        </div>
      </div>
      <div class="row" style="margin-top:12px">
        <button id="generateBtn7" class="btn btn-primary">Generate Interview Prep Email</button>
      </div>
    </div>

    ${hasOutput ? `
    <div class="card" id="outputCard7">
      <div class="output-header">
        <span class="output-label">Interview Prep Email</span>
        <button class="btn-copy" id="copyBtn7">${copyIcon()} Copy</button>
      </div>
      <textarea id="outputArea7" class="output-textarea large-textarea">${escHtml(s.output)}</textarea>
      ${refinementSection(7, 'refineBtn7', 'refineInput7')}
    </div>` : '<div id="outputCard7"></div>'}
  </div>`;
}

function attachStage7() {
  const role = active();
  const s = role.stages[7];

  const textFields = { s7Resume: 'resume', s7Jd: 'jdOverride', s7HmProfile: 'hmProfile', s7HmPrefs: 'hmPrefs', s7PriorRounds: 'priorRounds', s7CompanyAbout: 'companyAbout' };
  const inputFields = { s7Format: 'format', s7Comp: 'comp', s7Logistics: 'logistics' };
  for (const [id, key] of Object.entries(textFields)) {
    document.getElementById(id)?.addEventListener('input', (e) => { s[key] = e.target.value; saveState(); });
  }
  for (const [id, key] of Object.entries(inputFields)) {
    document.getElementById(id)?.addEventListener('input', (e) => { s[key] = e.target.value; saveState(); });
  }

  document.getElementById('generateBtn7')?.addEventListener('click', () => {
    const inputs = getS7Inputs(role);
    if (!inputs.resume.trim()) { toast('Paste the candidate resume first'); return; }
    if (!inputs.jd.trim()) { toast('A job description is required'); return; }
    Object.assign(s, { resume: inputs.resume, jdOverride: inputs.jd, hmProfile: inputs.hmProfile, format: inputs.format, comp: inputs.comp, logistics: inputs.logistics, hmPrefs: inputs.hmPrefs, priorRounds: inputs.priorRounds, companyAbout: inputs.companyAbout });
    runInputGenerate(7, role, inputs);
  });
  setupOutputEdit(7, 'outputArea7');
  setupCopy('copyBtn7', 'outputArea7');
  setupRefine(7, 'refineBtn7', 'refineInput7', (p, r) => runSimpleGenerate(7, role, p, r, getS7Inputs(role)));
  setupRefineEnter('refineInput7', 'refineBtn7');
}

function getS7Inputs(role) {
  const s = role.stages[7];
  return {
    resume: document.getElementById('s7Resume')?.value ?? s.resume,
    jd: document.getElementById('s7Jd')?.value ?? (s.jdOverride || role.jd),
    hmProfile: document.getElementById('s7HmProfile')?.value ?? s.hmProfile,
    format: document.getElementById('s7Format')?.value ?? s.format,
    comp: document.getElementById('s7Comp')?.value ?? s.comp,
    logistics: document.getElementById('s7Logistics')?.value ?? s.logistics,
    hmPrefs: document.getElementById('s7HmPrefs')?.value ?? s.hmPrefs,
    priorRounds: document.getElementById('s7PriorRounds')?.value ?? s.priorRounds,
    companyAbout: document.getElementById('s7CompanyAbout')?.value ?? s.companyAbout,
  };
}

// ── Shared generate helpers ───────────────────────────────────────────────────
function runSimpleGenerate(stageNum, role, prevOutput, refinement, extraInputs) {
  const card = document.getElementById(`outputCard${stageNum}`);
  if (!card) return;
  const outputLabel = `<span class="output-label">${getOutputLabel(stageNum)}</span>`;
  card.innerHTML = `<div class="card"><div class="streaming-indicator">${spinnerHtml()}</div></div>`;

  const genBtn = document.getElementById(`generateBtn${stageNum}`);
  if (genBtn) { genBtn.disabled = true; genBtn.textContent = 'Generating…'; }

  const jd = stageNum === 7 ? (extraInputs?.jd || role.stages[7].jdOverride || role.jd) : role.jd;

  let full = '';
  streamGenerate(
    { stage: stageNum, jd, inputs: extraInputs, previousOutput: prevOutput, refinement },
    {
      onChunk(text) {
        full += text;
        const inner = card.querySelector('.card');
        if (inner) inner.innerHTML = `<div class="output-header">${outputLabel}</div><textarea class="output-textarea large-textarea" style="white-space:pre-wrap">${escHtml(full)}</textarea>`;
      },
      onDone() {
        role.stages[stageNum].output = full;
        saveState();
        card.innerHTML = `<div class="card">
          <div class="output-header">${outputLabel}<button class="btn-copy" id="copyBtn${stageNum}">${copyIcon()} Copy</button></div>
          <textarea id="outputArea${stageNum}" class="output-textarea large-textarea">${escHtml(full)}</textarea>
          ${refinementSection(stageNum, `refineBtn${stageNum}`, `refineInput${stageNum}`)}
        </div>`;
        if (genBtn) { genBtn.disabled = false; genBtn.textContent = 'Regenerate'; }
        setupCopy(`copyBtn${stageNum}`, `outputArea${stageNum}`);
        setupOutputEdit(stageNum, `outputArea${stageNum}`);
        setupRefine(stageNum, `refineBtn${stageNum}`, `refineInput${stageNum}`, (p, r) => runSimpleGenerate(stageNum, role, p, r, extraInputs));
        setupRefineEnter(`refineInput${stageNum}`, `refineBtn${stageNum}`);
        renderTopBar();
      },
      onError(msg) {
        card.innerHTML = `<div class="card"><p style="color:var(--no)">Error: ${escHtml(msg)}</p></div>`;
        if (genBtn) { genBtn.disabled = false; genBtn.textContent = getGenBtnLabel(stageNum); }
      }
    }
  );
}

function runInputGenerate(stageNum, role, inputs) {
  let card = document.getElementById(`outputCard${stageNum}`);
  if (!card) {
    // create output card area after the input card
    const stageEl = document.querySelector('.stage-panel');
    const newCard = document.createElement('div');
    newCard.id = `outputCard${stageNum}`;
    stageEl.appendChild(newCard);
    card = newCard;
  }

  const outputLabel = `<span class="output-label">${getOutputLabel(stageNum)}</span>`;
  card.innerHTML = `<div class="card"><div class="streaming-indicator">${spinnerHtml()}</div></div>`;

  const genBtn = document.getElementById(`generateBtn${stageNum}`);
  if (genBtn) { genBtn.disabled = true; genBtn.textContent = 'Generating…'; }

  const jd = stageNum === 7 ? (inputs.jd || role.stages[7].jdOverride || role.jd) : role.jd;

  let full = '';
  streamGenerate(
    { stage: stageNum, jd, inputs },
    {
      onChunk(text) {
        full += text;
        const inner = card.querySelector('.card');
        if (inner) inner.innerHTML = `<div class="output-header">${outputLabel}</div><textarea class="output-textarea large-textarea" style="white-space:pre-wrap">${escHtml(full)}</textarea>`;
      },
      onDone() {
        role.stages[stageNum].output = full;
        saveState();
        card.innerHTML = `<div class="card">
          <div class="output-header">${outputLabel}<button class="btn-copy" id="copyBtn${stageNum}">${copyIcon()} Copy</button></div>
          <textarea id="outputArea${stageNum}" class="output-textarea large-textarea">${escHtml(full)}</textarea>
          ${refinementSection(stageNum, `refineBtn${stageNum}`, `refineInput${stageNum}`)}
        </div>`;
        if (genBtn) { genBtn.disabled = false; genBtn.textContent = 'Regenerate'; }
        setupCopy(`copyBtn${stageNum}`, `outputArea${stageNum}`);
        setupOutputEdit(stageNum, `outputArea${stageNum}`);
        setupRefine(stageNum, `refineBtn${stageNum}`, `refineInput${stageNum}`, (p, r) => runSimpleGenerate(stageNum, role, p, r, inputs));
        setupRefineEnter(`refineInput${stageNum}`, `refineBtn${stageNum}`);
        renderTopBar();
      },
      onError(msg) {
        card.innerHTML = `<div class="card"><p style="color:var(--no)">Error: ${escHtml(msg)}</p></div>`;
        if (genBtn) { genBtn.disabled = false; genBtn.textContent = getGenBtnLabel(stageNum); }
      }
    }
  );
}

function getOutputLabel(n) {
  const labels = { 1: 'Confirmation Email', 4: 'Outreach Message', 5: 'Pre-Call Message', 6: 'Candidate Writeup', 7: 'Interview Prep Email' };
  return labels[n] || 'Output';
}

function getGenBtnLabel(n) {
  const labels = { 4: 'Generate Outreach Message', 5: 'Generate Clarification Message', 6: 'Generate Writeup', 7: 'Generate Interview Prep Email' };
  return labels[n] || 'Generate';
}

// ── Shared wiring helpers ─────────────────────────────────────────────────────
function setupCopy(btnId, textareaId) {
  const btn = document.getElementById(btnId);
  const ta = document.getElementById(textareaId);
  if (!btn || !ta) return;
  btn.innerHTML = copyIcon() + ' Copy';
  btn.addEventListener('click', () => copyText(ta.value, btn));
}

function setupOutputEdit(stageNum, textareaId) {
  const ta = document.getElementById(textareaId);
  if (!ta) return;
  ta.addEventListener('input', () => {
    const role = active();
    if (role.stages[stageNum]) {
      role.stages[stageNum].output = ta.value;
      saveState();
    }
  });
}

function setupRefine(stageNum, btnId, inputId, handler) {
  const btn = document.getElementById(btnId);
  const input = document.getElementById(inputId);
  if (!btn || !input) return;
  btn.addEventListener('click', () => {
    const ref = input.value.trim();
    if (!ref) { toast('Describe what to change first'); return; }
    const prevOutput = document.getElementById(`outputArea${stageNum}`)?.value || active().stages[stageNum]?.output || '';
    handler(prevOutput, ref);
  });
}

function setupRefineEnter(inputId, btnId) {
  const input = document.getElementById(inputId);
  if (!input) return;
  input.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      document.getElementById(btnId)?.click();
    }
  });
}

// ── HTML escape ───────────────────────────────────────────────────────────────
function escHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ── Init ──────────────────────────────────────────────────────────────────────
function init() {
  loadState();
  render();
}

document.addEventListener('DOMContentLoaded', init);
