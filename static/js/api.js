/**
 * PermTrack Enterprise — API Communication Layer
 */
const AppAPI = {
  _movementCache: new Map(),
  _movementCacheTTL: 90000,
  _movementCacheMax: 15,
  _trucksPrefetchStarted: false,

  invalidateMovementCache() {
    this._movementCache.clear();
  },

  async fetchWithAuth(url, options = {}) {
    const defaultHeaders = {
      'Accept': 'application/json',
      'Content-Type': 'application/json'
    };
    options.headers = { ...defaultHeaders, ...options.headers };
    options.credentials = 'include'; // Ensure cookies sent

    try {
      const response = await fetch(url, options);
      if (response.status === 401) {
        AppState.isAuthenticated = false;
        AppState.user = null;
        if (typeof window.renderAuthOverlay === 'function') {
          window.renderAuthOverlay(true);
        }
        throw new Error('Authentication required');
      }
      return response;
    } catch (err) {
      if (!err || err.name !== 'AbortError') {
        console.error(`API Request failed: ${url}`, err);
      }
      throw err;
    }
  },

  async checkAuthStatus() {
    try {
      const resp = await this.fetchWithAuth('/api/auth/status');
      if (resp.ok) {
        const data = await resp.json();
        AppState.isAuthenticated = data.authenticated;
        AppState.user = data.user;
        return data;
      }
    } catch (e) {
      AppState.isAuthenticated = false;
    }
    return { authenticated: false };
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
      this._trucksPrefetchStarted = false;
      AppState.isAuthenticated = false;
      AppState.user = null;
      AppState.trucksData = null;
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
      // Store in client LRU cache for instant horizon switching
      this._movementCache.set(cacheKey, { ts: Date.now(), data });
      if (this._movementCache.size > this._movementCacheMax) {
        const oldestKey = this._movementCache.keys().next().value;
        this._movementCache.delete(oldestKey);
      }
      return data;
    } finally {
      if (!signal || !signal.aborted) {
        AppState.isLoadingMovement = false;
      }
    }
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
      window.requestIdleCallback(run, { timeout: 2500 });
    } else {
      setTimeout(run, 1200);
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

  async updateTruckStatus(sheetName, truckNumber, endorsementDate, newStatus, dateArrived = null, dateCompleted = null, incidentNote = null, rowIndex = null, supplier = null, permitNumber = null, passNumber = null) {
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
      AppState.trucksData = res.data;
    }
    return res;
  }
};

window.AppAPI = AppAPI;
