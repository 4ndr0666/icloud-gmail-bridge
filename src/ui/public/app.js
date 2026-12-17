const state = {
  selectedFolder: null,
  folders: [],
  transport: 'gmail-api',
  backend: 'sqlite',
};

const $ = (id) => document.getElementById(id);

function appendConsole(text) {
  const el = $('console-output');
  el.textContent += `\n${text}`;
  el.scrollTop = el.scrollHeight;
}

function setView(viewName) {
  document.querySelectorAll('.threeglass-tab').forEach((btn) => {
    btn.setAttribute('aria-current', btn.dataset.view === viewName ? 'true' : 'false');
  });
  $('view-dashboard').hidden = viewName !== 'dashboard';
  $('view-setup').hidden = viewName !== 'setup';
  $('view-deadletters').hidden = viewName !== 'deadletters';
  if (viewName === 'deadletters') loadDeadLetters();
}

function renderFolders(folders) {
  state.folders = folders;
  $('folder-count-tag').textContent = `${folders.length} FOLDERS`;
  const grid = $('folder-grid');
  grid.innerHTML = '';
  if (!folders.length) {
    grid.innerHTML = '<div class="threeglass-empty">NO FOLDERS DISCOVERED.</div>';
    return;
  }
  for (const f of folders) {
    const path = f.path || f.folder_name;
    const count = f.exists ?? f.discovered ?? 0;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'threeglass-card';
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', state.selectedFolder === path ? 'true' : 'false');
    btn.innerHTML = `<div><strong>${path}</strong></div><div class="threeglass-muted">${count} msgs · UV ${f.uidvalidity ?? '-'}</div>`;
    btn.addEventListener('click', () => {
      state.selectedFolder = path;
      renderFolders(state.folders);
      $('ev-folder').textContent = path;
      $('ev-uidvalidity').textContent = String(f.uidvalidity ?? '--');
      $('ev-cursor').textContent = String(f.last_synced_uid ?? '--');
      $('ev-counts').textContent =
        f.imported !== undefined
          ? `imp:${f.imported} / sqlite:${f.already_in_sqlite} / gmail-dedup:${f.deduped_in_gmail_api} / cutover:${f.skipped_cutover}`
          : `${count} total`;
    });
    grid.appendChild(btn);
  }
}

async function refreshStatus() {
  const res = await fetch('/api/status');
  const data = await res.json();
  $('stat-transport').textContent = data.destTransport || '--';
  $('stat-backend').textContent = data.stateBackend || '--';
  $('stat-quota').textContent = `${data.quotaUnitsPerMinute || 4000}/m`;
  $('stat-state').textContent = data.activeJob ? data.activeJob.kind : 'IDLE';
  $('ev-account').textContent = data.accountId || '--';
  $('ev-dest').textContent = `${data.gmailUserEmail || '--'} (${data.destTransport || '--'})`;
  $('setup-env-tag').textContent = data.envFilePresent ? 'CONFIGURED' : 'UNCONFIGURED';
  $('oauth-redirect-hint').textContent = `Redirect URI: ${data.oauthRedirectUri}`;
  if (data.accountId) $('s-account-id').value = data.accountId;
  if (data.icloudUsername) $('s-icloud-user').value = data.icloudUsername;
  if (data.gmailUserEmail) $('s-gmail-email').value = data.gmailUserEmail;
  if (data.sqlitePath) $('s-sqlite-path').value = data.sqlitePath;
  if (data.forwardingCutoverUtc) $('s-cutover').value = data.forwardingCutoverUtc;
}

async function loadDeadLetters() {
  const res = await fetch('/api/dead-letters');
  const { deadLetters = [] } = await res.json();
  const tbody = $('deadletter-tbody');
  if (!deadLetters.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="threeglass-empty">NO DEAD-LETTER ITEMS RECORDED.</td></tr>';
    return;
  }
  tbody.innerHTML = deadLetters
    .map(
      (r) =>
        `<tr><td>${r.folder_name}</td><td>${r.imap_uid}</td><td>${r.byte_size}</td><td>${r.error_code ?? '-'}</td><td>${(r.subject ?? '-').slice(0, 40)}</td><td>${(r.error_detail ?? '-').slice(0, 60)}</td></tr>`
    )
    .join('');
}

