/**
 * PermTrack Enterprise — Workspace 1: Overview (Command Pulse)
 * Quiet Luxury & Calm Executive Polish
 */
const WorkspacePulse = {
  render() {
    const container = document.getElementById('workspace-pulse-content');
    if (!container) return;

    const data = AppState.movementData;
    if (!data) {
      container.innerHTML = (typeof AppComponents !== 'undefined' && AppComponents.renderSkeleton)
        ? AppComponents.renderSkeleton('pulse')
        : `<div style="text-align:center;padding:5rem;color:var(--text-muted);"><div style="font-size:0.9rem;font-weight:600;">Loading Overview...</div></div>`;
      return;
    }

    const s = data.summary || {};
    const prev = data.previous_period_summary || {};
    const cat = data.category_breakdown || {};
    const horizon = data.horizon || {};
    const isSingleDay = (AppState.horizonMode === 'day') || ((data.daily_series || []).length <= 1);
    const catFilter = AppState.categoryFilter || 'ALL';

    // Fix 12: Category filter applied to Overview KPIs
    let displayCases = s.total_cases;
    let displayCasesOnly = s.cases_only;
    let displayBottlesOnly = s.bottles_only;
    let displayMRP = s.total_mrp;
    let displayAvgCasePrice = s.avg_case_price;
    let displayPendingCases = s.pending_cases;
    let displayPendingMRP = s.pending_mrp;
    let displayDispatchedPermits = s.permits_count;
    let displayPendingPermits = s.pending_permits_count || 0;

    if (catFilter !== 'ALL' && cat[catFilter]) {
      const cinfo = cat[catFilter];
      displayCases = cinfo.cases;
      displayCasesOnly = cinfo.cases_only;
      displayBottlesOnly = cinfo.bottles;
      displayMRP = cinfo.mrp;
      displayAvgCasePrice = cinfo.cases > 0 ? (cinfo.mrp / cinfo.cases) : 0;
      displayPendingCases = cinfo.pending_cases || 0;
      displayPendingMRP = cinfo.pending_mrp || 0;
      displayDispatchedPermits = (cinfo.dispatched_permits !== undefined) ? cinfo.dispatched_permits : (cinfo.permits || 0);
      displayPendingPermits = (cinfo.pending_permits !== undefined) ? cinfo.pending_permits : 0;
    }

    const displayTotalPermits = displayDispatchedPermits + displayPendingPermits;

    // Filter indicator chip (Fix 12)
    const filterChipHTML = catFilter !== 'ALL' ? `
      <div style="display:flex;align-items:center;gap:0.5rem;margin-bottom:1rem;">
        <span class="badge-filter-active">
          Filtered: ${catFilter === 'BEER' ? 'Beer' : (catFilter === 'CS' ? 'Country Spirit' : 'IMFL Spirits')}
          <button data-action="clear-category-filter" style="background:none;border:none;color:currentColor;cursor:pointer;padding:0 2px;margin-left:4px;font-weight:700;">✕</button>
        </span>
      </div>
    ` : '';

    // 1. Top Executive Strip (4 Clean Cards)
    const kpiHTML = `
      ${filterChipHTML}
      <div class="executive-kpi-grid">
        <!-- Card 1: Dispatched Volume -->
        <div class="kpi-surface-card">
          <div class="kpi-header">
            <span class="kpi-title">Dispatched Volume</span>
            ${catFilter === 'ALL' ? AppComponents.renderDeltaBadge(prev.delta_cases_pct, 'vs ' + (horizon.prev_display_label || 'prior')) : `<span class="badge-subtle">${catFilter}</span>`}
          </div>
          <div class="kpi-value-row">
            <span class="kpi-value">${AppUtils.formatNumber(displayCases)}</span>
            <span class="kpi-unit">cs</span>
          </div>
          <div class="kpi-subtitle">
            <span>${AppUtils.formatNumber(displayCasesOnly, 0)} Cases</span>
            <span class="sep-dot">•</span>
            <span>${AppUtils.formatInteger(displayBottlesOnly)} Loose Btls</span>
          </div>
        </div>

        <!-- Card 2: Bond Turnover (MRP) -->
        <div class="kpi-surface-card">
          <div class="kpi-header">
            <span class="kpi-title">Bond Turnover (MRP)</span>
            ${catFilter === 'ALL' ? AppComponents.renderDeltaBadge(prev.delta_mrp_pct, 'vs ' + (horizon.prev_display_label || 'prior')) : `<span class="badge-subtle">${catFilter}</span>`}
          </div>
          <div class="kpi-value-row">
            <span class="kpi-value">${AppUtils.formatCurrencyINR(displayMRP, true)}</span>
          </div>
          <div class="kpi-subtitle">
            <span>Avg ₹${AppUtils.formatNumber(displayAvgCasePrice, 0)}/cs</span>
            <span class="sep-dot">•</span>
            <span>Pending: ${AppUtils.formatCurrencyINR(displayPendingMRP, true)}</span>
          </div>
          ${(catFilter === 'ALL' && Number(s.bond_basic_total || 0) > 0) ? `
            <div class="kpi-subtitle" style="margin-top:3px;">
              <span style="color:var(--accent-amber);font-weight:600;">Bond Basic: ${AppUtils.formatCurrencyINR(s.bond_basic_total, true)}</span>
              <span class="sep-dot">•</span>
              <span>${Number(s.cost_coverage_pct || 0).toFixed(0)}% costed</span>
            </div>
          ` : ''}
        </div>

        <!-- Card 3: Bond Indents & Pipeline -->
        <div class="kpi-surface-card">
          <div class="kpi-header">
            <span class="kpi-title">Indents & Pipeline</span>
            <span class="kpi-counter">${AppUtils.formatInteger(displayTotalPermits)} Total</span>
          </div>
          <div class="kpi-value-row">
            <span class="kpi-value">${AppUtils.formatInteger(displayDispatchedPermits)}</span>
            <span class="kpi-unit">dispatched</span>
          </div>
          <div class="kpi-subtitle">
            ${displayPendingPermits > 0 ? `
              <button class="kpi-pending-link" data-action="go-pending-indents">
                <span class="status-dot dot-warning"></span>
                <span>+${displayPendingPermits} pending (${AppUtils.formatNumber(displayPendingCases)} cs)</span>
              </button>
            ` : `<span style="color:var(--status-success);"><span class="status-dot dot-success"></span>All Indents Clear</span>`}
          </div>
        </div>

        <!-- Card 4: Monthly Sales (MTD) / Monthly Total Sales -->
        <div class="kpi-surface-card" style="cursor:pointer;" data-action="view-month" title="Click to view full Month breakdown">
          <div class="kpi-header">
            <span class="kpi-title">${AppState.horizonMode === 'month' ? 'Monthly Total Sales' : 'Monthly Sales (MTD)'}</span>
            <span class="kpi-counter">${s.mtd_label || (horizon.display_label || 'Month')}${catFilter !== 'ALL' ? ' (All Cats)' : ''}</span>
          </div>
          <div class="kpi-value-row">
            <span class="kpi-value">${AppUtils.formatNumber(s.mtd_cases || s.total_cases)}</span>
            <span class="kpi-unit">cs</span>
          </div>
          <div class="kpi-subtitle">
            <span style="color:var(--accent-amber);font-weight:600;">${AppUtils.formatCurrencyINR(s.mtd_mrp || s.total_mrp, true)}</span>
            <span class="sep-dot">•</span>
            <span>${(s.mtd_active_days || s.active_days || 1)} ${(s.mtd_active_days || s.active_days || 1) === 1 ? 'Operating Day' : 'Operating Days'}</span>
          </div>
        </div>
      </div>
    `;

    // 2. Interactive Category Strip (Beer, IMFL, CS)
    const beer = cat.BEER || { cases: 0, mrp: 0, share_pct: 0, velocity_per_day: 0 };
    const imfl = cat.IMFL || { cases: 0, mrp: 0, share_pct: 0, velocity_per_day: 0 };
    const cs = cat.CS || { cases: 0, mrp: 0, share_pct: 0, velocity_per_day: 0 };
    const formatCatVel = (cobj) => {
      if (isSingleDay && cobj.rolling_window_days > 1 && cobj.rolling_velocity_10d !== undefined) {
        return `${cobj.rolling_window_days}d avg ${AppUtils.formatNumber(cobj.rolling_velocity_10d, 1)} cs/d`;
      }
      return `${AppUtils.formatNumber(cobj.velocity_per_day, 1)} cs/d`;
    };

    const categoryStripHTML = `
      <div class="category-overview-card">
        <!-- Unified Proportional Volume Bar -->
        <div class="proportional-bar-container">
          <div class="bar-seg seg-beer" style="width:${beer.share_pct || 0}%;" title="Beer: ${beer.share_pct || 0}%"></div>
          <div class="bar-seg seg-imfl" style="width:${imfl.share_pct || 0}%;" title="IMFL: ${imfl.share_pct || 0}%"></div>
          <div class="bar-seg seg-cs" style="width:${cs.share_pct || 0}%;" title="Country Spirit: ${cs.share_pct || 0}%"></div>
        </div>

        <!-- 3 Interactive Category Columns -->
        <div class="cat-columns-grid">
          <div class="cat-interactive-card ${AppState.categoryFilter === 'BEER' ? 'active-filter' : ''}" data-action="filter-category" data-cat="BEER" style="cursor:pointer;">
            <div class="cat-col-header">
              <span class="cat-col-title"><span class="cat-dot dot-beer"></span>Beer</span>
              <span class="cat-col-share">${beer.share_pct || 0}%</span>
            </div>
            <div class="cat-col-val">${AppUtils.formatNumber(beer.cases)} <span class="unit">cs</span></div>
            <div class="cat-col-sub">
              <span>${AppUtils.formatCurrencyINR(beer.mrp, true)}</span>
              <span class="sep-dot">•</span>
              <span>${formatCatVel(beer)}</span>
            </div>
          </div>

          <div class="cat-interactive-card ${AppState.categoryFilter === 'IMFL' ? 'active-filter' : ''}" data-action="filter-category" data-cat="IMFL" style="cursor:pointer;">
            <div class="cat-col-header">
              <span class="cat-col-title"><span class="cat-dot dot-imfl"></span>IMFL Spirits</span>
              <span class="cat-col-share">${imfl.share_pct || 0}%</span>
            </div>
            <div class="cat-col-val">${AppUtils.formatNumber(imfl.cases)} <span class="unit">cs</span></div>
            <div class="cat-col-sub">
              <span>${AppUtils.formatCurrencyINR(imfl.mrp, true)}</span>
              <span class="sep-dot">•</span>
              <span>${formatCatVel(imfl)}</span>
            </div>
          </div>

          <div class="cat-interactive-card ${AppState.categoryFilter === 'CS' ? 'active-filter' : ''}" data-action="filter-category" data-cat="CS" style="cursor:pointer;">
            <div class="cat-col-header">
              <span class="cat-col-title"><span class="cat-dot dot-cs"></span>Country Spirit</span>
              <span class="cat-col-share">${cs.share_pct || 0}%</span>
            </div>
            <div class="cat-col-val">${AppUtils.formatNumber(cs.cases)} <span class="unit">cs</span></div>
            <div class="cat-col-sub">
              <span>${AppUtils.formatCurrencyINR(cs.mrp, true)}</span>
              <span class="sep-dot">•</span>
              <span>${formatCatVel(cs)}</span>
            </div>
          </div>
        </div>
      </div>
    `;

    // 3. Multi-Day Timeline Chart (shown above leaderboards in Week / Month / Range mode)
    const timelineHTML = !isSingleDay ? `
      <div class="surface-panel" style="margin-bottom:1.25rem;">
        <div class="panel-header">
          <div>
            <div class="panel-title">Dispatch Movement & Revenue Timeline</div>
            <div class="panel-subtitle">Daily accumulation and MRP progression across ${horizon.display_label || 'selected horizon'}</div>
          </div>
          <div class="panel-action-hint">Click any bar to drill down</div>
        </div>
        <div class="panel-body">
          ${AppComponents.renderTimelineChartSVG(data.daily_series || [])}
        </div>
      </div>
    ` : '';

    // 4. Operational Floor Breakdown (Pack-Size Movement + Pending Loading Bottlenecks)
    // Placed BELOW Top Moving Brands & Top Ordering Retailers on both Desktop and Mobile
    let allPacks = data.pack_sizes_full || [];
    let allPickList = data.pending_pick_list || [];
    if (catFilter !== 'ALL') {
      allPacks = allPacks.filter(p => p.category === catFilter);
      allPickList = allPickList.filter(item => item.category === catFilter);
    }
    const totalAllPackCases = allPacks.reduce((acc, p) => acc + (p.cases || 0), 0) || 1;
    const totalPendingLoadCases = allPickList.reduce((acc, item) => acc + Number(item.total_cases_eq || item.cases || 0), 0);
    const packSizes = allPacks.slice(0, 6);
    const pickList = allPickList.slice(0, 6);

    const fmtCompactCases = (val) => {
      const n = Number(val || 0);
      return Number.isInteger(n) ? AppUtils.formatInteger(n) : AppUtils.formatNumber(n);
    };

    const operationalHTML = `
      <div class="day-breakdown-grid operational-floor-grid">
        <!-- Left Column: Pack Size Movement -->
        <div class="surface-panel ${packSizes.length === 0 ? 'surface-panel-compact' : ''}">
          <div class="panel-header">
            <div>
              <div class="panel-title">Pack-Size Movement</div>
              <div class="panel-subtitle">Volume distribution by bottle size${isSingleDay ? ' for today' : ''}</div>
            </div>
            <a href="#" data-action="go-packs" class="panel-link">
              All Packs →
            </a>
          </div>
          <div class="panel-body" style="padding:${packSizes.length === 0 ? '0.65rem 1rem' : '0.75rem 1rem'};">
            ${packSizes.length === 0 ? `
              <div class="compact-empty-strip">
                <span class="status-dot" style="background:var(--text-muted);opacity:0.6;flex-shrink:0;"></span>
                <span>No dispatches yet — pack breakdown appears once passes are issued.</span>
              </div>
            ` : packSizes.map(p => {
              const packName = p.size || p.pack_size || 'Unknown';
              const pct = ((p.cases / totalAllPackCases) * 100).toFixed(1);
              return `
                <div class="pack-demand-row">
                  <div class="pack-demand-label">
                    <span class="pack-name">${AppUtils.escapeHtml(packName)}</span>
                    <span class="pack-cases">${AppUtils.formatNumber(p.cases)} cs (${pct}%)</span>
                  </div>
                  <div class="progress-track">
                    <div class="progress-fill" style="width:${pct}%;"></div>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>

        <!-- Right Column: Pending Floor Bottlenecks -->
        <div class="surface-panel">
          <div class="panel-header">
            <div>
              <div class="panel-title-row">
                <span class="panel-title">Pending Loading Bottlenecks</span>
                ${allPickList.length > 0 ? `<span class="bottleneck-total-pill num-tabular">${fmtCompactCases(totalPendingLoadCases)} cs</span>` : ''}
              </div>
              <div class="panel-subtitle">Products waiting to be loaded from warehouse floor</div>
            </div>
            <a href="#" data-action="go-picklist" class="panel-link">
              Pick-List →
            </a>
          </div>
          <div class="panel-body" style="padding:${pickList.length === 0 ? '0.75rem 1rem' : '0'};">
            ${pickList.length === 0 ? `
              <div style="text-align:center;padding:2rem 1rem;color:var(--status-success);">
                <div style="font-size:1.1rem;font-weight:700;margin-bottom:4px;">Floor Clear</div>
                <div style="font-size:0.8rem;color:var(--text-muted);">All indents for this period have been officially issued and dispatched.</div>
              </div>
            ` : `
              <div class="desktop-table-view" style="padding:0.5rem 1rem 0.75rem 1rem;">
                <table class="mini-data-table">
                  <thead>
                    <tr>
                      <th>Product / SKU</th>
                      <th>Pack</th>
                      <th style="text-align:right;">Qty to Load</th>
                      <th style="text-align:right;">Indents</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${pickList.map(item => {
                      const bName = item.brand_name || item.brand || '';
                      const cnt = item.permits_count || 1;
                      return `
                        <tr data-action="filter-pending-brand" data-brand="${AppUtils.escapeHtml(bName)}" style="cursor:pointer;" title="View pending indents for ${AppUtils.escapeHtml(bName)}">
                          <td style="font-weight:600;">${AppUtils.escapeHtml(bName)}</td>
                          <td><span class="pack-pill">${AppUtils.escapeHtml(item.pack_size)}</span></td>
                          <td class="cell-num" style="text-align:right;color:var(--status-warning);font-weight:700;">
                            ${fmtCompactCases(item.total_cases_eq || item.cases)} cs
                          </td>
                          <td class="cell-num" style="text-align:right;color:var(--text-muted);">${cnt} ${cnt === 1 ? 'indent' : 'indents'}</td>
                        </tr>
                      `;
                    }).join('')}
                  </tbody>
                </table>
              </div>
              <div class="mobile-bottleneck-list mobile-cards-view">
                ${pickList.map(item => {
                  const bName = item.brand_name || item.brand || '';
                  const cnt = item.permits_count || 1;
                  return `
                    <div class="bottleneck-row" data-action="filter-pending-brand" data-brand="${AppUtils.escapeHtml(bName)}">
                      <div class="bottleneck-main">
                        <div class="bottleneck-title">${AppUtils.escapeHtml(bName)}</div>
                        <div class="bottleneck-meta">
                          <span class="pack-pill">${AppUtils.escapeHtml(item.pack_size)}</span>
                          <span class="bottleneck-indents">${cnt} ${cnt === 1 ? 'indent' : 'indents'}</span>
                        </div>
                      </div>
                      <div class="bottleneck-qty-wrap">
                        <div class="bottleneck-qty num-tabular">
                          ${fmtCompactCases(item.total_cases_eq || item.cases)} <span class="unit">cs</span>
                        </div>
                        <span class="row-chevron" aria-hidden="true">›</span>
                      </div>
                    </div>
                  `;
                }).join('')}
              </div>
            `}
          </div>
        </div>
      </div>
    `;

    // 4. Bottom Dual Tables: Top 10 Moving Brands vs Top 10 Ordering Retailers
    let brandsList = data.brands_full || [];
    if (catFilter !== 'ALL') {
      brandsList = brandsList.filter(b => b.category === catFilter);
    }
    const topBrands = brandsList.slice(0, 10);
    let partiesList = data.parties_full || [];
    if (catFilter !== 'ALL') {
      const volProp = catFilter === 'BEER' ? 'beer_cases' : (catFilter === 'CS' ? 'cs_cases' : 'imfl_cases');
      partiesList = partiesList
        .map(p => ({
          ...p,
          dispatched_cases: p[volProp] !== undefined ? p[volProp] : p.dispatched_cases
        }))
        .filter(p => (p.dispatched_cases > 0) || (p.pending_cases > 0));
      partiesList.sort((a, b) => (b.dispatched_cases || 0) - (a.dispatched_cases || 0));
    }
    const topParties = partiesList.slice(0, 10);
    const maxBrandCases = topBrands.length > 0 ? (topBrands[0].dispatched_cases || 1) : 1;
    const maxPartyCases = topParties.length > 0 ? (topParties[0].dispatched_cases || 1) : 1;

    const leaderboardsHTML = `
      <div class="leaderboard-dual-grid">
        <!-- Top Brands -->
        <div class="surface-panel">
          <div class="panel-header">
            <div>
              <div class="panel-title">Top Moving Brands</div>
              <div class="panel-subtitle">By total dispatched volume</div>
            </div>
            <a href="#" data-action="go-products" class="panel-link">
              View All (${brandsList.length}) →
            </a>
          </div>
          <div class="panel-body" style="padding:0;">
            <div class="leaderboard-table-wrap desktop-table-view">
              <table class="leaderboard-table">
                <thead>
                  <tr>
                    <th style="width:32px;">#</th>
                    <th>Brand</th>
                    <th style="text-align:right;">Cases</th>
                    <th style="width:100px;">Share</th>
                    <th style="text-align:right;">MRP</th>
                  </tr>
                </thead>
                <tbody>
                  ${topBrands.length === 0 ? `
                    <tr><td colspan="5" style="text-align:center;padding:2rem;color:var(--text-muted);">No brand activity</td></tr>
                  ` : topBrands.map((b, i) => {
                    const barW = Math.max(4, Math.round((b.dispatched_cases / maxBrandCases) * 100));
                    const varCount = (b.variant_breakdown && b.variant_breakdown.length) || b.variant_count || 1;
                    const varPill = varCount > 1 ? `<span class="brand-variant-pill" title="Combines ${varCount} Assam Excise portal variants">${varCount} variants</span>` : '';
                    return `
                      <tr data-action="inspect-brand" data-name="${AppUtils.escapeHtml(b.name)}" style="cursor:pointer;">
                        <td class="rank-num">${i + 1}</td>
                        <td class="brand-cell">
                          <div class="brand-name-main">${AppUtils.escapeHtml(b.name)}</div>
                          <div class="brand-cat-meta">${AppComponents.renderCategoryBadge(b.category)}${varPill}</div>
                        </td>
                        <td class="cell-num" style="text-align:right;font-weight:700;">${AppUtils.formatNumber(b.dispatched_cases)}</td>
                        <td>
                          <div class="inline-volume-bar">
                            <div class="bar-fill" style="width:${barW}%;"></div>
                          </div>
                        </td>
                        <td class="cell-num" style="text-align:right;color:var(--accent-amber);">${AppUtils.formatCurrencyINR(b.total_mrp, true)}</td>
                      </tr>
                    `;
                  }).join('')}
                </tbody>
              </table>
            </div>
            <div class="mobile-ranked-list mobile-cards-view">
              ${topBrands.length === 0 ? `
                <div style="text-align:center;padding:2rem;color:var(--text-muted);font-size:0.82rem;">No brand activity</div>
              ` : topBrands.map((b, i) => {
                const barW = Math.max(4, Math.round((b.dispatched_cases / maxBrandCases) * 100));
                const varCount = (b.variant_breakdown && b.variant_breakdown.length) || b.variant_count || 1;
                const varPill = varCount > 1 ? `<span class="brand-variant-pill">${varCount} var</span>` : '';
                return `
                  <div class="ranked-list-row" data-action="inspect-brand" data-name="${AppUtils.escapeHtml(b.name)}">
                    <span class="ranked-list-idx">${String(i + 1).padStart(2, '0')}</span>
                    <div class="ranked-list-main">
                      <div class="ranked-list-title">${AppUtils.escapeHtml(b.name)}</div>
                      <div class="ranked-list-meta-row">
                        ${AppComponents.renderCategoryBadge(b.category)}${varPill}
                        <div class="ranked-list-bar"><div class="bar-fill" style="width:${barW}%;"></div></div>
                      </div>
                    </div>
                    <div class="ranked-list-metrics">
                      <div class="ranked-list-cases num-tabular">${AppUtils.formatNumber(b.dispatched_cases)} <span class="unit">cs</span></div>
                      <div class="ranked-list-mrp num-tabular">${AppUtils.formatCurrencyINR(b.total_mrp, true)}</div>
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          </div>
        </div>

        <!-- Top Retailers -->
        <div class="surface-panel">
          <div class="panel-header">
            <div>
              <div class="panel-title">Top Ordering Retailers</div>
              <div class="panel-subtitle">By total purchased volume</div>
            </div>
            <a href="#" data-action="go-parties" class="panel-link">
              View All (${partiesList.length}) →
            </a>
          </div>
          <div class="panel-body" style="padding:0;">
            <div class="leaderboard-table-wrap desktop-table-view">
              <table class="leaderboard-table">
                <thead>
                  <tr>
                    <th style="width:32px;">#</th>
                    <th>Retailer</th>
                    <th style="text-align:right;">Cases</th>
                    <th style="width:100px;">Share</th>
                    <th style="text-align:right;">MRP</th>
                  </tr>
                </thead>
                <tbody>
                  ${topParties.length === 0 ? `
                    <tr><td colspan="5" style="text-align:center;padding:2rem;color:var(--text-muted);">No retailer activity</td></tr>
                  ` : topParties.map((p, i) => {
                    const barW = Math.max(4, Math.round((p.dispatched_cases / maxPartyCases) * 100));
                    const mOrders = (p.monthly_orders !== undefined && p.monthly_orders !== null) ? p.monthly_orders : (p.indent_count || 0);
                    const mShort = p.monthly_orders_short || 'Mo';
                    const tOrders = (p.total_orders !== undefined && p.total_orders !== null) ? p.total_orders : mOrders;
                    const ordersMeta = `${mOrders} ${mOrders === 1 ? 'order' : 'orders'} (${mShort}) • ${tOrders} total`;
                    return `
                      <tr data-action="inspect-party" data-name="${AppUtils.escapeHtml(p.name)}" style="cursor:pointer;">
                        <td class="rank-num">${i + 1}</td>
                        <td class="brand-cell">
                          <div class="brand-name-main">${AppUtils.escapeHtml(p.name)}</div>
                          <div class="party-district-meta">${AppUtils.escapeHtml(p.district || 'Assam')} • ${ordersMeta}</div>
                        </td>
                        <td class="cell-num" style="text-align:right;font-weight:700;">${AppUtils.formatNumber(p.dispatched_cases)}</td>
                        <td>
                          <div class="inline-volume-bar">
                            <div class="bar-fill bar-fill-party" style="width:${barW}%;"></div>
                          </div>
                        </td>
                        <td class="cell-num" style="text-align:right;color:var(--accent-amber);">${AppUtils.formatCurrencyINR(p.mrp, true)}</td>
                      </tr>
                    `;
                  }).join('')}
                </tbody>
              </table>
            </div>
            <div class="mobile-ranked-list mobile-cards-view">
              ${topParties.length === 0 ? `
                <div style="text-align:center;padding:2rem;color:var(--text-muted);font-size:0.82rem;">No retailer activity</div>
              ` : topParties.map((p, i) => {
                const barW = Math.max(4, Math.round((p.dispatched_cases / maxPartyCases) * 100));
                const mOrders = (p.monthly_orders !== undefined && p.monthly_orders !== null) ? p.monthly_orders : (p.indent_count || 0);
                const mShort = p.monthly_orders_short || 'Mo';
                const tOrders = (p.total_orders !== undefined && p.total_orders !== null) ? p.total_orders : mOrders;
                return `
                  <div class="ranked-list-row" data-action="inspect-party" data-name="${AppUtils.escapeHtml(p.name)}">
                    <span class="ranked-list-idx">${String(i + 1).padStart(2, '0')}</span>
                    <div class="ranked-list-main">
                      <div class="ranked-list-title">${AppUtils.escapeHtml(p.name)}</div>
                      <div class="ranked-list-meta-row">
                        <span class="ranked-list-sub">${AppUtils.escapeHtml(p.district || 'Assam')} · ${mOrders} (${mShort}) · ${tOrders} tot</span>
                        <div class="ranked-list-bar"><div class="bar-fill bar-fill-party" style="width:${barW}%;"></div></div>
                      </div>
                    </div>
                    <div class="ranked-list-metrics">
                      <div class="ranked-list-cases num-tabular">${AppUtils.formatNumber(p.dispatched_cases)} <span class="unit">cs</span></div>
                      <div class="ranked-list-mrp num-tabular">${AppUtils.formatCurrencyINR(p.mrp, true)}</div>
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          </div>
        </div>
      </div>
    `;

    container.innerHTML = kpiHTML + categoryStripHTML + timelineHTML + leaderboardsHTML + operationalHTML;

    // Delegated event listener for quote-safe click handling (Fix 5)
    if (!container._delegatedPulseListener) {
      container._delegatedPulseListener = true;
      container.addEventListener('click', (e) => {
        const target = e.target.closest('[data-action]');
        if (!target) return;
        const action = target.dataset.action;
        if (action === 'inspect-brand') {
          window.inspectBrand(target.dataset.name);
        } else if (action === 'inspect-party') {
          window.inspectParty(target.dataset.name);
        } else if (action === 'filter-category') {
          const c = target.dataset.cat;
          window.setCategoryFilter(AppState.categoryFilter === c ? 'ALL' : c);
        } else if (action === 'clear-category-filter') {
          window.setCategoryFilter('ALL');
        } else if (action === 'go-pending-indents') {
          AppState.activeWorkspace = 'indents';
          AppState.indentStatusTab = 'PENDING';
          window.syncWorkspaceTabs();
          renderActiveWorkspace();
        } else if (action === 'filter-pending-brand') {
          AppState.activeWorkspace = 'indents';
          AppState.indentStatusTab = 'PENDING';
          AppState.indentSearchQuery = target.dataset.brand || '';
          window.syncWorkspaceTabs();
          renderActiveWorkspace();
        } else if (action === 'view-month') {
          setHorizonMode('month');
        } else if (action === 'go-packs') {
          e.preventDefault();
          AppState.activeWorkspace = 'products';
          AppState.productSubView = 'packs';
          window.syncWorkspaceTabs();
          renderActiveWorkspace();
        } else if (action === 'go-picklist') {
          e.preventDefault();
          AppState.activeWorkspace = 'products';
          AppState.productSubView = 'picklist';
          window.syncWorkspaceTabs();
          renderActiveWorkspace();
        } else if (action === 'go-products') {
          e.preventDefault();
          AppState.activeWorkspace = 'products';
          window.syncWorkspaceTabs();
          renderActiveWorkspace();
        } else if (action === 'go-parties') {
          e.preventDefault();
          AppState.activeWorkspace = 'parties';
          window.syncWorkspaceTabs();
          renderActiveWorkspace();
        }
      });
    }
  }
};

window.WorkspacePulse = WorkspacePulse;
