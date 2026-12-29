/**
 * PermTrack Enterprise — Workspace 6: Yard & Inbound Stock Command Center
 * Self-sufficient portal control with bidirectional Google Sheets sync:
 * - 4 Views: Yard Board (Kanban + Drag & Drop), Fleet Ledger (Multi-Select + Batch),
 *   Inbound Stock Intelligence (Brand/Pack/Supplier Matrix), and Filtered History.
 * - Persistent Truck Control Cockpit (Prev/Next, 1-tap Stage & Bay, Inline Dates/Docs/Notes/Shortage, Full Edit & Delete).
 * - 15-second "+ Add Truck" Native Modal with Interactive Cargo/Bifurcation Builder.
 */
const WorkspaceTrucks = {
  _debounceTimer: null,
  _updatingTruckId: null,
  _pendingMutations: new Map(),
  _mutationSeq: 0,
  _justLandedIds: new Set(),
  _lastQuickStageAt: 0,
  _syncStatusPollTimer: null,
  _sortCol: 'priority',
  _sortDir: 'asc',
  _displayLimit: 60,
  _selectedIds: new Set(),
  _incidentsExpanded: true,
  _completedMatchesExpanded: false,
  _drawerEditMode: false,
  _drawerCurrentId: null,
  _drawerOrderedIds: [],
  _dragTruckId: null,
  _pendingDeleteTruckId: null,
  _cargoRowsAdd: [],
  _cargoRowsEdit: [],
  _activeMobileStage: 'ALL_ACTIVE',

  INCIDENT_PRESETS: ['Vehicle Breakdown', 'Border Checkpost', 'Excise Delay', 'Shortage/Breakage'],

  // =========================================================================
  // FORMATTING & DATE HELPERS
  // =========================================================================
  getTodayISTDateObj() {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date());
    const map = {};
    parts.forEach(p => { map[p.type] = p.value; });
    return {
      iso: `${map.year}-${map.month}-${map.day}`,
      key: `${map.year}${map.month}${map.day}`,
      display: this.isoToSheetDate(`${map.year}-${map.month}-${map.day}`)
    };
  },

  getOffsetISTIso(offsetDays) {
    const today = this.getTodayISTDateObj().iso;
    const [y, m, d] = today.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + offsetDays));
    const yy = dt.getUTCFullYear();
    const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(dt.getUTCDate()).padStart(2, '0');
    return `${yy}-${mm}-${dd}`;
  },

  isoToSheetDate(iso) {
    if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso || '';
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const [y, m, d] = iso.split('-').map(Number);
    return `${d}-${months[m - 1] || 'Jan'}-${y}`;
  },

  sheetDateToIso(str) {
    if (!str) return '';
    const s = String(str).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    const months = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
    const m1 = s.match(/^(\d{1,2})[-/\s]([A-Za-z]{3,})[-/\s](\d{2,4})$/);
    if (m1) {
      const mm = months[m1[2].slice(0, 3).toLowerCase()];
      const yy = m1[3].length === 2 ? `20${m1[3]}` : m1[3];
      if (mm) return `${yy}-${mm}-${m1[1].padStart(2, '0')}`;
    }
    const m2 = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})$/);
    if (m2) {
      const yy = m2[3].length === 2 ? `20${m2[3]}` : m2[3];
      return `${yy}-${m2[2].padStart(2, '0')}-${m2[1].padStart(2, '0')}`;
    }
    return '';
  },

  parseTruckDate(str) {
    const iso = this.sheetDateToIso(str);
    if (!iso) return 0;
    const [y, m, d] = iso.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  },

  daysBetweenDates(startStr, endStr) {
    const t1 = this.parseTruckDate(startStr);
    const t2 = this.parseTruckDate(endStr);
    if (!t1 || !t2 || t2 < t1) return null;
    return Math.round((t2 - t1) / 86400000);
  },

  formatTruckPlate(plate) {
    const raw = String(plate || '').trim().toUpperCase().replace(/\s+/g, '');
    const m = raw.match(/^([A-Z]{2})(\d{2})([A-Z]{1,3})(\d{1,4})$/);
    if (m) return `${m[1]} ${m[2]} ${m[3]} ${m[4]}`;
    return String(plate || '').trim().toUpperCase();
  },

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

  normalizeStatus(st) {
    const s = String(st || '').trim().toLowerCase();
    if (s === 'completed') return 'Completed';
    if (s === 'unloading') return 'Unloading';
    if (s === 'not opened') return 'Not Opened';
    return 'Not Arrived';
  },

  statusDisplayLabel(st) {
    const norm = this.normalizeStatus(st);
    if (norm === 'Not Opened') return 'At Gate';
    if (norm === 'Not Arrived') return 'In Transit';
    return norm;
  },

  // =========================================================================
  // CARGO / BIFURCATION PARSING & FORMATTING
  // =========================================================================
  parseBifurcationEntries(bifStr) {
    if (!bifStr) return [];
    const raw = String(bifStr).trim();
    if (!raw) return [];
    if (raw.includes(';')) {
      return raw.split(';').map(s => s.trim()).filter(Boolean);
    }
    if (raw.includes('(')) {
      return raw.split(/\)\s*,\s*/).map((s, idx, arr) => {
        const clean = s.trim();
        return (idx < arr.length - 1 && !clean.endsWith(')')) ? `${clean})` : clean;
      }).filter(Boolean);
    }
    return raw.split(',').map(s => s.trim()).filter(Boolean);
  },

  parseBifurcationToRows(bifStr, fallbackBrands = '', fallbackQty = 0) {
    const entries = this.parseBifurcationEntries(bifStr);
    const rows = [];
    entries.forEach(entry => {
      const m = entry.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
      if (m) {
        const row = { brand: m[1].trim(), full: 0, half: 0, quarter: 0, can: 0, bottle: 0, cs: 0, ca: 0 };
        m[2].split(/[,;]/).forEach(tok => {
          const kv = tok.split(':');
          if (kv.length === 2) {
            const k = kv[0].trim().toLowerCase();
            const v = parseInt(kv[1].trim().replace(/,/g, ''), 10) || 0;
            if (k.startsWith('full') || k === '750') row.full += v;
            else if (k.startsWith('half') || k === '375') row.half += v;
            else if (k.startsWith('qtr') || k.startsWith('quarter') || k === '180' || k === 'nip') row.quarter += v;
            else if (k.startsWith('can') || k === '500') row.can += v;
            else if (k.startsWith('btl') || k.startsWith('bottle') || k === '650') row.bottle += v;
            else if (k === 'cs') row.cs += v;
            else if (k === 'ca') row.ca += v;
          }
        });
        rows.push(row);
      } else if (entry) {
        rows.push({ brand: entry, full: 0, half: 0, quarter: 0, can: 0, bottle: 0, cs: 0, ca: 0 });
      }
    });
    if (rows.length === 0 && fallbackBrands) {
      rows.push({ brand: fallbackBrands.split(',')[0].trim(), full: 0, half: 0, quarter: 0, can: 0, bottle: 0, cs: 0, ca: 0 });
    }
    if (rows.length === 0) {
      rows.push({ brand: '', full: 0, half: 0, quarter: 0, can: 0, bottle: 0, cs: 0, ca: 0 });
    }
    return rows;
  },

  serializeCargoRows(rows) {
    const bifParts = [];
    const brandNames = [];
    let total = 0;
    const packSpecs = [
      ['full', 'Full'],
      ['half', 'Half'],
      ['quarter', 'Quarter'],
      ['can', 'Can'],
      ['bottle', 'Bottle'],
      ['cs', 'CS'],
      ['ca', 'CA']
    ];
    (rows || []).forEach(r => {
      const name = String(r.brand || '').trim();
      const packs = [];
      let rowSum = 0;
      packSpecs.forEach(([key, label]) => {
        const v = parseInt(r[key], 10) || 0;
        if (v > 0) {
          packs.push(`${label}: ${v}`);
          rowSum += v;
        }
      });
      total += rowSum;
      if (name) {
        brandNames.push(name);
        if (packs.length > 0) {
          bifParts.push(`${name} (${packs.join(', ')})`);
        } else {
          bifParts.push(name);
        }
      }
    });
    return {
      bifurcation: bifParts.join('; '),
      liquor_types: [...new Set(brandNames)].join(', '),
      total_quantity: total
    };
  },

  renderCockpitBifurcation(bifStr, fallbackLiquorTypes) {
    const entries = this.parseBifurcationEntries(bifStr);
    if (!entries.length) {
      const raw = (fallbackLiquorTypes || '').trim();
      if (!raw) return `<div class="cockpit-bif-empty">No cargo breakdown recorded</div>`;
      return `<div class="cockpit-bif-fallback">${AppUtils.escapeHtml(raw)}</div>`;
    }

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
        let brandSum = 0;
        const packPills = packTokens.map(tok => {
          const kv = tok.split(':');
          if (kv.length === 2) {
            const num = parseInt(kv[1].trim().replace(/[^\d]/g, ''), 10) || 0;
            brandSum += num;
            return `<span class="truck-pack-pill">${AppUtils.escapeHtml(abbreviatePack(kv[0]))} <strong>${AppUtils.escapeHtml(kv[1].trim())}</strong></span>`;
          }
          return `<span class="truck-pack-pill">${AppUtils.escapeHtml(tok)}</span>`;
        }).join('');
        return `
          <div class="cockpit-bif-item">
            <div class="cockpit-bif-top">
              <span class="cockpit-bif-brand">${AppUtils.escapeHtml(brand)}</span>
              ${brandSum > 0 ? `<span class="cockpit-bif-sub num-tabular">${this.formatCasesClean(brandSum)} cs</span>` : ''}
            </div>
            <div class="cockpit-bif-packs">${packPills}</div>
          </div>
        `;
      }
      return `
        <div class="cockpit-bif-item">
          <div class="cockpit-bif-top">
            <span class="cockpit-bif-brand">${AppUtils.escapeHtml(entry)}</span>
          </div>
        </div>
      `;
    }).join('');

    return `<div class="cockpit-bif-list">${rowsHTML}</div>`;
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

    return `<div class="truck-bif-list${entries.length >= 4 ? ' truck-bif-dense' : ''}">${rowsHTML}</div>`;
  },

  renderBondTag(cat) {
    const c = (cat || 'IMFL').toUpperCase();
    if (c === 'BEER') return `<span class="cat-badge cat-beer">BEER</span>`;
    if (c === 'CS') return `<span class="cat-badge cat-cs">CS</span>`;
    return `<span class="cat-badge cat-imfl">IMFL</span>`;
  },

  renderStatusBadge(t) {
    const st = this.normalizeStatus(t.status);
    let badge = '';
    if (st === 'Unloading') badge = `<span class="truck-status-pill pill-unloading">Unloading</span>`;
    else if (st === 'Not Opened') badge = `<span class="truck-status-pill pill-gate">At Gate</span>`;
    else if (st === 'Completed') badge = `<span class="truck-status-pill pill-completed">Completed</span>`;
    else badge = `<span class="truck-status-pill pill-transit">In Transit</span>`;

    if (t.is_incident) {
      badge += ` <span class="truck-status-pill pill-incident" title="${AppUtils.escapeHtml(t.incident_note || 'Exception flagged')}">Alert</span>`;
    }
    return badge;
  },

  getTruckAging(t) {
    const st = this.normalizeStatus(t.status);
    if (st === 'Completed') return '';
    const todayIso = this.getTodayISTDateObj().iso;
    if (st === 'Not Opened' || st === 'Unloading') {
      const waitDays = this.daysBetweenDates(t.date_arrived, todayIso);
      if (waitDays === null) return '';
      if (waitDays === 0) return `<span class="truck-age-pill age-fresh">Arrived Today</span>`;
      if (waitDays >= 3) return `<span class="truck-age-pill age-warn">${waitDays}d in yard</span>`;
      return `<span class="truck-age-pill">${waitDays}d in yard</span>`;
    }
    const transitDays = this.daysBetweenDates(t.endorsement_date, todayIso);
    if (transitDays === null) return '';
    if (transitDays >= 4) return `<span class="truck-age-pill age-warn">${transitDays}d en route</span>`;
    if (transitDays === 0) return `<span class="truck-age-pill age-fresh">Endorsed Today</span>`;
    return `<span class="truck-age-pill">${transitDays}d en route</span>`;
  },

  renderDocMiniBadges(t) {
    const pmt = (t.permit_number || '').trim();
    const pass = (t.pass_number || '').trim();
    if (!pmt && !pass) return '';
    const pills = [];
    if (pmt) pills.push(`<span class="truck-doc-pill" title="Permit # ${AppUtils.escapeHtml(pmt)}">Pmt ${AppUtils.escapeHtml(pmt)}</span>`);
    if (pass) pills.push(`<span class="truck-doc-pill doc-pass" title="Pass # ${AppUtils.escapeHtml(pass)}">Pass ${AppUtils.escapeHtml(pass)}</span>`);
    return `<div class="truck-doc-pills-row">${pills.join('')}</div>`;
  },

  // =========================================================================
  // FILTERING & PERIOD HELPERS
  // =========================================================================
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
    const fields = [
      t.truck_number,
      (t.truck_number || '').replace(/\s+/g, ''),
      t.supplier,
      t.liquor_types,
      t.bifurcation,
      t.endorsement_date,
      t.date_arrived,
      t.date_completed,
      t.incident_note,
      t.yard_notes,
      t.bay,
      t.driver_phone,
      t.permit_number,
      t.pass_number
    ];
    return fields.some(f => {
      const s = String(f || '').toLowerCase();
      return s.includes(q) || s.includes(compactQ);
    });
  },

  matchesPeriod(dateStr, period, customStart = null, customEnd = null) {
    if (!period || period === 'all' || period === 'pipeline') return true;
    const iso = this.sheetDateToIso(dateStr);
    if (!iso) return false;
    const todayIso = this.getTodayISTDateObj().iso;
    if (period === 'today') return iso === todayIso;
    if (period === '7d') return iso >= this.getOffsetISTIso(-6) && iso <= todayIso;
    if (period === 'month') return iso.slice(0, 7) === todayIso.slice(0, 7);
    if (period === 'range') {
      const s = customStart || AppState.truckCustomStart || this.getOffsetISTIso(-6);
      const e = customEnd || AppState.truckCustomEnd || todayIso;
      return iso >= s && iso <= e;
    }
    return true;
  },

  getAllSuppliers(trucks) {
    const counts = {};
    (trucks || []).forEach(t => {
      const s = (t.supplier || '').trim();
      if (s) counts[s] = (counts[s] || 0) + 1;
    });
    return {
      counts,
      sorted: Object.keys(counts).sort((a, b) => a.localeCompare(b))
    };
  },

  getFilteredTrucks(catTrucks, overrideTab = null, overridePeriod = null) {
    let list = [...catTrucks];
    const tab = overrideTab || AppState.truckStatusTab || 'ACTIVE';

    if (tab === 'ACTIVE') {
      list = list.filter(t => this.normalizeStatus(t.status) !== 'Completed');
    } else if (tab === 'NOT ARRIVED') {
      list = list.filter(t => this.normalizeStatus(t.status) === 'Not Arrived');
    } else if (tab === 'NOT OPENED') {
      list = list.filter(t => this.normalizeStatus(t.status) === 'Not Opened');
    } else if (tab === 'UNLOADING') {
      list = list.filter(t => this.normalizeStatus(t.status) === 'Unloading');
    } else if (tab === 'INCIDENTS') {
      list = list.filter(t => Boolean(t.is_incident || t.has_shortage));
    } else if (tab === 'COMPLETED') {
      list = list.filter(t => this.normalizeStatus(t.status) === 'Completed');
      if (overridePeriod) {
        list = list.filter(t => this.matchesPeriod(t.date_completed || t.endorsement_date, overridePeriod));
      }
    }

    const supFilter = (AppState.truckSupplierFilter || '').trim();
    if (supFilter) {
      list = list.filter(t => (t.supplier || '').trim() === supFilter);
    }

    const query = (AppState.truckSearchQuery || '').trim();
    if (query) {
      list = list.filter(t => this.matchesSearchQuery(t, query));
    }

    const sortCol = this._sortCol || 'priority';
    const sortDir = this._sortDir === 'asc' ? 1 : -1;
    const statusRank = (t) => {
      const s = this.normalizeStatus(t.status);
      if (s === 'Unloading') return 1;
      if (s === 'Not Opened') return 2;
      if (s === 'Not Arrived') return 3;
      return 4;
    };

    list.sort((a, b) => {
      if (sortCol === 'priority') {
        const ra = statusRank(a);
        const rb = statusRank(b);
        if (ra !== rb) return (ra - rb) * sortDir;
        if (ra === 4) {
          return this.parseTruckDate(b.date_completed || b.endorsement_date) - this.parseTruckDate(a.date_completed || a.endorsement_date);
        }
        return this.parseTruckDate(b.endorsement_date) - this.parseTruckDate(a.endorsement_date);
      }
      if (sortCol === 'endorsed') return (this.parseTruckDate(a.endorsement_date) - this.parseTruckDate(b.endorsement_date)) * sortDir;
      if (sortCol === 'completed') return (this.parseTruckDate(a.date_completed || a.endorsement_date) - this.parseTruckDate(b.date_completed || b.endorsement_date)) * sortDir;
      if (sortCol === 'truck') return (a.truck_number || '').localeCompare(b.truck_number || '') * sortDir;
      if (sortCol === 'supplier') return (a.supplier || '').localeCompare(b.supplier || '') * sortDir;
      if (sortCol === 'cases') return ((a.total_quantity || 0) - (b.total_quantity || 0)) * sortDir;
      if (sortCol === 'status') return (statusRank(a) - statusRank(b)) * sortDir;
      return 0;
    });

    return list;
  },

  // =========================================================================
  // MAIN RENDER & UNIFIED YARD COMMAND HEADER
  // =========================================================================
  async render() {
    const container = document.getElementById('workspace-trucks-content');
    if (!container) return;

    if (!AppState.trucksData) {
      // Instant-paint from localStorage warm snapshot on mobile while fetching fresh Sheets data silently
      const warmTrucks = (typeof AppAPI !== 'undefined' && AppAPI.loadTrucksSnapshot) ? AppAPI.loadTrucksSnapshot() : null;
      if (warmTrucks && Array.isArray(warmTrucks.trucks) && warmTrucks.trucks.length > 0) {
        AppState.trucksData = warmTrucks;
        if (!AppState.isLoadingTrucks) {
          AppAPI.fetchTruckEndorsements(false)
            .then(() => { if (AppState.activeWorkspace === 'trucks') this.render(); })
            .catch(() => {});
        }
      } else {
        container.innerHTML = (typeof AppComponents !== 'undefined' && AppComponents.renderSkeleton)
          ? AppComponents.renderSkeleton('trucks')
          : `<div style="text-align:center;padding:4rem;color:var(--text-muted);">Loading Live Yard…</div>`;
        if (AppState.isLoadingTrucks) return;
        try {
          await AppAPI.fetchTruckEndorsements();
          this.render();
        } catch (err) {
          container.innerHTML = `
            <div class="surface-panel" style="text-align:center;padding:3rem 1.5rem;max-width:480px;margin:1.5rem auto;">
              <div style="font-weight:700;font-size:1.05rem;color:var(--text-primary);margin-bottom:0.4rem;">Unable to Connect to Yard Sheets</div>
              <div style="font-size:0.84rem;color:var(--text-muted);margin-bottom:1.25rem;">${AppUtils.escapeHtml(err.message || 'Connection failed')}</div>
              <button type="button" class="action-btn" onclick="WorkspaceTrucks.render()" style="margin:0 auto;background:var(--accent-amber);color:#090B10;font-weight:700;border:none;">Retry Connection</button>
            </div>
          `;
        }
        return;
      }
    } else if (AppState.trucksData._isWarmSnapshot && !AppState.isLoadingTrucks) {
      // Refresh warm snapshot in background if it was pre-populated at cold boot
      AppAPI.fetchTruckEndorsements(false)
        .then(() => { if (AppState.activeWorkspace === 'trucks') this.render(); })
        .catch(() => {});
    }

    const data = AppState.trucksData || { kpis: {}, trucks: [] };
    const rawTrucks = data.trucks || [];
    const catTrucks = this.getCategoryFilteredTrucks(rawTrucks);
    const todayIso = this.getTodayISTDateObj().iso;

    const unloading = catTrucks.filter(t => this.normalizeStatus(t.status) === 'Unloading');
    const atGate = catTrucks.filter(t => this.normalizeStatus(t.status) === 'Not Opened');
    const inTransit = catTrucks.filter(t => this.normalizeStatus(t.status) === 'Not Arrived');
    const incidents = catTrucks.filter(t => Boolean(t.is_incident || t.has_shortage));
    const completedToday = catTrucks.filter(t => this.normalizeStatus(t.status) === 'Completed' && this.sheetDateToIso(t.date_completed) === todayIso);

    const sumCs = (arr) => arr.reduce((s, t) => s + (t.total_quantity || 0), 0);
    const viewMode = AppState.truckViewMode || 'board';
    const { counts: supplierCounts, sorted: sortedSuppliers } = this.getAllSuppliers(catTrucks);
    if (AppState.truckSupplierFilter && !supplierCounts[AppState.truckSupplierFilter]) {
      AppState.truckSupplierFilter = '';
    }

    const supplierOptions = sortedSuppliers.map(s =>
      `<option value="${AppUtils.escapeHtml(s)}" ${AppState.truckSupplierFilter === s ? 'selected' : ''}>${AppUtils.escapeHtml(s)} (${supplierCounts[s]})</option>`
    ).join('');

    const warningsHTML = (data.warnings && data.warnings.length > 0) ? `
      <div class="banner-notice" style="margin-bottom:0.65rem;display:flex;align-items:center;justify-content:space-between;gap:0.75rem;padding:0.5rem 0.85rem;background:rgba(245,158,11,0.1);border:1px solid rgba(245,158,11,0.25);border-radius:var(--radius-md);font-size:0.78rem;color:var(--accent-amber);">
        <span>Sheets sync notice: ${AppUtils.escapeHtml(data.warnings.join(' · '))}</span>
        <button type="button" class="action-btn" style="padding:2px 8px;font-size:0.72rem;" onclick="this.parentElement.remove()">Dismiss</button>
      </div>
    ` : '';

    const hasActiveTools = Boolean(AppState.truckSupplierFilter || (this._sortCol && this._sortCol !== 'priority'));
    const activeTotalCnt = unloading.length + atGate.length + inTransit.length;
    const mobStage = this._activeMobileStage || 'ALL_ACTIVE';

    // Pure Native Mobile Command Shell (Visible <= 768px — ~128px total chrome!)
    const mobileShellHTML = `
      <div class="yard-mobile-shell">
        <div class="mob-yard-top-bar">
          <div class="mob-yard-segmented" role="tablist" aria-label="Mobile yard views">
            <button type="button" role="tab" aria-selected="${viewMode === 'board' || viewMode === 'ledger'}" class="mob-seg-btn ${(viewMode === 'board' || viewMode === 'ledger') ? 'active' : ''}" data-action="set-view-mode" data-view="board">Yard</button>
            <button type="button" role="tab" aria-selected="${viewMode === 'stock'}" class="mob-seg-btn ${viewMode === 'stock' ? 'active' : ''}" data-action="set-view-mode" data-view="stock">Stock</button>
            <button type="button" role="tab" aria-selected="${viewMode === 'history'}" class="mob-seg-btn ${viewMode === 'history' ? 'active' : ''}" data-action="set-view-mode" data-view="history">History</button>
          </div>
          <button type="button" class="mob-icon-circle ${hasActiveTools ? 'has-dot' : ''}" data-action="open-mobile-tools" aria-label="Filter &amp; Yard Tools" title="Filter &amp; Yard Tools">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>
          </button>
          <button type="button" class="mob-icon-circle" data-action="refresh-fleet" aria-label="Sync Google Sheets" title="Sync Sheets">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
          </button>
        </div>

        ${viewMode !== 'stock' ? `
          <div class="mob-yard-search-wrap search-box-wrap ${AppState.truckSearchQuery ? 'has-value' : ''}">
            <svg class="search-icon-svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <circle cx="11" cy="11" r="8"></circle>
              <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
            </svg>
            <input
              type="search"
              id="trucks-mobile-search-input"
              class="search-input mob-search-inp"
              inputmode="search"
              enterkeyhint="search"
              autocomplete="off"
              placeholder="Plate (8134), permit, supplier, brand…"
              value="${AppUtils.escapeHtml(AppState.truckSearchQuery || '')}"
            />
            <button type="button" class="search-clear-btn" data-action="clear-truck-search" aria-label="Clear Search">✕</button>
          </div>
        ` : ''}

        ${(viewMode === 'board' || viewMode === 'ledger') ? `
          <div class="mob-stage-rail" role="tablist" aria-label="Yard stage filter">
            <button type="button" class="mob-stage-chip ${mobStage === 'ALL_ACTIVE' ? 'active' : ''}" data-action="set-mob-board-stage" data-stage="ALL_ACTIVE">Active <span>${activeTotalCnt}</span></button>
            <button type="button" class="mob-stage-chip ${mobStage === 'Unloading' ? 'active' : ''}" data-action="set-mob-board-stage" data-stage="Unloading"><i class="dot-amber"></i>Unloading <span>${unloading.length}</span></button>
            <button type="button" class="mob-stage-chip ${mobStage === 'Not Opened' ? 'active' : ''}" data-action="set-mob-board-stage" data-stage="Not Opened"><i class="dot-blue"></i>Gate <span>${atGate.length}</span></button>
            <button type="button" class="mob-stage-chip ${mobStage === 'Not Arrived' ? 'active' : ''}" data-action="set-mob-board-stage" data-stage="Not Arrived">Transit <span>${inTransit.length}</span></button>
            <button type="button" class="mob-stage-chip chip-alert ${mobStage === 'ALERTS' ? 'active' : ''} ${incidents.length > 0 ? 'has-alerts' : ''}" data-action="set-mob-board-stage" data-stage="ALERTS"><i class="dot-red"></i>Alerts <span>${incidents.length}</span></button>
            <button type="button" class="mob-stage-chip ${mobStage === 'Completed' ? 'active' : ''}" data-action="set-mob-board-stage" data-stage="Completed"><i class="dot-green"></i>Done <span>${completedToday.length}</span></button>
          </div>
        ` : ''}

        ${AppState.truckSupplierFilter ? `
          <div class="mob-active-filter-row">
            <button type="button" class="mob-filter-chip" data-action="clear-supplier-filter">
              <span>Supplier: ${AppUtils.escapeHtml(AppState.truckSupplierFilter)}</span>
              <span>✕</span>
            </button>
          </div>
        ` : ''}
      </div>
    `;

    // Desktop Unified Yard Command Header (Visible > 768px)
    const commandHeaderHTML = `
      <div class="yard-command-header yard-desktop-shell">
        <div class="yard-cmd-top">
          <div class="yard-view-switcher" role="tablist" aria-label="Yard operational views">
            <button type="button" role="tab" aria-selected="${viewMode === 'board'}" class="yard-view-tab ${viewMode === 'board' ? 'active' : ''}" data-action="set-view-mode" data-view="board">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="3" y="3" width="7" height="18" rx="1"/><rect x="14" y="3" width="7" height="11" rx="1"/></svg>
              <span>Yard Board</span>
            </button>
            <button type="button" role="tab" aria-selected="${viewMode === 'ledger'}" class="yard-view-tab ${viewMode === 'ledger' ? 'active' : ''}" data-action="set-view-mode" data-view="ledger">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>
              <span>Fleet Ledger</span>
            </button>
            <button type="button" role="tab" aria-selected="${viewMode === 'stock'}" class="yard-view-tab ${viewMode === 'stock' ? 'active' : ''}" data-action="set-view-mode" data-view="stock">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/></svg>
              <span>Inbound Stock</span>
            </button>
            <button type="button" role="tab" aria-selected="${viewMode === 'history'}" class="yard-view-tab ${viewMode === 'history' ? 'active' : ''}" data-action="set-view-mode" data-view="history">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
              <span>History</span>
            </button>
          </div>

          <div class="yard-cmd-actions">
            <button type="button" class="action-btn yard-add-btn" data-action="open-add-truck" title="Add Truck Endorsement (N)">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
              <span>Add Truck</span>
            </button>
            <button type="button" class="action-btn yard-util-btn" data-action="copy-fleet-bulletin" title="Copy WhatsApp Yard Bulletin">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
              <span class="yard-btn-lbl">Bulletin</span>
            </button>
            <button type="button" class="action-btn yard-util-btn" data-action="export-fleet-csv" title="Export Current View CSV">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
              <span class="yard-btn-lbl">CSV</span>
            </button>
            <button type="button" class="action-btn yard-util-btn" data-action="refresh-fleet" title="Sync Google Sheets (Last: ${AppUtils.escapeHtml(data.last_updated || 'Live')})">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
              <span class="yard-btn-lbl">Sync</span>
            </button>
          </div>
        </div>

        <div class="yard-cmd-pulse-row">
          <div class="yard-pulse-strip">
            <button type="button" class="pulse-chip chip-unloading" data-action="pulse-jump" data-stage="UNLOADING">
              <span class="status-dot" style="background:#f59e0b;"></span>
              <span class="pulse-lbl">Unloading</span>
              <strong class="num-tabular">${unloading.length}</strong>
              <span class="pulse-cs num-tabular">(${this.formatCasesClean(sumCs(unloading))} cs)</span>
            </button>
            <button type="button" class="pulse-chip chip-gate" data-action="pulse-jump" data-stage="NOT OPENED">
              <span class="status-dot" style="background:#3b82f6;"></span>
              <span class="pulse-lbl">At Gate</span>
              <strong class="num-tabular">${atGate.length}</strong>
              <span class="pulse-cs num-tabular">(${this.formatCasesClean(sumCs(atGate))} cs)</span>
            </button>
            <button type="button" class="pulse-chip chip-transit" data-action="pulse-jump" data-stage="NOT ARRIVED">
              <span class="status-dot" style="background:var(--text-muted);"></span>
              <span class="pulse-lbl">In Transit</span>
              <strong class="num-tabular">${inTransit.length}</strong>
              <span class="pulse-cs num-tabular">(${this.formatCasesClean(sumCs(inTransit))} cs)</span>
            </button>
            <button type="button" class="pulse-chip chip-incident ${incidents.length > 0 ? 'has-alerts' : ''}" data-action="pulse-jump" data-stage="INCIDENTS">
              <span class="status-dot" style="background:#ef4444;"></span>
              <span class="pulse-lbl">Alerts</span>
              <strong class="num-tabular">${incidents.length}</strong>
            </button>
            <button type="button" class="pulse-chip chip-completed" data-action="pulse-jump" data-stage="COMPLETED_TODAY">
              <span class="status-dot" style="background:#10b981;"></span>
              <span class="pulse-lbl">Done Today</span>
              <strong class="num-tabular">${completedToday.length}</strong>
              <span class="pulse-cs num-tabular">(${this.formatCasesClean(sumCs(completedToday))} cs)</span>
            </button>
          </div>
          <span class="yard-sync-meta" title="Last Google Sheets sync">${AppUtils.escapeHtml(data.last_updated || 'Live')}</span>
        </div>

        ${viewMode !== 'stock' ? `
          <div class="yard-search-row">
            <div class="search-box-wrap yard-search-wrap ${AppState.truckSearchQuery ? 'has-value' : ''}">
              <svg class="search-icon-svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true">
                <circle cx="11" cy="11" r="8"></circle>
                <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
              </svg>
              <input
                type="search"
                id="trucks-search-input"
                class="search-input"
                inputmode="search"
                enterkeyhint="search"
                autocomplete="off"
                placeholder="Search plate (e.g. 8134), permit, pass, supplier, brand..."
                value="${AppUtils.escapeHtml(AppState.truckSearchQuery || '')}"
              />
              <button type="button" class="search-clear-btn" data-action="clear-truck-search" title="Clear Search" aria-label="Clear Search">✕</button>
              <span class="search-kbd-hint">/</span>
            </div>
            <select id="trucks-supplier-filter" class="trucks-toolbar-select" data-action="supplier-filter" aria-label="Filter by supplier">
              <option value="">All Suppliers (${sortedSuppliers.length})</option>
              ${supplierOptions}
            </select>
          </div>
        ` : ''}
      </div>

      <div id="trucks-results-container"></div>

      <button type="button" class="trucks-mobile-fab" data-action="open-add-truck" aria-label="Add Truck Endorsement" title="Add Truck">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
        <span>Add Truck</span>
      </button>
    `;

    container.innerHTML = warningsHTML + mobileShellHTML + commandHeaderHTML;
    this.attachDelegatedListeners(container);
    this.renderResults();
  },

  renderResults() {
    const resultsEl = document.getElementById('trucks-results-container');
    if (!resultsEl) return;

    const data = AppState.trucksData || { trucks: [] };
    const catTrucks = this.getCategoryFilteredTrucks(data.trucks || []);
    const viewMode = AppState.truckViewMode || 'board';

    if (viewMode === 'board') {
      this.renderYardBoard(resultsEl, catTrucks);
    } else if (viewMode === 'ledger') {
      this.renderFleetLedger(resultsEl, catTrucks, false);
    } else if (viewMode === 'stock') {
      this.renderInboundStockView(resultsEl, catTrucks);
    } else {
      this.renderHistoryView(resultsEl, catTrucks);
    }

    // Keep open cockpit drawer in sync if open
    const drawerOpen = document.getElementById('slide-drawer')?.classList.contains('open');
    if (drawerOpen && AppState.drawerType === 'truck' && this._drawerCurrentId) {
      const liveTruck = (data.trucks || []).find(t => t.id === this._drawerCurrentId);
      if (liveTruck) {
        this._renderDrawerBody(liveTruck);
      }
    }
  },

  // =========================================================================
  // VIEW 1: LIVE YARD BOARD (4-LANE KANBAN + DRAG & DROP + INCIDENT STRIP)
  // =========================================================================
  renderYardBoard(resultsEl, catTrucks) {
    const query = (AppState.truckSearchQuery || '').trim();
    const supFilter = (AppState.truckSupplierFilter || '').trim();
    const todayIso = this.getTodayISTDateObj().iso;

    const matchBase = (t) => {
      if (supFilter && (t.supplier || '').trim() !== supFilter) return false;
      if (query && !this.matchesSearchQuery(t, query)) return false;
      return true;
    };

    const matchedAll = catTrucks.filter(matchBase);
    const inTransit = matchedAll.filter(t => this.normalizeStatus(t.status) === 'Not Arrived')
      .sort((a, b) => this.parseTruckDate(b.endorsement_date) - this.parseTruckDate(a.endorsement_date));
    const atGate = matchedAll.filter(t => this.normalizeStatus(t.status) === 'Not Opened')
      .sort((a, b) => this.parseTruckDate(a.date_arrived || a.endorsement_date) - this.parseTruckDate(b.date_arrived || b.endorsement_date));
    const unloading = matchedAll.filter(t => this.normalizeStatus(t.status) === 'Unloading')
      .sort((a, b) => this.parseTruckDate(b.date_arrived) - this.parseTruckDate(a.date_arrived));
    const completedToday = matchedAll.filter(t =>
      this.normalizeStatus(t.status) === 'Completed' && this.sheetDateToIso(t.date_completed) === todayIso
    );
    const olderCompletedMatches = query ? matchedAll.filter(t =>
      this.normalizeStatus(t.status) === 'Completed' && this.sheetDateToIso(t.date_completed) !== todayIso
    ) : [];

    // Pinned Alerts: any active incident or shortage/breakage
    const alertTrucks = matchedAll.filter(t => Boolean(t.is_incident || t.has_shortage));

    this._drawerOrderedIds = [
      ...unloading.map(t => t.id),
      ...atGate.map(t => t.id),
      ...inTransit.map(t => t.id),
      ...completedToday.map(t => t.id)
    ];

    const sumCs = (arr) => arr.reduce((s, t) => s + (t.total_quantity || 0), 0);

    const alertStripHTML = alertTrucks.length > 0 ? `
      <div class="yard-alert-strip">
        <div class="yard-alert-strip-head" data-action="toggle-incidents-strip" role="button" tabindex="0">
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="status-dot" style="background:#ef4444;box-shadow:0 0 8px rgba(239,68,68,0.6);"></span>
            <strong>${alertTrucks.length} Active Yard ${alertTrucks.length === 1 ? 'Alert / Shortage' : 'Alerts & Shortages'}</strong>
          </div>
          <span style="font-size:0.75rem;color:var(--text-muted);">${this._incidentsExpanded ? 'Collapse ▴' : 'Expand ▾'}</span>
        </div>
        ${this._incidentsExpanded ? `
          <div class="yard-alert-items">
            ${alertTrucks.map(t => {
              const reason = t.is_incident
                ? (t.incident_note || 'Hold / Delay')
                : `Shortage/Breakage: ${t.breakage_cases ? `${t.breakage_cases} brk` : `Rcvd ${t.received_cases}/${t.total_quantity} cs`}`;
              return `
                <button type="button" class="yard-alert-pill" data-action="inspect-truck" data-truck-id="${AppUtils.escapeHtml(t.id)}">
                  <span class="num-tabular" style="font-weight:700;">${this.formatTruckPlate(t.truck_number)}</span>
                  <span class="alert-stage-tag">${this.statusDisplayLabel(t.status)}</span>
                  <span class="alert-reason-txt">${AppUtils.escapeHtml(reason)}</span>
                </button>
              `;
            }).join('')}
          </div>
        ` : ''}
      </div>
    ` : '';

    const isDesktopPtr = window.innerWidth > 768;
    const renderKanbanCard = (t, targetColStatus) => {
      const tid = AppUtils.escapeHtml(t.id);
      const isUpdating = this._updatingTruckId === t.id;
      const st = this.normalizeStatus(t.status);
      const aging = this.getTruckAging(t);
      const docPills = this.renderDocMiniBadges(t);

      let nextBtnHTML = '';
      if (st === 'Not Arrived') {
        nextBtnHTML = `<button type="button" class="kanban-next-btn next-gate" data-action="quick-stage" data-truck-id="${tid}" data-status="Not Opened">Mark Arrived →</button>`;
      } else if (st === 'Not Opened') {
        nextBtnHTML = `<button type="button" class="kanban-next-btn next-unload" data-action="quick-stage" data-truck-id="${tid}" data-status="Unloading">Start Unload →</button>`;
      } else if (st === 'Unloading') {
        nextBtnHTML = `<button type="button" class="kanban-next-btn next-done" data-action="quick-stage" data-truck-id="${tid}" data-status="Completed">Complete ✓</button>`;
      } else {
        nextBtnHTML = `<button type="button" class="kanban-next-btn next-inspect" data-action="inspect-truck" data-truck-id="${tid}">Inspect Details →</button>`;
      }

      const indicators = [];
      if (t.is_incident) indicators.push(`<span class="yard-flag-dot flag-red" title="${AppUtils.escapeHtml(t.incident_note || 'Alert')}">!</span>`);
      if (t.has_shortage) indicators.push(`<span class="yard-flag-dot flag-amber" title="Shortage / Breakage logged">Δ</span>`);
      if (t.yard_notes && !t.is_incident) indicators.push(`<span class="yard-flag-dot flag-note" title="${AppUtils.escapeHtml(t.yard_notes)}">✎</span>`);
      if (t.driver_phone) indicators.push(`<span class="yard-flag-dot flag-phone" title="Driver: ${AppUtils.escapeHtml(t.driver_phone)}">☎</span>`);

      const cargoSnippet = t.liquor_types || this.parseBifurcationEntries(t.bifurcation).slice(0, 2).join(', ') || '—';

      return `
        <article
          class="yard-kanban-card ${t.is_incident ? 'card-has-alert' : ''} ${this._justLandedIds.has(t.id) ? 'card-just-landed' : ''}"
          ${isDesktopPtr ? 'draggable="true"' : ''}
          data-truck-id="${tid}"
          data-col-status="${AppUtils.escapeHtml(targetColStatus)}"
        >
          <div class="ykc-click-area" data-action="inspect-truck" data-truck-id="${tid}">
            <div class="ykc-top">
              <div class="ykc-plate">${this.renderRichPlateHTML(t.truck_number, query)}</div>
              <div class="ykc-badges">
                ${this.renderBondTag(t.category || t.bond_type)}
                ${indicators.join('')}
              </div>
            </div>
            <div class="ykc-mid">
              <div class="ykc-supplier" title="${AppUtils.escapeHtml(t.supplier)}">${AppUtils.escapeHtml(t.supplier)}</div>
              <div class="ykc-cases num-tabular"><strong>${this.formatCasesClean(t.total_quantity)}</strong> <span>cs</span></div>
            </div>
            <div class="ykc-cargo" title="${AppUtils.escapeHtml(t.bifurcation || cargoSnippet)}">${AppUtils.escapeHtml(cargoSnippet)}</div>
            ${docPills}
            <div class="ykc-meta">
              <span>${st === 'Not Arrived' ? `End: ${AppUtils.escapeHtml(t.endorsement_date || '—')}` : (st === 'Completed' ? `Done: ${AppUtils.escapeHtml(t.date_completed || '—')}` : `Arr: ${AppUtils.escapeHtml(t.date_arrived || '—')}`)}</span>
              ${aging}
            </div>
          </div>
          <div class="ykc-footer">
            ${nextBtnHTML}
          </div>
        </article>
      `;
    };

    const lanes = [
      { key: 'Not Arrived', title: 'In Transit', tone: 'lane-transit', list: inTransit, empty: 'No trucks en route' },
      { key: 'Not Opened', title: 'At Gate Queue', tone: 'lane-gate', list: atGate, empty: 'Gate queue clear' },
      { key: 'Unloading', title: 'Unloading', tone: 'lane-unloading', list: unloading, empty: 'No trucks unloading' },
      { key: 'Completed', title: 'Completed Today', tone: 'lane-completed', list: completedToday, empty: 'No completions today', footerLink: true }
    ];

    // Mobile Pure Native View (Grouped crisp cards + 1-line alert banner)
    const mobStage = this._activeMobileStage || 'ALL_ACTIVE';
    const renderMobNativeCard = (t) => {
      const tid = AppUtils.escapeHtml(t.id);
      const st = this.normalizeStatus(t.status);
      const isUpdating = this._updatingTruckId === t.id;
      const accent = t.is_incident ? 'mob-accent-red'
        : (st === 'Unloading' ? 'mob-accent-amber'
        : (st === 'Not Opened' ? 'mob-accent-blue'
        : (st === 'Completed' ? 'mob-accent-green' : 'mob-accent-slate')));
      const cargo = t.liquor_types || this.parseBifurcationEntries(t.bifurcation).slice(0, 2).join(', ') || '—';
      const aging = this.getTruckAging(t);
      const docPills = this.renderDocMiniBadges(t);
      let ctaBtn = '';
      if (st === 'Not Arrived') {
        ctaBtn = `<button type="button" class="mob-card-cta cta-gate" data-action="quick-stage" data-truck-id="${tid}" data-status="Not Opened">Arrived →</button>`;
      } else if (st === 'Not Opened') {
        ctaBtn = `<button type="button" class="mob-card-cta cta-unload" data-action="quick-stage" data-truck-id="${tid}" data-status="Unloading">Unload →</button>`;
      } else if (st === 'Unloading') {
        ctaBtn = `<button type="button" class="mob-card-cta cta-done" data-action="quick-stage" data-truck-id="${tid}" data-status="Completed">Complete ✓</button>`;
      } else {
        ctaBtn = `<button type="button" class="mob-card-cta cta-view" data-action="inspect-truck" data-truck-id="${tid}">Details →</button>`;
      }
      const dateTxt = st === 'Not Arrived'
        ? `End ${AppUtils.escapeHtml(t.endorsement_date || '—')}`
        : (st === 'Completed' ? `Done ${AppUtils.escapeHtml(t.date_completed || '—')}` : `Arr ${AppUtils.escapeHtml(t.date_arrived || '—')}`);

      return `
        <article class="mob-yard-card ${accent} ${this._justLandedIds.has(t.id) ? 'card-just-landed' : ''}">
          <div class="mob-yc-body" data-action="inspect-truck" data-truck-id="${tid}">
            <div class="mob-yc-row1">
              <div class="mob-yc-plate-wrap">
                <span class="mob-yc-plate">${this.renderRichPlateHTML(t.truck_number, query)}</span>
                ${this.renderBondTag(t.category || t.bond_type)}
              </div>
              <div class="mob-yc-cases num-tabular"><strong>${this.formatCasesClean(t.total_quantity)}</strong> <span>cs</span></div>
            </div>
            <div class="mob-yc-supplier">${AppUtils.escapeHtml(t.supplier)}</div>
            <div class="mob-yc-cargo">${AppUtils.escapeHtml(cargo)}</div>
            ${t.is_incident ? `<div class="mob-yc-alert-line">⚠ ${AppUtils.escapeHtml(t.incident_note || 'Alert flagged')}</div>` : ''}
            ${t.has_shortage && !t.is_incident ? `<div class="mob-yc-alert-line">⚠ Shortage/Breakage logged</div>` : ''}
            ${docPills}
          </div>
          <div class="mob-yc-footer">
            <div class="mob-yc-meta">
              <span>${dateTxt}</span>
              ${aging}
            </div>
            ${ctaBtn}
          </div>
        </article>
      `;
    };

    const mobGroups = [];
    if (mobStage === 'ALERTS') {
      mobGroups.push({ title: 'Active Alerts & Shortages', list: alertTrucks, empty: 'No active alerts or shortages' });
    } else if (mobStage === 'ALL_ACTIVE') {
      if (unloading.length) mobGroups.push({ title: 'Unloading', list: unloading });
      if (atGate.length) mobGroups.push({ title: 'At Gate Queue', list: atGate });
      if (inTransit.length) mobGroups.push({ title: 'In Transit', list: inTransit });
      if (!mobGroups.length) mobGroups.push({ title: 'Active Yard', list: [], empty: 'No active trucks right now' });
    } else {
      const targetLane = lanes.find(l => l.key === mobStage) || lanes[0];
      mobGroups.push({ title: targetLane.title, list: targetLane.list, empty: targetLane.empty });
    }

    const mobAlertBannerHTML = (alertTrucks.length > 0 && mobStage !== 'ALERTS') ? `
      <button type="button" class="mob-compact-alert-pill" data-action="set-mob-board-stage" data-stage="ALERTS">
        <span><span class="status-dot" style="background:#ef4444;display:inline-block;margin-right:6px;"></span><strong>${alertTrucks.length} Yard ${alertTrucks.length === 1 ? 'Alert' : 'Alerts'}</strong></span>
        <span style="font-weight:700;">Review →</span>
      </button>
    ` : '';

    const mobileBoardHTML = `
      <div class="yard-mobile-feed">
        ${mobAlertBannerHTML}
        ${mobGroups.map(g => `
          <section class="mob-yard-group">
            <div class="mob-yg-head">
              <span>${g.title}</span>
              <span class="num-tabular">${g.list.length} · ${this.formatCasesClean(sumCs(g.list))} cs</span>
            </div>
            ${g.list.length === 0
              ? `<div class="yard-lane-empty">${g.empty || 'No trucks'}</div>`
              : `<div class="mob-yg-list">${g.list.map(renderMobNativeCard).join('')}</div>`
            }
          </section>
        `).join('')}
      </div>
    `;

    const boardHTML = `
      <div class="yard-desktop-board">
        ${alertStripHTML}
        <div class="yard-kanban-grid">
          ${lanes.map(lane => `
            <section class="yard-kanban-lane ${lane.tone}" data-drop-status="${lane.key}" aria-label="${lane.title}">
              <header class="yard-lane-header">
                <div class="yard-lane-title-wrap">
                  <span class="lane-accent-dot"></span>
                  <h2 class="yard-lane-title">${lane.title}</h2>
                  <span class="yard-lane-count num-tabular">${lane.list.length}</span>
                </div>
                <span class="yard-lane-cases num-tabular">${this.formatCasesClean(sumCs(lane.list))} cs</span>
              </header>
              <div class="yard-lane-body" data-drop-status="${lane.key}">
                ${lane.list.length === 0
                  ? `<div class="yard-lane-empty">${lane.empty}</div>`
                  : lane.list.map(t => renderKanbanCard(t, lane.key)).join('')
                }
                ${lane.footerLink ? `
                  <button type="button" class="yard-lane-history-link" data-action="set-view-mode" data-view="history">
                    Open Full Delivery History →
                  </button>
                ` : ''}
              </div>
            </section>
          `).join('')}
        </div>
      </div>
    `;

    const completedSearchHTML = this.renderCompletedMatchesSection(olderCompletedMatches, query);
    resultsEl.innerHTML = mobileBoardHTML + boardHTML + completedSearchHTML;
    if (isDesktopPtr) this.attachBoardDragAndDrop(resultsEl);
  },

  attachBoardDragAndDrop(rootEl) {
    if (!rootEl) return;
    rootEl.querySelectorAll('.yard-kanban-card[draggable="true"]').forEach(card => {
      card.addEventListener('dragstart', (e) => {
        this._dragTruckId = card.dataset.truckId;
        card.classList.add('is-dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', card.dataset.truckId || '');
        }
      });
      card.addEventListener('dragend', () => {
        card.classList.remove('is-dragging');
        this._dragTruckId = null;
        rootEl.querySelectorAll('.yard-kanban-lane.is-drag-over').forEach(l => l.classList.remove('is-drag-over'));
      });
    });

    rootEl.querySelectorAll('.yard-kanban-lane[data-drop-status]').forEach(lane => {
      lane.addEventListener('dragover', (e) => {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
        lane.classList.add('is-drag-over');
      });
      lane.addEventListener('dragleave', (e) => {
        if (!lane.contains(e.relatedTarget)) {
          lane.classList.remove('is-drag-over');
        }
      });
      lane.addEventListener('drop', (e) => {
        e.preventDefault();
        lane.classList.remove('is-drag-over');
        const targetStatus = lane.dataset.dropStatus;
        const truckId = this._dragTruckId || (e.dataTransfer && e.dataTransfer.getData('text/plain'));
        if (!truckId || !targetStatus) return;
        const truck = ((AppState.trucksData && AppState.trucksData.trucks) || []).find(t => t.id === truckId);
        if (!truck) return;
        if (this.normalizeStatus(truck.status) === targetStatus) return;
        this.applyStatusUpdate(truck, targetStatus);
      });
    });
  },

  renderCompletedMatchesSection(completedMatches, query) {
    if (!query || !completedMatches || completedMatches.length === 0) return '';
    const shown = completedMatches.slice(0, 25);
    return `
      <div class="yard-completed-matches">
        <button type="button" class="yard-completed-matches-head" data-action="toggle-completed-matches">
          <span>Found <strong>${completedMatches.length}</strong> ${completedMatches.length === 1 ? 'match' : 'matches'} in Completed History for "${AppUtils.escapeHtml(query)}"</span>
          <span>${this._completedMatchesExpanded ? 'Hide ▴' : 'Show Matches ▾'}</span>
        </button>
        ${this._completedMatchesExpanded ? `
          <div class="yard-completed-matches-list">
            ${shown.map(t => `
              <button type="button" class="yard-cm-row" data-action="inspect-truck" data-truck-id="${AppUtils.escapeHtml(t.id)}">
                <span class="num-tabular" style="font-weight:700;">${this.renderRichPlateHTML(t.truck_number, query)}</span>
                <span>${AppUtils.escapeHtml(t.supplier)}</span>
                <span class="num-tabular"><strong>${this.formatCasesClean(t.total_quantity)} cs</strong></span>
                <span style="color:var(--text-muted);font-size:0.78rem;">Done ${AppUtils.escapeHtml(t.date_completed || t.endorsement_date)}</span>
              </button>
            `).join('')}
          </div>
        ` : ''}
      </div>
    `;
  },

  // =========================================================================
  // VIEW 2: POWER FLEET LEDGER & VIEW 4: HISTORY
  // =========================================================================
  renderHistoryView(resultsEl, catTrucks) {
    const period = AppState.truckHistoryPeriod || 'month';
    const completedAll = catTrucks.filter(t => this.normalizeStatus(t.status) === 'Completed');
    const periodMatched = completedAll.filter(t => this.matchesPeriod(t.date_completed || t.endorsement_date, period));
    const sumCs = (arr) => arr.reduce((s, t) => s + (t.total_quantity || 0), 0);
    const totalCs = sumCs(periodMatched);
    const imflCs = sumCs(periodMatched.filter(t => t.category === 'IMFL'));
    const beerCs = sumCs(periodMatched.filter(t => t.category === 'BEER'));
    const csCs = sumCs(periodMatched.filter(t => t.category === 'CS'));

    const turnarounds = periodMatched
      .map(t => this.daysBetweenDates(t.date_arrived || t.endorsement_date, t.date_completed))
      .filter(d => d !== null && d >= 0 && d <= 30);
    const avgTurn = turnarounds.length ? (turnarounds.reduce((a, b) => a + b, 0) / turnarounds.length).toFixed(1) : '—';

    const periods = [
      ['today', 'Today'],
      ['7d', 'Last 7 Days'],
      ['month', 'This Month'],
      ['range', 'Custom Range'],
      ['all', `All Time (${AppUtils.formatInteger(completedAll.length)})`]
    ];

    const customRangeHTML = period === 'range' ? `
      <div class="yard-range-inline">
        <input type="date" id="truck-history-start" class="trucks-toolbar-select" value="${AppUtils.escapeHtml(AppState.truckCustomStart || this.getOffsetISTIso(-6))}" data-action="history-range-change" aria-label="History start date" />
        <span style="color:var(--text-muted);font-size:0.78rem;">to</span>
        <input type="date" id="truck-history-end" class="trucks-toolbar-select" value="${AppUtils.escapeHtml(AppState.truckCustomEnd || this.getTodayISTDateObj().iso)}" data-action="history-range-change" aria-label="History end date" />
      </div>
    ` : '';

    const historyHeaderHTML = `
      <div class="yard-subbar-panel">
        <div class="yard-period-pills">
          ${periods.map(([k, lbl]) => `
            <button type="button" class="ledger-tab-btn ${period === k ? 'active' : ''}" data-action="set-history-period" data-period="${k}">${lbl}</button>
          `).join('')}
          ${customRangeHTML}
        </div>
        <div class="yard-history-kpis num-tabular">
          <span><strong>${AppUtils.formatInteger(periodMatched.length)}</strong> trucks received</span>
          <span>·</span>
          <span style="color:var(--accent-amber);"><strong>${this.formatCasesClean(totalCs)} cs</strong></span>
          <span>·</span>
          <span>IMFL ${this.formatCasesClean(imflCs)} · Beer ${this.formatCasesClean(beerCs)} · CS ${this.formatCasesClean(csCs)}</span>
          <span>·</span>
          <span>Avg unload: <strong>${avgTurn}${avgTurn !== '—' ? 'd' : ''}</strong></span>
        </div>
      </div>
    `;

    this.renderFleetLedger(resultsEl, catTrucks, true, historyHeaderHTML, period);
  },

  renderFleetLedger(resultsEl, catTrucks, isHistoryMode = false, prefixHTML = '', historyPeriod = null) {
    const query = (AppState.truckSearchQuery || '').trim();
    const currentTab = isHistoryMode ? 'COMPLETED' : (AppState.truckStatusTab || 'ACTIVE');
    const activePeriod = isHistoryMode ? historyPeriod : (currentTab === 'COMPLETED' ? (AppState.truckHistoryPeriod || 'month') : null);
    const filtered = this.getFilteredTrucks(catTrucks, currentTab, activePeriod);

    this._drawerOrderedIds = filtered.slice(0, 200).map(t => t.id);

    const totalMatching = filtered.length;
    const totalCases = filtered.reduce((s, t) => s + (t.total_quantity || 0), 0);
    const limit = this._displayLimit || 60;
    const displayed = filtered.slice(0, limit);

    // Stage tabs (only in Fleet Ledger mode, not History mode)
    const stageTabsHTML = !isHistoryMode ? `
      <div class="yard-subbar-panel">
        <div class="yard-period-pills">
          ${[
            ['ACTIVE', 'Active Yard'],
            ['UNLOADING', 'Unloading'],
            ['NOT OPENED', 'At Gate'],
            ['NOT ARRIVED', 'In Transit'],
            ['INCIDENTS', 'Alerts'],
            ['COMPLETED', 'Completed'],
            ['ALL', 'All']
          ].map(([k, lbl]) => `
            <button type="button" class="ledger-tab-btn ${currentTab === k ? 'active' : ''}" data-action="set-status-tab" data-status="${k}">${lbl}</button>
          `).join('')}
        </div>
        <div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;">
          ${currentTab === 'COMPLETED' ? `
            <select class="trucks-toolbar-select" data-action="ledger-history-period" aria-label="Completed period">
              <option value="today" ${(AppState.truckHistoryPeriod || 'month') === 'today' ? 'selected' : ''}>Today</option>
              <option value="7d" ${(AppState.truckHistoryPeriod || 'month') === '7d' ? 'selected' : ''}>Last 7 Days</option>
              <option value="month" ${(AppState.truckHistoryPeriod || 'month') === 'month' ? 'selected' : ''}>This Month</option>
              <option value="all" ${(AppState.truckHistoryPeriod || 'month') === 'all' ? 'selected' : ''}>All Time</option>
            </select>
          ` : ''}
          <span class="table-stats-badge num-tabular">${AppUtils.formatInteger(totalMatching)} Trucks · ${this.formatCasesClean(totalCases)} cs</span>
        </div>
      </div>
    ` : '';

    // Floating Batch Action Bar
    const selectedCount = this._selectedIds.size;
    const batchBarHTML = selectedCount > 0 ? `
      <div class="yard-batch-bar" role="region" aria-label="Batch truck actions">
        <div class="yard-batch-count">
          <strong class="num-tabular">${selectedCount}</strong> selected
        </div>
        <div class="yard-batch-btns">
          <button type="button" class="action-btn" data-action="batch-status" data-status="Not Opened">Mark At Gate</button>
          <button type="button" class="action-btn" data-action="batch-status" data-status="Unloading">Start Unloading</button>
          <button type="button" class="action-btn" style="background:var(--status-success-bg);color:var(--status-success);border-color:rgba(16,185,129,0.3);" data-action="batch-status" data-status="Completed">Mark Completed</button>
          <button type="button" class="action-btn" data-action="batch-copy">Copy Summary</button>
          <button type="button" class="action-btn" data-action="batch-clear">Clear</button>
        </div>
      </div>
    ` : '';

    // Completed Matches when searching in Active tab
    const extraCompleted = (!isHistoryMode && query && currentTab === 'ACTIVE')
      ? this.getFilteredTrucks(catTrucks, 'COMPLETED', 'all')
      : [];

    if (totalMatching === 0) {
      resultsEl.innerHTML = prefixHTML + stageTabsHTML + batchBarHTML + `
        <div class="surface-panel">
          ${AppComponents.renderEmptyState(
            query ? `No trucks matching "${query}"` : 'No trucks in this view',
            'Adjust filters or add a new truck endorsement.',
            Boolean(query || AppState.truckSupplierFilter || currentTab !== 'ALL')
          )}
        </div>
      ` + this.renderCompletedMatchesSection(extraCompleted, query);
      return;
    }

    const allDisplayedSelected = displayed.length > 0 && displayed.every(t => this._selectedIds.has(t.id));

    const rowsHTML = displayed.map(t => {
      const tid = AppUtils.escapeHtml(t.id);
      const checked = this._selectedIds.has(t.id);
      const st = this.normalizeStatus(t.status);
      const aging = this.getTruckAging(t);
      const docPills = this.renderDocMiniBadges(t);

      return `
        <tr class="truck-row ${checked ? 'is-selected' : ''} ${this._updatingTruckId === t.id ? 'is-updating' : ''}">
          <td style="width:36px;text-align:center;">
            <input type="checkbox" class="yard-row-check" data-action="toggle-select-row" data-truck-id="${tid}" ${checked ? 'checked' : ''} aria-label="Select ${AppUtils.escapeHtml(t.truck_number)}" />
          </td>
          <td>
            <button type="button" class="truck-plate-badge truck-plate-hero" data-action="inspect-truck" data-truck-id="${tid}">
              <span>${this.renderRichPlateHTML(t.truck_number, query)}</span>
            </button>
            <div class="truck-endorsed-sub">
              <span>End: <strong>${AppUtils.escapeHtml(t.endorsement_date || '—')}</strong></span>
            </div>
            ${docPills}
          </td>
          <td>
            <div class="truck-supplier-head">
              <span class="truck-supplier-name">${AppUtils.escapeHtml(t.supplier)}</span>
              ${this.renderBondTag(t.category || t.bond_type)}
            </div>
            <div class="truck-cargo-summary" title="${AppUtils.escapeHtml(t.liquor_types || '')}">${AppUtils.escapeHtml(t.liquor_types || '—')}</div>
          </td>
          <td>${this.renderBifurcationChips(t.bifurcation)}</td>
          <td class="num-tabular" style="text-align:right;white-space:nowrap;">
            <strong class="truck-cases-val">${this.formatCasesClean(t.total_quantity)}</strong> <span class="truck-cases-unit">cs</span>
            ${t.has_shortage ? `<div class="yard-shortage-mini">Short/Brk</div>` : ''}
          </td>
          <td style="white-space:nowrap;">
            <div class="truck-time-line"><span class="t-lbl">Arr</span><strong>${AppUtils.escapeHtml(t.date_arrived || '—')}</strong></div>
            ${t.date_completed ? `<div class="truck-time-line"><span class="t-lbl">Done</span><strong>${AppUtils.escapeHtml(t.date_completed)}</strong></div>` : ''}
            ${t.is_incident ? `<div class="truck-incident-detail" title="${AppUtils.escapeHtml(t.incident_note)}">${AppUtils.escapeHtml(t.incident_note || 'Alert')}</div>` : ''}
            ${aging ? `<div style="margin-top:4px;">${aging}</div>` : ''}
          </td>
          <td>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              ${this.renderStatusBadge(t)}
              <select class="truck-status-select" aria-label="Change status" data-action="truck-status-select" data-truck-id="${tid}">
                <option value="Not Arrived" ${st === 'Not Arrived' ? 'selected' : ''}>In Transit</option>
                <option value="Not Opened" ${st === 'Not Opened' ? 'selected' : ''}>At Gate</option>
                <option value="Unloading" ${st === 'Unloading' ? 'selected' : ''}>Unloading</option>
                <option value="Completed" ${st === 'Completed' ? 'selected' : ''}>Completed</option>
              </select>
            </div>
          </td>
        </tr>
      `;
    }).join('');

    const mobileCardsHTML = displayed.map(t => {
      const tid = AppUtils.escapeHtml(t.id);
      const st = this.normalizeStatus(t.status);
      return `
        <div class="yard-mobile-ledger-card" data-action="inspect-truck" data-truck-id="${tid}">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <span class="num-tabular" style="font-weight:800;font-size:0.95rem;">${this.renderRichPlateHTML(t.truck_number, query)}</span>
            <div style="display:flex;gap:5px;align-items:center;">
              ${this.renderStatusBadge(t)}
            </div>
          </div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-top:5px;">
            <span style="font-size:0.82rem;font-weight:600;">${AppUtils.escapeHtml(t.supplier)} ${this.renderBondTag(t.category || t.bond_type)}</span>
            <span class="num-tabular" style="font-weight:700;color:var(--accent-amber);">${this.formatCasesClean(t.total_quantity)} cs</span>
          </div>
          <div style="font-size:0.76rem;color:var(--text-muted);margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${AppUtils.escapeHtml(t.liquor_types || t.bifurcation || '—')}</div>
          <div style="display:flex;justify-content:space-between;font-size:0.73rem;color:var(--text-muted);margin-top:6px;">
            <span>End: ${AppUtils.escapeHtml(t.endorsement_date || '—')}</span>
            <span>${st === 'Completed' ? `Done: ${AppUtils.escapeHtml(t.date_completed || '—')}` : `Arr: ${AppUtils.escapeHtml(t.date_arrived || 'Pending')}`}</span>
          </div>
        </div>
      `;
    }).join('');

    const windowingHTML = totalMatching > limit ? `
      <div class="trucks-windowing-bar">
        <span style="font-size:0.82rem;color:var(--text-muted);">Showing ${displayed.length} of ${totalMatching} trucks</span>
        <div style="display:flex;gap:0.5rem;">
          <button type="button" class="action-btn" data-action="show-more-trucks">Show +60</button>
          <button type="button" class="action-btn" data-action="show-all-trucks">Show All (${totalMatching})</button>
        </div>
      </div>
    ` : '';

    const sortInd = (col) => this._sortCol === col
      ? `<span class="sort-icon-active">${this._sortDir === 'asc' ? '↑' : '↓'}</span>`
      : `<span class="sort-icon-neutral">↕</span>`;

    const tableHTML = `
      <div class="table-responsive desktop-table-view trucks-table-shell" tabindex="0" role="region" aria-label="Fleet endorsements ledger">
        <table class="data-table trucks-data-table">
          <thead>
            <tr>
              <th style="width:36px;text-align:center;">
                <input type="checkbox" class="yard-row-check" data-action="toggle-select-all" ${allDisplayedSelected ? 'checked' : ''} aria-label="Select all visible rows" />
              </th>
              <th class="th-sortable" data-action="sort-trucks" data-col="truck">Truck &amp; Docs ${sortInd('truck')}</th>
              <th class="th-sortable" data-action="sort-trucks" data-col="supplier">Supplier &amp; Brands ${sortInd('supplier')}</th>
              <th>Cargo Breakdown</th>
              <th class="th-sortable" style="text-align:right;" data-action="sort-trucks" data-col="cases">Cases ${sortInd('cases')}</th>
              <th class="th-sortable" data-action="sort-trucks" data-col="${isHistoryMode ? 'completed' : 'endorsed'}">Timeline ${sortInd(isHistoryMode ? 'completed' : 'endorsed')}</th>
              <th class="th-sortable" data-action="sort-trucks" data-col="status">Status ${sortInd('status')}</th>
            </tr>
          </thead>
          <tbody>${rowsHTML}</tbody>
        </table>
        ${windowingHTML}
      </div>
      <div class="mobile-cards-view yard-mobile-ledger-list">
        ${mobileCardsHTML}
        ${windowingHTML}
      </div>
    `;

    resultsEl.innerHTML = prefixHTML + stageTabsHTML + batchBarHTML + tableHTML + this.renderCompletedMatchesSection(extraCompleted, query);
  },

  // =========================================================================
  // VIEW 3: INBOUND STOCK & SUPPLIER INTELLIGENCE
  // =========================================================================
  renderInboundStockView(resultsEl, catTrucks) {
    const period = AppState.truckStockPeriod || 'pipeline';
    let scoped = [];
    if (period === 'pipeline') {
      scoped = catTrucks.filter(t => this.normalizeStatus(t.status) !== 'Completed');
    } else {
      scoped = catTrucks.filter(t =>
        this.normalizeStatus(t.status) === 'Completed' &&
        this.matchesPeriod(t.date_completed || t.endorsement_date, period)
      );
    }

    const totalTrucks = scoped.length;
    const totalCases = scoped.reduce((s, t) => s + (t.total_quantity || 0), 0);
    const imflCs = scoped.filter(t => t.category === 'IMFL').reduce((s, t) => s + (t.total_quantity || 0), 0);
    const beerCs = scoped.filter(t => t.category === 'BEER').reduce((s, t) => s + (t.total_quantity || 0), 0);
    const csCs = scoped.filter(t => t.category === 'CS').reduce((s, t) => s + (t.total_quantity || 0), 0);

    // Turnaround stats
    const transitDurs = scoped.map(t => this.daysBetweenDates(t.endorsement_date, t.date_arrived)).filter(d => d !== null && d >= 0 && d <= 30);
    const unloadDurs = scoped.map(t => this.daysBetweenDates(t.date_arrived, t.date_completed)).filter(d => d !== null && d >= 0 && d <= 30);
    const avgTransit = transitDurs.length ? (transitDurs.reduce((a, b) => a + b, 0) / transitDurs.length).toFixed(1) : '—';
    const avgUnload = unloadDurs.length ? (unloadDurs.reduce((a, b) => a + b, 0) / unloadDurs.length).toFixed(1) : '—';

    // Brand & Pack Matrix
    const brandMap = {};
    const supplierMap = {};

    scoped.forEach(t => {
      const sup = (t.supplier || 'Unknown').trim();
      if (!supplierMap[sup]) {
        supplierMap[sup] = { name: sup, trucks: 0, cases: 0, imfl: 0, beer: 0, cs: 0 };
      }
      supplierMap[sup].trucks += 1;
      supplierMap[sup].cases += (t.total_quantity || 0);
      if (t.category === 'BEER') supplierMap[sup].beer += (t.total_quantity || 0);
      else if (t.category === 'CS') supplierMap[sup].cs += (t.total_quantity || 0);
      else supplierMap[sup].imfl += (t.total_quantity || 0);

      const entries = this.parseBifurcationEntries(t.bifurcation);
      let parsedCasesForTruck = 0;

      entries.forEach(entry => {
        const m = entry.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
        if (!m) return;
        const bName = m[1].trim();
        const bKey = bName.toUpperCase();
        if (!brandMap[bKey]) {
          brandMap[bKey] = { name: bName, category: t.category || 'IMFL', full: 0, half: 0, quarter: 0, canBtl: 0, csCa: 0, other: 0, total: 0, trucks: new Set() };
        }
        const bm = brandMap[bKey];
        bm.trucks.add(t.id);
        m[2].split(/[,;]/).forEach(tok => {
          const kv = tok.split(':');
          if (kv.length !== 2) return;
          const k = kv[0].trim().toLowerCase();
          const v = parseInt(kv[1].trim().replace(/,/g, ''), 10) || 0;
          if (v <= 0) return;
          parsedCasesForTruck += v;
          bm.total += v;
          if (k.startsWith('full') || k === '750') bm.full += v;
          else if (k.startsWith('half') || k === '375') bm.half += v;
          else if (k.startsWith('qtr') || k.startsWith('quarter') || k === '180' || k === 'nip') bm.quarter += v;
          else if (k.startsWith('can') || k.startsWith('btl') || k.startsWith('bottle') || k === '500' || k === '650') bm.canBtl += v;
          else if (k === 'cs' || k === 'ca') bm.csCa += v;
          else bm.other += v;
        });
      });

      if (parsedCasesForTruck === 0 && (t.total_quantity || 0) > 0) {
        const fallbackName = (t.liquor_types || t.supplier || 'Unclassified Cargo').split(',')[0].trim();
        const bKey = fallbackName.toUpperCase();
        if (!brandMap[bKey]) {
          brandMap[bKey] = { name: fallbackName, category: t.category || 'IMFL', full: 0, half: 0, quarter: 0, canBtl: 0, csCa: 0, other: 0, total: 0, trucks: new Set() };
        }
        brandMap[bKey].other += (t.total_quantity || 0);
        brandMap[bKey].total += (t.total_quantity || 0);
        brandMap[bKey].trucks.add(t.id);
      }
    });

    const brands = Object.values(brandMap).sort((a, b) => b.total - a.total);
    const suppliers = Object.values(supplierMap).sort((a, b) => b.cases - a.cases);
    const maxCs = Math.max(1, totalCases);

    const periodPills = [
      ['pipeline', 'In Yard & En Route (Live Pipeline)'],
      ['today', 'Received Today'],
      ['7d', 'Received This Week'],
      ['month', 'Received This Month'],
      ['range', 'Custom Range']
    ];

    const customRangeHTML = period === 'range' ? `
      <div class="yard-range-inline">
        <input type="date" id="truck-stock-start" class="trucks-toolbar-select" value="${AppUtils.escapeHtml(AppState.truckCustomStart || this.getOffsetISTIso(-6))}" data-action="stock-range-change" aria-label="Inbound stock start date" />
        <span style="color:var(--text-muted);font-size:0.78rem;">to</span>
        <input type="date" id="truck-stock-end" class="trucks-toolbar-select" value="${AppUtils.escapeHtml(AppState.truckCustomEnd || this.getTodayISTDateObj().iso)}" data-action="stock-range-change" aria-label="Inbound stock end date" />
      </div>
    ` : '';

    resultsEl.innerHTML = `
      <div class="yard-subbar-panel">
        <div class="yard-period-pills">
          ${periodPills.map(([k, lbl]) => `
            <button type="button" class="ledger-tab-btn ${period === k ? 'active' : ''}" data-action="set-stock-period" data-period="${k}">${lbl}</button>
          `).join('')}
          ${customRangeHTML}
        </div>
      </div>

      <div class="executive-kpi-grid" style="grid-template-columns:repeat(auto-fit,minmax(200px,1fr));margin-bottom:1rem;">
        <div class="kpi-surface-card">
          <div class="kpi-header"><span class="kpi-title">Inbound Volume</span><span class="kpi-counter">${AppUtils.formatInteger(totalTrucks)} trucks</span></div>
          <div class="kpi-value-row"><span class="kpi-value num-tabular" style="color:var(--accent-amber);">${this.formatCasesClean(totalCases)}</span><span class="kpi-unit">cases</span></div>
          <div class="kpi-subtitle">IMFL ${this.formatCasesClean(imflCs)} · Beer ${this.formatCasesClean(beerCs)} · CS ${this.formatCasesClean(csCs)}</div>
        </div>
        <div class="kpi-surface-card">
          <div class="kpi-header"><span class="kpi-title">Bond Mix</span><span class="kpi-counter">Share</span></div>
          <div style="margin-top:0.55rem;">
            <div class="trucks-pipeline-track" style="height:8px;margin-bottom:8px;">
              <div style="width:${((imflCs / maxCs) * 100).toFixed(1)}%;background:#6366f1;"></div>
              <div style="width:${((beerCs / maxCs) * 100).toFixed(1)}%;background:#f59e0b;"></div>
              <div style="width:${((csCs / maxCs) * 100).toFixed(1)}%;background:#ec4899;"></div>
            </div>
            <div style="font-size:0.76rem;color:var(--text-secondary);" class="num-tabular">
              IMFL ${((imflCs / maxCs) * 100).toFixed(0)}% · Beer ${((beerCs / maxCs) * 100).toFixed(0)}% · CS ${((csCs / maxCs) * 100).toFixed(0)}%
            </div>
          </div>
        </div>
        <div class="kpi-surface-card">
          <div class="kpi-header"><span class="kpi-title">Avg Turnaround</span><span class="kpi-counter">Transit / Dock</span></div>
          <div class="kpi-value-row"><span class="kpi-value num-tabular">${avgTransit}${avgTransit !== '—' ? 'd' : ''}</span><span class="kpi-unit">transit</span></div>
          <div class="kpi-subtitle">Unload dock avg: <strong>${avgUnload}${avgUnload !== '—' ? 'd' : ''}</strong></div>
        </div>
        <div class="kpi-surface-card">
          <div class="kpi-header"><span class="kpi-title">Distinct Brands</span><span class="kpi-counter">${suppliers.length} suppliers</span></div>
          <div class="kpi-value-row"><span class="kpi-value num-tabular">${brands.length}</span><span class="kpi-unit">brands</span></div>
          <div class="kpi-subtitle">Click any brand or supplier to filter trucks</div>
        </div>
      </div>

      <div class="yard-stock-grid">
        <div class="surface-panel" style="padding:0;overflow:hidden;">
          <div style="padding:0.9rem 1.1rem;border-bottom:1px solid var(--border-hairline);display:flex;justify-content:space-between;align-items:center;">
            <div>
              <div style="font-weight:700;font-size:0.95rem;">Brand &amp; Pack-Size Inbound Matrix</div>
              <div style="font-size:0.76rem;color:var(--text-muted);">Parsed from truck bifurcations — cross-check against pending retail pick-list</div>
            </div>
            <span class="table-stats-badge">${brands.length} Brands</span>
          </div>
          <div class="table-responsive desktop-table-view" tabindex="0" role="region" aria-label="Brand inbound stock matrix" style="max-height:520px;">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Brand</th>
                  <th style="text-align:right;">Full</th>
                  <th style="text-align:right;">Half</th>
                  <th style="text-align:right;">Qtr</th>
                  <th style="text-align:right;">Can/Btl</th>
                  <th style="text-align:right;">CS/CA</th>
                  <th style="text-align:right;">Total cs</th>
                  <th style="text-align:right;">Trucks</th>
                </tr>
              </thead>
              <tbody>
                ${brands.length === 0 ? `<tr><td colspan="8" style="text-align:center;padding:2rem;color:var(--text-muted);">No inbound cargo in selected period</td></tr>` : brands.map(b => `
                  <tr class="clickable-row" data-action="stock-filter-brand" data-brand="${AppUtils.escapeHtml(b.name)}">
                    <td>
                      <div style="font-weight:600;">${AppUtils.escapeHtml(b.name)}</div>
                      ${this.renderBondTag(b.category)}
                    </td>
                    <td class="cell-num">${b.full || '—'}</td>
                    <td class="cell-num">${b.half || '—'}</td>
                    <td class="cell-num">${b.quarter || '—'}</td>
                    <td class="cell-num">${b.canBtl || '—'}</td>
                    <td class="cell-num">${b.csCa || '—'}</td>
                    <td class="cell-num" style="font-weight:700;color:var(--accent-amber);">${this.formatCasesClean(b.total)}</td>
                    <td class="cell-num">${b.trucks.size}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
          <div class="mob-stock-list">
            ${brands.length === 0 ? `<div style="text-align:center;padding:1.5rem;color:var(--text-muted);font-size:0.84rem;">No inbound cargo in selected period</div>` : brands.map(b => {
              const packs = [];
              if (b.full) packs.push(`Full ${b.full}`);
              if (b.half) packs.push(`Half ${b.half}`);
              if (b.quarter) packs.push(`Qtr ${b.quarter}`);
              if (b.canBtl) packs.push(`Can/Btl ${b.canBtl}`);
              if (b.csCa) packs.push(`CS/CA ${b.csCa}`);
              return `
                <button type="button" class="mob-stock-row" data-action="stock-filter-brand" data-brand="${AppUtils.escapeHtml(b.name)}">
                  <div class="mob-sr-main">
                    <div class="mob-sr-name">${AppUtils.escapeHtml(b.name)}</div>
                    <div class="mob-sr-sub">${this.renderBondTag(b.category)} <span>${packs.length ? packs.join(' · ') : `${b.trucks.size} trucks`}</span></div>
                  </div>
                  <div class="mob-sr-val num-tabular">
                    <strong>${this.formatCasesClean(b.total)} cs</strong>
                    <span>${b.trucks.size} ${b.trucks.size === 1 ? 'truck' : 'trucks'}</span>
                  </div>
                </button>
              `;
            }).join('')}
          </div>
        </div>

        <div class="surface-panel" style="padding:0;overflow:hidden;">
          <div style="padding:0.9rem 1.1rem;border-bottom:1px solid var(--border-hairline);display:flex;justify-content:space-between;align-items:center;">
            <div>
              <div style="font-weight:700;font-size:0.95rem;">Supplier Breakdown</div>
              <div style="font-size:0.76rem;color:var(--text-muted);">Click a supplier to inspect its trucks</div>
            </div>
            <span class="table-stats-badge">${suppliers.length}</span>
          </div>
          <div class="table-responsive desktop-table-view" tabindex="0" role="region" aria-label="Inbound supplier breakdown" style="max-height:520px;">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Supplier</th>
                  <th style="text-align:right;">Trucks</th>
                  <th style="text-align:right;">Cases</th>
                  <th style="text-align:right;">Share</th>
                </tr>
              </thead>
              <tbody>
                ${suppliers.length === 0 ? `<tr><td colspan="4" style="text-align:center;padding:2rem;color:var(--text-muted);">No suppliers in period</td></tr>` : suppliers.map(s => `
                  <tr class="clickable-row" data-action="stock-filter-supplier" data-supplier="${AppUtils.escapeHtml(s.name)}">
                    <td style="font-weight:600;">${AppUtils.escapeHtml(s.name)}</td>
                    <td class="cell-num">${s.trucks}</td>
                    <td class="cell-num" style="font-weight:700;color:var(--accent-amber);">${this.formatCasesClean(s.cases)}</td>
                    <td class="cell-num" style="color:var(--text-muted);">${((s.cases / maxCs) * 100).toFixed(1)}%</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
          <div class="mob-stock-list">
            ${suppliers.length === 0 ? `<div style="text-align:center;padding:1.5rem;color:var(--text-muted);font-size:0.84rem;">No suppliers in period</div>` : suppliers.map(s => `
              <button type="button" class="mob-stock-row" data-action="stock-filter-supplier" data-supplier="${AppUtils.escapeHtml(s.name)}">
                <div class="mob-sr-main">
                  <div class="mob-sr-name">${AppUtils.escapeHtml(s.name)}</div>
                  <div class="mob-sr-sub"><span>${s.trucks} ${s.trucks === 1 ? 'truck' : 'trucks'}</span> · <span class="num-tabular">${((s.cases / maxCs) * 100).toFixed(1)}% share</span></div>
                </div>
                <div class="mob-sr-val num-tabular">
                  <strong>${this.formatCasesClean(s.cases)} cs</strong>
                </div>
              </button>
            `).join('')}
          </div>
        </div>
      </div>
    `;
  },

  // =========================================================================
  // OVERHAULED TRUCK CONTROL COCKPIT (PERSISTENT SLIDE-OVER DRAWER)
  // =========================================================================
  openDrawerById(truckId, resetEditMode = true) {
    const data = AppState.trucksData || { trucks: [] };
    const truck = (data.trucks || []).find(t => t.id === truckId);
    if (!truck) return;

    if (resetEditMode) {
      this._drawerEditMode = false;
    }
    this._drawerCurrentId = truck.id;
    AppState.drawerItem = truck;
    AppState.drawerType = 'truck';

    this._renderDrawerBody(truck);
    window.openDrawer(true);
  },

  stepDrawerTruck(dir) {
    if (!this._drawerOrderedIds.length || !this._drawerCurrentId) return;
    const idx = this._drawerOrderedIds.indexOf(this._drawerCurrentId);
    if (idx === -1) return;
    const nextIdx = idx + dir;
    if (nextIdx >= 0 && nextIdx < this._drawerOrderedIds.length) {
      this.openDrawerById(this._drawerOrderedIds[nextIdx], true);
    }
  },

  _renderDrawerBody(truck) {
    const drawerTitle = document.getElementById('drawer-title');
    const drawerSub = document.getElementById('drawer-subtitle');
    const drawerBody = document.getElementById('drawer-body');
    const prevBtn = document.getElementById('drawer-prev-btn');
    const nextBtn = document.getElementById('drawer-next-btn');
    if (!drawerBody) return;

    const idx = this._drawerOrderedIds.indexOf(truck.id);
    if (prevBtn) prevBtn.disabled = idx <= 0;
    if (nextBtn) nextBtn.disabled = idx === -1 || idx >= this._drawerOrderedIds.length - 1;

    const formattedPlate = this.formatTruckPlate(truck.truck_number);
    if (drawerTitle) drawerTitle.textContent = formattedPlate;
    if (drawerSub) drawerSub.textContent = `${truck.supplier} • ${truck.sheet_name}`;

    const tid = AppUtils.escapeHtml(truck.id);
    const st = this.normalizeStatus(truck.status);
    const endIso = this.sheetDateToIso(truck.endorsement_date);
    const arrIso = this.sheetDateToIso(truck.date_arrived);
    const compIso = this.sheetDateToIso(truck.date_completed);
    const phoneDigits = String(truck.driver_phone || '').replace(/[^\d+]/g, '');
    const variance = (truck.received_cases !== null && truck.received_cases !== undefined)
      ? (truck.received_cases - (truck.total_quantity || 0))
      : null;

    const stages = [
      { key: 'Not Arrived', label: 'In Transit', tone: 'tile-transit' },
      { key: 'Not Opened', label: 'At Gate', tone: 'tile-gate' },
      { key: 'Unloading', label: 'Unloading', tone: 'tile-unloading' },
      { key: 'Completed', label: 'Completed', tone: 'tile-completed' }
    ];

    const allSuppliers = this.getAllSuppliers((AppState.trucksData && AppState.trucksData.trucks) || []).sorted;

    let editPanelHTML = '';
    if (this._drawerEditMode) {
      this._cargoRowsEdit = this.parseBifurcationToRows(truck.bifurcation, truck.liquor_types, truck.total_quantity);
      const isCS = truck.sheet_name === 'Country Spirit Endorsements';
      editPanelHTML = `
        <div class="cockpit-edit-panel">
          <div class="drawer-section-title" style="display:flex;justify-content:space-between;align-items:center;">
            <span>Edit Full Endorsement (Google Sheet)</span>
            <button type="button" class="action-btn" style="padding:3px 9px;font-size:0.73rem;" data-action="truck-toggle-full-edit">Close Editor</button>
          </div>
          <div class="cockpit-form-grid">
            <div>
              <label class="truck-doc-edit-lbl" for="edit-truck-bond">Target Sheet / Bond</label>
              <select id="edit-truck-bond" class="search-input">
                <option value="Truck Endorsements" ${!isCS ? 'selected' : ''}>IMFL / Beer (Truck Endorsements)</option>
                <option value="Country Spirit Endorsements" ${isCS ? 'selected' : ''}>Country Spirit (CS Endorsements)</option>
              </select>
            </div>
            <div>
              <label class="truck-doc-edit-lbl" for="edit-truck-plate">Truck Plate #</label>
              <input type="text" id="edit-truck-plate" class="search-input" value="${AppUtils.escapeHtml(truck.truck_number)}" style="text-transform:uppercase;font-family:var(--font-mono);font-weight:700;" />
            </div>
            <div>
              <label class="truck-doc-edit-lbl" for="edit-truck-supplier">Supplier</label>
              <input type="text" id="edit-truck-supplier" class="search-input" list="truck-suppliers-datalist-edit" value="${AppUtils.escapeHtml(truck.supplier)}" />
              <datalist id="truck-suppliers-datalist-edit">${allSuppliers.map(s => `<option value="${AppUtils.escapeHtml(s)}"></option>`).join('')}</datalist>
            </div>
            <div>
              <label class="truck-doc-edit-lbl" for="edit-truck-qty">Total Cases (Auto or Override)</label>
              <input type="number" id="edit-truck-qty" class="search-input" min="0" value="${truck.total_quantity || 0}" />
            </div>
          </div>

          <div style="margin-top:0.85rem;">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
              <label class="truck-doc-edit-lbl" style="margin:0;">Structured Cargo &amp; Bifurcation</label>
              <button type="button" class="action-btn" style="padding:3px 9px;font-size:0.72rem;" data-action="truck-edit-add-cargo-row">+ Brand Row</button>
            </div>
            <div id="truck-edit-cargo-rows">${this.renderCargoBuilderRows(this._cargoRowsEdit, 'edit')}</div>
          </div>

          <div style="display:flex;justify-content:flex-end;gap:0.5rem;margin-top:0.9rem;">
            <button type="button" class="action-btn" data-action="truck-toggle-full-edit">Cancel</button>
            <button type="button" class="action-btn" data-action="truck-save-full-edit" data-truck-id="${tid}" style="background:var(--accent-amber);color:#090B10;font-weight:700;border:none;">Save Changes to Sheet</button>
          </div>
        </div>
      `;
    }

    const bifEntries = this.parseBifurcationEntries(truck.bifurcation);
    const brandCount = bifEntries.length || (truck.liquor_types ? truck.liquor_types.split(',').filter(s => s.trim()).length : 0);
    const shortDate = (s) => (s || '').replace(/-\d{4}$/, '');
    const heroDateParts = [];
    if (truck.endorsement_date) heroDateParts.push(`End ${shortDate(truck.endorsement_date)}`);
    if (st === 'Completed' && truck.date_completed) heroDateParts.push(`Done ${shortDate(truck.date_completed)}`);
    else if (truck.date_arrived) heroDateParts.push(`Arr ${shortDate(truck.date_arrived)}`);

    const hasOpsData = Boolean(
      truck.is_incident || truck.has_shortage || truck.yard_notes || truck.driver_phone ||
      (truck.received_cases !== null && truck.received_cases !== undefined) ||
      (truck.breakage_cases !== null && truck.breakage_cases !== undefined)
    );
    const opsSummaryText = truck.is_incident
      ? (truck.incident_note || 'Alert flagged')
      : (truck.has_shortage
        ? `Short/Brk: ${truck.breakage_cases || 0} cs`
        : (truck.yard_notes || (truck.driver_phone ? `Driver: ${truck.driver_phone}` : 'Tap to add')));

    drawerBody.innerHTML = `
      <div class="drawer-action-bar truck-drawer-actions-4">
        <button type="button" class="action-btn" data-action="copy-truck-plate" data-val="${AppUtils.escapeHtml(truck.truck_number)}">Copy Plate</button>
        <button type="button" class="action-btn" data-action="copy-truck-details" data-truck-id="${tid}">WhatsApp</button>
        <button type="button" class="action-btn ${this._drawerEditMode ? 'active' : ''}" data-action="truck-toggle-full-edit">Edit</button>
        <button type="button" class="action-btn" style="color:var(--status-danger);border-color:rgba(239,68,68,0.28);" data-action="truck-confirm-delete" data-truck-id="${tid}">Delete</button>
      </div>

      <div class="truck-drawer-hero">
        <div class="tdh-top-grid">
          <div class="tdh-main">
            <div class="truck-drawer-supplier">${AppUtils.escapeHtml(truck.supplier)}</div>
            <div class="tdh-meta-row">
              ${this.renderBondTag(truck.category || truck.bond_type)}
              ${this.renderStatusBadge(truck)}
              ${heroDateParts.length ? `<span class="tdh-date-pill num-tabular">${AppUtils.escapeHtml(heroDateParts.join(' · '))}</span>` : ''}
            </div>
          </div>
          <div class="tdh-metric num-tabular">
            <div class="truck-drawer-cases">${this.formatCasesClean(truck.total_quantity)} <span class="unit">cs</span></div>
            ${brandCount > 0 ? `<div class="tdh-brand-count">${brandCount} ${brandCount === 1 ? 'brand' : 'brands'}</div>` : ''}
          </div>
        </div>
        ${(truck.is_incident || truck.has_shortage) ? `
          <div class="tdh-alert-strip">
            <span>⚠ ${AppUtils.escapeHtml(truck.is_incident ? (truck.incident_note || 'Alert flagged') : `Shortage/Breakage logged (${truck.breakage_cases || 0} cs)`)}</span>
          </div>
        ` : ''}
      </div>

      ${editPanelHTML}

      <div class="drawer-section cockpit-bif-section">
        <div class="drawer-section-title">Cargo &amp; Bifurcation Breakdown</div>
        ${this.renderCockpitBifurcation(truck.bifurcation, truck.liquor_types)}
      </div>

      <div class="drawer-section" style="margin-top:0.85rem;">
        <div class="drawer-section-title">Stage Control</div>
        <div class="cockpit-stage-bar">
          ${stages.map(s => `
            <button type="button" class="cockpit-stage-btn ${s.tone} ${st === s.key ? 'is-current' : ''}" data-action="truck-drawer-status" data-truck-id="${tid}" data-status="${s.key}">
              <span>${s.label}</span>
              ${st === s.key ? '<span>✓</span>' : ''}
            </button>
          `).join('')}
        </div>
      </div>

      <div class="drawer-divider" style="margin:0.85rem 0;"></div>

      <details class="cockpit-accordion">
        <summary class="cockpit-accordion-sum">
          <span>Dates</span>
          <span class="cockpit-sum-val num-tabular">End ${AppUtils.escapeHtml(truck.endorsement_date || '—')} · Arr ${AppUtils.escapeHtml(truck.date_arrived || 'Pending')}</span>
        </summary>
        <div class="cockpit-accordion-body">
          <div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:0.55rem;">
            <button type="button" class="cockpit-mini-pill" data-action="truck-quick-date" data-field="arr" data-offset="0">Arr: Today</button>
            <button type="button" class="cockpit-mini-pill" data-action="truck-quick-date" data-field="arr" data-offset="-1">Arr: Yesterday</button>
            <button type="button" class="cockpit-mini-pill" data-action="truck-quick-date" data-field="comp" data-offset="0">Done: Today</button>
          </div>
          <div class="cockpit-dates-grid">
            <div>
              <label class="truck-doc-edit-lbl" for="cockpit-date-end">Endorsed</label>
              <input type="date" id="cockpit-date-end" class="search-input" value="${AppUtils.escapeHtml(endIso)}" />
            </div>
            <div>
              <label class="truck-doc-edit-lbl" for="cockpit-date-arr">Arrived</label>
              <input type="date" id="cockpit-date-arr" class="search-input" value="${AppUtils.escapeHtml(arrIso)}" />
            </div>
            <div>
              <label class="truck-doc-edit-lbl" for="cockpit-date-comp">Completed</label>
              <input type="date" id="cockpit-date-comp" class="search-input" value="${AppUtils.escapeHtml(compIso)}" />
            </div>
          </div>
          <div style="margin-top:0.55rem;display:flex;justify-content:flex-end;">
            <button type="button" class="action-btn" data-action="truck-save-dates" data-truck-id="${tid}" style="font-weight:600;">Save Dates to Sheet</button>
          </div>
        </div>
      </details>

      <details class="cockpit-accordion">
        <summary class="cockpit-accordion-sum">
          <span>Permit &amp; Pass #</span>
          <span class="cockpit-sum-val num-tabular">${AppUtils.escapeHtml(truck.permit_number || truck.pass_number || 'Tap to add')}</span>
        </summary>
        <div class="cockpit-accordion-body">
          <div class="cockpit-form-grid">
            <div>
              <label class="truck-doc-edit-lbl" for="cockpit-permit-input">Permit Number</label>
              <div style="display:flex;gap:4px;">
                <input type="text" id="cockpit-permit-input" class="search-input" placeholder="e.g. IP/2026/..." value="${AppUtils.escapeHtml(truck.permit_number || '')}" />
                ${truck.permit_number ? `<button type="button" class="action-btn" style="padding:4px 8px;font-size:0.72rem;" data-action="copy-truck-doc" data-val="${AppUtils.escapeHtml(truck.permit_number)}" data-label="Permit #">Copy</button>` : ''}
              </div>
            </div>
            <div>
              <label class="truck-doc-edit-lbl" for="cockpit-pass-input">Pass Number</label>
              <div style="display:flex;gap:4px;">
                <input type="text" id="cockpit-pass-input" class="search-input" placeholder="e.g. TP/2026/..." value="${AppUtils.escapeHtml(truck.pass_number || '')}" />
                ${truck.pass_number ? `<button type="button" class="action-btn" style="padding:4px 8px;font-size:0.72rem;" data-action="copy-truck-doc" data-val="${AppUtils.escapeHtml(truck.pass_number)}" data-label="Pass #">Copy</button>` : ''}
              </div>
            </div>
          </div>
          <div style="margin-top:0.5rem;display:flex;justify-content:flex-end;">
            <button type="button" class="action-btn" data-action="truck-save-docs" data-truck-id="${tid}" style="font-weight:600;">Save Permit &amp; Pass to Sheet</button>
          </div>
        </div>
      </details>

      <details class="cockpit-accordion" ${hasOpsData ? 'open' : ''}>
        <summary class="cockpit-accordion-sum">
          <span>Notes, Driver &amp; Shortage</span>
          <span class="cockpit-sum-val ${truck.is_incident ? 'is-alert-val' : ''}">${AppUtils.escapeHtml(opsSummaryText)}</span>
        </summary>
        <div class="cockpit-accordion-body">
          <div class="cockpit-form-grid">
            <div>
              <label class="truck-doc-edit-lbl" for="cockpit-phone-input">Driver Mobile</label>
              <div style="display:flex;gap:4px;">
                <input type="tel" id="cockpit-phone-input" class="search-input" placeholder="10-digit mobile" value="${AppUtils.escapeHtml(truck.driver_phone || '')}" />
                ${phoneDigits ? `<a href="tel:${AppUtils.escapeHtml(phoneDigits)}" class="action-btn" style="background:var(--status-success-bg);color:var(--status-success);border-color:rgba(16,185,129,0.3);text-decoration:none;white-space:nowrap;">☎ Call</a>` : ''}
              </div>
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
              <div>
                <label class="truck-doc-edit-lbl" for="cockpit-received-input">Received cs</label>
                <input type="number" id="cockpit-received-input" class="search-input" min="0" placeholder="${truck.total_quantity || 0}" value="${truck.received_cases !== null && truck.received_cases !== undefined ? truck.received_cases : ''}" />
              </div>
              <div>
                <label class="truck-doc-edit-lbl" for="cockpit-breakage-input">Short / Brk</label>
                <input type="number" id="cockpit-breakage-input" class="search-input" min="0" placeholder="0" value="${truck.breakage_cases !== null && truck.breakage_cases !== undefined ? truck.breakage_cases : ''}" />
              </div>
            </div>
          </div>

          ${variance !== null && variance !== 0 ? `
            <div style="margin-top:0.45rem;font-size:0.76rem;font-weight:600;color:${variance < 0 ? 'var(--status-danger)' : 'var(--status-success)'};">
              Unloaded Variance: ${variance > 0 ? '+' : ''}${variance} cs vs endorsed ${truck.total_quantity} cs
            </div>
          ` : ''}

          <div style="margin-top:0.75rem;">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
              <label class="truck-doc-edit-lbl" for="cockpit-notes-textarea" style="margin:0;">Yard Notes &amp; Alert</label>
              <label class="cockpit-incident-toggle">
                <input type="checkbox" id="cockpit-incident-checkbox" ${truck.is_incident ? 'checked' : ''} />
                <span>Flag Alert / Hold</span>
              </label>
            </div>
            <div class="cockpit-preset-row">
              ${this.INCIDENT_PRESETS.map(p => `
                <button type="button" class="cockpit-mini-pill" data-action="truck-note-preset" data-preset="${AppUtils.escapeHtml(p)}">${AppUtils.escapeHtml(p)}</button>
              `).join('')}
            </div>
            <textarea id="cockpit-notes-textarea" class="search-input" rows="2" style="width:100%;resize:vertical;padding:8px;font-family:inherit;font-size:0.83rem;" placeholder="Log breakdown, border hold, shortage, note...">${AppUtils.escapeHtml(truck.is_incident ? (truck.incident_note || truck.yard_notes || '') : (truck.yard_notes || ''))}</textarea>
            <div style="display:flex;justify-content:space-between;align-items:center;margin-top:0.55rem;gap:0.5rem;flex-wrap:wrap;">
              <label style="display:inline-flex;align-items:center;gap:5px;font-size:0.75rem;color:var(--text-muted);cursor:pointer;">
                <input type="checkbox" id="cockpit-sync-note-sheet" checked />
                <span>Mirror note to Sheet Col L</span>
              </label>
              <button type="button" class="action-btn" data-action="truck-save-ops-meta" data-truck-id="${tid}" style="background:var(--accent-amber);color:#090B10;font-weight:700;border:none;">Save Notes</button>
            </div>
          </div>
        </div>
      </details>
    `;
  },

  renderCargoBuilderRows(rows, prefix) {
    return (rows || []).map((r, i) => `
      <div class="cargo-builder-row" data-cargo-prefix="${prefix}" data-row-idx="${i}">
        <div class="cargo-row-head">
          <input type="text" class="search-input cargo-brand-inp" data-field="brand" placeholder="Brand name (e.g. Royal Stag, Kingfisher)" value="${AppUtils.escapeHtml(r.brand || '')}" />
          ${rows.length > 1 ? (prefix === 'add'
            ? `<button type="button" class="action-btn cargo-remove-btn" onclick="WorkspaceTrucks.removeCargoRowInAddModal(${i})" title="Remove brand">✕</button>`
            : `<button type="button" class="action-btn cargo-remove-btn" data-action="truck-edit-remove-cargo-row" data-row-idx="${i}" title="Remove brand">✕</button>`
          ) : ''}
        </div>
        <div class="cargo-pack-inputs">
          ${[['full', 'Full'], ['half', 'Half'], ['quarter', 'Qtr'], ['can', 'Can'], ['bottle', 'Btl'], ['cs', 'CS'], ['ca', 'CA']].map(([k, lbl]) => `
            <label class="cargo-pack-cell">
              <span>${lbl}</span>
              <input type="number" min="0" class="cargo-num-inp" data-field="${k}" value="${r[k] || ''}" placeholder="0" />
            </label>
          `).join('')}
        </div>
      </div>
    `).join('');
  },

  readCargoRowsFromDOM(containerEl) {
    if (!containerEl) return [];
    const rows = [];
    containerEl.querySelectorAll('.cargo-builder-row').forEach(el => {
      const row = { brand: '', full: 0, half: 0, quarter: 0, can: 0, bottle: 0, cs: 0, ca: 0 };
      el.querySelectorAll('input[data-field]').forEach(inp => {
        const f = inp.dataset.field;
        row[f] = f === 'brand' ? inp.value.trim() : (parseInt(inp.value, 10) || 0);
      });
      rows.push(row);
    });
    return rows;
  },

  // =========================================================================
  // "+ ADD TRUCK" 15-SECOND NATIVE <dialog> MODAL
  // =========================================================================
  openAddTruckModal() {
    const dlg = document.getElementById('truck-add-dialog');
    const body = document.getElementById('truck-add-dialog-body');
    if (!dlg || !body) return;

    const todayIso = this.getTodayISTDateObj().iso;
    const allSuppliers = this.getAllSuppliers((AppState.trucksData && AppState.trucksData.trucks) || []).sorted;
    this._cargoRowsAdd = [{ brand: '', full: 0, half: 0, quarter: 0, can: 0, bottle: 0, cs: 0, ca: 0 }];

    body.innerHTML = `
      <form id="add-truck-form" onsubmit="WorkspaceTrucks.submitAddTruckForm(event)">
        <div class="add-bond-toggle" role="radiogroup" aria-label="Bond type">
          <button type="button" class="add-bond-btn active" data-bond="IMFL" onclick="WorkspaceTrucks.selectAddBond(this,'IMFL')">IMFL</button>
          <button type="button" class="add-bond-btn" data-bond="BEER" onclick="WorkspaceTrucks.selectAddBond(this,'BEER')">Beer</button>
          <button type="button" class="add-bond-btn" data-bond="CS" onclick="WorkspaceTrucks.selectAddBond(this,'CS')">Country Spirit</button>
        </div>
        <input type="hidden" id="add-truck-sheet" value="Truck Endorsements" />

        <div class="cockpit-form-grid" style="margin-top:0.85rem;">
          <div>
            <label class="truck-doc-edit-lbl" for="add-truck-plate">Truck Plate # *</label>
            <input type="text" id="add-truck-plate" class="search-input" required autofocus placeholder="AS01MC8134" style="text-transform:uppercase;font-family:var(--font-mono);font-weight:700;" oninput="WorkspaceTrucks.onAddPlateInput(this)" />
          </div>
          <div>
            <label class="truck-doc-edit-lbl" for="add-truck-supplier">Supplier *</label>
            <input type="text" id="add-truck-supplier" class="search-input" required list="add-truck-suppliers-dl" placeholder="e.g. United Spirits, BBBPL, Pragati" />
            <datalist id="add-truck-suppliers-dl">${allSuppliers.map(s => `<option value="${AppUtils.escapeHtml(s)}"></option>`).join('')}</datalist>
          </div>
          <div>
            <label class="truck-doc-edit-lbl" for="add-truck-date">Endorsement Date</label>
            <input type="date" id="add-truck-date" class="search-input" value="${todayIso}" />
          </div>
          <div>
            <label class="truck-doc-edit-lbl" for="add-truck-status">Initial Stage</label>
            <select id="add-truck-status" class="search-input">
              <option value="Not Arrived" selected>In Transit (Not Arrived)</option>
              <option value="Not Opened">At Gate (Not Opened)</option>
              <option value="Unloading">Unloading</option>
            </select>
          </div>
        </div>

        <div style="margin-top:0.9rem;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
            <label class="truck-doc-edit-lbl" style="margin:0;">Cargo &amp; Pack Bifurcation (Auto-sums Total Cases)</label>
            <button type="button" class="action-btn" style="padding:3px 9px;font-size:0.72rem;" onclick="WorkspaceTrucks.addCargoRowInAddModal()">+ Add Brand</button>
          </div>
          <div id="add-truck-cargo-rows" oninput="WorkspaceTrucks.syncAddModalTotal()">
            ${this.renderCargoBuilderRows(this._cargoRowsAdd, 'add')}
          </div>
          <div style="margin-top:0.65rem;">
            <label class="truck-doc-edit-lbl" for="add-truck-total-qty">Total Cases *</label>
            <input type="number" id="add-truck-total-qty" class="search-input" min="0" required placeholder="Auto-summed or enter raw cases" />
          </div>
        </div>

        <details class="add-optional-details">
          <summary>Optional: Permit #, Pass #, Driver Phone &amp; Notes</summary>
          <div class="cockpit-form-grid" style="margin-top:0.65rem;">
            <div>
              <label class="truck-doc-edit-lbl" for="add-truck-permit">Permit Number</label>
              <input type="text" id="add-truck-permit" class="search-input" placeholder="IP/2026/..." />
            </div>
            <div>
              <label class="truck-doc-edit-lbl" for="add-truck-pass">Pass Number</label>
              <input type="text" id="add-truck-pass" class="search-input" placeholder="TP/2026/..." />
            </div>
            <div>
              <label class="truck-doc-edit-lbl" for="add-truck-phone">Driver Phone</label>
              <input type="tel" id="add-truck-phone" class="search-input" placeholder="10-digit mobile" />
            </div>
            <div>
              <label class="truck-doc-edit-lbl" for="add-truck-notes">Notes</label>
              <input type="text" id="add-truck-notes" class="search-input" placeholder="Optional yard note" />
            </div>
          </div>
        </details>

        <div style="display:flex;justify-content:flex-end;gap:0.6rem;margin-top:1.15rem;">
          <button type="button" class="action-btn" onclick="WorkspaceTrucks.closeAddTruckModal()">Cancel</button>
          <button type="submit" id="add-truck-submit-btn" class="action-btn" style="background:var(--accent-amber);color:#090B10;font-weight:700;border:none;padding:8px 18px;">Add Truck to Yard</button>
        </div>
      </form>
    `;

    if (typeof dlg.showModal === 'function') {
      if (!dlg.open) dlg.showModal();
    } else {
      dlg.setAttribute('open', '');
    }
  },

  closeAddTruckModal() {
    const dlg = document.getElementById('truck-add-dialog');
    if (dlg && dlg.open) {
      if (typeof dlg.close === 'function') dlg.close();
      else dlg.removeAttribute('open');
    }
  },

  selectAddBond(btn, bond) {
    const form = btn.closest('form');
    if (form) {
      form.querySelectorAll('.add-bond-btn').forEach(b => b.classList.toggle('active', b === btn));
    }
    const sheetInp = document.getElementById('add-truck-sheet');
    if (sheetInp) {
      sheetInp.value = bond === 'CS' ? 'Country Spirit Endorsements' : 'Truck Endorsements';
    }
  },

  onAddPlateInput(inp) {
    inp.value = inp.value.toUpperCase().replace(/[^A-Z0-9\s-]/g, '');
  },

  addCargoRowInAddModal() {
    const wrap = document.getElementById('add-truck-cargo-rows');
    this._cargoRowsAdd = this.readCargoRowsFromDOM(wrap);
    this._cargoRowsAdd.push({ brand: '', full: 0, half: 0, quarter: 0, can: 0, bottle: 0, cs: 0, ca: 0 });
    wrap.innerHTML = this.renderCargoBuilderRows(this._cargoRowsAdd, 'add');
  },

  removeCargoRowInAddModal(idx) {
    const wrap = document.getElementById('add-truck-cargo-rows');
    this._cargoRowsAdd = this.readCargoRowsFromDOM(wrap);
    if (this._cargoRowsAdd.length > 1) {
      this._cargoRowsAdd.splice(idx, 1);
      wrap.innerHTML = this.renderCargoBuilderRows(this._cargoRowsAdd, 'add');
      this.syncAddModalTotal();
    }
  },

  syncAddModalTotal() {
    const wrap = document.getElementById('add-truck-cargo-rows');
    const rows = this.readCargoRowsFromDOM(wrap);
    const { total_quantity } = this.serializeCargoRows(rows);
    const qtyEl = document.getElementById('add-truck-total-qty');
    if (qtyEl && total_quantity > 0) {
      qtyEl.value = total_quantity;
    }
  },

  async submitAddTruckForm(e) {
    if (e) e.preventDefault();
    const btn = document.getElementById('add-truck-submit-btn');
    const wrap = document.getElementById('add-truck-cargo-rows');
    const rows = this.readCargoRowsFromDOM(wrap);
    const serialized = this.serializeCargoRows(rows);

    const payload = {
      sheet_name: document.getElementById('add-truck-sheet')?.value || 'Truck Endorsements',
      truck_number: (document.getElementById('add-truck-plate')?.value || '').trim().toUpperCase(),
      supplier: (document.getElementById('add-truck-supplier')?.value || '').trim(),
      endorsement_date: document.getElementById('add-truck-date')?.value || '',
      status: document.getElementById('add-truck-status')?.value || 'Not Arrived',
      total_quantity: parseInt(document.getElementById('add-truck-total-qty')?.value, 10) || serialized.total_quantity || 0,
      liquor_types: serialized.liquor_types,
      bifurcation: serialized.bifurcation,
      permit_number: (document.getElementById('add-truck-permit')?.value || '').trim(),
      pass_number: (document.getElementById('add-truck-pass')?.value || '').trim(),
      driver_phone: (document.getElementById('add-truck-phone')?.value || '').trim(),
      notes: (document.getElementById('add-truck-notes')?.value || '').trim()
    };

    if (!payload.truck_number || !payload.supplier) {
      AppUtils.showToast('Plate number and Supplier are required', 'warning');
      return;
    }

    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Saving to Sheet…';
    }
    try {
      const res = await AppAPI.createTruckEndorsement(payload);
      this.closeAddTruckModal();
      this.render();
      const plate = this.formatTruckPlate(payload.truck_number);
      AppUtils.showToast(`Added ${plate} (${payload.total_quantity} cs) to Yard`, 'success', {
        actionLabel: 'Inspect',
        duration: 5000,
        onAction: () => { if (res && res.created_id) this.openDrawerById(res.created_id); }
      });
    } catch (err) {
      AppUtils.showToast(`Could not add truck: ${err.message}`, 'danger');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Add Truck to Yard';
      }
    }
  },

  // =========================================================================
  // DELETE CONFIRMATION NATIVE <dialog>
  // =========================================================================
  openDeleteConfirmModal(truckId) {
    const truck = ((AppState.trucksData && AppState.trucksData.trucks) || []).find(t => t.id === truckId);
    const dlg = document.getElementById('truck-delete-dialog');
    const body = document.getElementById('truck-delete-dialog-body');
    if (!truck || !dlg || !body) return;

    this._pendingDeleteTruckId = truck.id;
    body.innerHTML = `
      <p style="font-size:0.86rem;line-height:1.5;margin:0 0 1rem 0;color:var(--text-secondary);">
        Permanently delete <strong style="color:var(--text-primary);">${AppUtils.escapeHtml(this.formatTruckPlate(truck.truck_number))}</strong>
        (${AppUtils.escapeHtml(truck.supplier)} · ${this.formatCasesClean(truck.total_quantity)} cs · ${AppUtils.escapeHtml(truck.endorsement_date)}) from <strong>${AppUtils.escapeHtml(truck.sheet_name)}</strong>?
      </p>
      <div style="display:flex;justify-content:flex-end;gap:0.6rem;">
        <button type="button" class="action-btn" autofocus onclick="WorkspaceTrucks.closeDeleteConfirmModal()">Cancel</button>
        <button type="button" id="confirm-delete-truck-btn" class="action-btn" style="background:var(--status-danger);color:#fff;border:none;font-weight:700;" onclick="WorkspaceTrucks.executeDeleteTruck()">Delete Row</button>
      </div>
    `;
    if (typeof dlg.showModal === 'function') {
      if (!dlg.open) dlg.showModal();
    } else {
      dlg.setAttribute('open', '');
    }
  },

  closeDeleteConfirmModal() {
    const dlg = document.getElementById('truck-delete-dialog');
    if (dlg && dlg.open) {
      if (typeof dlg.close === 'function') dlg.close();
      else dlg.removeAttribute('open');
    }
    this._pendingDeleteTruckId = null;
  },

  async executeDeleteTruck() {
    const tid = this._pendingDeleteTruckId;
    const truck = ((AppState.trucksData && AppState.trucksData.trucks) || []).find(t => t.id === tid);
    if (!truck) return;
    const btn = document.getElementById('confirm-delete-truck-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Deleting…'; }
    try {
      await AppAPI.deleteTruckEndorsement({
        id: truck.id,
        sheet_name: truck.sheet_name,
        truck_number: truck.truck_number,
        endorsement_date: truck.endorsement_date,
        supplier: truck.supplier,
        row_index: truck.row_index
      });
      this._selectedIds.delete(truck.id);
      this.closeDeleteConfirmModal();
      window.openDrawer(false);
      this.render();
      AppUtils.showToast(`Deleted ${this.formatTruckPlate(truck.truck_number)}`, 'success');
    } catch (err) {
      AppUtils.showToast(`Delete failed: ${err.message}`, 'danger');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Delete Row'; }
    }
  },

  // =========================================================================
  // MUTATIONS (ZERO-DELAY OPTIMISTIC ENGINE, ANTI-MISCLICK & SYNC COALESCING)
  // =========================================================================
  _reconcileServerSnapshot(serverData) {
    if (!serverData || !Array.isArray(serverData.trucks)) return;
    if (this._pendingMutations.size === 0) {
      AppState.trucksData = serverData;
      return;
    }
    // Preserve any newer in-flight local optimistic status mutations so rapid clicks NEVER snap back
    const mergedTrucks = serverData.trucks.map(t => {
      const pending = this._pendingMutations.get(t.id);
      if (pending) {
        return {
          ...t,
          status: pending.status,
          date_arrived: pending.date_arrived,
          date_completed: pending.date_completed
        };
      }
      return t;
    });
    AppState.trucksData = { ...serverData, trucks: mergedTrucks };
  },

  _captureScrollState() {
    const lanes = {};
    document.querySelectorAll('.yard-lane-body[data-drop-status]').forEach(el => {
      lanes[el.dataset.dropStatus] = el.scrollTop;
    });
    return { winY: window.scrollY, lanes };
  },

  _restoreScrollState(state) {
    if (!state) return;
    document.querySelectorAll('.yard-lane-body[data-drop-status]').forEach(el => {
      const saved = state.lanes[el.dataset.dropStatus];
      if (typeof saved === 'number' && saved > 0) {
        el.scrollTop = saved;
      }
    });
    if (Math.abs(window.scrollY - state.winY) > 2) {
      try {
        window.scrollTo({ top: state.winY, behavior: 'instant' });
      } catch (_) {
        window.scrollTo(0, state.winY);
      }
    }
  },

  _updateLiveCountsAndResults() {
    const scrollSnap = this._captureScrollState();
    const data = AppState.trucksData || { trucks: [] };
    const catTrucks = this.getCategoryFilteredTrucks(data.trucks || []);
    const todayIso = this.getTodayISTDateObj().iso;

    const unloading = catTrucks.filter(t => this.normalizeStatus(t.status) === 'Unloading');
    const atGate = catTrucks.filter(t => this.normalizeStatus(t.status) === 'Not Opened');
    const inTransit = catTrucks.filter(t => this.normalizeStatus(t.status) === 'Not Arrived');
    const incidents = catTrucks.filter(t => Boolean(t.is_incident || t.has_shortage));
    const completedToday = catTrucks.filter(t => this.normalizeStatus(t.status) === 'Completed' && this.sheetDateToIso(t.date_completed) === todayIso);
    const sumCs = (arr) => arr.reduce((s, t) => s + (t.total_quantity || 0), 0);

    // Update desktop pulse strip chips in-place (zero header rebuild)
    const setPulse = (stage, arr, showCs = true) => {
      const chip = document.querySelector(`.yard-pulse-strip .pulse-chip[data-stage="${stage}"]`);
      if (!chip) return;
      const strong = chip.querySelector('strong');
      if (strong) strong.textContent = String(arr.length);
      if (showCs) {
        const csEl = chip.querySelector('.pulse-cs');
        if (csEl) csEl.textContent = `(${this.formatCasesClean(sumCs(arr))} cs)`;
      }
      if (stage === 'INCIDENTS') chip.classList.toggle('has-alerts', arr.length > 0);
    };
    setPulse('UNLOADING', unloading);
    setPulse('NOT OPENED', atGate);
    setPulse('NOT ARRIVED', inTransit);
    setPulse('INCIDENTS', incidents, false);
    setPulse('COMPLETED_TODAY', completedToday);

    // Update mobile stage rail counts in-place (zero search input focus loss)
    const setMob = (stage, count) => {
      const btn = document.querySelector(`.mob-stage-rail .mob-stage-chip[data-stage="${stage}"] span`);
      if (btn) btn.textContent = String(count);
    };
    setMob('ALL_ACTIVE', unloading.length + atGate.length + inTransit.length);
    setMob('Unloading', unloading.length);
    setMob('Not Opened', atGate.length);
    setMob('Not Arrived', inTransit.length);
    setMob('ALERTS', incidents.length);
    setMob('Completed', completedToday.length);

    this.renderResults();
    this._restoreScrollState(scrollSnap);
  },

  _setSyncMetaBadge(stateText, isSyncing = false) {
    document.querySelectorAll('.yard-sync-meta').forEach(el => {
      el.textContent = stateText;
      el.classList.toggle('is-syncing', isSyncing);
    });
    const hdrBadge = document.getElementById('live-yard-header-badge');
    if (hdrBadge) {
      const span = hdrBadge.querySelector('span:last-child');
      if (span) span.textContent = isSyncing ? 'Syncing Sheets…' : 'Live Yard Mode';
    }
  },

  _scheduleSyncStatusPoll() {
    clearTimeout(this._syncStatusPollTimer);
    this._setSyncMetaBadge('Syncing to Sheets…', true);
    const check = async (attempt = 0) => {
      try {
        const res = await AppAPI.getTrucksSyncStatus();
        const st = res && res.sync_status;
        if (!st || (st.pending_writes === 0 && st.in_flight === 0)) {
          if (st && st.last_error) {
            this._setSyncMetaBadge('Sheet sync retry needed', false);
            AppUtils.showToast(`Background Sheets sync warning: ${st.last_error}`, 'warning');
          } else {
            const stamp = (AppState.trucksData && AppState.trucksData.last_updated) || 'Synced';
            this._setSyncMetaBadge(`Synced ✓ · ${stamp}`, false);
          }
          return;
        }
        if (attempt < 12) {
          this._syncStatusPollTimer = setTimeout(() => check(attempt + 1), 900);
        }
      } catch (_) {}
    };
    this._syncStatusPollTimer = setTimeout(() => check(0), 700);
  },

  async applyStatusUpdate(truck, newStatus, dateArrived = null, dateCompleted = null, isUndo = false, triggerEl = null) {
    const normalizedTarget = this.normalizeStatus(newStatus);
    const currentNorm = this.normalizeStatus(truck.status);

    // Ignore duplicate taps for same stage
    if (!isUndo && currentNorm === normalizedTarget && dateArrived === null && dateCompleted === null) {
      return;
    }

    const prevSnapshot = {
      status: truck.status,
      date_arrived: truck.date_arrived,
      date_completed: truck.date_completed
    };
    const todayStr = this.getTodayISTDateObj().display;

    const nextArrived = (normalizedTarget === 'Not Opened' || normalizedTarget === 'Unloading')
      ? (dateArrived !== null ? dateArrived : (truck.date_arrived || todayStr))
      : (normalizedTarget === 'Completed'
        ? (dateArrived !== null ? dateArrived : (truck.date_arrived || todayStr))
        : '');
    const nextCompleted = normalizedTarget === 'Completed'
      ? (dateCompleted !== null ? dateCompleted : (truck.date_completed || todayStr))
      : (dateCompleted !== null ? dateCompleted : '');

    // Register monotonic optimistic mutation BEFORE glide so rapid clicks never collide
    const seq = ++this._mutationSeq;
    this._pendingMutations.set(truck.id, {
      seq,
      status: normalizedTarget,
      date_arrived: nextArrived,
      date_completed: nextCompleted
    });

    // Immediate tactile glide-out animation on card CTA clicks (prevents double-click mis-taps!)
    if (triggerEl && !isUndo) {
      this._lastQuickStageAt = Date.now();
      triggerEl.disabled = true;
      triggerEl.classList.add('is-confirmed');
      triggerEl.textContent = `✓ ${this.statusDisplayLabel(normalizedTarget)}`;
      const cardEl = triggerEl.closest('.yard-kanban-card, .mob-yard-card');
      if (cardEl) {
        cardEl.classList.add('card-gliding-out');
        await new Promise(r => setTimeout(r, 150));
      }
    }

    // Commit optimistic state immediately & trigger smooth landing highlight
    truck.status = normalizedTarget;
    truck.date_arrived = nextArrived;
    truck.date_completed = nextCompleted;

    this._justLandedIds.add(truck.id);
    setTimeout(() => this._justLandedIds.delete(truck.id), 480);

    // Fast in-place board/count update preserving exact scroll position
    this._updateLiveCountsAndResults();

    const plateLabel = this.formatTruckPlate(truck.truck_number);
    if (!isUndo) {
      AppUtils.showToast(`${plateLabel} → ${this.statusDisplayLabel(normalizedTarget)}`, 'success', {
        actionLabel: 'Undo',
        duration: 5000,
        onAction: () => {
          const live = ((AppState.trucksData && AppState.trucksData.trucks) || []).find(x => x.id === truck.id) || truck;
          this.applyStatusUpdate(live, prevSnapshot.status, prevSnapshot.date_arrived || '', prevSnapshot.date_completed || '', true, null);
        }
      });
    } else {
      AppUtils.showToast(`Reverted ${plateLabel} → ${this.statusDisplayLabel(normalizedTarget)}`, 'info');
    }

    // Fast (<15ms) backend persist + coalesced background Google Sheets sync
    try {
      await AppAPI.updateTruckStatus(
        truck.sheet_name,
        truck.truck_number,
        truck.endorsement_date,
        normalizedTarget,
        dateArrived,
        dateCompleted,
        null,
        truck.row_index,
        truck.supplier,
        null,
        null,
        truck.id
      );

      const curPending = this._pendingMutations.get(truck.id);
      if (curPending && curPending.seq === seq) {
        this._pendingMutations.delete(truck.id);
      }
      this._scheduleSyncStatusPoll();
    } catch (err) {
      const curPending = this._pendingMutations.get(truck.id);
      if (curPending && curPending.seq === seq) {
        this._pendingMutations.delete(truck.id);
        const liveTruck = ((AppState.trucksData && AppState.trucksData.trucks) || []).find(x => x.id === truck.id) || truck;
        Object.assign(liveTruck, prevSnapshot);
        this._updateLiveCountsAndResults();
      }
      AppUtils.showToast(`Failed to save ${plateLabel}: ${err.message}`, 'danger');
    }
  },

  async executeBatchAction(newStatus = null, bay = null) {
    const ids = Array.from(this._selectedIds);
    if (!ids.length) return;
    const allTrucks = (AppState.trucksData && AppState.trucksData.trucks) || [];
    const items = allTrucks.filter(t => ids.includes(t.id)).map(t => ({
      id: t.id,
      sheet_name: t.sheet_name,
      truck_number: t.truck_number,
      endorsement_date: t.endorsement_date,
      supplier: t.supplier,
      row_index: t.row_index
    }));
    if (!items.length) return;

    AppUtils.showToast(`Updating ${items.length} trucks…`, 'info');
    try {
      const res = await AppAPI.batchUpdateTruckStatus(items, newStatus, bay);
      this._selectedIds.clear();
      this.render();
      const actionDesc = newStatus ? this.statusDisplayLabel(newStatus) : (bay || 'Cleared Bay');
      AppUtils.showToast(`Updated ${res.updated_count} trucks → ${actionDesc}`, 'success');
    } catch (err) {
      AppUtils.showToast(`Batch update failed: ${err.message}`, 'danger');
    }
  },

  async saveOpsMetaQuick(truck, patch, toastMsg = 'Saved yard ops') {
    try {
      await AppAPI.saveTruckOpsMeta({
        truck_id: truck.id,
        sheet_name: truck.sheet_name,
        truck_number: truck.truck_number,
        endorsement_date: truck.endorsement_date,
        supplier: truck.supplier,
        row_index: truck.row_index,
        ...patch
      });
      this.render();
      AppUtils.showToast(toastMsg, 'success');
    } catch (err) {
      AppUtils.showToast(`Save failed: ${err.message}`, 'danger');
    }
  },

  // =========================================================================
  // DRAWER ACTION ROUTER (KEEP DRAWER OPEN ON ALL IN-PLACE EDITS!)
  // =========================================================================
  async handleDrawerAction(action, target) {
    const truckId = target.dataset.truckId || this._drawerCurrentId;
    const allTrucks = (AppState.trucksData && AppState.trucksData.trucks) || [];
    const truck = allTrucks.find(t => t.id === truckId);

    if (action === 'truck-drawer-prev') {
      this.stepDrawerTruck(-1);
    } else if (action === 'truck-drawer-next') {
      this.stepDrawerTruck(1);
    } else if (action === 'copy-truck-plate') {
      AppUtils.copyToClipboard(target.dataset.val || '', 'Copied Truck Plate');
    } else if (action === 'copy-truck-doc') {
      AppUtils.copyToClipboard(target.dataset.val || '', `Copied ${target.dataset.label || 'Number'}`);
    } else if (action === 'copy-truck-details' && truck) {
      this.copyTruckDetails(truck.id);
    } else if (action === 'truck-confirm-delete' && truck) {
      this.openDeleteConfirmModal(truck.id);
    } else if (action === 'truck-drawer-status' && truck) {
      const nextSt = target.dataset.status;
      if (nextSt) await this.applyStatusUpdate(truck, nextSt);
    } else if (action === 'truck-quick-date') {
      const fld = target.dataset.field;
      const offset = parseInt(target.dataset.offset || '0', 10);
      const iso = this.getOffsetISTIso(offset);
      const inp = document.getElementById(fld === 'comp' ? 'cockpit-date-comp' : 'cockpit-date-arr');
      if (inp) inp.value = iso;
    } else if (action === 'truck-save-dates' && truck) {
      const endVal = document.getElementById('cockpit-date-end')?.value || '';
      const arrVal = document.getElementById('cockpit-date-arr')?.value || '';
      const compVal = document.getElementById('cockpit-date-comp')?.value || '';
      AppUtils.showToast('Saving dates to Sheet…', 'info');
      try {
        const res = await AppAPI.editTruckEndorsement({
          sheet_name: truck.sheet_name,
          orig_truck_number: truck.truck_number,
          orig_endorsement_date: truck.endorsement_date,
          orig_supplier: truck.supplier,
          row_index: truck.row_index,
          orig_truck_id: truck.id,
          updates: {
            endorsement_date: endVal || truck.endorsement_date,
            date_arrived: arrVal,
            date_completed: compVal
          }
        });
        if (res && res.truck_id) this._drawerCurrentId = res.truck_id;
        this.render();
        AppUtils.showToast('Dates saved to Google Sheet', 'success');
      } catch (err) {
        AppUtils.showToast(`Failed to save dates: ${err.message}`, 'danger');
      }
    } else if (action === 'truck-save-docs' && truck) {
      const pmt = (document.getElementById('cockpit-permit-input')?.value || '').trim();
      const pass = (document.getElementById('cockpit-pass-input')?.value || '').trim();
      AppUtils.showToast('Saving Permit & Pass…', 'info');
      try {
        await AppAPI.editTruckEndorsement({
          sheet_name: truck.sheet_name,
          orig_truck_number: truck.truck_number,
          orig_endorsement_date: truck.endorsement_date,
          orig_supplier: truck.supplier,
          row_index: truck.row_index,
          orig_truck_id: truck.id,
          updates: { permit_number: pmt, pass_number: pass }
        });
        this.render();
        AppUtils.showToast('Permit & Pass saved to Sheet', 'success');
      } catch (err) {
        AppUtils.showToast(`Save failed: ${err.message}`, 'danger');
      }
    } else if (action === 'truck-note-preset') {
      const preset = target.dataset.preset || '';
      const ta = document.getElementById('cockpit-notes-textarea');
      const chk = document.getElementById('cockpit-incident-checkbox');
      if (ta) {
        if (!ta.value.trim()) ta.value = preset;
        else if (!ta.value.includes(preset)) ta.value = `${ta.value.trim()}; ${preset}`;
        ta.focus();
      }
      if (chk) chk.checked = true;
    } else if (action === 'truck-save-ops-meta' && truck) {
      const phone = (document.getElementById('cockpit-phone-input')?.value || '').trim();
      const rcvRaw = document.getElementById('cockpit-received-input')?.value;
      const brkRaw = document.getElementById('cockpit-breakage-input')?.value;
      const notes = (document.getElementById('cockpit-notes-textarea')?.value || '').trim();
      const isInc = Boolean(document.getElementById('cockpit-incident-checkbox')?.checked);
      const syncSheet = Boolean(document.getElementById('cockpit-sync-note-sheet')?.checked);
      await this.saveOpsMetaQuick(truck, {
        driver_phone: phone,
        received_cases: rcvRaw === '' ? null : parseInt(rcvRaw, 10),
        breakage_cases: brkRaw === '' ? null : parseInt(brkRaw, 10),
        yard_notes: notes,
        is_incident: isInc,
        incident_note: isInc ? (notes || 'Alert flagged') : '',
        sync_note_to_sheet: syncSheet
      }, syncSheet ? 'Saved yard ops & mirrored to Sheet' : 'Saved yard ops');
    } else if (action === 'truck-tools-supplier') {
      AppState.truckSupplierFilter = target.dataset.supplier || '';
      window.openDrawer(false);
      this.render();
    } else if (action === 'truck-tools-bulletin') {
      window.openDrawer(false);
      this.copyFleetSummary();
    } else if (action === 'truck-tools-csv') {
      window.openDrawer(false);
      this.exportFleetCSV();
    } else if (action === 'truck-tools-sync') {
      window.openDrawer(false);
      this.refreshFleet();
    } else if (action === 'truck-toggle-full-edit' && truck) {
      this._drawerEditMode = !this._drawerEditMode;
      this._renderDrawerBody(truck);
    } else if (action === 'truck-edit-add-cargo-row') {
      const wrap = document.getElementById('truck-edit-cargo-rows');
      this._cargoRowsEdit = this.readCargoRowsFromDOM(wrap);
      this._cargoRowsEdit.push({ brand: '', full: 0, half: 0, quarter: 0, can: 0, bottle: 0, cs: 0, ca: 0 });
      wrap.innerHTML = this.renderCargoBuilderRows(this._cargoRowsEdit, 'edit');
    } else if (action === 'truck-edit-remove-cargo-row') {
      const idx = parseInt(target.dataset.rowIdx, 10);
      const wrap = document.getElementById('truck-edit-cargo-rows');
      this._cargoRowsEdit = this.readCargoRowsFromDOM(wrap);
      this._cargoRowsEdit.splice(idx, 1);
      wrap.innerHTML = this.renderCargoBuilderRows(this._cargoRowsEdit, 'edit');
    } else if (action === 'truck-save-full-edit' && truck) {
      const wrap = document.getElementById('truck-edit-cargo-rows');
      const rows = this.readCargoRowsFromDOM(wrap);
      const serialized = this.serializeCargoRows(rows);
      const qtyInput = parseInt(document.getElementById('edit-truck-qty')?.value, 10);
      const finalQty = serialized.total_quantity > 0 ? serialized.total_quantity : (isNaN(qtyInput) ? truck.total_quantity : qtyInput);

      const updates = {
        sheet_name: document.getElementById('edit-truck-bond')?.value || truck.sheet_name,
        truck_number: (document.getElementById('edit-truck-plate')?.value || truck.truck_number).trim().toUpperCase(),
        supplier: (document.getElementById('edit-truck-supplier')?.value || truck.supplier).trim(),
        total_quantity: finalQty,
        liquor_types: serialized.liquor_types || truck.liquor_types,
        bifurcation: serialized.bifurcation
      };
      AppUtils.showToast('Updating endorsement in Google Sheets…', 'info');
      try {
        const res = await AppAPI.editTruckEndorsement({
          sheet_name: truck.sheet_name,
          orig_truck_number: truck.truck_number,
          orig_endorsement_date: truck.endorsement_date,
          orig_supplier: truck.supplier,
          row_index: truck.row_index,
          orig_truck_id: truck.id,
          updates
        });
        this._drawerEditMode = false;
        if (res && res.truck_id) this._drawerCurrentId = res.truck_id;
        this.render();
        AppUtils.showToast('Endorsement updated in Google Sheets', 'success');
      } catch (err) {
        AppUtils.showToast(`Update failed: ${err.message}`, 'danger');
      }
    }
  },

  handleDrawerChange(target) {
    if (!target) return;
    if (target.closest && target.closest('#truck-edit-cargo-rows')) {
      const wrap = document.getElementById('truck-edit-cargo-rows');
      const { total_quantity } = this.serializeCargoRows(this.readCargoRowsFromDOM(wrap));
      const qtyEl = document.getElementById('edit-truck-qty');
      if (qtyEl && total_quantity > 0) qtyEl.value = total_quantity;
    }
  },

  // =========================================================================
  // DELEGATED EVENT LISTENERS
  // =========================================================================
  attachDelegatedListeners(container) {
    if (container._trucksDelegatedV2) return;
    container._trucksDelegatedV2 = true;

    container.addEventListener('click', (e) => {
      const target = e.target.closest('[data-action]');
      if (!target) return;
      const action = target.dataset.action;

      if (action === 'set-view-mode') {
        AppState.truckViewMode = target.dataset.view || 'board';
        this._selectedIds.clear();
        this._displayLimit = 60;
        this.render();
      } else if (action === 'open-add-truck') {
        this.openAddTruckModal();
      } else if (action === 'open-mobile-tools') {
        this.openMobileToolsSheet();
      } else if (action === 'clear-supplier-filter') {
        AppState.truckSupplierFilter = '';
        this.render();
      } else if (action === 'copy-fleet-bulletin') {
        this.copyFleetSummary();
      } else if (action === 'export-fleet-csv') {
        this.exportFleetCSV();
      } else if (action === 'refresh-fleet') {
        this.refreshFleet();
      } else if (action === 'clear-truck-search') {
        this.clearSearch();
      } else if (action === 'pulse-jump') {
        const stage = target.dataset.stage;
        if (stage === 'COMPLETED_TODAY') {
          AppState.truckViewMode = 'history';
          AppState.truckHistoryPeriod = 'today';
        } else {
          AppState.truckViewMode = 'ledger';
          AppState.truckStatusTab = stage;
        }
        this._selectedIds.clear();
        this.render();
      } else if (action === 'set-status-tab') {
        AppState.truckStatusTab = target.dataset.status || 'ACTIVE';
        this._displayLimit = 60;
        this._selectedIds.clear();
        this.renderResults();
      } else if (action === 'set-history-period') {
        AppState.truckHistoryPeriod = target.dataset.period || 'month';
        this._displayLimit = 60;
        this._selectedIds.clear();
        this.renderResults();
      } else if (action === 'set-stock-period') {
        AppState.truckStockPeriod = target.dataset.period || 'pipeline';
        this.renderResults();
      } else if (action === 'set-mob-board-stage') {
        this._activeMobileStage = target.dataset.stage || 'ALL_ACTIVE';
        this.render();
      } else if (action === 'toggle-incidents-strip') {
        this._incidentsExpanded = !this._incidentsExpanded;
        this.renderResults();
      } else if (action === 'toggle-completed-matches') {
        this._completedMatchesExpanded = !this._completedMatchesExpanded;
        this.renderResults();
      } else if (action === 'inspect-truck') {
        const tid = target.dataset.truckId;
        if (tid) this.openDrawerById(tid, true);
      } else if (action === 'quick-stage') {
        e.stopPropagation();
        // Anti-misclick spatial guard (260ms cooldown prevents double-tap from hitting next card sliding up)
        if ((Date.now() - this._lastQuickStageAt) < 260) return;
        const tid = target.dataset.truckId;
        const st = target.dataset.status;
        const truck = ((AppState.trucksData && AppState.trucksData.trucks) || []).find(t => t.id === tid);
        if (truck && st) this.applyStatusUpdate(truck, st, null, null, false, target);
      } else if (action === 'sort-trucks') {
        const col = target.dataset.col;
        if (this._sortCol === col) {
          this._sortDir = this._sortDir === 'asc' ? 'desc' : 'asc';
        } else {
          this._sortCol = col;
          this._sortDir = (col === 'cases' || col === 'endorsed' || col === 'completed') ? 'desc' : 'asc';
        }
        this.renderResults();
      } else if (action === 'show-more-trucks') {
        this._displayLimit += 60;
        this.renderResults();
      } else if (action === 'show-all-trucks') {
        this._displayLimit = 10000;
        this.renderResults();
      } else if (action === 'batch-status') {
        this.executeBatchAction(target.dataset.status, null);
      } else if (action === 'batch-copy') {
        this.copySelectedSummary();
      } else if (action === 'batch-clear') {
        this._selectedIds.clear();
        this.renderResults();
      } else if (action === 'stock-filter-brand') {
        AppState.truckSearchQuery = target.dataset.brand || '';
        AppState.truckViewMode = AppState.truckStockPeriod === 'pipeline' ? 'board' : 'history';
        if (AppState.truckStockPeriod !== 'pipeline') AppState.truckHistoryPeriod = AppState.truckStockPeriod;
        this.render();
      } else if (action === 'stock-filter-supplier') {
        AppState.truckSupplierFilter = target.dataset.supplier || '';
        AppState.truckViewMode = AppState.truckStockPeriod === 'pipeline' ? 'board' : 'history';
        if (AppState.truckStockPeriod !== 'pipeline') AppState.truckHistoryPeriod = AppState.truckStockPeriod;
        this.render();
      }
    });

    container.addEventListener('change', (e) => {
      const target = e.target;
      const action = target.dataset.action;
      if (action === 'supplier-filter') {
        AppState.truckSupplierFilter = target.value || '';
        this._displayLimit = 60;
        this.renderResults();
      } else if (action === 'truck-status-select') {
        const tid = target.dataset.truckId;
        const truck = ((AppState.trucksData && AppState.trucksData.trucks) || []).find(t => t.id === tid);
        if (truck && target.value) this.applyStatusUpdate(truck, target.value);
      } else if (action === 'toggle-select-row') {
        const tid = target.dataset.truckId;
        if (target.checked) this._selectedIds.add(tid);
        else this._selectedIds.delete(tid);
        this.renderResults();
      } else if (action === 'toggle-select-all') {
        const checks = container.querySelectorAll('.yard-row-check[data-action="toggle-select-row"]');
        checks.forEach(c => {
          if (target.checked) this._selectedIds.add(c.dataset.truckId);
          else this._selectedIds.delete(c.dataset.truckId);
        });
        this.renderResults();
      } else if (action === 'batch-bay') {
        if (!target.value) return;
        const bayVal = target.value === '__CLEAR__' ? '' : target.value;
        target.value = '';
        this.executeBatchAction(null, bayVal);
      } else if (action === 'ledger-history-period') {
        AppState.truckHistoryPeriod = target.value || 'month';
        this.renderResults();
      } else if (action === 'history-range-change') {
        AppState.truckCustomStart = document.getElementById('truck-history-start')?.value || null;
        AppState.truckCustomEnd = document.getElementById('truck-history-end')?.value || null;
        this.renderResults();
      } else if (action === 'stock-range-change') {
        AppState.truckCustomStart = document.getElementById('truck-stock-start')?.value || null;
        AppState.truckCustomEnd = document.getElementById('truck-stock-end')?.value || null;
        this.renderResults();
      }
    });

    container.addEventListener('input', (e) => {
      if (e.target && (e.target.id === 'trucks-search-input' || e.target.id === 'trucks-mobile-search-input')) {
        const val = e.target.value;
        AppState.truckSearchQuery = val;
        ['trucks-search-input', 'trucks-mobile-search-input'].forEach(id => {
          const el = document.getElementById(id);
          if (el) {
            if (el !== e.target) el.value = val;
            el.closest('.search-box-wrap')?.classList.toggle('has-value', Boolean(val));
          }
        });
        clearTimeout(this._debounceTimer);
        this._debounceTimer = setTimeout(() => this.renderResults(), 100);
      }
    });
  },

  openMobileToolsSheet() {
    const data = AppState.trucksData || { trucks: [] };
    const catTrucks = this.getCategoryFilteredTrucks(data.trucks || []);
    const { counts, sorted } = this.getAllSuppliers(catTrucks);

    AppState.drawerItem = null;
    AppState.drawerType = 'truck-tools';

    const titleEl = document.getElementById('drawer-title');
    const subEl = document.getElementById('drawer-subtitle');
    const bodyEl = document.getElementById('drawer-body');
    if (!bodyEl) return;

    if (titleEl) titleEl.textContent = 'Yard Filters & Tools';
    if (subEl) subEl.textContent = `Last synced: ${data.last_updated || 'Live'}`;

    bodyEl.innerHTML = `
      <div class="drawer-section">
        <div class="drawer-section-title">Quick Actions</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
          <button type="button" class="action-btn" data-action="truck-tools-bulletin" style="justify-content:center;min-height:44px;font-weight:600;">WhatsApp Bulletin</button>
          <button type="button" class="action-btn" data-action="truck-tools-csv" style="justify-content:center;min-height:44px;font-weight:600;">Export CSV</button>
          <button type="button" class="action-btn" data-action="truck-tools-sync" style="grid-column:1 / -1;justify-content:center;min-height:44px;background:var(--accent-amber);color:#090B10;font-weight:700;border:none;">Sync Google Sheets Now</button>
        </div>
      </div>

      <div class="drawer-divider"></div>

      <div class="drawer-section">
        <div class="drawer-section-title">Filter by Supplier (${sorted.length})</div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;max-height:42vh;overflow-y:auto;padding-bottom:8px;">
          <button type="button" class="cockpit-chip ${!AppState.truckSupplierFilter ? 'active' : ''}" data-action="truck-tools-supplier" data-supplier="" style="min-height:36px;">All Suppliers</button>
          ${sorted.map(s => `
            <button type="button" class="cockpit-chip ${AppState.truckSupplierFilter === s ? 'active' : ''}" data-action="truck-tools-supplier" data-supplier="${AppUtils.escapeHtml(s)}" style="min-height:36px;">
              ${AppUtils.escapeHtml(s)} (${counts[s]})
            </button>
          `).join('')}
        </div>
      </div>
    `;
    window.openDrawer(true);
  },

  toggleBoardLedger() {
    AppState.truckViewMode = AppState.truckViewMode === 'ledger' ? 'board' : 'ledger';
    this.render();
  },

  clearSearch() {
    AppState.truckSearchQuery = '';
    ['trucks-search-input', 'trucks-mobile-search-input'].forEach(id => {
      const inp = document.getElementById(id);
      if (inp) {
        inp.value = '';
        inp.closest('.search-box-wrap')?.classList.remove('has-value');
      }
    });
    const activeInp = document.getElementById(window.innerWidth <= 768 ? 'trucks-mobile-search-input' : 'trucks-search-input');
    if (activeInp) activeInp.focus();
    this.renderResults();
  },

  async refreshFleet() {
    AppUtils.showToast('Syncing live yard from Google Sheets…', 'info');
    try {
      await AppAPI.fetchTruckEndorsements(true);
      AppUtils.showToast('Yard fleet synchronized', 'success');
      this.render();
    } catch (err) {
      AppUtils.showToast(`Sync failed: ${err.message}`, 'danger');
    }
  },

  // =========================================================================
  // SHARING & EXPORTS
  // =========================================================================
  copySelectedSummary() {
    const ids = Array.from(this._selectedIds);
    const list = ((AppState.trucksData && AppState.trucksData.trucks) || []).filter(t => ids.includes(t.id));
    if (!list.length) return;
    let text = `🚛 *SELECTED TRUCKS SUMMARY (${list.length} trucks, ${this.formatCasesClean(list.reduce((s, t) => s + (t.total_quantity || 0), 0))} cs)*\n`;
    list.forEach(t => {
      text += `• *${this.formatTruckPlate(t.truck_number)}* | ${t.supplier} | ${this.formatCasesClean(t.total_quantity)} cs | ${this.statusDisplayLabel(t.status)}${t.bay ? ` (${t.bay})` : ''}\n`;
    });
    AppUtils.copyToClipboard(text, `Copied ${list.length} trucks summary`);
  },

  copyTruckDetails(truckId) {
    const truck = ((AppState.trucksData && AppState.trucksData.trucks) || []).find(t => t.id === truckId);
    if (!truck) return;
    let text = `🚛 *TRUCK RECEIVING SLIP*\n`;
    text += `*Truck:* ${this.formatTruckPlate(truck.truck_number)}\n`;
    text += `*Supplier:* ${truck.supplier}\n`;
    text += `*Stage:* ${this.statusDisplayLabel(truck.status)}${truck.bay ? ` (${truck.bay})` : ''}\n`;
    text += `*Endorsed:* ${truck.endorsement_date}\n`;
    if (truck.date_arrived) text += `*Arrived:* ${truck.date_arrived}\n`;
    if (truck.date_completed) text += `*Completed:* ${truck.date_completed}\n`;
    if (truck.permit_number) text += `*Permit #:* ${truck.permit_number}\n`;
    if (truck.pass_number) text += `*Pass #:* ${truck.pass_number}\n`;
    if (truck.driver_phone) text += `*Driver:* ${truck.driver_phone}\n`;
    text += `*Cases:* ${this.formatCasesClean(truck.total_quantity)} cs\n`;
    if (truck.received_cases !== null && truck.received_cases !== undefined) text += `*Received:* ${truck.received_cases} cs\n`;
    if (truck.breakage_cases) text += `*Shortage/Breakage:* ${truck.breakage_cases} cs\n`;
    if (truck.bifurcation) text += `*Cargo:* ${truck.bifurcation}\n`;
    if (truck.yard_notes || truck.incident_note) text += `*Notes:* ${truck.incident_note || truck.yard_notes}\n`;
    text += `\n_PermTrack Enterprise Yard Terminal_`;
    AppUtils.copyToClipboard(text, 'WhatsApp truck slip copied');
  },

  copyFleetSummary() {
    const catTrucks = this.getCategoryFilteredTrucks((AppState.trucksData && AppState.trucksData.trucks) || []);
    const todayStr = this.getTodayISTDateObj().display;
    const unloading = catTrucks.filter(t => this.normalizeStatus(t.status) === 'Unloading');
    const atGate = catTrucks.filter(t => this.normalizeStatus(t.status) === 'Not Opened');
    const inTransit = catTrucks.filter(t => this.normalizeStatus(t.status) === 'Not Arrived');
    const alerts = catTrucks.filter(t => Boolean(t.is_incident || t.has_shortage));

    let text = `📋 *BORGOHAIN ENTERPRISES — LIVE YARD BULLETIN*\n📅 ${todayStr}\n\n`;
    text += `🚚 *UNLOADING (${unloading.length} · ${this.formatCasesClean(unloading.reduce((s, t) => s + (t.total_quantity || 0), 0))} cs):*\n`;
    if (!unloading.length) text += `  • None\n`;
    else unloading.forEach(t => { text += `  • *${this.formatTruckPlate(t.truck_number)}*${t.bay ? ` [${t.bay}]` : ''} | ${t.supplier} | ${this.formatCasesClean(t.total_quantity)} cs\n`; });

    text += `\n🛑 *AT GATE (${atGate.length} · ${this.formatCasesClean(atGate.reduce((s, t) => s + (t.total_quantity || 0), 0))} cs):*\n`;
    if (!atGate.length) text += `  • Gate clear\n`;
    else atGate.forEach(t => { text += `  • *${this.formatTruckPlate(t.truck_number)}* | ${t.supplier} | ${this.formatCasesClean(t.total_quantity)} cs | Arr ${t.date_arrived || '—'}\n`; });

    text += `\n⏳ *IN TRANSIT (${inTransit.length} · ${this.formatCasesClean(inTransit.reduce((s, t) => s + (t.total_quantity || 0), 0))} cs)*\n`;
    inTransit.slice(0, 15).forEach(t => { text += `  • *${this.formatTruckPlate(t.truck_number)}* | ${t.supplier} | ${this.formatCasesClean(t.total_quantity)} cs\n`; });

    if (alerts.length) {
      text += `\n⚠️ *ALERTS / SHORTAGES (${alerts.length}):*\n`;
      alerts.forEach(t => { text += `  • *${this.formatTruckPlate(t.truck_number)}* | ${t.incident_note || t.yard_notes || 'Shortage logged'}\n`; });
    }
    AppUtils.copyToClipboard(text, 'WhatsApp Yard Bulletin copied');
  },

  exportFleetCSV() {
    const catTrucks = this.getCategoryFilteredTrucks((AppState.trucksData && AppState.trucksData.trucks) || []);
    const mode = AppState.truckViewMode || 'board';
    let list = [];
    if (mode === 'history') {
      list = this.getFilteredTrucks(catTrucks, 'COMPLETED', AppState.truckHistoryPeriod || 'month');
    } else if (mode === 'ledger') {
      list = this.getFilteredTrucks(catTrucks, AppState.truckStatusTab || 'ACTIVE', AppState.truckStatusTab === 'COMPLETED' ? (AppState.truckHistoryPeriod || 'month') : null);
    } else {
      list = this.getFilteredTrucks(catTrucks, 'ACTIVE');
    }

    if (!list.length) {
      AppUtils.showToast('No trucks in current view to export', 'info');
      return;
    }

    const headers = ['Endorsement Date', 'Truck Number', 'Bay', 'Permit Number', 'Pass Number', 'Supplier', 'Bond', 'Category', 'Cases', 'Received', 'Shortage/Breakage', 'Driver Phone', 'Date Arrived', 'Date Completed', 'Status', 'Notes/Alert', 'Bifurcation', 'Sheet'];
    const rows = [headers.join(',')];
    list.forEach(t => {
      rows.push([
        JSON.stringify(t.endorsement_date || ''),
        JSON.stringify(t.truck_number || ''),
        JSON.stringify(t.bay || ''),
        JSON.stringify(t.permit_number || ''),
        JSON.stringify(t.pass_number || ''),
        JSON.stringify(t.supplier || ''),
        JSON.stringify(t.bond_type || ''),
        JSON.stringify(t.category || ''),
        t.total_quantity || 0,
        t.received_cases !== null && t.received_cases !== undefined ? t.received_cases : '',
        t.breakage_cases !== null && t.breakage_cases !== undefined ? t.breakage_cases : '',
        JSON.stringify(t.driver_phone || ''),
        JSON.stringify(t.date_arrived || ''),
        JSON.stringify(t.date_completed || ''),
        JSON.stringify(t.status || ''),
        JSON.stringify(t.incident_note || t.yard_notes || ''),
        JSON.stringify(t.bifurcation || ''),
        JSON.stringify(t.sheet_name || '')
      ].join(','));
    });

    const blob = new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `permtrack_yard_${this.getTodayISTDateObj().iso}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    AppUtils.showToast(`Exported ${list.length} trucks to CSV`, 'success');
  }
};

window.WorkspaceTrucks = WorkspaceTrucks;