async function runSync(mode, singleFolderOnly = false) {
  const excludeRaw = $('wb-exclude').value.trim();
  const excludeFolders = excludeRaw ? excludeRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const maxVal = Number($('wb-max').value);
  const body = {
    mode,
    folders: singleFolderOnly && state.selectedFolder ? [state.selectedFolder] : undefined,
    excludeFolders,
    maxMessages: Number.isFinite(maxVal) && maxVal > 0 ? maxVal : undefined,
    verifyRemoteDedup: $('wb-remote-dedup').checked,
  };
  appendConsole(`>>> POST /api/sync (${mode})`);
  const res = await fetch('/api/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  appendConsole(JSON.stringify(data, null, 2));
  if (Array.isArray(data.folders)) renderFolders(data.folders);
}

document.querySelectorAll('.threeglass-tab').forEach((btn) => {
  btn.addEventListener('click', () => setView(btn.dataset.view));
});

document.querySelectorAll('.threeglass-mode-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.transport = btn.dataset.transport;
    document.querySelectorAll('.threeglass-mode-btn').forEach((b) =>
      b.setAttribute('aria-current', b === btn ? 'true' : 'false')
    );
    $('setup-gmail-api-fields').hidden = state.transport !== 'gmail-api';
    $('setup-gmail-imap-fields').hidden = state.transport !== 'imap-append';
  });
});

document.querySelectorAll('.threeglass-backend-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.backend = btn.dataset.backend;
    document.querySelectorAll('.threeglass-backend-btn').forEach((b) =>
      b.setAttribute('aria-current', b === btn ? 'true' : 'false')
    );
    $('setup-sqlite-fields').hidden = state.backend !== 'sqlite';
    $('setup-neon-fields').hidden = state.backend !== 'neon';
  });
});

$('btn-auth-check').addEventListener('click', async () => {
  appendConsole('>>> POST /api/auth-check');
  const res = await fetch('/api/auth-check', { method: 'POST' });
  const data = await res.json();
  appendConsole(JSON.stringify(data, null, 2));
  if (data.status === 'OK') {
    $('auth-status-tag').textContent = 'VERIFIED';
    renderFolders(data.icloud.folders || []);
  }
});

$('btn-dry-run').addEventListener('click', () => runSync('dry-run'));
$('btn-retry-failed').addEventListener('click', () => runSync('retry-failed'));
$('btn-run-sync').addEventListener('click', () => runSync($('wb-mode').value, false));
$('btn-run-selected').addEventListener('click', () => runSync($('wb-mode').value, true));
$('btn-refresh-dl').addEventListener('click', () => loadDeadLetters());
$('btn-clear-console').addEventListener('click', () => {
  $('console-output').textContent = 'READY // Console cleared.';
});
$('btn-copy-console').addEventListener('click', () => {
  navigator.clipboard?.writeText($('console-output').textContent);
});

$('btn-oauth-start').addEventListener('click', async () => {
  const res = await fetch('/api/oauth/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clientId: $('s-gmail-client-id').value.trim(),
      clientSecret: $('s-gmail-client-secret').value.trim(),
    }),
  });
  const data = await res.json();
  if (data.authUrl) {
    window.open(data.authUrl, '_blank', 'width=540,height=680');
  } else {
    $('setup-status-msg').textContent = data.message || 'OAuth start failed';
  }
});

window.addEventListener('message', (ev) => {
  if (ev.origin === window.location.origin && ev.data?.type === '3lg-oauth-token') {
    $('s-gmail-refresh-token').value = ev.data.refreshToken;
    $('setup-status-msg').textContent = 'Refresh token captured! Click SAVE .ENV.';
  }
});

$('setup-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const payload = {
    BRIDGE_ACCOUNT_ID: $('s-account-id').value.trim(),
    ICLOUD_USERNAME: $('s-icloud-user').value.trim(),
    ICLOUD_APP_PASSWORD: $('s-icloud-pass').value.trim(),
    DEST_TRANSPORT: state.transport,
    GMAIL_USER_EMAIL: $('s-gmail-email').value.trim(),
    GMAIL_CLIENT_ID: $('s-gmail-client-id').value.trim(),
    GMAIL_CLIENT_SECRET: $('s-gmail-client-secret').value.trim(),
    GMAIL_REFRESH_TOKEN: $('s-gmail-refresh-token').value.trim(),
    GMAIL_APP_PASSWORD: $('s-gmail-app-pass').value.trim(),
    STATE_BACKEND: state.backend,
    SQLITE_PATH: $('s-sqlite-path').value.trim(),
    FORWARDING_CUTOVER_UTC: $('s-cutover').value.trim(),
    DATABASE_URL: $('s-neon-pooled').value.trim(),
    DATABASE_DIRECT_URL: $('s-neon-direct').value.trim(),
  };
  const res = await fetch('/api/setup/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  $('setup-status-msg').textContent = data.saved ? 'Saved .env (0600).' : data.message;
  await refreshStatus();
});

const es = new EventSource('/api/events');
es.addEventListener('log', (e) => {
  const { ts, level, message } = JSON.parse(e.data);
  appendConsole(`[${ts}] [${level}] ${message}`);
});
es.addEventListener('job-start', () => refreshStatus());
es.addEventListener('job-end', () => refreshStatus());

refreshStatus();
