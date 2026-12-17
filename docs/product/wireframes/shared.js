/* Shared Interactive App Shell, Navigation, Theme Toggle & Cmd+K Palette
 * Usage: include <script src="./shared.js"></script> and call
 *   initAppShell({ activeNav: 'workspaces', breadcrumbs: [...] })
 */

const WIREFRAME_ROUTES = [
  { id: 'gallery', label: 'Wireframe Index & Flow Guide', href: './index.html', group: 'Meta', hint: 'All 13 screens' },
  { id: 'workspaces', label: 'Workspaces', href: './01-overview-workspaces.html', group: 'Operate', hint: '12 workspaces · 2 drifted' },
  { id: 'workspace-detail', label: 'prod-us-east-1 (core-networking)', href: './02-workspace-overview.html', group: 'Operate', hint: 'Workspace overview & settings' },
  { id: 'runs', label: 'Run #run-9f3a8c · PR #482', href: './03-run-detail-streaming.html', group: 'Operate', hint: 'Live streaming + approval' },
  { id: 'state', label: 'State & Recovery (Serial #142)', href: './04-state-versions-recovery.html', group: 'Operate', hint: 'Version history & rollback' },
  { id: 'variables', label: 'Variables & Variable Sets', href: './05-variables-and-sets.html', group: 'Configure', hint: 'Precedence + sensitive vars' },
  { id: 'drift', label: 'Drift & Schedules', href: './06-drift-and-schedules.html', group: 'Operate', hint: '2 drifted · 1 paused' },
  { id: 'general', label: 'Organization General', href: './11-org-general.html', group: 'Organization', hint: 'Bootstrap status & defaults' },
  { id: 'rbac', label: 'Projects & Permissions', href: './07-rbac-teams-projects.html', group: 'Organization', hint: 'Projects, teams & access' },
  { id: 'oidc', label: 'OIDC', href: './08-oidc-security-keys.html', group: 'Organization', hint: 'Workload identity providers' },
  { id: 'tokens', label: 'API Tokens', href: './12-api-tokens.html', group: 'Organization', hint: 'User, team & org tokens' },
  { id: 'audit', label: 'Audit Log', href: './13-audit-log.html', group: 'Organization', hint: 'Activity & security events' },
  { id: 'github', label: 'GitHub', href: './09-github-vcs-and-bootstrap.html', group: 'Organization', hint: 'Connected repos & webhooks' },
  { id: 'cli-login', label: 'CLI Login (terraform login)', href: './10-cli-login-device-auth.html', group: 'Standalone', hint: 'SSO consent screen' },
];

function safeStorageGet(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeStorageSet(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Sandboxed iframe without allow-same-origin: fall back to in-memory theme state.
  }
}

function applySavedTheme() {
  const hostTheme = window.openArtifacts && window.openArtifacts.theme;
  const saved = safeStorageGet('tfclone-wireframe-theme') || hostTheme;
  if (saved === 'light') {
    document.documentElement.classList.add('light');
  } else {
    document.documentElement.classList.remove('light');
  }
  if (window.openArtifacts && typeof window.openArtifacts.onTheme === 'function') {
    window.openArtifacts.onTheme((theme) => {
      if (theme === 'light') document.documentElement.classList.add('light');
      else document.documentElement.classList.remove('light');
      const btn = document.getElementById('theme-toggle-label');
      if (btn) btn.textContent = theme === 'light' ? 'Dark' : 'Light';
    });
  }
}

function toggleTheme() {
  const isLight = document.documentElement.classList.toggle('light');
  safeStorageSet('tfclone-wireframe-theme', isLight ? 'light' : 'dark');
  const btn = document.getElementById('theme-toggle-label');
  if (btn) btn.textContent = isLight ? 'Dark' : 'Light';
}

