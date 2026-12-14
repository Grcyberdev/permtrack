/**
 * PermTrack Enterprise — Workspace 6: Trucks & Fleet Endorsement Tracker
 * Search-First Mobile Yard Command, 1-Tap Progression, Undo Toasts,
 * Permit/Pass Numbers & Bidirectional Google Sheets Sync
 */
const WorkspaceTrucks = {
  _debounceTimer: null,
  _updatingTruckId: null,
  _sortCol: 'priority',
  _sortDir: 'asc',
  _displayLimit: 50,
  _activeIncidentTruckId: null,
  _editingDocsTruckId: null,

  formatTruckPlate(plate) {
    const raw = String(plate || '').trim().toUpperCase().replace(/\s+/g, '');
    const m = raw.match(/^([A-Z]{2})(\d{2})([A-Z]{1,3})(\d{1,4})$/);
    if (m) return `${m[1]} ${m[2]} ${m[3]} ${m[4]}`;
    return String(plate || '').trim();
  },

  /**
   * Renders Indian vehicle plate with accented last-4 digits (yard ops scan pattern)
   * and highlights live search query matches.
   */
  renderRichPlateHTML(plate, query = '') {
    const formatted = this.formatTruckPlate(plate);
    const parts = formatted.split(' ');
    const q = String(query || '').trim().toLowerCase();

    const highlight = (str) => {
      const safe = AppUtils.escapeHtml(str);
      if (!q || q.length < 2) return safe;
      const escapedQ = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      try {
        return safe.replace(new RegExp(`(${escapedQ})`, 'ig'), '<mark class="plate-hl">$1</mark>');
      } catch (_) {
        return safe;
      }
    };

    if (parts.length === 4) {
      const prefix = parts.slice(0, 3).join(' ');
      const last4 = parts[3];
      return `<span class="plate-prefix">${highlight(prefix)}</span> <span class="plate-last4">${highlight(last4)}</span>`;
    }
    return `<span class="plate-last4">${highlight(formatted)}</span>`;
  },

  formatCasesClean(qty) {
    const num = Number(qty || 0);
    if (!isFinite(num)) return '0';
    if (Math.abs(num - Math.round(num)) < 0.005) {
      return AppUtils.formatInteger(Math.round(num));
    }
    return AppUtils.formatNumber(num);
  },

  getCategoryFilteredTrucks(rawTrucks) {
    const catFilter = AppState.categoryFilter || 'ALL';
    if (catFilter === 'ALL') return rawTrucks;
    return rawTrucks.filter(t =>
      t.category === catFilter ||
      (catFilter === 'IMFL' && t.bond_type === 'IMFL' && t.category !== 'BEER')
    );
  },

  matchesSearchQuery(t, query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return true;
    const compactQ = q.replace(/\s+/g, '');
    const truckNo = (t.truck_number || '').toLowerCase();
    const truckNoCompact = truckNo.replace(/\s+/g, '');
    const sup = (t.supplier || '').toLowerCase();
    const liq = (t.liquor_types || '').toLowerCase();
    const bif = (t.bifurcation || '').toLowerCase();
    const dateEnd = (t.endorsement_date || '').toLowerCase();
    const inc = (t.incident_note || '').toLowerCase();
    const permitNo = (t.permit_number || '').toLowerCase();
    const passNo = (t.pass_number || '').toLowerCase();
    return truckNo.includes(q) ||
           truckNoCompact.includes(compactQ) ||
           sup.includes(q) ||
           liq.includes(q) ||
           bif.includes(q) ||
           dateEnd.includes(q) ||
           inc.includes(q) ||
           permitNo.includes(q) ||
           passNo.includes(q);
  },

  getFilteredTrucks(catTrucks, overrideTab = null) {
    let filteredTrucks = [...catTrucks];

    const currentTab = overrideTab || AppState.truckStatusTab || 'ACTIVE';
    if (currentTab === 'ACTIVE') {
      filteredTrucks = filteredTrucks.filter(t => (t.status || '').toLowerCase() !== 'completed' && !t.is_incident);
    } else if (currentTab === 'NOT ARRIVED') {
      filteredTrucks = filteredTrucks.filter(t => (t.status || '').toUpperCase() === 'NOT ARRIVED' && !t.is_incident);
    } else if (currentTab === 'INCIDENTS') {
      filteredTrucks = filteredTrucks.filter(t => Boolean(t.is_incident));
    } else if (currentTab !== 'ALL') {
      filteredTrucks = filteredTrucks.filter(t => (t.status || '').toUpperCase() === currentTab);
    }

    const supFilter = (AppState.truckSupplierFilter || '').trim();
    if (supFilter) {
      filteredTrucks = filteredTrucks.filter(t => (t.supplier || '').trim() === supFilter);
    }

    const query = (AppState.truckSearchQuery || '').trim();
    if (query) {
      filteredTrucks = filteredTrucks.filter(t => this.matchesSearchQuery(t, query));
    }

    const sortCol = this._sortCol || 'priority';
    const sortDir = this._sortDir === 'asc' ? 1 : -1;
    const statusRank = (t) => {
      if (t.is_incident) return 4;
      const s = (t.status || '').toLowerCase();
      if (s === 'unloading') return 1;
      if (s === 'not opened') return 2;
      if (s === 'not arrived') return 3;
      if (s === 'completed') return 5;
      return 6;
    };

    filteredTrucks.sort((a, b) => {
      let va, vb;
      if (sortCol === 'priority') {
        const ra = statusRank(a);
        const rb = statusRank(b);
        if (ra !== rb) return (ra - rb) * sortDir;
        return this.parseTruckDate(b.endorsement_date) - this.parseTruckDate(a.endorsement_date);
      } else if (sortCol === 'endorsed') {
        va = this.parseTruckDate(a.endorsement_date);
        vb = this.parseTruckDate(b.endorsement_date);
        return (va - vb) * sortDir;
      } else if (sortCol === 'truck') {
        va = (a.truck_number || '').toLowerCase();
        vb = (b.truck_number || '').toLowerCase();
        return va.localeCompare(vb) * sortDir;
      } else if (sortCol === 'supplier') {
        va = (a.supplier || '').toLowerCase();
        vb = (b.supplier || '').toLowerCase();
        return va.localeCompare(vb) * sortDir;
      } else if (sortCol === 'cases') {
        va = a.total_quantity || 0;
        vb = b.total_quantity || 0;
        return (va - vb) * sortDir;
      } else if (sortCol === 'status') {
        const ra = statusRank(a);
        const rb = statusRank(b);
        return (ra - rb) * sortDir;
      }
      return 0;
    });

    return filteredTrucks;
  },

  async render() {
    const container = document.getElementById('workspace-trucks-content');
    if (!container) return;

    if (!AppState.trucksData) {
      container.innerHTML = (typeof AppComponents !== 'undefined' && AppComponents.renderSkeleton)
        ? AppComponents.renderSkeleton('trucks')
        : `
          <div style="text-align:center;padding:5rem;color:var(--text-muted);">
            <div class="loading-spinner" style="margin:0 auto 1rem auto;width:32px;height:32px;border:3px solid var(--border-hairline);border-top-color:var(--accent-amber);border-radius:50%;animation:spin 0.8s linear infinite;"></div>
            <div style="font-weight:600;font-size:0.95rem;">Connecting to Fleet Endorsements...</div>
            <div style="font-size:0.8rem;margin-top:4px;">Fetching live truck endorsements &amp; active yard statuses</div>
          </div>
        `;
      if (AppState.isLoadingTrucks) return;
      try {
        await AppAPI.fetchTruckEndorsements();
        this.render();
      } catch (err) {
        container.innerHTML = `
          <div class="surface-panel" style="text-align:center;padding:3.5rem 1.5rem;max-width:480px;margin:1.5rem auto;">
            <div class="empty-state-icon" style="margin:0 auto 0.85rem auto;color:var(--status-danger);border-color:rgba(239,68,68,0.3);background:var(--status-danger-bg);">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
            </div>
            <div style="font-weight:700;font-size:1.05rem;color:var(--text-primary);">Unable to Load Fleet Endorsements</div>
            <div style="font-size:0.84rem;color:var(--text-muted);margin:0.45rem auto 1.25rem auto;line-height:1.45;">
              ${AppUtils.escapeHtml(err.message || 'Error communicating with Google Sheets')}
            </div>
            <button type="button" class="action-btn" onclick="WorkspaceTrucks.render()" style="margin:0 auto;background:var(--accent-amber);color:#090B10;font-weight:700;border-color:transparent;">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
              <span>Retry Connection</span>
            </button>
          </div>
        `;
      }
      return;
    }

    const data = AppState.trucksData || { kpis: {}, trucks: [] };
    const rawTrucks = data.trucks || [];
    const catFilter = AppState.categoryFilter || 'ALL';
    const catTrucks = this.getCategoryFilteredTrucks(rawTrucks);

    const u = catTrucks.filter(t => (t.status || '').toLowerCase() === 'unloading');
    const no = catTrucks.filter(t => (t.status || '').toLowerCase() === 'not opened');
    const it = catTrucks.filter(t => (t.status || '').toLowerCase() === 'not arrived' && !t.is_incident);
    const inc = catTrucks.filter(t => t.is_incident);
    const comp = catTrucks.filter(t => (t.status || '').toLowerCase() === 'completed');

    const kpis = {
      unloading_count: u.length,
      unloading_cases: u.reduce((s, t) => s + (t.total_quantity || 0), 0),
      not_opened_count: no.length,
      not_opened_cases: no.reduce((s, t) => s + (t.total_quantity || 0), 0),
      in_transit_count: it.length,
      in_transit_cases: it.reduce((s, t) => s + (t.total_quantity || 0), 0),
      incident_count: inc.length,
      incident_cases: inc.reduce((s, t) => s + (t.total_quantity || 0), 0),
      completed_count: comp.length,
      completed_cases: comp.reduce((s, t) => s + (t.total_quantity || 0), 0),
      total_trucks: catTrucks.length
    };

    const activeTrucksCount = kpis.unloading_count + kpis.not_opened_count + kpis.in_transit_count;
    const activeCasesTotal = kpis.unloading_cases + kpis.not_opened_cases + kpis.in_transit_cases;
    const pipelineTotalCases = Math.max(1, activeCasesTotal + kpis.incident_cases);
    const pctUnload = ((kpis.unloading_cases / pipelineTotalCases) * 100).toFixed(1);
    const pctGate = ((kpis.not_opened_cases / pipelineTotalCases) * 100).toFixed(1);
    const pctTransit = ((kpis.in_transit_cases / pipelineTotalCases) * 100).toFixed(1);
    const pctInc = ((kpis.incident_cases / pipelineTotalCases) * 100).toFixed(1);

    const supplierCounts = {};
    catTrucks.forEach(t => {
      const s = (t.supplier || '').trim();
      if (s) supplierCounts[s] = (supplierCounts[s] || 0) + 1;
    });
    const sortedSuppliers = Object.keys(supplierCounts).sort((a, b) => a.localeCompare(b));
    if (AppState.truckSupplierFilter && !supplierCounts[AppState.truckSupplierFilter]) {
      AppState.truckSupplierFilter = '';
    }

    const currentTab = AppState.truckStatusTab || 'ACTIVE';
    const hasToolsFilter = Boolean(AppState.truckSupplierFilter || (this._sortCol && this._sortCol !== 'priority'));

    const warningsHTML = (data.warnings && data.warnings.length > 0) ? `
      <div class="banner-notice banner-warning" style="margin-bottom:0.75rem;display:flex;align-items:center;justify-content:space-between;gap:0.75rem;padding:0.55rem 0.85rem;background:rgba(245,158,11,0.1);border:1px solid rgba(245,158,11,0.25);border-radius:var(--radius-md);font-size:0.78rem;color:var(--accent-amber);">
        <div style="display:flex;align-items:center;gap:8px;min-width:0;">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="flex-shrink:0;" aria-hidden="true"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
          <span>Google Sheets notice: ${data.warnings.length} row(s) had non-standard formatting.</span>
        </div>
        <button type="button" class="action-btn" style="padding:2px 8px;font-size:0.72rem;flex-shrink:0;" onclick="this.parentElement.remove()">Dismiss</button>
      </div>
    ` : '';

    // =========================================================================
    // MOBILE-FIRST STICKY COMMAND DECK (Visible <= 768px — ~104px total chrome)
    // =========================================================================
    const mobileCommandHTML = `
      <div class="trucks-mobile-command">
        <div class="trucks-mobile-search-row">
          <div class="search-box-wrap trucks-mobile-search-box ${AppState.truckSearchQuery ? 'has-value' : ''}">
            <svg class="search-icon-svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <circle cx="11" cy="11" r="8"></circle>
              <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
            </svg>
            <input
              type="search"
              id="trucks-mobile-search-input"
              class="search-input"
              inputmode="search"
              enterkeyhint="search"
              autocomplete="off"
              placeholder="Plate (e.g. 8134), permit, pass, supplier..."
              value="${AppUtils.escapeHtml(AppState.truckSearchQuery || '')}"
            />
            <button type="button" class="search-clear-btn" data-action="clear-truck-search" title="Clear Search" aria-label="Clear Search">✕</button>
          </div>
          <button type="button" class="trucks-mob-icon-btn ${hasToolsFilter ? 'has-active-dot' : ''}" data-action="open-mobile-tools" aria-label="Filters &amp; Yard Tools" title="Filters &amp; Yard Tools">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>
          </button>
          <button type="button" class="trucks-mob-icon-btn" data-action="refresh-fleet" aria-label="Sync Fleet from Sheets" title="Sync Fleet">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
          </button>
        </div>

        <div class="trucks-mobile-stage-rail" role="tablist" aria-label="Truck yard stages">
          <button type="button" class="m-stage-pill ${currentTab === 'ACTIVE' ? 'active' : ''}" data-action="set-status-tab" data-status="ACTIVE">
            <span>Active</span><span class="m-pill-cnt">${activeTrucksCount}</span>
          </button>
          <button type="button" class="m-stage-pill pill-unloading ${currentTab === 'UNLOADING' ? 'active' : ''}" data-action="set-status-tab" data-status="UNLOADING">
            <span class="status-dot" style="background:#f59e0b;"></span><span>Unloading</span><span class="m-pill-cnt">${kpis.unloading_count}</span>
          </button>
          <button type="button" class="m-stage-pill pill-gate ${currentTab === 'NOT OPENED' ? 'active' : ''}" data-action="set-status-tab" data-status="NOT OPENED">
            <span class="status-dot" style="background:#3b82f6;"></span><span>At Gate</span><span class="m-pill-cnt">${kpis.not_opened_count}</span>
          </button>
          <button type="button" class="m-stage-pill ${currentTab === 'NOT ARRIVED' ? 'active' : ''}" data-action="set-status-tab" data-status="NOT ARRIVED">
            <span>Transit</span><span class="m-pill-cnt">${kpis.in_transit_count}</span>
          </button>
          <button type="button" class="m-stage-pill pill-incident ${currentTab === 'INCIDENTS' ? 'active' : ''}" data-action="set-status-tab" data-status="INCIDENTS">
            <span class="status-dot" style="background:#ef4444;"></span><span>Incidents</span><span class="m-pill-cnt">${kpis.incident_count}</span>
          </button>
          <button type="button" class="m-stage-pill ${currentTab === 'COMPLETED' ? 'active' : ''}" data-action="set-status-tab" data-status="COMPLETED">
            <span>Done</span><span class="m-pill-cnt">${AppUtils.formatInteger(kpis.completed_count)}</span>
          </button>
          <button type="button" class="m-stage-pill ${currentTab === 'ALL' ? 'active' : ''}" data-action="set-status-tab" data-status="ALL">
            <span>All</span>
          </button>
        </div>

        <div class="trucks-mobile-micro-meta">
          <span class="num-tabular">
            <strong>${AppUtils.formatInteger(activeTrucksCount)}</strong> active · <strong>${this.formatCasesClean(activeCasesTotal)} cs</strong>
          </span>
          <span class="trucks-mob-sync-time">${AppUtils.escapeHtml(data.last_updated || 'Live')}</span>
        </div>

        ${AppState.truckSupplierFilter ? `
          <div class="trucks-mobile-active-chips">
            <button type="button" class="trucks-active-filter-chip" data-action="clear-supplier-filter">
              <span>Supplier: ${AppUtils.escapeHtml(AppState.truckSupplierFilter)}</span>
              <span>✕</span>
            </button>
          </div>
        ` : ''}
      </div>
    `;

    // =========================================================================
    // DESKTOP EXECUTIVE COMMAND DECK (Visible > 768px)
    // =========================================================================
    const supplierOptions = sortedSuppliers.map(s =>
      `<option value="${AppUtils.escapeHtml(s)}" ${AppState.truckSupplierFilter === s ? 'selected' : ''}>${AppUtils.escapeHtml(s)} (${supplierCounts[s]})</option>`
    ).join('');
    const sortVal = `${this._sortCol || 'priority'}:${this._sortDir || 'asc'}`;

    const desktopChromeHTML = `
      <div class="trucks-desktop-chrome">
        <div class="trucks-pipeline-banner">
          <div class="trucks-pipeline-top">
            <div class="trucks-pipeline-summary">
              <div class="trucks-pipeline-title-row">
                <span class="trucks-pipeline-heading">Inbound Yard Pipeline</span>
                <span class="trucks-pipeline-pill num-tabular">${AppUtils.formatInteger(activeTrucksCount)} active · ${this.formatCasesClean(activeCasesTotal)} cs</span>
              </div>
              <div class="trucks-pipeline-sub">
                <span>Sheets sync: <strong>${AppUtils.escapeHtml(data.last_updated || 'Live')}</strong></span>
                ${catFilter !== 'ALL' ? `<span class="sep-dot">•</span><span>Filtered: ${catFilter}</span>` : ''}
              </div>
            </div>
            <div class="trucks-pipeline-actions">
              <button type="button" class="action-btn trucks-hdr-btn" data-action="copy-fleet-bulletin" title="Copy WhatsApp Yard Fleet Bulletin">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                <span>Bulletin</span>
              </button>
              <button type="button" class="action-btn trucks-hdr-btn" data-action="export-fleet-csv" title="Export Filtered Trucks to CSV">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                <span>CSV</span>
              </button>
              <button type="button" class="action-btn trucks-hdr-btn trucks-refresh-primary" data-action="refresh-fleet" title="Fetch Fresh Endorsements from Google Sheets">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
                <span>Sync Fleet</span>
              </button>
            </div>
          </div>
          ${(activeCasesTotal + kpis.incident_cases) > 0 ? `
            <div class="trucks-pipeline-track" aria-label="Active yard volume distribution">
              ${kpis.unloading_cases > 0 ? `<div class="pipeline-seg seg-unloading" style="width:${pctUnload}%;" title="Unloading: ${this.formatCasesClean(kpis.unloading_cases)} cs"></div>` : ''}
              ${kpis.not_opened_cases > 0 ? `<div class="pipeline-seg seg-gate" style="width:${pctGate}%;" title="At Gate: ${this.formatCasesClean(kpis.not_opened_cases)} cs"></div>` : ''}
              ${kpis.in_transit_cases > 0 ? `<div class="pipeline-seg seg-transit" style="width:${pctTransit}%;" title="In Transit: ${this.formatCasesClean(kpis.in_transit_cases)} cs"></div>` : ''}
              ${kpis.incident_cases > 0 ? `<div class="pipeline-seg seg-incident" style="width:${pctInc}%;" title="Incidents: ${this.formatCasesClean(kpis.incident_cases)} cs"></div>` : ''}
            </div>
          ` : ''}
        </div>

        <div class="executive-kpi-grid trucks-kpi-grid">
          <div class="kpi-surface-card truck-kpi-card truck-kpi-unloading ${currentTab === 'UNLOADING' ? 'kpi-active' : ''}" data-action="kpi-tab" data-status="UNLOADING" role="button" tabindex="0">
            <div class="kpi-header"><span class="kpi-title">Unloading</span><span class="kpi-counter">Active Bay</span></div>
            <div class="kpi-value-row"><span class="kpi-value truck-val-unloading">${AppUtils.formatInteger(kpis.unloading_count)}</span><span class="kpi-unit">trucks</span></div>
            <div class="kpi-subtitle"><span>${this.formatCasesClean(kpis.unloading_cases)} cs</span></div>
          </div>

          <div class="kpi-surface-card truck-kpi-card truck-kpi-gate ${currentTab === 'NOT OPENED' ? 'kpi-active' : ''}" data-action="kpi-tab" data-status="NOT OPENED" role="button" tabindex="0">
            <div class="kpi-header"><span class="kpi-title">At Gate</span><span class="kpi-counter">Yard Queue</span></div>
            <div class="kpi-value-row"><span class="kpi-value truck-val-gate">${AppUtils.formatInteger(kpis.not_opened_count)}</span><span class="kpi-unit">trucks</span></div>
            <div class="kpi-subtitle"><span>${this.formatCasesClean(kpis.not_opened_cases)} cs</span></div>
          </div>

          <div class="kpi-surface-card truck-kpi-card truck-kpi-transit ${currentTab === 'NOT ARRIVED' ? 'kpi-active' : ''}" data-action="kpi-tab" data-status="NOT ARRIVED" role="button" tabindex="0">
            <div class="kpi-header"><span class="kpi-title">In Transit</span><span class="kpi-counter">En Route</span></div>
            <div class="kpi-value-row"><span class="kpi-value truck-val-transit">${AppUtils.formatInteger(kpis.in_transit_count)}</span><span class="kpi-unit">trucks</span></div>
            <div class="kpi-subtitle"><span>${this.formatCasesClean(kpis.in_transit_cases)} cs</span></div>
          </div>

          <div class="kpi-surface-card truck-kpi-card truck-kpi-incident ${currentTab === 'INCIDENTS' ? 'kpi-active' : ''}" data-action="kpi-tab" data-status="INCIDENTS" role="button" tabindex="0">
            <div class="kpi-header"><span class="kpi-title">Incidents</span><span class="kpi-counter">Delayed</span></div>
            <div class="kpi-value-row"><span class="kpi-value ${kpis.incident_count > 0 ? 'truck-val-incident' : ''}" style="${kpis.incident_count > 0 ? '' : 'color:var(--text-muted);'}">${AppUtils.formatInteger(kpis.incident_count)}</span><span class="kpi-unit">trucks</span></div>
            <div class="kpi-subtitle"><span>${this.formatCasesClean(kpis.incident_cases)} cs</span></div>
          </div>

          <div class="kpi-surface-card truck-kpi-card truck-kpi-completed ${currentTab === 'COMPLETED' ? 'kpi-active' : ''}" data-action="kpi-tab" data-status="COMPLETED" role="button" tabindex="0">
            <div class="kpi-header"><span class="kpi-title">Completed</span><span class="kpi-counter">Delivered</span></div>
            <div class="kpi-value-row"><span class="kpi-value truck-val-completed">${AppUtils.formatInteger(kpis.completed_count)}</span><span class="kpi-unit">trucks</span></div>
            <div class="kpi-subtitle"><span>${this.formatCasesClean(kpis.completed_cases)} cs</span></div>
          </div>

          <div class="kpi-surface-card truck-kpi-card ${currentTab === 'ALL' ? 'kpi-active' : ''}" data-action="kpi-tab" data-status="ALL" role="button" tabindex="0">
            <div class="kpi-header"><span class="kpi-title">Total Fleet</span><span class="kpi-counter">${catFilter === 'ALL' ? 'All Bonds' : catFilter}</span></div>
            <div class="kpi-value-row"><span class="kpi-value">${AppUtils.formatInteger(kpis.total_trucks)}</span><span class="kpi-unit">tracked</span></div>
            <div class="kpi-subtitle"><span>${this.formatCasesClean(catTrucks.reduce((s, t) => s + (t.total_quantity || 0), 0))} cs</span></div>
          </div>
        </div>

        <div class="ledger-status-tabs trucks-status-tabs">
          <button type="button" class="ledger-tab-btn ${currentTab === 'ACTIVE' ? 'active' : ''}" data-action="set-status-tab" data-status="ACTIVE">
            Active Fleet <span class="tab-count">${activeTrucksCount}</span>
          </button>
          <button type="button" class="ledger-tab-btn tab-tone-unloading ${currentTab === 'UNLOADING' ? 'active' : ''}" data-action="set-status-tab" data-status="UNLOADING">
            <span class="status-dot" style="background:#f59e0b;"></span>Unloading <span class="tab-count">${kpis.unloading_count}</span>
          </button>
          <button type="button" class="ledger-tab-btn tab-tone-gate ${currentTab === 'NOT OPENED' ? 'active' : ''}" data-action="set-status-tab" data-status="NOT OPENED">
            <span class="status-dot" style="background:#3b82f6;"></span>At Gate <span class="tab-count">${kpis.not_opened_count}</span>
          </button>
          <button type="button" class="ledger-tab-btn ${currentTab === 'NOT ARRIVED' ? 'active' : ''}" data-action="set-status-tab" data-status="NOT ARRIVED">
            In Transit <span class="tab-count">${kpis.in_transit_count}</span>
          </button>
          <button type="button" class="ledger-tab-btn tab-tone-incident ${currentTab === 'INCIDENTS' ? 'active' : ''}" data-action="set-status-tab" data-status="INCIDENTS">
            <span class="status-dot" style="background:#ef4444;"></span>Incidents <span class="tab-count">${kpis.incident_count}</span>
          </button>
          <button type="button" class="ledger-tab-btn ${currentTab === 'COMPLETED' ? 'active' : ''}" data-action="set-status-tab" data-status="COMPLETED">
            Completed <span class="tab-count">${kpis.completed_count}</span>
          </button>
          <button type="button" class="ledger-tab-btn ${currentTab === 'ALL' ? 'active' : ''}" data-action="set-status-tab" data-status="ALL">
            All <span class="tab-count">${kpis.total_trucks}</span>
          </button>
        </div>

        <div class="table-toolbar trucks-toolbar">
          <div class="search-box-wrap ${AppState.truckSearchQuery ? 'has-value' : ''}">
            <svg class="search-icon-svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
              <circle cx="11" cy="11" r="8"></circle>
              <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
            </svg>
            <input
              type="text"
              id="trucks-search-input"
              class="search-input"
              placeholder="Search plate (e.g. 8134), permit #, pass #, supplier, brand..."
              value="${AppUtils.escapeHtml(AppState.truckSearchQuery || '')}"
            />
            <button type="button" class="search-clear-btn" data-action="clear-truck-search" title="Clear Search" aria-label="Clear Search">✕</button>
            <span class="search-kbd-hint">/</span>
          </div>

          <div class="trucks-filter-controls">
            <select id="trucks-supplier-filter" class="trucks-toolbar-select" data-action="supplier-filter" aria-label="Filter by supplier">
              <option value="">All Suppliers (${sortedSuppliers.length})</option>
              ${supplierOptions}
            </select>

            <select id="trucks-sort-select" class="trucks-toolbar-select trucks-sort-select" data-action="sort-select" aria-label="Sort trucks">
              <option value="priority:asc" ${sortVal === 'priority:asc' ? 'selected' : ''}>Sort: Yard Priority</option>
              <option value="cases:desc" ${sortVal === 'cases:desc' ? 'selected' : ''}>Sort: Largest Load</option>
              <option value="endorsed:desc" ${sortVal === 'endorsed:desc' ? 'selected' : ''}>Sort: Newest Endorsed</option>
              <option value="supplier:asc" ${sortVal === 'supplier:asc' ? 'selected' : ''}>Sort: Supplier A–Z</option>
            </select>

            <span class="table-stats-badge" id="trucks-stats-badge">0 Trucks</span>
          </div>
        </div>
      </div>
      <div id="trucks-results-container"></div>
    `;

    container.innerHTML = warningsHTML + mobileCommandHTML + desktopChromeHTML;
    this.attachDelegatedListeners(container);
    this.renderResults();
  },

  renderCrossTabHint(catTrucks, currentTab, currentCount) {
    const q = (AppState.truckSearchQuery || '').trim();
    if (!q || currentTab === 'ALL') return '';

    const allMatches = this.getFilteredTrucks(catTrucks, 'ALL');
    const extraCount = allMatches.length - currentCount;
    if (extraCount <= 0) return '';

    // Identify where the other matches live
    const compMatches = allMatches.filter(t => (t.status || '').toLowerCase() === 'completed');
    const incMatches = allMatches.filter(t => Boolean(t.is_incident));
    const activeMatches = allMatches.filter(t => (t.status || '').toLowerCase() !== 'completed' && !t.is_incident);

    let targetTab = 'ALL';
    let targetLabel = 'All Fleet';
    if (currentTab === 'ACTIVE' && compMatches.length > 0 && incMatches.length === 0) {
      targetTab = 'COMPLETED';
      targetLabel = 'Completed';
    } else if (currentTab === 'ACTIVE' && incMatches.length > 0 && compMatches.length === 0) {
      targetTab = 'INCIDENTS';
      targetLabel = 'Incidents';
    } else if (currentTab !== 'ACTIVE' && activeMatches.length > 0) {
      targetTab = 'ACTIVE';
      targetLabel = 'Active Fleet';
    }

    const firstSample = allMatches.find(t => {
      if (targetTab === 'COMPLETED') return (t.status || '').toLowerCase() === 'completed';
      if (targetTab === 'INCIDENTS') return Boolean(t.is_incident);
      if (targetTab === 'ACTIVE') return (t.status || '').toLowerCase() !== 'completed' && !t.is_incident;
      return true;
    });
    const samplePlate = firstSample ? ` (${this.formatTruckPlate(firstSample.truck_number)})` : '';

    return `
      <button type="button" class="trucks-cross-match-banner" data-action="set-status-tab" data-status="${targetTab}">
        <span class="cross-match-text">
          Found <strong>${extraCount}</strong> ${extraCount === 1 ? 'match' : 'matches'} in <strong>${targetLabel}</strong>${samplePlate}
        </span>
        <span class="cross-match-cta">View →</span>
      </button>
    `;
  },

  renderResults() {
    const resultsEl = document.getElementById('trucks-results-container');
    if (!resultsEl) return;

    const data = AppState.trucksData || { trucks: [] };
    const catTrucks = this.getCategoryFilteredTrucks(data.trucks || []);
    const currentTab = AppState.truckStatusTab || 'ACTIVE';
    const filteredTrucks = this.getFilteredTrucks(catTrucks);
    const searchQ = (AppState.truckSearchQuery || '').trim();

    const totalMatching = filteredTrucks.length;
    const totalCasesMatching = filteredTrucks.reduce((s, t) => s + (t.total_quantity || 0), 0);
    const limit = this._displayLimit || 50;
    const displayedTrucks = filteredTrucks.slice(0, limit);

    const badgeEl = document.getElementById('trucks-stats-badge');
    if (badgeEl) {
      badgeEl.innerText = `${totalMatching} ${totalMatching === 1 ? 'Truck' : 'Trucks'} · ${this.formatCasesClean(totalCasesMatching)} cs`;
    }

    const crossTabBanner = this.renderCrossTabHint(catTrucks, currentTab, totalMatching);

    const hasActiveFilter = Boolean(
      searchQ ||
      AppState.truckSupplierFilter ||
      (AppState.categoryFilter && AppState.categoryFilter !== 'ALL') ||
      currentTab !== 'ALL'
    );

    if (totalMatching === 0) {
      resultsEl.innerHTML = `
        ${crossTabBanner}
        <div class="surface-panel">
          ${AppComponents.renderEmptyState(
            searchQ ? `No trucks matching "${searchQ}" in this stage` : 'No truck endorsements in this stage',
            searchQ ? 'Tap the suggestion above to check Completed/Incidents, or clear your filter.' : 'Try selecting another stage or viewing All Fleet.',
            hasActiveFilter
          )}
        </div>
      `;
      return;
    }

    const truckSvg = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="1" y="3" width="15" height="13"/><polygon points="16 8 20 8 23 11 23 16 16 16 16 8"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/></svg>`;

    const getAccentClass = (t, prefix) => {
      if (t.is_incident) return `${prefix}-incident`;
      const stLower = (t.status || 'not arrived').toLowerCase();
      if (stLower === 'unloading') return `${prefix}-unloading`;
      if (stLower === 'not opened') return `${prefix}-gate`;
      if (stLower === 'completed') return `${prefix}-completed`;
      return `${prefix}-transit`;
    };

    // --- Desktop Table Rows ---
    const rowsHTML = displayedTrucks.map(t => {
      const isUpdating = this._updatingTruckId === t.id;
      const statusBadge = this.renderStatusBadge(t);
      const bondTag = this.renderBondTag(t.category || t.bond_type);
      const bifChips = this.renderBifurcationChips(t.bifurcation);
      const agingBadge = this.getTruckAging(t);
      const quickBtns = this.renderQuickActionButtons(t);
      const accentClass = getAccentClass(t, 'truck-row');
      const docPillsHTML = this.renderDocMiniBadges(t);

      return `
        <tr class="truck-row ${accentClass} ${isUpdating ? 'is-updating' : ''}" id="truck-row-${AppUtils.escapeHtml(t.id)}">
          <td class="truck-col-plate">
            <button type="button" class="truck-plate-badge truck-plate-hero" data-action="inspect-truck" data-truck-id="${AppUtils.escapeHtml(t.id)}" title="Inspect ${AppUtils.escapeHtml(t.truck_number)}">
              ${truckSvg}
              <span>${this.renderRichPlateHTML(t.truck_number, searchQ)}</span>
            </button>
            <div class="truck-endorsed-sub">
              <span>Endorsed</span>
              <strong>${AppUtils.escapeHtml(t.endorsement_date || '—')}</strong>
            </div>
            ${docPillsHTML}
          </td>
          <td class="truck-col-supplier">
            <div class="truck-supplier-head">
              <span class="truck-supplier-name">${AppUtils.escapeHtml(t.supplier)}</span>
              ${bondTag}
            </div>
            <div class="truck-cargo-summary" title="${AppUtils.escapeHtml(t.liquor_types || '')}">
              ${AppUtils.escapeHtml(t.liquor_types || '—')}
            </div>
          </td>
          <td class="truck-col-bif">
            ${bifChips}
          </td>
          <td class="truck-col-cases num-tabular">
            <span class="truck-cases-val">${this.formatCasesClean(t.total_quantity)}</span>
            <span class="truck-cases-unit">cs</span>
          </td>
          <td class="truck-col-timeline">
            ${t.is_incident
              ? `<div class="truck-incident-detail" title="${AppUtils.escapeHtml(t.incident_note || 'Incident')}">${AppUtils.escapeHtml(t.incident_note || 'Incident logged')}</div>`
              : `<div class="truck-time-line"><span class="t-lbl">Arr</span><strong>${AppUtils.escapeHtml(t.date_arrived || '—')}</strong></div>
                 ${t.date_completed ? `<div class="truck-time-line"><span class="t-lbl">Done</span><strong>${AppUtils.escapeHtml(t.date_completed)}</strong></div>` : ''}`
            }
            ${agingBadge ? `<div style="margin-top:5px;">${agingBadge}</div>` : ''}
          </td>
          <td class="truck-col-status">
            <div class="truck-status-stack">
              <div class="truck-status-top-row">
                ${statusBadge}
                ${this.renderStatusSelect(t)}
              </div>
              ${quickBtns}
            </div>
          </td>
        </tr>
      `;
    }).join('');

    const windowingControls = totalMatching > limit ? `
      <div class="trucks-windowing-bar">
        <span style="font-size:0.82rem;color:var(--text-muted);">
          Showing ${displayedTrucks.length} of ${totalMatching} trucks
        </span>
        <div style="display:flex;gap:0.5rem;">
          <button type="button" class="action-btn" data-action="show-more-trucks">Show +50</button>
          <button type="button" class="action-btn" data-action="show-all-trucks">Show All (${totalMatching})</button>
        </div>
      </div>
    ` : '';

    const desktopTableHTML = `
      <div class="table-responsive desktop-table-view trucks-table-shell" tabindex="0" role="region" aria-label="Truck fleet endorsements table">
        <table class="data-table trucks-data-table">
          <colgroup>
            <col style="width:180px;">
            <col style="width:190px;">
            <col>
            <col style="width:84px;">
            <col style="width:128px;">
            <col style="width:238px;">
          </colgroup>
          <thead>
            <tr>
              <th class="th-sortable" data-action="sort-trucks" data-col="truck" title="Sort by Truck #">
                Truck &amp; Docs ${this.renderSortIndicator('truck')}
              </th>
              <th class="th-sortable" data-action="sort-trucks" data-col="supplier" title="Sort by Supplier">
                Supplier &amp; Brands ${this.renderSortIndicator('supplier')}
              </th>
              <th>Cargo Breakdown</th>
              <th class="th-sortable" style="text-align:right;" data-action="sort-trucks" data-col="cases" title="Sort by Total Cases">
                Cases ${this.renderSortIndicator('cases')}
              </th>
              <th class="th-sortable" data-action="sort-trucks" data-col="endorsed" title="Sort by Endorsement Date">
                Timeline ${this.renderSortIndicator('endorsed')}
              </th>
              <th class="th-sortable" data-action="sort-trucks" data-col="status" title="Sort by Status">
                Status &amp; Actions ${this.renderSortIndicator('status')}
              </th>
            </tr>
          </thead>
          <tbody>
            ${rowsHTML}
          </tbody>
        </table>
        ${windowingControls}
      </div>
    `;

    // --- Mobile Grouped Compact Cards (Flighty / Linear / Samsara Inspired) ---
    const renderMobileCard = (t) => {
      const isUpdating = this._updatingTruckId === t.id;
      const bondTag = this.renderBondTag(t.category || t.bond_type);
      const agingBadge = this.getTruckAging(t);
      const accentClass = getAccentClass(t, 'truck-accent');
      const primaryAction = this.renderMobileCompactCTA(t);
      const tid = AppUtils.escapeHtml(t.id);
      const docChips = this.renderDocMiniBadges(t, true);

      const stLower = (t.status || 'not arrived').toLowerCase();
      const stageMetaText = t.is_incident
        ? `Incident`
        : (stLower === 'unloading'
          ? `Arr ${t.date_arrived || 'Today'}`
          : (stLower === 'not opened'
            ? `At Gate · ${t.date_arrived || 'Today'}`
            : (stLower === 'completed'
              ? `Done ${t.date_completed || t.date_arrived || '—'}`
              : `Endorsed ${t.endorsement_date || '—'}`)));

      return `
        <article class="truck-m-card ${accentClass} ${isUpdating ? 'is-updating' : ''}" id="truck-card-${tid}">
          <div class="truck-m-body" data-action="inspect-truck" data-truck-id="${tid}" role="button" tabindex="0">
            <div class="truck-m-top">
              <div class="truck-m-plate-group">
                <span class="truck-m-plate">${this.renderRichPlateHTML(t.truck_number, searchQ)}</span>
                ${bondTag}
              </div>
              <div class="truck-m-vol num-tabular">${this.formatCasesClean(t.total_quantity)}<span class="truck-m-unit"> cs</span></div>
            </div>

            <div class="truck-m-mid">
              <span class="truck-m-supplier">${AppUtils.escapeHtml(t.supplier)}</span>
              ${t.liquor_types ? `<span class="truck-m-sep">·</span><span class="truck-m-brands">${AppUtils.escapeHtml(t.liquor_types)}</span>` : ''}
            </div>

            ${docChips}
          </div>

          <div class="truck-m-foot">
            <div class="truck-m-meta" data-action="inspect-truck" data-truck-id="${tid}">
              <span class="truck-m-date">${AppUtils.escapeHtml(stageMetaText)}</span>
              ${agingBadge ? agingBadge : ''}
            </div>
            <div class="truck-m-actions">
              ${primaryAction}
            </div>
          </div>
        </article>
      `;
    };

    let mobileListBodyHTML = '';
    const shouldGroup = (currentTab === 'ACTIVE' && (this._sortCol === 'priority' || !this._sortCol));
    if (shouldGroup) {
      const groups = [
        { key: 'unloading', label: 'Unloading in Bay', dot: '#f59e0b', items: displayedTrucks.filter(t => (t.status || '').toLowerCase() === 'unloading') },
        { key: 'gate', label: 'At Gate Queue', dot: '#3b82f6', items: displayedTrucks.filter(t => (t.status || '').toLowerCase() === 'not opened') },
        { key: 'transit', label: 'In Transit', dot: '#64748b', items: displayedTrucks.filter(t => (t.status || '').toLowerCase() === 'not arrived' && !t.is_incident) }
      ].filter(g => g.items.length > 0);

      mobileListBodyHTML = groups.map(g => {
        const gCases = g.items.reduce((s, t) => s + (t.total_quantity || 0), 0);
        return `
          <section class="truck-m-group">
            <div class="truck-m-group-hdr">
              <div class="truck-m-group-title">
                <span class="status-dot" style="background:${g.dot};"></span>
                <span>${g.label}</span>
              </div>
              <span class="truck-m-group-stat num-tabular">${g.items.length} · ${this.formatCasesClean(gCases)} cs</span>
            </div>
            <div class="truck-m-group-cards">
              ${g.items.map(renderMobileCard).join('')}
            </div>
          </section>
        `;
      }).join('');
    } else {
      mobileListBodyHTML = `<div class="truck-m-group-cards">${displayedTrucks.map(renderMobileCard).join('')}</div>`;
    }

    const mobileCardsHTML = `
      <div class="truck-mobile-card-list mobile-cards-view">
        ${mobileListBodyHTML}
        ${windowingControls}
      </div>
    `;

    resultsEl.innerHTML = crossTabBanner + desktopTableHTML + mobileCardsHTML;
  },

  renderDocMiniBadges(t, isMobile = false) {
    const pmt = (t.permit_number || '').trim();
    const pass = (t.pass_number || '').trim();
    if (!pmt && !pass) return '';
    return `
      <div class="truck-doc-badges ${isMobile ? 'truck-doc-badges-mob' : ''}">
        ${pmt ? `<span class="truck-doc-chip" title="Permit Number: ${AppUtils.escapeHtml(pmt)}"><span class="doc-k">PMT</span>${AppUtils.escapeHtml(pmt)}</span>` : ''}
        ${pass ? `<span class="truck-doc-chip" title="Pass Number: ${AppUtils.escapeHtml(pass)}"><span class="doc-k">PASS</span>${AppUtils.escapeHtml(pass)}</span>` : ''}
      </div>
    `;
  },

  renderMobileCompactCTA(t) {
    const st = (t.status || 'Not Arrived').toLowerCase();
    const tid = AppUtils.escapeHtml(t.id);

    if (t.is_incident) {
      return `<button type="button" class="truck-m-cta cta-incident" data-action="inspect-truck" data-truck-id="${tid}">Manage ›</button>`;
    }
    if (st === 'not arrived') {
      return `<button type="button" class="truck-m-cta cta-gate" data-action="quick-status" data-truck-id="${tid}" data-status="Not Opened">At Gate →</button>`;
    }
    if (st === 'not opened') {
      return `<button type="button" class="truck-m-cta cta-unload" data-action="quick-status" data-truck-id="${tid}" data-status="Unloading">Unload →</button>`;
    }
    if (st === 'unloading') {
      return `<button type="button" class="truck-m-cta cta-complete" data-action="quick-status" data-truck-id="${tid}" data-status="Completed">Complete ✓</button>`;
    }
    return `<button type="button" class="truck-m-cta cta-neutral" data-action="inspect-truck" data-truck-id="${tid}">Details ›</button>`;
  },

  openMobileToolsSheet() {
    const data = AppState.trucksData || { trucks: [] };
    const catTrucks = this.getCategoryFilteredTrucks(data.trucks || []);
    const supplierCounts = {};
    catTrucks.forEach(t => {
      const s = (t.supplier || '').trim();
      if (s) supplierCounts[s] = (supplierCounts[s] || 0) + 1;
    });
    const sortedSuppliers = Object.keys(supplierCounts).sort((a, b) => a.localeCompare(b));
    const curSort = `${this._sortCol || 'priority'}:${this._sortDir || 'asc'}`;

    const drawerTitle = document.getElementById('drawer-title');
    const drawerSub = document.getElementById('drawer-subtitle');
    const drawerBody = document.getElementById('drawer-body');
    if (!drawerBody) return;

    if (drawerTitle) drawerTitle.textContent = 'Yard Filters & Tools';
    if (drawerSub) drawerSub.textContent = `Sheets sync: ${data.last_updated || 'Live'}`;

    const sortChoices = [
      { val: 'priority:asc', label: 'Yard Priority' },
      { val: 'cases:desc', label: 'Largest Load' },
      { val: 'endorsed:desc', label: 'Newest Endorsed' },
      { val: 'supplier:asc', label: 'Supplier A–Z' }
    ];

    drawerBody.innerHTML = `
      <div class="drawer-section">
        <div class="drawer-section-title">Quick Yard Actions</div>
        <div class="truck-tools-action-grid">
          <button type="button" class="truck-tool-tile" data-action="truck-tools-bulletin">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
            <span>WhatsApp Bulletin</span>
          </button>
          <button type="button" class="truck-tool-tile" data-action="truck-tools-csv">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
            <span>Export CSV</span>
          </button>
          <button type="button" class="truck-tool-tile tool-tile-accent" data-action="truck-tools-sync">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
            <span>Sync Sheets Now</span>
          </button>
        </div>
      </div>

      <div class="drawer-divider"></div>

      <div class="drawer-section">
        <div class="drawer-section-title">Sort Order</div>
        <div class="truck-tools-pill-grid">
          ${sortChoices.map(s => `
            <button type="button" class="truck-tool-pill ${curSort === s.val ? 'active' : ''}" data-action="truck-tools-sort" data-sort="${s.val}">
              ${s.label}
            </button>
          `).join('')}
        </div>
      </div>

      <div class="drawer-divider"></div>

      <div class="drawer-section">
        <div class="drawer-section-title">Filter by Supplier (${sortedSuppliers.length})</div>
        <div class="truck-tools-supplier-list">
          <button type="button" class="truck-supplier-row-btn ${!AppState.truckSupplierFilter ? 'active' : ''}" data-action="truck-tools-supplier" data-supplier="">
            <span>All Suppliers</span>
            <span class="num-tabular">${catTrucks.length}</span>
          </button>
          ${sortedSuppliers.map(s => `
            <button type="button" class="truck-supplier-row-btn ${AppState.truckSupplierFilter === s ? 'active' : ''}" data-action="truck-tools-supplier" data-supplier="${AppUtils.escapeHtml(s)}">
              <span>${AppUtils.escapeHtml(s)}</span>
              <span class="num-tabular">${supplierCounts[s]}</span>
            </button>
          `).join('')}
        </div>
      </div>
    `;

    window.openDrawer(true);
  },

  attachDelegatedListeners(container) {
    if (container._delegatedTrucksListener) return;
    container._delegatedTrucksListener = true;

    container.addEventListener('click', (e) => {
      const target = e.target.closest('[data-action]');
      if (!target) return;
      const action = target.dataset.action;

      if (action === 'inspect-truck') {
        this.openDrawerById(target.dataset.truckId);
      } else if (action === 'quick-status') {
        e.stopPropagation();
        this.onQuickStatusClick(target.dataset.truckId, target.dataset.status);
      } else if (action === 'open-incident-modal') {
        e.stopPropagation();
        this.openIncidentModal(target.dataset.truckId);
      } else if (action === 'open-mobile-tools') {
        this.openMobileToolsSheet();
      } else if (action === 'clear-supplier-filter') {
        AppState.truckSupplierFilter = '';
        this.render();
      } else if (action === 'sort-trucks') {
        this.setSort(target.dataset.col);
      } else if (action === 'kpi-tab') {
        const st = target.dataset.status;
        this.setStatusTab(AppState.truckStatusTab === st ? 'ACTIVE' : st);
      } else if (action === 'set-status-tab') {
        this.setStatusTab(target.dataset.status);
      } else if (action === 'clear-truck-search') {
        this.clearSearch();
      } else if (action === 'copy-fleet-bulletin') {
        this.copyFleetSummary();
      } else if (action === 'export-fleet-csv') {
        this.exportFleetCSV();
      } else if (action === 'refresh-fleet') {
        this.refreshFleet();
      } else if (action === 'show-more-trucks') {
        this._displayLimit = (this._displayLimit || 50) + 50;
        this.renderResults();
      } else if (action === 'show-all-trucks') {
        this._displayLimit = 999999;
        this.renderResults();
      }
    });

    container.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const kpiTarget = e.target.closest('[data-action="kpi-tab"]');
      if (kpiTarget) {
        e.preventDefault();
        const st = kpiTarget.dataset.status;
        this.setStatusTab(AppState.truckStatusTab === st ? 'ACTIVE' : st);
        return;
      }
      const inspectTarget = e.target.closest('[data-action="inspect-truck"]');
      if (inspectTarget) {
        e.preventDefault();
        this.openDrawerById(inspectTarget.dataset.truckId);
      }
    });

    container.addEventListener('input', (e) => {
      if (e.target.id === 'trucks-search-input' || e.target.id === 'trucks-mobile-search-input') {
        this.onSearchInput(e.target.value, e.target.id);
      }
    });

    container.addEventListener('change', (e) => {
      const sel = e.target.closest('[data-action="truck-status-select"]');
      if (sel) {
        e.stopPropagation();
        if (sel.value === '__INCIDENT__') {
          this.openIncidentModal(sel.dataset.truckId);
          this.renderResults();
        } else if (sel.value) {
          this.onStatusSelectChange(sel.dataset.truckId, sel.value);
        }
        return;
      }

      const supSel = e.target.closest('[data-action="supplier-filter"]');
      if (supSel) {
        AppState.truckSupplierFilter = supSel.value;
        this._displayLimit = 50;
        this.renderResults();
        return;
      }

      const sortSel = e.target.closest('[data-action="sort-select"]');
      if (sortSel) {
        const [col, dir] = String(sortSel.value || 'priority:asc').split(':');
        this._sortCol = col || 'priority';
        this._sortDir = dir || 'asc';
        this.renderResults();
      }
    });
  },

  setSort(col) {
    if (this._sortCol === col) {
      this._sortDir = this._sortDir === 'asc' ? 'desc' : 'asc';
    } else {
      this._sortCol = col;
      this._sortDir = (col === 'cases' || col === 'endorsed') ? 'desc' : 'asc';
    }
    const sortSel = document.getElementById('trucks-sort-select');
    if (sortSel) {
      const candidate = `${this._sortCol}:${this._sortDir}`;
      if ([...sortSel.options].some(o => o.value === candidate)) {
        sortSel.value = candidate;
      }
    }
    this.renderResults();
  },

  renderSortIndicator(col) {
    if (this._sortCol !== col) return '<span class="sort-icon-neutral">↕</span>';
    return `<span class="sort-icon-active">${this._sortDir === 'asc' ? '↑' : '↓'}</span>`;
  },

  parseTruckDate(dateStr) {
    if (!dateStr) return 0;
    const parts = String(dateStr).trim().split(/[-/ ]/);
    if (parts.length === 3) {
      const months = { jan:0, feb:1, mar:2, apr:3, may:4, jun:5, jul:6, aug:7, sep:8, oct:9, nov:10, dec:11 };
      const day = parseInt(parts[0], 10);
      let month = -1;
      const mStr = parts[1].toLowerCase().slice(0, 3);
      if (months[mStr] !== undefined) {
        month = months[mStr];
      } else if (!isNaN(parseInt(parts[1], 10))) {
        month = parseInt(parts[1], 10) - 1;
      }
      let year = parseInt(parts[2], 10);
      if (year < 100) year += 2000;
      if (!isNaN(day) && month >= 0 && !isNaN(year)) {
        return Date.UTC(year, month, day);
      }
    }
    return 0;
  },

  getTruckAging(t) {
    if (t.is_incident) {
      const note = t.incident_note
        ? (t.incident_note.slice(0, 22) + (t.incident_note.length > 22 ? '…' : ''))
        : 'Delayed';
      return `<span class="truck-aging-pill aging-incident" title="${AppUtils.escapeHtml(t.incident_note || 'Incident flagged')}">${AppUtils.escapeHtml(note)}</span>`;
    }
    const st = (t.status || '').toLowerCase();
    if (st === 'completed') {
      return `<span class="truck-aging-pill aging-completed">Delivered</span>`;
    }
    const nowMs = Date.now();
    if (st === 'unloading' || st === 'not opened') {
      const arrMs = this.parseTruckDate(t.date_arrived) || this.parseTruckDate(t.endorsement_date);
      if (!arrMs) return '';
      const diffDays = Math.max(0, Math.floor((nowMs - arrMs) / (1000 * 60 * 60 * 24)));
      if (diffDays === 0) {
        return `<span class="truck-aging-pill ${st === 'unloading' ? 'aging-unloading' : 'aging-gate'}">Arrived Today</span>`;
      }
      const pillClass = diffDays >= 3 ? 'aging-incident' : (st === 'unloading' ? 'aging-unloading' : 'aging-gate');
      return `<span class="truck-aging-pill ${pillClass}">${diffDays}d in yard</span>`;
    }
    const endMs = this.parseTruckDate(t.endorsement_date);
    if (endMs) {
      const diffDays = Math.max(0, Math.floor((nowMs - endMs) / (1000 * 60 * 60 * 24)));
      if (diffDays >= 4) {
        return `<span class="truck-aging-pill aging-transit">${diffDays}d en route</span>`;
      }
    }
    return '';
  },

  renderQuickActionButtons(t) {
    const st = (t.status || 'Not Arrived').toLowerCase();
    const tid = AppUtils.escapeHtml(t.id);
    const icoGate = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`;
    const icoUnload = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;
    const icoDone = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>`;
    const icoWarn = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" aria-hidden="true"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`;

    if (st === 'not arrived') {
      return `
        <div class="quick-status-group">
          <button type="button" class="quick-status-btn status-btn-gate" data-action="quick-status" data-truck-id="${tid}" data-status="Not Opened" title="Mark At Gate">${icoGate}<span>At Gate</span></button>
          <button type="button" class="quick-status-btn status-btn-unload" data-action="quick-status" data-truck-id="${tid}" data-status="Unloading" title="Mark Unloading">${icoUnload}<span>Unload</span></button>
          <button type="button" class="quick-status-btn status-btn-incident" data-action="open-incident-modal" data-truck-id="${tid}" title="Log Incident / Delay" aria-label="Log Incident">${icoWarn}<span class="quick-btn-inc-label">Incident</span></button>
        </div>
      `;
    } else if (st === 'not opened') {
      return `
        <div class="quick-status-group">
          <button type="button" class="quick-status-btn status-btn-unload" data-action="quick-status" data-truck-id="${tid}" data-status="Unloading" title="Begin Unloading">${icoUnload}<span>Unload</span></button>
          <button type="button" class="quick-status-btn status-btn-complete" data-action="quick-status" data-truck-id="${tid}" data-status="Completed" title="Mark Completed">${icoDone}<span>Done</span></button>
          <button type="button" class="quick-status-btn status-btn-incident" data-action="open-incident-modal" data-truck-id="${tid}" title="Log Incident / Delay" aria-label="Log Incident">${icoWarn}<span class="quick-btn-inc-label">Incident</span></button>
        </div>
      `;
    } else if (st === 'unloading') {
      return `
        <div class="quick-status-group">
          <button type="button" class="quick-status-btn status-btn-complete" data-action="quick-status" data-truck-id="${tid}" data-status="Completed" title="Complete Unloading">${icoDone}<span>Done</span></button>
          <button type="button" class="quick-status-btn status-btn-gate" data-action="quick-status" data-truck-id="${tid}" data-status="Not Opened" title="Return to Gate Queue">${icoGate}<span>At Gate</span></button>
          <button type="button" class="quick-status-btn status-btn-incident" data-action="open-incident-modal" data-truck-id="${tid}" title="Log Incident / Delay" aria-label="Log Incident">${icoWarn}<span class="quick-btn-inc-label">Incident</span></button>
        </div>
      `;
    } else {
      return `
        <div class="quick-status-group">
          <button type="button" class="quick-status-btn status-btn-unload" data-action="quick-status" data-truck-id="${tid}" data-status="Unloading" title="Revert to Unloading">${icoUnload}<span>Re-open</span></button>
          <button type="button" class="quick-status-btn status-btn-incident" data-action="open-incident-modal" data-truck-id="${tid}" title="Add Incident Note" aria-label="Add Note">${icoWarn}<span>Note</span></button>
        </div>
      `;
    }
  },

  async onQuickStatusClick(truckId, newStatus) {
    const data = AppState.trucksData || { trucks: [] };
    const truck = (data.trucks || []).find(t => t.id === truckId);
    if (!truck) return;
    await this.applyStatusUpdate(truck, newStatus);
  },

  renderStatusBadge(t) {
    const st = (t.status || 'Not Arrived').toUpperCase();
    if (t.is_incident) {
      return `
        <span class="truck-status-badge status-badge-incident" title="${AppUtils.escapeHtml(t.incident_note || 'Incident')}">
          <span class="badge-dot"></span>${AppUtils.escapeHtml(t.incident_note || 'Incident')}
        </span>
      `;
    }
    if (st === 'UNLOADING') return `<span class="truck-status-badge status-badge-unloading"><span class="badge-dot"></span>Unloading</span>`;
    if (st === 'NOT OPENED') return `<span class="truck-status-badge status-badge-not-opened"><span class="badge-dot"></span>At Gate</span>`;
    if (st === 'COMPLETED') return `<span class="truck-status-badge status-badge-completed"><span class="badge-dot"></span>Completed</span>`;
    return `<span class="truck-status-badge status-badge-not-arrived"><span class="badge-dot"></span>In Transit</span>`;
  },

  renderBondTag(bond) {
    const b = (bond || 'IMFL').toUpperCase();
    if (b === 'BEER') return `<span class="bond-tag bond-tag-beer">Beer</span>`;
    if (b === 'CS') return `<span class="bond-tag bond-tag-cs">CS</span>`;
    return `<span class="bond-tag bond-tag-imfl">IMFL</span>`;
  },

  parseBifurcationEntries(bifStr) {
    if (!bifStr) return [];
    if (Array.isArray(bifStr)) {
      return bifStr
        .map(p => (typeof p === 'string' ? p.trim() : (p && p.brand ? `${p.brand}: ${p.cases}` : String(p))))
        .filter(Boolean);
    }
    const raw = String(bifStr).trim();
    if (!raw) return [];
    if (raw.includes(';')) return raw.split(';').map(s => s.trim()).filter(Boolean);
    if (raw.includes('(')) {
      return raw.split(/\)\s*,\s*/).map((s, idx, arr) => {
        const clean = s.trim();
        return (idx < arr.length - 1 && !clean.endsWith(')')) ? `${clean})` : clean;
      }).filter(Boolean);
    }
    return raw.split(',').map(s => s.trim()).filter(Boolean);
  },

  renderBifurcationChips(bifStr) {
    const entries = this.parseBifurcationEntries(bifStr);
    if (!entries.length) return `<span style="color:var(--text-muted);font-size:0.8rem;">—</span>`;

    const abbreviatePack = (lbl) => {
      const l = lbl.trim();
      if (/^quarter$/i.test(l)) return 'Qtr';
      if (/^bottle$/i.test(l)) return 'Btl';
      return l;
    };

    const rowsHTML = entries.map(entry => {
      const match = entry.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
      if (match) {
        const brand = match[1].trim();
        const packTokens = match[2].split(/[,;]/).map(s => s.trim()).filter(Boolean);
        const packPills = packTokens.map(tok => {
          const kv = tok.split(':');
          if (kv.length === 2) {
            return `<span class="truck-pack-pill">${AppUtils.escapeHtml(abbreviatePack(kv[0]))} <strong>${AppUtils.escapeHtml(kv[1].trim())}</strong></span>`;
          }
          return `<span class="truck-pack-pill">${AppUtils.escapeHtml(tok)}</span>`;
        }).join('');
        return `
          <div class="truck-bif-row">
            <span class="truck-bif-brand">${AppUtils.escapeHtml(brand)}</span>
            <span class="truck-bif-packs">${packPills}</span>
          </div>
        `;
      }
      return `<div class="truck-bif-row"><span class="truck-bif-brand">${AppUtils.escapeHtml(entry)}</span></div>`;
    }).join('');

    const isDense = entries.length >= 4;
    return `<div class="truck-bif-list${isDense ? ' truck-bif-dense' : ''}">${rowsHTML}</div>`;
  },

  renderStatusSelect(t) {
    const cur = (t.status || 'Not Arrived').trim();
    const curLower = cur.toLowerCase();
    const isInc = Boolean(t.is_incident);
    return `
      <select class="truck-status-select" aria-label="Change truck status" data-action="truck-status-select" data-truck-id="${AppUtils.escapeHtml(t.id)}">
        <option value="" disabled>Status…</option>
        <option value="Unloading" ${!isInc && curLower === 'unloading' ? 'selected' : ''}>Unloading</option>
        <option value="Not Opened" ${!isInc && curLower === 'not opened' ? 'selected' : ''}>At Gate</option>
        <option value="Completed" ${!isInc && curLower === 'completed' ? 'selected' : ''}>Completed</option>
        <option value="Not Arrived" ${!isInc && curLower === 'not arrived' ? 'selected' : ''}>In Transit</option>
        <option value="__INCIDENT__" ${isInc ? 'selected' : ''}>${isInc ? 'Incident Note…' : 'Log Incident…'}</option>
      </select>
    `;
  },

  setStatusTab(tab) {
    AppState.truckStatusTab = tab;
    this._displayLimit = 50;
    this.render();
  },

  onSearchInput(val, sourceId = null) {
    AppState.truckSearchQuery = val;
    ['trucks-search-input', 'trucks-mobile-search-input'].forEach(id => {
      const el = document.getElementById(id);
      if (el) {
        if (id !== sourceId) el.value = val;
        const wrap = el.closest('.search-box-wrap');
        if (wrap) wrap.classList.toggle('has-value', Boolean(val));
      }
    });
    clearTimeout(this._debounceTimer);
    this._debounceTimer = setTimeout(() => {
      this.renderResults();
    }, 110);
  },

  clearSearch() {
    AppState.truckSearchQuery = '';
    ['trucks-search-input', 'trucks-mobile-search-input'].forEach(id => {
      const el = document.getElementById(id);
      if (el) {
        el.value = '';
        const wrap = el.closest('.search-box-wrap');
        if (wrap) wrap.classList.remove('has-value');
      }
    });
    const activeInput = window.innerWidth <= 768
      ? document.getElementById('trucks-mobile-search-input')
      : document.getElementById('trucks-search-input');
    if (activeInput) activeInput.focus();
    this.renderResults();
  },

  async refreshFleet() {
    AppUtils.showToast('Synchronizing fleet from Google Sheets...', 'info');
    try {
      await AppAPI.fetchTruckEndorsements(true);
      AppUtils.showToast('Fleet endorsements synchronized', 'success');
      this.render();
    } catch (err) {
      AppUtils.showToast('Refresh failed: ' + err.message, 'danger');
    }
  },

  async onStatusSelectChange(truckId, newStatus) {
    const data = AppState.trucksData || { trucks: [] };
    const truck = (data.trucks || []).find(t => t.id === truckId);
    if (!truck) return;
    if (newStatus === '__INCIDENT__') {
      this.openIncidentModal(truck.id);
    } else {
      await this.applyStatusUpdate(truck, newStatus);
    }
  },

  openIncidentModal(truckId) {
    const data = AppState.trucksData || { trucks: [] };
    const truck = (data.trucks || []).find(t => t.id === truckId);
    if (!truck) return;
    this._activeIncidentTruckId = truckId;

    const modal = document.getElementById('truck-incident-modal');
    const titleEl = document.getElementById('truck-incident-modal-title');
    const subEl = document.getElementById('truck-incident-modal-sub');
    const txt = document.getElementById('truck-incident-modal-textarea');

    if (titleEl) titleEl.innerText = `Incident / Delay — ${this.formatTruckPlate(truck.truck_number)}`;
    if (subEl) subEl.innerText = `${truck.supplier} • ${this.formatCasesClean(truck.total_quantity)} cs • ${truck.sheet_name}`;
    if (txt) txt.value = truck.incident_note || '';
    if (modal) {
      modal.classList.add('open');
      setTimeout(() => { if (txt) txt.focus(); }, 100);
    }
  },

  closeIncidentModal() {
    const modal = document.getElementById('truck-incident-modal');
    if (modal) modal.classList.remove('open');
    this._activeIncidentTruckId = null;
  },

  setIncidentPreset(preset) {
    const txt = document.getElementById('truck-incident-modal-textarea');
    if (!txt) return;
    if (!txt.value.trim()) {
      txt.value = preset;
    } else if (!txt.value.includes(preset)) {
      txt.value = `${txt.value.trim()}; ${preset}`;
    }
    txt.focus();
  },

  async saveIncidentFromModal() {
    const truckId = this._activeIncidentTruckId;
    if (!truckId) return;
    const txt = document.getElementById('truck-incident-modal-textarea');
    const note = txt ? txt.value.trim() : '';

    const data = AppState.trucksData || { trucks: [] };
    const truck = (data.trucks || []).find(t => t.id === truckId);
    if (!truck) return;

    this.closeIncidentModal();
    if (!note) {
      await this.applyStatusUpdate(truck, truck.status || 'Not Arrived', null, null, '');
    } else {
      await this.applyStatusUpdate(truck, 'Not Arrived', null, null, note);
    }
  },

  async clearIncidentFromModal() {
    const truckId = this._activeIncidentTruckId;
    if (!truckId) return;
    const data = AppState.trucksData || { trucks: [] };
    const truck = (data.trucks || []).find(t => t.id === truckId);
    if (!truck) return;

    this.closeIncidentModal();
    await this.applyStatusUpdate(truck, truck.status || 'Not Arrived', null, null, '');
  },

  async applyStatusUpdate(truck, newStatus, dateArrived = null, dateCompleted = null, incidentNote = null, permitNumber = null, passNumber = null, isUndo = false) {
    const prevSnapshot = {
      status: truck.status,
      date_arrived: truck.date_arrived,
      date_completed: truck.date_completed,
      incident_note: truck.incident_note,
      is_incident: truck.is_incident,
      permit_number: truck.permit_number,
      pass_number: truck.pass_number
    };
    const prevTrucksData = AppState.trucksData;

    const todayIST = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric'
    }).format(new Date()).replace(/ /g, '-');

    // Optimistic immediate UI update
    truck.status = newStatus;
    if (newStatus === 'Unloading' || newStatus === 'Not Opened') {
      truck.date_arrived = dateArrived !== null ? dateArrived : (truck.date_arrived || todayIST);
      truck.date_completed = dateCompleted !== null ? dateCompleted : '';
      truck.is_incident = false;
    } else if (newStatus === 'Completed') {
      truck.date_arrived = dateArrived !== null ? dateArrived : (truck.date_arrived || todayIST);
      truck.date_completed = dateCompleted !== null ? dateCompleted : (truck.date_completed || todayIST);
      truck.is_incident = false;
    } else if (newStatus === 'Not Arrived') {
      if (incidentNote) {
        truck.is_incident = true;
      } else if (incidentNote === '') {
        truck.is_incident = false;
      }
    }
    if (incidentNote !== null && incidentNote !== undefined) {
      truck.incident_note = incidentNote;
      truck.is_incident = Boolean(incidentNote.trim());
    }
    if (permitNumber !== null && permitNumber !== undefined) {
      truck.permit_number = String(permitNumber).trim();
    }
    if (passNumber !== null && passNumber !== undefined) {
      truck.pass_number = String(passNumber).trim();
    }

    this._updatingTruckId = truck.id;
    this.render();

    const plateLabel = this.formatTruckPlate(truck.truck_number);
    const statusChanged = prevSnapshot.status !== newStatus || prevSnapshot.is_incident !== truck.is_incident;

    try {
      await AppAPI.updateTruckStatus(
        truck.sheet_name,
        truck.truck_number,
        truck.endorsement_date,
        newStatus,
        dateArrived,
        dateCompleted,
        incidentNote,
        truck.row_index,
        truck.supplier,
        permitNumber,
        passNumber
      );

      if (statusChanged && !isUndo) {
        const displayStatus = newStatus === 'Not Opened' ? 'At Gate' : (newStatus === 'Not Arrived' ? (incidentNote ? 'Incident' : 'In Transit') : newStatus);
        AppUtils.showToast(`${plateLabel} → ${displayStatus}`, 'success', {
          actionLabel: 'Undo',
          duration: 5500,
          onAction: () => {
            const latestList = (AppState.trucksData && AppState.trucksData.trucks) || [];
            const liveTruck = latestList.find(item =>
              item.truck_number === truck.truck_number &&
              item.endorsement_date === truck.endorsement_date &&
              item.sheet_name === truck.sheet_name
            ) || truck;
            this.applyStatusUpdate(
              liveTruck,
              prevSnapshot.status || 'Not Arrived',
              prevSnapshot.date_arrived || '',
              prevSnapshot.date_completed || '',
              prevSnapshot.is_incident ? (prevSnapshot.incident_note || '') : '',
              null,
              null,
              true
            );
          }
        });
      } else {
        AppUtils.showToast(isUndo ? `Reverted ${plateLabel} → ${prevSnapshot.status || newStatus}` : `Saved details for ${plateLabel}`, 'success');
      }
    } catch (err) {
      Object.assign(truck, prevSnapshot);
      AppState.trucksData = prevTrucksData;
      AppUtils.showToast(`Failed to update ${plateLabel}: ${err.message}`, 'danger');
    } finally {
      this._updatingTruckId = null;
      this.render();
    }
  },

  toggleDocEditInDrawer(truckId) {
    this._editingDocsTruckId = (this._editingDocsTruckId === truckId) ? null : truckId;
    this.openDrawerById(truckId);
  },

  async saveDocsFromDrawer(truckId) {
    const data = AppState.trucksData || { trucks: [] };
    const truck = (data.trucks || []).find(t => t.id === truckId);
    if (!truck) return;
    const pmtEl = document.getElementById('truck-drawer-permit-input');
    const passEl = document.getElementById('truck-drawer-pass-input');
    const permitVal = pmtEl ? pmtEl.value.trim() : (truck.permit_number || '');
    const passVal = passEl ? passEl.value.trim() : (truck.pass_number || '');

    this._editingDocsTruckId = null;
    window.openDrawer(false);
    await this.applyStatusUpdate(
      truck,
      truck.status || 'Not Arrived',
      truck.date_arrived || null,
      truck.date_completed || null,
      truck.is_incident ? (truck.incident_note || null) : null,
      permitVal,
      passVal,
      false
    );
  },

  openDrawerById(truckId) {
    const data = AppState.trucksData || { trucks: [] };
    const truck = (data.trucks || []).find(t => t.id === truckId);
    if (!truck) return;

    AppState.drawerItem = truck;
    AppState.drawerType = 'truck';

    const drawerTitle = document.getElementById('drawer-title');
    const drawerSub = document.getElementById('drawer-subtitle');
    const drawerBody = document.getElementById('drawer-body');
    if (!drawerBody) return;

    const formattedPlate = this.formatTruckPlate(truck.truck_number);
    if (drawerTitle) drawerTitle.textContent = formattedPlate;
    if (drawerSub) drawerSub.textContent = `${truck.supplier} • ${truck.sheet_name}`;

    const bifChips = this.renderBifurcationChips(truck.bifurcation);
    const statusBadge = this.renderStatusBadge(truck);
    const tid = AppUtils.escapeHtml(truck.id);
    const isEditingDocs = this._editingDocsTruckId === truck.id;

    const stages = [
      { key: 'Not Arrived', label: 'In Transit', tone: 'tile-transit', icon: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>` },
      { key: 'Not Opened', label: 'At Gate', tone: 'tile-gate', icon: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>` },
      { key: 'Unloading', label: 'Unloading', tone: 'tile-unloading', icon: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>` },
      { key: 'Completed', label: 'Completed', tone: 'tile-completed', icon: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>` }
    ];
    const curLower = (truck.status || 'Not Arrived').toLowerCase();

    const pmtVal = (truck.permit_number || '').trim();
    const passVal = (truck.pass_number || '').trim();

    drawerBody.innerHTML = `
      <div class="drawer-action-bar">
        <button type="button" class="action-btn" data-action="copy-truck-plate" data-val="${AppUtils.escapeHtml(truck.truck_number)}">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
          <span>Copy Plate</span>
        </button>
        <button type="button" class="action-btn" data-action="copy-truck-details" data-truck-id="${tid}">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
          <span>Copy Statement</span>
        </button>
      </div>

      <div class="truck-drawer-hero">
        <div>
          <div style="display:flex;align-items:center;gap:0.45rem;margin-bottom:4px;">
            ${this.renderBondTag(truck.category || truck.bond_type)}
            ${statusBadge}
          </div>
          <div class="truck-drawer-supplier">${AppUtils.escapeHtml(truck.supplier)}</div>
        </div>
        <div class="truck-drawer-cases num-tabular">
          ${this.formatCasesClean(truck.total_quantity)} <span class="unit">cs</span>
        </div>
      </div>

      ${truck.is_incident && truck.incident_note ? `
        <div class="truck-drawer-incident-banner">
          <div style="font-weight:700;font-size:0.74rem;text-transform:uppercase;letter-spacing:0.04em;margin-bottom:2px;">Active Incident Note</div>
          <div>${AppUtils.escapeHtml(truck.incident_note)}</div>
        </div>
      ` : ''}

      <div class="drawer-section">
        <div class="drawer-section-title">Update Status — 1 Tap</div>
        <div class="truck-status-grid-2x2">
          ${stages.map(st => {
            const isCurrent = !truck.is_incident && st.key.toLowerCase() === curLower;
            return `
              <button type="button" class="truck-status-tile ${st.tone} ${isCurrent ? 'is-current' : ''}" data-action="truck-drawer-status" data-truck-id="${tid}" data-status="${st.key}">
                <span class="tile-ico">${st.icon}</span>
                <span class="tile-lbl">${st.label}</span>
                ${isCurrent ? `<span class="tile-check" aria-label="Current status">✓</span>` : ''}
              </button>
            `;
          }).join('')}
        </div>
        <button type="button" class="truck-incident-full-btn ${truck.is_incident ? 'is-active' : ''}" data-action="truck-drawer-incident" data-truck-id="${tid}">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
          <span>${truck.is_incident ? 'Edit or Clear Incident Note' : 'Log Incident / Route Delay'}</span>
        </button>
      </div>

      <div class="drawer-divider"></div>

      <div class="drawer-section">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:0.55rem;">
          <div class="drawer-section-title" style="margin:0;">Excise Permit &amp; Pass Numbers</div>
          <button type="button" class="action-btn" style="padding:3px 9px;font-size:0.73rem;" data-action="truck-toggle-doc-edit" data-truck-id="${tid}">
            ${isEditingDocs ? 'Cancel' : (pmtVal || passVal ? 'Edit' : '+ Add Numbers')}
          </button>
        </div>

        ${isEditingDocs ? `
          <div class="truck-doc-edit-form">
            <div>
              <label for="truck-drawer-permit-input" class="truck-doc-edit-lbl">Permit Number</label>
              <input type="text" id="truck-drawer-permit-input" class="search-input" placeholder="e.g. IP/2026/..." value="${AppUtils.escapeHtml(pmtVal)}" />
            </div>
            <div>
              <label for="truck-drawer-pass-input" class="truck-doc-edit-lbl">Pass Number</label>
              <input type="text" id="truck-drawer-pass-input" class="search-input" placeholder="e.g. TP/2026/..." value="${AppUtils.escapeHtml(passVal)}" />
            </div>
            <button type="button" class="action-btn" data-action="truck-save-docs" data-truck-id="${tid}" style="background:var(--accent-amber);color:#090B10;font-weight:700;justify-content:center;border-color:transparent;min-height:40px;">
              Save Permit &amp; Pass to Sheet
            </button>
          </div>
        ` : `
          <div class="truck-docs-grid">
            <div class="truck-doc-card">
              <div class="truck-doc-card-top">
                <span class="kv-key">Permit Number</span>
                ${pmtVal ? `<button type="button" class="doc-copy-mini" data-action="copy-truck-doc" data-val="${AppUtils.escapeHtml(pmtVal)}" data-label="Permit #">Copy</button>` : ''}
              </div>
              <div class="truck-doc-card-val num-tabular ${pmtVal ? '' : 'is-empty'}">${AppUtils.escapeHtml(pmtVal || 'Not recorded')}</div>
            </div>
            <div class="truck-doc-card">
              <div class="truck-doc-card-top">
                <span class="kv-key">Pass Number</span>
                ${passVal ? `<button type="button" class="doc-copy-mini" data-action="copy-truck-doc" data-val="${AppUtils.escapeHtml(passVal)}" data-label="Pass #">Copy</button>` : ''}
              </div>
              <div class="truck-doc-card-val num-tabular ${passVal ? '' : 'is-empty'}">${AppUtils.escapeHtml(passVal || 'Not recorded')}</div>
            </div>
          </div>
        `}
      </div>

      <div class="drawer-divider"></div>

      <div class="drawer-section">
        <div class="drawer-section-title">Endorsement Manifest</div>
        <div class="detail-key-value-grid">
          <div class="kv-item"><span class="kv-key">Bond &amp; Category</span><span class="kv-val">${AppUtils.escapeHtml(truck.bond_type)} (${AppUtils.escapeHtml(truck.category)})</span></div>
          <div class="kv-item"><span class="kv-key">Total Volume</span><span class="kv-val" style="color:var(--accent-amber);">${this.formatCasesClean(truck.total_quantity)} cs</span></div>
          <div class="kv-item"><span class="kv-key">Date Endorsed</span><span class="kv-val">${AppUtils.escapeHtml(truck.endorsement_date || '—')}</span></div>
          <div class="kv-item"><span class="kv-key">Date Arrived</span><span class="kv-val">${AppUtils.escapeHtml(truck.date_arrived || 'Pending')}</span></div>
          <div class="kv-item"><span class="kv-key">Date Completed</span><span class="kv-val">${AppUtils.escapeHtml(truck.date_completed || 'Pending')}</span></div>
          <div class="kv-item"><span class="kv-key">Source Sheet</span><span class="kv-val">${AppUtils.escapeHtml(truck.sheet_name)}</span></div>
        </div>
      </div>

      <div class="drawer-divider"></div>

      <div class="drawer-section">
        <div class="drawer-section-title">Cargo &amp; Liquor Brands</div>
        <div style="background:var(--bg-elevated);border:1px solid var(--border-hairline);border-radius:var(--radius-sm);padding:0.7rem 0.85rem;font-size:0.84rem;line-height:1.45;color:var(--text-primary);">
          ${AppUtils.escapeHtml(truck.liquor_types || '—')}
        </div>
      </div>

      <div class="drawer-section">
        <div class="drawer-section-title">Bifurcation Breakdown</div>
        ${bifChips}
      </div>
    `;

    window.openDrawer(true);
  },

  async applyStatusUpdateFromDrawer(truckId, newStatus) {
    const data = AppState.trucksData || { trucks: [] };
    const truck = (data.trucks || []).find(t => t.id === truckId);
    if (!truck) return;
    this._editingDocsTruckId = null;
    window.openDrawer(false);
    await this.applyStatusUpdate(truck, newStatus);
  },

  promptIncidentFromDrawer(truckId) {
    this._editingDocsTruckId = null;
    window.openDrawer(false);
    this.openIncidentModal(truckId);
  },

  copyTruckDetails(truckId) {
    const data = AppState.trucksData || { trucks: [] };
    const truck = (data.trucks || []).find(t => t.id === truckId);
    if (!truck) return;

    let text = `🚛 *TRUCK ENDORSEMENT STATEMENT*\n`;
    text += `*Truck:* ${this.formatTruckPlate(truck.truck_number)}\n`;
    text += `*Supplier:* ${truck.supplier}\n`;
    text += `*Endorsement Date:* ${truck.endorsement_date}\n`;
    if (truck.permit_number) text += `*Permit #:* ${truck.permit_number}\n`;
    if (truck.pass_number) text += `*Pass #:* ${truck.pass_number}\n`;
    text += `*Total Cases:* ${this.formatCasesClean(truck.total_quantity)} cs\n`;
    text += `*Status:* ${truck.is_incident ? `Incident (${truck.incident_note || 'Delayed'})` : truck.status}\n`;
    if (truck.date_arrived && !truck.is_incident) text += `*Arrived:* ${truck.date_arrived}\n`;
    if (truck.date_completed) text += `*Completed:* ${truck.date_completed}\n`;
    if (truck.bifurcation) text += `*Bifurcation:* ${truck.bifurcation}\n`;
    if (truck.liquor_types) text += `*Cargo:* ${truck.liquor_types}\n`;
    text += `\n_Generated via PermTrack Enterprise Terminal_`;

    AppUtils.copyToClipboard(text, 'Endorsement statement copied');
  },

  copyFleetSummary() {
    const data = AppState.trucksData || { trucks: [] };
    const catFilter = AppState.categoryFilter || 'ALL';
    const catTrucks = this.getCategoryFilteredTrucks(data.trucks || []);

    const todayIST = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric'
    }).format(new Date()).replace(/ /g, '-');

    const unloading = catTrucks.filter(t => (t.status || '').toLowerCase() === 'unloading');
    const atGate = catTrucks.filter(t => (t.status || '').toLowerCase() === 'not opened');
    const inTransit = catTrucks.filter(t => (t.status || '').toLowerCase() === 'not arrived' && !t.is_incident);
    const incidents = catTrucks.filter(t => t.is_incident);

    const docSuffix = (t) => {
      const parts = [];
      if (t.permit_number) parts.push(`Pmt:${t.permit_number}`);
      if (t.pass_number) parts.push(`Pass:${t.pass_number}`);
      return parts.length ? ` | ${parts.join(' ')}` : '';
    };

    let text = `📋 *BORGOHAIN ENTERPRISES — YARD & FLEET BULLETIN*\n`;
    text += `📅 *Date:* ${todayIST} | *Category:* ${catFilter}\n\n`;

    text += `🚚 *UNLOADING IN BAY (${unloading.length} trucks, ${AppUtils.formatInteger(unloading.reduce((s,t)=>s+(t.total_quantity||0),0))} cs):*\n`;
    if (unloading.length === 0) {
      text += `  • None currently unloading\n`;
    } else {
      unloading.forEach(t => {
        text += `  • *${this.formatTruckPlate(t.truck_number)}* | ${t.supplier} | ${this.formatCasesClean(t.total_quantity)} cs | Arr: ${t.date_arrived || '—'}${docSuffix(t)}\n`;
      });
    }

    text += `\n🛑 *AT GATE QUEUE (${atGate.length} trucks, ${AppUtils.formatInteger(atGate.reduce((s,t)=>s+(t.total_quantity||0),0))} cs):*\n`;
    if (atGate.length === 0) {
      text += `  • Yard gate is clear\n`;
    } else {
      atGate.forEach(t => {
        text += `  • *${this.formatTruckPlate(t.truck_number)}* | ${t.supplier} | ${this.formatCasesClean(t.total_quantity)} cs | Arr: ${t.date_arrived || '—'}${docSuffix(t)}\n`;
      });
    }

    text += `\n⏳ *IN TRANSIT (${inTransit.length} trucks, ${AppUtils.formatInteger(inTransit.reduce((s,t)=>s+(t.total_quantity||0),0))} cs arriving)*\n`;
    if (inTransit.length > 0) {
      inTransit.forEach(t => {
        text += `  • *${this.formatTruckPlate(t.truck_number)}* | ${t.supplier} | ${this.formatCasesClean(t.total_quantity)} cs | Endorsed: ${t.endorsement_date || '—'}${docSuffix(t)}\n`;
      });
    }

    if (incidents.length > 0) {
      text += `\n⚠️ *INCIDENTS / DELAYED (${incidents.length} trucks, ${AppUtils.formatInteger(incidents.reduce((s,t)=>s+(t.total_quantity||0),0))} cs):*\n`;
      incidents.forEach(t => {
        text += `  • *${this.formatTruckPlate(t.truck_number)}* | ${t.supplier} | ${this.formatCasesClean(t.total_quantity)} cs | Note: ${t.incident_note || 'Delayed'}${docSuffix(t)}\n`;
      });
    }

    text += `\n_Generated via PermTrack Enterprise Fleet Terminal_`;

    AppUtils.copyToClipboard(text, 'WhatsApp Yard Fleet Bulletin copied');
  },

  exportFleetCSV() {
    const data = AppState.trucksData || { trucks: [] };
    const catTrucks = this.getCategoryFilteredTrucks(data.trucks || []);
    const exportList = this.getFilteredTrucks(catTrucks);

    if (exportList.length === 0) {
      AppUtils.showToast('No truck records in current view to export', 'info');
      return;
    }

    const headers = ['Endorsement Date', 'Truck Number', 'Permit Number', 'Pass Number', 'Supplier', 'Bond Type', 'Category', 'Total Cases', 'Date Arrived', 'Date Completed', 'Status', 'Incident Note', 'Liquor Brands', 'Target Sheet'];
    const rows = [headers.join(',')];

    exportList.forEach(t => {
      const row = [
        JSON.stringify(t.endorsement_date || ''),
        JSON.stringify(t.truck_number || ''),
        JSON.stringify(t.permit_number || ''),
        JSON.stringify(t.pass_number || ''),
        JSON.stringify(t.supplier || ''),
        JSON.stringify(t.bond_type || ''),
        JSON.stringify(t.category || ''),
        t.total_quantity || 0,
        JSON.stringify(t.date_arrived || ''),
        JSON.stringify(t.date_completed || ''),
        JSON.stringify(t.status || ''),
        JSON.stringify(t.incident_note || ''),
        JSON.stringify(t.liquor_types || ''),
        JSON.stringify(t.sheet_name || '')
      ];
      rows.push(row.join(','));
    });

    const blob = new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const todayIST = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric'
    }).format(new Date()).replace(/ /g, '_');
    a.download = `truck_fleet_endorsements_${todayIST}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    AppUtils.showToast(`Exported ${exportList.length} trucks to CSV`, 'success');
  }
};

window.WorkspaceTrucks = WorkspaceTrucks;
