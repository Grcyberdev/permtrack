/**
 * PermTrack Enterprise — Reusable High-Precision UI Components
 * Quiet Luxury & Calm Executive Polish
 */
const AppComponents = {
  renderCategoryBadge(category) {
    const cat = String(category || 'IMFL').toUpperCase();
    if (cat === 'BEER') {
      return `<span class="cat-badge cat-beer"><span class="cat-dot dot-beer"></span>Beer</span>`;
    }
    if (cat === 'CS') {
      return `<span class="cat-badge cat-cs"><span class="cat-dot dot-cs"></span>CS</span>`;
    }
    return `<span class="cat-badge cat-imfl"><span class="cat-dot dot-imfl"></span>IMFL</span>`;
  },

  renderDeltaBadge(pct, label = 'vs prior') {
    if (pct === null || pct === undefined || isNaN(pct)) {
      return `<span class="kpi-delta-badge delta-neutral">—</span>`;
    }
    const val = Number(pct);
    if (val > 0) {
      return `<span class="kpi-delta-badge delta-up" title="${label}">+${val.toFixed(1)}%</span>`;
    }
    if (val < 0) {
      return `<span class="kpi-delta-badge delta-down" title="${label}">${val.toFixed(1)}%</span>`;
    }
    return `<span class="kpi-delta-badge delta-neutral" title="${label}">0.0%</span>`;
  },

  renderAgingBadge(days) {
    const d = parseInt(days || 0, 10);
    if (d <= 0) {
      return `<span class="aging-badge aging-today"><span class="status-dot dot-success"></span>Today</span>`;
    }
    if (d === 1) {
      return `<span class="aging-badge aging-yesterday"><span class="status-dot dot-warning"></span>Yesterday</span>`;
    }
    return `<span class="aging-badge aging-critical"><span class="status-dot dot-danger"></span>+${d}d Aging</span>`;
  },

  /**
   * Generates a lightweight inline SVG sparkline
   */
  renderSparklineSVG(dataArray, width = 84, height = 20, strokeColor = 'var(--accent-amber)') {
    if (!dataArray || dataArray.length < 2) {
      return `<span style="color:var(--text-muted);font-size:0.75rem;">—</span>`;
    }
    const max = Math.max(...dataArray, 1);
    const min = Math.min(...dataArray, 0);
    const range = max - min || 1;
    const padding = 2;
    const effH = height - padding * 2;
    const step = width / (dataArray.length - 1);

    const points = dataArray.map((v, i) => {
      const x = i * step;
      const y = height - padding - ((v - min) / range) * effH;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');

    return `
      <svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" style="overflow:visible;vertical-align:middle;">
        <polyline fill="none" stroke="${strokeColor}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" points="${points}" />
      </svg>
    `;
  },

  /**
   * Compact interactive SVG bar chart for a brand's rolling N-operating-day trend
   * with a dashed moving-average reference line and highlighted latest day.
   */
  renderBrandVelocityMiniChart(values, dates = [], avgVal = 0) {
    if (!Array.isArray(values) || values.length < 2) return '';
    const w = 440;
    const h = 92;
    const padL = 8;
    const padR = 8;
    const padT = 16;
    const padB = 20;
    const chartW = w - padL - padR;
    const chartH = h - padT - padB;
    const maxVal = Math.max(...values, Number(avgVal) || 0, 1);
    const n = values.length;
    const step = chartW / n;
    const barW = Math.max(10, Math.min(28, step * 0.62));

    const bars = values.map((v, i) => {
      const val = Number(v || 0);
      const isLast = i === n - 1;
      const barH = val > 0 ? Math.max(3, (val / maxVal) * chartH) : 2;
      const x = padL + i * step + (step - barW) / 2;
      const y = padT + chartH - barH;
      const fill = isLast
        ? 'var(--accent-amber)'
        : (val >= avgVal && avgVal > 0 ? 'rgba(245, 158, 11, 0.48)' : 'rgba(148, 163, 184, 0.32)');
      const lbl = dates[i] || `Day ${i + 1}`;
      const showLabel = i === 0 || i === n - 1 || (n >= 7 && i === Math.floor(n / 2));
      return `
        <g>
          <title>${AppUtils.escapeHtml(lbl)}: ${AppUtils.formatNumber(val, 1)} cs</title>
          <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="3" fill="${fill}" />
          ${showLabel ? `<text x="${(x + barW / 2).toFixed(1)}" y="${h - 4}" text-anchor="middle" font-size="9.5" font-family="var(--font-mono)" fill="${isLast ? 'var(--accent-amber)' : 'var(--text-muted)'}" font-weight="${isLast ? '700' : '500'}">${AppUtils.escapeHtml(lbl)}</text>` : ''}
        </g>
      `;
    }).join('');

    const avgY = avgVal > 0 ? (padT + chartH - (avgVal / maxVal) * chartH) : null;
    const avgLine = avgY !== null ? `
      <line x1="${padL}" y1="${avgY.toFixed(1)}" x2="${w - padR}" y2="${avgY.toFixed(1)}" stroke="var(--accent-amber)" stroke-width="1.25" stroke-dasharray="4,3" opacity="0.85" />
      <text x="${w - padR}" y="${Math.max(10, avgY - 4).toFixed(1)}" text-anchor="end" font-size="9.5" font-family="var(--font-mono)" font-weight="700" fill="var(--accent-amber)">Avg ${AppUtils.formatNumber(avgVal, 1)} cs/d</text>
    ` : '';

    return `
      <div class="brand-trend-chart-box">
        <svg viewBox="0 0 ${w} ${h}" style="width:100%;height:auto;display:block;" role="img" aria-label="Brand rolling operating day movement trend">
          <line x1="${padL}" y1="${padT + chartH}" x2="${w - padR}" y2="${padT + chartH}" stroke="var(--border-hairline)" />
          ${bars}
          ${avgLine}
        </svg>
      </div>
    `;
  },

  /**
   * Reusable pulsing shimmer skeleton matching KPI grid + chart/table rows
   */
  renderSkeleton(type = 'pulse') {
    const kpiCards = Array(4).fill(0).map(() => `
      <div class="skeleton-card">
        <div class="skeleton-shimmer" style="height:12px;width:45%;"></div>
        <div class="skeleton-shimmer" style="height:28px;width:68%;"></div>
        <div class="skeleton-shimmer" style="height:11px;width:82%;"></div>
      </div>
    `).join('');

    const tableRows = Array(6).fill(0).map(() => `
      <div class="skeleton-row">
        <div class="skeleton-shimmer" style="height:14px;width:28%;"></div>
        <div class="skeleton-shimmer" style="height:14px;width:16%;"></div>
        <div class="skeleton-shimmer" style="height:14px;width:18%;"></div>
        <div class="skeleton-shimmer" style="height:14px;width:22%;margin-left:auto;"></div>
      </div>
    `).join('');

    if (type === 'trucks') {
      const sixKpis = Array(6).fill(0).map(() => `
        <div class="skeleton-card">
          <div class="skeleton-shimmer" style="height:11px;width:55%;"></div>
          <div class="skeleton-shimmer" style="height:24px;width:45%;"></div>
          <div class="skeleton-shimmer" style="height:10px;width:70%;"></div>
        </div>
      `).join('');
      return `
        <div class="skeleton-panel" style="padding:0.9rem 1rem;">
          <div class="skeleton-shimmer" style="height:16px;width:220px;"></div>
          <div class="skeleton-shimmer" style="height:6px;width:100%;border-radius:9999px;"></div>
        </div>
        <div class="skeleton-kpi-grid trucks-kpi-grid">${sixKpis}</div>
        <div class="skeleton-panel">
          <div class="skeleton-shimmer" style="height:34px;width:280px;margin-bottom:0.5rem;"></div>
          ${tableRows}
        </div>
      `;
    }

    if (type === 'table') {
      return `
        <div class="skeleton-panel">
          <div class="skeleton-shimmer" style="height:34px;width:280px;margin-bottom:0.5rem;"></div>
          ${tableRows}
        </div>
      `;
    }

    return `
      <div class="skeleton-kpi-grid">${kpiCards}</div>
      <div class="skeleton-panel">
        <div class="skeleton-shimmer" style="height:8px;width:100%;border-radius:9999px;"></div>
        <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:1rem;margin-top:0.5rem;">
          <div class="skeleton-shimmer" style="height:48px;"></div>
          <div class="skeleton-shimmer" style="height:48px;"></div>
          <div class="skeleton-shimmer" style="height:48px;"></div>
        </div>
      </div>
      <div class="skeleton-panel">
        <div class="skeleton-shimmer" style="height:16px;width:210px;"></div>
        <div class="skeleton-shimmer" style="height:170px;width:100%;"></div>
      </div>
    `;
  },

  /**
   * Clean centered empty-state component with optional 1-click filter reset
   */
  renderEmptyState(title = 'No matching records found', subtitle = 'Try adjusting your search query or active category filters.', showReset = false) {
    return `
      <div class="empty-state-panel">
        <div class="empty-state-icon">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
            <circle cx="11" cy="11" r="8"></circle>
            <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
          </svg>
        </div>
        <div class="empty-state-title">${AppUtils.escapeHtml(title)}</div>
        <div class="empty-state-sub">${AppUtils.escapeHtml(subtitle)}</div>
        ${showReset ? `
          <button type="button" class="action-btn" onclick="window.resetActiveFilters()" style="margin-top:0.5rem;">
            Reset Search & Filters
          </button>
        ` : ''}
      </div>
    `;
  },

  /**
   * Renders high-precision SVG stacked bar & trend line timeline chart
   * with custom floating HTML tooltip on hover and click-to-drill
   */
  renderTimelineChartSVG(dailySeries, onDayClickFnName = 'window.handleDayClick') {
    if (!dailySeries || dailySeries.length === 0) {
      return `<div style="text-align:center;padding:2rem;color:var(--text-muted);">No daily activity in this horizon</div>`;
    }

    const w = 840;
    const h = 220;
    const padL = 40;
    const padR = 40;
    const padT = 20;
    const padB = 30;
    const chartW = w - padL - padR;
    const chartH = h - padT - padB;

    const maxCases = Math.max(...dailySeries.map(d => d.cases || 0), 10);
    const maxMrp = Math.max(...dailySeries.map(d => d.mrp || 0), 1000);
    const numDays = dailySeries.length;
    const barWidth = Math.max(8, Math.min(32, (chartW / numDays) * 0.65));
    const stepX = chartW / numDays;

    let barsSVG = '';
    let mrpPoints = [];

    // Identify latest active day index for highlight
    let latestActiveIdx = dailySeries.length - 1;
    for (let k = dailySeries.length - 1; k >= 0; k--) {
      if ((dailySeries[k].cases || 0) > 0) {
        latestActiveIdx = k;
        break;
      }
    }

    dailySeries.forEach((d, idx) => {
      const cx = padL + idx * stepX + stepX / 2;
      const bTotal = d.cases || 0;
      const bBeer = d.beer_cases || 0;
      const bImfl = d.imfl_cases || 0;
      const bCs = d.cs_cases || 0;
      const isLatest = idx === latestActiveIdx;

      // Heights
      const hTotal = (bTotal / maxCases) * chartH;
      const hBeer = (bBeer / maxCases) * chartH;
      const hImfl = (bImfl / maxCases) * chartH;
      const hCs = (bCs / maxCases) * chartH;

      const yBottom = padT + chartH;
      const yCs = yBottom - hCs;
      const yImfl = yCs - hImfl;
      const yBeer = yImfl - hBeer;

      const rx = cx - barWidth / 2;

      const tooltipData = JSON.stringify({
        date: d.date_str,
        day: d.day,
        total: AppUtils.formatNumber(bTotal),
        beer: AppUtils.formatNumber(bBeer),
        imfl: AppUtils.formatNumber(bImfl),
        cs: AppUtils.formatNumber(bCs),
        mrp: AppUtils.formatCurrencyINR(d.mrp, true)
      }).replace(/"/g, '&quot;');

      // Bar Segments (Bottom: CS, Mid: IMFL, Top: Beer)
      barsSVG += `
        <g class="chart-day-group ${isLatest ? 'is-latest' : ''}" style="cursor:pointer;" 
           data-tooltip="${tooltipData}"
           onmouseenter="AppComponents.showChartTooltip(event, this)"
           onmouseleave="AppComponents.hideChartTooltip()"
           onclick="${onDayClickFnName}('${d.date_key}')">
          <!-- Background hover hit target -->
          <rect x="${cx - stepX/2}" y="${padT}" width="${stepX}" height="${chartH}" fill="${isLatest ? 'rgba(245, 158, 11, 0.05)' : 'transparent'}" class="chart-hit-area" />
          ${hCs > 0 ? `<rect x="${rx}" y="${yCs}" width="${barWidth}" height="${hCs}" fill="var(--brand-cs)" opacity="0.88" rx="1"/>` : ''}
          ${hImfl > 0 ? `<rect x="${rx}" y="${yImfl}" width="${barWidth}" height="${hImfl}" fill="var(--brand-imfl)" opacity="0.88" rx="1"/>` : ''}
          ${hBeer > 0 ? `<rect x="${rx}" y="${yBeer}" width="${barWidth}" height="${hBeer}" fill="var(--brand-beer)" opacity="0.88" rx="2"/>` : ''}
          ${isLatest && hTotal > 0 ? `<circle cx="${cx}" cy="${Math.max(padT + 4, yBeer - 6)}" r="2.5" fill="var(--accent-amber)" class="chart-latest-indicator" />` : ''}
          <!-- X-Axis label -->
          <text x="${cx}" y="${yBottom + 16}" fill="${isLatest ? 'var(--accent-amber)' : 'var(--text-muted)'}" font-weight="${isLatest ? '700' : '400'}" font-size="10" font-family="var(--font-mono)" text-anchor="middle">
            ${d.date_key.slice(6, 8)}
          </text>
        </g>
      `;

      // MRP Line point
      const mrpY = padT + chartH - ((d.mrp || 0) / maxMrp) * chartH;
      mrpPoints.push(`${cx.toFixed(1)},${mrpY.toFixed(1)}`);
    });

    const mrpPolyline = mrpPoints.join(' ');
    const gridSteps = [0.25, 0.5, 0.75, 1];
    const gridLinesSVG = gridSteps.map(frac => {
      const gy = padT + chartH * (1 - frac);
      const labelVal = Math.round(maxCases * frac);
      return `
        <line x1="${padL}" y1="${gy.toFixed(1)}" x2="${w - padR}" y2="${gy.toFixed(1)}" stroke="var(--border-hairline)" stroke-dasharray="3,3" />
        <text x="${padL - 6}" y="${(gy + 3).toFixed(1)}" fill="var(--text-muted)" font-size="9" font-family="var(--font-mono)" text-anchor="end">${labelVal}</text>
      `;
    }).join('');

    return `
      <div style="position:relative;width:100%;overflow-x:auto;" id="timeline-chart-wrapper">
        <svg class="timeline-chart-svg" viewBox="0 0 ${w} ${h}" style="width:100%;min-width:600px;height:auto;display:block;">
          <!-- Horizontal Grid lines -->
          ${gridLinesSVG}
          <line x1="${padL}" y1="${padT + chartH}" x2="${w - padR}" y2="${padT + chartH}" stroke="var(--border-strong)" />

          <!-- Bars -->
          ${barsSVG}

          <!-- MRP Trend Line -->
          <polyline fill="none" stroke="var(--accent-amber)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" points="${mrpPolyline}" />
          ${dailySeries.map((d, idx) => {
            const [x, y] = mrpPoints[idx].split(',');
            return `<circle cx="${x}" cy="${y}" r="3" fill="var(--bg-canvas)" stroke="var(--accent-amber)" stroke-width="1.8" />`;
          }).join('')}
        </svg>
        <div id="chart-floating-tooltip" class="chart-floating-tooltip"></div>
      </div>
      <div style="display:flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:0.5rem 1.15rem;margin-top:0.6rem;font-size:0.75rem;color:var(--text-secondary);">
        <span style="display:flex;align-items:center;gap:5px;"><span class="cat-dot dot-beer"></span>Beer</span>
        <span style="display:flex;align-items:center;gap:5px;"><span class="cat-dot dot-imfl"></span>IMFL</span>
        <span style="display:flex;align-items:center;gap:5px;"><span class="cat-dot dot-cs"></span>CS</span>
        <span style="display:flex;align-items:center;gap:5px;"><span style="width:14px;height:2px;background:var(--accent-amber);display:inline-block;border-radius:1px;"></span>MRP Trend</span>
      </div>
    `;
  },

  showChartTooltip(event, el) {
    const raw = el.getAttribute('data-tooltip');
    if (!raw) return;
    try {
      const data = JSON.parse(raw);
      const tip = document.getElementById('chart-floating-tooltip');
      const wrap = document.getElementById('timeline-chart-wrapper');
      if (!tip || !wrap) return;
      tip.innerHTML = `
        <div style="font-weight:700;color:var(--text-primary);margin-bottom:3px;">${data.date} <span style="font-weight:400;color:var(--text-muted);">(${data.day})</span></div>
        <div style="display:flex;justify-content:space-between;gap:12px;color:var(--text-secondary);font-size:0.75rem;">
          <span>Total Dispatched:</span><strong style="color:var(--text-primary);">${data.total} cs</strong>
        </div>
        <div style="display:flex;justify-content:space-between;gap:12px;font-size:0.75rem;margin-top:2px;">
          <span><span class="cat-dot dot-beer"></span> ${data.beer} cs</span>
          <span><span class="cat-dot dot-imfl"></span> ${data.imfl} cs</span>
          <span><span class="cat-dot dot-cs"></span> ${data.cs} cs</span>
        </div>
        <div style="display:flex;justify-content:space-between;gap:12px;margin-top:4px;padding-top:4px;border-top:1px solid var(--border-hairline);color:var(--accent-amber);font-size:0.75rem;font-weight:700;">
          <span>Turnover (MRP):</span><span>${data.mrp}</span>
        </div>
      `;
      tip.style.display = 'block';

      const rect = el.getBoundingClientRect();
      const wrapRect = wrap.getBoundingClientRect();
      const tipWidth = tip.offsetWidth || 195;
      const tipHeight = tip.offsetHeight || 95;
      const scrollLeft = wrap.scrollLeft || 0;
      const desiredLeft = (rect.left - wrapRect.left + scrollLeft) + (rect.width / 2) - (tipWidth / 2);
      const maxLeft = scrollLeft + wrap.clientWidth - tipWidth - 10;
      const minLeft = scrollLeft + 10;
      tip.style.left = Math.max(minLeft, Math.min(maxLeft, desiredLeft)) + 'px';

      const topPos = Math.max(8, Math.min(wrap.clientHeight - tipHeight - 8, 12));
      tip.style.top = topPos + 'px';
    } catch (e) {}
  },

  hideChartTooltip() {
    const tip = document.getElementById('chart-floating-tooltip');
    if (tip) tip.style.display = 'none';
  },

  /**
   * Shared floor pick-list renderer for Products and Indents workspaces (Fix 2)
   */
  renderFloorPickList(list, options = {}) {
    if (!list || list.length === 0) {
      return `
        <div class="empty-state-card" style="padding:3rem 1rem;text-align:center;">
          <span class="status-dot dot-success" style="width:10px;height:10px;display:inline-block;margin-bottom:0.75rem;"></span>
          <div style="font-weight:700;color:var(--text-primary);font-size:1.1rem;margin-bottom:0.25rem;">Warehouse Floor Clear</div>
          <div style="color:var(--text-secondary);font-size:0.875rem;">No unfulfilled indents or bottlenecked SKUs pending loading.</div>
        </div>
      `;
    }

    const totalEqCases = list.reduce((sum, item) => sum + (Number(item.total_cases_eq) || 0), 0);
    const totalCasesOnly = list.reduce((sum, item) => sum + (Number(item.cases) || 0), 0);
    const totalBottlesOnly = list.reduce((sum, item) => sum + (Number(item.bottles) || 0), 0);
    const totalIndents = list.reduce((sum, item) => sum + (Number(item.permits_count) || 0), 0);

    const rowsHTML = list.map((item, idx) => {
      const licenseesList = Array.isArray(item.licensees) ? item.licensees : [];
      const licenseesTooltip = AppUtils.escapeHtml(licenseesList.join(', '));
      const licenseesDisplay = licenseesList.length > 0 
        ? (licenseesList.length === 1 
            ? AppUtils.escapeHtml(licenseesList[0]) 
            : `${AppUtils.escapeHtml(licenseesList[0])} <span class="badge-subtle">+${licenseesList.length - 1} more</span>`)
        : '<span style="color:var(--text-muted);">—</span>';

      return `
        <tr>
          <td style="color:var(--text-muted);font-family:var(--font-mono);font-size:0.75rem;width:36px;">${idx + 1}</td>
          <td>
            <div style="font-weight:600;color:var(--text-primary);">${AppUtils.escapeHtml(item.brand_name)}</div>
            <div style="font-size:0.75rem;color:var(--text-secondary);margin-top:2px;">
              ${AppComponents.renderCategoryBadge(item.category)}
            </div>
          </td>
          <td>
            <span class="pack-pill">${AppUtils.escapeHtml(item.pack_size)}</span>
          </td>
          <td class="text-right" style="font-family:var(--font-mono);font-weight:600;color:var(--text-primary);">
            ${AppUtils.formatInteger(item.cases)}
          </td>
          <td class="text-right" style="font-family:var(--font-mono);color:var(--text-secondary);">
            ${AppUtils.formatInteger(item.bottles)}
          </td>
          <td class="text-right" style="font-family:var(--font-mono);font-weight:700;color:var(--accent-amber);">
            ${AppUtils.formatNumber(item.total_cases_eq)} cs
          </td>
          <td class="text-center">
            <span class="badge-count" style="font-weight:600;">${item.permits_count}</span>
          </td>
          <td style="font-size:0.8rem;max-width:220px;" title="${licenseesTooltip}">
            ${licenseesDisplay}
          </td>
        </tr>
      `;
    }).join('');

    // Responsive Mobile Cards View (< 768px)
    const mobileCardsHTML = `
      <div class="mobile-cards-view">
        ${list.map((item, idx) => {
          const licenseesList = Array.isArray(item.licensees) ? item.licensees : [];
          const licenseesDisplay = licenseesList.length > 0 
            ? (licenseesList.length === 1 
                ? AppUtils.escapeHtml(licenseesList[0]) 
                : `${AppUtils.escapeHtml(licenseesList[0])} <span class="badge-subtle">+${licenseesList.length - 1} more</span>`)
            : '<span style="color:var(--text-muted);">—</span>';

          return `
            <div class="mobile-entity-card">
              <div class="mobile-card-header">
                <div>
                  <div class="mobile-card-title">${AppUtils.escapeHtml(item.brand_name)}</div>
                  <div class="mobile-card-meta" style="margin-top:3px;display:flex;align-items:center;gap:4px;">
                    ${AppComponents.renderCategoryBadge(item.category)}
                    <span class="pack-pill">${AppUtils.escapeHtml(item.pack_size)}</span>
                  </div>
                </div>
                <div class="mobile-card-stat">
                  <div class="mobile-stat-primary" style="color:var(--accent-amber);">${AppUtils.formatNumber(item.total_cases_eq)} cs</div>
                  <div class="mobile-stat-secondary">${item.permits_count} ${item.permits_count === 1 ? 'indent' : 'indents'}</div>
                </div>
              </div>

              <div class="mobile-card-metrics-grid" style="margin-top:0.6rem;">
                <div>
                  <span class="m-metric-label">Cases to Load</span>
                  <span class="m-metric-val" style="font-weight:700;">${AppUtils.formatInteger(item.cases)} cs</span>
                </div>
                <div>
                  <span class="m-metric-label">Loose Bottles</span>
                  <span class="m-metric-val">${AppUtils.formatInteger(item.bottles)} btls</span>
                </div>
                <div>
                  <span class="m-metric-label">Total Needed</span>
                  <span class="m-metric-val" style="color:var(--accent-amber);">${AppUtils.formatNumber(item.total_cases_eq)} cs</span>
                </div>
              </div>

              ${licenseesList.length > 0 ? `
                <div style="font-size:0.75rem;color:var(--text-muted);margin-top:0.6rem;padding-top:0.5rem;border-top:1px solid var(--border-hairline);">
                  <span style="font-weight:600;color:var(--text-secondary);">Waiting:</span> ${licenseesDisplay}
                </div>
              ` : ''}
            </div>
          `;
        }).join('')}
      </div>
    `;

    return `
      <div class="data-table-container" id="floor-picklist-view">
        <div style="display:flex;justify-content:space-between;align-items:center;padding:0.875rem 1.25rem;border-bottom:1px solid var(--border-hairline);background:var(--bg-elevated);flex-wrap:wrap;gap:0.75rem;">
          <div>
            <span style="font-weight:700;color:var(--text-primary);font-size:0.95rem;">Warehouse Floor Loading Pick-List</span>
            <span style="color:var(--text-secondary);font-size:0.8rem;margin-left:0.5rem;">(${list.length} SKUs awaiting loading)</span>
          </div>
          <div style="display:flex;gap:0.75rem;align-items:center;flex-wrap:wrap;">
            <div style="display:flex;gap:1rem;align-items:center;font-size:0.85rem;margin-right:0.5rem;">
              <span>Cases: <strong style="color:var(--text-primary);">${AppUtils.formatInteger(totalCasesOnly)} cs</strong></span>
              <span>Loose: <strong style="color:var(--text-secondary);">${AppUtils.formatInteger(totalBottlesOnly)} btls</strong></span>
              <span>Total: <strong style="color:var(--accent-amber);">${AppUtils.formatNumber(totalEqCases)} cs</strong></span>
            </div>
            <div style="display:flex;gap:0.5rem;">
              <button class="action-btn" data-action="copy-picklist" title="Copy clean WhatsApp pick-list" style="padding:4px 10px;font-size:0.75rem;">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                <span>Copy Pick-List</span>
              </button>
              <button class="action-btn" data-action="print-picklist" title="Print warehouse pick-list" style="padding:4px 10px;font-size:0.75rem;">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>
                <span>Print</span>
              </button>
            </div>
          </div>
        </div>

        ${mobileCardsHTML}

        <div class="data-table-wrapper desktop-table-view">
          <table class="data-table">
            <thead>
              <tr>
                <th style="width:36px;">#</th>
                <th>Product / Brand</th>
                <th>Pack</th>
                <th class="text-right">Cases to Load</th>
                <th class="text-right">Loose Btls</th>
                <th class="text-right">Total Eq Cases</th>
                <th class="text-center">Indents Waiting</th>
                <th>Waiting Retailers</th>
              </tr>
            </thead>
            <tbody>
              ${rowsHTML}
            </tbody>
            <tfoot>
              <tr style="font-weight:700;background:var(--bg-elevated);border-top:2px solid var(--border-strong);">
                <td colspan="3">Total Pending Dispatch Requirements</td>
                <td class="text-right" style="font-family:var(--font-mono);">${AppUtils.formatInteger(totalCasesOnly)}</td>
                <td class="text-right" style="font-family:var(--font-mono);">${AppUtils.formatInteger(totalBottlesOnly)}</td>
                <td class="text-right" style="font-family:var(--font-mono);color:var(--accent-amber);">${AppUtils.formatNumber(totalEqCases)} cs</td>
                <td class="text-center" style="font-family:var(--font-mono);">${totalIndents}</td>
                <td></td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    `;
  },

  formatPickListText(list) {
    if (!list || list.length === 0) return 'No pending items in floor pick-list.';
    const totalEq = list.reduce((s, i) => s + (Number(i.total_cases_eq) || 0), 0);
    const totalCs = list.reduce((s, i) => s + (Number(i.cases) || 0), 0);
    const totalBtl = list.reduce((s, i) => s + (Number(i.bottles) || 0), 0);

    let text = `📋 *BORGOHAIN ENTERPRISES — WAREHOUSE FLOOR PICK-LIST*\n`;
    text += `📦 *Total Requirements:* *${AppUtils.formatNumber(totalEq)} cs* (${AppUtils.formatInteger(totalCs)} cases + ${AppUtils.formatInteger(totalBtl)} loose btls)\n`;
    text += `🔢 *Pending SKUs:* ${list.length}\n`;
    text += `-----------------------------------------\n`;

    list.forEach((item, idx) => {
      const licensees = Array.isArray(item.licensees) ? item.licensees.slice(0, 2).join(', ') : '';
      text += `${idx + 1}. *${item.brand_name}* [${item.pack_size}]\n`;
      text += `   👉 *${AppUtils.formatInteger(item.cases)} cs* + ${AppUtils.formatInteger(item.bottles)} btls (= *${AppUtils.formatNumber(item.total_cases_eq)} cs*)\n`;
      if (licensees) {
        const more = item.licensees.length > 2 ? ` (+${item.licensees.length - 2} more)` : '';
        text += `   🏪 ${licensees}${more}\n`;
      }
    });

    text += `-----------------------------------------\n`;
    text += `_Generated via PermTrack Enterprise Terminal_`;
    return text;
  }
};

window.AppComponents = AppComponents;
