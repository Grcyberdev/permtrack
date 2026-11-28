/**
 * PermTrack Enterprise — Workspace 6: Trucks & Fleet Endorsement Tracker
 * 1-Tap Inbound Logistics, Cargo Auditing, Status Updates & Google Sheets Sync
 */
const WorkspaceTrucks = {
  _debounceTimer: null,
  _updatingTruckId: null,
  _sortCol: 'priority',
  _sortDir: 'asc',
  _displayLimit: 50,
  _activeIncidentTruckId: null,

  formatTruckPlate(plate) {
    const raw = String(plate || '').trim().toUpperCase().replace(/\s+/g, '');
    // Format standard Indian vehicle registration plates e.g. AS19AC3686 -> AS 19 AC 3686
    const m = raw.match(/^([A-Z]{2})(\d{2})([A-Z]{1,3})(\d{1,4})$/);
    if (m) return `${m[1]} ${m[2]} ${m[3]} ${m[4]}`;
    return String(plate || '').trim();
  },

  formatCasesClean(qty) {
    const num = Number(qty || 0);
    if (!isFinite(num)) return '0';
    if (Math.abs(num - Math.round(num)) < 0.005) {
      return AppUtils.formatInteger(Math.round(num));
    }
    return AppUtils.formatNumber(num);
  },

  async render() {
    const container = document.getElementById('workspace-trucks-content');
    if (!container) return;

    if (!AppState.trucksData) {
      container.innerHTML = `
        <div style="text-align:center;padding:5rem;color:var(--text-muted);">
          <div class="loading-spinner" style="margin:0 auto 1rem auto;width:32px;height:32px;border:3px solid var(--border-hairline);border-top-color:var(--accent-amber);border-radius:50%;animation:spin 0.8s linear infinite;"></div>
          <div style="font-weight:600;font-size:0.95rem;">Connecting to Liqour Stock Data...</div>
          <div style="font-size:0.8rem;margin-top:4px;">Fetching live truck endorsements & active fleet statuses</div>
        </div>
      `;
      if (AppState.isLoadingTrucks) return;
      try {
        await AppAPI.fetchTruckEndorsements();
        this.render();
      } catch (err) {
        container.innerHTML = `
          <div style="text-align:center;padding:4rem;color:var(--status-danger);">
            <div style="font-size:2rem;margin-bottom:0.5rem;">⚠️</div>
            <div style="font-weight:700;font-size:1.1rem;">Failed to load truck endorsements</div>
            <div style="font-size:0.85rem;color:var(--text-muted);margin:0.5rem auto 1.5rem auto;max-width:400px;">
              ${AppUtils.escapeHtml(err.message || 'Error communicating with Google Sheets')}
            </div>
            <button class="action-btn" onclick="WorkspaceTrucks.render()" style="margin:0 auto;">
              🔄 Retry Connection
            </button>
          </div>
        `;
      }
      return;
    }

    const data = AppState.trucksData || { kpis: {}, trucks: [] };
    const rawTrucks = data.trucks || [];

    // Filter by category
    const catFilter = AppState.categoryFilter || 'ALL';
    const catTrucks = catFilter === 'ALL'
      ? rawTrucks
      : rawTrucks.filter(t => t.category === catFilter || (catFilter === 'IMFL' && t.bond_type === 'IMFL' && t.category !== 'BEER'));

    // Always compute KPIs directly from current catTrucks so optimistic updates immediately reflect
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

    // Warnings notice from Google Sheets fetch (if any)
    const warningsHTML = (data.warnings && data.warnings.length > 0) ? `
      <div class="banner-notice banner-warning" style="margin-bottom:1rem;display:flex;align-items:center;justify-content:space-between;padding:0.6rem 1rem;background:rgba(245,158,11,0.1);border:1px solid rgba(245,158,11,0.25);border-radius:var(--radius-sm);font-size:0.8rem;color:var(--accent-amber);">
        <div style="display:flex;align-items:center;gap:8px;">
          <span>⚠️</span>
          <span>Google Sheets Notice: ${data.warnings.length} row(s) had unparsed dates or non-standard formatting.</span>
        </div>
        <button class="action-btn" style="padding:2px 8px;font-size:0.75rem;" onclick="this.parentElement.remove()">Dismiss</button>
      </div>
    ` : '';

    // 1. Top Executive KPI Cards (6 Clickable Cards)
    const currentTab = AppState.truckStatusTab || 'ACTIVE';
    const kpisHTML = `
      <div class="executive-kpi-grid trucks-kpi-grid" style="margin-bottom:1.15rem;">
        <div class="kpi-surface-card truck-kpi-card truck-kpi-unloading ${currentTab === 'UNLOADING' ? 'kpi-active' : ''}" onclick="WorkspaceTrucks.setStatusTab('UNLOADING')" role="button" tabindex="0">
          <div class="kpi-header">
            <span class="kpi-title">Unloading</span>
            <span class="kpi-counter">Active Bay</span>
          </div>
          <div class="kpi-value-row">
            <span class="kpi-value truck-val-unloading">${AppUtils.formatInteger(kpis.unloading_count || 0)}</span>
            <span class="kpi-unit">trucks</span>
          </div>
          <div class="kpi-subtitle">
            <span>${AppUtils.formatInteger(kpis.unloading_cases || 0)} cases unloading</span>
          </div>
        </div>

        <div class="kpi-surface-card truck-kpi-card truck-kpi-gate ${currentTab === 'NOT OPENED' ? 'kpi-active' : ''}" onclick="WorkspaceTrucks.setStatusTab('NOT OPENED')" role="button" tabindex="0">
          <div class="kpi-header">
            <span class="kpi-title">At Gate (Not Opened)</span>
            <span class="kpi-counter">Yard Queue</span>
          </div>
          <div class="kpi-value-row">
            <span class="kpi-value truck-val-gate">${AppUtils.formatInteger(kpis.not_opened_count || 0)}</span>
            <span class="kpi-unit">trucks</span>
          </div>
          <div class="kpi-subtitle">
            <span>${AppUtils.formatInteger(kpis.not_opened_cases || 0)} cases in queue</span>
          </div>
        </div>

        <div class="kpi-surface-card truck-kpi-card truck-kpi-transit ${currentTab === 'NOT ARRIVED' ? 'kpi-active' : ''}" onclick="WorkspaceTrucks.setStatusTab('NOT ARRIVED')" role="button" tabindex="0">
          <div class="kpi-header">
            <span class="kpi-title">In Transit</span>
            <span class="kpi-counter">En Route</span>
          </div>
          <div class="kpi-value-row">
            <span class="kpi-value truck-val-transit">${AppUtils.formatInteger(kpis.in_transit_count || 0)}</span>
            <span class="kpi-unit">trucks</span>
          </div>
          <div class="kpi-subtitle">
            <span>${AppUtils.formatInteger(kpis.in_transit_cases || 0)} cases arriving</span>
          </div>
        </div>

        <div class="kpi-surface-card truck-kpi-card truck-kpi-incident ${currentTab === 'INCIDENTS' ? 'kpi-active' : ''}" onclick="WorkspaceTrucks.setStatusTab('INCIDENTS')" role="button" tabindex="0">
          <div class="kpi-header">
            <span class="kpi-title">Incidents / Lost</span>
            <span class="kpi-counter">Archived</span>
          </div>
          <div class="kpi-value-row">
            <span class="kpi-value ${(kpis.incident_count || 0) > 0 ? 'truck-val-incident' : ''}" style="${(kpis.incident_count || 0) > 0 ? '' : 'color:var(--text-muted);'}">
              ${AppUtils.formatInteger(kpis.incident_count || 0)}
            </span>
            <span class="kpi-unit">trucks</span>
          </div>
          <div class="kpi-subtitle">
            <span>${AppUtils.formatInteger(kpis.incident_cases || 0)} cases closed/lost</span>
          </div>
        </div>

        <div class="kpi-surface-card truck-kpi-card truck-kpi-completed ${currentTab === 'COMPLETED' ? 'kpi-active' : ''}" onclick="WorkspaceTrucks.setStatusTab('COMPLETED')" role="button" tabindex="0">
          <div class="kpi-header">
            <span class="kpi-title">Completed Fleet</span>
            <span class="kpi-counter">Delivered</span>
          </div>
          <div class="kpi-value-row">
            <span class="kpi-value truck-val-completed">${AppUtils.formatInteger(kpis.completed_count || 0)}</span>
            <span class="kpi-unit">trucks</span>
          </div>
          <div class="kpi-subtitle">
            <span>${AppUtils.formatInteger(kpis.completed_cases || 0)} cases received</span>
          </div>
        </div>

        <div class="kpi-surface-card truck-kpi-card ${currentTab === 'ALL' ? 'kpi-active' : ''}" onclick="WorkspaceTrucks.setStatusTab('ALL')" role="button" tabindex="0">
          <div class="kpi-header">
            <span class="kpi-title">Total Tracked</span>
            <span class="kpi-counter">${catFilter === 'ALL' ? 'IMFL, Beer & CS' : catFilter}</span>
          </div>
          <div class="kpi-value-row">
            <span class="kpi-value">${AppUtils.formatInteger(kpis.total_trucks || 0)}</span>
            <span class="kpi-unit">total</span>
          </div>
          <div class="kpi-subtitle">
            <span>Sync: ${AppUtils.escapeHtml(data.last_updated || 'Live')}</span>
          </div>
        </div>
      </div>
    `;

    // 2. Status Navigation Tabs (Active Fleet excludes closed/lost incident trucks)
    const activeTrucksCount = (kpis.unloading_count || 0) + (kpis.not_opened_count || 0) + (kpis.in_transit_count || 0);
    const tabsHTML = `
      <div class="ledger-status-tabs trucks-status-tabs" style="margin-bottom:1rem;">
        <button class="ledger-tab-btn ${currentTab === 'ACTIVE' ? 'active' : ''}" data-status="ACTIVE" onclick="WorkspaceTrucks.setStatusTab('ACTIVE')">
          Active Fleet (${activeTrucksCount})
        </button>
        <button class="ledger-tab-btn tab-tone-unloading ${currentTab === 'UNLOADING' ? 'active' : ''}" data-status="UNLOADING" onclick="WorkspaceTrucks.setStatusTab('UNLOADING')">
          Unloading (${kpis.unloading_count || 0})
        </button>
        <button class="ledger-tab-btn tab-tone-gate ${currentTab === 'NOT OPENED' ? 'active' : ''}" data-status="NOT OPENED" onclick="WorkspaceTrucks.setStatusTab('NOT OPENED')">
          At Gate (${kpis.not_opened_count || 0})
        </button>
        <button class="ledger-tab-btn ${currentTab === 'NOT ARRIVED' ? 'active' : ''}" data-status="NOT ARRIVED" onclick="WorkspaceTrucks.setStatusTab('NOT ARRIVED')">
          In Transit (${kpis.in_transit_count || 0})
        </button>
        <button class="ledger-tab-btn tab-tone-incident ${currentTab === 'INCIDENTS' ? 'active' : ''}" data-status="INCIDENTS" onclick="WorkspaceTrucks.setStatusTab('INCIDENTS')">
          ⚠️ Incidents (${kpis.incident_count || 0})
        </button>
        <button class="ledger-tab-btn ${currentTab === 'COMPLETED' ? 'active' : ''}" data-status="COMPLETED" onclick="WorkspaceTrucks.setStatusTab('COMPLETED')">
          Completed (${kpis.completed_count || 0})
        </button>
        <button class="ledger-tab-btn ${currentTab === 'ALL' ? 'active' : ''}" data-status="ALL" onclick="WorkspaceTrucks.setStatusTab('ALL')">
          All Endorsements (${kpis.total_trucks || 0})
        </button>
      </div>
    `;

    // 3. Toolbar (Search, Refresh, Copy Bulletin, Export CSV)
    const toolbarHTML = `
      <div class="table-toolbar">
        <div class="search-box-wrap ${AppState.truckSearchQuery ? 'has-value' : ''}">
          <svg class="search-icon-svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
            <circle cx="11" cy="11" r="8"></circle>
            <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
          </svg>
          <input
            type="text"
            id="trucks-search-input"
            class="search-input"
            placeholder="Search Truck #, Supplier, Cargo brand, Bifurcation..."
            value="${AppUtils.escapeHtml(AppState.truckSearchQuery || '')}"
            oninput="WorkspaceTrucks.onSearchInput(this.value)"
          />
          <button class="search-clear-btn" onclick="WorkspaceTrucks.clearSearch()" title="Clear Search">✕</button>
          <span class="search-kbd-hint">/</span>
        </div>
        <div style="display:flex;align-items:center;gap:0.75rem;">
          <span class="table-stats-badge" id="trucks-stats-badge">
            0 Trucks
          </span>
          <button class="action-btn" onclick="WorkspaceTrucks.copyFleetSummary()" title="Copy WhatsApp Yard Fleet Bulletin">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
            <span class="desktop-only-text">Copy Bulletin</span>
          </button>
          <button class="action-btn" onclick="WorkspaceTrucks.exportFleetCSV()" title="Export Filtered Trucks to CSV">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
            <span class="desktop-only-text">Export CSV</span>
          </button>
          <button class="action-btn" onclick="WorkspaceTrucks.refreshFleet()" title="Fetch Fresh Endorsements from Sheet">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
            <span class="desktop-only-text">Refresh Fleet</span>
          </button>
        </div>
      </div>
      <div id="trucks-results-container"></div>
    `;

    container.innerHTML = warningsHTML + kpisHTML + tabsHTML + toolbarHTML;
    this.attachDelegatedListeners(container);
    this.renderResults();
  },

  renderResults() {
    const resultsEl = document.getElementById('trucks-results-container');
    if (!resultsEl) return;

    const data = AppState.trucksData || { trucks: [] };
    const rawTrucks = data.trucks || [];

    const catFilter = AppState.categoryFilter || 'ALL';
    let filteredTrucks = catFilter === 'ALL'
      ? rawTrucks
      : rawTrucks.filter(t => t.category === catFilter || (catFilter === 'IMFL' && t.bond_type === 'IMFL' && t.category !== 'BEER'));

    const currentTab = AppState.truckStatusTab || 'ACTIVE';
    if (currentTab === 'ACTIVE') {
      // Operational active fleet only: exclude completed AND lost/incident trucks
      filteredTrucks = filteredTrucks.filter(t => (t.status || '').toLowerCase() !== 'completed' && !t.is_incident);
    } else if (currentTab === 'NOT ARRIVED') {
      // In Transit excludes lost/incident trucks
      filteredTrucks = filteredTrucks.filter(t => (t.status || '').toUpperCase() === 'NOT ARRIVED' && !t.is_incident);
    } else if (currentTab === 'INCIDENTS') {
      filteredTrucks = filteredTrucks.filter(t => Boolean(t.is_incident));
    } else if (currentTab !== 'ALL') {
      filteredTrucks = filteredTrucks.filter(t => (t.status || '').toUpperCase() === currentTab);
    }

    const query = (AppState.truckSearchQuery || '').trim().toLowerCase();
    if (query) {
      const compactQuery = query.replace(/\s+/g, '');
      filteredTrucks = filteredTrucks.filter(t => {
        const truckNo = (t.truck_number || '').toLowerCase();
        const truckNoCompact = truckNo.replace(/\s+/g, '');
        const sup = (t.supplier || '').toLowerCase();
        const liq = (t.liquor_types || '').toLowerCase();
        const bif = (t.bifurcation || '').toLowerCase();
        const dateEnd = (t.endorsement_date || '').toLowerCase();
        const inc = (t.incident_note || '').toLowerCase();
        return truckNo.includes(query) ||
               truckNoCompact.includes(compactQuery) ||
               sup.includes(query) ||
               liq.includes(query) ||
               bif.includes(query) ||
               dateEnd.includes(query) ||
               inc.includes(query);
      });
    }

    // Column Sorting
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

    const totalMatching = filteredTrucks.length;
    const limit = this._displayLimit || 50;
    const displayedTrucks = filteredTrucks.slice(0, limit);

    const badgeEl = document.getElementById('trucks-stats-badge');
    if (badgeEl) {
      badgeEl.innerText = `${totalMatching} ${totalMatching === 1 ? 'Truck' : 'Trucks'}`;
    }

    // 4. Content (Table for Desktop & Cards for Mobile)
    let listHTML = '';
    if (totalMatching === 0) {
      listHTML = `
        <div class="surface-panel">
          ${AppComponents.renderEmptyState('No truck endorsements match your filters', 'Try selecting another status tab or clearing your search query.', Boolean(AppState.truckSearchQuery || currentTab !== 'ALL'))}
        </div>
      `;
    } else {
      // Desktop Table
      const truckSvg = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="1" y="3" width="15" height="13"/><polygon points="16 8 20 8 23 11 23 16 16 16 16 8"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/></svg>`;
      const rowsHTML = displayedTrucks.map(t => {
        const isUpdating = this._updatingTruckId === t.id;
        const statusBadge = this.renderStatusBadge(t);
        const bondTag = this.renderBondTag(t.category || t.bond_type);
        const bifChips = this.renderBifurcationChips(t.bifurcation);
        const agingBadge = this.getTruckAging(t);
        const quickBtns = this.renderQuickActionButtons(t);
        const formattedPlate = this.formatTruckPlate(t.truck_number);
        const stLower = (t.status || 'not arrived').toLowerCase();
        const accentClass = t.is_incident
          ? 'truck-row-incident'
          : (stLower === 'unloading'
            ? 'truck-row-unloading'
            : (stLower === 'not opened'
              ? 'truck-row-gate'
              : (stLower === 'completed' ? 'truck-row-completed' : 'truck-row-transit')));

        return `
          <tr class="truck-row ${accentClass} ${isUpdating ? 'is-updating' : ''}" id="truck-row-${t.id}">
            <td class="truck-col-plate">
              <button type="button" class="truck-plate-badge truck-plate-hero" data-action="inspect-truck" data-truck-id="${AppUtils.escapeHtml(t.id)}" title="Inspect ${AppUtils.escapeHtml(t.truck_number)}">
                ${truckSvg}
                <span>${AppUtils.escapeHtml(formattedPlate)}</span>
              </button>
              <div class="truck-endorsed-sub">
                <span>Endorsed</span>
                <strong>${AppUtils.escapeHtml(t.endorsement_date || '—')}</strong>
              </div>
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
                   ${t.date_completed ? `<div class="truck-time-line"><span class="t-lbl">Comp</span><strong>${AppUtils.escapeHtml(t.date_completed)}</strong></div>` : ''}`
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
        <div style="display:flex;justify-content:center;align-items:center;gap:12px;padding:1rem;background:var(--bg-surface);border-top:1px solid var(--border-hairline);">
          <span style="font-size:0.85rem;color:var(--text-muted);">
            Showing ${displayedTrucks.length} of ${totalMatching} trucks
          </span>
          <button class="action-btn" data-action="show-more-trucks" style="padding:4px 12px;font-size:0.8rem;">
            Show More (+50)
          </button>
          <button class="action-btn" data-action="show-all-trucks" style="padding:4px 12px;font-size:0.8rem;">
            Show All (${totalMatching})
          </button>
        </div>
      ` : '';

      const desktopTableHTML = `
        <div class="table-responsive desktop-table-view trucks-table-shell">
          <table class="data-table trucks-data-table">
            <colgroup>
              <col style="width:162px;">
              <col style="width:190px;">
              <col>
              <col style="width:82px;">
              <col style="width:128px;">
              <col style="width:236px;">
            </colgroup>
            <thead>
              <tr>
                <th style="cursor:pointer;" data-action="sort-trucks" data-col="truck" title="Sort by Truck #">
                  Truck &amp; Endorsed ${this.renderSortIndicator('truck')}
                </th>
                <th style="cursor:pointer;" data-action="sort-trucks" data-col="supplier" title="Sort by Supplier">
                  Supplier &amp; Brands ${this.renderSortIndicator('supplier')}
                </th>
                <th>Cargo Breakdown</th>
                <th style="text-align:right;cursor:pointer;" data-action="sort-trucks" data-col="cases" title="Sort by Total Cases">
                  Cases ${this.renderSortIndicator('cases')}
                </th>
                <th style="cursor:pointer;" data-action="sort-trucks" data-col="endorsed" title="Sort by Endorsement Date">
                  Timeline ${this.renderSortIndicator('endorsed')}
                </th>
                <th style="cursor:pointer;" data-action="sort-trucks" data-col="status" title="Sort by Status">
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

      // Mobile Cards
      const mobileCardsHTML = `
        <div class="truck-mobile-card-list mobile-cards-view">
          ${displayedTrucks.map(t => {
            const isUpdating = this._updatingTruckId === t.id;
            const statusBadge = this.renderStatusBadge(t);
            const bondTag = this.renderBondTag(t.category || t.bond_type);
            const bifChips = this.renderBifurcationChips(t.bifurcation);
            const agingBadge = this.getTruckAging(t);
            const quickBtns = this.renderQuickActionButtons(t);
            const stLower = (t.status || 'not arrived').toLowerCase();
            const accentClass = t.is_incident
              ? 'truck-accent-incident'
              : (stLower === 'unloading'
                ? 'truck-accent-unloading'
                : (stLower === 'not opened'
                  ? 'truck-accent-gate'
                  : (stLower === 'completed' ? 'truck-accent-completed' : 'truck-accent-transit')));

            return `
              <div class="truck-mobile-card ${accentClass} ${isUpdating ? 'is-updating' : ''}" id="truck-card-${t.id}">
                <div class="truck-card-header">
                  <div class="truck-card-header-left">
                    <button type="button" class="truck-plate-badge" data-action="inspect-truck" data-truck-id="${AppUtils.escapeHtml(t.id)}">
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="1" y="3" width="15" height="13"/><polygon points="16 8 20 8 23 11 23 16 16 16 16 8"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/></svg>
                      <span>${AppUtils.escapeHtml(this.formatTruckPlate(t.truck_number))}</span>
                    </button>
                    ${bondTag}
                  </div>
                  <div class="truck-card-header-right">${statusBadge}</div>
                </div>

                <div class="truck-card-hero">
                  <div class="truck-card-supplier">${AppUtils.escapeHtml(t.supplier)}</div>
                  <div class="truck-card-volume num-tabular">
                    ${this.formatCasesClean(t.total_quantity)} <span class="truck-card-unit">cs</span>
                  </div>
                </div>

                <div class="truck-card-cargo-box">
                  ${t.liquor_types ? `<div class="truck-card-liquor">${AppUtils.escapeHtml(t.liquor_types)}</div>` : ''}
                  <div class="truck-card-bifs">${bifChips}</div>
                </div>

                <div class="truck-card-meta-row">
                  <div class="truck-card-dates">
                    <span><span class="meta-k">Endorsed</span> ${AppUtils.escapeHtml(t.endorsement_date || '—')}</span>
                    <span class="sep-dot">•</span>
                    <span><span class="meta-k">Arrived</span> ${AppUtils.escapeHtml(t.date_arrived || '—')}</span>
                  </div>
                  ${agingBadge ? `<div class="truck-card-aging">${agingBadge}</div>` : ''}
                </div>

                <div class="truck-card-footer">
                  <div class="truck-card-controls-row">
                    ${this.renderStatusSelect(t)}
                    <button type="button" class="action-btn truck-inspect-btn" data-action="inspect-truck" data-truck-id="${AppUtils.escapeHtml(t.id)}">
                      <span>Details</span>
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>
                    </button>
                  </div>
                  <div class="truck-card-quick-row">${quickBtns}</div>
                </div>
              </div>
            `;
          }).join('')}
          ${windowingControls}
        </div>
      `;

      listHTML = desktopTableHTML + mobileCardsHTML;
    }

    resultsEl.innerHTML = listHTML;
  },

  attachDelegatedListeners(container) {
    if (container._delegatedTrucksListener) return;
    container._delegatedTrucksListener = true;

    container.addEventListener('click', (e) => {
      const inspectTarget = e.target.closest('[data-action="inspect-truck"]');
      if (inspectTarget) {
        this.openDrawerById(inspectTarget.dataset.truckId);
        return;
      }

      const quickTarget = e.target.closest('[data-action="quick-status"]');
      if (quickTarget) {
        this.onQuickStatusClick(quickTarget.dataset.truckId, quickTarget.dataset.status);
        return;
      }

      const incTarget = e.target.closest('[data-action="open-incident-modal"]');
      if (incTarget) {
        this.openIncidentModal(incTarget.dataset.truckId);
        return;
      }

      const sortTarget = e.target.closest('[data-action="sort-trucks"]');
      if (sortTarget) {
        this.setSort(sortTarget.dataset.col);
        return;
      }

      const showMoreTarget = e.target.closest('[data-action="show-more-trucks"]');
      if (showMoreTarget) {
        this._displayLimit = (this._displayLimit || 50) + 50;
        this.renderResults();
        return;
      }

      const showAllTarget = e.target.closest('[data-action="show-all-trucks"]');
      if (showAllTarget) {
        this._displayLimit = 999999;
        this.renderResults();
        return;
      }
    });

    container.addEventListener('change', (e) => {
      const sel = e.target.closest('[data-action="truck-status-select"]');
      if (sel) {
        if (sel.value === '__INCIDENT__') {
          this.openIncidentModal(sel.dataset.truckId);
          sel.value = '';
        } else {
          this.onStatusSelectChange(sel.dataset.truckId, sel.value);
        }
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
    this.renderResults();
  },

  renderSortIndicator(col) {
    if (this._sortCol !== col) return '<span style="opacity:0.3;font-size:0.7rem;">↕</span>';
    return `<span style="color:var(--accent-amber);font-size:0.75rem;">${this._sortDir === 'asc' ? '▲' : '▼'}</span>`;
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
      return `<span class="truck-aging-pill aging-incident" title="${AppUtils.escapeHtml(t.incident_note || 'Incident flagged')}">⚠️ ${AppUtils.escapeHtml(t.incident_note ? (t.incident_note.slice(0, 18) + (t.incident_note.length > 18 ? '...' : '')) : 'Delayed')}</span>`;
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
          <span class="badge-dot"></span>${AppUtils.escapeHtml(t.incident_note || 'Delayed')}
        </span>
      `;
    }

    if (st === 'UNLOADING') {
      return `<span class="truck-status-badge status-badge-unloading"><span class="badge-dot"></span>Unloading</span>`;
    } else if (st === 'NOT OPENED') {
      return `<span class="truck-status-badge status-badge-not-opened"><span class="badge-dot"></span>At Gate</span>`;
    } else if (st === 'COMPLETED') {
      return `<span class="truck-status-badge status-badge-completed"><span class="badge-dot"></span>Completed</span>`;
    } else {
      return `<span class="truck-status-badge status-badge-not-arrived"><span class="badge-dot"></span>In Transit</span>`;
    }
  },

  renderBondTag(bond) {
    const b = (bond || 'IMFL').toUpperCase();
    if (b === 'BEER') {
      return `<span class="bond-tag bond-tag-beer">Beer</span>`;
    } else if (b === 'CS') {
      return `<span class="bond-tag bond-tag-cs">CS</span>`;
    }
    return `<span class="bond-tag bond-tag-imfl">IMFL</span>`;
  },

  renderBifurcationChips(bifStr) {
    if (!bifStr) return `<span style="color:var(--text-muted);font-size:0.8rem;">—</span>`;

    let entries = [];
    if (Array.isArray(bifStr)) {
      entries = bifStr
        .map(p => (typeof p === 'string' ? p.trim() : (p && p.brand ? `${p.brand}: ${p.cases}` : String(p))))
        .filter(Boolean);
    } else {
      const raw = String(bifStr).trim();
      if (raw.includes(';')) {
        entries = raw.split(';').map(s => s.trim()).filter(Boolean);
      } else if (raw.includes('(')) {
        // Single or multiple parenthesized brand blocks without semicolons
        entries = raw.split(/\)\s*,\s*/).map((s, idx, arr) => {
          const clean = s.trim();
          return (idx < arr.length - 1 && !clean.endsWith(')')) ? `${clean})` : clean;
        }).filter(Boolean);
      } else {
        entries = raw.split(',').map(s => s.trim()).filter(Boolean);
      }
    }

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
        <option value="" disabled>Update status...</option>
        <option value="Unloading" ${!isInc && curLower === 'unloading' ? 'selected' : ''}>Unloading</option>
        <option value="Not Opened" ${!isInc && curLower === 'not opened' ? 'selected' : ''}>At Gate (Not Opened)</option>
        <option value="Completed" ${!isInc && curLower === 'completed' ? 'selected' : ''}>Completed</option>
        <option value="Not Arrived" ${!isInc && curLower === 'not arrived' ? 'selected' : ''}>In Transit</option>
        <option value="__INCIDENT__" ${isInc ? 'selected' : ''}>${isInc ? 'Incident / Closed...' : 'Log Incident / Delay...'}</option>
      </select>
    `;
  },

  setStatusTab(tab) {
    AppState.truckStatusTab = tab;
    this.render();
  },

  onSearchInput(val) {
    AppState.truckSearchQuery = val;
    const inp = document.getElementById('trucks-search-input');
    if (inp) {
      const wrap = inp.closest('.search-box-wrap');
      if (wrap) wrap.classList.toggle('has-value', Boolean(val));
    }
    clearTimeout(this._debounceTimer);
    this._debounceTimer = setTimeout(() => {
      this.renderResults();
    }, 150);
  },

  clearSearch() {
    AppState.truckSearchQuery = '';
    const input = document.getElementById('trucks-search-input');
    if (input) {
      input.value = '';
      const wrap = input.closest('.search-box-wrap');
      if (wrap) wrap.classList.remove('has-value');
      input.focus();
    }
    this.renderResults();
  },

  async refreshFleet() {
    AppUtils.showToast('Connecting to Google Sheets...', 'info');
    try {
      await AppAPI.fetchTruckEndorsements(true);
      AppUtils.showToast('Fleet endorsements synchronized!', 'success');
      this.render();
    } catch (err) {
      AppUtils.showToast('Refresh failed: ' + err.message, 'error');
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

    if (titleEl) titleEl.innerText = `Incident / Delay — ${truck.truck_number}`;
    if (subEl) subEl.innerText = `${truck.supplier} • ${AppUtils.formatNumber(truck.total_quantity)} cs • ${truck.sheet_name}`;
    if (txt) {
      txt.value = truck.incident_note || '';
    }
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

  async applyStatusUpdate(truck, newStatus, dateArrived = null, dateCompleted = null, incidentNote = null) {
    const prevSnapshot = {
      status: truck.status,
      date_arrived: truck.date_arrived,
      date_completed: truck.date_completed,
      incident_note: truck.incident_note,
      is_incident: truck.is_incident
    };
    const prevTrucksData = AppState.trucksData;

    const todayIST = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric'
    }).format(new Date()).replace(/ /g, '-');

    // Optimistic immediate UI update
    truck.status = newStatus;
    if (newStatus === 'Unloading' || newStatus === 'Not Opened') {
      truck.date_arrived = dateArrived || truck.date_arrived || todayIST;
      truck.date_completed = '';
      truck.is_incident = false;
    } else if (newStatus === 'Completed') {
      truck.date_arrived = dateArrived || truck.date_arrived || todayIST;
      truck.date_completed = dateCompleted || truck.date_completed || todayIST;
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

    this._updatingTruckId = truck.id;
    this.render();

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
        truck.supplier
      );
      AppUtils.showToast(`Updated ${truck.truck_number} -> ${newStatus}`, 'success');
    } catch (err) {
      Object.assign(truck, prevSnapshot);
      AppState.trucksData = prevTrucksData;
      AppUtils.showToast(`Failed to update ${truck.truck_number}: ${err.message}`, 'error');
    } finally {
      this._updatingTruckId = null;
      this.render();
    }
  },

  openDrawerById(truckId) {
    const data = AppState.trucksData || { trucks: [] };
    const truck = (data.trucks || []).find(t => t.id === truckId);
    if (!truck) return;

    const drawerTitle = document.getElementById('drawer-title');
    const drawerSub = document.getElementById('drawer-subtitle');
    const drawerBody = document.getElementById('drawer-body');
    if (!drawerBody) return;

    if (drawerTitle) drawerTitle.textContent = `Truck ${truck.truck_number}`;
    if (drawerSub) drawerSub.textContent = `${truck.supplier} — ${truck.sheet_name}`;

    const bifChips = this.renderBifurcationChips(truck.bifurcation);
    const statusBadge = this.renderStatusBadge(truck);

    drawerBody.innerHTML = `
      <div style="padding:1.25rem;">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:1.25rem;">
          <div>
            <div style="font-family:var(--font-mono);font-size:1.4rem;font-weight:800;color:var(--text-primary);letter-spacing:0.5px;">
              ${AppUtils.escapeHtml(truck.truck_number)}
            </div>
            <div style="font-size:0.85rem;color:var(--text-muted);margin-top:2px;">
              ${AppUtils.escapeHtml(truck.supplier)}
            </div>
          </div>
          <div>${statusBadge}</div>
        </div>

        <div style="background:var(--bg-elevated);border:1px solid var(--border-hairline);border-radius:var(--radius-md);padding:1rem;margin-bottom:1.25rem;">
          <div style="font-size:0.75rem;text-transform:uppercase;color:var(--text-muted);font-weight:700;letter-spacing:0.5px;margin-bottom:0.75rem;">
            Endorsement Specifications
          </div>
          <div class="detail-key-value-grid">
            <div class="kv-item"><span class="kv-key">Bond Type</span><span class="kv-val">${AppUtils.escapeHtml(truck.bond_type)} (${AppUtils.escapeHtml(truck.category)})</span></div>
            <div class="kv-item"><span class="kv-key">Total Volume</span><span class="kv-val" style="color:var(--accent-amber);font-size:1rem;">${AppUtils.formatNumber(truck.total_quantity)} cs</span></div>
            <div class="kv-item"><span class="kv-key">Date Endorsed</span><span class="kv-val">${AppUtils.escapeHtml(truck.endorsement_date)}</span></div>
            <div class="kv-item"><span class="kv-key">Date Arrived</span><span class="kv-val">${AppUtils.escapeHtml(truck.date_arrived || 'Pending')}</span></div>
            <div class="kv-item"><span class="kv-key">Date Completed</span><span class="kv-val">${AppUtils.escapeHtml(truck.date_completed || 'Pending')}</span></div>
            <div class="kv-item"><span class="kv-key">Target Sheet</span><span class="kv-val">${AppUtils.escapeHtml(truck.sheet_name)}</span></div>
          </div>
          ${truck.is_incident && truck.incident_note ? `
            <div style="margin-top:0.75rem;padding:0.5rem 0.75rem;background:rgba(239,68,68,0.12);border:1px solid rgba(239,68,68,0.3);border-radius:var(--radius-sm);font-size:0.8rem;color:#f87171;">
              <strong>Incident Note:</strong> ${AppUtils.escapeHtml(truck.incident_note)}
            </div>
          ` : ''}
        </div>

        <div style="margin-bottom:1.25rem;">
          <div style="font-size:0.75rem;text-transform:uppercase;color:var(--text-muted);font-weight:700;letter-spacing:0.5px;margin-bottom:0.5rem;">
            Cargo & Liquor Brands
          </div>
          <div style="background:var(--bg-surface);border:1px solid var(--border-hairline);border-radius:var(--radius-sm);padding:0.75rem;font-size:0.85rem;line-height:1.5;">
            ${AppUtils.escapeHtml(truck.liquor_types || '—')}
          </div>
        </div>

        <div style="margin-bottom:1.5rem;">
          <div style="font-size:0.75rem;text-transform:uppercase;color:var(--text-muted);font-weight:700;letter-spacing:0.5px;margin-bottom:0.5rem;">
            Bifurcation Breakdown
          </div>
          ${bifChips}
        </div>

        <div style="border-top:1px solid var(--border-hairline);padding-top:1.25rem;">
          <div style="font-size:0.75rem;text-transform:uppercase;color:var(--text-muted);font-weight:700;letter-spacing:0.5px;margin-bottom:0.75rem;">
            1-Tap Quick Action
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
            <button class="action-btn" onclick="WorkspaceTrucks.applyStatusUpdateFromDrawer('${truck.id}', 'Unloading')" style="justify-content:center;border-color:#f59e0b;color:#f59e0b;">
              🚚 Set Unloading
            </button>
            <button class="action-btn" onclick="WorkspaceTrucks.applyStatusUpdateFromDrawer('${truck.id}', 'Not Opened')" style="justify-content:center;border-color:#f87171;color:#f87171;">
              🛑 Set At Gate
            </button>
            <button class="action-btn" onclick="WorkspaceTrucks.applyStatusUpdateFromDrawer('${truck.id}', 'Completed')" style="justify-content:center;border-color:#4ade80;color:#4ade80;">
              ✅ Set Completed
            </button>
            <button class="action-btn" onclick="WorkspaceTrucks.promptIncidentFromDrawer('${truck.id}')" style="justify-content:center;border-color:#ef4444;color:#ef4444;">
              ⚠️ Log Incident Note
            </button>
          </div>
        </div>

        <div style="margin-top:1.5rem;">
          <button class="action-btn" style="width:100%;justify-content:center;" onclick="WorkspaceTrucks.copyTruckDetails('${truck.id}')">
            📋 Copy Endorsement Details
          </button>
        </div>
      </div>
    `;

    window.openDrawer(true);
  },

  async applyStatusUpdateFromDrawer(truckId, newStatus) {
    const data = AppState.trucksData || { trucks: [] };
    const truck = (data.trucks || []).find(t => t.id === truckId);
    if (!truck) return;
    window.openDrawer(false);
    await this.applyStatusUpdate(truck, newStatus);
  },

  promptIncidentFromDrawer(truckId) {
    window.openDrawer(false);
    this.openIncidentModal(truckId);
  },

  copyTruckDetails(truckId) {
    const data = AppState.trucksData || { trucks: [] };
    const truck = (data.trucks || []).find(t => t.id === truckId);
    if (!truck) return;

    let text = `🚛 *TRUCK ENDORSEMENT STATEMENT*\n`;
    text += `*Truck:* ${truck.truck_number}\n`;
    text += `*Supplier:* ${truck.supplier}\n`;
    text += `*Endorsement Date:* ${truck.endorsement_date}\n`;
    text += `*Total Cases:* ${AppUtils.formatNumber(truck.total_quantity)} cs\n`;
    text += `*Status:* ${truck.status}\n`;
    if (truck.date_arrived) text += `*Arrived:* ${truck.date_arrived}\n`;
    if (truck.date_completed) text += `*Completed:* ${truck.date_completed}\n`;
    if (truck.bifurcation) text += `*Bifurcation:* ${truck.bifurcation}\n`;
    if (truck.liquor_types) text += `*Cargo:* ${truck.liquor_types}\n`;
    text += `\n_Generated via PermTrack Enterprise Terminal_`;

    AppUtils.copyToClipboard(text, 'Endorsement details copied to clipboard');
  },

  copyFleetSummary() {
    const data = AppState.trucksData || { trucks: [] };
    const rawTrucks = data.trucks || [];
    const catFilter = AppState.categoryFilter || 'ALL';
    const catTrucks = catFilter === 'ALL'
      ? rawTrucks
      : rawTrucks.filter(t => t.category === catFilter || (catFilter === 'IMFL' && t.bond_type === 'IMFL' && t.category !== 'BEER'));

    const todayIST = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric'
    }).format(new Date()).replace(/ /g, '-');

    const unloading = catTrucks.filter(t => (t.status || '').toLowerCase() === 'unloading');
    const atGate = catTrucks.filter(t => (t.status || '').toLowerCase() === 'not opened');
    const inTransit = catTrucks.filter(t => (t.status || '').toLowerCase() === 'not arrived' && !t.is_incident);
    const incidents = catTrucks.filter(t => t.is_incident);

    let text = `📋 *BORGOHAIN ENTERPRISES — YARD & FLEET BULLETIN*\n`;
    text += `📅 *Date:* ${todayIST} | *Category:* ${catFilter}\n\n`;

    text += `🚚 *UNLOADING IN BAY (${unloading.length} trucks, ${AppUtils.formatInteger(unloading.reduce((s,t)=>s+(t.total_quantity||0),0))} cs):*\n`;
    if (unloading.length === 0) {
      text += `  • None currently unloading\n`;
    } else {
      unloading.forEach(t => {
        text += `  • *${t.truck_number}* | ${t.supplier} | ${AppUtils.formatNumber(t.total_quantity)} cs | Arr: ${t.date_arrived || '—'}\n`;
      });
    }

    text += `\n🛑 *AT GATE QUEUE (${atGate.length} trucks, ${AppUtils.formatInteger(atGate.reduce((s,t)=>s+(t.total_quantity||0),0))} cs):*\n`;
    if (atGate.length === 0) {
      text += `  • Yard gate is clear\n`;
    } else {
      atGate.forEach(t => {
        text += `  • *${t.truck_number}* | ${t.supplier} | ${AppUtils.formatNumber(t.total_quantity)} cs | Arr: ${t.date_arrived || '—'}\n`;
      });
    }

    text += `\n⏳ *IN TRANSIT (${inTransit.length} trucks, ${AppUtils.formatInteger(inTransit.reduce((s,t)=>s+(t.total_quantity||0),0))} cs arriving)*\n`;
    if (inTransit.length > 0) {
      inTransit.forEach(t => {
        text += `  • *${this.formatTruckPlate(t.truck_number)}* | ${t.supplier} | ${this.formatCasesClean(t.total_quantity)} cs | Endorsed: ${t.endorsement_date || '—'}\n`;
      });
    }
    text += `\n_Generated via PermTrack Enterprise Fleet Terminal_`;

    AppUtils.copyToClipboard(text, 'WhatsApp Yard Fleet Bulletin copied to clipboard');
  },

  exportFleetCSV() {
    const data = AppState.trucksData || { trucks: [] };
    const rawTrucks = data.trucks || [];
    const catFilter = AppState.categoryFilter || 'ALL';
    const catTrucks = catFilter === 'ALL'
      ? rawTrucks
      : rawTrucks.filter(t => t.category === catFilter || (catFilter === 'IMFL' && t.bond_type === 'IMFL' && t.category !== 'BEER'));

    if (catTrucks.length === 0) {
      AppUtils.showToast('No truck records to export', 'info');
      return;
    }

    const headers = ['Endorsement Date', 'Truck Number', 'Supplier', 'Bond Type', 'Category', 'Total Cases', 'Date Arrived', 'Date Completed', 'Status', 'Incident Note', 'Liquor Brands', 'Target Sheet'];
    const rows = [headers.join(',')];

    catTrucks.forEach(t => {
      const row = [
        JSON.stringify(t.endorsement_date || ''),
        JSON.stringify(t.truck_number || ''),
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
    AppUtils.showToast(`Exported ${catTrucks.length} trucks to CSV`, 'success');
  }
};

window.WorkspaceTrucks = WorkspaceTrucks;
