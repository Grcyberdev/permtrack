/**
 * PermTrack Enterprise — Workspace 6: Trucks & Fleet Endorsement Tracker
 * 1-Tap Inbound Logistics, Cargo Auditing, Status Updates & Google Sheets Sync
 */
const WorkspaceTrucks = {
  _debounceTimer: null,
  _isSyncingSales: false,
  _updatingTruckId: null,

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

    // Compute category-scoped KPIs so KPI cards & tabs match active categoryFilter
    let kpis = data.kpis || {};
    if (catFilter !== 'ALL') {
      const u = catTrucks.filter(t => (t.status || '').toLowerCase() === 'unloading');
      const no = catTrucks.filter(t => (t.status || '').toLowerCase() === 'not opened');
      const it = catTrucks.filter(t => (t.status || '').toLowerCase() === 'not arrived' && !t.is_incident);
      const inc = catTrucks.filter(t => t.is_incident);
      const comp = catTrucks.filter(t => (t.status || '').toLowerCase() === 'completed');
      kpis = {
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
    }

    // 1. Top Executive KPI Cards (6 Cards)
    const kpisHTML = `
      <div class="executive-kpi-grid" style="margin-bottom:1.25rem;">
        <div class="kpi-surface-card" style="border-left:3px solid #f59e0b;">
          <div class="kpi-header">
            <span class="kpi-title">Unloading</span>
            <span class="kpi-counter">Active Bay</span>
          </div>
          <div class="kpi-value-row">
            <span class="kpi-value" style="color:#f59e0b;">${AppUtils.formatInteger(kpis.unloading_count || 0)}</span>
            <span class="kpi-unit">trucks</span>
          </div>
          <div class="kpi-subtitle">
            <span>${AppUtils.formatInteger(kpis.unloading_cases || 0)} cases unloading</span>
          </div>
        </div>

        <div class="kpi-surface-card" style="border-left:3px solid #f87171;">
          <div class="kpi-header">
            <span class="kpi-title">At Gate (Not Opened)</span>
            <span class="kpi-counter">Yard Queue</span>
          </div>
          <div class="kpi-value-row">
            <span class="kpi-value" style="color:#f87171;">${AppUtils.formatInteger(kpis.not_opened_count || 0)}</span>
            <span class="kpi-unit">trucks</span>
          </div>
          <div class="kpi-subtitle">
            <span>${AppUtils.formatInteger(kpis.not_opened_cases || 0)} cases in queue</span>
          </div>
        </div>

        <div class="kpi-surface-card" style="border-left:3px solid #94a3b8;">
          <div class="kpi-header">
            <span class="kpi-title">In Transit</span>
            <span class="kpi-counter">En Route</span>
          </div>
          <div class="kpi-value-row">
            <span class="kpi-value" style="color:#94a3b8;">${AppUtils.formatInteger(kpis.in_transit_count || 0)}</span>
            <span class="kpi-unit">trucks</span>
          </div>
          <div class="kpi-subtitle">
            <span>${AppUtils.formatInteger(kpis.in_transit_cases || 0)} cases arriving</span>
          </div>
        </div>

        <div class="kpi-surface-card" style="border-left:3px solid #ef4444;">
          <div class="kpi-header">
            <span class="kpi-title">Incidents / Delays</span>
            <span class="kpi-counter">Attention</span>
          </div>
          <div class="kpi-value-row">
            <span class="kpi-value" style="${(kpis.incident_count || 0) > 0 ? 'color:#ef4444;' : 'color:var(--text-muted);'}">
              ${AppUtils.formatInteger(kpis.incident_count || 0)}
            </span>
            <span class="kpi-unit">trucks</span>
          </div>
          <div class="kpi-subtitle">
            <span>${AppUtils.formatInteger(kpis.incident_cases || 0)} cases flagged</span>
          </div>
        </div>

        <div class="kpi-surface-card" style="border-left:3px solid #4ade80;">
          <div class="kpi-header">
            <span class="kpi-title">Completed Fleet</span>
            <span class="kpi-counter">Delivered</span>
          </div>
          <div class="kpi-value-row">
            <span class="kpi-value" style="color:#4ade80;">${AppUtils.formatInteger(kpis.completed_count || 0)}</span>
            <span class="kpi-unit">trucks</span>
          </div>
          <div class="kpi-subtitle">
            <span>${AppUtils.formatInteger(kpis.completed_cases || 0)} cases received</span>
          </div>
        </div>

        <div class="kpi-surface-card">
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

    // 2. Status Navigation Tabs
    const currentTab = AppState.truckStatusTab || 'ALL';
    const activeTrucksCount = (kpis.unloading_count || 0) + (kpis.not_opened_count || 0) + (kpis.in_transit_count || 0) + (kpis.incident_count || 0);
    const tabsHTML = `
      <div class="ledger-status-tabs" style="margin-bottom:1rem;">
        <button class="ledger-tab-btn ${currentTab === 'ACTIVE' ? 'active' : ''}" data-status="ACTIVE" onclick="WorkspaceTrucks.setStatusTab('ACTIVE')">
          Active Fleet (${activeTrucksCount})
        </button>
        <button class="ledger-tab-btn ${currentTab === 'UNLOADING' ? 'active' : ''}" data-status="UNLOADING" onclick="WorkspaceTrucks.setStatusTab('UNLOADING')" style="${(kpis.unloading_count || 0) > 0 ? 'border-color:#f59e0b;color:#f59e0b;' : ''}">
          Unloading (${kpis.unloading_count || 0})
        </button>
        <button class="ledger-tab-btn ${currentTab === 'NOT OPENED' ? 'active' : ''}" data-status="NOT OPENED" onclick="WorkspaceTrucks.setStatusTab('NOT OPENED')" style="${(kpis.not_opened_count || 0) > 0 ? 'border-color:#f87171;color:#f87171;' : ''}">
          At Gate (${kpis.not_opened_count || 0})
        </button>
        <button class="ledger-tab-btn ${currentTab === 'NOT ARRIVED' ? 'active' : ''}" data-status="NOT ARRIVED" onclick="WorkspaceTrucks.setStatusTab('NOT ARRIVED')">
          In Transit (${(kpis.in_transit_count || 0) + (kpis.incident_count || 0)})
        </button>
        <button class="ledger-tab-btn ${currentTab === 'COMPLETED' ? 'active' : ''}" data-status="COMPLETED" onclick="WorkspaceTrucks.setStatusTab('COMPLETED')">
          Completed (${kpis.completed_count || 0})
        </button>
        <button class="ledger-tab-btn ${currentTab === 'ALL' ? 'active' : ''}" data-status="ALL" onclick="WorkspaceTrucks.setStatusTab('ALL')">
          All Endorsements (${kpis.total_trucks || 0})
        </button>
      </div>
    `;

    // 3. Toolbar (Search, Refresh, Sync Sales Sheet)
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
          <button class="action-btn" onclick="WorkspaceTrucks.refreshFleet()" title="Fetch Fresh Endorsements from Sheet">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
            <span class="desktop-only-text">Refresh Fleet</span>
          </button>
          <button class="action-btn" onclick="WorkspaceTrucks.syncSalesSheet()" title="Sync Sales Tab in Google Sheet from PermTrack" style="border-color:var(--accent-amber);color:var(--accent-amber);">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="9" y1="21" x2="9" y2="9"/></svg>
            <span class="desktop-only-text">Sync Sales Tab</span>
          </button>
        </div>
      </div>
      <div id="trucks-results-container"></div>
    `;

    container.innerHTML = kpisHTML + tabsHTML + toolbarHTML;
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

    const currentTab = AppState.truckStatusTab || 'ALL';
    if (currentTab === 'ACTIVE') {
      filteredTrucks = filteredTrucks.filter(t => (t.status || '').toLowerCase() !== 'completed');
    } else if (currentTab !== 'ALL') {
      filteredTrucks = filteredTrucks.filter(t => (t.status || '').toUpperCase() === currentTab);
    }

    const query = (AppState.truckSearchQuery || '').trim().toLowerCase();
    if (query) {
      filteredTrucks = filteredTrucks.filter(t => {
        const truckNo = (t.truck_number || '').toLowerCase();
        const sup = (t.supplier || '').toLowerCase();
        const liq = (t.liquor_types || '').toLowerCase();
        const bif = (t.bifurcation || '').toLowerCase();
        const dateEnd = (t.endorsement_date || '').toLowerCase();
        const inc = (t.incident_note || '').toLowerCase();
        return truckNo.includes(query) ||
               sup.includes(query) ||
               liq.includes(query) ||
               bif.includes(query) ||
               dateEnd.includes(query) ||
               inc.includes(query);
      });
    }

    const badgeEl = document.getElementById('trucks-stats-badge');
    if (badgeEl) {
      badgeEl.innerText = `${filteredTrucks.length} ${filteredTrucks.length === 1 ? 'Truck' : 'Trucks'}`;
    }

    // 4. Content (Table for Desktop & Cards for Mobile)
    let listHTML = '';
    if (filteredTrucks.length === 0) {
      listHTML = `
        <div style="text-align:center;padding:4rem;color:var(--text-muted);background:var(--bg-surface);border-radius:var(--radius-md);border:1px solid var(--border-hairline);">
          <div style="font-size:2rem;margin-bottom:0.5rem;">🚚</div>
          <div style="font-weight:600;font-size:1rem;color:var(--text-primary);">No truck endorsements match your filters</div>
          <div style="font-size:0.8rem;margin-top:4px;">Try selecting another tab or clearing the search query.</div>
        </div>
      `;
    } else {
      // Desktop Table
      const rowsHTML = filteredTrucks.map(t => {
        const isUpdating = this._updatingTruckId === t.id;
        const statusBadge = this.renderStatusBadge(t);
        const bondTag = this.renderBondTag(t.category || t.bond_type);
        const bifChips = this.renderBifurcationChips(t.bifurcation);

        return `
          <tr class="truck-row ${isUpdating ? 'is-updating' : ''}" id="truck-row-${t.id}">
            <td style="white-space:nowrap;font-size:0.8rem;color:var(--text-muted);">
              ${AppUtils.escapeHtml(t.endorsement_date)}
            </td>
            <td>
              <span class="truck-plate-badge" data-action="inspect-truck" data-truck-id="${AppUtils.escapeHtml(t.id)}">
                🚛 ${AppUtils.escapeHtml(t.truck_number)}
              </span>
            </td>
            <td>
              <div style="display:flex;align-items:center;gap:6px;">
                <span style="font-weight:600;color:var(--text-primary);">${AppUtils.escapeHtml(t.supplier)}</span>
                ${bondTag}
              </div>
              <div style="font-size:0.75rem;color:var(--text-muted);margin-top:2px;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${AppUtils.escapeHtml(t.liquor_types)}">
                ${AppUtils.escapeHtml(t.liquor_types || '—')}
              </div>
            </td>
            <td>
              ${bifChips}
            </td>
            <td style="text-align:right;font-family:var(--font-mono);font-weight:700;font-size:0.9rem;">
              ${AppUtils.formatNumber(t.total_quantity)} <span style="font-size:0.75rem;color:var(--text-muted);font-weight:normal;">cs</span>
            </td>
            <td style="font-size:0.75rem;color:var(--text-muted);white-space:nowrap;">
              <div>Arr: <strong style="color:var(--text-primary);">${AppUtils.escapeHtml(t.date_arrived || '—')}</strong></div>
              <div>Comp: <strong style="color:var(--text-primary);">${AppUtils.escapeHtml(t.date_completed || '—')}</strong></div>
            </td>
            <td>
              <div style="display:flex;align-items:center;gap:6px;">
                ${statusBadge}
                ${this.renderStatusSelect(t)}
              </div>
            </td>
          </tr>
        `;
      }).join('');

      const desktopTableHTML = `
        <div class="table-responsive desktop-table-view" style="margin-top:1rem;background:var(--bg-surface);border:1px solid var(--border-hairline);border-radius:var(--radius-md);overflow-x:auto;">
          <table class="data-table">
            <thead>
              <tr>
                <th style="width:110px;">Endorsed</th>
                <th style="width:140px;">Truck Number</th>
                <th>Supplier & Cargo</th>
                <th>Bifurcation Breakdown</th>
                <th style="text-align:right;width:100px;">Cases</th>
                <th style="width:140px;">Timestamps</th>
                <th style="width:180px;">1-Tap Status</th>
              </tr>
            </thead>
            <tbody>
              ${rowsHTML}
            </tbody>
          </table>
        </div>
      `;

      // Mobile Cards
      const mobileCardsHTML = `
        <div class="truck-mobile-card-list mobile-cards-view">
          ${filteredTrucks.map(t => {
            const isUpdating = this._updatingTruckId === t.id;
            const statusBadge = this.renderStatusBadge(t);
            const bondTag = this.renderBondTag(t.category || t.bond_type);
            const bifChips = this.renderBifurcationChips(t.bifurcation);

            return `
              <div class="truck-mobile-card ${isUpdating ? 'is-updating' : ''}" id="truck-card-${t.id}">
                <div class="truck-card-header">
                  <div style="display:flex;align-items:center;gap:6px;">
                    <span class="truck-plate-badge" data-action="inspect-truck" data-truck-id="${AppUtils.escapeHtml(t.id)}">
                      🚛 ${AppUtils.escapeHtml(t.truck_number)}
                    </span>
                    ${bondTag}
                  </div>
                  <div>${statusBadge}</div>
                </div>

                <div class="truck-card-body">
                  <div style="display:flex;justify-content:space-between;align-items:baseline;">
                    <strong style="color:var(--text-primary);font-size:0.9rem;">${AppUtils.escapeHtml(t.supplier)}</strong>
                    <span style="font-family:var(--font-mono);font-weight:700;font-size:0.95rem;color:var(--accent-amber);">
                      ${AppUtils.formatNumber(t.total_quantity)} cs
                    </span>
                  </div>

                  <div style="color:var(--text-secondary);font-size:0.775rem;">
                    ${AppUtils.escapeHtml(t.liquor_types || '—')}
                  </div>

                  <div style="margin-top:2px;">
                    ${bifChips}
                  </div>

                  <div style="display:flex;justify-content:space-between;font-size:0.725rem;color:var(--text-muted);margin-top:4px;">
                    <span>Endorsed: ${AppUtils.escapeHtml(t.endorsement_date)}</span>
                    <span>Arrived: ${AppUtils.escapeHtml(t.date_arrived || '—')}</span>
                  </div>
                </div>

                <div class="truck-card-footer">
                  <button class="action-btn" style="padding:4px 8px;font-size:0.75rem;" data-action="inspect-truck" data-truck-id="${AppUtils.escapeHtml(t.id)}">
                    Inspect Details →
                  </button>
                  <div style="display:flex;align-items:center;gap:6px;">
                    <span style="font-size:0.725rem;color:var(--text-muted);">Change:</span>
                    ${this.renderStatusSelect(t)}
                  </div>
                </div>
              </div>
            `;
          }).join('')}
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
      const target = e.target.closest('[data-action="inspect-truck"]');
      if (target) {
        this.openDrawerById(target.dataset.truckId);
      }
    });

    container.addEventListener('change', (e) => {
      const sel = e.target.closest('[data-action="truck-status-select"]');
      if (sel) {
        this.onStatusSelectChange(sel.dataset.truckId, sel.value);
      }
    });
  },

  renderStatusBadge(t) {
    const st = (t.status || 'Not Arrived').toUpperCase();
    if (t.is_incident) {
      return `
        <span class="truck-status-badge status-badge-incident" title="${AppUtils.escapeHtml(t.incident_note || 'Incident')}">
          ⚠️ ${AppUtils.escapeHtml(t.incident_note || 'Delayed')}
        </span>
      `;
    }

    if (st === 'UNLOADING') {
      return `<span class="truck-status-badge status-badge-unloading">🚚 Unloading</span>`;
    } else if (st === 'NOT OPENED') {
      return `<span class="truck-status-badge status-badge-not-opened">🛑 At Gate</span>`;
    } else if (st === 'COMPLETED') {
      return `<span class="truck-status-badge status-badge-completed">✓ Completed</span>`;
    } else {
      return `<span class="truck-status-badge status-badge-not-arrived">⏳ In Transit</span>`;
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
    if (!bifStr) return `<span style="color:var(--text-muted);font-size:0.75rem;">—</span>`;
    const parts = Array.isArray(bifStr)
      ? bifStr.map(p => (typeof p === 'string' ? p : (p && p.brand ? `${p.brand}: ${p.cases}` : String(p)))).filter(Boolean)
      : String(bifStr).split(',').map(p => p.trim()).filter(Boolean);
    if (!parts.length) return `<span style="color:var(--text-muted);font-size:0.75rem;">—</span>`;

    return `
      <div class="truck-bifurcation-wrap">
        ${parts.map(p => `<span class="truck-bif-chip">${AppUtils.escapeHtml(p)}</span>`).join('')}
      </div>
    `;
  },

  renderStatusSelect(t) {
    const cur = (t.status || 'Not Arrived').trim();
    return `
      <select class="truck-status-select" data-action="truck-status-select" data-truck-id="${AppUtils.escapeHtml(t.id)}">
        <option value="" disabled selected>Update...</option>
        <option value="Unloading" ${cur.toLowerCase() === 'unloading' ? 'selected' : ''}>🚚 Unloading</option>
        <option value="Not Opened" ${cur.toLowerCase() === 'not opened' ? 'selected' : ''}>🛑 Not Opened (At Gate)</option>
        <option value="Completed" ${cur.toLowerCase() === 'completed' ? 'selected' : ''}>✅ Completed</option>
        <option value="Not Arrived" ${cur.toLowerCase() === 'not arrived' && !t.is_incident ? 'selected' : ''}>⏳ In Transit</option>
        <option value="__INCIDENT__">⚠️ Log Incident Note...</option>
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

  async syncSalesSheet() {
    if (this._isSyncingSales) return;
    const confirmSync = confirm(
      "Sync 'Sales' tab in Google Sheet directly from verified excise records?\n\nThis will push operating dispatches, backfill missing dates, and ensure monthly =SUM() formulas stay 100% accurate."
    );
    if (!confirmSync) return;

    this._isSyncingSales = true;
    AppUtils.showToast('Synchronizing Sales tab with verified excise records...', 'info');
    try {
      const res = await AppAPI.syncSalesSheet();
      const cellsCount = res.total_cells_updated ?? res.cells_updated ?? 0;
      AppUtils.showToast(`Sales tab synced successfully! (${cellsCount} cells updated)`, 'success');
    } catch (err) {
      AppUtils.showToast('Sales sync failed: ' + err.message, 'error');
    } finally {
      this._isSyncingSales = false;
    }
  },

  async onStatusSelectChange(truckId, newStatus) {
    const data = AppState.trucksData || { trucks: [] };
    const truck = (data.trucks || []).find(t => t.id === truckId);
    if (!truck) return;

    if (newStatus === '__INCIDENT__') {
      const currentNote = truck.incident_note || '';
      const note = prompt('Enter Incident / Delay Note (e.g. Stuck at Border, Accident, Driver Sick):', currentNote);
      if (note === null) {
        this.render();
        return;
      }
      await this.applyStatusUpdate(truck, 'Not Arrived', null, null, note.trim());
    } else {
      await this.applyStatusUpdate(truck, newStatus);
    }
  },

  async applyStatusUpdate(truck, newStatus, dateArrived = null, dateCompleted = null, incidentNote = null) {
    const prevSnapshot = {
      status: truck.status,
      date_arrived: truck.date_arrived,
      date_completed: truck.date_completed,
      incident_note: truck.incident_note
    };
    const prevTrucksData = AppState.trucksData;

    const todayIST = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric'
    }).format(new Date()).replace(/ /g, '-');

    // Optimistic immediate UI update
    truck.status = newStatus;
    if (newStatus === 'Unloading' || newStatus === 'Not Opened') {
      truck.date_arrived = dateArrived || truck.date_arrived || todayIST;
    } else if (newStatus === 'Completed') {
      truck.date_arrived = dateArrived || truck.date_arrived || todayIST;
      truck.date_completed = dateCompleted || truck.date_completed || todayIST;
    }
    if (incidentNote !== null && incidentNote !== undefined) {
      truck.incident_note = incidentNote;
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
        incidentNote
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

  async promptIncidentFromDrawer(truckId) {
    const data = AppState.trucksData || { trucks: [] };
    const truck = (data.trucks || []).find(t => t.id === truckId);
    if (!truck) return;
    const currentNote = truck.incident_note || '';
    const note = prompt('Enter Incident / Delay Note:', currentNote);
    if (note === null) return;
    window.openDrawer(false);
    await this.applyStatusUpdate(truck, 'Not Arrived', null, null, note.trim());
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
  }
};

window.WorkspaceTrucks = WorkspaceTrucks;
