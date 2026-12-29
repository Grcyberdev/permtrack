/**
 * PermTrack Enterprise — Workspace 5: Godown Reconciliation
 * 100% Focused on Physical vs. Portal Case Audit
 * Minimal, Calm, Executive Precision with Responsive Mobile Cards
 */
const WorkspaceGodown = {
  render() {
    const container = document.getElementById('workspace-godown-content');
    if (!container) return;

    const data = AppState.movementData;
    if (!data) {
      container.innerHTML = (typeof AppComponents !== 'undefined' && AppComponents.renderSkeleton)
        ? AppComponents.renderSkeleton('table')
        : `<div style="text-align:center;padding:5rem;color:var(--text-muted);">Loading Godown Audit...</div>`;
      return;
    }

    // Fix 31: When in Day mode, notify user that month is shown
    const dayModeNotice = AppState._godownMonthSwitchedFromDay ? `
      <div style="display:flex;align-items:center;justify-content:space-between;padding:0.6rem 1rem;background:rgba(229,169,60,0.1);border:1px solid rgba(229,169,60,0.25);border-radius:var(--radius-sm);margin-bottom:1rem;font-size:0.8rem;color:var(--accent-amber);">
        <span>Showing full month of <strong>${AppUtils.formatDateKeyToDisplay(AppState._godownMonthSwitchedFromDay)}</strong> for audit reconciliation</span>
        <button onclick="delete AppState._godownMonthSwitchedFromDay;WorkspaceGodown.render();" style="background:none;border:none;color:currentColor;cursor:pointer;font-weight:700;">✕</button>
      </div>
    ` : '';

    const noteIconSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>`;
    const infoIconSvg = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="flex-shrink:0;" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>`;

    // Category notice when active categoryFilter is not ALL
    const catNotice = AppState.categoryFilter !== 'ALL' ? `
      <div class="godown-category-notice" style="display:flex;align-items:center;gap:8px;padding:0.6rem 0.9rem;background:rgba(59,130,246,0.1);border:1px solid rgba(59,130,246,0.25);border-radius:var(--radius-sm);margin-bottom:0.85rem;font-size:0.8rem;color:#60a5fa;">
        ${infoIconSvg}
        <span>Category filter <strong>${AppState.categoryFilter}</strong> active: Portal breakdown shows ${AppState.categoryFilter} column volume, while Physical Godown is recorded as the total gate count across all categories.</span>
      </div>
    ` : '';

    const series = data.daily_series || [];
    const displayedSeries = AppState.godownVarianceOnly
      ? series.filter(d => (d.godown_cases !== null && d.godown_cases !== undefined)
          ? Math.abs(d.difference || 0) >= 0.01
          : !d.is_closed
        )
      : series;

    const totalPortalCases = series.reduce((acc, d) => acc + (d.cases || 0), 0);
    const hasAnyPhysical = series.some(d => d.godown_cases !== null && d.godown_cases !== undefined);
    const totalPhysicalCases = series.reduce((acc, d) => acc + (d.godown_cases !== null && d.godown_cases !== undefined ? Number(d.godown_cases) : 0), 0);
    const netVariance = hasAnyPhysical ? (totalPhysicalCases - totalPortalCases) : 0;

    // Fix 16: Audit Progress = days with physical entry / operating days; matched as separate sub-number
    const operatingDays = series.filter(d => !d.is_closed).length;
    const daysWithEntry = series.filter(d => d.godown_cases !== null && d.godown_cases !== undefined && !d.is_closed).length;
    const matchedDays = series.filter(d => d.difference !== null && Math.abs(d.difference) < 0.01 && !d.is_closed).length;

    // 1. Top Summary Cards (4 Cards)
    const summaryCardsHTML = `
      ${dayModeNotice}
      ${catNotice}
      <div class="executive-kpi-grid" id="godown-kpi-grid" style="margin-bottom:1.25rem;">
        <div class="kpi-surface-card">
          <div class="kpi-header">
            <span class="kpi-title">Portal Dispatched</span>
            <span class="kpi-counter">Excise Stamped</span>
          </div>
          <div class="kpi-value-row">
            <span class="kpi-value">${AppUtils.formatNumber(totalPortalCases)}</span>
            <span class="kpi-unit">cs</span>
          </div>
          <div class="kpi-subtitle">
            <span>Official Assam Excise volume</span>
          </div>
        </div>

        <div class="kpi-surface-card">
          <div class="kpi-header">
            <span class="kpi-title">Physical Godown</span>
            <span class="kpi-counter">Warehouse Ledger</span>
          </div>
          <div class="kpi-value-row">
            <span class="kpi-value" id="kpi-godown-physical-val">${hasAnyPhysical ? AppUtils.formatNumber(totalPhysicalCases) : '—'}</span>
            <span class="kpi-unit">cs</span>
          </div>
          <div class="kpi-subtitle">
            <span>Physical count out of gate</span>
          </div>
        </div>

        <div class="kpi-surface-card">
          <div class="kpi-header">
            <span class="kpi-title">Net Variance</span>
            <span class="kpi-counter">Physical - Portal</span>
          </div>
          <div class="kpi-value-row">
            <span class="kpi-value" id="kpi-godown-variance-val" style="${hasAnyPhysical ? (Math.abs(netVariance) < 0.01 ? 'color:var(--status-success);' : (netVariance > 0 ? 'color:var(--accent-amber);' : 'color:var(--status-danger);')) : ''}">
              ${hasAnyPhysical ? (netVariance > 0 ? '+' : '') + AppUtils.formatNumber(netVariance) : '—'}
            </span>
            <span class="kpi-unit">cs</span>
          </div>
          <div class="kpi-subtitle" id="kpi-godown-variance-sub">
            ${hasAnyPhysical ? (
              Math.abs(netVariance) < 0.01 ? '<span style="color:var(--status-success);">100% Balanced</span>' :
              (netVariance > 0 ? `<span style="color:var(--accent-amber);">Surplus (${AppUtils.formatNumber(netVariance)} cs)</span>` :
              `<span style="color:var(--status-danger);">Deficit (${AppUtils.formatNumber(netVariance)} cs)</span>`)
            ) : '<span style="color:var(--text-muted);">No physical entries</span>'}
          </div>
        </div>

        <div class="kpi-surface-card">
          <div class="kpi-header">
            <span class="kpi-title">Audit Progress</span>
            <span class="kpi-counter">${operatingDays} Operating Days</span>
          </div>
          <div class="kpi-value-row">
            <span class="kpi-value" id="kpi-godown-progress-val">${daysWithEntry} / ${operatingDays}</span>
            <span class="kpi-unit">days</span>
          </div>
          <div class="kpi-subtitle" id="kpi-godown-progress-sub">
            <span>${matchedDays} matched (|var| &lt; 0.01)</span>
          </div>
        </div>
      </div>
    `;

    // 2. Toolbar & Action Row
    const toolbarHTML = `
      <div class="table-toolbar">
        <div>
          <div class="card-title" style="font-size:0.95rem;font-weight:700;">Physical vs Portal Case Reconciliation</div>
          <div class="card-subtitle" style="font-size:0.75rem;color:var(--text-muted);">Enter daily physical gate count. Press Enter to save and advance to next row.</div>
        </div>
        <div style="display:flex;align-items:center;gap:0.75rem;flex-wrap:wrap;">
          <label class="action-btn" style="cursor:pointer;user-select:none;display:inline-flex;align-items:center;gap:6px;font-size:0.75rem;">
            <input type="checkbox" id="godown-variance-only-toggle" ${AppState.godownVarianceOnly ? 'checked' : ''} onchange="WorkspaceGodown.toggleVarianceOnly(this.checked)" style="accent-color:var(--accent-amber);" />
            <span>Variance / Unmatched Only</span>
          </label>
          <button class="action-btn" id="match-all-portal-btn" onclick="WorkspaceGodown.matchAllPortal()">
            Match All to Portal
          </button>
        </div>
      </div>
    `;

    // Helper for rendering variance badge
    const renderVarianceBadge = (diff) => {
      if (diff === null || diff === undefined) {
        return `<span style="color:var(--text-muted);">—</span>`;
      }
      if (Math.abs(diff) < 0.01) {
        return `<span class="variance-badge variance-zero">Balanced</span>`;
      }
      if (diff > 0) {
        return `<span class="variance-badge variance-surplus">+${AppUtils.formatNumber(diff)} cs</span>`;
      }
      return `<span class="variance-badge variance-deficit">${AppUtils.formatNumber(diff)} cs</span>`;
    };

    // 3. Mobile Cards View (< 768px)
    const mobileCardsHTML = `
      <div class="mobile-cards-view">
        ${displayedSeries.length === 0 ? AppComponents.renderEmptyState('No calendar days match your filter', 'Try selecting a different period or clearing the filter.', false) : displayedSeries.map((d, idx) => {
          const varBadge = renderVarianceBadge(d.difference);
          const initVal = (d.godown_cases !== null && d.godown_cases !== undefined) ? String(d.godown_cases) : '';
          const metaStr = (d.updated_by || d.updated_at)
            ? `<div class="godown-updated-meta" id="godown-mobile-meta-${d.date_key}">Updated by ${AppUtils.escapeHtml(d.updated_by || 'User')}${d.updated_at ? ' • ' + AppUtils.escapeHtml(d.updated_at) : ''}</div>`
            : `<div class="godown-updated-meta" id="godown-mobile-meta-${d.date_key}" style="display:none;"></div>`;

          return `
            <div class="mobile-entity-card">
              <div class="mobile-card-header">
                <div>
                  <div class="mobile-card-title">${AppUtils.escapeHtml(d.date_str)}</div>
                  ${metaStr}
                  <div class="mobile-card-meta" style="margin-top:2px;">
                    <span style="color:var(--text-secondary);">${AppUtils.escapeHtml(d.day)}</span>
                    <span class="pack-pill">${d.is_closed ? 'Closed' : 'Operating'}</span>
                  </div>
                </div>
                <div class="mobile-card-stat">
                  <div class="mobile-stat-primary">${AppUtils.formatNumber(d.cases)} cs</div>
                  <div class="mobile-stat-secondary">Portal Total</div>
                </div>
              </div>

              <!-- Category Volumes -->
              <div class="mobile-card-metrics-grid" style="margin:0.5rem 0;">
                <div>
                  <span class="m-metric-label">Beer</span>
                  <span class="m-metric-val" style="color:var(--brand-beer);">${AppUtils.formatNumber(d.beer_cases, 0)} cs</span>
                </div>
                <div>
                  <span class="m-metric-label">IMFL</span>
                  <span class="m-metric-val" style="color:var(--brand-imfl);">${AppUtils.formatNumber(d.imfl_cases, 0)} cs</span>
                </div>
                <div>
                  <span class="m-metric-label">CS</span>
                  <span class="m-metric-val" style="color:var(--brand-cs);">${AppUtils.formatNumber(d.cs_cases, 0)} cs</span>
                </div>
              </div>

              <!-- Physical Godown Input & Match Row (Clean 2-Row Mobile Tray) -->
              <div class="godown-mobile-entry-tray">
                <div class="godown-mobile-entry-top">
                  <label class="godown-mobile-input-wrap" for="godown-mobile-input-${d.date_key}">
                    <span class="godown-mobile-input-lbl">Physical</span>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      id="godown-mobile-input-${d.date_key}"
                      data-date-key="${d.date_key}"
                      data-last-saved="${initVal}"
                      class="godown-input-cell"
                      value="${initVal}"
                      placeholder="0.00"
                      onkeydown="WorkspaceGodown.handleInputKeydown(event, '${d.date_key}', ${idx}, true)"
                      onblur="WorkspaceGodown.saveInput('${d.date_key}', this, true)"
                    />
                  </label>
                  <div id="godown-mobile-variance-${d.date_key}" class="godown-mobile-var-slot">
                    ${varBadge}
                  </div>
                </div>
                <div class="godown-mobile-entry-actions">
                  <button type="button" class="action-btn godown-mob-act-btn" onclick="WorkspaceGodown.matchSingleDay('${d.date_key}', ${d.cases})" title="Match to Portal Dispatched">
                    Match Portal
                  </button>
                  <button type="button" class="action-btn godown-mob-act-btn" onclick="WorkspaceGodown.openNoteModal('${d.date_key}')" title="Audit Note" aria-label="Audit Note">
                    ${noteIconSvg}<span>Note</span>
                  </button>
                  <button type="button" class="action-btn godown-mob-act-btn godown-mob-clear" onclick="WorkspaceGodown.clearDay('${d.date_key}')" title="Clear Physical Count" aria-label="Clear Physical Count">
                    Clear
                  </button>
                </div>
              </div>
              <div id="godown-mobile-note-${d.date_key}" style="margin-top:6px;">
                ${d.note ? `<span class="godown-note-badge" onclick="WorkspaceGodown.openNoteModal('${d.date_key}')" title="${AppUtils.escapeHtml(d.note)}">${noteIconSvg}<span>${AppUtils.escapeHtml(d.note)}</span></span>` : ''}
              </div>
            </div>
          `;
        }).join('')}
      </div>
    `;

    // 4. Desktop Data Table View (>= 768px)
    const tableHTML = `
      <div class="data-table-container desktop-table-view">
        <div class="data-table-wrapper">
          <table class="data-table">
            <thead>
              <tr>
                <th class="col-sticky">Date</th>
                <th>Day</th>
                <th>Status</th>
                <th style="text-align:right;">Beer Cases</th>
                <th style="text-align:right;">IMFL Cases</th>
                <th style="text-align:right;">CS Cases</th>
                <th style="text-align:right;">Portal Dispatched (cs)</th>
                <th style="text-align:right;width:140px;">Physical Godown (cs)</th>
                <th style="text-align:right;">Net Variance</th>
                <th style="text-align:center;width:125px;">Action</th>
              </tr>
            </thead>
            <tbody>
              ${displayedSeries.length === 0 ? `
                <tr><td colspan="10" style="padding:0;">${AppComponents.renderEmptyState('No calendar days match your filter', 'Try selecting a different period or clearing the filter.', false)}</td></tr>
              ` : displayedSeries.map((d, idx) => {
                const varBadge = renderVarianceBadge(d.difference);
                const initVal = (d.godown_cases !== null && d.godown_cases !== undefined) ? String(d.godown_cases) : '';
                const metaStr = (d.updated_by || d.updated_at)
                  ? `<div class="godown-updated-meta" id="godown-meta-${d.date_key}">Updated by ${AppUtils.escapeHtml(d.updated_by || 'User')}${d.updated_at ? ' • ' + AppUtils.escapeHtml(d.updated_at) : ''}</div>`
                  : `<div class="godown-updated-meta" id="godown-meta-${d.date_key}" style="display:none;"></div>`;

                return `
                  <tr id="godown-row-${d.date_key}">
                    <td class="num-tabular col-sticky">
                      <div style="font-weight:700;">${AppUtils.escapeHtml(d.date_str)}</div>
                      ${metaStr}
                      <div id="godown-note-${d.date_key}">
                        ${d.note ? `<span class="godown-note-badge" onclick="WorkspaceGodown.openNoteModal('${d.date_key}')" title="${AppUtils.escapeHtml(d.note)}">${noteIconSvg}<span>${AppUtils.escapeHtml(d.note)}</span></span>` : ''}
                      </div>
                    </td>
                    <td style="color:var(--text-secondary);">${AppUtils.escapeHtml(d.day)}</td>
                    <td>
                      ${d.is_closed
                        ? `<span class="party-cadence-badge cadence-dormant">Closed</span>`
                        : `<span class="party-cadence-badge cadence-regular">Operating</span>`}
                    </td>
                    <td class="cell-num" style="text-align:right;color:var(--brand-beer);">${AppUtils.formatNumber(d.beer_cases, 0)}</td>
                    <td class="cell-num" style="text-align:right;color:var(--brand-imfl);">${AppUtils.formatNumber(d.imfl_cases, 0)}</td>
                    <td class="cell-num" style="text-align:right;color:var(--brand-cs);">${AppUtils.formatNumber(d.cs_cases, 0)}</td>
                    <td class="cell-num" style="text-align:right;font-weight:700;font-size:0.95rem;">
                      ${AppUtils.formatNumber(d.cases)}
                    </td>
                    <td style="text-align:right;">
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        id="godown-input-${d.date_key}"
                        data-date-key="${d.date_key}"
                        data-index="${idx}"
                        data-last-saved="${initVal}"
                        class="godown-input-cell"
                        value="${initVal}"
                        placeholder="0.00"
                        onkeydown="WorkspaceGodown.handleInputKeydown(event, '${d.date_key}', ${idx}, false)"
                        onblur="WorkspaceGodown.saveInput('${d.date_key}', this, false)"
                      />
                    </td>
                    <td style="text-align:right;" id="godown-variance-${d.date_key}">${varBadge}</td>
                    <td style="text-align:center;">
                      <div style="display:flex;align-items:center;justify-content:center;gap:4px;">
                        <button class="action-btn" style="padding:3px 7px;font-size:0.75rem;" onclick="WorkspaceGodown.matchSingleDay('${d.date_key}', ${d.cases})" title="Match to Portal Dispatched">
                          Match
                        </button>
                        <button type="button" class="action-btn" style="padding:3px 7px;font-size:0.75rem;" onclick="WorkspaceGodown.openNoteModal('${d.date_key}')" title="Audit Note" aria-label="Audit Note">
                          ${noteIconSvg}
                        </button>
                        <button class="action-btn" style="padding:3px 6px;font-size:0.75rem;" onclick="WorkspaceGodown.clearDay('${d.date_key}')" title="Clear Physical Count">
                          ✕
                        </button>
                      </div>
                    </td>
                  </tr>
                `;
              }).join('')}
            </tbody>
            <tfoot>
              <tr style="background:var(--bg-elevated);font-weight:700;border-top:1px solid var(--border-strong);">
                <td colspan="6" style="text-align:right;text-transform:uppercase;font-size:0.75rem;color:var(--text-muted);">Totals (${AppState.godownVarianceOnly ? `Showing ${displayedSeries.length} of ${series.length} Days` : `All ${series.length} Days`}):</td>
                <td class="cell-num" style="text-align:right;">${AppUtils.formatNumber(totalPortalCases)}</td>
                <td class="cell-num" style="text-align:right;" id="godown-foot-physical">${hasAnyPhysical ? AppUtils.formatNumber(totalPhysicalCases) : '—'}</td>
                <td class="cell-num" style="text-align:right;${hasAnyPhysical ? (Math.abs(netVariance) < 0.01 ? 'color:var(--status-success);' : (netVariance > 0 ? 'color:var(--accent-amber);' : 'color:var(--status-danger);')) : ''}" id="godown-foot-variance">
                  ${hasAnyPhysical ? (netVariance > 0 ? '+' : '') + AppUtils.formatNumber(netVariance) : '—'}
                </td>
                <td></td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    `;

    container.innerHTML = summaryCardsHTML + toolbarHTML + mobileCardsHTML + tableHTML;
  },

  // Fix 15: Enter flow awaits save, updates cells in place, then advances focus
  async handleInputKeydown(e, dateKey, idx, isMobile = false) {
    if (e.key === 'Enter') {
      e.preventDefault();
      const input = e.target;
      await this.saveInput(dateKey, input, isMobile);

      // Advance focus to next input
      const nextIdx = idx + 1;
      const selector = isMobile
        ? `#workspace-godown-content .mobile-cards-view .godown-input-cell`
        : `input[data-index="${nextIdx}"]`;
      const nextInput = isMobile
        ? document.querySelectorAll('#workspace-godown-content .mobile-cards-view .godown-input-cell')[nextIdx]
        : document.querySelector(selector);

      if (nextInput) {
        nextInput.focus();
        nextInput.select();
      }
    }
  },

  // Fix 1 & 14 & 15: Save with changed-value guard and in-place row cell updates
  async saveInput(dateKey, inputEl = null, isMobile = false) {
    const input = inputEl || document.getElementById(isMobile ? `godown-mobile-input-${dateKey}` : `godown-input-${dateKey}`);
    if (!input) return;

    const val = input.value.trim();
    const casesVal = val === '' ? null : parseFloat(val);
    if (val !== '' && isNaN(casesVal)) {
      AppUtils.showToast('Please enter a valid number', 'warning');
      return;
    }
    if (casesVal !== null && casesVal < 0) {
      AppUtils.showToast('Physical count cannot be negative', 'warning');
      input.value = input.dataset.lastSaved || '';
      return;
    }
    const currentValStr = casesVal !== null ? String(casesVal) : '';

    // Prevent double POST on enter + blur if unchanged (numeric comparison)
    const lastSavedNum = (input.dataset.lastSaved !== undefined && input.dataset.lastSaved !== '') ? Number(input.dataset.lastSaved) : null;
    if (lastSavedNum !== null && casesVal !== null && Math.abs(lastSavedNum - casesVal) < 0.0001) {
      return;
    }
    if (lastSavedNum === null && casesVal === null) {
      return;
    }

    // In-flight guard to prevent duplicate concurrent POSTs between Enter and blur
    this._savingKeys = this._savingKeys || new Set();
    if (this._savingKeys.has(dateKey)) return;
    this._savingKeys.add(dateKey);

    try {
      // Fix 1: Call AppAPI.saveGodownEntry
      const row = (AppState.movementData && AppState.movementData.daily_series)
        ? AppState.movementData.daily_series.find(d => d.date_key === dateKey)
        : null;
      const existingNote = row ? (row.note || '') : '';
      const res = await AppAPI.saveGodownEntry(dateKey, casesVal, existingNote);
      input.dataset.lastSaved = currentValStr;

      // Sync the twin input (desktop vs mobile)
      const otherInput = document.getElementById(isMobile ? `godown-input-${dateKey}` : `godown-mobile-input-${dateKey}`);
      if (otherInput) {
        otherInput.value = currentValStr;
        otherInput.dataset.lastSaved = currentValStr;
      }

      AppUtils.showToast(`Saved godown count for ${AppUtils.formatDateKeyToDisplay(dateKey)}`, 'success');

      // Update local movementData state
      const data = AppState.movementData;
      if (data && data.daily_series) {
        if (row) {
          row.godown_cases = casesVal;
          row.difference = casesVal !== null ? (casesVal - (row.cases || 0)) : null;
          if (casesVal === null) {
            row.updated_by = null;
            row.updated_at = null;
          } else {
            row.updated_by = (res && res.entry && res.entry.updated_by) || (AppState.user && (AppState.user.name || AppState.user.username)) || 'User';
            row.updated_at = (res && res.entry && res.entry.updated_at) || new Date().toLocaleString();
          }

          // Update variance badge & metadata in place (no full re-render)
          this.updateRowVarianceInPlace(dateKey, row);
        }
      }

      // Fix 14: recompute summary and update KPI cards in place
      this.updateSummaryFromDailySeries();
      this.updateTopCardsInPlace();
    } catch (e) {
      AppUtils.showToast('Failed to save godown count: ' + e.message, 'danger');
      input.value = input.dataset.lastSaved || '';
      input.classList.add('input-error');
      setTimeout(() => input.classList.remove('input-error'), 1800);
    } finally {
      this._savingKeys.delete(dateKey);
    }
  },

  updateRowVarianceInPlace(dateKey, row) {
    const renderBadge = (diff) => {
      if (diff === null || diff === undefined) {
        return `<span style="color:var(--text-muted);">—</span>`;
      }
      if (Math.abs(diff) < 0.01) {
        return `<span class="variance-badge variance-zero">Balanced</span>`;
      }
      if (diff > 0) {
        return `<span class="variance-badge variance-surplus">+${AppUtils.formatNumber(diff)} cs</span>`;
      }
      return `<span class="variance-badge variance-deficit">${AppUtils.formatNumber(diff)} cs</span>`;
    };

    const dEl = document.getElementById(`godown-variance-${dateKey}`);
    if (dEl) dEl.innerHTML = renderBadge(row.difference);

    const mEl = document.getElementById(`godown-mobile-variance-${dateKey}`);
    if (mEl) mEl.innerHTML = renderBadge(row.difference);

    const metaStr = (row.updated_by || row.updated_at)
      ? `Updated by ${row.updated_by || 'User'}${row.updated_at ? ' • ' + row.updated_at : ''}`
      : '';

    const dMeta = document.getElementById(`godown-meta-${dateKey}`);
    if (dMeta) {
      dMeta.innerText = metaStr;
      dMeta.style.display = metaStr ? 'block' : 'none';
    }

    const mMeta = document.getElementById(`godown-mobile-meta-${dateKey}`);
    if (mMeta) {
      mMeta.innerText = metaStr;
      mMeta.style.display = metaStr ? 'block' : 'none';
    }

    const noteIconSvg = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>`;
    const noteBadgeHTML = row.note
      ? `<span class="godown-note-badge" onclick="WorkspaceGodown.openNoteModal('${dateKey}')" title="${AppUtils.escapeHtml(row.note)}">${noteIconSvg}<span>${AppUtils.escapeHtml(row.note)}</span></span>`
      : '';

    const dNote = document.getElementById(`godown-note-${dateKey}`);
    if (dNote) dNote.innerHTML = noteBadgeHTML;

    const mNote = document.getElementById(`godown-mobile-note-${dateKey}`);
    if (mNote) mNote.innerHTML = noteBadgeHTML;
  },

  updateSummaryFromDailySeries() {
    const data = AppState.movementData;
    if (!data || !data.daily_series || !data.summary) return;

    const series = data.daily_series;
    const totalPortalCases = series.reduce((acc, d) => acc + (d.cases || 0), 0);
    const hasAnyPhysical = series.some(d => d.godown_cases !== null && d.godown_cases !== undefined);
    const totalPhysicalCases = series.reduce((acc, d) => acc + (d.godown_cases !== null && d.godown_cases !== undefined ? Number(d.godown_cases) : 0), 0);

    data.summary.godown_cases = hasAnyPhysical ? roundTo2(totalPhysicalCases) : null;
    data.summary.difference = hasAnyPhysical ? roundTo2(totalPhysicalCases - totalPortalCases) : null;

    function roundTo2(n) {
      return Math.round(n * 100) / 100;
    }
  },

  updateTopCardsInPlace() {
    const data = AppState.movementData;
    if (!data || !data.daily_series) return;

    const series = data.daily_series;
    const totalPortalCases = series.reduce((acc, d) => acc + (d.cases || 0), 0);
    const hasAnyPhysical = series.some(d => d.godown_cases !== null && d.godown_cases !== undefined);
    const totalPhysicalCases = series.reduce((acc, d) => acc + (d.godown_cases !== null && d.godown_cases !== undefined ? Number(d.godown_cases) : 0), 0);
    const netVariance = hasAnyPhysical ? (totalPhysicalCases - totalPortalCases) : 0;

    const operatingDays = series.filter(d => !d.is_closed).length;
    const daysWithEntry = series.filter(d => d.godown_cases !== null && d.godown_cases !== undefined && !d.is_closed).length;
    const matchedDays = series.filter(d => d.difference !== null && Math.abs(d.difference) < 0.01 && !d.is_closed).length;

    const pVal = document.getElementById('kpi-godown-physical-val');
    if (pVal) pVal.innerText = hasAnyPhysical ? AppUtils.formatNumber(totalPhysicalCases) : '—';

    const vVal = document.getElementById('kpi-godown-variance-val');
    if (vVal) {
      vVal.innerText = hasAnyPhysical ? (netVariance > 0 ? '+' : '') + AppUtils.formatNumber(netVariance) : '—';
      vVal.style.color = hasAnyPhysical ? (Math.abs(netVariance) < 0.01 ? 'var(--status-success)' : (netVariance > 0 ? 'var(--accent-amber)' : 'var(--status-danger)')) : '';
    }

    const vSub = document.getElementById('kpi-godown-variance-sub');
    if (vSub) {
      vSub.innerHTML = hasAnyPhysical ? (
        Math.abs(netVariance) < 0.01 ? '<span style="color:var(--status-success);">100% Balanced</span>' :
        (netVariance > 0 ? `<span style="color:var(--accent-amber);">Surplus (${AppUtils.formatNumber(netVariance)} cs)</span>` :
        `<span style="color:var(--status-danger);">Deficit (${AppUtils.formatNumber(netVariance)} cs)</span>`)
      ) : '<span style="color:var(--text-muted);">No physical entries</span>';
    }

    const prgVal = document.getElementById('kpi-godown-progress-val');
    if (prgVal) prgVal.innerText = `${daysWithEntry} / ${operatingDays}`;

    const prgSub = document.getElementById('kpi-godown-progress-sub');
    if (prgSub) prgSub.innerHTML = `<span>${matchedDays} matched (|var| &lt; 0.01)</span>`;

    const fPhys = document.getElementById('godown-foot-physical');
    if (fPhys) fPhys.innerText = hasAnyPhysical ? AppUtils.formatNumber(totalPhysicalCases) : '—';

    const fVar = document.getElementById('godown-foot-variance');
    if (fVar) {
      fVar.innerText = hasAnyPhysical ? (netVariance > 0 ? '+' : '') + AppUtils.formatNumber(netVariance) : '—';
      fVar.style.color = hasAnyPhysical ? (Math.abs(netVariance) < 0.01 ? 'var(--status-success)' : (netVariance > 0 ? 'var(--accent-amber)' : 'var(--status-danger)')) : '';
    }
  },

  async matchSingleDay(dateKey, portalCases) {
    this._savingKeys = this._savingKeys || new Set();
    if (this._savingKeys.has(dateKey)) return;
    this._savingKeys.add(dateKey);

    const val = parseFloat(portalCases) || 0.0;
    const desktopInput = document.getElementById(`godown-input-${dateKey}`);
    const mobileInput = document.getElementById(`godown-mobile-input-${dateKey}`);
    if (desktopInput) desktopInput.value = val.toFixed(2);
    if (mobileInput) mobileInput.value = val.toFixed(2);

    try {
      const data = AppState.movementData;
      const row = (data && data.daily_series) ? data.daily_series.find(d => d.date_key === dateKey) : null;
      const noteToPreserve = row ? (row.note || 'Matched to portal') : 'Matched to portal';
      const res = await AppAPI.saveGodownEntry(dateKey, val, noteToPreserve);
      AppUtils.showToast(`Matched ${AppUtils.formatDateKeyToDisplay(dateKey)} to portal (${val} cs)`, 'success');

      if (desktopInput) desktopInput.dataset.lastSaved = String(val);
      if (mobileInput) mobileInput.dataset.lastSaved = String(val);

      if (row) {
        row.godown_cases = val;
        row.difference = 0.0;
        row.updated_by = (res && res.entry && res.entry.updated_by) || (AppState.user && (AppState.user.name || AppState.user.username)) || 'Portal Match';
        row.updated_at = (res && res.entry && res.entry.updated_at) || new Date().toLocaleString();
        this.updateRowVarianceInPlace(dateKey, row);
      }
      this.updateSummaryFromDailySeries();
      this.updateTopCardsInPlace();
    } catch (e) {
      AppUtils.showToast('Failed to update entry: ' + e.message, 'danger');
    } finally {
      this._savingKeys.delete(dateKey);
    }
  },

  async clearDay(dateKey) {
    const data = AppState.movementData;
    const row = (data && data.daily_series) ? data.daily_series.find(d => d.date_key === dateKey) : null;
    if (!row || (row.godown_cases === null && row.godown_cases === undefined)) return;
    if (!confirm(`Clear recorded physical count for ${AppUtils.formatDateKeyToDisplay(dateKey)}?`)) return;

    const inpD = document.getElementById(`godown-input-${dateKey}`);
    const inpM = document.getElementById(`godown-mobile-input-${dateKey}`);
    if (inpD) { inpD.value = ''; inpD.dataset.lastSaved = ''; }
    if (inpM) { inpM.value = ''; inpM.dataset.lastSaved = ''; }

    try {
      await AppAPI.saveGodownEntry(dateKey, null, row.note || '');
      row.godown_cases = null;
      row.difference = null;
      row.updated_by = null;
      row.updated_at = null;
      this.updateRowVarianceInPlace(dateKey, row);
      this.updateSummaryFromDailySeries();
      this.updateTopCardsInPlace();
      AppUtils.showToast(`Cleared count for ${AppUtils.formatDateKeyToDisplay(dateKey)}`, 'info');
    } catch (e) {
      AppUtils.showToast('Failed to clear: ' + e.message, 'danger');
    }
  },

  openNoteModal(dateKey) {
    const data = AppState.movementData;
    const row = (data && data.daily_series) ? data.daily_series.find(d => d.date_key === dateKey) : null;
    if (!row) return;

    this._activeNoteDateKey = dateKey;
    const modal = document.getElementById('godown-note-modal');
    const titleEl = document.getElementById('godown-note-modal-title');
    const subEl = document.getElementById('godown-note-modal-sub');
    const txt = document.getElementById('godown-note-modal-textarea');

    if (titleEl) titleEl.innerText = `Audit Note — ${row.date_str}`;
    if (subEl) subEl.innerText = `Portal: ${AppUtils.formatNumber(row.cases)} cs • Physical: ${row.godown_cases !== null ? AppUtils.formatNumber(row.godown_cases) + ' cs' : 'None'}`;
    if (txt) {
      txt.value = row.note || '';
    }
    if (modal) {
      modal.classList.add('open');
      setTimeout(() => { if (txt) txt.focus(); }, 100);
    }
  },

  closeNoteModal() {
    const modal = document.getElementById('godown-note-modal');
    if (modal) modal.classList.remove('open');
    this._activeNoteDateKey = null;
  },

  async saveNoteFromModal() {
    const dateKey = this._activeNoteDateKey;
    if (!dateKey) return;
    const txt = document.getElementById('godown-note-modal-textarea');
    const noteVal = txt ? txt.value.trim() : '';

    const data = AppState.movementData;
    const row = (data && data.daily_series) ? data.daily_series.find(d => d.date_key === dateKey) : null;
    if (!row) return;

    try {
      await AppAPI.saveGodownEntry(dateKey, row.godown_cases, noteVal);
      row.note = noteVal || null;
      this.updateRowVarianceInPlace(dateKey, row);
      AppUtils.showToast(`Saved audit note for ${AppUtils.formatDateKeyToDisplay(dateKey)}`, 'success');
      this.closeNoteModal();
    } catch (e) {
      AppUtils.showToast('Failed to save note: ' + e.message, 'danger');
    }
  },

  // Safe Batch match with bounded concurrency
  async matchAllPortal() {
    const data = AppState.movementData;
    if (!data || !data.daily_series) return;

    const allOperatingDays = data.daily_series.filter(d => !d.is_closed);
    if (allOperatingDays.length === 0) {
      AppUtils.showToast('No operating days found in current period', 'info');
      return;
    }

    const unenteredDays = allOperatingDays.filter(d => d.godown_cases === null || d.godown_cases === undefined);
    let daysToMatch = [];

    if (unenteredDays.length > 0 && unenteredDays.length < allOperatingDays.length) {
      const matchOnlyUnentered = confirm(`Found ${unenteredDays.length} unentered operating days (and ${allOperatingDays.length - unenteredDays.length} days with existing manual counts).\n\nClick OK to match ONLY the ${unenteredDays.length} unentered days to portal dispatches.\n(Existing manual counts will be preserved).\n\nClick Cancel to abort.`);
      if (!matchOnlyUnentered) return;
      daysToMatch = unenteredDays;
    } else {
      if (!confirm(`Match all ${allOperatingDays.length} operating days to portal dispatched counts?`)) return;
      daysToMatch = allOperatingDays;
    }

    const btn = document.getElementById('match-all-portal-btn');
    if (btn) {
      btn.disabled = true;
      btn.innerText = 'Matching...';
    }

    let successCount = 0;
    let failCount = 0;

    // Bounded concurrency pool (2 workers)
    const concurrency = 2;
    let index = 0;
    const worker = async () => {
      while (index < daysToMatch.length) {
        const d = daysToMatch[index++];
        try {
          const res = await AppAPI.saveGodownEntry(d.date_key, d.cases, d.note || 'Batch matched to portal');
          d.godown_cases = d.cases;
          d.difference = 0.0;
          d.updated_by = (res && res.entry && res.entry.updated_by) || (AppState.user && (AppState.user.name || AppState.user.username)) || 'Portal Match';
          d.updated_at = (res && res.entry && res.entry.updated_at) || new Date().toLocaleString();
          successCount++;

          const inpD = document.getElementById(`godown-input-${d.date_key}`);
          const inpM = document.getElementById(`godown-mobile-input-${d.date_key}`);
          if (inpD) { inpD.value = d.cases.toFixed(2); inpD.dataset.lastSaved = String(d.cases); }
          if (inpM) { inpM.value = d.cases.toFixed(2); inpM.dataset.lastSaved = String(d.cases); }
          this.updateRowVarianceInPlace(d.date_key, d);
        } catch (e) {
          failCount++;
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, daysToMatch.length) }, worker));

      if (failCount > 0) {
        AppUtils.showToast(`Matched ${successCount} days, but ${failCount} failed to save`, 'danger');
      } else {
        AppUtils.showToast(`All ${successCount} operating days matched to portal counts`, 'success');
      }

      this.updateSummaryFromDailySeries();
      this.updateTopCardsInPlace();
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.innerText = 'Match All to Portal';
      }
    }
  },

  toggleVarianceOnly(checked) {
    AppState.godownVarianceOnly = Boolean(checked);
    this.render();
  }
};

window.WorkspaceGodown = WorkspaceGodown;
