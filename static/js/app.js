/**
 * PermTrack Enterprise — Main Application Coordinator & Event Router
 * Minimal, Calm, Executive Precision Architecture
 */
(function() {
  let scraperStatusPollTimer = null;
  let wsReconnectTimer = null;
  let wsReconnectDelay = 2000;
  let lastWsDataRefresh = 0;
  let isWsHistoryReplay = true;
  let isSyncModalOpen = false;
  let isScraperJobActive = false;
  let authRetryTimer = null;
  let lastHiddenAt = 0;
  let lastFreshDataAt = 0;
  let isCurrentlyWaking = false;

  window._setServerWakeState = function(waking, attemptNum = 0) {
    isCurrentlyWaking = Boolean(waking);
    const ind = document.getElementById('sync-status-indicator');
    const syncBtn = document.getElementById('sync-console-btn');
    const bar = document.getElementById('top-loading-bar');
    if (waking) {
      if (ind) ind.innerText = attemptNum > 1 ? 'Waking…' : 'Connecting…';
      if (syncBtn) {
        syncBtn.classList.add('is-waking');
        syncBtn.title = 'Waking cloud server from standby — connecting automatically';
      }
      if (bar) bar.classList.add('active');
    } else {
      if (syncBtn) syncBtn.classList.remove('is-waking');
      if (ind && (ind.innerText === 'Waking…' || ind.innerText === 'Connecting…')) {
        ind.innerText = AppState.isAuthenticated ? 'Live' : 'Ready';
      }
    }
  };

  function registerAppServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
    });
  }

  async function bootAuthenticatedSession(hasWarmPaint = false) {
    clearTimeout(authRetryTimer);
    authRetryTimer = null;

    // Show calm skeleton instead of an error/retry card while server wakes on cold boot
    if (!hasWarmPaint && !AppState.movementData) {
      const ws = AppState.activeWorkspace || 'pulse';
      const contentEl = document.getElementById(`workspace-${ws}-content`);
      if (contentEl && typeof AppComponents !== 'undefined' && AppComponents.renderSkeleton) {
        const skelType = ws === 'pulse' ? 'pulse' : (ws === 'trucks' ? 'trucks' : 'table');
        contentEl.innerHTML = AppComponents.renderSkeleton(skelType);
      }
    }

    const authState = await checkInitialAuth();

    if (authState === 'authed') {
      await refreshCurrentHorizon();
      AppAPI.prefetchTruckEndorsements();
      AppAPI.prefetchCostCatalog();
      return;
    }

    if (authState === 'unauthed') {
      AppAPI.clearWarmSnapshot();
      AppState.movementData = null;
      document.querySelectorAll('.workspace-view').forEach(v => v.innerHTML = '');
      showAuthModal(true);
      return;
    }

    // Only reached if all ~35-40s of resilient retries failed (e.g. phone temporarily offline)
    window._setServerWakeState(true, 2);
    if (!hasWarmPaint && !AppState.movementData) {
      const ws = AppState.activeWorkspace || 'pulse';
      const contentEl = document.getElementById(`workspace-${ws}-content`);
      if (contentEl) {
        contentEl.innerHTML = `
          <div class="surface-panel" style="text-align:center;padding:3rem 1.5rem;color:var(--text-muted);max-width:460px;margin:2rem auto;">
            <div class="empty-state-icon" style="margin:0 auto 0.85rem auto;color:var(--accent-amber);border-color:rgba(245,158,11,0.3);background:var(--accent-amber-glow);">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" y1="20" x2="12.01" y2="20"/></svg>
            </div>
            <div style="font-weight:700;font-size:1.05rem;color:var(--text-primary);margin-bottom:0.4rem;">Still Connecting to Server</div>
            <div style="font-size:0.84rem;line-height:1.5;">
              Your connection appears offline or the server is taking longer than usual. Reconnecting automatically…
            </div>
          </div>
        `;
      }
    }
    authRetryTimer = setTimeout(() => {
      bootAuthenticatedSession(Boolean(AppState.movementData));
    }, 3000);
  }

  window.retryInitialBoot = function() {
    bootAuthenticatedSession(Boolean(AppState.movementData));
  };

  window.addEventListener('DOMContentLoaded', async () => {
    // 0. Register lightweight App-Shell Service Worker for instant mobile opens
    registerAppServiceWorker();

    // 1. Initialize Theme
    initTheme();

    // 2. Bind Global Shortcuts & Document Listeners
    bindGlobalListeners();

    // 3. Restore state from URL hash if present
    restoreStateFromUrlHash();
    syncWorkspaceTabs();
    syncCategoryFilterChips();

    // 4. Instant-paint from persistent localStorage warm snapshot (<30ms) while auth + live data verify in background
    let hasWarmPaint = false;
    const warm = (typeof AppAPI !== 'undefined' && AppAPI.loadWarmSnapshot)
      ? AppAPI.loadWarmSnapshot(AppState.horizonMode, AppState.anchorDate, AppState.customStartDate, AppState.customEndDate)
      : null;
    if (warm && warm.data) {
      AppState.movementData = warm.data;
      if (warm.data.horizon && warm.data.horizon.available_dates) {
        AppState.availableDates = warm.data.horizon.available_dates;
      }
      if (warm.user) {
        AppState.user = warm.user;
        updateUserBadge();
      }
      renderHeaderHorizonBar(warm.data.horizon);
      updatePortalFreshnessUI(warm.data);
      if (typeof AppAPI.loadCostCatalogSnapshot === 'function') {
        const warmCost = AppAPI.loadCostCatalogSnapshot();
        if (warmCost) AppState.costCatalogData = warmCost;
      }
      if (AppState.activeWorkspace === 'trucks' && typeof AppAPI.loadTrucksSnapshot === 'function') {
        const warmTrucks = AppAPI.loadTrucksSnapshot();
        if (warmTrucks) AppState.trucksData = warmTrucks;
      }
      if (AppState.activeWorkspace !== 'indents') {
        renderActiveWorkspace();
        hasWarmPaint = true;
      }
      const ind = document.getElementById('sync-status-indicator');
      if (ind) ind.innerText = 'Updating…';
    }

    // 5. Verify Auth & fetch fresh live horizon (WebSocket is opened on-demand only to keep Fly.io idle costs at zero)
    await bootAuthenticatedSession(hasWarmPaint);
  });

  window.addEventListener('hashchange', () => {
    if (!AppState.isAuthenticated) return;
    if (restoreStateFromUrlHash()) {
      syncWorkspaceTabs();
      syncCategoryFilterChips();
      window.refreshCurrentHorizon();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      lastHiddenAt = Date.now();
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
      return;
    }
    const awayMs = lastHiddenAt ? (Date.now() - lastHiddenAt) : 0;
    if (!AppState.isAuthenticated) {
      if (authRetryTimer) {
        bootAuthenticatedSession(Boolean(AppState.movementData));
      }
      return;
    }
    if ((isSyncModalOpen || isScraperJobActive) && !AppState.scraperWs) {
      initScraperWebSocket();
    }
    // Pre-wake Fly.io quietly when returning to a mobile tab after >2 min idle, and soft-refresh if >5 min stale
    if (awayMs > 120000) {
      AppAPI.wakeServerQuietly();
      const staleMs = lastFreshDataAt ? (Date.now() - lastFreshDataAt) : Infinity;
      if (staleMs > 300000 && !activeHorizonAbortController) {
        window.refreshCurrentHorizon(false, false);
        if (AppState.activeWorkspace === 'trucks' && typeof WorkspaceTrucks !== 'undefined' && WorkspaceTrucks.refreshFleet) {
          WorkspaceTrucks.refreshFleet();
        }
      }
    }
  });

  window.addEventListener('online', () => {
    if (!AppState.isAuthenticated) {
      bootAuthenticatedSession(Boolean(AppState.movementData));
      return;
    }
    AppAPI.wakeServerQuietly();
    const ind = document.getElementById('sync-status-indicator');
    if (isCurrentlyWaking || (ind && ind.innerText === 'Offline') || !AppState.movementData) {
      window.refreshCurrentHorizon(false, false);
    }
  });

  function syncStateToUrlHash() {
    if (!AppState.isAuthenticated) return;
    const p = new URLSearchParams();
    if (AppState.activeWorkspace) p.set('ws', AppState.activeWorkspace);
    if (AppState.horizonMode) p.set('mode', AppState.horizonMode);
    if (AppState.categoryFilter && AppState.categoryFilter !== 'ALL') p.set('cat', AppState.categoryFilter);

    if (AppState.horizonMode === 'range') {
      if (AppState.customStartDate) p.set('start', AppState.customStartDate);
      if (AppState.customEndDate) p.set('end', AppState.customEndDate);
    } else if (AppState.anchorDate) {
      p.set('date', AppState.anchorDate);
    }

    if (AppState.activeWorkspace === 'products' && AppState.productSubView && AppState.productSubView !== 'brands') {
      p.set('sub', AppState.productSubView);
    }
    if (AppState.activeWorkspace === 'trucks') {
      if (AppState.truckViewMode && AppState.truckViewMode !== 'board') {
        p.set('truckView', AppState.truckViewMode);
      }
      if (AppState.truckStatusTab && AppState.truckStatusTab !== 'ACTIVE') {
        p.set('truckTab', AppState.truckStatusTab);
      }
    }

    const newHash = '#' + p.toString();
    if (window.location.hash !== newHash) {
      history.replaceState(null, '', newHash);
    }
  }

  function restoreStateFromUrlHash() {
    const hash = window.location.hash.slice(1);
    if (!hash) return false;
    try {
      const p = new URLSearchParams(hash);
      const ws = p.get('ws');
      const mode = p.get('mode');
      const cat = p.get('cat');
      const date = p.get('date');
      const start = p.get('start');
      const end = p.get('end');
      const sub = p.get('sub');

      if (['pulse', 'products', 'indents', 'parties', 'godown', 'trucks'].includes(ws)) {
        AppState.activeWorkspace = ws;
      }
      if (['day', 'week', 'month', 'range'].includes(mode)) {
        AppState.horizonMode = mode;
      }
      if (['ALL', 'BEER', 'IMFL', 'CS'].includes(cat)) {
        AppState.categoryFilter = cat;
      }
      if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
        AppState.anchorDate = date;
      }
      if (start && end && /^\d{4}-\d{2}-\d{2}$/.test(start) && /^\d{4}-\d{2}-\d{2}$/.test(end)) {
        AppState.customStartDate = start;
        AppState.customEndDate = end;
      }
      if (sub && ['brands', 'costing', 'packs', 'picklist'].includes(sub)) {
        AppState.productSubView = sub;
      }
      const truckTab = p.get('truckTab');
      if (truckTab && ['ACTIVE', 'UNLOADING', 'NOT OPENED', 'NOT ARRIVED', 'INCIDENTS', 'COMPLETED', 'ALL'].includes(truckTab.toUpperCase())) {
        AppState.truckStatusTab = truckTab.toUpperCase();
      }
      const truckView = p.get('truckView');
      if (truckView && ['board', 'ledger', 'stock', 'history'].includes(truckView.toLowerCase())) {
        AppState.truckViewMode = truckView.toLowerCase();
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  function initTheme() {
    const savedTheme = localStorage.getItem('permtrack_theme') || 'dark';
    document.documentElement.setAttribute('data-theme', savedTheme);
    AppState.theme = savedTheme;
    updateThemeColorMeta(savedTheme);
    updateThemeToggleIcon();
  }

  function updateThemeColorMeta(theme) {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', theme === 'dark' ? '#11151F' : '#FFFFFF');
    }
  }

  window.toggleTheme = function() {
    const next = AppState.theme === 'dark' ? 'light' : 'dark';
    AppState.theme = next;
    localStorage.setItem('permtrack_theme', next);
    document.documentElement.setAttribute('data-theme', next);
    updateThemeColorMeta(next);
    updateThemeToggleIcon();
    AppUtils.showToast(`Switched to ${next === 'dark' ? 'Obsidian Reserve (Dark)' : 'Warm Alabaster (Light)'}`, 'info');
  };

  function updateThemeToggleIcon() {
    const btn = document.getElementById('theme-toggle-btn');
    if (!btn) return;
    if (AppState.theme === 'dark') {
      btn.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>`;
      btn.title = 'Switch to Light Theme';
    } else {
      btn.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`;
      btn.title = 'Switch to Dark Theme';
    }
  }

  // Fix 6 & 36: Auth overlay exposure and handling
  window.renderAuthOverlay = function(show) {
    showAuthModal(show);
  };

  async function checkInitialAuth() {
    try {
      const auth = await AppAPI.checkAuthStatus();
      if (auth && auth.transientError) {
        return 'transient';
      }
      if (!auth || !auth.authenticated) {
        return 'unauthed';
      }
      updateUserBadge();
      showAuthModal(false);
      return 'authed';
    } catch (e) {
      return 'transient';
    }
  }

  function updateUserBadge() {
    const el = document.getElementById('user-profile-badge');
    if (el && AppState.user) {
      const displayName = AppState.user.name || AppState.user.username || 'User';
      const initials = displayName
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .map(w => w[0].toUpperCase())
        .join('') || 'U';
      el.innerHTML = `
        <div class="user-badge-pill" title="${AppUtils.escapeHtml(displayName)}">
          <span class="user-avatar-dot" aria-hidden="true">${AppUtils.escapeHtml(initials)}</span>
          <span class="user-badge-name">${AppUtils.escapeHtml(displayName)}</span>
          <button type="button" class="user-logout-btn" onclick="handleLogout()" title="Log out (${AppUtils.escapeHtml(displayName)})" aria-label="Log out">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
              <polyline points="16 17 21 12 16 7"/>
              <line x1="21" y1="12" x2="9" y2="12"/>
            </svg>
          </button>
        </div>
      `;
    }
  }

  // Fix 6: Do not trim password; start WS and fetch data only after successful login
  window.handleLoginSubmit = async function(e) {
    if (e) e.preventDefault();
    const u = (document.getElementById('login-username').value || '').trim();
    const p = document.getElementById('login-password').value; // NOT trimmed
    const rememberEl = document.getElementById('login-remember');
    const rememberMe = rememberEl ? Boolean(rememberEl.checked) : true;
    const errEl = document.getElementById('login-error-msg');
    const submitBtn = e && e.target ? e.target.querySelector('button[type="submit"]') : null;
    const origBtnHTML = submitBtn ? submitBtn.innerHTML : '';
    if (errEl) errEl.innerText = '';
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.innerHTML = `<span style="display:inline-block;width:14px;height:14px;border:2px solid rgba(9,11,16,0.3);border-top-color:#090B10;border-radius:50%;animation:spin 0.7s linear infinite;margin-right:6px;"></span>Authenticating...`;
    }

    try {
      await AppAPI.login(u, p, rememberMe);
      showAuthModal(false);
      updateUserBadge();
      AppUtils.showToast('Terminal session authorized', 'success');
      await refreshCurrentHorizon();
      AppAPI.prefetchTruckEndorsements();
      AppAPI.prefetchCostCatalog();
    } catch (err) {
      if (errEl) errEl.innerText = err.message || 'Login failed';
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.innerHTML = origBtnHTML;
      }
    }
  };

  // Fix 6: Clear state, DOM and logs on logout
  window.handleLogout = async function() {
    isSyncModalOpen = false;
    isScraperJobActive = false;
    closeScraperWebSocket();
    clearTimeout(authRetryTimer);
    try {
      await AppAPI.logout();
    } catch (e) {}
    AppState.movementData = null;
    AppState.trucksData = null;
    AppState.scraperLogs = [];
    if (typeof AppAPI !== 'undefined' && AppAPI.invalidateMovementCache) {
      AppAPI.invalidateMovementCache();
    }
    if (typeof AppAPI !== 'undefined' && AppAPI.clearWarmSnapshot) {
      AppAPI.clearWarmSnapshot();
    }
    document.querySelectorAll('.workspace-view').forEach(v => v.innerHTML = '');
    showAuthModal(true);
  };

  function showAuthModal(show) {
    const overlay = document.getElementById('auth-modal-overlay');
    if (show && !AppState.isAuthenticated) {
      AppState.movementData = null;
      document.querySelectorAll('.workspace-view').forEach(v => v.innerHTML = '');
    }
    if (overlay) {
      overlay.style.display = show ? 'flex' : 'none';
    }
  }

  /**
   * Portal Freshness Timestamp & On-Demand Refresh Controls
   */
  let freshnessTickerTimer = null;
  let isPortalRefreshing = false;
  let isPortalQuickSyncing = false;

  function formatPortalElapsed(tsSeconds) {
    if (!tsSeconds || !Number.isFinite(Number(tsSeconds))) return '';
    const epochMs = Math.round(Number(tsSeconds) * 1000);
    const diffSec = Math.max(0, Math.floor((Date.now() - epochMs) / 1000));
    if (diffSec < 60) return 'just now';

    try {
      if (typeof Temporal !== 'undefined' && Temporal.Now && Temporal.Instant) {
        const nowInst = Temporal.Now.instant();
        const thenInst = Temporal.Instant.fromEpochMilliseconds(epochMs);
        const dur = nowInst.since(thenInst, { largestUnit: 'hour', smallestUnit: 'minute' });
        if (dur.hours >= 24) {
          const days = Math.floor(dur.hours / 24);
          const remHours = dur.hours % 24;
          if (typeof Intl !== 'undefined' && typeof Intl.DurationFormat === 'function') {
            const fmt = new Intl.DurationFormat(undefined, { style: 'narrow' });
            return `${fmt.format({ days, hours: remHours || undefined })} ago`;
          }
          return remHours ? `${days}d ${remHours}h ago` : `${days}d ago`;
        }
        if (typeof Intl !== 'undefined' && typeof Intl.DurationFormat === 'function') {
          const fmt = new Intl.DurationFormat(undefined, { style: 'narrow' });
          return `${fmt.format(dur)} ago`;
        }
      }
    } catch (_) {}

    const mins = Math.floor(diffSec / 60);
    const hours = Math.floor(mins / 60);
    const days = Math.floor(hours / 24);
    try {
      if (typeof Intl !== 'undefined' && typeof Intl.DurationFormat === 'function') {
        const fmt = new Intl.DurationFormat(undefined, { style: 'narrow' });
        if (days > 0) return `${fmt.format({ days, hours: (hours % 24) || undefined })} ago`;
        if (hours > 0) return `${fmt.format({ hours, minutes: (mins % 60) || undefined })} ago`;
        return `${fmt.format({ minutes: mins })} ago`;
      }
    } catch (_) {}

    if (days > 0) return (hours % 24) ? `${days}d ${hours % 24}h ago` : `${days}d ago`;
    if (hours > 0) return (mins % 60) ? `${hours}h ${mins % 60}m ago` : `${hours}h ago`;
    return `${mins}m ago`;
  }

  function refreshPortalRelativeTime() {
    const ts = AppState.portalLastUpdatedTs;
    const agoEl = document.getElementById('portal-last-updated-ago');
    const dotEl = document.getElementById('portal-freshness-dot');
    const modalEl = document.getElementById('sync-modal-last-updated');
    if (!ts) {
      if (agoEl) agoEl.textContent = '';
      return;
    }
    const elapsed = formatPortalElapsed(ts);
    if (agoEl) agoEl.textContent = elapsed ? `(${elapsed})` : '';

    const ageMinutes = Math.max(0, (Date.now() - Number(ts) * 1000) / 60000);
    if (dotEl) {
      dotEl.className = `freshness-dot ${ageMinutes <= 60 ? 'fresh' : (ageMinutes <= 240 ? 'aging' : 'stale')}`;
    }
    if (modalEl && AppState.portalLastUpdatedFull) {
      modalEl.textContent = `Last portal update: ${AppState.portalLastUpdatedFull}${elapsed ? ` (${elapsed})` : ''}`;
    }
  }

  function updatePortalFreshnessUI(data) {
    if (!data) return;
    if (data.last_updated_ts !== undefined) {
      AppState.portalLastUpdatedTs = data.last_updated_ts;
    }
    if (data.last_updated) {
      AppState.portalLastUpdatedDisplay = data.last_updated;
    }
    if (data.last_updated_full) {
      AppState.portalLastUpdatedFull = data.last_updated_full;
    }
    if (data.last_updated_iso) {
      AppState.portalLastUpdatedIso = data.last_updated_iso;
    }

    const timeEl = document.getElementById('portal-last-updated-time');
    const metaEl = document.getElementById('portal-freshness-meta');
    if (timeEl) {
      timeEl.textContent = AppState.portalLastUpdatedDisplay || 'Not synced yet';
      if (AppState.portalLastUpdatedIso) {
        timeEl.setAttribute('datetime', AppState.portalLastUpdatedIso);
      }
    }
    if (metaEl && AppState.portalLastUpdatedFull) {
      metaEl.title = `Last Assam Excise portal update: ${AppState.portalLastUpdatedFull}`;
    }
    refreshPortalRelativeTime();

    if (!freshnessTickerTimer) {
      freshnessTickerTimer = setInterval(refreshPortalRelativeTime, 30000);
    }
  }

  window.refreshPortalData = async function() {
    if (!AppState.isAuthenticated || isPortalRefreshing) return;
    isPortalRefreshing = true;
    const btn = document.getElementById('portal-refresh-btn');
    if (btn) {
      btn.classList.add('is-spinning');
      btn.setAttribute('aria-busy', 'true');
      btn.setAttribute('aria-disabled', 'true');
    }
    try {
      await window.refreshCurrentHorizon(true, true);
      if (AppState.activeWorkspace === 'trucks' && typeof WorkspaceTrucks !== 'undefined' && WorkspaceTrucks.refreshFleet) {
        await WorkspaceTrucks.refreshFleet();
      }
    } finally {
      isPortalRefreshing = false;
      if (btn) {
        btn.classList.remove('is-spinning');
        btn.removeAttribute('aria-busy');
        btn.removeAttribute('aria-disabled');
      }
    }
  };

  window.triggerPortalSyncQuick = async function() {
    if (!AppState.isAuthenticated || isPortalQuickSyncing) return;
    isPortalQuickSyncing = true;
    const btn = document.getElementById('portal-sync-now-btn');
    const labelSpan = btn ? btn.querySelector('span') : null;
    if (btn) {
      btn.classList.add('is-syncing');
      btn.setAttribute('aria-busy', 'true');
      btn.setAttribute('aria-disabled', 'true');
    }
    if (labelSpan) labelSpan.textContent = 'Syncing…';
    try {
      AppUtils.showToast('Triggering live Assam Excise portal sync…', 'info');
      const res = await AppAPI.triggerScraper();
      if (res && res.error) {
        throw new Error(res.error);
      }
      isScraperJobActive = true;
      initScraperWebSocket();
      appendScraperLog('🚀 Live portal sync triggered from top bar.\n');
      AppUtils.showToast('Portal sync started — data will refresh automatically once complete.', 'success');
    } catch (e) {
      AppUtils.showToast('Failed to trigger portal sync: ' + (e.message || e), 'danger');
    } finally {
      setTimeout(() => {
        isPortalQuickSyncing = false;
        if (btn) {
          btn.classList.remove('is-syncing');
          btn.removeAttribute('aria-busy');
          btn.removeAttribute('aria-disabled');
        }
        if (labelSpan) labelSpan.textContent = 'Sync Portal';
      }, 3000);
    }
  };

  /**
   * Main Horizon Loader & Workspace Synchronizer
   */
  let activeHorizonAbortController = null;
  let horizonRequestSeq = 0;

  window.refreshCurrentHorizon = async function(showLoadingToast = false, forceRefresh = false) {
    if (!AppState.isAuthenticated) return;

    if (activeHorizonAbortController) {
      activeHorizonAbortController.abort();
    }
    const controller = new AbortController();
    activeHorizonAbortController = controller;
    const reqId = ++horizonRequestSeq;
    let didTimeout = false;
    const fetchTimeoutId = setTimeout(() => {
      didTimeout = true;
      controller.abort();
    }, 48000);

    const ind = document.getElementById('sync-status-indicator');
    const bar = document.getElementById('top-loading-bar');
    if (ind && !isCurrentlyWaking) ind.innerText = 'Updating…';
    if (bar) bar.classList.add('active');

    if (!AppState.movementData) {
      const ws = AppState.activeWorkspace || 'pulse';
      const contentEl = document.getElementById(`workspace-${ws}-content`);
      if (contentEl && typeof AppComponents !== 'undefined' && AppComponents.renderSkeleton) {
        const skelType = ws === 'pulse' ? 'pulse' : 'table';
        contentEl.innerHTML = AppComponents.renderSkeleton(skelType);
      }
    }

    try {
      const data = await AppAPI.fetchMovementAnalytics(
        AppState.horizonMode,
        AppState.anchorDate,
        AppState.customStartDate,
        AppState.customEndDate,
        controller.signal,
        forceRefresh
      );

      if (reqId !== horizonRequestSeq || controller.signal.aborted) return;

      if (data.horizon && data.horizon.available_dates) {
        AppState.availableDates = data.horizon.available_dates;
      }

      // Synchronize Header Time-Horizon Bar & Bounds
      renderHeaderHorizonBar(data.horizon);

      // Update Portal Freshness Timestamp UI
      updatePortalFreshnessUI(data);

      // Render Active Workspace
      renderActiveWorkspace();

      // Persist state in URL hash
      syncStateToUrlHash();
      lastFreshDataAt = Date.now();

      if (ind) {
        ind.innerText = 'Live';
        const syncBtn = document.getElementById('sync-console-btn');
        if (syncBtn) {
          syncBtn.classList.remove('is-waking');
          syncBtn.title = `Assam State Excise Live Terminal • Portal updated: ${data.last_updated_full || data.last_updated || 'Live'}`;
        }
      }
      if (showLoadingToast) {
        const updatedSuffix = data.last_updated ? ` (Last update: ${data.last_updated})` : '';
        AppUtils.showToast(`Portal refreshed${updatedSuffix}`, 'success');
      }
    } catch (e) {
      if (e && e.name === 'AbortError' && !didTimeout) return;
      if (reqId !== horizonRequestSeq) return;
      const errMsg = didTimeout ? 'Request timed out (server waking up — please retry)' : (e.message || 'Server unreachable');
      console.error('Failed to refresh horizon:', e);
      if (ind) ind.innerText = 'Offline';
      if (showLoadingToast || forceRefresh) {
        AppUtils.showToast(`Refresh failed: ${errMsg}`, 'danger');
      }

      if (!AppState.movementData) {
        const ws = AppState.activeWorkspace || 'pulse';
        const contentEl = document.getElementById(`workspace-${ws}-content`);
        if (contentEl) {
          contentEl.innerHTML = `
            <div class="surface-panel" style="text-align:center;padding:3.5rem 1.5rem;color:var(--text-muted);max-width:480px;margin:2rem auto;">
              <div class="empty-state-icon" style="margin:0 auto 0.85rem auto;color:var(--accent-amber);border-color:rgba(245,158,11,0.3);background:var(--accent-amber-glow);">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" y1="20" x2="12.01" y2="20"/></svg>
              </div>
              <div style="font-weight:700;font-size:1.05rem;color:var(--text-primary);margin-bottom:0.45rem;">Connection to Excise Terminal Interrupted</div>
              <div style="font-size:0.84rem;line-height:1.5;margin-bottom:1.25rem;">
                ${AppUtils.escapeHtml(errMsg)}
              </div>
              <button type="button" class="action-btn" onclick="window.refreshCurrentHorizon(true, true)" style="margin:0 auto;padding:8px 18px;font-weight:700;background:var(--accent-amber);color:#090B10;border:none;cursor:pointer;">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
                <span>Reconnect &amp; Refresh</span>
              </button>
            </div>
          `;
        }
      }
    } finally {
      clearTimeout(fetchTimeoutId);
      if (reqId === horizonRequestSeq) {
        if (activeHorizonAbortController === controller) {
          activeHorizonAbortController = null;
        }
        if (bar) bar.classList.remove('active');
      }
    }
  };

  function renderHeaderHorizonBar(horizon) {
    if (!horizon) return;

    // Active pill state
    document.querySelectorAll('.horizon-pill').forEach(el => {
      const mode = el.getAttribute('data-mode');
      el.classList.toggle('active', mode === AppState.horizonMode);
    });

    // Update stepper label
    const labelEl = document.getElementById('stepper-current-label');
    if (labelEl) {
      labelEl.innerText = horizon.display_label || 'Current Period';
    }

    // Fix 17: Stepping bounds & disable buttons at bounds
    const avail = AppState.availableDates || [];
    const mode = AppState.horizonMode;
    let canStepBack = true;
    let canStepForward = true;

    if (avail.length > 0) {
      const earliestKey = avail[0];
      const latestKey = avail[avail.length - 1];

      if (mode === 'day') {
        const curKey = horizon.start_date_key;
        const curIdx = avail.indexOf(curKey);
        if (curIdx <= 0) canStepBack = false;
        if (curIdx >= avail.length - 1 || curIdx === -1) canStepForward = false;
      } else if (mode === 'month') {
        const curYM = horizon.start_date ? horizon.start_date.slice(0, 7).replace('-', '') : '';
        const earliestYM = earliestKey.slice(0, 6);
        const latestYM = latestKey.slice(0, 6);
        if (curYM <= earliestYM) canStepBack = false;
        if (curYM >= latestYM) canStepForward = false;
      }
    }

    const btnBack = document.getElementById('stepper-btn-back');
    const btnForward = document.getElementById('stepper-btn-forward');
    if (btnBack) btnBack.disabled = !canStepBack;
    if (btnForward) btnForward.disabled = !canStepForward;

    const jumpTodayBtn = document.getElementById('jump-today-btn');
    if (jumpTodayBtn) {
      const showToday = (mode === 'day' && canStepForward) || (mode === 'range');
      jumpTodayBtn.style.display = showToday ? 'inline-flex' : 'none';
    }

    // Fix 8: Update PDF menu item label
    updatePdfExportLabel(horizon);
  }

  window.jumpToToday = function() {
    AppState.horizonMode = 'day';
    AppState.anchorDate = null;
    syncStateToUrlHash();
    window.refreshCurrentHorizon();
  };

  // Fix 8: "Download Daily PDF (DD-Mon-YYYY)"
  function updatePdfExportLabel(horizon) {
    const pdfLabel = document.getElementById('export-pdf-label');
    if (!pdfLabel) return;

    const avail = horizon.available_dates || AppState.availableDates || [];
    let targetKey = horizon.start_date_key;
    if (AppState.horizonMode === 'day') {
      targetKey = horizon.start_date_key || horizon.end_date_key;
    } else {
      const eligible = avail.filter(k => k <= horizon.end_date_key).sort();
      targetKey = eligible.length > 0 ? eligible[eligible.length - 1] : horizon.end_date_key;
    }
    const displayDate = AppUtils.formatDateKeyToDisplay(targetKey);
    pdfLabel.innerText = `Download Daily PDF (${displayDate})`;
  }

  function parseYMD(str) {
    const parts = String(str || '').split('-').map(Number);
    return { y: parts[0], m: parts[1] || 1, d: parts[2] || 1 };
  }
  function formatYMD(dt) {
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const d = String(dt.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  function addDaysUTC(str, days) {
    const p = parseYMD(str);
    const dt = new Date(Date.UTC(p.y, p.m - 1, p.d + days));
    return formatYMD(dt);
  }
  function addMonthsUTC(str, months) {
    const p = parseYMD(str);
    const dt = new Date(Date.UTC(p.y, p.m - 1 + months, 1));
    return formatYMD(dt);
  }

  window.setHorizonMode = function(mode) {
    AppState.horizonMode = mode;
    if (mode === 'day') {
      AppState.anchorDate = null;
    }
    syncStateToUrlHash();
    window.refreshCurrentHorizon();
  };

  /**
   * Smart Period Stepping with Pure UTC Date Math (No Timezone Drift)
   */
  window.stepPeriod = function(direction) {
    const data = AppState.movementData;
    if (!data || !data.horizon) return;
    const h = data.horizon;
    const mode = AppState.horizonMode;
    const avail = AppState.availableDates || [];

    if (avail.length === 0) return;

    if (mode === 'day') {
      const curKey = h.start_date_key;
      const curIdx = avail.indexOf(curKey);
      if (curIdx === -1) {
        if (direction < 0) {
          AppState.anchorDate = AppUtils.formatDateKeyToInput(avail[avail.length - 1]);
        }
      } else {
        const nextIdx = curIdx + direction;
        if (nextIdx >= 0 && nextIdx < avail.length) {
          AppState.anchorDate = AppUtils.formatDateKeyToInput(avail[nextIdx]);
        } else {
          return; // Clamped at bound
        }
      }
      syncStateToUrlHash();
      window.refreshCurrentHorizon();
    } else if (mode === 'week') {
      const baseStr = AppState.anchorDate || h.end_date || h.start_date;
      const targetStr = addDaysUTC(baseStr, direction * 7);
      const targetKey = targetStr.replace(/-/g, '');
      const earliestKey = avail[0];
      const latestKey = avail[avail.length - 1];

      if (targetKey < earliestKey && direction < 0) return;
      if (targetKey > latestKey && direction > 0) return;

      AppState.anchorDate = targetStr;
      syncStateToUrlHash();
      window.refreshCurrentHorizon();
    } else if (mode === 'month') {
      const baseStr = AppState.anchorDate || h.start_date;
      const targetStr = addMonthsUTC(baseStr, direction);
      const targetYM = targetStr.slice(0, 7).replace('-', '');
      const earliestYM = avail[0].slice(0, 6);
      const latestYM = avail[avail.length - 1].slice(0, 6);

      if (targetYM < earliestYM && direction < 0) return;
      if (targetYM > latestYM && direction > 0) return;

      AppState.anchorDate = targetStr;
      syncStateToUrlHash();
      window.refreshCurrentHorizon();
    } else if (mode === 'range') {
      if (h.start_date && h.end_date) {
        const p1 = parseYMD(h.start_date);
        const p2 = parseYMD(h.end_date);
        const dt1 = Date.UTC(p1.y, p1.m - 1, p1.d);
        const dt2 = Date.UTC(p2.y, p2.m - 1, p2.d);
        const span = Math.max(1, Math.round((dt2 - dt1) / 86400000)) + 1;
        const shiftDays = span * direction;
        AppState.customStartDate = addDaysUTC(h.start_date, shiftDays);
        AppState.customEndDate = addDaysUTC(h.end_date, shiftDays);
        syncStateToUrlHash();
        window.refreshCurrentHorizon();
      }
    }
  };

  window.handleDayClick = function(dateKey) {
    AppState.horizonMode = 'day';
    AppState.anchorDate = AppUtils.formatDateKeyToInput(dateKey);
    syncStateToUrlHash();
    window.refreshCurrentHorizon();
  };

  /**
   * Intuitive Period Picker Popover (Fix 18: dynamic month list; Fix 19: rename button)
   */
  window.openPeriodPicker = function() {
    const modal = document.getElementById('period-picker-modal');
    const body = document.getElementById('period-picker-body');
    if (!modal || !body) return;

    const mode = AppState.horizonMode;
    const avail = AppState.availableDates || [];
    const curDateKey = (AppState.movementData && AppState.movementData.horizon) ? AppState.movementData.horizon.start_date_key : '';
    const latestDateKey = avail.length > 0 ? avail[avail.length - 1] : '';

    if (mode === 'day') {
      const recentDates = avail.slice(-6).reverse();
      const latestLabel = latestDateKey ? `Latest (${AppUtils.formatDateKeyToDisplay(latestDateKey)})` : 'Latest Date';

      body.innerHTML = `
        <div style="font-size:0.8rem;color:var(--text-muted);margin-bottom:1rem;">Select an operating day to inspect:</div>
        
        <div style="margin-bottom:1rem;">
          <label style="font-size:0.75rem;text-transform:uppercase;color:var(--text-muted);font-weight:600;display:block;margin-bottom:4px;">Direct Date</label>
          <input type="date" id="single-date-picker-input" class="search-input" value="${AppUtils.formatDateKeyToInput(curDateKey)}" />
        </div>

        <div style="margin-bottom:1.25rem;">
          <div style="font-size:0.75rem;text-transform:uppercase;color:var(--text-muted);font-weight:600;margin-bottom:6px;">Available Operating Dates</div>
          <div style="display:flex;flex-wrap:wrap;gap:6px;">
            <button class="action-btn" style="padding:4px 8px;font-size:0.775rem;background:var(--accent-amber-glow);color:var(--accent-amber);" onclick="setSpecificDate(null)">
              ${AppUtils.escapeHtml(latestLabel)}
            </button>
            ${recentDates.map(dk => `
              <button class="action-btn ${dk === curDateKey ? 'active' : ''}" style="padding:4px 8px;font-size:0.775rem;" onclick="setSpecificDate('${dk}')">
                ${AppUtils.formatDateKeyToDisplay(dk)}
              </button>
            `).join('')}
          </div>
        </div>

        <div style="display:flex;justify-content:flex-end;gap:0.5rem;">
          <button class="action-btn" onclick="closePeriodPicker()">Cancel</button>
          <button class="action-btn" style="background:var(--accent-amber);color:#090B10;font-weight:700;" onclick="applySingleDateInput()">Apply Date</button>
        </div>
      `;
    } else if (mode === 'month') {
      // Fix 18: Build dynamic month list from available_dates
      const monthMap = {};
      const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

      avail.forEach(dk => {
        const ym = `${dk.slice(0, 4)}-${dk.slice(4, 6)}`;
        if (!monthMap[ym]) {
          const mIdx = parseInt(dk.slice(4, 6), 10) - 1;
          const y = dk.slice(0, 4);
          monthMap[ym] = {
            key: `${ym}-01`,
            label: `${monthNames[mIdx]} ${y}`,
            count: 0
          };
        }
        monthMap[ym].count++;
      });

      const months = Object.keys(monthMap).sort().reverse().map(k => monthMap[k]);

      body.innerHTML = `
        <div style="font-size:0.8rem;color:var(--text-muted);margin-bottom:1rem;">Select a monthly cycle:</div>
        <div style="display:flex;flex-direction:column;gap:6px;margin-bottom:1.25rem;">
          ${months.map(m => `
            <button class="action-btn" style="justify-content:space-between;padding:8px 12px;font-size:0.85rem;" onclick="setSpecificMonth('${m.key}')">
              <span style="font-weight:600;">${m.label}</span>
              <span style="font-size:0.75rem;color:var(--text-muted);">${m.count} operating days</span>
            </button>
          `).join('')}
        </div>
        <div style="display:flex;justify-content:flex-end;">
          <button class="action-btn" onclick="closePeriodPicker()">Cancel</button>
        </div>
      `;
    } else {
      closePeriodPicker();
      openDateRangeModal();
      return;
    }

    modal.classList.add('open');
  };

  window.closePeriodPicker = function() {
    const modal = document.getElementById('period-picker-modal');
    if (modal) modal.classList.remove('open');
  };

  window.setSpecificDate = function(dateKey) {
    AppState.horizonMode = 'day';
    AppState.anchorDate = dateKey ? AppUtils.formatDateKeyToInput(dateKey) : null;
    closePeriodPicker();
    window.refreshCurrentHorizon();
  };

  window.setSpecificMonth = function(monthDateStr) {
    AppState.horizonMode = 'month';
    AppState.anchorDate = monthDateStr;
    closePeriodPicker();
    window.refreshCurrentHorizon();
  };

  window.applySingleDateInput = function() {
    const inp = document.getElementById('single-date-picker-input');
    if (!inp || !inp.value) return;
    AppState.horizonMode = 'day';
    AppState.anchorDate = inp.value;
    closePeriodPicker();
    window.refreshCurrentHorizon();
  };

  /**
   * Custom Range Modal
   */
  window.openDateRangeModal = function() {
    const modal = document.getElementById('custom-range-modal');
    const startInp = document.getElementById('range-modal-start');
    const endInp = document.getElementById('range-modal-end');
    if (modal) {
      if (AppState.movementData && AppState.movementData.horizon) {
        const h = AppState.movementData.horizon;
        if (startInp) startInp.value = h.start_date || '';
        if (endInp) endInp.value = h.end_date || '';
      }
      modal.classList.add('open');
    }
  };

  window.closeDateRangeModal = function() {
    const modal = document.getElementById('custom-range-modal');
    if (modal) modal.classList.remove('open');
  };

  window.applyDateRangeModal = function() {
    const s = document.getElementById('range-modal-start').value;
    const e = document.getElementById('range-modal-end').value;
    if (!s || !e) {
      AppUtils.showToast('Please select both start and end date', 'warning');
      return;
    }
    if (s > e) {
      AppUtils.showToast('Start date must be before end date', 'warning');
      return;
    }
    AppState.horizonMode = 'range';
    AppState.customStartDate = s;
    AppState.customEndDate = e;
    closeDateRangeModal();
    syncStateToUrlHash();
    window.refreshCurrentHorizon();
  };

  /**
   * Export Dropdown
   */
  window.toggleExportDropdown = function(e) {
    if (e) e.stopPropagation();
    const menu = document.getElementById('export-dropdown-menu');
    if (menu) menu.classList.toggle('open');
  };

  window.closeExportDropdown = function() {
    const menu = document.getElementById('export-dropdown-menu');
    if (menu) menu.classList.remove('open');
  };

  /**
   * Scraper Live Sync Modal, Polling & On-Demand WebSocket
   * WebSocket connects ONLY while the Sync Console modal is open or a scrape job is running,
   * allowing Fly.io auto_stop_machines to suspend idle instances and keep hosting costs flat.
   */
  window.openSyncModal = function() {
    const modal = document.getElementById('sync-modal');
    if (modal) {
      isSyncModalOpen = true;
      modal.classList.add('open');
      updateModalLogs();
      initScraperWebSocket();
      pollScraperJobStatus();
      if (!scraperStatusPollTimer) {
        scraperStatusPollTimer = setInterval(pollScraperJobStatus, 3000);
      }
    }
  };

  window.closeSyncModal = function() {
    isSyncModalOpen = false;
    const modal = document.getElementById('sync-modal');
    if (modal) modal.classList.remove('open');
    if (scraperStatusPollTimer) {
      clearInterval(scraperStatusPollTimer);
      scraperStatusPollTimer = null;
    }
    if (!isScraperJobActive) {
      closeScraperWebSocket();
    }
  };

  async function pollScraperJobStatus() {
    try {
      const status = await AppAPI.getScraperStatus();
      updateSyncModalStatusUI(status);
    } catch (e) {}
  }

  function updateSyncModalStatusUI(st) {
    if (!st) return;
    const dot = document.getElementById('sync-job-dot');
    const stageEl = document.getElementById('sync-job-stage');
    const detailsEl = document.getElementById('sync-job-details');
    const prgEl = document.getElementById('sync-job-progress');
    const cancelBtn = document.getElementById('sync-cancel-btn');

    const isRunning = Boolean(st.is_running || st.status === 'running');
    const isFailed = st.status === 'failed' || st.success === false;
    isScraperJobActive = isRunning;

    if (dot) {
      dot.className = `sync-dot ${isRunning ? 'live' : (isFailed ? 'error' : 'idle')}`;
    }
    if (stageEl) {
      stageEl.innerText = isRunning ? (st.stage || 'Scraping in progress...') : (st.error || isFailed ? 'Error / Failed' : (st.status || 'Idle'));
    }
    if (detailsEl) {
      const elapsed = st.elapsed_seconds ? `${Math.round(st.elapsed_seconds)}s elapsed` : '';
      const targetDate = st.date || st.target_date;
      const dateTarget = targetDate ? `Target: ${targetDate}` : '';
      detailsEl.innerText = [dateTarget, elapsed].filter(Boolean).join(' • ') || 'Standby';
    }
    if (prgEl) {
      const pct = (st.progress !== undefined) ? st.progress : (st.progress_percent || 0);
      prgEl.innerText = isRunning ? `${pct}%` : '';
    }
    if (cancelBtn) {
      cancelBtn.style.display = isRunning ? 'inline-flex' : 'none';
    }
    if (!isRunning && !isSyncModalOpen) {
      closeScraperWebSocket();
    }
  }

  window.cancelSyncJob = async function() {
    if (!confirm('Cancel the active scraper job?')) return;
    try {
      await AppAPI.cancelScraper();
      isScraperJobActive = false;
      AppUtils.showToast('Scraper job cancelled', 'info');
      pollScraperJobStatus();
    } catch (e) {
      AppUtils.showToast('Failed to cancel job: ' + e.message, 'danger');
    }
  };

  window.triggerSyncNowFromModal = async function() {
    try {
      AppUtils.showToast('Triggering background scraper sync...', 'info');
      await AppAPI.triggerScraper();
      isScraperJobActive = true;
      initScraperWebSocket();
      appendScraperLog('🚀 Scraper job triggered from executive console.\n');
      pollScraperJobStatus();
    } catch (e) {
      AppUtils.showToast('Failed to trigger sync: ' + e.message, 'danger');
    }
  };

  // Fix 7: Call triggerScraper(dateStr, 'BOTH', 7) with normalized DD-MM-YYYY
  window.triggerBackfillFromInput = async function() {
    const inp = document.getElementById('sync-backfill-date-input');
    if (!inp || !inp.value) {
      AppUtils.showToast('Please select a date for backfill', 'warning');
      return;
    }

    // Convert YYYY-MM-DD input value to DD-MM-YYYY format
    const parts = inp.value.split('-');
    if (parts.length !== 3) {
      AppUtils.showToast('Invalid date format', 'warning');
      return;
    }
    const dateFormatted = `${parts[2]}-${parts[1]}-${parts[0]}`;

    try {
      AppUtils.showToast(`Dispatching scraper backfill for ${dateFormatted}...`, 'info');
      await AppAPI.triggerScraper(dateFormatted, 'BOTH', 7);
      isScraperJobActive = true;
      initScraperWebSocket();
      appendScraperLog(`🚀 Cloud backfill dispatched for ${dateFormatted}.\n`);
      pollScraperJobStatus();
    } catch (e) {
      AppUtils.showToast('Failed to dispatch backfill: ' + e.message, 'danger');
    }
  };

  function updateModalLogs() {
    const logBox = document.getElementById('sync-modal-logs');
    if (logBox) {
      logBox.innerText = AppState.scraperLogs.length > 0
        ? AppState.scraperLogs.join('\n')
        : 'Terminal standby. Ready for sync trigger or real-time log streaming.';
      logBox.scrollTop = logBox.scrollHeight;
    }
  }

  // Fix 20: Split incoming lines before storing to avoid doubled blank lines
  function appendScraperLog(rawChunk) {
    if (!rawChunk) return;
    const lines = String(rawChunk).split('\n');
    lines.forEach(l => {
      const trimmed = l.trimEnd();
      if (trimmed || AppState.scraperLogs[AppState.scraperLogs.length - 1] !== '') {
        AppState.scraperLogs.push(trimmed);
      }
    });
    if (AppState.scraperLogs.length > 500) {
      AppState.scraperLogs = AppState.scraperLogs.slice(-500);
    }
    updateModalLogs();
  }

  function closeScraperWebSocket() {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
    if (AppState.scraperWs) {
      const ws = AppState.scraperWs;
      AppState.scraperWs = null;
      try {
        ws.onclose = null;
        ws.close(1000, 'Idle');
      } catch (e) {}
    }
  }

  // On-demand WebSocket: only stays open when Sync Console is open or a sync job is actively running
  function initScraperWebSocket() {
    if (!AppState.isAuthenticated || document.hidden) return;
    if (!isSyncModalOpen && !isScraperJobActive) return;
    if (AppState.scraperWs && (AppState.scraperWs.readyState === WebSocket.OPEN || AppState.scraperWs.readyState === WebSocket.CONNECTING)) {
      return;
    }

    try {
      const loc = window.location;
      const wsProto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${wsProto}//${loc.host}/ws/run`;
      const ws = new WebSocket(wsUrl);
      AppState.scraperWs = ws;

      ws.onopen = () => {
        wsReconnectDelay = 2000;
        isWsHistoryReplay = true;
      };

      ws.onmessage = (event) => {
        const text = event.data || '';
        appendScraperLog(text);

        // Ignore replay of past history
        if (isWsHistoryReplay) {
          isWsHistoryReplay = false;
          return;
        }

        // Trigger refresh only on exact server completion markers, debounced to >= 10s
        const isCompletion = text.includes('SUCCESS: Permit scraping') || text.includes('Webhook received & saved');
        if (isCompletion) {
          isScraperJobActive = false;
          const now = Date.now();
          if (now - lastWsDataRefresh > 10000) {
            lastWsDataRefresh = now;
            AppUtils.showToast('Live portal sync completed — refreshing terminal...', 'info');
            window.refreshCurrentHorizon(false, true);
          }
          if (!isSyncModalOpen) {
            setTimeout(() => {
              if (!isSyncModalOpen && !isScraperJobActive) closeScraperWebSocket();
            }, 3000);
          }
        }
      };

      ws.onerror = () => {};

      ws.onclose = (event) => {
        if (AppState.scraperWs === ws) {
          AppState.scraperWs = null;
        }
        // Only reconnect if authenticated, tab is visible, and modal/job still needs live stream
        if (event.code === 1008 || !AppState.isAuthenticated || document.hidden || (!isSyncModalOpen && !isScraperJobActive)) {
          return;
        }
        clearTimeout(wsReconnectTimer);
        wsReconnectTimer = setTimeout(() => {
          wsReconnectDelay = Math.min(60000, wsReconnectDelay * 1.5);
          initScraperWebSocket();
        }, wsReconnectDelay);
      };
    } catch (e) {}
  }

  /**
   * Category Filter Handler (Fix 12: Updates active state across tabs & overview)
   */
  window.setCategoryFilter = function(cat) {
    AppState.categoryFilter = cat;
    window.syncCategoryFilterChips();
    syncStateToUrlHash();
    renderActiveWorkspace();
  };

  window.syncCategoryFilterChips = function() {
    const cat = AppState.categoryFilter || 'ALL';
    document.querySelectorAll('.category-chips .chip-btn').forEach(b => {
      b.classList.toggle('active', b.getAttribute('data-cat') === cat);
    });
    document.querySelectorAll('.cat-interactive-card').forEach(b => {
      b.classList.toggle('active-filter', b.getAttribute('data-cat') === cat);
    });
  };

  window.syncStateToUrlHash = syncStateToUrlHash;

  window.resetActiveFilters = function() {
    AppState.categoryFilter = 'ALL';
    AppState.productSearchQuery = '';
    AppState.costSearchQuery = '';
    AppState.costPackFilter = 'ALL';
    AppState.costShowUnpriced = false;
    AppState.indentSearchQuery = '';
    AppState.partySearchQuery = '';
    AppState.truckSearchQuery = '';
    AppState.truckSupplierFilter = '';
    AppState.godownVarianceOnly = false;
    if (AppState.activeWorkspace === 'trucks') {
      AppState.truckStatusTab = 'ALL';
    }
    if (AppState.activeWorkspace === 'indents') {
      AppState.indentStatusTab = 'ALL';
    }
    window.syncCategoryFilterChips();
    syncStateToUrlHash();
    renderActiveWorkspace();
    AppUtils.showToast('Search & filters cleared', 'info');
  };

  /**
   * Workspace Switcher (Fix 31: Day mode switch to month when opening Godown)
   */
  window.switchWorkspace = async function(ws) {
    const prevWs = AppState.activeWorkspace;
    AppState.activeWorkspace = ws;
    syncWorkspaceTabs();
    if (prevWs !== ws) {
      try {
        window.scrollTo({ top: 0, behavior: 'instant' });
      } catch (_) {
        window.scrollTo(0, 0);
      }
    }

    if (ws === 'godown' && AppState.horizonMode === 'day') {
      const dayDateKey = (AppState.movementData && AppState.movementData.horizon)
        ? AppState.movementData.horizon.start_date_key
        : AppState.anchorDate;
      AppState._godownMonthSwitchedFromDay = dayDateKey;
      AppState._prevHorizonBeforeGodown = 'day';
      AppState.horizonMode = 'month';
      AppState.anchorDate = dayDateKey ? AppUtils.formatDateKeyToInput(dayDateKey) : null;
      syncStateToUrlHash();
      await window.refreshCurrentHorizon();
      return;
    }

    if (prevWs === 'godown' && ws !== 'godown' && AppState._prevHorizonBeforeGodown === 'day') {
      const prevDayKey = AppState._godownMonthSwitchedFromDay;
      delete AppState._prevHorizonBeforeGodown;
      delete AppState._godownMonthSwitchedFromDay;
      AppState.horizonMode = 'day';
      AppState.anchorDate = prevDayKey ? AppUtils.formatDateKeyToInput(prevDayKey) : AppState.anchorDate;
      syncStateToUrlHash();
      await window.refreshCurrentHorizon();
      return;
    }

    syncStateToUrlHash();
    renderActiveWorkspace();
  };

  window.syncWorkspaceTabs = function() {
    const ws = AppState.activeWorkspace;
    document.body.setAttribute('data-active-ws', ws || 'pulse');

    document.querySelectorAll('.desktop-workspace-nav .nav-tab-btn').forEach(t => {
      t.classList.toggle('active', t.getAttribute('data-ws') === ws);
    });

    document.querySelectorAll('.mobile-bottom-nav .mobile-nav-item').forEach(m => {
      m.classList.toggle('active', m.getAttribute('data-ws') === ws);
    });

    document.querySelectorAll('.workspace-view').forEach(v => {
      v.classList.toggle('active', v.id === `workspace-${ws}-content`);
    });
  };

  function renderActiveWorkspace() {
    const ws = AppState.activeWorkspace;
    if (ws === 'pulse') WorkspacePulse.render();
    else if (ws === 'products') WorkspaceProducts.render();
    else if (ws === 'indents') WorkspaceIndents.render();
    else if (ws === 'parties') WorkspaceParties.render();
    else if (ws === 'godown') WorkspaceGodown.render();
    else if (ws === 'trucks') WorkspaceTrucks.render();
  }

  window.renderActiveWorkspace = renderActiveWorkspace;

  /**
   * Inspector Drawers (Permit, Party, Brand)
   */
  window.inspectPermit = async function(permitKey) {
    let data = AppState.movementData;
    if (!data) return;
    if (data.permits_omitted && typeof AppAPI !== 'undefined' && AppAPI.ensurePermitsLoaded) {
      try {
        await AppAPI.ensurePermitsLoaded();
        data = AppState.movementData;
      } catch (e) {
        AppUtils.showToast('Could not load permit details', 'danger');
        return;
      }
    }
    if (!data || !data.permits) return;
    const allGroups = WorkspaceIndents.groupPermits(data.permits);
    const g = allGroups.find(item => item.key === permitKey || item.permitNumber === permitKey);
    if (!g) return;

    AppState.drawerItem = g;
    AppState.drawerType = 'permit';

    const titleEl = document.getElementById('drawer-title');
    const subEl = document.getElementById('drawer-subtitle');
    const bodyEl = document.getElementById('drawer-body');

    titleEl.innerText = g.retailerName || g.licenseeName;
    subEl.innerText = `Challan: ${g.challanDate} • Transit Pass: ${g.transitPass || 'Pending'}`;

    bodyEl.innerHTML = `
      <div class="drawer-action-bar">
        <button class="action-btn" data-action="copy-pass" data-val="${AppUtils.escapeHtml(g.transitPass || g.permitNumber || '')}">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
          <span>Copy Pass #</span>
        </button>
        <button class="action-btn" data-action="copy-vehicle" data-val="${AppUtils.escapeHtml(g.vehicleNumber || '')}">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
          <span>Copy Vehicle #</span>
        </button>
        <button class="action-btn" data-action="print-slip" style="background:var(--accent-amber);color:#090B10;font-weight:700;border-color:transparent;">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>
          <span>Print Slip</span>
        </button>
      </div>

      <div class="drawer-section">
        <div class="drawer-section-title">Official Pass & Transport Identifiers</div>
        <div class="detail-key-value-grid">
          <div class="kv-item"><span class="kv-key">Transit Pass #</span><span class="kv-val">${AppUtils.escapeHtml(g.transitPass || 'Pending')}</span></div>
          <div class="kv-item"><span class="kv-key">Permit Number</span><span class="kv-val">${AppUtils.escapeHtml(g.permitNumber || '—')}</span></div>
          <div class="kv-item"><span class="kv-key">Licensee Name</span><span class="kv-val">${AppUtils.escapeHtml(g.licenseeName)}</span></div>
          <div class="kv-item"><span class="kv-key">Retailer Code</span><span class="kv-val">${AppUtils.escapeHtml(g.retailerCode || '—')}</span></div>
          <div class="kv-item"><span class="kv-key">Destination District</span><span class="kv-val">${AppUtils.escapeHtml(g.district || 'Assam')}</span></div>
          <div class="kv-item"><span class="kv-key">Vehicle Number</span><span class="kv-val">${AppUtils.escapeHtml(g.vehicleNumber || '—')}</span></div>
          <div class="kv-item"><span class="kv-key">Fulfillment Status</span><span class="kv-val">${g.status}</span></div>
          <div class="kv-item"><span class="kv-key">Bond Type</span><span class="kv-val">${g.bondType || 'IMFL'}</span></div>
        </div>
      </div>

      <div class="drawer-divider"></div>

      <div class="drawer-section">
        <div class="drawer-section-title">Itemised Products (${g.lines.length} ${g.lines.length === 1 ? 'SKU' : 'SKUs'} • ${AppUtils.formatNumber(g.totalEqCases)} cs)</div>
        <div class="drawer-desktop-table">
          <table class="mini-data-table">
            <thead>
              <tr>
                <th>Product Name</th>
                <th>Pack</th>
                <th style="text-align:right;">Cases</th>
                <th style="text-align:right;">Btls</th>
                <th style="text-align:right;">MRP (₹)</th>
              </tr>
            </thead>
            <tbody>
              ${g.lines.map(l => `
                <tr>
                  <td style="font-weight:600;">${AppUtils.escapeHtml(l['Product Name'] || l.ProductName)}</td>
                  <td><span class="pack-pill">${AppUtils.escapeHtml(l['Pack Size'] || l.Size)}</span></td>
                  <td class="cell-num" style="text-align:right;">${AppUtils.formatNumber(l.Cases || 0, 0)}</td>
                  <td class="cell-num" style="text-align:right;color:var(--text-muted);">${AppUtils.formatInteger(l.Bottles || 0)}</td>
                  <td class="cell-num" style="text-align:right;font-weight:700;color:var(--accent-amber);">${AppUtils.formatCurrencyINR(l['Total MRP'] || l.TotalMRP)}</td>
                </tr>
              `).join('')}
            </tbody>
            <tfoot>
              <tr style="font-weight:700;border-top:1px solid var(--border-strong);">
                <td colspan="2">Total Value</td>
                <td class="cell-num" style="text-align:right;">${AppUtils.formatNumber(g.totalCases, 0)}</td>
                <td class="cell-num" style="text-align:right;">${AppUtils.formatInteger(g.totalBottles)}</td>
                <td class="cell-num" style="text-align:right;color:var(--accent-amber);">${AppUtils.formatCurrencyINR(g.totalMRP)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
        <div class="drawer-mobile-sku-wrap">
          <div class="mobile-sku-list">
            ${g.lines.map(l => {
              const btlCount = parseInt(l.Bottles || 0, 10);
              return `
                <div class="mobile-sku-row">
                  <div class="mobile-sku-main">
                    <div class="mobile-sku-name">${AppUtils.escapeHtml(l['Product Name'] || l.ProductName)}</div>
                    <div class="mobile-sku-tags">
                      <span class="pack-pill">${AppUtils.escapeHtml(l['Pack Size'] || l.Size)}</span>
                      ${btlCount > 0 ? `<span class="mobile-sku-btls num-tabular">+${AppUtils.formatInteger(btlCount)} btls</span>` : ''}
                    </div>
                  </div>
                  <div class="mobile-sku-metrics">
                    <div class="mobile-sku-cases num-tabular">${AppUtils.formatNumber(l.Cases || 0, 0)} <span class="unit">cs</span></div>
                    <div class="mobile-sku-mrp num-tabular">${AppUtils.formatCurrencyINR(l['Total MRP'] || l.TotalMRP)}</div>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
          <div class="mobile-sku-total-bar">
            <span>Total Value</span>
            <span class="num-tabular" style="color:var(--accent-amber);font-weight:700;">
              ${AppUtils.formatNumber(g.totalCases, 0)} cs${g.totalBottles > 0 ? ` · ${AppUtils.formatInteger(g.totalBottles)} btls` : ''} · ${AppUtils.formatCurrencyINR(g.totalMRP)}
            </span>
          </div>
        </div>
      </div>
    `;

    openDrawer(true);
  };

  // Fix 5: Accepts decoded partyName directly
  window.inspectParty = function(partyName) {
    const data = AppState.movementData;
    if (!data || !data.parties_full) return;
    const p = data.parties_full.find(item => item.name === partyName);
    if (!p) return;

    AppState.drawerItem = p;
    AppState.drawerType = 'party';

    const titleEl = document.getElementById('drawer-title');
    const subEl = document.getElementById('drawer-subtitle');
    const bodyEl = document.getElementById('drawer-body');

    titleEl.innerText = p.name;
    subEl.innerText = `District: ${p.district || 'Assam'} • Cadence: ${p.cadence_status.toUpperCase()}`;

    const mOrders = (p.monthly_orders !== undefined && p.monthly_orders !== null) ? p.monthly_orders : (p.indent_count || 0);
    const mLabel = p.monthly_orders_label || 'This Month';
    const tOrders = (p.total_orders !== undefined && p.total_orders !== null) ? p.total_orders : mOrders;
    const isMonthView = AppState.horizonMode === 'month';
    const mSubText = isMonthView
      ? `${p.monthly_dispatched_orders !== undefined ? p.monthly_dispatched_orders : p.dispatched_permits} dispatched${p.pending_permits > 0 ? ` • ${p.pending_permits} pending` : ''}`
      : `${p.indent_count} ${p.indent_count === 1 ? 'order' : 'orders'} in selected period`;
    const tSubText = p.total_orders_since ? `Since ${p.total_orders_since}` : 'All recorded history';

    bodyEl.innerHTML = `
      <div class="drawer-action-bar">
        <button class="action-btn" data-action="view-party-indents" data-party="${AppUtils.escapeHtml(p.name)}" style="background:var(--accent-amber);color:#090B10;font-weight:700;border-color:transparent;">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
          <span>View Retailer's Indents</span>
        </button>
        <button class="action-btn" data-action="copy-party-summary" data-party="${AppUtils.escapeHtml(p.name)}">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
          <span>Copy Retailer Summary</span>
        </button>
      </div>

      <div class="drawer-section">
        <div class="drawer-section-title">Retailer Account Overview</div>
        <div class="detail-key-value-grid">
          <div class="kv-item"><span class="kv-key">Total Volume Bought</span><span class="kv-val">${AppUtils.formatNumber(p.dispatched_cases)} cs</span></div>
          <div class="kv-item"><span class="kv-key">Total Turnover (MRP)</span><span class="kv-val" style="color:var(--accent-amber);">${AppUtils.formatCurrencyINR(p.mrp)}</span></div>
          <div class="kv-item">
            <span class="kv-key">Orders (${AppUtils.escapeHtml(mLabel)})</span>
            <span class="kv-val">${AppUtils.formatInteger(mOrders)} ${mOrders === 1 ? 'order' : 'orders'}</span>
            <span class="kv-sub">${AppUtils.escapeHtml(mSubText)}</span>
          </div>
          <div class="kv-item">
            <span class="kv-key">Total Orders (All-Time)</span>
            <span class="kv-val">${AppUtils.formatInteger(tOrders)} ${tOrders === 1 ? 'order' : 'orders'}</span>
            <span class="kv-sub">${AppUtils.escapeHtml(tSubText)}</span>
          </div>
          <div class="kv-item"><span class="kv-key">Beer Cases</span><span class="kv-val" style="color:var(--brand-beer);">${AppUtils.formatNumber(p.beer_cases)} cs</span></div>
          <div class="kv-item"><span class="kv-key">IMFL Spirits</span><span class="kv-val" style="color:var(--brand-imfl);">${AppUtils.formatNumber(p.imfl_cases)} cs</span></div>
          <div class="kv-item"><span class="kv-key">Country Spirit</span><span class="kv-val" style="color:var(--brand-cs);">${AppUtils.formatNumber(p.cs_cases)} cs</span></div>
          <div class="kv-item"><span class="kv-key">Pending in Bond</span><span class="kv-val" style="color:${p.pending_cases > 0 ? 'var(--status-warning)' : 'var(--text-muted)'};">${AppUtils.formatNumber(p.pending_cases)} cs</span></div>
          <div class="kv-item"><span class="kv-key">Active Order Days (30D)</span><span class="kv-val">${p.active_days} days</span></div>
          <div class="kv-item"><span class="kv-key">Last Order Date</span><span class="kv-val">${p.last_order_date || '—'}</span></div>
        </div>
      </div>

      <div class="drawer-section">
        <div class="drawer-section-title">Top Purchased Brands</div>
        <div class="leaderboard-list">
          ${(p.brands_bought || []).map(b => `
            <div class="leaderboard-item brand-drawer-buyer-row" data-action="inspect-brand-from-drawer" data-brand="${AppUtils.escapeHtml(b.name)}" style="display:flex;justify-content:space-between;align-items:center;gap:0.75rem;padding:7px 6px;border-bottom:1px solid var(--border-hairline);cursor:pointer;border-radius:6px;">
              <span class="lb-name" style="font-weight:600;color:var(--text-primary);min-width:0;overflow:hidden;text-overflow:ellipsis;">${AppUtils.escapeHtml(b.name)}</span>
              <span class="lb-cases num-tabular" style="color:var(--accent-amber);white-space:nowrap;flex-shrink:0;">${AppUtils.formatNumber(b.cases)} cs</span>
            </div>
          `).join('')}
        </div>
      </div>
    `;

    openDrawer(true);
  };

  // Fix 5: Accepts decoded brandName directly — upgraded with Pack-Size Bifurcation & Rolling 10d Moving Avg
  window.inspectBrand = function(brandName) {
    const data = AppState.movementData;
    if (!data || !data.brands_full) return;
    const b = data.brands_full.find(item => item.name === brandName);
    if (!b) return;

    AppState.drawerItem = b;
    AppState.drawerType = 'brand';

    const titleEl = document.getElementById('drawer-title');
    const subEl = document.getElementById('drawer-subtitle');
    const bodyEl = document.getElementById('drawer-body');

    const isSingleDay = (AppState.horizonMode === 'day') || ((data.daily_series || []).length <= 1);
    const winDays = b.rolling_window_days || 0;
    const rollVel = (b.rolling_velocity_10d !== undefined && b.rolling_velocity_10d !== null) ? b.rolling_velocity_10d : b.velocity_per_day;
    const deltaPct = b.velocity_vs_avg_pct;
    const deltaBadgeHTML = (b.dispatched_cases > 0 && deltaPct !== null && deltaPct !== undefined && !isNaN(deltaPct) && winDays > 1)
      ? `<span class="brand-vel-delta ${deltaPct > 0 ? 'is-up' : (deltaPct < 0 ? 'is-down' : 'is-flat')}">${deltaPct > 0 ? '+' : ''}${Number(deltaPct).toFixed(1)}%</span>`
      : '';

    const avgRatePerCase = b.dispatched_cases > 0 ? (b.total_mrp / b.dispatched_cases) : 0;

    // Sort pack-size bifurcation by (dispatched + pending) desc
    const packEntries = Object.entries(b.pack_breakdown || {}).sort((a, c) =>
      ((c[1].cases || 0) + (c[1].pending_cases || 0)) - ((a[1].cases || 0) + (a[1].pending_cases || 0))
    );
    const totalPackDispatched = packEntries.reduce((s, [, info]) => s + (Number(info.cases) || 0), 0);
    const totalPackPending = packEntries.reduce((s, [, info]) => s + (Number(info.pending_cases) || 0), 0);
    const hasPackPending = totalPackPending > 0;

    const trendSeries = (b.rolling_sparkline_10d && b.rolling_sparkline_10d.length >= 2) ? b.rolling_sparkline_10d : (b.daily_sparkline || []);
    const trendDates = (b.rolling_sparkline_dates && b.rolling_sparkline_dates.length === trendSeries.length) ? b.rolling_sparkline_dates : [];
    const trendChartHTML = (trendSeries.length >= 2 && typeof AppComponents.renderBrandVelocityMiniChart === 'function')
      ? `
        <div class="drawer-section">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:0.45rem;">
            <div class="drawer-section-title" style="margin:0;">${winDays > 0 ? `${winDays}-Operating-Day Velocity Trend` : 'Daily Movement Trend'}</div>
            <span class="num-tabular" style="font-size:0.72rem;color:var(--text-muted);">${b.rolling_10d_cases !== undefined ? `${AppUtils.formatNumber(b.rolling_10d_cases, 0)} cs total` : ''}</span>
          </div>
          ${AppComponents.renderBrandVelocityMiniChart(trendSeries, trendDates, rollVel)}
        </div>
        <div class="drawer-divider"></div>
      `
      : '';

    const packBifurcationHTML = `
      <div class="drawer-section">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:0.55rem;">
          <div class="drawer-section-title" style="margin:0;">Pack-Size Bifurcation (${packEntries.length} ${packEntries.length === 1 ? 'Pack' : 'Packs'})</div>
          ${hasPackPending ? `<span class="bottleneck-total-pill num-tabular">+${AppUtils.formatNumber(totalPackPending)} cs pending</span>` : ''}
        </div>
        ${packEntries.length === 0 ? `
          <div style="padding:0.9rem;text-align:center;color:var(--text-muted);font-size:0.8rem;background:var(--bg-elevated);border-radius:var(--radius-sm);border:1px solid var(--border-hairline);">
            No pack-size breakdown recorded for this period.
          </div>
        ` : `
          <div class="brand-pack-bif-list">
            ${packEntries.map(([sz, info]) => {
              const disp = Number(info.cases || 0);
              const pend = Number(info.pending_cases || 0);
              const btls = parseInt(info.bottles || 0, 10);
              const mrp = Number(info.mrp || 0);
              const sharePct = totalPackDispatched > 0 ? ((disp / totalPackDispatched) * 100) : 0;
              const barW = disp > 0 ? Math.max(4, Math.round(sharePct)) : 0;
              return `
                <div class="brand-pack-bif-row">
                  <div class="brand-pack-bif-top">
                    <div class="brand-pack-bif-left">
                      <span class="pack-pill">${AppUtils.escapeHtml(sz)}</span>
                      ${disp > 0 ? `<span class="brand-pack-share num-tabular">${sharePct.toFixed(1)}%</span>` : ''}
                      ${btls > 0 ? `<span class="mobile-sku-btls num-tabular">+${AppUtils.formatInteger(btls)} btls</span>` : ''}
                    </div>
                    <div class="brand-pack-bif-right num-tabular">
                      <span class="brand-pack-cases">${AppUtils.formatNumber(disp)} <span class="unit">cs</span></span>
                      ${pend > 0 ? `<span class="brand-pack-pending">+${AppUtils.formatNumber(pend)} pend</span>` : ''}
                    </div>
                  </div>
                  <div class="brand-pack-bif-bottom">
                    <div class="brand-pack-bar-track">
                      <div class="brand-pack-bar-fill" style="width:${barW}%;"></div>
                    </div>
                    <span class="brand-pack-mrp num-tabular">${mrp > 0 ? AppUtils.formatCurrencyINR(mrp) : '—'}</span>
                  </div>
                  ${info.has_cost ? `
                    <div class="brand-pack-cost-line num-tabular">
                      <span>Basic <strong>₹${AppUtils.formatNumber(info.basic_per_bottle, 2)}</strong>/btl <span style="opacity:0.75;">(₹${AppUtils.formatNumber(info.basic_per_case, 0)}/cs)</span></span>
                      ${info.mrp_per_bottle > 0 ? `<span>MRP <strong>₹${AppUtils.formatNumber(info.mrp_per_bottle, 0)}</strong>/btl</span>` : ''}
                    </div>
                  ` : ''}
                </div>
              `;
            }).join('')}
          </div>
        `}
      </div>
    `;

    titleEl.innerText = b.name;
    const variantsList = Array.isArray(b.variant_breakdown) ? b.variant_breakdown : [];
    const hasMultiVariants = variantsList.length > 1;
    subEl.innerText = `Category: ${b.category} • Share: ${b.share_pct}% of bond volume${hasMultiVariants ? ` • ${variantsList.length} excise variants` : ''}`;

    const variantsBifurcationHTML = hasMultiVariants ? `
      <div class="drawer-section">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:0.55rem;gap:0.5rem;">
          <div class="drawer-section-title" style="margin:0;">Excise Portal Variants (${variantsList.length})</div>
          <span class="brand-variant-tag">${b.is_family ? 'Brand Family' : 'Portal Spellings'}</span>
        </div>
        <div class="brand-variant-list">
          ${variantsList.map(v => {
            const vDisp = Number(v.dispatched_cases || 0);
            const vPend = Number(v.pending_cases || 0);
            const vMrp = Number(v.mrp || 0);
            const vShare = Number(v.share_pct || 0);
            const vBarW = vDisp > 0 ? Math.max(4, Math.round(vShare)) : 0;
            const vPacks = Array.isArray(v.packs) ? v.packs : [];
            return `
              <div class="brand-variant-row">
                <div class="brand-variant-top">
                  <div class="brand-variant-name" title="${AppUtils.escapeHtml(v.name)}">${AppUtils.escapeHtml(v.name)}</div>
                  <div class="brand-pack-bif-right num-tabular">
                    <span class="brand-pack-cases">${AppUtils.formatNumber(vDisp)} <span class="unit">cs</span></span>
                    ${vPend > 0 ? `<span class="brand-pack-pending">+${AppUtils.formatNumber(vPend)} pend</span>` : ''}
                  </div>
                </div>
                <div class="brand-variant-meta">
                  <div class="brand-variant-packs">
                    ${vPacks.map(pk => `<span class="pack-pill pack-pill-xs">${AppUtils.escapeHtml(pk)}</span>`).join('')}
                    ${vDisp > 0 ? `<span class="brand-pack-share num-tabular">${vShare.toFixed(1)}%</span>` : ''}
                  </div>
                  <span class="brand-pack-mrp num-tabular">${vMrp > 0 ? AppUtils.formatCurrencyINR(vMrp) : '—'}</span>
                </div>
                ${vDisp > 0 ? `
                  <div class="brand-pack-bar-track" style="margin-top:0.35rem;height:4px;">
                    <div class="brand-pack-bar-fill brand-variant-bar-fill" style="width:${vBarW}%;"></div>
                  </div>
                ` : ''}
              </div>
            `;
          }).join('')}
        </div>
      </div>
      <div class="drawer-divider"></div>
    ` : '';

    const velLabel = isSingleDay
      ? (winDays > 1 ? `${winDays}-Day Moving Avg` : 'Daily Velocity')
      : 'Daily Velocity';
    const velMainVal = isSingleDay && winDays > 0
      ? `${AppUtils.formatNumber(rollVel, 1)} cs/d`
      : `${AppUtils.formatNumber(b.velocity_per_day, 1)} cs/d`;
    const velSubText = isSingleDay
      ? (winDays > 1 ? `Today vs ${winDays}-op-day avg` : 'Single operating day')
      : (winDays > 1 ? `${winDays}d avg: ${AppUtils.formatNumber(rollVel, 1)} cs/d` : '');

    bodyEl.innerHTML = `
      <div class="drawer-action-bar">
        <button type="button" class="action-btn" data-action="view-brand-indents" data-brand="${AppUtils.escapeHtml(b.name)}" style="background:var(--accent-amber);color:#090B10;font-weight:700;border-color:transparent;">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
          <span>View Indents</span>
        </button>
        <button type="button" class="action-btn" data-action="copy-brand-summary" data-brand="${AppUtils.escapeHtml(b.name)}">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
          <span>Copy Brand Brief</span>
        </button>
      </div>

      <div class="drawer-section">
        <div class="drawer-section-title">Brand Movement Metrics</div>
        <div class="detail-key-value-grid">
          <div class="kv-item">
            <span class="kv-key">Dispatched Cases</span>
            <span class="kv-val">${AppUtils.formatNumber(b.dispatched_cases)} cs</span>
            ${b.bottles > 0 ? `<span class="kv-sub">${AppUtils.formatInteger(b.bottles)} loose btls</span>` : ''}
          </div>
          <div class="kv-item">
            <span class="kv-key">Pending in Bond</span>
            <span class="kv-val" style="color:${b.pending_cases > 0 ? 'var(--status-warning)' : 'var(--text-muted)'};">${AppUtils.formatNumber(b.pending_cases)} cs</span>
            ${b.pending_bottles > 0 ? `<span class="kv-sub">${AppUtils.formatInteger(b.pending_bottles)} loose btls</span>` : ''}
          </div>
          <div class="kv-item">
            <span class="kv-key">Total MRP</span>
            <span class="kv-val" style="color:var(--accent-amber);">${AppUtils.formatCurrencyINR(b.total_mrp)}</span>
            ${avgRatePerCase > 0 ? `<span class="kv-sub">Avg ₹${AppUtils.formatNumber(avgRatePerCase, 0)}/cs</span>` : ''}
          </div>
          ${b.has_cost ? `
            <div class="kv-item">
              <span class="kv-key">Bond Billing (Basic)</span>
              <span class="kv-val" style="color:var(--status-success);">${AppUtils.formatCurrencyINR(b.bond_basic_total)}</span>
              ${b.avg_basic_per_bottle > 0 ? `<span class="kv-sub">₹${AppUtils.formatNumber(b.avg_basic_per_bottle, 2)}/btl · MRP ₹${AppUtils.formatNumber(b.avg_mrp_per_bottle, 0)}/btl</span>` : ''}
            </div>
          ` : ''}
          <div class="kv-item">
            <span class="kv-key">${velLabel}</span>
            <span class="kv-val" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <span>${velMainVal}</span>
              ${deltaBadgeHTML}
            </span>
            ${velSubText ? `<span class="kv-sub">${velSubText}</span>` : ''}
          </div>
          <div class="kv-item"><span class="kv-key">Bulk Litres</span><span class="kv-val">${AppUtils.formatNumber(b.bulk_litres, 1)} L</span></div>
          <div class="kv-item"><span class="kv-key">LPL</span><span class="kv-val">${AppUtils.formatNumber(b.lpl, 1)} L</span></div>
        </div>
      </div>

      <div class="drawer-divider"></div>

      ${packBifurcationHTML}

      <div class="drawer-divider"></div>

      ${variantsBifurcationHTML}

      ${trendChartHTML}

      <div class="drawer-section">
        <div class="drawer-section-title">Top Retailers Buying This Brand</div>
        <div class="leaderboard-list">
          ${(b.top_buyers || []).length === 0 ? `
            <div style="padding:0.75rem;color:var(--text-muted);font-size:0.8rem;">No direct buyer records in this period.</div>
          ` : (b.top_buyers || []).map(byr => `
            <div class="leaderboard-item brand-drawer-buyer-row" data-action="inspect-party-from-drawer" data-party="${AppUtils.escapeHtml(byr.name)}" style="display:flex;justify-content:space-between;align-items:center;gap:0.75rem;padding:7px 6px;border-bottom:1px solid var(--border-hairline);cursor:pointer;border-radius:6px;">
              <span class="lb-name" style="font-weight:600;color:var(--text-primary);min-width:0;overflow:hidden;text-overflow:ellipsis;">${AppUtils.escapeHtml(byr.name)}</span>
              <span class="lb-cases num-tabular" style="white-space:nowrap;flex-shrink:0;">
                <strong>${AppUtils.formatNumber(byr.cases)} cs</strong>
                <span style="color:var(--accent-amber);margin-left:4px;">(${AppUtils.formatCurrencyINR(byr.mrp, true)})</span>
              </span>
            </div>
          `).join('')}
        </div>
      </div>
    `;

    openDrawer(true);
  };

  function getDrawerStepContext() {
    const type = AppState.drawerType;
    const item = AppState.drawerItem;
    if (!type || !item) return null;

    if (type === 'truck' && typeof WorkspaceTrucks !== 'undefined') {
      const ids = WorkspaceTrucks._drawerOrderedIds || [];
      const idx = ids.indexOf(item.id);
      return idx >= 0 && ids.length > 1 ? { type, list: ids, idx } : null;
    }
    if (type === 'brand' && typeof WorkspaceProducts !== 'undefined') {
      const list = (WorkspaceProducts._lastBrandKeys && WorkspaceProducts._lastBrandKeys.length)
        ? WorkspaceProducts._lastBrandKeys
        : ((AppState.movementData && AppState.movementData.brands_full) || []).map(b => b.name);
      const idx = list.indexOf(item.name);
      return idx >= 0 && list.length > 1 ? { type, list, idx } : null;
    }
    if (type === 'cost_sku' && typeof WorkspaceProducts !== 'undefined') {
      const list = (WorkspaceProducts._lastCostKeys && WorkspaceProducts._lastCostKeys.length)
        ? WorkspaceProducts._lastCostKeys
        : ((AppState.costCatalogData && AppState.costCatalogData.items) || []).map(c => c.sku_key);
      const idx = list.indexOf(item.sku_key);
      return idx >= 0 && list.length > 1 ? { type, list, idx } : null;
    }
    if (type === 'permit' && typeof WorkspaceIndents !== 'undefined') {
      const list = (WorkspaceIndents._lastPermitKeys && WorkspaceIndents._lastPermitKeys.length)
        ? WorkspaceIndents._lastPermitKeys
        : [];
      const idx = list.indexOf(item.key);
      return idx >= 0 && list.length > 1 ? { type, list, idx } : null;
    }
    if (type === 'party' && typeof WorkspaceParties !== 'undefined') {
      const list = (WorkspaceParties._lastPartyKeys && WorkspaceParties._lastPartyKeys.length)
        ? WorkspaceParties._lastPartyKeys
        : ((AppState.movementData && AppState.movementData.parties_full) || []).map(p => p.name);
      const idx = list.indexOf(item.name);
      return idx >= 0 && list.length > 1 ? { type, list, idx } : null;
    }
    return null;
  }

  function updateDrawerNavControls(open) {
    const navControls = document.getElementById('drawer-nav-controls');
    const prevBtn = document.getElementById('drawer-prev-btn');
    const nextBtn = document.getElementById('drawer-next-btn');
    const posEl = document.getElementById('drawer-nav-pos');
    if (!navControls) return;

    const ctx = open ? getDrawerStepContext() : null;
    if (!ctx) {
      navControls.style.display = 'none';
      return;
    }
    navControls.style.display = 'inline-flex';
    if (posEl) posEl.textContent = `${ctx.idx + 1}/${ctx.list.length}`;
    if (prevBtn) prevBtn.disabled = ctx.idx <= 0;
    if (nextBtn) nextBtn.disabled = ctx.idx >= ctx.list.length - 1;
  }

  window.stepActiveDrawer = function(dir) {
    const ctx = getDrawerStepContext();
    if (!ctx) return;
    const nextIdx = ctx.idx + dir;
    if (nextIdx < 0 || nextIdx >= ctx.list.length) return;
    const nextId = ctx.list[nextIdx];
    if (ctx.type === 'truck' && typeof WorkspaceTrucks !== 'undefined') {
      WorkspaceTrucks.openDrawerById(nextId, true);
    } else if (ctx.type === 'brand') {
      window.inspectBrand(nextId);
    } else if (ctx.type === 'cost_sku' && typeof WorkspaceProducts !== 'undefined') {
      WorkspaceProducts.inspectCostSku(nextId);
    } else if (ctx.type === 'permit') {
      window.inspectPermit(nextId);
    } else if (ctx.type === 'party') {
      window.inspectParty(nextId);
    }
  };

  window.openDrawer = function(open) {
    const backdrop = document.getElementById('drawer-backdrop');
    const drawer = document.getElementById('slide-drawer');
    updateDrawerNavControls(open);
    if (backdrop && drawer) {
      backdrop.classList.toggle('open', open);
      drawer.classList.toggle('open', open);
      if (open) {
        drawer.style.transform = '';
        initDrawerSwipeClose(drawer);
      }
    }
  };

  function initDrawerSwipeClose(drawer) {
    if (drawer._swipeInitialized) return;
    drawer._swipeInitialized = true;

    const handle = drawer.querySelector('.drawer-drag-handle');
    const header = drawer.querySelector('.drawer-header');
    const targets = [handle, header].filter(Boolean);
    let startY = 0;
    let currentY = 0;
    let dragging = false;

    const onStart = (e) => {
      if (window.innerWidth > 768) return;
      if (!e.touches || e.touches.length !== 1) return;
      startY = e.touches[0].clientY;
      currentY = startY;
      dragging = true;
      drawer.style.transition = 'none';
    };

    const onMove = (e) => {
      if (!dragging || !e.touches || e.touches.length !== 1) return;
      currentY = e.touches[0].clientY;
      const dy = Math.max(0, currentY - startY);
      if (dy > 0) {
        drawer.style.transform = `translateY(${dy}px)`;
      }
    };

    const onEnd = () => {
      if (!dragging) return;
      dragging = false;
      drawer.style.transition = '';
      const dy = currentY - startY;
      if (dy > 80) {
        drawer.style.transform = '';
        window.openDrawer(false);
      } else {
        drawer.style.transform = '';
      }
    };

    targets.forEach(t => {
      t.addEventListener('touchstart', onStart, { passive: true });
      t.addEventListener('touchmove', onMove, { passive: true });
      t.addEventListener('touchend', onEnd, { passive: true });
      t.addEventListener('touchcancel', onEnd, { passive: true });
    });
  }

  window.closeAllDrawers = function() {
    window.openDrawer(false);
  };

  // =========================================================================
  // GLOBAL COMMAND & INSTANT PRICE LOOKUP PALETTE (⌘K / Ctrl+K)
  // =========================================================================
  let cmdPaletteItems = [];
  let cmdPaletteActiveIdx = 0;
  let cmdPaletteBound = false;

  function buildCommandPaletteItems(rawQuery) {
    const q = (rawQuery || '').trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
    const matchesAll = (hay) => tokens.every(t => hay.includes(t));
    const results = [];

    const quickNav = [
      { id: 'nav-costing', group: 'Quick Jump', title: 'Costing & Rates Master Sheet', sub: 'Search Bond Basic, Excise Taxes & Retail MRP', badge: 'C', kind: 'nav', ws: 'products', subView: 'costing' },
      { id: 'nav-pulse', group: 'Quick Jump', title: 'Overview Dashboard', sub: 'Daily / Monthly sales, bottlenecks & category mix', badge: '1', kind: 'nav', ws: 'pulse' },
      { id: 'nav-products', group: 'Quick Jump', title: 'Products: Brand & SKU Matrix', sub: 'Brand movement, pack breakdown & velocity', badge: '2', kind: 'nav', ws: 'products', subView: 'brands' },
      { id: 'nav-indents', group: 'Quick Jump', title: 'Indents & Dispatch Ledger', sub: 'Transit passes, pending permits & pick-list', badge: '3', kind: 'nav', ws: 'indents' },
      { id: 'nav-parties', group: 'Quick Jump', title: 'Retailers Intelligence', sub: 'Shop volumes, cadence & order counts', badge: '4', kind: 'nav', ws: 'parties' },
      { id: 'nav-godown', group: 'Quick Jump', title: 'Godown Reconciliation', sub: 'Physical gate count vs portal variance', badge: '5', kind: 'nav', ws: 'godown' },
      { id: 'nav-trucks', group: 'Quick Jump', title: 'Trucks & Live Yard', sub: 'Inbound endorsements, bays & status board', badge: '6', kind: 'nav', ws: 'trucks' },
      { id: 'act-theme', group: 'Actions', title: `Switch to ${AppState.theme === 'dark' ? 'Light' : 'Dark'} Theme`, sub: 'Toggle Obsidian Reserve / Warm Alabaster', badge: 'Theme', kind: 'action', action: 'theme' },
      { id: 'act-refresh', group: 'Actions', title: 'Refresh Portal Data', sub: 'Reload latest movement & yard updates', badge: 'R', kind: 'action', action: 'refresh' },
      { id: 'act-wa', group: 'Actions', title: 'Copy WhatsApp Executive Digest', sub: 'Copy current period summary for WhatsApp', badge: 'Copy', kind: 'action', action: 'wa' }
    ];

    if (!tokens.length) {
      quickNav.forEach(item => results.push(item));
      const costItems = (AppState.costCatalogData && AppState.costCatalogData.items) || [];
      const topCosts = [...costItems]
        .sort((a, b) => Number(b.volume_30d_cases || 0) - Number(a.volume_30d_cases || 0))
        .slice(0, 6);
      topCosts.forEach(it => {
        results.push({
          id: `cost-${it.sku_key}`,
          group: 'Top SKU Cost Prices (30d)',
          title: it.product_name,
          sub: `${it.pack_size || it.size_ml}${it.brand_code ? ` • #${it.brand_code}` : ''} • ${it.category}`,
          pricePrimary: `Basic ₹${AppUtils.formatNumber(it.basic_per_bottle || 0, 2)}/btl`,
          priceSecondary: `₹${AppUtils.formatNumber(it.basic_per_case || 0, 0)}/cs · MRP ₹${AppUtils.formatNumber(it.mrp_per_bottle || 0, 0)}`,
          kind: 'cost',
          skuKey: it.sku_key
        });
      });
      return results;
    }

    // 1. SKU Cost Prices
    const costItems = (AppState.costCatalogData && AppState.costCatalogData.items) || [];
    const matchedCosts = [];
    for (let i = 0; i < costItems.length; i++) {
      const it = costItems[i];
      const hay = `${it.product_name || ''} ${it.canonical_brand || ''} ${it.brand_code || ''} ${it.pack_size || ''} ${it.size_ml || ''} ${it.category || ''} ${it.excise_category || ''}`.toLowerCase();
      if (matchesAll(hay)) {
        matchedCosts.push(it);
      }
    }
    matchedCosts
      .sort((a, b) => Number(b.volume_30d_cases || 0) - Number(a.volume_30d_cases || 0))
      .slice(0, 8)
      .forEach(it => {
        results.push({
          id: `cost-${it.sku_key}`,
          group: `SKU Cost Prices (${matchedCosts.length} match${matchedCosts.length === 1 ? '' : 'es'})`,
          title: it.product_name,
          sub: `${it.pack_size || it.size_ml}${it.brand_code ? ` • #${it.brand_code}` : ''} • ${it.category}`,
          pricePrimary: `Basic ₹${AppUtils.formatNumber(it.basic_per_bottle || 0, 2)}/btl`,
          priceSecondary: `₹${AppUtils.formatNumber(it.basic_per_case || 0, 0)}/cs · MRP ₹${AppUtils.formatNumber(it.mrp_per_bottle || 0, 0)}`,
          kind: 'cost',
          skuKey: it.sku_key
        });
      });

    if (matchedCosts.length > 0) {
      results.push({
        id: 'cost-view-all',
        group: `SKU Cost Prices (${matchedCosts.length} match${matchedCosts.length === 1 ? '' : 'es'})`,
        title: `Open all ${matchedCosts.length} matching SKUs in Costing & Rates`,
        sub: `Filter Costing Master Sheet by "${rawQuery.trim()}"`,
        badge: 'Costing →',
        kind: 'open-cost-search',
        query: rawQuery.trim()
      });
    }

    // 2. Brands in current horizon
    const brands = (AppState.movementData && AppState.movementData.brands_full) || [];
    const matchedBrands = brands.filter(b => {
      const hay = `${b.name || ''} ${b.category || ''} ${Array.isArray(b.raw_names) ? b.raw_names.join(' ') : ''}`.toLowerCase();
      return matchesAll(hay);
    }).slice(0, 5);
    matchedBrands.forEach(b => {
      results.push({
        id: `brand-${b.name}`,
        group: 'Brands (Current Horizon)',
        title: b.name,
        sub: `${b.category} • ${b.share_pct}% share${b.has_cost && b.avg_basic_per_bottle > 0 ? ` • Basic ₹${AppUtils.formatNumber(b.avg_basic_per_bottle, 2)}/btl` : ''}`,
        pricePrimary: `${AppUtils.formatNumber(b.dispatched_cases)} cs`,
        priceSecondary: AppUtils.formatCurrencyINR(b.total_mrp, true),
        kind: 'brand',
        name: b.name
      });
    });

    // 3. Retailers in current horizon
    const parties = (AppState.movementData && AppState.movementData.parties_full) || [];
    const matchedParties = parties.filter(p => {
      const hay = `${p.name || ''} ${p.district || ''}`.toLowerCase();
      return matchesAll(hay);
    }).slice(0, 5);
    matchedParties.forEach(p => {
      results.push({
        id: `party-${p.name}`,
        group: 'Retailers (Current Horizon)',
        title: p.name,
        sub: `${p.district || 'Assam'} • ${p.monthly_orders || p.indent_count || 0} orders`,
        pricePrimary: `${AppUtils.formatNumber(p.dispatched_cases)} cs`,
        priceSecondary: AppUtils.formatCurrencyINR(p.mrp, true),
        kind: 'party',
        name: p.name
      });
    });

    // 4. Live Fleet Trucks
    const trucks = (AppState.trucksData && AppState.trucksData.trucks) || [];
    const matchedTrucks = trucks.filter(t => {
      const hay = `${t.truck_number || ''} ${t.supplier || ''} ${t.liquor_types || ''} ${t.permit_number || ''} ${t.pass_number || ''} ${t.status || ''}`.toLowerCase();
      return matchesAll(hay);
    }).slice(0, 4);
    matchedTrucks.forEach(t => {
      results.push({
        id: `truck-${t.id}`,
        group: 'Live Fleet Trucks',
        title: `${t.truck_number} (${t.supplier})`,
        sub: `${t.status} • ${t.liquor_types || t.endorsement_date || ''}`,
        pricePrimary: `${AppUtils.formatInteger(t.total_quantity || 0)} cs`,
        priceSecondary: t.endorsement_date || '',
        kind: 'truck',
        truckId: t.id
      });
    });

    // 5. Matching Workspaces & Actions
    quickNav.forEach(item => {
      const hay = `${item.title} ${item.sub}`.toLowerCase();
      if (matchesAll(hay)) results.push(item);
    });

    return results;
  }

  function renderCommandPaletteResults(query) {
    const resEl = document.getElementById('cmd-palette-results');
    if (!resEl) return;

    cmdPaletteItems = buildCommandPaletteItems(query);
    if (cmdPaletteActiveIdx >= cmdPaletteItems.length) {
      cmdPaletteActiveIdx = 0;
    }

    if (!cmdPaletteItems.length) {
      resEl.innerHTML = `
        <div class="cmd-palette-empty">
          <div style="font-weight:700;color:var(--text-primary);margin-bottom:4px;">No matches for "${AppUtils.escapeHtml(query)}"</div>
          <div style="font-size:0.78rem;color:var(--text-muted);">Try a brand name, pack ml (e.g. 750, 180), brand code, retailer, or truck plate.</div>
        </div>
      `;
      return;
    }

    let html = '';
    let lastGroup = null;
    cmdPaletteItems.forEach((item, idx) => {
      if (item.group !== lastGroup) {
        lastGroup = item.group;
        html += `<div class="cmd-palette-group-hdr">${AppUtils.escapeHtml(item.group)}</div>`;
      }
      const isAct = idx === cmdPaletteActiveIdx;
      html += `
        <div class="cmd-palette-item ${isAct ? 'is-active' : ''}" role="option" aria-selected="${isAct}" data-cmd-idx="${idx}">
          <div class="cmd-item-main">
            <div class="cmd-item-title">${AppUtils.escapeHtml(item.title)}</div>
            <div class="cmd-item-sub">${AppUtils.escapeHtml(item.sub || '')}</div>
          </div>
          <div class="cmd-item-right num-tabular">
            ${item.pricePrimary ? `
              <div class="cmd-item-price-block">
                <div class="cmd-item-price-main">${AppUtils.escapeHtml(item.pricePrimary)}</div>
                ${item.priceSecondary ? `<div class="cmd-item-price-sub">${AppUtils.escapeHtml(item.priceSecondary)}</div>` : ''}
              </div>
            ` : (item.badge ? `<span class="cmd-item-badge">${AppUtils.escapeHtml(item.badge)}</span>` : '')}
            ${item.kind === 'cost' ? `<button type="button" class="cmd-copy-mini" data-cmd-copy="${AppUtils.escapeHtml(item.skuKey)}" title="Copy Basic & MRP brief">Copy</button>` : ''}
          </div>
        </div>
      `;
    });
    resEl.innerHTML = html;
  }

  function executeCommandPaletteItem(item) {
    if (!item) return;
    window.closeCommandPalette();
    if (item.kind === 'cost' && typeof WorkspaceProducts !== 'undefined') {
      WorkspaceProducts.inspectCostSku(item.skuKey);
    } else if (item.kind === 'open-cost-search') {
      AppState.costSearchQuery = item.query || '';
      AppState.costShowUnpriced = false;
      AppState.productSubView = 'costing';
      window.switchWorkspace('products');
    } else if (item.kind === 'brand') {
      window.inspectBrand(item.name);
    } else if (item.kind === 'party') {
      window.inspectParty(item.name);
    } else if (item.kind === 'truck' && typeof WorkspaceTrucks !== 'undefined') {
      WorkspaceTrucks.openDrawerById(item.truckId, true);
    } else if (item.kind === 'nav') {
      if (item.subView) AppState.productSubView = item.subView;
      window.switchWorkspace(item.ws);
      if (item.subView === 'costing') {
        setTimeout(() => document.getElementById('cost-search-input')?.focus(), 80);
      }
    } else if (item.kind === 'action') {
      if (item.action === 'theme') window.toggleTheme();
      else if (item.action === 'refresh') window.refreshPortalData();
      else if (item.action === 'wa' && typeof AppExports !== 'undefined') AppExports.generateWhatsAppDigest();
    }
  }

  function bindCommandPaletteEvents() {
    if (cmdPaletteBound) return;
    const dlg = document.getElementById('command-palette-dialog');
    const inp = document.getElementById('cmd-palette-input');
    const resEl = document.getElementById('cmd-palette-results');
    if (!dlg || !inp || !resEl) return;
    cmdPaletteBound = true;

    inp.addEventListener('input', () => {
      cmdPaletteActiveIdx = 0;
      renderCommandPaletteResults(inp.value);
    });

    inp.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (cmdPaletteItems.length) {
          cmdPaletteActiveIdx = (cmdPaletteActiveIdx + 1) % cmdPaletteItems.length;
          renderCommandPaletteResults(inp.value);
          resEl.querySelector('.cmd-palette-item.is-active')?.scrollIntoView({ block: 'nearest' });
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (cmdPaletteItems.length) {
          cmdPaletteActiveIdx = (cmdPaletteActiveIdx - 1 + cmdPaletteItems.length) % cmdPaletteItems.length;
          renderCommandPaletteResults(inp.value);
          resEl.querySelector('.cmd-palette-item.is-active')?.scrollIntoView({ block: 'nearest' });
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (cmdPaletteItems[cmdPaletteActiveIdx]) {
          executeCommandPaletteItem(cmdPaletteItems[cmdPaletteActiveIdx]);
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        window.closeCommandPalette();
      }
    });

    resEl.addEventListener('click', (e) => {
      const copyBtn = e.target.closest('[data-cmd-copy]');
      if (copyBtn) {
        e.stopPropagation();
        if (typeof WorkspaceProducts !== 'undefined') {
          WorkspaceProducts.copyCostSummary(copyBtn.dataset.cmdCopy);
        }
        return;
      }
      const row = e.target.closest('[data-cmd-idx]');
      if (!row) return;
      const idx = parseInt(row.dataset.cmdIdx, 10);
      if (!isNaN(idx) && cmdPaletteItems[idx]) {
        executeCommandPaletteItem(cmdPaletteItems[idx]);
      }
    });

    resEl.addEventListener('mousemove', (e) => {
      const row = e.target.closest('[data-cmd-idx]');
      if (!row) return;
      const idx = parseInt(row.dataset.cmdIdx, 10);
      if (!isNaN(idx) && idx !== cmdPaletteActiveIdx) {
        cmdPaletteActiveIdx = idx;
        resEl.querySelectorAll('.cmd-palette-item').forEach((el, i) => {
          const act = i === cmdPaletteActiveIdx;
          el.classList.toggle('is-active', act);
          el.setAttribute('aria-selected', String(act));
        });
      }
    });
  }

  window.openCommandPalette = function() {
    if (!AppState.isAuthenticated) return;
    const dlg = document.getElementById('command-palette-dialog');
    const inp = document.getElementById('cmd-palette-input');
    if (!dlg || !inp) return;
    bindCommandPaletteEvents();

    inp.value = '';
    cmdPaletteActiveIdx = 0;
    renderCommandPaletteResults('');

    if (typeof dlg.showModal === 'function') {
      if (!dlg.open) dlg.showModal();
    } else {
      dlg.setAttribute('open', '');
    }
    requestAnimationFrame(() => inp.focus());

    if (!AppState.costCatalogData && typeof AppAPI !== 'undefined' && AppAPI.fetchCostCatalog) {
      AppAPI.fetchCostCatalog(false).then(() => {
        if (dlg.open) renderCommandPaletteResults(inp.value);
      }).catch(() => {});
    }
  };

  window.closeCommandPalette = function() {
    const dlg = document.getElementById('command-palette-dialog');
    if (dlg && dlg.open) {
      if (typeof dlg.close === 'function') dlg.close();
      else dlg.removeAttribute('open');
    }
  };

  window.openShortcutsModal = function() {
    const modal = document.getElementById('shortcuts-modal');
    if (modal) modal.classList.add('open');
  };

  window.closeShortcutsModal = function() {
    const modal = document.getElementById('shortcuts-modal');
    if (modal) modal.classList.remove('open');
  };

  // Helper to focus active search input (Fix 29)
  function focusActiveSearch() {
    const ws = AppState.activeWorkspace;
    if (ws === 'trucks') {
      const inp = document.getElementById(window.innerWidth <= 768 ? 'trucks-mobile-search-input' : 'trucks-search-input')
        || document.getElementById('trucks-search-input');
      if (inp) {
        inp.focus();
        inp.select();
        return;
      }
    }
    if (ws === 'products' && AppState.productSubView === 'costing') {
      const inp = document.getElementById('cost-search-input');
      if (inp) {
        inp.focus();
        inp.select();
        return;
      }
    }
    const view = document.getElementById(`workspace-${ws}-content`);
    if (view) {
      const input = view.querySelector('.search-input');
      if (input) {
        input.focus();
        input.select();
      }
    }
  }

  /**
   * Keyboard Shortcuts & Document Click Listeners (Fix 29)
   */
  function bindGlobalListeners() {
    document.addEventListener('click', (e) => {
      const dropWrap = document.getElementById('export-dropdown-wrapper');
      if (dropWrap && !dropWrap.contains(e.target)) {
        closeExportDropdown();
      }
    });

    // Delegated listener for Inspector Drawer actions
    const drawerEl = document.getElementById('slide-drawer');
    if (drawerEl) {
      drawerEl.addEventListener('click', (e) => {
        const target = e.target.closest('[data-action]');
        if (!target) return;
        const action = target.dataset.action;

        if (action === 'copy-pass') {
          AppUtils.copyToClipboard(target.dataset.val, 'Copied Pass #');
        } else if (action === 'copy-vehicle') {
          AppUtils.copyToClipboard(target.dataset.val, 'Copied Vehicle #');
        } else if (action === 'print-slip') {
          document.body.classList.add('printing-slip');
          window.print();
          window.addEventListener('afterprint', () => document.body.classList.remove('printing-slip'), { once: true });
        } else if (action === 'view-party-indents') {
          const pName = target.dataset.party;
          window.openDrawer(false);
          AppState.indentSearchQuery = pName;
          if (AppState.indentStatusTab === 'PICKLIST') {
            AppState.indentStatusTab = 'ALL';
          }
          window.switchWorkspace('indents');
        } else if (action === 'copy-party-summary') {
          const p = AppState.drawerItem;
          if (p) {
            const h = (AppState.movementData && AppState.movementData.horizon) || {};
            let text = `🏪 *BORGOHAIN ENTERPRISES — RETAILER STATEMENT*\n`;
            text += `👤 *Retailer:* ${p.name}\n`;
            text += `📍 *District:* ${p.district || 'Assam'}\n`;
            text += `📅 *Period:* ${h.display_label || 'Current Period'}\n`;
            text += `-----------------------------------------\n`;
            text += `📦 *Total Volume Bought:* *${AppUtils.formatNumber(p.dispatched_cases)} cs*\n`;
            text += `💰 *Turnover (MRP):* *${AppUtils.formatCurrencyINR(p.mrp)}*\n`;
            const mOrd = (p.monthly_orders !== undefined && p.monthly_orders !== null) ? p.monthly_orders : (p.indent_count || 0);
            const tOrd = (p.total_orders !== undefined && p.total_orders !== null) ? p.total_orders : mOrd;
            text += `🧾 *Orders (${p.monthly_orders_label || 'This Month'}):* *${mOrd}* (${tOrd} total all-time)\n`;
            if (p.pending_cases > 0) {
              text += `⏳ *Pending in Bond:* *${AppUtils.formatNumber(p.pending_cases)} cs*\n`;
            }
            if (p.brands_bought && p.brands_bought.length > 0) {
              text += `\n*Top Brands Bought:*\n`;
              p.brands_bought.forEach((b, i) => {
                text += `${i + 1}. ${b.name}: ${AppUtils.formatNumber(b.cases)} cs\n`;
              });
            }
            text += `-----------------------------------------\n`;
            text += `_Generated via PermTrack Enterprise Terminal_`;
            AppUtils.copyToClipboard(text, 'Retailer summary copied to clipboard');
          }
        } else if (action === 'view-brand-indents') {
          const bName = target.dataset.brand;
          window.openDrawer(false);
          AppState.indentSearchQuery = bName;
          if (AppState.indentStatusTab === 'PICKLIST') {
            AppState.indentStatusTab = 'ALL';
          }
          window.switchWorkspace('indents');
        } else if (action === 'inspect-party-from-drawer') {
          const pName = target.dataset.party;
          if (pName) window.inspectParty(pName);
        } else if (action === 'inspect-brand-from-drawer') {
          const bName = target.dataset.brand;
          if (bName) window.inspectBrand(bName);
        } else if (action === 'copy-brand-summary') {
          const b = AppState.drawerItem;
          if (b && AppState.drawerType === 'brand') {
            const h = (AppState.movementData && AppState.movementData.horizon) || {};
            const winDays = b.rolling_window_days || 10;
            const rollVel = b.rolling_velocity_10d !== undefined ? b.rolling_velocity_10d : b.velocity_per_day;
            const deltaStr = (b.velocity_vs_avg_pct !== null && b.velocity_vs_avg_pct !== undefined)
              ? ` (${b.velocity_vs_avg_pct > 0 ? '+' : ''}${b.velocity_vs_avg_pct}%)`
              : '';
            let text = `📊 *BORGOHAIN ENTERPRISES — BRAND BRIEF*\n`;
            text += `🏷️ *Brand:* ${b.name} (${b.category})\n`;
            text += `📅 *Period:* ${h.display_label || 'Current Period'}\n`;
            text += `-----------------------------------------\n`;
            text += `📦 *Dispatched:* *${AppUtils.formatNumber(b.dispatched_cases)} cs* (${AppUtils.formatCurrencyINR(b.total_mrp)})\n`;
            if (b.pending_cases > 0) {
              text += `⏳ *Pending in Bond:* *${AppUtils.formatNumber(b.pending_cases)} cs*\n`;
            }
            text += `📈 *${winDays}d Moving Avg:* *${AppUtils.formatNumber(rollVel, 1)} cs/d*${deltaStr}\n`;
            const pEntries = Object.entries(b.pack_breakdown || {});
            if (pEntries.length > 0) {
              text += `\n*Pack-Size Bifurcation:*\n`;
              pEntries.forEach(([sz, info]) => {
                const pendPart = info.pending_cases > 0 ? ` (+${AppUtils.formatNumber(info.pending_cases)} pend)` : '';
                text += `  • ${sz}: *${AppUtils.formatNumber(info.cases)} cs*${pendPart} — ${AppUtils.formatCurrencyINR(info.mrp, true)}\n`;
              });
            }
            if (Array.isArray(b.variant_breakdown) && b.variant_breakdown.length > 1) {
              text += `\n*Excise Portal Variants (${b.variant_breakdown.length}):*\n`;
              b.variant_breakdown.forEach(v => {
                const vPend = v.pending_cases > 0 ? ` (+${AppUtils.formatNumber(v.pending_cases)} pend)` : '';
                text += `  • ${v.name}: *${AppUtils.formatNumber(v.dispatched_cases)} cs*${vPend}\n`;
              });
            }
            if (b.top_buyers && b.top_buyers.length > 0) {
              text += `\n*Top Retailers:*\n`;
              b.top_buyers.slice(0, 5).forEach((byr, idx) => {
                text += `  ${idx + 1}. ${byr.name}: ${AppUtils.formatNumber(byr.cases)} cs\n`;
              });
            }
            text += `-----------------------------------------\n`;
            text += `_Generated via PermTrack Enterprise Terminal_`;
            AppUtils.copyToClipboard(text, 'Brand brief copied to clipboard');
          }
        } else if (action === 'drawer-step-prev') {
          window.stepActiveDrawer(-1);
        } else if (action === 'drawer-step-next') {
          window.stepActiveDrawer(1);
        } else if (action.startsWith('truck-') || action === 'copy-truck-plate' || action === 'copy-truck-doc' || action === 'copy-truck-details') {
          if (typeof WorkspaceTrucks !== 'undefined' && WorkspaceTrucks.handleDrawerAction) {
            WorkspaceTrucks.handleDrawerAction(action, target, e);
          }
        }
      });

      // Delegated change listener for inline controls inside Truck Cockpit Drawer
      drawerEl.addEventListener('change', (e) => {
        if (AppState.drawerType === 'truck' && typeof WorkspaceTrucks !== 'undefined' && WorkspaceTrucks.handleDrawerChange) {
          WorkspaceTrucks.handleDrawerChange(e.target, e);
        }
      });
    }

    // Safari fallback for <dialog closedby="any"> light-dismiss
    if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
      const outside = (e, dialog) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      document.querySelectorAll('dialog[closedby="any"]').forEach((dialog) => {
        let pressedOutside = false;
        dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e, dialog); });
        dialog.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e, dialog)) dialog.close(); });
      });
    }

    window.addEventListener('keydown', (e) => {
      // 1. ⌘K or Ctrl+K opens Global Command & Price Lookup Palette from anywhere
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        const cmdDlg = document.getElementById('command-palette-dialog');
        if (cmdDlg && cmdDlg.open) window.closeCommandPalette();
        else window.openCommandPalette();
        return;
      }

      // If user is currently typing in an input, textarea, or select, do not trigger single-key shortcuts
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) {
        if (e.key === 'Escape') e.target.blur();
        return;
      }

      // 2. Ignore single-key shortcuts if meta, ctrl, or alt is pressed
      if (e.metaKey || e.ctrlKey || e.altKey) {
        return;
      }

      // Step through items with ← / → whenever ANY inspector drawer is open
      const drawerOpen = document.getElementById('slide-drawer')?.classList.contains('open');
      if (drawerOpen) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          window.stepActiveDrawer(-1);
          return;
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          window.stepActiveDrawer(1);
          return;
        }
      }

      // Trucks workspace specific shortcuts
      if (AppState.activeWorkspace === 'trucks' && typeof WorkspaceTrucks !== 'undefined') {
        if (e.key.toLowerCase() === 'n') {
          e.preventDefault();
          WorkspaceTrucks.openAddTruckModal();
          return;
        } else if (e.key.toLowerCase() === 'b') {
          e.preventDefault();
          WorkspaceTrucks.toggleBoardLedger();
          return;
        }
      }

      if (e.key === '/') {
        e.preventDefault();
        focusActiveSearch();
      } else if (e.key.toLowerCase() === 'c') {
        e.preventDefault();
        AppState.productSubView = 'costing';
        window.switchWorkspace('products');
        setTimeout(() => document.getElementById('cost-search-input')?.focus(), 80);
      } else if (e.key === '?') {
        e.preventDefault();
        window.openShortcutsModal();
      } else if (e.key === '[') {
        window.stepPeriod(-1);
      } else if (e.key === ']') {
        window.stepPeriod(1);
      } else if (e.key.toLowerCase() === 'd') {
        window.setHorizonMode('day');
      } else if (e.key.toLowerCase() === 'w') {
        window.setHorizonMode('week');
      } else if (e.key.toLowerCase() === 'm') {
        window.setHorizonMode('month');
      } else if (e.key.toLowerCase() === 'r') {
        e.preventDefault();
        window.refreshPortalData();
      } else if (['1', '2', '3', '4', '5', '6'].includes(e.key)) {
        const mapping = { '1': 'pulse', '2': 'products', '3': 'indents', '4': 'parties', '5': 'godown', '6': 'trucks' };
        window.switchWorkspace(mapping[e.key]);
      } else if (e.key === 'Escape') {
        window.closeCommandPalette();
        window.openDrawer(false);
        window.closePeriodPicker();
        window.closeDateRangeModal();
        window.closeSyncModal();
        window.closeShortcutsModal();
        window.closeExportDropdown();
        if (typeof WorkspaceGodown !== 'undefined' && WorkspaceGodown.closeNoteModal) {
          WorkspaceGodown.closeNoteModal();
        }
        if (typeof WorkspaceTrucks !== 'undefined') {
          if (WorkspaceTrucks.closeAddTruckModal) WorkspaceTrucks.closeAddTruckModal();
          if (WorkspaceTrucks.closeDeleteConfirmModal) WorkspaceTrucks.closeDeleteConfirmModal();
        }
      }
    });

    // Passive Back-to-Top button visibility toggle
    const scrollTopBtn = document.getElementById('scroll-top-btn');
    if (scrollTopBtn) {
      let scrollTicking = false;
      window.addEventListener('scroll', () => {
        if (!scrollTicking) {
          scrollTicking = true;
          requestAnimationFrame(() => {
            scrollTopBtn.classList.toggle('visible', window.scrollY > 360);
            scrollTicking = false;
          });
        }
      }, { passive: true });
    }
  }
})();
