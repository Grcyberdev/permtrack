/**
 * PermTrack Enterprise — Workspace 2: Product & Brand Movement Matrix
 * Minimal, Calm, Executive Precision with Responsive Mobile Cards
 */
const WorkspaceProducts = {
  expandedBrands: new Set(),
  _debounceTimer: null,
  _brandDisplayLimit: 100,
  _brandLastScopeKey: null,
  _lastBrandKeys: [],
  _lastCostKeys: [],

  setSort(col) {
    if (AppState.productSortCol === col) {
      AppState.productSortDir = AppState.productSortDir === 'desc' ? 'asc' : 'desc';
    } else {
      AppState.productSortCol = col;
      AppState.productSortDir = 'desc';
    }
    this.renderResultsOnly();
  },

  renderSortIndicator(col) {
    if (AppState.productSortCol !== col) {
      return `<span class="sort-icon-neutral">↕</span>`;
    }
    return `<span class="sort-icon-active">${AppState.productSortDir === 'desc' ? '↓' : '↑'}</span>`;
  },

  getFilteredBrands(data) {
    const d = data || AppState.movementData;
    if (!d || !d.brands_full) return [];

    const query = (AppState.productSearchQuery || '').toLowerCase().trim();
    const catFilter = AppState.categoryFilter || 'ALL';

    let brands = d.brands_full || [];
    if (catFilter !== 'ALL') {
      brands = brands.filter(b => b.category === catFilter);
    }
    if (query) {
      brands = brands.filter(b =>
        b.name.toLowerCase().includes(query) ||
        (Array.isArray(b.raw_names) && b.raw_names.some(rn => String(rn || '').toLowerCase().includes(query)))
      );
    }

    const sortCol = AppState.productSortCol || 'dispatched_cases';
    const sortDir = AppState.productSortDir || 'desc';
    const mult = sortDir === 'asc' ? 1 : -1;
    const isSingleDay = (AppState.horizonMode === 'day') || ((d.daily_series || []).length <= 1);

    return [...brands].sort((a, b) => {
      const effCol = (sortCol === 'velocity_per_day' && isSingleDay) ? 'rolling_velocity_10d' : sortCol;
      let valA = a[effCol];
      let valB = b[effCol];
      if (typeof valA === 'string') {
        return (valA || '').localeCompare(valB || '') * mult;
      }
      valA = Number(valA || 0);
      valB = Number(valB || 0);
      return (valA - valB) * mult;
    });
  },

  render() {
    const container = document.getElementById('workspace-products-content');
    if (!container) return;

    const data = AppState.movementData;
    if (!data) {
      container.innerHTML = (typeof AppComponents !== 'undefined' && AppComponents.renderSkeleton)
        ? AppComponents.renderSkeleton('table')
        : `<div style="text-align:center;padding:5rem;color:var(--text-muted);">Loading Products...</div>`;
      return;
    }

    const catFilter = AppState.categoryFilter || 'ALL';
    let filteredPacks = data.pack_sizes_full || [];
    let filteredPickList = data.pending_pick_list || [];

    if (catFilter !== 'ALL') {
      filteredPacks = filteredPacks.filter(p => p.category === catFilter);
      filteredPickList = filteredPickList.filter(item => item.category === catFilter);
    }

    const subView = AppState.productSubView || 'brands';
    const costCnt = (AppState.costCatalogData && AppState.costCatalogData.summary)
      ? AppState.costCatalogData.summary.total_skus
      : null;

    const subnavHTML = `
      <div class="segmented-subnav" role="tablist" aria-label="Products views">
        <button type="button" role="tab" aria-selected="${subView === 'brands'}" class="seg-btn ${subView === 'brands' ? 'active' : ''}" data-action="subview" data-sub="brands">
          <span class="seg-full">Brand &amp; SKU Matrix</span><span class="seg-short">Brands</span>
        </button>
        <button type="button" role="tab" aria-selected="${subView === 'costing'}" class="seg-btn ${subView === 'costing' ? 'active' : ''}" data-action="subview" data-sub="costing">
          <span class="seg-full">Costing &amp; Rates${costCnt !== null ? ` (${costCnt})` : ''}</span><span class="seg-short">Costing${costCnt !== null ? ` (${costCnt})` : ''}</span>
        </button>
        <button type="button" role="tab" aria-selected="${subView === 'packs'}" class="seg-btn ${subView === 'packs' ? 'active' : ''}" data-action="subview" data-sub="packs">
          <span class="seg-full">Pack-Size Architecture</span><span class="seg-short">Packs</span>
        </button>
        <button type="button" role="tab" aria-selected="${subView === 'picklist'}" class="seg-btn ${subView === 'picklist' ? 'active' : ''}" data-action="subview" data-sub="picklist">
          <span class="seg-full">Pending Pick-List (${filteredPickList.length})</span><span class="seg-short">Pick-List (${filteredPickList.length})</span>
        </button>
      </div>
    `;

    let contentHTML = '';
    if (subView === 'brands') {
      contentHTML = this.renderBrandMatrixShell(data);
    } else if (subView === 'costing') {
      contentHTML = this.renderCostingShell();
    } else if (subView === 'packs') {
      contentHTML = this.renderPackSizeMatrix({ ...data, pack_sizes_full: filteredPacks });
    } else {
      // Fix 2: Pick-list shared floor component
      contentHTML = AppComponents.renderFloorPickList(filteredPickList);
    }

    container.innerHTML = subnavHTML + contentHTML;

    // Attach delegated listener (Fix 5)
    this.attachDelegatedListeners(container);

    if (subView === 'brands') {
      this.renderBrandMatrixResults(data);
    } else if (subView === 'costing') {
      this.ensureAndRenderCosting();
    }
  },

  renderBrandMatrixShell(data) {
    return `
      <div class="table-toolbar">
        <div class="search-box-wrap ${AppState.productSearchQuery ? 'has-value' : ''}">
          <svg class="search-icon-svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
            <circle cx="11" cy="11" r="8"></circle>
            <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
          </svg>
          <input
            type="search"
            id="products-search-input"
            class="search-input"
            inputmode="search"
            enterkeyhint="search"
            autocomplete="off"
            placeholder="Search brands or SKUs..."
            value="${AppUtils.escapeHtml(AppState.productSearchQuery)}"
          />
          <button class="search-clear-btn" data-action="clear-search" data-target="products-search-input" title="Clear Search">✕</button>
          <span class="search-kbd-hint">/</span>
        </div>
        <div class="toolbar-meta-row">
          <span class="table-stats-badge" id="products-stats-badge">
            Loading...
          </span>
          <button type="button" class="action-btn" id="products-expand-all-btn" data-action="toggle-all-expansions">
            ${this.expandedBrands.size > 0 ? 'Collapse All' : 'Expand All'}
          </button>
        </div>
      </div>
      <div id="products-results-container"></div>
    `;
  },

  renderResultsOnly() {
    const data = AppState.movementData;
    if (!data) return;
    const subView = AppState.productSubView || 'brands';
    if (subView === 'brands') {
      this.renderBrandMatrixResults(data);
    } else {
      this.render();
    }
  },

  renderBrandMatrixResults(data) {
    const resultsContainer = document.getElementById('products-results-container');
    const statsBadge = document.getElementById('products-stats-badge');
    const expandBtn = document.getElementById('products-expand-all-btn');
    if (!resultsContainer) return;

    const brands = this.getFilteredBrands(data);
    this._lastBrandKeys = brands.map(b => b.name);
    const brandScopeKey = `${AppState.productSearchQuery || ''}|${AppState.categoryFilter || 'ALL'}|${AppState.productSortCol || ''}|${AppState.productSortDir || ''}|${data && data.horizon ? data.horizon.label : ''}`;
    if (this._brandLastScopeKey !== brandScopeKey) {
      this._brandLastScopeKey = brandScopeKey;
      this._brandDisplayLimit = 100;
    }
    const displayedBrands = brands.slice(0, this._brandDisplayLimit || 100);
    const remainingBrands = brands.length - displayedBrands.length;
    const isSingleDay = (AppState.horizonMode === 'day') || ((data.daily_series || []).length <= 1);
    const sampleWinDays = (brands.find(b => b.rolling_window_days > 0) || {}).rolling_window_days || 10;

    const totalDispatched = brands.reduce((acc, b) => acc + (b.dispatched_cases || 0), 0);
    const totalMRP = brands.reduce((acc, b) => acc + (b.total_mrp || 0), 0);
    const maxDispatched = brands.length > 0 ? Math.max(...brands.map(b => b.dispatched_cases || 0), 1) : 1;

    if (statsBadge) {
      statsBadge.innerText = `${brands.length} Brands • ${AppUtils.formatNumber(totalDispatched)} cs • ${AppUtils.formatCurrencyINR(totalMRP, true)}`;
    }
    if (expandBtn) {
      expandBtn.innerText = this.expandedBrands.size > 0 ? 'Collapse All' : 'Expand All';
    }

    // Responsive Mobile Cards View (< 768px)
    const activeBrandQuery = (AppState.productSearchQuery || '').trim();
    const costJumpBannerHTML = activeBrandQuery ? `
      <button type="button" class="cost-jump-pill" data-action="search-in-costing" data-query="${AppUtils.escapeHtml(activeBrandQuery)}">
        <span>Search <strong>"${AppUtils.escapeHtml(activeBrandQuery)}"</strong> in Costing &amp; Rates (Bond Basic &amp; MRP)</span>
        <span aria-hidden="true">→</span>
      </button>
    ` : '';

    const mobileCardsHTML = `
      <div class="mobile-cards-view">
        ${brands.length === 0 ? AppComponents.renderEmptyState('No brands match your filters in this period', 'Try clearing your search, switching period, or checking Costing & Rates for all priced SKUs.', Boolean(AppState.productSearchQuery || (AppState.categoryFilter && AppState.categoryFilter !== 'ALL'))) : displayedBrands.map(b => {
          const isExp = this.expandedBrands.has(b.name);
          const barW = Math.max(4, Math.round(((b.dispatched_cases || 0) / maxDispatched) * 100));
          return `
            <div class="mobile-entity-card ${isExp ? 'is-expanded' : ''}">
              <div class="mobile-card-header" data-action="toggle-brand" data-name="${AppUtils.escapeHtml(b.name)}" style="cursor:pointer;">
                <div class="mobile-card-title-wrap">
                  <div class="mobile-card-title">${AppUtils.escapeHtml(b.name)}</div>
                  <div class="mobile-card-meta">
                    ${AppComponents.renderCategoryBadge(b.category)}
                    ${((b.variant_breakdown && b.variant_breakdown.length) || b.variant_count || 1) > 1 ? `<span class="brand-variant-pill">${(b.variant_breakdown && b.variant_breakdown.length) || b.variant_count} variants</span>` : ''}
                    <span class="mobile-card-share">${b.share_pct}% share</span>
                  </div>
                </div>
                <div class="mobile-card-stat">
                  <div class="mobile-stat-primary">${AppUtils.formatNumber(b.dispatched_cases)} cs</div>
                  <div class="mobile-stat-secondary">${AppUtils.formatCurrencyINR(b.total_mrp, true)}</div>
                </div>
              </div>
              
              <div class="inline-volume-bar" style="margin: 0.5rem 0;">
                <div class="bar-fill" style="width:${barW}%;"></div>
              </div>

              <div class="mobile-card-metrics-grid">
                <div>
                  <span class="m-metric-label">Pending</span>
                  <span class="m-metric-val" style="${b.pending_cases > 0 ? 'color:var(--status-warning);font-weight:700;' : ''}">${b.pending_cases > 0 ? AppUtils.formatNumber(b.pending_cases) + ' cs' : '—'}</span>
                </div>
                <div>
                  <span class="m-metric-label">Loose Btls</span>
                  <span class="m-metric-val">${AppUtils.formatInteger(b.bottles)}</span>
                </div>
                <div>
                  <span class="m-metric-label">${isSingleDay ? `${b.rolling_window_days || sampleWinDays}d Avg` : 'Velocity'}</span>
                  <span class="m-metric-val">${AppUtils.formatNumber(isSingleDay ? (b.rolling_velocity_10d !== undefined ? b.rolling_velocity_10d : b.velocity_per_day) : b.velocity_per_day, 1)} cs/d</span>
                </div>
              </div>

              ${b.has_cost && b.avg_basic_per_bottle > 0 ? `
                <div class="brand-pack-cost-line num-tabular" style="margin-top:0.5rem;">
                  <span>Bond Basic <strong>₹${AppUtils.formatNumber(b.avg_basic_per_bottle, 2)}</strong>/btl</span>
                  ${b.avg_mrp_per_bottle > 0 ? `<span>MRP <strong>₹${AppUtils.formatNumber(b.avg_mrp_per_bottle, 0)}</strong>/btl</span>` : ''}
                </div>
              ` : ''}

              ${isExp ? `
                <div class="mobile-card-expanded-body">
                  ${this.renderInlineBrandDetails(b, true)}
                </div>
              ` : ''}

              <div style="display:flex;justify-content:flex-end;gap:0.5rem;margin-top:0.6rem;padding-top:0.5rem;border-top:1px solid var(--border-hairline);">
                <button type="button" class="action-btn" style="padding:3px 10px;font-size:0.75rem;" data-action="view-brand-indents" data-brand="${AppUtils.escapeHtml(b.name)}" title="View indents containing this brand">
                  View Indents →
                </button>
                <button type="button" class="action-btn" style="padding:3px 10px;font-size:0.75rem;" data-action="inspect-brand" data-name="${AppUtils.escapeHtml(b.name)}">
                  Inspect Brand →
                </button>
              </div>
            </div>
          `;
        }).join('')}
      </div>
    `;

    // Desktop Data Table View (>= 768px)
    const tableHTML = `
      <div class="data-table-container desktop-table-view">
        <div class="data-table-wrapper">
          <table class="data-table">
            <thead>
              <tr>
                <th style="width:32px;"></th>
                <th style="width:36px;">#</th>
                <th class="th-sortable" data-action="sort" data-col="name">
                  Brand Name ${this.renderSortIndicator('name')}
                </th>
                <th>Category</th>
                <th class="th-sortable" style="text-align:right;" data-action="sort" data-col="dispatched_cases">
                  Dispatched (cs) ${this.renderSortIndicator('dispatched_cases')}
                </th>
                <th class="th-sortable" style="text-align:right;" data-action="sort" data-col="pending_cases">
                  Pending in Bond ${this.renderSortIndicator('pending_cases')}
                </th>
                <th class="th-sortable" style="text-align:right;" data-action="sort" data-col="bottles">
                  Loose Bottles ${this.renderSortIndicator('bottles')}
                </th>
                <th class="th-sortable" style="text-align:right;" data-action="sort" data-col="velocity_per_day" title="${isSingleDay ? `Rolling ${sampleWinDays}-operating-day moving average` : 'Average daily velocity for selected period'}">
                  ${isSingleDay ? `${sampleWinDays}d Avg` : 'Velocity'} ${this.renderSortIndicator('velocity_per_day')}
                </th>
                <th style="width:100px;">Volume Share</th>
                <th class="th-sortable" style="text-align:right;" data-action="sort" data-col="total_mrp">
                  Turnover (MRP) ${this.renderSortIndicator('total_mrp')}
                </th>
                <th style="text-align:center;width:60px;">Trend</th>
              </tr>
            </thead>
            <tbody>
              ${brands.length === 0 ? `
                <tr><td colspan="11" style="padding:0;">${AppComponents.renderEmptyState('No brands match your filters', 'Try clearing your search query or switching category.', Boolean(AppState.productSearchQuery || (AppState.categoryFilter && AppState.categoryFilter !== 'ALL')))}</td></tr>
              ` : displayedBrands.map((b, idx) => {
                const isExp = this.expandedBrands.has(b.name);
                const barW = Math.max(4, Math.round(((b.dispatched_cases || 0) / maxDispatched) * 100));

                return `
                  <tr class="${isExp ? 'row-expanded' : ''}">
                    <td>
                      <button class="row-expand-btn ${isExp ? 'expanded' : ''}" data-action="toggle-brand" data-name="${AppUtils.escapeHtml(b.name)}">
                        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 18 15 12 9 6"></polyline></svg>
                      </button>
                    </td>
                    <td class="num-tabular" style="color:var(--text-muted);font-size:0.75rem;">${idx + 1}</td>
                    <td style="font-weight:600;">
                      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                        <div style="min-width:0;">
                          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;">
                            <a href="#" data-action="inspect-brand" data-name="${AppUtils.escapeHtml(b.name)}" class="table-entity-link">
                              ${AppUtils.escapeHtml(b.name)}
                            </a>
                            ${((b.variant_breakdown && b.variant_breakdown.length) || b.variant_count || 1) > 1 ? `<span class="brand-variant-pill" title="Combines ${(b.variant_breakdown && b.variant_breakdown.length) || b.variant_count} Assam Excise portal variants">${(b.variant_breakdown && b.variant_breakdown.length) || b.variant_count} variants</span>` : ''}
                          </div>
                          ${b.has_cost && b.avg_basic_per_bottle > 0 ? `<div class="brand-desk-cost-sub num-tabular">Basic <strong>₹${AppUtils.formatNumber(b.avg_basic_per_bottle, 2)}</strong>/btl${b.avg_mrp_per_bottle > 0 ? ` · MRP ₹${AppUtils.formatNumber(b.avg_mrp_per_bottle, 0)}` : ''}</div>` : ''}
                        </div>
                        <button class="action-btn" style="padding:1px 6px;font-size:0.7rem;flex-shrink:0;" data-action="view-brand-indents" data-brand="${AppUtils.escapeHtml(b.name)}" title="View indents containing this brand">
                          Indents →
                        </button>
                      </div>
                    </td>
                    <td>${AppComponents.renderCategoryBadge(b.category)}</td>
                    <td class="cell-num" style="text-align:right;font-weight:700;">
                      ${AppUtils.formatNumber(b.dispatched_cases)}
                    </td>
                    <td class="cell-num" style="text-align:right;color:${b.pending_cases > 0 ? 'var(--status-warning)' : 'var(--text-muted)'};font-weight:${b.pending_cases > 0 ? '700' : '400'};">
                      ${b.pending_cases > 0 ? AppUtils.formatNumber(b.pending_cases) + ' cs' : '—'}
                    </td>
                    <td class="cell-num" style="text-align:right;color:var(--text-muted);">
                      ${AppUtils.formatInteger(b.bottles)}
                    </td>
                    <td class="cell-num" style="text-align:right;color:var(--text-secondary);">
                      ${(() => {
                        const displayVel = isSingleDay
                          ? (b.rolling_velocity_10d !== undefined ? b.rolling_velocity_10d : b.velocity_per_day)
                          : b.velocity_per_day;
                        const dPct = b.velocity_vs_avg_pct;
                        const showDelta = isSingleDay && (b.dispatched_cases || 0) > 0 && (b.rolling_window_days || 0) > 1 && dPct !== null && dPct !== undefined && !isNaN(dPct);
                        const deltaChip = showDelta
                          ? `<div style="font-size:0.68rem;font-weight:700;color:${dPct >= 0 ? 'var(--status-success)' : 'var(--status-danger)'};">${dPct > 0 ? '+' : ''}${Number(dPct).toFixed(0)}% today</div>`
                          : '';
                        return `<div>${AppUtils.formatNumber(displayVel, 1)} cs/d</div>${deltaChip}`;
                      })()}
                    </td>
                    <td>
                      <div class="inline-volume-bar">
                        <div class="bar-fill" style="width:${barW}%;"></div>
                      </div>
                    </td>
                    <td class="cell-num" style="text-align:right;font-weight:700;color:var(--accent-amber);">
                      ${AppUtils.formatCurrencyINR(b.total_mrp)}
                    </td>
                    <td style="text-align:center;" title="${isSingleDay ? `Last ${b.rolling_window_days || sampleWinDays} operating days trend` : 'Period daily trend'}">
                      ${AppComponents.renderSparklineSVG(isSingleDay ? (b.rolling_sparkline_10d || []) : (b.daily_sparkline || []))}
                    </td>
                  </tr>
                  ${isExp ? this.renderInlineBrandDetails(b, false, 11) : ''}
                `;
              }).join('')}
            </tbody>
            <tfoot>
              <tr style="background:var(--bg-elevated);font-weight:700;border-top:1px solid var(--border-strong);">
                <td colspan="4" style="text-align:right;text-transform:uppercase;font-size:0.75rem;color:var(--text-muted);">
                  Totals (${brands.length} Brands):
                </td>
                <td class="cell-num" style="text-align:right;">${AppUtils.formatNumber(totalDispatched)}</td>
                <td class="cell-num" style="text-align:right;color:var(--status-warning);">${AppUtils.formatNumber(brands.reduce((a, b) => a + (b.pending_cases || 0), 0))}</td>
                <td class="cell-num" style="text-align:right;">${AppUtils.formatInteger(brands.reduce((a, b) => a + (b.bottles || 0), 0))}</td>
                <td></td>
                <td></td>
                <td class="cell-num" style="text-align:right;color:var(--accent-amber);">${AppUtils.formatCurrencyINR(totalMRP)}</td>
                <td></td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    `;

    const brandLoadMoreHTML = remainingBrands > 0 ? `
      <div style="display:flex;align-items:center;justify-content:center;gap:0.65rem;flex-wrap:wrap;padding:0.85rem 1rem;margin-top:0.6rem;background:var(--bg-surface);border:1px solid var(--border-hairline);border-radius:var(--radius-md);">
        <span class="num-tabular" style="font-size:0.8rem;color:var(--text-muted);">Showing ${displayedBrands.length} of ${brands.length} brands</span>
        <button type="button" class="action-btn" data-action="brands-show-more">Show Next ${Math.min(100, remainingBrands)}</button>
        <button type="button" class="action-btn" data-action="brands-show-all">Show All (${brands.length})</button>
      </div>
    ` : '';

    resultsContainer.innerHTML = (costJumpBannerHTML ? `<div style="margin-bottom:0.65rem;">${costJumpBannerHTML}</div>` : '') + mobileCardsHTML + tableHTML + brandLoadMoreHTML;
  },

  renderInlineBrandDetails(b, isMobile = false, colspan = 11) {
    const packs = b.pack_breakdown || {};
    const buyers = b.top_buyers || [];
    const variants = Array.isArray(b.variant_breakdown) ? b.variant_breakdown : [];
    const hasMultiVariants = variants.length > 1;

    if (isMobile) {
      const packEntries = Object.entries(packs);
      return `
        <div class="mobile-sku-expansion">
          <div class="mobile-sku-expansion-header">
            <div class="mobile-sku-expansion-meta">
              <span class="nested-section-title" style="margin:0;">Pack Sizes Moved</span>
              <span class="mobile-sku-count num-tabular">${packEntries.length} ${packEntries.length === 1 ? 'size' : 'sizes'}</span>
            </div>
          </div>
          <div class="mobile-sku-list">
            ${packEntries.length === 0 ? `
              <div style="padding:0.75rem;color:var(--text-muted);font-size:0.78rem;">No pack breakdown available</div>
            ` : packEntries.map(([sz, info]) => {
              const btlCount = parseInt(info.bottles || 0, 10);
              const pendCs = Number(info.pending_cases || 0);
              return `
                <div class="mobile-sku-row">
                  <div class="mobile-sku-main">
                    <div class="mobile-sku-tags">
                      <span class="pack-pill">${AppUtils.escapeHtml(sz)}</span>
                      ${btlCount > 0 ? `<span class="mobile-sku-btls num-tabular">+${AppUtils.formatInteger(btlCount)} btls</span>` : ''}
                      ${pendCs > 0 ? `<span class="brand-pack-pending num-tabular">+${AppUtils.formatNumber(pendCs)} pend</span>` : ''}
                    </div>
                    ${info.has_cost ? `
                      <div class="mobile-sku-cost-sub num-tabular">
                        Basic <strong>₹${AppUtils.formatNumber(info.basic_per_bottle, 2)}</strong>/btl${info.mrp_per_bottle > 0 ? ` · MRP ₹${AppUtils.formatNumber(info.mrp_per_bottle, 0)}` : ''}
                      </div>
                    ` : ''}
                  </div>
                  <div class="mobile-sku-metrics">
                    <div class="mobile-sku-cases num-tabular">${AppUtils.formatNumber(info.cases)} <span class="unit">cs</span></div>
                    <div class="mobile-sku-mrp num-tabular">${AppUtils.formatCurrencyINR(info.mrp)}</div>
                  </div>
                </div>
              `;
            }).join('')}
          </div>

          ${hasMultiVariants ? `
            <div class="mobile-sku-expansion-header" style="border-top:1px solid var(--border-hairline);">
              <div class="mobile-sku-expansion-meta">
                <span class="nested-section-title" style="margin:0;">Excise Portal Variants</span>
                <span class="mobile-sku-count num-tabular">${variants.length}</span>
              </div>
            </div>
            <div class="mobile-sku-list">
              ${variants.map(v => `
                <div class="mobile-sku-row">
                  <div class="mobile-sku-main">
                    <div class="mobile-sku-name" style="font-size:0.74rem;">${AppUtils.escapeHtml(v.name)}</div>
                    <div class="mobile-sku-tags" style="margin-top:2px;">
                      ${(v.packs || []).map(pk => `<span class="pack-pill pack-pill-xs">${AppUtils.escapeHtml(pk)}</span>`).join('')}
                      ${(v.pending_cases || 0) > 0 ? `<span class="brand-pack-pending num-tabular">+${AppUtils.formatNumber(v.pending_cases)} pend</span>` : ''}
                    </div>
                  </div>
                  <div class="mobile-sku-metrics">
                    <div class="mobile-sku-cases num-tabular">${AppUtils.formatNumber(v.dispatched_cases)} <span class="unit">cs</span></div>
                    <div class="mobile-sku-mrp num-tabular">${AppUtils.formatCurrencyINR(v.mrp)}</div>
                  </div>
                </div>
              `).join('')}
            </div>
          ` : ''}

          <div class="mobile-sku-expansion-header" style="border-top:1px solid var(--border-hairline);">
            <div class="mobile-sku-expansion-meta">
              <span class="nested-section-title" style="margin:0;">Top Retailers</span>
              <span class="mobile-sku-count num-tabular">${buyers.length}</span>
            </div>
          </div>
          <div class="mobile-sku-list">
            ${buyers.length === 0 ? `
              <div style="padding:0.75rem;color:var(--text-muted);font-size:0.78rem;">No direct buyer records found</div>
            ` : buyers.map(byr => `
              <div class="mobile-sku-row" data-action="inspect-party" data-name="${AppUtils.escapeHtml(byr.name)}" style="cursor:pointer;">
                <div class="mobile-sku-main">
                  <div class="mobile-sku-name">${AppUtils.escapeHtml(byr.name)}</div>
                </div>
                <div class="mobile-sku-metrics">
                  <div class="mobile-sku-cases num-tabular">${AppUtils.formatNumber(byr.cases)} <span class="unit">cs</span></div>
                  <div class="mobile-sku-mrp num-tabular">${AppUtils.formatCurrencyINR(byr.mrp)}</div>
                </div>
              </div>
            `).join('')}
          </div>
        </div>
      `;
    }

    const innerHTML = `
      <div class="nested-expansion-container" style="padding:0.875rem 1.25rem;">
        <div class="nested-grid" style="display:grid;grid-template-columns:1fr 1fr;gap:1.5rem;">
          <div>
            <div class="nested-section-title">Pack Sizes Moved (${Object.keys(packs).length} sizes)</div>
            <table class="mini-data-table">
              <thead>
                <tr>
                  <th>Pack Size</th>
                  <th style="text-align:right;">Dispatched</th>
                  <th style="text-align:right;">Pending</th>
                  <th style="text-align:right;">Loose Btls</th>
                  <th style="text-align:right;">Basic / MRP</th>
                  <th style="text-align:right;">Total MRP</th>
                </tr>
              </thead>
              <tbody>
                ${Object.entries(packs).map(([sz, info]) => `
                  <tr>
                    <td style="font-weight:600;"><span class="pack-pill">${AppUtils.escapeHtml(sz)}</span></td>
                    <td class="cell-num" style="text-align:right;font-weight:600;">${AppUtils.formatNumber(info.cases)} cs</td>
                    <td class="cell-num" style="text-align:right;color:${(info.pending_cases || 0) > 0 ? 'var(--status-warning)' : 'var(--text-muted)'};font-weight:${(info.pending_cases || 0) > 0 ? '700' : '400'};">${(info.pending_cases || 0) > 0 ? AppUtils.formatNumber(info.pending_cases) + ' cs' : '—'}</td>
                    <td class="cell-num" style="text-align:right;color:var(--text-muted);">${AppUtils.formatInteger(info.bottles)}</td>
                    <td class="cell-num" style="text-align:right;white-space:nowrap;">
                      ${info.has_cost ? `<span style="color:var(--accent-amber);font-weight:700;">₹${AppUtils.formatNumber(info.basic_per_bottle, 2)}</span>${info.mrp_per_bottle > 0 ? ` <span style="color:var(--text-muted);">/ ₹${AppUtils.formatNumber(info.mrp_per_bottle, 0)}</span>` : ''}` : '<span style="color:var(--text-muted);">—</span>'}
                    </td>
                    <td class="cell-num" style="text-align:right;color:var(--accent-amber);">${AppUtils.formatCurrencyINR(info.mrp)}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>

            ${hasMultiVariants ? `
              <div class="nested-section-title" style="margin-top:1rem;display:flex;align-items:center;gap:0.5rem;">
                <span>Excise Portal Variants (${variants.length})</span>
                <span class="brand-variant-tag">${b.is_family ? 'Brand Family' : 'Portal Spellings'}</span>
              </div>
              <table class="mini-data-table">
                <thead>
                  <tr>
                    <th>Portal SKU Name</th>
                    <th>Packs</th>
                    <th style="text-align:right;">Dispatched</th>
                    <th style="text-align:right;">Pending</th>
                    <th style="text-align:right;">MRP</th>
                  </tr>
                </thead>
                <tbody>
                  ${variants.map(v => `
                    <tr>
                      <td style="font-weight:600;font-size:0.74rem;">${AppUtils.escapeHtml(v.name)}</td>
                      <td>${(v.packs || []).map(pk => `<span class="pack-pill pack-pill-xs">${AppUtils.escapeHtml(pk)}</span>`).join(' ')}</td>
                      <td class="cell-num" style="text-align:right;font-weight:600;">${AppUtils.formatNumber(v.dispatched_cases)} cs</td>
                      <td class="cell-num" style="text-align:right;color:${(v.pending_cases || 0) > 0 ? 'var(--status-warning)' : 'var(--text-muted)'};">${(v.pending_cases || 0) > 0 ? AppUtils.formatNumber(v.pending_cases) + ' cs' : '—'}</td>
                      <td class="cell-num" style="text-align:right;color:var(--accent-amber);">${AppUtils.formatCurrencyINR(v.mrp)}</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            ` : ''}
          </div>

          <div>
            <div class="nested-section-title">Top Retailers Ordering This Brand</div>
            <table class="mini-data-table">
              <thead>
                <tr>
                  <th>Retailer Name</th>
                  <th style="text-align:right;">Cases Bought</th>
                  <th style="text-align:right;">Total Value</th>
                </tr>
              </thead>
              <tbody>
                ${buyers.length === 0 ? `
                  <tr><td colspan="3" style="color:var(--text-muted);">No direct buyer records found</td></tr>
                ` : buyers.map(byr => `
                  <tr>
                    <td>
                      <a href="#" data-action="inspect-party" data-name="${AppUtils.escapeHtml(byr.name)}" class="table-entity-link">
                        ${AppUtils.escapeHtml(byr.name)}
                      </a>
                    </td>
                    <td class="cell-num" style="text-align:right;font-weight:600;">${AppUtils.formatNumber(byr.cases)} cs</td>
                    <td class="cell-num" style="text-align:right;color:var(--accent-amber);">${AppUtils.formatCurrencyINR(byr.mrp)}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;

    return `
      <tr class="nested-expansion-row">
        <td colspan="${colspan}" style="padding:0;">
          ${innerHTML}
        </td>
      </tr>
    `;
  },

  setPackSort(col) {
    if (AppState.packSortCol === col) {
      AppState.packSortDir = AppState.packSortDir === 'desc' ? 'asc' : 'desc';
    } else {
      AppState.packSortCol = col;
      AppState.packSortDir = 'desc';
    }
    this.render();
  },

  renderPackSortIndicator(col) {
    if (AppState.packSortCol !== col) {
      return `<span class="sort-icon-neutral">↕</span>`;
    }
    return `<span class="sort-icon-active">${AppState.packSortDir === 'desc' ? '↓' : '↑'}</span>`;
  },

  renderPackSizeMatrix(data) {
    let packs = [...(data.pack_sizes_full || [])];
    const sortCol = AppState.packSortCol || 'cases';
    const sortDir = AppState.packSortDir || 'desc';
    const mult = sortDir === 'asc' ? 1 : -1;

    packs.sort((a, b) => {
      let valA = a[sortCol];
      let valB = b[sortCol];
      if (typeof valA === 'string') {
        return (valA || '').localeCompare(valB || '') * mult;
      }
      return ((Number(valA) || 0) - (Number(valB) || 0)) * mult;
    });

    const totalCases = packs.reduce((acc, p) => acc + (p.cases || 0), 0);
    const totalMRP = packs.reduce((acc, p) => acc + (p.mrp || 0), 0);
    const totalBottles = packs.reduce((acc, p) => acc + (p.bottles || 0), 0);

    const mobileCardsHTML = `
      <div class="mobile-cards-view">
        ${packs.length === 0 ? AppComponents.renderEmptyState('No pack size records found', 'Try switching category filter or selecting another operating period.', Boolean(AppState.categoryFilter && AppState.categoryFilter !== 'ALL')) : packs.map((p, idx) => {
          const packName = p.size || p.pack_size || 'Unknown';
          return `
            <div class="mobile-entity-card">
              <div class="mobile-card-header">
                <div>
                  <div class="mobile-card-title">${AppUtils.escapeHtml(packName)}</div>
                  <div class="mobile-card-meta" style="margin-top:3px;">
                    ${AppComponents.renderCategoryBadge(p.category)}
                  </div>
                </div>
                <div class="mobile-card-stat">
                  <div class="mobile-stat-primary">${AppUtils.formatNumber(p.cases)} cs</div>
                  <div class="mobile-stat-secondary">${p.share_pct}% share</div>
                </div>
              </div>
              <div class="mobile-card-metrics-grid" style="margin-top:0.6rem;">
                <div>
                  <span class="m-metric-label">Loose Bottles</span>
                  <span class="m-metric-val">${AppUtils.formatInteger(p.bottles)} btls</span>
                </div>
                <div>
                  <span class="m-metric-label">Volume Share</span>
                  <span class="m-metric-val">${p.share_pct}%</span>
                </div>
                <div>
                  <span class="m-metric-label">Total Turnover</span>
                  <span class="m-metric-val" style="color:var(--accent-amber);">${AppUtils.formatCurrencyINR(p.mrp, true)}</span>
                </div>
              </div>
            </div>
          `;
        }).join('')}
      </div>
    `;

    const tableHTML = `
      <div class="data-table-container desktop-table-view">
        <div class="data-table-wrapper">
          <table class="data-table">
            <thead>
              <tr>
                <th style="width:36px;">#</th>
                <th class="th-sortable" data-action="sort-packs" data-col="size">Pack Format / Container Size ${this.renderPackSortIndicator('size')}</th>
                <th class="th-sortable" data-action="sort-packs" data-col="category">Category ${this.renderPackSortIndicator('category')}</th>
                <th class="th-sortable" style="text-align:right;" data-action="sort-packs" data-col="cases">Cases Moved ${this.renderPackSortIndicator('cases')}</th>
                <th class="th-sortable" style="text-align:right;" data-action="sort-packs" data-col="bottles">Loose Bottles ${this.renderPackSortIndicator('bottles')}</th>
                <th class="th-sortable" style="text-align:right;" data-action="sort-packs" data-col="share_pct">Volume Share ${this.renderPackSortIndicator('share_pct')}</th>
                <th class="th-sortable" style="text-align:right;" data-action="sort-packs" data-col="mrp">Total MRP (₹) ${this.renderPackSortIndicator('mrp')}</th>
              </tr>
            </thead>
            <tbody>
              ${packs.length === 0 ? `
                <tr><td colspan="7" style="padding:0;">${AppComponents.renderEmptyState('No pack size records found', 'Try switching category filter or selecting another operating period.', Boolean(AppState.categoryFilter && AppState.categoryFilter !== 'ALL'))}</td></tr>
              ` : packs.map((p, idx) => {
                const packName = p.size || p.pack_size || 'Unknown';
                return `
                  <tr>
                    <td class="num-tabular" style="color:var(--text-muted);font-size:0.75rem;">${idx + 1}</td>
                    <td style="font-weight:700;">${AppUtils.escapeHtml(packName)}</td>
                    <td>${AppComponents.renderCategoryBadge(p.category)}</td>
                    <td class="cell-num" style="text-align:right;font-weight:700;">${AppUtils.formatNumber(p.cases)}</td>
                    <td class="cell-num" style="text-align:right;color:var(--text-secondary);">${AppUtils.formatInteger(p.bottles)}</td>
                    <td class="cell-num" style="text-align:right;color:var(--text-muted);">${p.share_pct}%</td>
                    <td class="cell-num" style="text-align:right;font-weight:700;color:var(--accent-amber);">${AppUtils.formatCurrencyINR(p.mrp)}</td>
                  </tr>
                `;
              }).join('')}
            </tbody>
            <tfoot>
              <tr style="background:var(--bg-elevated);font-weight:700;border-top:1px solid var(--border-strong);">
                <td colspan="3" style="text-align:right;text-transform:uppercase;color:var(--text-muted);">Totals (${packs.length} Sizes):</td>
                <td class="cell-num" style="text-align:right;">${AppUtils.formatNumber(totalCases)}</td>
                <td class="cell-num" style="text-align:right;color:var(--text-secondary);">${AppUtils.formatInteger(totalBottles)}</td>
                <td></td>
                <td class="cell-num" style="text-align:right;color:var(--accent-amber);">${AppUtils.formatCurrencyINR(totalMRP)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    `;

    return mobileCardsHTML + tableHTML;
  },

  toggleBrandExpansion(brandName) {
    if (this.expandedBrands.has(brandName)) {
      this.expandedBrands.delete(brandName);
    } else {
      this.expandedBrands.add(brandName);
    }
    this.renderResultsOnly();
  },

  toggleAllExpansions() {
    if (this.expandedBrands.size > 0) {
      this.expandedBrands.clear();
      this.renderResultsOnly();
      return;
    }
    const visibleBrands = this.getFilteredBrands();
    const toExpand = visibleBrands.slice(0, 50);
    toExpand.forEach(b => this.expandedBrands.add(b.name));
    if (visibleBrands.length > 50) {
      AppUtils.showToast(`Expanded first 50 of ${visibleBrands.length} brands`, 'info');
    }
    this.renderResultsOnly();
  },

  attachDelegatedListeners(container) {
    if (container._delegatedProductListener) return;
    container._delegatedProductListener = true;

    // Delegated click handler
    container.addEventListener('click', (e) => {
      const target = e.target.closest('[data-action]');
      if (!target) return;
      const action = target.dataset.action;

      if (action === 'subview') {
        AppState.productSubView = target.dataset.sub;
        if (typeof window.syncStateToUrlHash === 'function') window.syncStateToUrlHash();
        WorkspaceProducts.render();
        const activeTab = container.querySelector('.segmented-subnav .seg-btn.active');
        if (activeTab && typeof activeTab.scrollIntoView === 'function') {
          activeTab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
      } else if (action === 'search-in-costing') {
        const qVal = target.dataset.query || AppState.productSearchQuery || '';
        AppState.costSearchQuery = qVal;
        AppState.costShowUnpriced = false;
        AppState.productSubView = 'costing';
        if (typeof window.syncStateToUrlHash === 'function') window.syncStateToUrlHash();
        WorkspaceProducts.render();
      } else if (action === 'brands-show-more') {
        WorkspaceProducts._brandDisplayLimit = (WorkspaceProducts._brandDisplayLimit || 100) + 100;
        WorkspaceProducts.renderBrandMatrixResults();
      } else if (action === 'brands-show-all') {
        WorkspaceProducts._brandDisplayLimit = 100000;
        WorkspaceProducts.renderBrandMatrixResults();
      } else if (action === 'cost-show-more') {
        WorkspaceProducts._costDisplayLimit = (WorkspaceProducts._costDisplayLimit || 60) + 60;
        WorkspaceProducts.renderCostingResults();
      } else if (action === 'cost-show-all') {
        WorkspaceProducts._costDisplayLimit = 100000;
        WorkspaceProducts.renderCostingResults();
      } else if (action === 'toggle-brand') {
        WorkspaceProducts.toggleBrandExpansion(target.dataset.name);
      } else if (action === 'inspect-brand') {
        e.preventDefault();
        window.inspectBrand(target.dataset.name);
      } else if (action === 'inspect-party') {
        e.preventDefault();
        window.inspectParty(target.dataset.name);
      } else if (action === 'sort') {
        WorkspaceProducts.setSort(target.dataset.col);
      } else if (action === 'sort-packs') {
        WorkspaceProducts.setPackSort(target.dataset.col);
      } else if (action === 'toggle-all-expansions') {
        WorkspaceProducts.toggleAllExpansions();
      } else if (action === 'clear-search') {
        AppState.productSearchQuery = '';
        const inp = document.getElementById('products-search-input');
        if (inp) {
          inp.value = '';
          const wrap = inp.closest('.search-box-wrap');
          if (wrap) wrap.classList.remove('has-value');
          inp.focus();
        }
        WorkspaceProducts.renderBrandMatrixResults();
      } else if (action === 'view-brand-indents') {
        e.preventDefault();
        const bName = target.dataset.brand;
        if (bName) {
          AppState.indentSearchQuery = bName;
          if (AppState.indentStatusTab === 'PICKLIST') {
            AppState.indentStatusTab = 'ALL';
          }
          window.switchWorkspace('indents');
        }
      } else if (action === 'copy-picklist') {
        let pickList = (AppState.movementData && AppState.movementData.pending_pick_list) || [];
        if (AppState.categoryFilter && AppState.categoryFilter !== 'ALL') {
          pickList = pickList.filter(item => item.category === AppState.categoryFilter);
        }
        const text = AppComponents.formatPickListText(pickList);
        AppUtils.copyToClipboard(text, 'Warehouse floor pick-list copied');
      } else if (action === 'print-picklist') {
        window.print();
      } else if (action === 'cost-unit-mode') {
        AppState.costUnitMode = target.dataset.unit || 'bottle';
        WorkspaceProducts.renderCostingResults();
      } else if (action === 'cost-toggle-unpriced') {
        AppState.costShowUnpriced = !AppState.costShowUnpriced;
        WorkspaceProducts.renderCostingResults();
      } else if (action === 'cost-sort') {
        const col = target.dataset.col;
        if (AppState.costSortCol === col) {
          AppState.costSortDir = AppState.costSortDir === 'desc' ? 'asc' : 'desc';
        } else {
          AppState.costSortCol = col;
          AppState.costSortDir = 'desc';
        }
        WorkspaceProducts.renderCostingResults();
      } else if (action === 'cost-clear-search') {
        AppState.costSearchQuery = '';
        const inp = document.getElementById('cost-search-input');
        if (inp) {
          inp.value = '';
          const wrap = inp.closest('.search-box-wrap');
          if (wrap) wrap.classList.remove('has-value');
          inp.focus();
        }
        WorkspaceProducts.renderCostingResults();
      } else if (action === 'cost-inspect') {
        WorkspaceProducts.inspectCostSku(target.dataset.sku);
      } else if (action === 'cost-open-add') {
        WorkspaceProducts.openCostEditModal(null);
      } else if (action === 'cost-open-edit') {
        e.stopPropagation();
        WorkspaceProducts.openCostEditModal(target.dataset.sku || null, target.dataset.unpriced === '1');
      } else if (action === 'cost-export-csv') {
        WorkspaceProducts.exportCostCatalogCSV();
      } else if (action === 'cost-harvest') {
        WorkspaceProducts.triggerPortalCostHarvest(target);
      } else if (action === 'cost-refresh') {
        WorkspaceProducts.ensureAndRenderCosting(true);
      }
    });

    container.addEventListener('change', (e) => {
      if (e.target.id === 'cost-pack-filter') {
        AppState.costPackFilter = e.target.value || 'ALL';
        WorkspaceProducts.renderCostingResults();
      }
    });

    container.addEventListener('search', (e) => {
      if (e.target.id === 'cost-search-input') {
        AppState.costSearchQuery = e.target.value;
        const wrap = e.target.closest('.search-box-wrap');
        if (wrap) wrap.classList.toggle('has-value', Boolean(e.target.value));
        clearTimeout(WorkspaceProducts._debounceTimer);
        WorkspaceProducts.renderCostingResults();
      }
    });

    // Debounced input handler for search (Fix 4)
    container.addEventListener('input', (e) => {
      if (e.target.id === 'products-search-input') {
        AppState.productSearchQuery = e.target.value;
        const wrap = e.target.closest('.search-box-wrap');
        if (wrap) {
          wrap.classList.toggle('has-value', Boolean(e.target.value));
        }
        clearTimeout(WorkspaceProducts._debounceTimer);
        WorkspaceProducts._debounceTimer = setTimeout(() => {
          WorkspaceProducts.renderBrandMatrixResults();
        }, 150);
      } else if (e.target.id === 'cost-search-input') {
        AppState.costSearchQuery = e.target.value;
        const wrap = e.target.closest('.search-box-wrap');
        if (wrap) {
          wrap.classList.toggle('has-value', Boolean(e.target.value));
        }
        clearTimeout(WorkspaceProducts._debounceTimer);
        WorkspaceProducts._debounceTimer = setTimeout(() => {
          WorkspaceProducts.renderCostingResults();
        }, 120);
      }
    });
  },

  // =========================================================================
  // AUTHORITATIVE COSTING & RATES VIEW (printindent Basic Bond Billing + MRP)
  // =========================================================================
  _costDisplayLimit: 60,
  _costLastScopeKey: null,
  _costLastKpiKey: null,

  renderCostingShell() {
    this._costLastKpiKey = null;
    return `
      <div id="costing-workspace-root" class="costing-workspace-root">
        <div id="costing-kpi-strip" class="costing-kpi-strip"></div>
        <div class="cost-command-bar">
          <div class="search-box-wrap cost-search-wrap ${AppState.costSearchQuery ? 'has-value' : ''}">
            <svg class="search-icon-svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
              <circle cx="11" cy="11" r="8"></circle>
              <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
            </svg>
            <input
              type="search"
              id="cost-search-input"
              class="search-input"
              inputmode="search"
              enterkeyhint="search"
              autocomplete="off"
              autocorrect="off"
              spellcheck="false"
              placeholder="Search brand, code (e.g. 1534), pack..."
              value="${AppUtils.escapeHtml(AppState.costSearchQuery || '')}"
            />
            <button type="button" class="search-clear-btn" data-action="cost-clear-search" aria-label="Clear search">✕</button>
            <span class="search-kbd-hint">/</span>
          </div>

          <div class="cost-toolbar-controls">
            <div class="cost-primary-filters">
              <div class="cost-unit-toggle" role="tablist" aria-label="Costing unit">
                <button type="button" class="cost-unit-btn ${(AppState.costUnitMode || 'bottle') === 'bottle' ? 'active' : ''}" data-action="cost-unit-mode" data-unit="bottle">Per Bottle</button>
                <button type="button" class="cost-unit-btn ${AppState.costUnitMode === 'case' ? 'active' : ''}" data-action="cost-unit-mode" data-unit="case">Per Case</button>
              </div>
              <select id="cost-pack-filter" class="trucks-toolbar-select cost-pack-select" aria-label="Filter by pack size">
                <option value="ALL">All Packs</option>
              </select>
            </div>
            <div class="cost-secondary-actions">
              <button type="button" id="cost-unpriced-toggle-btn" class="action-btn ${AppState.costShowUnpriced ? 'active' : ''}" data-action="cost-toggle-unpriced">
                Missing Costs
              </button>
              <button type="button" class="action-btn" data-action="cost-open-add" style="background:var(--accent-amber);color:#090B10;font-weight:700;border:none;">+ Add Rate</button>
              <button type="button" class="action-btn" data-action="cost-refresh" title="Pull latest harvested costs from cloud data-store">Sync</button>
              <button type="button" class="action-btn" data-action="cost-harvest" title="Harvest printindent Basic & MRP from Assam Excise Portal without touching backups">Harvest Costs</button>
              <button type="button" class="action-btn" data-action="cost-export-csv" title="Download full Costing Sheet CSV">CSV</button>
            </div>
          </div>
        </div>
        <div id="costing-results-container"></div>
      </div>
    `;
  },

  async ensureAndRenderCosting(force = false) {
    const resEl = document.getElementById('costing-results-container');
    if (resEl && (!AppState.costCatalogData || force)) {
      resEl.innerHTML = (typeof AppComponents !== 'undefined' && AppComponents.renderSkeleton)
        ? AppComponents.renderSkeleton('table')
        : `<div style="text-align:center;padding:3rem;color:var(--text-muted);">Loading Cost Catalog…</div>`;
    }
    try {
      await AppAPI.fetchCostCatalog(force);
      this.renderCostingResults();
    } catch (err) {
      if (resEl) {
        resEl.innerHTML = `<div class="surface-panel" style="padding:2rem;text-align:center;color:var(--status-danger);">Failed to load cost catalog: ${AppUtils.escapeHtml(err.message)}</div>`;
      }
    }
  },

  renderCostSortInd(col) {
    if (AppState.costSortCol !== col) return `<span class="sort-icon-neutral">↕</span>`;
    return `<span class="sort-icon-active">${AppState.costSortDir === 'desc' ? '↓' : '↑'}</span>`;
  },

  renderCostingResults() {
    const kpiEl = document.getElementById('costing-kpi-strip');
    const resEl = document.getElementById('costing-results-container');
    const packSel = document.getElementById('cost-pack-filter');
    const unpricedBtn = document.getElementById('cost-unpriced-toggle-btn');
    if (!resEl) return;

    const catalog = AppState.costCatalogData;
    if (!catalog) return;

    const unitMode = AppState.costUnitMode || 'bottle';
    const isCase = unitMode === 'case';
    const catFilter = AppState.categoryFilter || 'ALL';
    const q = (AppState.costSearchQuery || '').trim().toLowerCase();
    const packFilter = AppState.costPackFilter || 'ALL';
    const sum = catalog.summary || {};

    // Update toggle button states
    document.querySelectorAll('.cost-unit-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.unit === unitMode);
    });
    if (unpricedBtn) {
      const unpCount = (catalog.unpriced_active_skus || []).length;
      unpricedBtn.classList.toggle('active', Boolean(AppState.costShowUnpriced));
      unpricedBtn.textContent = AppState.costShowUnpriced
        ? `Showing Missing (${unpCount})`
        : `Missing Costs (${unpCount})`;
    }

    // Populate pack filter options & 4 KPI cards ONLY when catalog/unit changes (never on search keystrokes)
    const allItems = catalog.items || [];
    const kpiKey = `${catalog.updated_at || ''}|${unitMode}|${allItems.length}|${sum.unpriced_active_count || 0}|${packFilter}`;
    if (this._costLastKpiKey !== kpiKey) {
      this._costLastKpiKey = kpiKey;

      if (packSel) {
        const packs = [...new Set(allItems.map(it => it.pack_size).filter(Boolean))].sort();
        const curVal = packFilter;
        packSel.innerHTML = `<option value="ALL">All Packs (${packs.length})</option>` +
          packs.map(p => `<option value="${AppUtils.escapeHtml(p)}" ${curVal === p ? 'selected' : ''}>${AppUtils.escapeHtml(p)}</option>`).join('');
      }

      if (kpiEl) {
        const avgBasic = isCase
          ? (allItems.length ? allItems.reduce((s, x) => s + Number(x.basic_per_case || 0), 0) / allItems.length : 0)
          : Number(sum.avg_basic_per_bottle || 0);
        const avgMrp = isCase
          ? (allItems.length ? allItems.reduce((s, x) => s + Number(x.mrp_per_case || 0), 0) / allItems.length : 0)
          : Number(sum.avg_mrp_per_bottle || 0);

        kpiEl.innerHTML = `
          <div class="kpi-grid-4" style="margin-bottom:0.85rem;">
            <div class="kpi-surface-card">
              <div class="kpi-header">
                <span class="kpi-title">Priced SKUs</span>
                <span class="badge-subtle num-tabular">${Number(sum.coverage_pct || 0).toFixed(0)}% 30d</span>
              </div>
              <div class="kpi-value-row">
                <span class="kpi-value num-tabular">${AppUtils.formatInteger(sum.total_skus || 0)}</span>
                <span class="kpi-unit">SKUs</span>
              </div>
              <div class="kpi-subtitle">
                <span>IMFL ${sum.imfl_count || 0} · Beer ${sum.beer_count || 0} · CS ${sum.cs_count || 0}</span>
              </div>
            </div>

            <div class="kpi-surface-card">
              <div class="kpi-header">
                <span class="kpi-title">Avg Bond Basic</span>
                <span class="badge-subtle">${isCase ? '/ Case' : '/ Btl'}</span>
              </div>
              <div class="kpi-value-row">
                <span class="kpi-value num-tabular" style="color:var(--accent-amber);">₹${AppUtils.formatNumber(avgBasic, 2)}</span>
              </div>
              <div class="kpi-subtitle">
                <span>Ex-bond basic billing price</span>
              </div>
            </div>

            <div class="kpi-surface-card">
              <div class="kpi-header">
                <span class="kpi-title">Avg Retail MRP</span>
                <span class="badge-subtle">${isCase ? '/ Case' : '/ Btl'}</span>
              </div>
              <div class="kpi-value-row">
                <span class="kpi-value num-tabular" style="color:var(--status-success);">₹${AppUtils.formatNumber(avgMrp, 2)}</span>
              </div>
              <div class="kpi-subtitle">
                <span>Official printindent MRP</span>
              </div>
            </div>

            <div class="kpi-surface-card">
              <div class="kpi-header">
                <span class="kpi-title">Excise Tax Share</span>
                ${sum.price_changes_count > 0 ? `<span class="badge-subtle">${sum.price_changes_count} rev</span>` : `<span class="badge-subtle">Tax / MRP</span>`}
              </div>
              <div class="kpi-value-row">
                <span class="kpi-value num-tabular">${Number(sum.avg_tax_share_pct || 0).toFixed(1)}%</span>
                <span class="kpi-unit">of MRP</span>
              </div>
              <div class="kpi-subtitle">
                <span>${sum.unpriced_active_count > 0 ? `${sum.unpriced_active_count} active awaiting harvest` : 'All active SKUs costed'}</span>
              </div>
            </div>
          </div>
        `;
      }
    }

    // Update Costing subnav tab count badge if present
    const costTabBtn = document.querySelector('#workspace-products-content .seg-btn[data-sub="costing"]');
    if (costTabBtn && sum.total_skus !== undefined) {
      costTabBtn.innerHTML = `<span class="seg-full">Costing &amp; Rates (${sum.total_skus})</span><span class="seg-short">Costing (${sum.total_skus})</span>`;
    }

    // Mode B: Show Unpriced Active SKUs (from last 30 days)
    const qTokens = q ? q.split(/\s+/).filter(Boolean) : [];
    if (AppState.costShowUnpriced) {
      let unp = (catalog.unpriced_active_skus || []).filter(u => {
        if (catFilter !== 'ALL' && u.category !== catFilter) return false;
        if (packFilter !== 'ALL' && u.pack_size !== packFilter) return false;
        if (qTokens.length) {
          const hay = `${u.product_name || ''} ${u.pack_size || ''} ${u.size_ml || ''} ${u.sample_indent || ''}`.toLowerCase();
          if (!qTokens.every(tok => hay.includes(tok))) return false;
        }
        return true;
      });

      if (!unp.length) {
        resEl.innerHTML = `<div class="surface-panel">${AppComponents.renderEmptyState('All matching active SKUs are costed', 'Every active SKU in this filter already has Basic & MRP pricing.', false)}</div>`;
        return;
      }

      const mobUnp = `
        <div class="mobile-cards-view">
          ${unp.map(u => `
            <div class="mobile-entity-card">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
                <div style="min-width:0;">
                  <div class="mobile-card-title">${AppUtils.escapeHtml(u.product_name)}</div>
                  <div class="mobile-card-meta" style="margin-top:4px;">
                    ${AppComponents.renderCategoryBadge(u.category)}
                    <span class="pack-pill pack-pill-xs">${AppUtils.escapeHtml(u.pack_size || u.size_ml)}</span>
                    <span class="num-tabular" style="font-size:0.74rem;color:var(--text-muted);">${AppUtils.formatNumber(u.volume_30d_cases)} cs (30d)</span>
                  </div>
                </div>
                <button type="button" class="action-btn" data-action="cost-open-edit" data-sku="${AppUtils.escapeHtml(u.sku_key)}" data-unpriced="1" style="background:var(--accent-amber);color:#090B10;font-weight:700;border:none;padding:5px 10px;font-size:0.74rem;">+ Set Rate</button>
              </div>
            </div>
          `).join('')}
        </div>
      `;

      const deskUnp = `
        <div class="data-table-container desktop-table-view">
          <div class="data-table-wrapper">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Brand / SKU (Active in Last 30d, Awaiting Print-Indent Cost)</th>
                  <th>Category</th>
                  <th>Pack</th>
                  <th style="text-align:right;">30d Volume</th>
                  <th>Sample Indent</th>
                  <th style="text-align:right;">Action</th>
                </tr>
              </thead>
              <tbody>
                ${unp.map(u => `
                  <tr>
                    <td style="font-weight:600;">${AppUtils.escapeHtml(u.product_name)}</td>
                    <td>${AppComponents.renderCategoryBadge(u.category)}</td>
                    <td><span class="pack-pill">${AppUtils.escapeHtml(u.pack_size || u.size_ml)}</span></td>
                    <td class="cell-num" style="text-align:right;font-weight:700;">${AppUtils.formatNumber(u.volume_30d_cases)} cs</td>
                    <td class="num-tabular" style="font-size:0.78rem;color:var(--text-muted);">${AppUtils.escapeHtml(u.sample_indent || '—')}</td>
                    <td style="text-align:right;">
                      <button type="button" class="action-btn" data-action="cost-open-edit" data-sku="${AppUtils.escapeHtml(u.sku_key)}" data-unpriced="1" style="padding:3px 10px;font-size:0.74rem;font-weight:700;">+ Set Cost</button>
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;
      resEl.innerHTML = mobUnp + deskUnp;
      return;
    }

    // Mode A: Priced Master Costing Sheet (multi-word tokenized search across brand, code, pack, ml, type)
    let filtered = allItems.filter(it => {
      if (catFilter !== 'ALL' && it.category !== catFilter) return false;
      if (packFilter !== 'ALL' && it.pack_size !== packFilter) return false;
      if (qTokens.length) {
        const hay = `${it.product_name || ''} ${it.canonical_brand || ''} ${it.brand_code || ''} ${it.pack_size || ''} ${it.size_ml || ''} ${it.excise_category || ''} ${it.product_type || ''}`.toLowerCase();
        if (!qTokens.every(tok => hay.includes(tok))) return false;
      }
      return true;
    });

    const sortCol = AppState.costSortCol || 'volume_30d_cases';
    const mult = (AppState.costSortDir === 'asc') ? 1 : -1;
    filtered.sort((a, b) => {
      const va = a[sortCol];
      const vb = b[sortCol];
      if (typeof va === 'string' || typeof vb === 'string') {
        return String(va || '').localeCompare(String(vb || '')) * mult;
      }
      return (Number(va || 0) - Number(vb || 0)) * mult;
    });

    if (!filtered.length) {
      resEl.innerHTML = `<div class="surface-panel">${AppComponents.renderEmptyState(
        'No priced SKUs match your filters',
        'Click "Harvest Costs" to scrape official printindent costs from the Assam Excise portal, or click "+ Add Rate" to enter one.',
        Boolean(q || packFilter !== 'ALL' || catFilter !== 'ALL')
      )}</div>`;
      return;
    }

    this._lastCostKeys = filtered.map(it => it.sku_key);
    const scopeKey = `${catFilter}|${packFilter}|${q}|${sortCol}|${AppState.costSortDir}`;
    if (this._costLastScopeKey !== scopeKey) {
      this._costLastScopeKey = scopeKey;
      this._costDisplayLimit = 60;
    }

    const fmtRs = (v) => `₹${AppUtils.formatNumber(v || 0, 2)}`;
    const basicKey = isCase ? 'basic_per_case' : 'basic_per_bottle';
    const avKey = isCase ? 'ad_valorem_per_case' : 'ad_valorem_per_bottle';
    const vatKey = isCase ? 'vat_per_case' : 'vat_per_bottle';
    const tpfKey = isCase ? 'tpf_per_case' : 'tpf_per_bottle';
    const landedKey = isCase ? 'landed_per_case' : 'landed_per_bottle';
    const mrpKey = isCase ? 'mrp_per_case' : 'mrp_per_bottle';

    const limit = this._costDisplayLimit || 60;
    const displayed = filtered.slice(0, limit);
    const remaining = filtered.length - displayed.length;

    const matchBannerHTML = q ? `
      <div class="cost-search-meta-bar num-tabular">
        <span>Found <strong>${filtered.length}</strong> ${filtered.length === 1 ? 'SKU' : 'SKUs'} matching "${AppUtils.escapeHtml(q)}"</span>
        <span>${isCase ? 'Per Case' : 'Per Bottle'}</span>
      </div>
    ` : '';

    const mobileCardsHTML = `
      <div class="mobile-cards-view">
        ${matchBannerHTML}
        ${displayed.map(it => {
          const bpc = it.bpc || 12;
          const marginVal = isCase ? (Number(it.retail_margin_per_bottle || 0) * bpc) : Number(it.retail_margin_per_bottle || 0);
          return `
            <div class="mobile-entity-card cost-mob-card" data-action="cost-inspect" data-sku="${AppUtils.escapeHtml(it.sku_key)}" style="cursor:pointer;">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
                <div style="min-width:0;flex:1;">
                  <div class="mobile-card-title">${AppUtils.escapeHtml(it.product_name)}</div>
                  <div class="mobile-card-meta" style="margin-top:4px;">
                    ${it.brand_code ? `<span class="cost-code-pill num-tabular">#${AppUtils.escapeHtml(it.brand_code)}</span>` : ''}
                    <span class="pack-pill pack-pill-xs">${AppUtils.escapeHtml(it.pack_size || it.size_ml)}</span>
                    ${AppComponents.renderCategoryBadge(it.category)}
                    ${it.product_type ? `<span class="cost-type-tag">${AppUtils.escapeHtml(it.product_type)}</span>` : ''}
                  </div>
                </div>
                <div class="num-tabular" style="text-align:right;flex-shrink:0;">
                  <div style="font-size:0.65rem;text-transform:uppercase;color:var(--text-muted);font-weight:700;">Bond Basic</div>
                  <div style="font-size:1.05rem;font-weight:800;color:var(--accent-amber);">${fmtRs(it[basicKey])}</div>
                  <div style="font-size:0.72rem;color:var(--status-success);font-weight:700;">MRP ${fmtRs(it[mrpKey])}</div>
                </div>
              </div>
              <div class="cost-mob-grid num-tabular">
                <div><span>Ad Val</span><strong>${fmtRs(it[avKey])}</strong></div>
                <div><span>VAT</span><strong>${fmtRs(it[vatKey])}</strong></div>
                <div><span>TPF</span><strong>${fmtRs(it[tpfKey])}</strong></div>
                <div><span>Landed</span><strong>${fmtRs(it[landedKey])}</strong></div>
              </div>
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:6px;padding-top:6px;border-top:1px solid var(--border-hairline);font-size:0.73rem;color:var(--text-muted);">
                <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">Margin: <strong style="color:var(--text-primary);">${fmtRs(marginVal)} (${Number(it.retail_margin_pct || 0).toFixed(1)}%)</strong></span>
                <div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
                  <span class="num-tabular">${it.volume_30d_cases > 0 ? `${AppUtils.formatNumber(it.volume_30d_cases)} cs` : (it.last_seen_date || '')}</span>
                  <button type="button" class="action-btn cost-mob-edit-btn" data-action="cost-open-edit" data-sku="${AppUtils.escapeHtml(it.sku_key)}">Edit</button>
                </div>
              </div>
            </div>
          `;
        }).join('')}
      </div>
    `;

    const tableHTML = `
      <div class="data-table-container desktop-table-view">
        <div class="data-table-wrapper">
          <table class="data-table cost-master-table">
            <thead>
              <tr>
                <th class="th-sortable col-sticky" data-action="cost-sort" data-col="product_name">Brand &amp; Code ${this.renderCostSortInd('product_name')}</th>
                <th>Pack</th>
                <th class="th-sortable" style="text-align:right;" data-action="cost-sort" data-col="${basicKey}" title="Bond billing price (Basic ÷ bottles${isCase ? ' × BPC' : ''})">
                  Bond Basic (${isCase ? '/cs' : '/btl'}) ${this.renderCostSortInd(basicKey)}
                </th>
                <th class="th-sortable" style="text-align:right;" data-action="cost-sort" data-col="${avKey}">Ad Valorem ${this.renderCostSortInd(avKey)}</th>
                <th class="th-sortable" style="text-align:right;" data-action="cost-sort" data-col="${vatKey}">VAT ${this.renderCostSortInd(vatKey)}</th>
                <th style="text-align:right;">TPF</th>
                <th class="th-sortable" style="text-align:right;" data-action="cost-sort" data-col="${landedKey}" title="Basic + Ad Valorem + VAT + TPF">Landed ${this.renderCostSortInd(landedKey)}</th>
                <th class="th-sortable" style="text-align:right;" data-action="cost-sort" data-col="${mrpKey}">Retail MRP (${isCase ? '/cs' : '/btl'}) ${this.renderCostSortInd(mrpKey)}</th>
                <th class="th-sortable" style="text-align:right;" data-action="cost-sort" data-col="retail_margin_pct">Margin ${this.renderCostSortInd('retail_margin_pct')}</th>
                <th class="th-sortable" style="text-align:right;" data-action="cost-sort" data-col="volume_30d_cases">30d Vol ${this.renderCostSortInd('volume_30d_cases')}</th>
                <th style="text-align:right;width:64px;">Edit</th>
              </tr>
            </thead>
            <tbody>
              ${displayed.map(it => {
                const bpc = it.bpc || 12;
                const marginVal = isCase ? (Number(it.retail_margin_per_bottle || 0) * bpc) : Number(it.retail_margin_per_bottle || 0);
                return `
                  <tr class="clickable-row" data-action="cost-inspect" data-sku="${AppUtils.escapeHtml(it.sku_key)}">
                    <td class="col-sticky cost-brand-cell">
                      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                        ${it.brand_code ? `<span class="cost-code-pill num-tabular">${AppUtils.escapeHtml(it.brand_code)}</span>` : ''}
                        <span style="font-weight:700;color:var(--text-primary);">${AppUtils.escapeHtml(it.product_name)}</span>
                        ${it.has_price_change ? `<span class="brand-variant-pill" title="Price revision recorded in history">Revised</span>` : ''}
                      </div>
                      <div style="display:flex;align-items:center;gap:6px;margin-top:3px;font-size:0.72rem;color:var(--text-muted);">
                        ${AppComponents.renderCategoryBadge(it.category)}
                        ${it.excise_category ? `<span>${AppUtils.escapeHtml(it.excise_category)}</span>` : ''}
                        ${it.product_type ? `<span>• ${AppUtils.escapeHtml(it.product_type)}</span>` : ''}
                      </div>
                    </td>
                    <td><span class="pack-pill">${AppUtils.escapeHtml(it.pack_size || it.size_ml)}</span></td>
                    <td class="cell-num" style="text-align:right;font-weight:800;color:var(--accent-amber);">${fmtRs(it[basicKey])}</td>
                    <td class="cell-num" style="text-align:right;color:var(--text-secondary);">${fmtRs(it[avKey])}</td>
                    <td class="cell-num" style="text-align:right;color:var(--text-secondary);">${fmtRs(it[vatKey])}</td>
                    <td class="cell-num" style="text-align:right;color:var(--text-muted);">${fmtRs(it[tpfKey])}</td>
                    <td class="cell-num" style="text-align:right;font-weight:600;">${fmtRs(it[landedKey])}</td>
                    <td class="cell-num" style="text-align:right;font-weight:800;color:var(--status-success);">${fmtRs(it[mrpKey])}</td>
                    <td class="cell-num" style="text-align:right;">
                      <div style="font-weight:600;">${fmtRs(marginVal)}</div>
                      <div style="font-size:0.7rem;color:var(--text-muted);">${Number(it.retail_margin_pct || 0).toFixed(1)}%</div>
                    </td>
                    <td class="cell-num" style="text-align:right;">
                      ${it.volume_30d_cases > 0 ? `
                        <div style="font-weight:700;">${AppUtils.formatNumber(it.volume_30d_cases)} cs</div>
                        <div style="font-size:0.7rem;color:var(--accent-amber);">${AppUtils.formatCurrencyINR(it.billing_30d_basic, true)}</div>
                      ` : `<span style="color:var(--text-muted);">—</span>`}
                    </td>
                    <td style="text-align:right;" onclick="event.stopPropagation();">
                      <button type="button" class="action-btn" style="padding:3px 8px;font-size:0.72rem;" data-action="cost-open-edit" data-sku="${AppUtils.escapeHtml(it.sku_key)}">Edit</button>
                    </td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;

    const loadMoreHTML = remaining > 0 ? `
      <div style="display:flex;align-items:center;justify-content:center;gap:0.65rem;flex-wrap:wrap;padding:0.85rem 1rem;margin-top:0.6rem;background:var(--bg-surface);border:1px solid var(--border-hairline);border-radius:var(--radius-md);">
        <span class="num-tabular" style="font-size:0.8rem;color:var(--text-muted);">Showing ${displayed.length} of ${filtered.length} SKUs</span>
        <button type="button" class="action-btn" data-action="cost-show-more">Show Next ${Math.min(60, remaining)}</button>
        <button type="button" class="action-btn" data-action="cost-show-all">Show All (${filtered.length})</button>
      </div>
    ` : '';

    resEl.innerHTML = mobileCardsHTML + tableHTML + loadMoreHTML;
  },

  inspectCostSku(skuKey) {
    const items = (AppState.costCatalogData && AppState.costCatalogData.items) || [];
    const it = items.find(x => x.sku_key === skuKey);
    if (!it) return;

    AppState.drawerItem = it;
    AppState.drawerType = 'cost_sku';

    const titleEl = document.getElementById('drawer-title');
    const subEl = document.getElementById('drawer-subtitle');
    const bodyEl = document.getElementById('drawer-body');
    if (!bodyEl) return;

    if (titleEl) titleEl.textContent = it.product_name;
    if (subEl) {
      const parts = [];
      if (it.brand_code) parts.push(`Code ${it.brand_code}`);
      if (it.pack_size) parts.push(it.pack_size);
      if (it.excise_category) parts.push(it.excise_category);
      if (it.product_type) parts.push(it.product_type);
      subEl.textContent = parts.join(' • ');
    }

    const mrp = Number(it.mrp_per_bottle || 0);
    const denom = mrp > 0 ? mrp : Math.max(Number(it.landed_per_bottle || 0), 1);
    const pBasic = Math.max(0, Math.min(100, (Number(it.basic_per_bottle || 0) / denom) * 100));
    const pAv = Math.max(0, Math.min(100, (Number(it.ad_valorem_per_bottle || 0) / denom) * 100));
    const pVat = Math.max(0, Math.min(100, (Number(it.vat_per_bottle || 0) / denom) * 100));
    const pTpf = Math.max(0, Math.min(100, (Number(it.tpf_per_bottle || 0) / denom) * 100));
    const pMargin = Math.max(0, 100 - (pBasic + pAv + pVat + pTpf));
    const fmt = (v) => `₹${AppUtils.formatNumber(v || 0, 2)}`;
    const bpc = it.bpc || 12;
    const hist = it.price_history || [];

    bodyEl.innerHTML = `
      <div class="drawer-action-bar">
        <button type="button" class="action-btn" onclick="WorkspaceProducts.openCostEditModal('${AppUtils.escapeHtml(it.sku_key)}')" style="background:var(--accent-amber);color:#090B10;font-weight:700;border:none;">Edit Cost / Rate</button>
        <button type="button" class="action-btn" onclick="WorkspaceProducts.copyCostSummary('${AppUtils.escapeHtml(it.sku_key)}')">Copy Cost Brief</button>
      </div>

      <div class="cost-waterfall-card">
        <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:8px;">
          <span class="drawer-section-title" style="margin:0;">MRP Cost Breakdown (Per Bottle)</span>
          <span class="num-tabular" style="font-weight:800;color:var(--status-success);font-size:1rem;">MRP ${fmt(it.mrp_per_bottle)}</span>
        </div>
        <div class="cost-waterfall-bar">
          <div class="cw-seg cw-basic" style="width:${pBasic.toFixed(1)}%;" title="Bond Basic ${pBasic.toFixed(1)}%"></div>
          <div class="cw-seg cw-av" style="width:${pAv.toFixed(1)}%;" title="Ad Valorem ${pAv.toFixed(1)}%"></div>
          <div class="cw-seg cw-vat" style="width:${pVat.toFixed(1)}%;" title="VAT ${pVat.toFixed(1)}%"></div>
          <div class="cw-seg cw-tpf" style="width:${Math.max(pTpf, 0.8).toFixed(1)}%;" title="TPF ${pTpf.toFixed(1)}%"></div>
          <div class="cw-seg cw-margin" style="width:${pMargin.toFixed(1)}%;" title="Margin ${pMargin.toFixed(1)}%"></div>
        </div>
        <div class="cost-waterfall-legend num-tabular">
          <span><i class="cw-dot cw-basic"></i>Basic ${pBasic.toFixed(1)}%</span>
          <span><i class="cw-dot cw-av"></i>Ad Val ${pAv.toFixed(1)}%</span>
          <span><i class="cw-dot cw-vat"></i>VAT ${pVat.toFixed(1)}%</span>
          <span><i class="cw-dot cw-tpf"></i>TPF ${pTpf.toFixed(1)}%</span>
          <span><i class="cw-dot cw-margin"></i>Margin ${pMargin.toFixed(1)}%</span>
        </div>
      </div>

      <div class="drawer-section" style="margin-top:1rem;">
        <div class="drawer-section-title">Per Bottle vs Per Case (${bpc} btls/cs)</div>
        <div class="cost-drawer-table-wrap">
        <table class="data-table cost-drawer-table" style="font-size:0.82rem;">
          <thead>
            <tr>
              <th>Component</th>
              <th style="text-align:right;">Per Bottle</th>
              <th style="text-align:right;">Per Case (${bpc})</th>
            </tr>
          </thead>
          <tbody class="num-tabular">
            <tr style="background:rgba(245,158,11,0.08);">
              <td style="font-weight:700;color:var(--accent-amber);">Bond Billing (Basic)</td>
              <td style="text-align:right;font-weight:800;color:var(--accent-amber);">${fmt(it.basic_per_bottle)}</td>
              <td style="text-align:right;font-weight:800;color:var(--accent-amber);">${fmt(it.basic_per_case)}</td>
            </tr>
            <tr>
              <td>Ad Valorem Levy</td>
              <td style="text-align:right;">${fmt(it.ad_valorem_per_bottle)}</td>
              <td style="text-align:right;">${fmt(it.ad_valorem_per_case)}</td>
            </tr>
            <tr>
              <td>VAT Amount</td>
              <td style="text-align:right;">${fmt(it.vat_per_bottle)}</td>
              <td style="text-align:right;">${fmt(it.vat_per_case)}</td>
            </tr>
            <tr>
              <td>TPF Amount</td>
              <td style="text-align:right;">${fmt(it.tpf_per_bottle)}</td>
              <td style="text-align:right;">${fmt(it.tpf_per_case)}</td>
            </tr>
            <tr style="border-top:1px solid var(--border-strong);font-weight:700;">
              <td>Landed (Basic + Taxes)</td>
              <td style="text-align:right;">${fmt(it.landed_per_bottle)}</td>
              <td style="text-align:right;">${fmt(it.landed_per_case)}</td>
            </tr>
            <tr style="background:rgba(16,185,129,0.08);font-weight:800;">
              <td style="color:var(--status-success);">Official Retail MRP</td>
              <td style="text-align:right;color:var(--status-success);">${fmt(it.mrp_per_bottle)}</td>
              <td style="text-align:right;color:var(--status-success);">${fmt(it.mrp_per_case)}</td>
            </tr>
            <tr>
              <td style="color:var(--text-muted);">Retail Margin (${Number(it.retail_margin_pct || 0).toFixed(1)}%)</td>
              <td style="text-align:right;">${fmt(it.retail_margin_per_bottle)}</td>
              <td style="text-align:right;">${fmt(Number(it.retail_margin_per_bottle || 0) * bpc)}</td>
            </tr>
          </tbody>
        </table>
        </div>
      </div>

      <div class="drawer-section" style="margin-top:1rem;">
        <div class="drawer-section-title">30-Day Bond Impact &amp; Source</div>
        <div class="detail-key-value-grid">
          <div class="kv-item"><span class="kv-key">30d Volume</span><span class="kv-val num-tabular">${AppUtils.formatNumber(it.volume_30d_cases || 0)} cs</span></div>
          <div class="kv-item"><span class="kv-key">Est. 30d Basic Billing</span><span class="kv-val num-tabular" style="color:var(--accent-amber);">${AppUtils.formatCurrencyINR(it.billing_30d_basic || 0, true)}</span></div>
          <div class="kv-item"><span class="kv-key">Last Indent</span><span class="kv-val num-tabular" style="font-size:0.78rem;">${AppUtils.escapeHtml(it.last_indent_number || '—')}</span></div>
          <div class="kv-item"><span class="kv-key">Last Verified</span><span class="kv-val num-tabular">${AppUtils.escapeHtml(it.last_seen_date || '—')}</span></div>
        </div>
      </div>

      ${hist.length > 0 ? `
        <div class="drawer-section" style="margin-top:1rem;">
          <div class="drawer-section-title">Price History (${hist.length})</div>
          <div style="display:flex;flex-direction:column;gap:5px;">
            ${[...hist].reverse().map(h => `
              <div style="display:flex;justify-content:space-between;align-items:center;padding:6px 8px;background:var(--bg-elevated);border:1px solid var(--border-hairline);border-radius:var(--radius-sm);font-size:0.78rem;" class="num-tabular">
                <span><strong>${AppUtils.escapeHtml(h.date || '')}</strong> <span style="color:var(--text-muted);margin-left:4px;">${AppUtils.escapeHtml(h.indent_number || '')}</span></span>
                <span>Basic <strong style="color:var(--accent-amber);">₹${AppUtils.formatNumber(h.basic_per_bottle, 2)}</strong> · MRP <strong style="color:var(--status-success);">₹${AppUtils.formatNumber(h.mrp_per_bottle, 0)}</strong></span>
              </div>
            `).join('')}
          </div>
        </div>
      ` : ''}
    `;

    window.openDrawer(true);
  },

  copyCostSummary(skuKey) {
    const items = (AppState.costCatalogData && AppState.costCatalogData.items) || [];
    const it = items.find(x => x.sku_key === skuKey);
    if (!it) return;
    const text = [
      `*${it.product_name}* (${it.pack_size || it.size_ml}${it.brand_code ? ` · Code ${it.brand_code}` : ''})`,
      `• Bond Basic: ₹${AppUtils.formatNumber(it.basic_per_bottle, 2)}/btl (₹${AppUtils.formatNumber(it.basic_per_case, 2)}/cs)`,
      `• Taxes (Ad Val + VAT + TPF): ₹${AppUtils.formatNumber(it.total_tax_per_bottle, 2)}/btl`,
      `• Landed: ₹${AppUtils.formatNumber(it.landed_per_bottle, 2)}/btl`,
      `• Retail MRP: ₹${AppUtils.formatNumber(it.mrp_per_bottle, 2)}/btl (₹${AppUtils.formatNumber(it.mrp_per_case, 2)}/cs)`
    ].join('\n');
    AppUtils.copyToClipboard(text, 'SKU cost brief copied');
  },

  openCostEditModal(skuKey = null, isUnpriced = false) {
    const dlg = document.getElementById('cost-edit-dialog');
    const body = document.getElementById('cost-edit-dialog-body');
    if (!dlg || !body) return;

    let item = null;
    if (skuKey && AppState.costCatalogData) {
      const list = isUnpriced ? (AppState.costCatalogData.unpriced_active_skus || []) : (AppState.costCatalogData.items || []);
      item = list.find(x => x.sku_key === skuKey) || null;
    }

    body.innerHTML = `
      <form id="cost-edit-form" onsubmit="WorkspaceProducts.submitCostEditForm(event)">
        <div class="cockpit-form-grid">
          <div style="grid-column:1 / -1;">
            <label class="truck-doc-edit-lbl" for="ce-name">Product Description *</label>
            <input type="text" id="ce-name" class="search-input" required placeholder="e.g. CHERRAPUNJI EASTERN CRAFT GIN" value="${AppUtils.escapeHtml(item ? item.product_name : '')}" />
          </div>
          <div>
            <label class="truck-doc-edit-lbl" for="ce-code">Brand Code</label>
            <input type="text" id="ce-code" class="search-input" placeholder="e.g. 1534" value="${AppUtils.escapeHtml(item ? (item.brand_code || '') : '')}" />
          </div>
          <div>
            <label class="truck-doc-edit-lbl" for="ce-cat">Category</label>
            <select id="ce-cat" class="search-input">
              <option value="IMFL" ${(item && item.category === 'IMFL') || !item ? 'selected' : ''}>IMFL</option>
              <option value="BEER" ${item && item.category === 'BEER' ? 'selected' : ''}>Beer</option>
              <option value="CS" ${item && item.category === 'CS' ? 'selected' : ''}>Country Spirit</option>
            </select>
          </div>
          <div>
            <label class="truck-doc-edit-lbl" for="ce-size">Bottle Size (ml) *</label>
            <input type="number" id="ce-size" class="search-input" required min="50" value="${AppUtils.escapeHtml(item ? (item.size_ml || '750') : '750')}" oninput="WorkspaceProducts.updateCostEditPreview()" />
          </div>
          <div>
            <label class="truck-doc-edit-lbl" for="ce-bpc">Bottles / Case (BPC) *</label>
            <input type="number" id="ce-bpc" class="search-input" required min="1" value="${AppUtils.escapeHtml(item ? (item.bpc || '12') : '12')}" oninput="WorkspaceProducts.updateCostEditPreview()" />
          </div>
        </div>

        <div class="cost-calc-box" style="margin-top:0.85rem;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:0.55rem;">
            <span class="truck-doc-edit-lbl" style="margin:0;">Print-Indent Divisor (Bottles)</span>
            <input type="number" id="ce-divisor" class="search-input" min="1" value="1" style="width:90px;text-align:right;font-weight:700;" oninput="WorkspaceProducts.updateCostEditPreview()" title="Set to 1 if entering per-bottle rates, or e.g. 3 if pasting total Basic for 3 bottles" />
          </div>
          <div style="font-size:0.72rem;color:var(--text-muted);margin-bottom:0.65rem;">
            Leave as <strong>1</strong> to enter per-bottle rates directly, or enter bottle count (e.g. <strong>3</strong>) to paste line totals straight from Print Indent.
          </div>
          <div class="cockpit-form-grid">
            <div>
              <label class="truck-doc-edit-lbl" for="ce-basic">Basic (Rs) *</label>
              <input type="number" step="0.01" id="ce-basic" class="search-input" required value="${item && item.basic_per_bottle ? item.basic_per_bottle : ''}" placeholder="e.g. 3839.64 or 1279.88" oninput="WorkspaceProducts.updateCostEditPreview()" />
            </div>
            <div>
              <label class="truck-doc-edit-lbl" for="ce-mrp">MRP per Bottle (Rs) *</label>
              <input type="number" step="0.01" id="ce-mrp" class="search-input" required value="${item && item.mrp_per_bottle ? item.mrp_per_bottle : ''}" placeholder="e.g. 3100" oninput="WorkspaceProducts.updateCostEditPreview()" />
            </div>
            <div>
              <label class="truck-doc-edit-lbl" for="ce-av">Ad Valorem Levy (Rs)</label>
              <input type="number" step="0.01" id="ce-av" class="search-input" value="${item && item.ad_valorem_per_bottle ? item.ad_valorem_per_bottle : ''}" placeholder="0" oninput="WorkspaceProducts.updateCostEditPreview()" />
            </div>
            <div>
              <label class="truck-doc-edit-lbl" for="ce-vat">VAT Amount (Rs)</label>
              <input type="number" step="0.01" id="ce-vat" class="search-input" value="${item && item.vat_per_bottle ? item.vat_per_bottle : ''}" placeholder="0" oninput="WorkspaceProducts.updateCostEditPreview()" />
            </div>
            <div>
              <label class="truck-doc-edit-lbl" for="ce-tpf">TPF Amount (Rs)</label>
              <input type="number" step="0.01" id="ce-tpf" class="search-input" value="${item && item.tpf_per_bottle ? item.tpf_per_bottle : ''}" placeholder="0" oninput="WorkspaceProducts.updateCostEditPreview()" />
            </div>
            <div>
              <label class="truck-doc-edit-lbl" for="ce-ptype">Product Type</label>
              <input type="text" id="ce-ptype" class="search-input" value="${AppUtils.escapeHtml(item ? (item.product_type || '') : '')}" placeholder="Import / Domestic" />
            </div>
          </div>
          <div id="ce-live-preview" class="cost-live-preview num-tabular"></div>
        </div>

        <div style="display:flex;justify-content:flex-end;gap:0.6rem;margin-top:1rem;">
          <button type="button" class="action-btn" onclick="WorkspaceProducts.closeCostEditModal()">Cancel</button>
          <button type="submit" id="ce-submit-btn" class="action-btn" style="background:var(--accent-amber);color:#090B10;font-weight:700;border:none;padding:8px 18px;">Save SKU Cost</button>
        </div>
      </form>
    `;

    this.updateCostEditPreview();
    if (typeof dlg.showModal === 'function') {
      if (!dlg.open) dlg.showModal();
    } else {
      dlg.setAttribute('open', '');
    }
  },

  updateCostEditPreview() {
    const prevEl = document.getElementById('ce-live-preview');
    if (!prevEl) return;
    const div = Math.max(1, parseFloat(document.getElementById('ce-divisor')?.value || '1') || 1);
    const bpc = Math.max(1, parseInt(document.getElementById('ce-bpc')?.value || '12', 10) || 12);
    const basic = (parseFloat(document.getElementById('ce-basic')?.value || '0') || 0) / div;
    const av = (parseFloat(document.getElementById('ce-av')?.value || '0') || 0) / div;
    const vat = (parseFloat(document.getElementById('ce-vat')?.value || '0') || 0) / div;
    const tpf = (parseFloat(document.getElementById('ce-tpf')?.value || '0') || 0) / div;
    const mrp = parseFloat(document.getElementById('ce-mrp')?.value || '0') || 0;
    const landed = basic + av + vat + tpf;
    if (basic <= 0 && mrp <= 0) {
      prevEl.innerHTML = `<span style="color:var(--text-muted);">Enter Basic and MRP to preview per-bottle &amp; per-case rates.</span>`;
      return;
    }
    prevEl.innerHTML = `
      <span>Bond Basic: <strong style="color:var(--accent-amber);">₹${AppUtils.formatNumber(basic, 2)}/btl</strong> (₹${AppUtils.formatNumber(basic * bpc, 2)}/cs)</span>
      <span>•</span>
      <span>Landed: <strong>₹${AppUtils.formatNumber(landed, 2)}/btl</strong></span>
      <span>•</span>
      <span>MRP: <strong style="color:var(--status-success);">₹${AppUtils.formatNumber(mrp, 2)}/btl</strong></span>
    `;
  },

  closeCostEditModal() {
    const dlg = document.getElementById('cost-edit-dialog');
    if (dlg && dlg.open) {
      if (typeof dlg.close === 'function') dlg.close();
      else dlg.removeAttribute('open');
    }
  },

  async submitCostEditForm(e) {
    if (e) e.preventDefault();
    const btn = document.getElementById('ce-submit-btn');
    const div = Math.max(1, parseFloat(document.getElementById('ce-divisor')?.value || '1') || 1);
    const payload = {
      product_name: (document.getElementById('ce-name')?.value || '').trim(),
      brand_code: (document.getElementById('ce-code')?.value || '').trim(),
      category: document.getElementById('ce-cat')?.value || 'IMFL',
      size_ml: (document.getElementById('ce-size')?.value || '').trim(),
      bpc: parseInt(document.getElementById('ce-bpc')?.value || '12', 10) || 12,
      bottles_count: div,
      basic_total: parseFloat(document.getElementById('ce-basic')?.value || '0') || 0,
      ad_valorem_total: parseFloat(document.getElementById('ce-av')?.value || '0') || 0,
      vat_total: parseFloat(document.getElementById('ce-vat')?.value || '0') || 0,
      tpf_total: parseFloat(document.getElementById('ce-tpf')?.value || '0') || 0,
      mrp_per_bottle: parseFloat(document.getElementById('ce-mrp')?.value || '0') || 0,
      product_type: (document.getElementById('ce-ptype')?.value || '').trim()
    };

    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Saving…';
    }
    try {
      const res = await AppAPI.saveCostCatalogItem(payload);
      this.closeCostEditModal();
      AppUtils.showToast(`Saved cost for ${payload.product_name} (Basic ₹${AppUtils.formatNumber(res.item?.basic_per_bottle || 0, 2)}/btl)`, 'success');
      this.renderCostingResults();
      if (AppState.drawerType === 'cost_sku' && res.sku_key) {
        this.inspectCostSku(res.sku_key);
      }
    } catch (err) {
      AppUtils.showToast(err.message || 'Failed to save SKU cost', 'error');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Save SKU Cost';
      }
    }
  },

  async triggerPortalCostHarvest(btn) {
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Triggering…';
    }
    try {
      const res = await AppAPI.triggerCostCatalogHarvest(14, 'BOTH');
      AppUtils.showToast(res.message || 'Triggered portal cost harvest!', 'success');
    } catch (err) {
      AppUtils.showToast(err.message || 'Cost harvest trigger failed', 'warning');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Harvest Costs';
      }
    }
  },

  exportCostCatalogCSV() {
    const items = (AppState.costCatalogData && AppState.costCatalogData.items) || [];
    if (!items.length) {
      AppUtils.showToast('No priced SKUs to export yet', 'warning');
      return;
    }
    const headers = [
      'Brand Code', 'Product Description', 'Category', 'Excise Category', 'Product Type',
      'Pack Size', 'Size (ml)', 'BPC',
      'Bond Basic / Bottle', 'Bond Basic / Case',
      'Ad Valorem / Bottle', 'VAT / Bottle', 'TPF / Bottle', 'Total Tax / Bottle',
      'Landed / Bottle', 'Landed / Case',
      'Retail MRP / Bottle', 'Retail MRP / Case',
      'Retail Margin / Bottle', 'Retail Margin %',
      '30d Cases', 'Est 30d Basic Billing', 'Last Indent', 'Last Updated'
    ];
    const csvRows = [headers.join(',')];
    items.forEach(it => {
      const vals = [
        it.brand_code || '', it.product_name || '', it.category || '', it.excise_category || '', it.product_type || '',
        it.pack_size || '', it.size_ml || '', it.bpc || 12,
        it.basic_per_bottle || 0, it.basic_per_case || 0,
        it.ad_valorem_per_bottle || 0, it.vat_per_bottle || 0, it.tpf_per_bottle || 0, it.total_tax_per_bottle || 0,
        it.landed_per_bottle || 0, it.landed_per_case || 0,
        it.mrp_per_bottle || 0, it.mrp_per_case || 0,
        it.retail_margin_per_bottle || 0, it.retail_margin_pct || 0,
        it.volume_30d_cases || 0, it.billing_30d_basic || 0, it.last_indent_number || '', it.last_seen_date || ''
      ];
      csvRows.push(vals.map(v => `"${String(v).replace(/"/g, '""')}"`).join(','));
    });
    const blob = new Blob([csvRows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `PermTrack_Cost_Catalog_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    AppUtils.showToast(`Exported ${items.length} SKU costs to CSV`, 'success');
  }
};

window.WorkspaceProducts = WorkspaceProducts;