function renderSidebar(activeNav) {
  const isLight = document.documentElement.classList.contains('light');
  const navLink = (id, href, label, badgeHtml = '') => `
    <a href="${href}" class="nav-item ${activeNav === id ? 'active' : ''}">
      <span class="truncate">${label}</span>
      ${badgeHtml}
    </a>
  `;

  return `
    <aside class="w-[232px] shrink-0 bg-sidebar border-r border-subtle flex flex-col justify-between min-h-screen select-none">
      <div>
        <!-- Org header -->
        <div class="h-12 px-3.5 border-b border-subtle flex items-center justify-between">
          <a href="./01-overview-workspaces.html" class="flex items-center gap-2 no-underline text-primary">
            <span class="w-5 h-5 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-400 flex items-center justify-center font-mono text-[11px] font-semibold">T</span>
            <span class="font-semibold text-[13px] tracking-tight">acme-infra</span>
          </a>
          <span class="badge badge-neutral font-mono text-[10px]">v1.0</span>
        </div>

        <!-- Quick search trigger -->
        <div class="px-2.5 pt-3 pb-2">
          <button onclick="openCmdPalette()" class="w-full flex items-center justify-between px-2.5 py-1.5 rounded-md bg-surface border border-subtle text-muted hover:border-strong text-[12px] cursor-pointer">
            <span>Jump to workspace, run...</span>
            <span class="kbd">⌘K</span>
          </button>
        </div>

        <!-- Primary navigation -->
        <div class="px-2.5 py-1 space-y-0.5">
          <div class="px-2.5 pt-2 pb-1 text-[10.5px] font-medium uppercase tracking-wider text-muted">Operate</div>
          ${navLink('workspaces', './01-overview-workspaces.html', 'Workspaces', '<span class="text-[11px] font-mono text-muted tabular-nums">12</span>')}
          ${navLink('runs', './03-run-detail-streaming.html', 'Runs', '<span class="w-2 h-2 rounded-full bg-amber-400 pulse-dot" title="1 awaiting approval"></span>')}
          ${navLink('drift', './06-drift-and-schedules.html', 'Drift & Schedules', '<span class="badge badge-amber !py-0 !px-1.5 !text-[10px] tabular-nums">2</span>')}
          ${navLink('variables', './05-variables-and-sets.html', 'Variable Sets', '<span class="text-[11px] font-mono text-muted tabular-nums">6</span>')}
        </div>

        <!-- Projects quick list -->
        <div class="px-2.5 py-1 space-y-0.5 mt-1">
          <div class="px-2.5 pt-2 pb-1 flex items-center justify-between">
            <span class="text-[10.5px] font-medium uppercase tracking-wider text-muted">Projects</span>
            <a href="./07-rbac-teams-projects.html#projects" class="text-[11px] text-muted hover:text-primary no-underline" title="Manage projects">+ New</a>
          </div>
          ${navLink('workspace-detail', './02-workspace-overview.html', 'core-networking', '<span class="text-[11px] font-mono text-muted">4</span>')}
          <a href="./01-overview-workspaces.html?project=data-platform" class="nav-item">
            <span class="truncate">data-platform</span>
            <span class="text-[11px] font-mono text-muted">3</span>
          </a>
          <a href="./01-overview-workspaces.html?project=product-api" class="nav-item">
            <span class="truncate">product-api</span>
            <span class="text-[11px] font-mono text-muted">4</span>
          </a>
          <a href="./01-overview-workspaces.html?project=platform-bootstrap" class="nav-item">
            <span class="truncate">platform-bootstrap</span>
            <span class="text-[10px] font-mono text-emerald-400">self</span>
          </a>
        </div>

        <!-- Organization Settings -->
        <div class="px-2.5 py-1 space-y-0.5 mt-1">
          <div class="px-2.5 pt-2 pb-1 text-[10.5px] font-medium uppercase tracking-wider text-muted">Organization</div>
          ${navLink('general', './11-org-general.html', 'General')}
          ${navLink('rbac', './07-rbac-teams-projects.html', 'Projects & Permissions')}
          ${navLink('oidc', './08-oidc-security-keys.html', 'OIDC')}
          ${navLink('tokens', './12-api-tokens.html', 'API Tokens')}
          ${navLink('audit', './13-audit-log.html', 'Audit Log')}
          ${navLink('github', './09-github-vcs-and-bootstrap.html', 'GitHub')}
        </div>
      </div>

      <!-- Footer user + wireframe index -->
      <div class="p-2.5 border-t border-subtle space-y-2">
        <a href="./index.html" class="nav-item !py-1.5 text-[11.5px] border border-subtle bg-surface">
          <span>← All Wireframes</span>
          <span class="font-mono text-[10px] text-muted">13</span>
        </a>
        <div class="flex items-center justify-between px-2 py-1">
          <div class="flex items-center gap-2 min-w-0">
            <span class="w-6 h-6 rounded-full bg-elevated border border-strong flex items-center justify-center text-[11px] font-medium text-primary shrink-0">NM</span>
            <div class="min-w-0">
              <div class="text-[12px] font-medium text-primary truncate">nick@acme.internal</div>
              <div class="text-[10.5px] text-muted truncate">Owner</div>
            </div>
          </div>
          <button onclick="toggleTheme()" class="btn-secondary !px-2 !py-1 !text-[11px]" title="Toggle Light/Dark theme">
            <span id="theme-toggle-label">${isLight ? 'Dark' : 'Light'}</span>
          </button>
        </div>
      </div>
    </aside>
  `;
}

function renderTopbar(breadcrumbs = [], rightSlotHtml = '') {
  const crumbHtml = breadcrumbs
    .map((c, idx) => {
      const isLast = idx === breadcrumbs.length - 1;
      const item = c.href && !isLast
        ? `<a href="${c.href}" class="text-secondary hover:text-primary no-underline">${c.label}</a>`
        : `<span class="${isLast ? 'text-primary font-medium' : 'text-secondary'}">${c.label}</span>`;
      return idx > 0 ? `<span class="text-muted mx-1.5">/</span>${item}` : item;
    })
    .join('');

  return `
    <header class="h-12 px-5 border-b border-subtle bg-canvas/90 backdrop-blur sticky top-0 z-30 flex items-center justify-between gap-4">
      <div class="flex items-center text-[12.5px] min-w-0 truncate">
        ${crumbHtml}
      </div>
      <div class="flex items-center gap-3 shrink-0">
        <div class="hidden md:flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-surface border border-subtle text-[11px] text-secondary" title="Connected for real-time updates">
          <span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
          <span>Live</span>
        </div>
        ${rightSlotHtml}
      </div>
    </header>
  `;
}

