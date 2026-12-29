/**
 * PermTrack Enterprise — Utilities & Mathematical Core
 * STRICT PRESERVATION OF ZERO-MUTATION FORMULAS
 */
const AppUtils = {
  /**
   * Bottle-to-case conversion strictly preserving Assam excise rules:
   * 1. Slash notation (e.g. "200/24" -> 24, "600/20" -> 20; canonicalizes synthetic CS "600/12" -> 20, "300/24" -> 40)
   * 2. ml volume: 600 -> 20 (CS), 300 -> 40 (CS), >600 -> 12, >=200 -> 24, >=180 -> 48, <180 -> 96
   */
  getBottlesPerCase(sizeVal, packSize) {
    const raw = String(packSize || sizeVal || '').trim();
    if (raw.includes('/')) {
      const parts = raw.split('/');
      const vol = parseInt((parts[0].match(/\d+/) || [])[0], 10);
      const denom = parseInt((parts[1].match(/\d+/) || [])[0], 10);
      if (vol === 600 && denom === 12) return 20;
      if (vol === 300 && denom === 24) return 40;
      if (vol === 2000 && denom === 12) return 6;
      if (vol === 5000 && denom === 12) return 2;
      if (!isNaN(denom) && denom > 0) return denom;
    }
    const numMatch = raw.match(/\d+/);
    if (!numMatch) return 12;
    const ml = parseInt(numMatch[0], 10);
    if (ml === 600) return 20;
    if (ml === 300) return 40;
    if (ml === 5000) return 2;
    if (ml === 2000) return 6;
    if (ml > 600) return 12;
    if (ml >= 200) return 24;
    if (ml >= 180) return 48;
    return 96;
  },

  /**
   * Canonical Category Classification
   */
  getProductCategory(item) {
    const b = String(item['Bond Type'] || '').toUpperCase().trim();
    const c = String(item['Category'] || '').toUpperCase().trim();
    const p = String(item['Product Name'] || '').toUpperCase().trim();

    // 1. Country Spirit (CS)
    if (b === 'CS' || c.includes('COUNTRY') || p.includes('MASTI') || p.includes('CS ') || p.includes('RHINO') || p.includes('VERIFIED DISPATCH BALANCE')) {
      return 'CS';
    }

    // 2. Guard against spirit names that contain beer substrings (e.g. CALENTER matching ALE, JAMESON STOUT EDITION)
    const spiritRegex = /\b(WHISKY|WHISKEY|SCOTCH|RUM|BRANDY|VODKA|GIN|TEQUILA|LIQUEUR|WINE|JAMESON)\b/;
    if (spiritRegex.test(p) || spiritRegex.test(c)) {
      return 'IMFL';
    }

    // 3. Explicit Beer indicator in name or excise category
    if (p.includes('BEER') || c.includes('BEER')) {
      return 'BEER';
    }

    // 4. Known Beer & RTD brands
    const beerKeywords = [
      'DRAUGHT', 'LAGER', 'STRONG', 'PILSNER', 'CIDER', 'WHEAT BEER',
      'BIRA', 'KINGFISHER', 'TUBORG', 'CARLSBERG', 'BUDWEISER', 'HE-MAN',
      'GODFATHER', 'SIMBA', 'CORONA', 'HEINEKEN', 'FOSTERS', 'FOSTER`S', 'BREEZER',
      'BACARDI BREEZER', 'HAYWARDS 5000', 'HAYWARDS', 'KNOCK OUT', 'KNOCKOUT', 'KALYANI', 'BLACK FORT',
      'STERREN', 'HUNTER', 'BROCODE', 'WHITE RHINO',
      'LONE WOLF', 'SIX FIELDS', 'MACH 11', 'HOEGAARDEN', 'STELLA', 'MILLER',
      'PREMIUM LAGER'
    ];
    if (beerKeywords.some(k => c.includes(k) || p.includes(k))) {
      return 'BEER';
    }

    // 5. Short beer words using strict word boundaries (\bALE\b, \bSTOUT\b)
    const shortBeerRegex = /\b(ALE|STOUT)\b/;
    if (shortBeerRegex.test(p) || shortBeerRegex.test(c)) {
      return 'BEER';
    }

    return 'IMFL';
  },

  formatNumber(val, decimals = 2) {
    if (val === null || val === undefined || isNaN(val)) return '0.00';
    return Number(val).toLocaleString('en-IN', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals
    });
  },

  formatInteger(val) {
    if (val === null || val === undefined || isNaN(val)) return '0';
    return Number(val).toLocaleString('en-IN', {
      maximumFractionDigits: 0
    });
  },

  formatCurrencyINR(val, compact = false) {
    if (val === null || val === undefined || isNaN(val)) return '₹0';
    const num = Number(val);
    if (compact) {
      if (Math.abs(num) >= 10000000) {
        return `₹${(num / 10000000).toFixed(2)} Cr`;
      }
      if (Math.abs(num) >= 100000) {
        return `₹${(num / 100000).toFixed(2)} L`;
      }
    }
    return `₹${num.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  },

  formatDateKeyToDisplay(dateKey) {
    if (!dateKey || String(dateKey).length !== 8) return dateKey || '';
    const s = String(dateKey);
    const y = s.slice(0, 4);
    const m = parseInt(s.slice(4, 6), 10) - 1;
    const d = s.slice(6, 8);
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return `${d}-${months[m] || 'Unknown'}-${y}`;
  },

  formatDateKeyToInput(dateKey) {
    if (!dateKey || String(dateKey).length !== 8) return '';
    const s = String(dateKey);
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  },

  parseDateToKey(dateStr) {
    if (!dateStr) return '';
    return dateStr.replace(/[^0-9]/g, '');
  },

  escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  },

  showToast(message, type = 'success', options = null) {
    let container = document.getElementById('toast-container');
    if (!container) {
      container = document.createElement('div');
      container.id = 'toast-container';
      container.className = 'toast-container';
      document.body.appendChild(container);
    }
    const toast = document.createElement('div');
    const toastType = type === 'error' ? 'danger' : type;
    toast.className = `toast toast-${toastType}`;
    toast.setAttribute('role', 'status');
    toast.title = 'Click to dismiss';
    const icon = toastType === 'success' ? '✓' : (toastType === 'warning' ? '!' : (toastType === 'info' ? 'i' : '✕'));

    const actionHtml = (options && options.actionLabel)
      ? `<button type="button" class="toast-action-btn">${this.escapeHtml(options.actionLabel)}</button>`
      : '';
    toast.innerHTML = `<span class="toast-icon-badge">${icon}</span><span class="toast-msg-text">${this.escapeHtml(message)}</span>${actionHtml}`;
    container.appendChild(toast);

    let dismissed = false;
    const dismiss = () => {
      if (dismissed) return;
      dismissed = true;
      toast.classList.add('toast-exit');
      setTimeout(() => toast.remove(), 220);
    };

    if (options && typeof options.onAction === 'function') {
      const actBtn = toast.querySelector('.toast-action-btn');
      if (actBtn) {
        actBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          dismiss();
          options.onAction();
        }, { once: true });
      }
    }

    toast.addEventListener('click', dismiss, { once: true });
    const duration = (options && options.duration) ? options.duration : (actionHtml ? 5200 : 3200);
    setTimeout(dismiss, duration);
  },

  async copyToClipboard(text, successMsg = 'Copied to clipboard!') {
    try {
      await navigator.clipboard.writeText(text);
      this.showToast(successMsg, 'success');
      return true;
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      this.showToast(successMsg, 'success');
      return true;
    }
  }
};

window.AppUtils = AppUtils;
