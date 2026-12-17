/**
 * PermTrack Enterprise — API Communication Layer
 */
const AppAPI = {
  _movementCache: new Map(),
  _movementCacheTTL: 90000,
  _movementCacheMax: 10,
  _permitsInFlight: null,
  _permitsInFlightKey: null,
  _trucksPrefetchStarted: false,
  _warmSnapshotKey: 'permtrack_warm_snapshot_v1',
  _warmSnapshotTTL: 4 * 60 * 60 * 1000,

  invalidateMovementCache() {
    this._movementCache.clear();
    this._permitsInFlight = null;
    this._permitsInFlightKey = null;
  },

  clearWarmSnapshot() {
    try {
      sessionStorage.removeItem(this._warmSnapshotKey);
    } catch (_) {}
  },

  saveWarmSnapshot(data, mode, anchorDate, customStartDate, customEndDate) {
    if (!data || !data.horizon) return;
    try {
      const liteData = { ...data, permits: [], permits_omitted: true };
      const payload = {
        ts: Date.now(),
        mode: mode || 'day',
        anchorDate: anchorDate || null,
        customStartDate: customStartDate || null,
        customEndDate: customEndDate || null,
        user: AppState.user || null,
        data: liteData
      };
      const serialized = JSON.stringify(payload);
      // Guard sessionStorage quota (keep snapshot well under 1.2 MB)
      if (serialized.length <= 1200000) {
        sessionStorage.setItem(this._warmSnapshotKey, serialized);
      }
    } catch (_) {}
  },

  loadWarmSnapshot(mode, anchorDate, customStartDate, customEndDate) {
    try {
      const raw = sessionStorage.getItem(this._warmSnapshotKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.data || !parsed.ts) return null;
      if ((Date.now() - parsed.ts) > this._warmSnapshotTTL) {
        this.clearWarmSnapshot();
        return null;
      }
      if ((parsed.mode || 'day') !== (mode || 'day')) return null;
      if ((parsed.anchorDate || null) !== (anchorDate || null)) return null;
      if (mode === 'range' && (parsed.customStartDate !== customStartDate || parsed.customEndDate !== customEndDate)) {
        return null;
      }
      return parsed;
    } catch (_) {
      return null;
    }
  },

  async fetchWithAuth(url, options = {}) {
    const defaultHeaders = {
      'Accept': 'application/json',
      'Content-Type': 'application/json'
    };
    const reqOptions = {
      ...options,
      headers: { ...defaultHeaders, ...(options.headers || {}) },
      credentials: 'include'
    };
    const method = (reqOptions.method || 'GET').toUpperCase();
    const maxRetries = (method === 'GET' && !options._noRetry) ? 2 : 0;
    const retryDelays = [900, 1800];

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const response = await fetch(url, reqOptions);
        if (response.status === 401) {
          this.clearWarmSnapshot();
          AppState.isAuthenticated = false;
          AppState.user = null;
          if (typeof window.renderAuthOverlay === 'function') {
            window.renderAuthOverlay(true);
          }
          const authErr = new Error('Authentication required');
          authErr.status = 401;
          throw authErr;
        }
        if ((response.status === 502 || response.status === 503 || response.status === 504) && attempt < maxRetries) {
          await new Promise(r => setTimeout(r, retryDelays[attempt]));
          if (reqOptions.signal && reqOptions.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }
          continue;
        }
        return response;
      } catch (err) {
        if (err && (err.name === 'AbortError' || err.status === 401)) {
          throw err;
        }
        if (attempt < maxRetries) {
          await new Promise(r => setTimeout(r, retryDelays[attempt]));
          if (reqOptions.signal && reqOptions.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }
          continue;
        }
        console.error(`API Request failed: ${url}`, err);
        throw err;
      }
    }
  },

  async checkAuthStatus() {
    try {
      const resp = await this.fetchWithAuth('/api/auth/status');
      if (resp.ok) {
        const data = await resp.json();
        AppState.isAuthenticated = Boolean(data.authenticated);
        AppState.user = data.user || null;
        if (!AppState.isAuthenticated) {
          this.clearWarmSnapshot();
        }
        return data;
      }
      if (resp.status === 401 || resp.status === 403) {
        this.clearWarmSnapshot();
        AppState.isAuthenticated = false;
        return { authenticated: false };
      }
      return { authenticated: null, transientError: true, status: resp.status };
    } catch (e) {
      if (e && e.status === 401) {
        return { authenticated: false };
      }
      return { authenticated: null, transientError: true, error: e ? e.message : 'Network error' };
    }
  },

  async login(username, password) {
    const resp = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ username, password })
    });
    const data = await resp.json();
    if (!resp.ok) {
      throw new Error(data.error || 'Login failed');
    }
    AppState.isAuthenticated = true;
    AppState.user = data.user;
    return data;
  },

  async logout() {
    try {
      await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' });
    } finally {
      this.invalidateMovementCache();
      this.clearWarmSnapshot();
      this._trucksPrefetchStarted = false;
      AppState.isAuthenticated = false;
      AppState.user = null;
      AppState.trucksData = null;
      AppState.costCatalogData = null;
      if (typeof window.renderAuthOverlay === 'function') {
        window.renderAuthOverlay(true);
      }
    }
  },

  async fetchMovementAnalytics(mode = 'day', date = null, startDate = null, endDate = null, signal = null, forceRefresh = false) {
    const cacheKey = `${mode}|${date || ''}|${startDate || ''}|${endDate || ''}`;
    if (forceRefresh) {
      this.invalidateMovementCache();
    } else {
      const cached = this._movementCache.get(cacheKey);
      if (cached && (Date.now() - cached.ts) < this._movementCacheTTL) {
        // Refresh LRU order
        this._movementCache.delete(cacheKey);
        this._movementCache.set(cacheKey, cached);
        AppState.movementData = cached.data;
        if (cached.data.horizon && cached.data.horizon.available_dates) {
          AppState.availableDates = cached.data.horizon.available_dates;
        }
        AppState.isLoadingMovement = false;
        return cached.data;
      }
    }

    AppState.isLoadingMovement = true;
    const params = new URLSearchParams();
    params.set('mode', mode);
    if (date) params.set('date', date);
    if (startDate) params.set('start_date', startDate);
    if (endDate) params.set('end_date', endDate);
    if (forceRefresh) params.set('refresh', '1');
    // Always fetch lightweight summary payload; Indents workspace & Excel export lazy-load /api/analytics/permits
    params.set('include_permits', '0');

    try {
      const fetchOpts = signal ? { signal } : {};
      const resp = await this.fetchWithAuth(`/api/analytics/movement?${params.toString()}`, fetchOpts);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      if (signal && signal.aborted) return data;
      AppState.movementData = data;
      if (data.horizon && data.horizon.available_dates) {
        AppState.availableDates = data.horizon.available_dates;
      }
      // Store lightweight payload in client LRU cache + sessionStorage warm snapshot
      this._movementCache.set(cacheKey, { ts: Date.now(), data });
      if (this._movementCache.size > this._movementCacheMax) {
        const oldestKey = this._movementCache.keys().next().value;
        this._movementCache.delete(oldestKey);
      }
      this.saveWarmSnapshot(data, mode, date, startDate, endDate);
      return data;
    } finally {
      if (!signal || !signal.aborted) {
        AppState.isLoadingMovement = false;
      }
    }
  },

  async ensurePermitsLoaded(signal = null) {
    const data = AppState.movementData;
    if (!data || !data.horizon) return [];
    if (!data.permits_omitted && Array.isArray(data.permits)) {
      return data.permits;
    }

    const h = data.horizon;
    const mode = h.mode || AppState.horizonMode || 'day';
    const anchor = h.anchor_date || AppState.anchorDate || '';
    const sDate = mode === 'range' ? (h.start_date || AppState.customStartDate || '') : '';
    const eDate = mode === 'range' ? (h.end_date || AppState.customEndDate || '') : '';
    const reqKey = `${mode}|${anchor}|${sDate}|${eDate}|${h.start_date_key}|${h.end_date_key}`;

    if (this._permitsInFlight && this._permitsInFlightKey === reqKey) {
      return this._permitsInFlight;
    }

    const params = new URLSearchParams();
    params.set('mode', mode);
    if (anchor) params.set('date', anchor);
    if (sDate) params.set('start_date', sDate);
    if (eDate) params.set('end_date', eDate);

    const promise = (async () => {
      try {
        const fetchOpts = signal ? { signal } : {};
        const resp = await this.fetchWithAuth(`/api/analytics/permits?${params.toString()}`, fetchOpts);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const payload = await resp.json();
        const permits = Array.isArray(payload.permits) ? payload.permits : [];

        // Only attach if the active horizon has not moved on while in flight
        const cur = AppState.movementData;
        if (cur && cur.horizon && cur.horizon.start_date_key === h.start_date_key && cur.horizon.end_date_key === h.end_date_key) {
          // Keep LRU cache lightweight for huge months (> 2500 SKU lines) by shallow-cloning active object
          if (permits.length > 2500) {
            AppState.movementData = { ...cur, permits, permits_omitted: false };
          } else {
            cur.permits = permits;
            cur.permits_omitted = false;
          }
        }
        return permits;
      } finally {
        if (this._permitsInFlightKey === reqKey) {
          this._permitsInFlight = null;
          this._permitsInFlightKey = null;
        }
      }
    })();

    this._permitsInFlight = promise;
    this._permitsInFlightKey = reqKey;
    return promise;
  },

  async fetchGodownReconciliation(dateKey = null) {
    const url = dateKey
      ? `/api/godown/reconciliation?date_key=${encodeURIComponent(dateKey)}`
      : '/api/godown/reconciliation';
    const resp = await this.fetchWithAuth(url);
    if (!resp.ok) throw new Error(`Failed to load godown reconciliation`);
    return await resp.json();
  },

  async saveGodownEntry(dateKey, godownCases, note = null) {
    const payload = {
      date_key: dateKey,
      godown_cases: godownCases
    };
    if (note !== null && note !== undefined) {
      payload.note = note;
    }
    const resp = await this.fetchWithAuth('/api/godown/reconciliation', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${resp.status}: Failed to save godown count`);
    }
    this.invalidateMovementCache();
    return await resp.json();
  },

  async saveGodownReconciliation(dateKey, godownCases) {
    return this.saveGodownEntry(dateKey, godownCases);
  },

  async triggerScraper(dateStr, bond = 'BOTH', lookback = 7) {
    const resp = await this.fetchWithAuth('/api/scraper/start', {
      method: 'POST',
      body: JSON.stringify({
        date: dateStr,
        bond: bond,
        lookback_days: lookback
      })
    });
    return await resp.json();
  },

  async cancelScraper() {
    const resp = await this.fetchWithAuth('/api/scraper/cancel', { method: 'POST' });
    return await resp.json();
  },

  async getScraperStatus() {
    const resp = await this.fetchWithAuth('/api/scraper/status');
    return await resp.json();
  },

  async fetchBackupsList() {
    const resp = await this.fetchWithAuth('/api/backups');
    return await resp.json();
  },

  // Workspace 6: Trucks Endorsements API
  prefetchTruckEndorsements() {
    if (!AppState.isAuthenticated || AppState.trucksData || AppState.isLoadingTrucks || this._trucksPrefetchStarted) {
      return;
    }
    this._trucksPrefetchStarted = true;
    const run = () => {
      if (!AppState.isAuthenticated || AppState.trucksData || AppState.isLoadingTrucks) return;
      this.fetchTruckEndorsements(false).catch(() => {});
    };
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(run, { timeout: 4000 });
    } else {
      setTimeout(run, 2500);
    }
  },

  async fetchTruckEndorsements(force = false) {
    AppState.isLoadingTrucks = true;
    try {
      const resp = await this.fetchWithAuth(`/api/trucks?force=${force ? 'true' : 'false'}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}: Failed to fetch truck endorsements`);
      const data = await resp.json();
      AppState.trucksData = data;
      return data;
    } finally {
      AppState.isLoadingTrucks = false;
    }
  },

  async updateTruckStatus(sheetName, truckNumber, endorsementDate, newStatus, dateArrived = null, dateCompleted = null, incidentNote = null, rowIndex = null, supplier = null, permitNumber = null, passNumber = null, truckId = null) {
    const payload = {
      sheet_name: sheetName,
      truck_number: truckNumber,
      endorsement_date: endorsementDate,
      new_status: newStatus,
      date_arrived: dateArrived,
      date_completed: dateCompleted,
      incident_note: incidentNote,
      row_index: rowIndex,
      supplier: supplier
    };
    if (truckId) payload.truck_id = truckId;
    if (permitNumber !== null && permitNumber !== undefined) {
      payload.permit_number = permitNumber;
    }
    if (passNumber !== null && passNumber !== undefined) {
      payload.pass_number = passNumber;
    }
    const resp = await this.fetchWithAuth('/api/trucks/update-status', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${resp.status}: Failed to update truck status`);
    }
    const res = await resp.json();
    if (res.data) {
      if (typeof WorkspaceTrucks !== 'undefined' && WorkspaceTrucks._reconcileServerSnapshot) {
        WorkspaceTrucks._reconcileServerSnapshot(res.data);
      } else {
        AppState.trucksData = res.data;
      }
    }
    return res;
  },

  async getTrucksSyncStatus() {
    const resp = await this.fetchWithAuth('/api/trucks/sync-status');
    if (!resp.ok) return null;
    return await resp.json();
  },

  async createTruckEndorsement(payload) {
    const resp = await this.fetchWithAuth('/api/trucks/create', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    const res = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(res.error || `HTTP ${resp.status}: Failed to create truck endorsement`);
    }
    if (res.data) {
      AppState.trucksData = res.data;
    }
    return res;
  },

  async editTruckEndorsement(payload) {
    const resp = await this.fetchWithAuth('/api/trucks/edit', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    const res = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(res.error || `HTTP ${resp.status}: Failed to edit truck endorsement`);
    }
    if (res.data) {
      AppState.trucksData = res.data;
    }
    return res;
  },

  async deleteTruckEndorsement(payload) {
    const resp = await this.fetchWithAuth('/api/trucks/delete', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    const res = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(res.error || `HTTP ${resp.status}: Failed to delete truck endorsement`);
    }
    if (res.data) {
      AppState.trucksData = res.data;
    }
    return res;
  },

  async batchUpdateTruckStatus(items, newStatus = null, bay = null) {
    const payload = { items };
    if (newStatus) payload.new_status = newStatus;
    if (bay !== null && bay !== undefined) payload.bay = bay;
    const resp = await this.fetchWithAuth('/api/trucks/batch-status', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    const res = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(res.error || `HTTP ${resp.status}: Batch update failed`);
    }
    if (res.data) {
      AppState.trucksData = res.data;
    }
    return res;
  },

  async saveTruckOpsMeta(payload) {
    const resp = await this.fetchWithAuth('/api/trucks/ops-meta', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    const res = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(res.error || `HTTP ${resp.status}: Failed to save yard metadata`);
    }
    if (res.data) {
      AppState.trucksData = res.data;
    }
    return res;
  },

  async fetchCostCatalog(force = false) {
    if (!force && AppState.costCatalogData) {
      return AppState.costCatalogData;
    }
    AppState.isLoadingCostCatalog = true;
    try {
      const url = force ? '/api/cost-catalog?refresh=1' : '/api/cost-catalog';
      const resp = await this.fetchWithAuth(url);
      const res = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        throw new Error(res.error || `HTTP ${resp.status}: Failed to load cost catalog`);
      }
      AppState.costCatalogData = res;
      return res;
    } finally {
      AppState.isLoadingCostCatalog = false;
    }
  },

  async saveCostCatalogItem(payload) {
    const resp = await this.fetchWithAuth('/api/cost-catalog/item', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    const res = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(res.error || `HTTP ${resp.status}: Failed to save SKU cost`);
    }
    this.invalidateMovementCache();
    await this.fetchCostCatalog(true);
    return res;
  },

  async triggerCostCatalogHarvest(lookbackDays = 14, bond = 'BOTH') {
    const resp = await this.fetchWithAuth('/api/cost-catalog/trigger-harvest', {
      method: 'POST',
      body: JSON.stringify({ lookback_days: lookbackDays, bond })
    });
    const res = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(res.error || `HTTP ${resp.status}: Failed to trigger cost harvest`);
    }
    return res;
  }
};

window.AppAPI = AppAPI;