function mountCmdPalette() {
  if (document.getElementById('cmd-palette')) return;
  const el = document.createElement('div');
  el.id = 'cmd-palette';
  el.className = 'modal-backdrop';
  el.innerHTML = `
    <div class="w-full max-w-[540px] mx-4 rounded-xl bg-surface border border-strong shadow-2xl overflow-hidden" onclick="event.stopPropagation()">
      <div class="flex items-center gap-2 px-3.5 py-3 border-b border-subtle">
        <span class="text-muted font-mono text-[12px]">&gt;_</span>
        <input id="cmd-palette-input" type="text" placeholder="Jump to screen, workspace, run, or setting..." class="w-full bg-transparent border-0 outline-none text-[13px] text-primary placeholder:text-muted" />
        <span class="kbd">ESC</span>
      </div>
      <div id="cmd-palette-list" class="max-h-[360px] overflow-y-auto p-1.5 space-y-0.5"></div>
      <div class="px-3.5 py-2 border-t border-subtle bg-elevated/50 flex items-center justify-between text-[11px] text-muted">
        <span>Wireframe Prototype Navigator</span>
        <span>Press <span class="kbd">⌘K</span> anywhere</span>
      </div>
    </div>
  `;
  el.addEventListener('click', closeCmdPalette);
  document.body.appendChild(el);

  const input = document.getElementById('cmd-palette-input');
  input.addEventListener('input', () => renderCmdResults(input.value));
  renderCmdResults('');
}

function renderCmdResults(query) {
  const list = document.getElementById('cmd-palette-list');
  if (!list) return;
  const q = query.trim().toLowerCase();
  const filtered = WIREFRAME_ROUTES.filter(
    (r) => !q || r.label.toLowerCase().includes(q) || r.group.toLowerCase().includes(q) || r.hint.toLowerCase().includes(q)
  );
  if (filtered.length === 0) {
    list.innerHTML = `<div class="px-3 py-6 text-center text-muted text-[12px]">No matching screens or commands.</div>`;
    return;
  }
  list.innerHTML = filtered
    .map(
      (r) => `
      <a href="${r.href}" class="flex items-center justify-between px-3 py-2 rounded-md hover:bg-elevated no-underline text-primary">
        <div class="flex items-center gap-2.5 min-w-0">
          <span class="badge badge-neutral !text-[10px]">${r.group}</span>
          <span class="text-[12.5px] font-medium truncate">${r.label}</span>
        </div>
        <span class="text-[11px] text-muted font-mono shrink-0 ml-3">${r.hint}</span>
      </a>
    `
    )
    .join('');
}

function openCmdPalette() {
  mountCmdPalette();
  const modal = document.getElementById('cmd-palette');
  modal.classList.add('open');
  const input = document.getElementById('cmd-palette-input');
  if (input) {
    input.value = '';
    renderCmdResults('');
    setTimeout(() => input.focus(), 10);
  }
}

function closeCmdPalette() {
  const modal = document.getElementById('cmd-palette');
  if (modal) modal.classList.remove('open');
}

document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    const modal = document.getElementById('cmd-palette');
    if (modal && modal.classList.contains('open')) closeCmdPalette();
    else openCmdPalette();
  } else if (e.key === 'Escape') {
    closeCmdPalette();
    document.querySelectorAll('.wireframe-modal.open').forEach((m) => m.classList.remove('open'));
  }
});

function initAppShell({ activeNav, breadcrumbs = [], rightSlotHtml = '' }) {
  applySavedTheme();
  const sidebarHost = document.getElementById('app-sidebar');
  if (sidebarHost) sidebarHost.innerHTML = renderSidebar(activeNav);
  const topbarHost = document.getElementById('app-topbar');
  if (topbarHost) topbarHost.innerHTML = renderTopbar(breadcrumbs, rightSlotHtml);
  mountCmdPalette();
}

function showToast(message, tone = 'neutral') {
  let host = document.getElementById('toast-host');
  if (!host) {
    host = document.createElement('div');
    host.id = 'toast-host';
    host.className = 'fixed bottom-5 right-5 z-50 flex flex-col gap-2';
    document.body.appendChild(host);
  }
  const border = tone === 'green' ? 'border-emerald-500/40' : tone === 'amber' ? 'border-amber-500/40' : tone === 'red' ? 'border-red-500/40' : 'border-strong';
  const toast = document.createElement('div');
  toast.className = `px-3.5 py-2.5 rounded-lg bg-surface border ${border} shadow-xl text-[12.5px] text-primary flex items-center gap-2`;
  toast.textContent = message;
  host.appendChild(toast);
  setTimeout(() => toast.remove(), 3200);
}
