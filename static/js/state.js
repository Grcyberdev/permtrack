/**
 * PermTrack Enterprise — Global Reactive State
 */
const AppState = {
  // Authentication
  user: null,
  isAuthenticated: false,

  // Global Time Horizon: 'day' | 'week' | 'month' | 'range'
  horizonMode: 'day',
  anchorDate: null,       // 'YYYY-MM-DD'
  customStartDate: null,  // 'YYYY-MM-DD'
  customEndDate: null,    // 'YYYY-MM-DD'
  availableDates: [],     // Array of 'YYYYMMDD' strings

  // Category Filter: 'ALL' | 'BEER' | 'IMFL' | 'CS'
  categoryFilter: 'ALL',

  // Active Workspace: 'pulse' | 'products' | 'indents' | 'parties' | 'godown'
  activeWorkspace: 'pulse',

  // Current Theme: 'dark' | 'light'
  theme: localStorage.getItem('permtrack_theme') || 'dark',

  // Loaded Movement Data for Current Horizon
  movementData: null,
  isLoadingMovement: false,

  // Sub-view selectors
  productSubView: 'brands', // 'brands' | 'costing' | 'packs' | 'picklist'
  indentStatusTab: 'ALL',   // 'ALL' | 'PENDING' | 'DISPATCHED' | 'FULFILLED'
  indentSearchQuery: '',
  productSearchQuery: '',
  partySearchQuery: '',

  // Costing Catalog State (printindent Basic Bond Billing + Retail MRP)
  costCatalogData: null,
  isLoadingCostCatalog: false,
  costSearchQuery: '',
  costUnitMode: 'bottle',   // 'bottle' | 'case'
  costSortCol: 'volume_30d_cases',
  costSortDir: 'desc',
  costShowUnpriced: false,
  costPackFilter: 'ALL',

  // Active Inspect Drawer
  drawerItem: null,
  drawerType: null, // 'permit' | 'party' | 'brand'

  // Sorting state for tables
  productSortCol: 'dispatched_cases',
  productSortDir: 'desc',
  indentSortCol: 'challanDate',
  indentSortDir: 'desc',
  partySortCol: 'dispatched_cases',
  partySortDir: 'desc',

  // Godown Edit state
  godownReconMap: {}, // normalized 'YYYYMMDD' -> { godown_cases, updated_at, updated_by }

  // Scraper WebSocket & Logs
  scraperWs: null,
  scraperLogs: [],
  isScraperRunning: false,

  // Trucks Endorsements State (Workspace 6)
  trucksData: null,
  isLoadingTrucks: false,
  truckSearchQuery: '',
  truckSupplierFilter: '',
  truckCategoryFilter: 'ALL',     // 'ALL' | 'BEER' | 'IMFL' | 'CS'
  truckStatusTab: 'ACTIVE',       // 'ACTIVE' | 'UNLOADING' | 'NOT OPENED' | 'NOT ARRIVED' | 'INCIDENTS' | 'COMPLETED' | 'ALL'
  truckViewMode: 'board',         // 'board' | 'ledger' | 'stock' | 'history'
  truckHistoryPeriod: 'month',    // 'today' | '7d' | 'month' | 'range' | 'all'
  truckStockPeriod: 'pipeline',   // 'pipeline' | 'today' | '7d' | 'month' | 'range'
  truckCustomStart: null,
  truckCustomEnd: null
};

window.AppState = AppState;
