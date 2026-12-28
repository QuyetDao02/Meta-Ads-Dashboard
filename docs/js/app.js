
(() => {
  "use strict";

  // =====================================
  // CONFIG
  // =====================================

  const DATA_ROOT = new URL("./data/", window.location.href);
  const PAGE_SIZE = 50;
  const CONCURRENCY = 8;
  // Keep out-of-order monthly summaries bounded when an early account/month is slow.
  const MAX_SUMMARY_JOBS_AHEAD = CONCURRENCY * 2;
  const REACH_CONCURRENCY = 5;
  // Bound retained monthly payloads by both file count and total source rows.
  // A small number of unusually large files must not bypass the cache budget.
  const MAX_CACHED_MONTH_FILES = 96;
  const MAX_CACHED_MONTH_ROWS = 100_000;
  // Dense day-slot deduplication is reserved for complete, high-volume months.
  const DENSE_DAILY_DEDUPE_MIN_ROWS = 50_000;
  // Keep a small cross-Campaign working set, bounded by both index count
  // and retained child-row references across all cached month files.
  const MAX_MANAGER_CHILD_INDEXES = 32;
  const MAX_MANAGER_CHILD_INDEX_ROWS = 25_000;

  const REACH_API_URL =
    "https://meta-ads-reach-api.quyetdao02.workers.dev/api/reach";
  const AD_CREATIVE_API_URL =
    "https://meta-ads-reach-api.quyetdao02.workers.dev/api/ad-creative";

  const $ = id => document.getElementById(id);

  // Keep keyboard users inside the active modal and restore focus to its opener.
  let columnEditorReturnFocus = null;
  let creativeModalReturnFocus = null;

  function getModalFocusableElements(modal) {
    if (!modal) return [];
    return [...modal.querySelectorAll(
      'a[href],area[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),audio[controls],video[controls],iframe,object,embed,summary,[contenteditable]:not([contenteditable="false"]),[tabindex]:not([tabindex="-1"])'
    )].filter(element =>
      element.getClientRects().length > 0 &&
      getComputedStyle(element).visibility !== "hidden"
    );
  }

  function handleAccessibleModalKeydown(event) {
    const columnModal = $("columnEditorModal");
    const creativeModal = $("adCreativeModal");
    const activeModal = columnModal?.classList.contains("open")
      ? columnModal
      : creativeModal && !creativeModal.classList.contains("hidden")
        ? creativeModal
        : null;

    if (!activeModal) return;

    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (activeModal === columnModal) closeColumnEditor();
      else closeCreativeModal();
      return;
    }

    if (event.key !== "Tab") return;

    const focusable = getModalFocusableElements(activeModal);
    const dialog = activeModal.querySelector('[role="dialog"]') || activeModal;
    if (!focusable.length) {
      event.preventDefault();
      dialog.focus({ preventScroll: true });
      return;
    }

    const currentIndex = focusable.indexOf(document.activeElement);
    if (event.shiftKey && currentIndex <= 0) {
      event.preventDefault();
      focusable[focusable.length - 1].focus({ preventScroll: true });
    } else if (!event.shiftKey && currentIndex === focusable.length - 1) {
      event.preventDefault();
      focusable[0].focus({ preventScroll: true });
    } else if (!event.shiftKey && currentIndex < 0) {
      event.preventDefault();
      focusable[0].focus({ preventScroll: true });
    }
  }

  const state = {
    accounts: [],
    rows: [],
    filteredRowCount: 0,
    dashboardMetrics: null,
    managerAggregates: null,
    managerMetrics: null,
    page: 1,

    spendCharts: [],
    resultsChart: null,

    cache: new Map(),
    cacheRowCount: 0,
    managerChildIndexCache: new Map(),
    managerChildIndexRowCount: 0,
    aggregateCache: {
      sourceRows: null,
      level: null,
      accountId: null,
      value: null
    },
    lastLoadSignature: null,

    loading: false,
    reach: null,
    reachError: null,
    loadVersion: 0,

    viewMode: "dashboard",
    level: "campaign",

    accountScope: "all",
    selectedAccountIds: new Set(),

    selectedManagerAccountId: null,

    selectedCampaignId: null,
    selectedCampaignName: null,
    selectedAdsetId: null,
    selectedAdsetName: null
  };

  // =====================================
  // DATE HELPERS - HO CHI MINH TIME
  // =====================================

  function hcmToday() {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Ho_Chi_Minh",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(new Date());

    const values = {};

    parts.forEach(part => {
      values[part.type] = part.value;
    });

    return `${values.year}-${values.month}-${values.day}`;
  }

  function parseISO(value) {
    const [year, month, day] = value.split("-").map(Number);
    return new Date(Date.UTC(year, month - 1, day));
  }

  function toISO(date) {
    return [
      date.getUTCFullYear(),
      String(date.getUTCMonth() + 1).padStart(2, "0"),
      String(date.getUTCDate()).padStart(2, "0")
    ].join("-");
  }

  function addDays(value, amount) {
    const date = parseISO(value);
    date.setUTCDate(date.getUTCDate() + amount);
    return toISO(date);
  }

  function formatVietnamDate(value) {
    if (!value) return "—";

    return new Intl.DateTimeFormat("vi-VN", {
      timeZone: "UTC",
      day: "numeric",
      month: "long",
      year: "numeric"
    }).format(parseISO(value));
  }

  function monthKeys(start, end) {
    const result = [];

    let date = parseISO(start);
    const last = parseISO(end);

    date = new Date(Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      1
    ));

    while (date <= last) {
      result.push(
        `${date.getUTCFullYear()}-${String(
          date.getUTCMonth() + 1
        ).padStart(2, "0")}`
      );

      date = new Date(Date.UTC(
        date.getUTCFullYear(),
        date.getUTCMonth() + 1,
        1
      ));
    }

    return result;
  }

  const today = hcmToday();

  $("dateFrom").value = addDays(today, -6);
  $("dateTo").value = today;

  // =====================================
  // NOTICE
  // =====================================

  function showNotice(message, type = "warning") {
    const el = $("notice");
    if (!el) return;

    el.textContent = message;
    el.className = `notice ${type === "error" ? "error" : ""}`;
    el.classList.remove("hidden");
  }

  function hideNotice() {
    $("notice")?.classList.add("hidden");
  }

  // =====================================
  // FORMAT
  // =====================================

  const HTML_ESCAPE_MAP = Object.freeze({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  });

  function safeText(value) {
    return String(value ?? "").replace(
      /[&<>"']/g,
      char => HTML_ESCAPE_MAP[char]
    );
  }

  // Reuse Intl formatters: constructing them for every table cell is costly.
  const integerFormatter = new Intl.NumberFormat("vi-VN", {
    maximumFractionDigits: 0
  });
  const compactNumberFormatter = new Intl.NumberFormat("vi-VN", {
    notation: "compact",
    maximumFractionDigits: 1
  });
  const percentFormatter = new Intl.NumberFormat("vi-VN", {
    maximumFractionDigits: 2
  });
  const decimalFormatter = new Intl.NumberFormat("vi-VN", {
    maximumFractionDigits: 2
  });
  const moneyFormatters = new Map();

  function fmtNumber(value) {
    return integerFormatter.format(Number(value) || 0);
  }

  function fmtMoney(value, currency) {
    if (
      value === null ||
      value === undefined ||
      !Number.isFinite(Number(value))
    ) {
      return "—";
    }

    const number = Number(value);
    const code = currency || "USD";

    try {
      let formatter = moneyFormatters.get(code);
      if (!formatter) {
        formatter = new Intl.NumberFormat("vi-VN", {
          style: "currency",
          currency: code,
          maximumFractionDigits:
            ["VND", "JPY", "KRW"].includes(code) ? 0 : 2
        });
        moneyFormatters.set(code, formatter);
      }
      return formatter.format(number);
    } catch (_) {
      return `${number.toLocaleString("vi-VN")} ${code}`;
    }
  }

  function sum(rows, field) {
    return rows.reduce(
      (total, row) => total + (Number(row[field]) || 0),
      0
    );
  }

  // Ưu tiên một action_type đại diện cho mỗi chỉ số.
  // Không cộng các biến thể Meta có thể mô tả cùng một kết quả.
  const MESSAGE_ACTION_PRIORITY = [
    "onsite_conversion.messaging_conversation_started_7d",
    "messaging_conversation_started_7d",
    "onsite_conversion.messaging_conversation_started",
    "messaging_conversation_started"
  ];

  const LEAD_ACTION_PRIORITY = [
    "lead",
    "onsite_conversion.lead_grouped",
    "onsite_conversion.lead",
    "offsite_conversion.fb_pixel_lead"
  ];

  // These action types are fixed; build their lookup sets once rather than
  // allocating a new Set for every row during KPI and object aggregation.
  const MESSAGE_ACTION_PRIORITY_SET = new Set(MESSAGE_ACTION_PRIORITY);
  const LEAD_ACTION_PRIORITY_SET = new Set(LEAD_ACTION_PRIORITY);

  // The legacy action fallback has only eight supported priority types.
  // Resolve each action to a fixed numeric slot once per input item, then use
  // a reusable typed buffer and a presence bitmask instead of a Map per scan.
  const ACTION_PRIORITY_INDEX = new Map([
    ...MESSAGE_ACTION_PRIORITY.map((type, index) => [type, index]),
    ...LEAD_ACTION_PRIORITY.map((type, index) => [type, index + 4])
  ]);

  function getPreferredActionValues(actions, target) {
    target.results = null;
    target.lead_results = null;
    if (!Array.isArray(actions) || actions.length === 0) return target;

    let values = target.actionPriorityValues;
    if (!values) {
      values = target.actionPriorityValues = new Float64Array(8);
    } else {
      values.fill(0);
    }

    let presenceMask = 0;

    // One pass sums duplicate action types into fixed slots. The bitmask
    // distinguishes an explicit zero from a missing priority action.
    for (const item of actions) {
      if (!item) continue;
      const index = ACTION_PRIORITY_INDEX.get(item.action_type);
      if (index === undefined) continue;
      values[index] += Number(item.value) || 0;
      presenceMask |= 1 << index;
    }

    for (let index = 0; index < 4; index++) {
      if (presenceMask & (1 << index)) {
        target.results = values[index];
        break;
      }
    }

    for (let index = 4; index < 8; index++) {
      if (presenceMask & (1 << index)) {
        target.lead_results = values[index];
        break;
      }
    }

    return target;
  }

  // Backend-normalized rows already carry action_totals. Prefer this compact
  // aggregate to rescanning raw_insights.actions for every KPI pass.
  // Return null only when the priority type is absent; a stored zero is valid.
  function getPreferredActionValueFromTotals(totals, actionTypes) {
    for (const actionType of actionTypes) {
      if (Object.prototype.hasOwnProperty.call(totals, actionType)) {
        return Number(totals[actionType]) || 0;
      }
    }
    return null;
  }

  // Source rows are immutable after loading. Reuse the preferred action
  // totals when the same row is visited by KPI rendering and object grouping.
  const rowAccountIdCache = new WeakMap();

  // Loaded insight rows are immutable. Cache their normalized account ID
  // because loading, deduplication and aggregation revisit each row.
  function getRowAccountId(row) {
    if (!row || typeof row !== "object") return "";
    let accountId = rowAccountIdCache.get(row);
    if (accountId === undefined) {
      accountId = normalizeAccountId(row.account_id);
      rowAccountIdCache.set(row, accountId);
    }
    return accountId;
  }

  // Every loaded source row is consumed once by the per-month KPI/object
  // summary pass. Fill a caller-owned scratch object instead of retaining one
  // WeakMap result object for every row in the monthly cache.
  function getMetricValues(row, target) {
    const actionTotals = row?.action_totals;

    if (
      actionTotals &&
      typeof actionTotals === "object" &&
      !Array.isArray(actionTotals)
    ) {
      target.results = getPreferredActionValueFromTotals(
        actionTotals,
        MESSAGE_ACTION_PRIORITY
      );
      target.lead_results = getPreferredActionValueFromTotals(
        actionTotals,
        LEAD_ACTION_PRIORITY
      );
    } else {
      // Older stored months predate action_totals; keep their raw-actions
      // calculation while writing directly into the reusable target.
      getPreferredActionValues(row?.raw_insights?.actions, target);
    }

    if (target.results === null) {
      target.results = Number(row?.message_results ?? row?.results) || 0;
    }
    if (target.lead_results === null) {
      target.lead_results = Number(row?.lead_results) || 0;
    }

    return target;
  }

  // =====================================
  // ACCOUNT HELPERS
  // =====================================

  function normalizeAccountId(value) {
    return String(value || "").trim().replace(/^act_/, "");
  }

  function getSelectedAccountId() {
    return normalizeAccountId($("accountFilter")?.value);
  }

  function getSelectedAccount() {
    const id = state.viewMode === "manager"
      ? normalizeAccountId(state.selectedManagerAccountId)
      : getSelectedAccountId();

    return state.accounts.find(account =>
      normalizeAccountId(account.account_id) === id
    ) || null;
  }

  function getActiveAccounts() {
    if (state.viewMode === "manager") {
      const id = normalizeAccountId(
        state.selectedManagerAccountId || getSelectedAccountId()
      );

      return state.accounts.filter(account =>
        normalizeAccountId(account.account_id) === id
      );
    }

    if (state.accountScope === "all") {
      return state.accounts;
    }

    return state.accounts.filter(account =>
      state.selectedAccountIds.has(
        normalizeAccountId(account.account_id)
      )
    );
  }

  function updateAccountPickerLabel() {
    const input = $("accountSearch");
    if (!input) return;

    if (state.viewMode === "dashboard") {
      if (state.accountScope === "all") {
        input.value =
          `Tất cả tài khoản (${state.accounts.length})`;
        return;
      }

      const accounts = getActiveAccounts();

      input.value = accounts.length
        ? `${accounts.length} tài khoản đã chọn`
        : "Chưa chọn tài khoản";

      return;
    }

    const account = getSelectedAccount();

    input.value = account
      ? `${account.name || "Tài khoản"} · ${account.account_id}`
      : "Chưa chọn tài khoản";
  }

  // =====================================
  // MANAGER NAVIGATION
  // =====================================

  function handleManagerTabKeydown(event) {
    const keys = ["ArrowRight", "ArrowLeft", "Home", "End"];
    if (!keys.includes(event.key)) return;
    const availableTabs = [...document.querySelectorAll(".level-tab")]
      .filter(tab => tab.getAttribute("aria-disabled") !== "true");
    if (!availableTabs.length) return;
    const currentIndex = availableTabs.indexOf(event.currentTarget);
    if (currentIndex < 0) return;
    let nextIndex = currentIndex;
    if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % availableTabs.length;
    else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + availableTabs.length) % availableTabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = availableTabs.length - 1;
    event.preventDefault();
    const nextTab = availableTabs[nextIndex];
    if (!nextTab) return;
    nextTab.focus({ preventScroll: true });
    if (nextTab.dataset.level !== state.level) setLevel(nextTab.dataset.level);
  }

  function focusManagerLevelTab(level) {
    document.querySelector('.level-tab[data-level="' + level + '"]')
      ?.focus({ preventScroll: true });
  }

  function syncManagerNav() {
    const availableLevels = new Set(["campaign"]);
    if (state.selectedCampaignId) availableLevels.add("adset");
    if (state.selectedCampaignId && state.selectedAdsetId) availableLevels.add("ad");

    document.querySelectorAll(".level-tab").forEach(tab => {
      const active = tab.dataset.level === state.level;
      const available = availableLevels.has(tab.dataset.level);

      tab.classList.toggle("active", active);
      tab.setAttribute("aria-selected", String(active));
      tab.setAttribute("aria-disabled", String(!available));
      tab.setAttribute("aria-controls", "managerLevelPanel");
      tab.tabIndex = active ? 0 : -1;
    });

    const managerPanel = $("managerLevelPanel");
    if (managerPanel) {
      managerPanel.setAttribute("aria-labelledby", "managerTab" +
        state.level.charAt(0).toUpperCase() + state.level.slice(1));
    }

    const account = getSelectedAccount();

    if ($("accountContext")) {
      $("accountContext").textContent = account
        ? `${account.name || "Tài khoản"} · ${account.account_id}`
        : "Chưa chọn tài khoản";
    }

    const crumbs = [];

    crumbs.push(
      '<button type="button" class="crumb ' +
      (state.level === "campaign" ? "active" : "") +
      '" data-level="campaign"' +
      (state.level === "campaign" ? ' aria-current="location"' : "") +
      '>Tất cả chiến dịch</button>'
    );

    if (state.selectedCampaignId) {
      crumbs.push('<span class="crumb-sep">›</span>');

      crumbs.push(
        '<button type="button" class="crumb ' +
        (state.level === "adset" ? "active" : "") +
        '" data-level="adset"' +
        (state.level === "adset" ? ' aria-current="location"' : "") +
        '>' +
        safeText(state.selectedCampaignName || "Chiến dịch đã chọn") +
        "</button>"
      );
    }

    if (state.selectedAdsetId) {
      crumbs.push('<span class="crumb-sep">›</span>');

      crumbs.push(
        '<button type="button" class="crumb ' +
        (state.level === "ad" ? "active" : "") +
        '" data-level="ad"' +
        (state.level === "ad" ? ' aria-current="location"' : "") +
        '>' +
        safeText(state.selectedAdsetName || "Nhóm quảng cáo đã chọn") +
        "</button>"
      );
    }

    $("hierarchyBreadcrumb").innerHTML = crumbs.join("");

    $("viewTitle").textContent =
      state.level === "campaign"
        ? "Hiệu quả chiến dịch"
        : state.level === "adset"
          ? "Hiệu quả nhóm quảng cáo"
          : "Hiệu quả quảng cáo";

    $("levelLabel").textContent = state.level.toUpperCase();
  }

  function resetHierarchy() {
    state.selectedCampaignId = null;
    state.selectedCampaignName = null;
    state.selectedAdsetId = null;
    state.selectedAdsetName = null;
    state.level = "campaign";
  }

  function setLevel(level) {
    if (!["campaign", "adset", "ad"].includes(level)) return;
    if (state.viewMode !== "manager") return;

    if (level === "campaign") {
      resetHierarchy();
    }

    if (level === "adset") {
      state.selectedAdsetId = null;
      state.selectedAdsetName = null;

      if (!state.selectedCampaignId) {
        showNotice("Hãy chọn một chiến dịch trước.", "warning");
        return;
      }
    }

    if (level === "ad") {
      if (!state.selectedCampaignId || !state.selectedAdsetId) {
        showNotice(
          "Hãy chọn chiến dịch và nhóm quảng cáo trước.",
          "warning"
        );
        return;
      }
    }

    state.level = level;
    syncManagerNav();
    loadRows();
  }

  // =====================================
  // FETCH
  // =====================================

  async function fetchJSON(url, cacheMode = "default") {
    const response = await fetch(url, {
      // GitHub Pages caches static files for a short period. Ordinary range
      // changes can reuse that browser cache; explicit Refresh uses "reload"
      // to fetch the latest file and update the cached representation.
      cache: cacheMode
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${url}`);
    }

    return response.json();
  }

  // =====================================
  // LOAD ACCOUNTS
  // =====================================

  async function loadAccounts() {
    const payload = await fetchJSON(
      new URL("accounts.json", DATA_ROOT)
    );

    if (!payload || !Array.isArray(payload.accounts)) {
      throw new Error(
        "accounts.json không có cấu trúc accounts hợp lệ."
      );
    }

    state.accounts = payload.accounts.filter(account =>
      account &&
      account.account_id &&
      account.access_status !== "REMOVED_FROM_TOKEN"
    );

    if (!state.accounts.length) {
      throw new Error(
        "Không tìm thấy tài khoản quảng cáo đang hoạt động."
      );
    }

    const select = $("accountFilter");

    if (!select) {
      throw new Error("Không tìm thấy phần tử accountFilter trong HTML.");
    }

    select.innerHTML = "";

    state.accounts.forEach(account => {
      const option = document.createElement("option");

      option.value = normalizeAccountId(account.account_id);

      option.textContent =
        `${account.name || "Tài khoản"} · ` +
        `${account.account_id} · ` +
        `${account.currency || "?"}`;

      select.appendChild(option);
    });

    state.accountScope = "all";

    state.selectedAccountIds = new Set(
      state.accounts.map(account =>
        normalizeAccountId(account.account_id)
      )
    );

    state.selectedManagerAccountId =
      normalizeAccountId(state.accounts[0].account_id);

    select.value = state.selectedManagerAccountId;

    $("lastUpdated").textContent =
      `Danh sách TK: ${state.accounts.length}`;

    updateAccountPickerLabel();
  }

  // =====================================
  // ACCOUNT PICKER
  // =====================================

  // Account objects remain stable between picker searches. Cache normalized
  // search fields so each keystroke only performs substring checks.
  const accountSearchValuesCache = new WeakMap();

  function getAccountSearchValues(account) {
    let cached = accountSearchValuesCache.get(account);
    if (cached) return cached;

    cached = {
      id: normalizeAccountId(account.account_id),
      name: String(account.name || "").toLocaleLowerCase("vi"),
      idSearch: String(account.account_id || "").toLowerCase()
    };
    accountSearchValuesCache.set(account, cached);
    return cached;
  }

  let activeAccountOptionId = "";

  function setActiveAccountOption(option) {
    const input = $("accountSearch");
    const previous = activeAccountOptionId ? document.getElementById(activeAccountOptionId) : null;
    previous?.classList.remove("keyboard-active");
    activeAccountOptionId = option?.id || "";
    if (activeAccountOptionId) {
      option.classList.add("keyboard-active");
      input?.setAttribute("aria-activedescendant", activeAccountOptionId);
    } else {
      input?.removeAttribute("aria-activedescendant");
    }
  }

  function renderAccountPicker(keyword = "") {
    const list = $("accountDropdownList");
    if (!list) return;

    const query = keyword.trim().toLocaleLowerCase("vi");
    const isDashboard = state.viewMode === "dashboard";
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-multiselectable", String(isDashboard));

    const accounts = state.accounts.filter(account => {
      const search = getAccountSearchValues(account);
      return search.name.includes(query) ||
        search.idSearch.includes(query);
    });

    let html = "";

    if (isDashboard && !query) {
      html += `
        <button
          type="button"
          id="account-option-all"
          role="option"
          tabindex="-1"
          aria-selected="${state.accountScope === "all"}"
          class="account-option ${
            state.accountScope === "all" ? "active" : ""
          }"
          data-account-action="all"
        >
          <strong>Tất cả tài khoản</strong>
          <small>${state.accounts.length} tài khoản quảng cáo</small>
        </button>
      `;
    }

    if (!accounts.length) {
      html += `
        <div class="picker-empty">
          Không tìm thấy tài khoản.
        </div>
      `;
    } else {
      const selectedManagerId = normalizeAccountId(
        state.selectedManagerAccountId
      );
      html += accounts.map(account => {
        const id = getAccountSearchValues(account).id;

        const active = isDashboard
          ? state.accountScope === "all" ||
            state.selectedAccountIds.has(id)
          : id === selectedManagerId;

        return `
          <button
            type="button"
            id="account-option-${safeText(id)}"
            role="option"
            tabindex="-1"
            aria-selected="${active}"
            class="account-option ${active ? "active" : ""}"
            data-account-id="${safeText(id)}"
          >
            <strong>
              ${
                isDashboard
                  ? (active ? "☑ " : "□ ")
                  : (active ? "● " : "")
              }
              ${safeText(account.name || "Tài khoản quảng cáo")}
            </strong>
            <small>
              ID: ${safeText(account.account_id)}
              · ${safeText(account.currency || "—")}
            </small>
          </button>
        `;
      }).join("");
    }

    list.innerHTML = html;
    const options = [...list.querySelectorAll('[role="option"]')];
    const activeOption = options.find(option => option.id === activeAccountOptionId)
      || options.find(option => option.getAttribute("aria-selected") === "true")
      || options[0];
    setActiveAccountOption(activeOption || null);
  }

  function initAccountPicker() {
    const input = $("accountSearch");
    const dropdown = $("accountDropdown");
    const toggle = $("accountPickerToggle");
    const select = $("accountFilter");
    const list = $("accountDropdownList");

    function openDropdown() {
      if (!dropdown.classList.contains("hidden")) return;
      input.value = "";
      activeAccountOptionId = "";
      renderAccountPicker("");
      dropdown.classList.remove("hidden");
      input.setAttribute("aria-expanded", "true");
      toggle.setAttribute("aria-expanded", "true");
    }

    function closeDropdown(restoreToggleFocus = false) {
      dropdown.classList.add("hidden");
      input.setAttribute("aria-expanded", "false");
      toggle.setAttribute("aria-expanded", "false");
      activeAccountOptionId = "";
      input.removeAttribute("aria-activedescendant");
      updateAccountPickerLabel();
      if (restoreToggleFocus) toggle.focus({ preventScroll: true });
    }

    input.addEventListener("focus", openDropdown);

    input.addEventListener("input", () => {
      renderAccountPicker(input.value);
      dropdown.classList.remove("hidden");
      input.setAttribute("aria-expanded", "true");
      toggle.setAttribute("aria-expanded", "true");
    });

    input.addEventListener("keydown", event => {
      const isOpen = !dropdown.classList.contains("hidden");
      if (event.key === "Escape" && isOpen) {
        event.preventDefault();
        event.stopPropagation();
        closeDropdown();
        return;
      }
      const navigationKeys = ["ArrowDown", "ArrowUp", "Home", "End"];
      if (navigationKeys.includes(event.key)) {
        event.preventDefault();
        if (!isOpen) {
          openDropdown();
          return;
        }
        const options = [...list.querySelectorAll('[role="option"]')];
        if (!options.length) return;
        const currentIndex = options.findIndex(option => option.id === activeAccountOptionId);
        let nextIndex = currentIndex;
        if (event.key === "ArrowDown") nextIndex = currentIndex < 0 ? 0 : Math.min(options.length - 1, currentIndex + 1);
        else if (event.key === "ArrowUp") nextIndex = currentIndex < 0 ? options.length - 1 : Math.max(0, currentIndex - 1);
        else if (event.key === "Home") nextIndex = 0;
        else if (event.key === "End") nextIndex = options.length - 1;
        setActiveAccountOption(options[nextIndex]);
        options[nextIndex].scrollIntoView({ block: "nearest" });
        return;
      }
      if (event.key === "Enter" && isOpen) {
        event.preventDefault();
        const option = document.getElementById(activeAccountOptionId);
        const keepDashboardListOpen = state.viewMode === "dashboard" &&
          Boolean(option?.hasAttribute("data-account-id"));
        const currentQuery = input.value;
        option?.click();

        // Dashboard selection is multi-select: retain the list so a user can
        // toggle another account without reopening the picker each time.
        if (keepDashboardListOpen) {
          if (dropdown.classList.contains("hidden")) {
            dropdown.classList.remove("hidden");
            renderAccountPicker(currentQuery);
            updateAccountPickerLabel();
          }
          input.setAttribute("aria-expanded", "true");
          toggle.setAttribute("aria-expanded", "true");
          input.focus({ preventScroll: true });
        }
      }
    });

    toggle.addEventListener("click", () => {
      if (dropdown.classList.contains("hidden")) {
        openDropdown();
        input.focus({ preventScroll: true });
      } else {
        closeDropdown();
      }
    });

    list.addEventListener("click", event => {
      const allButton = event.target.closest(
        '[data-account-action="all"]'
      );

      if (allButton && state.viewMode === "dashboard") {
        state.accountScope = "all";

        state.selectedAccountIds = new Set(
          state.accounts.map(account =>
            normalizeAccountId(account.account_id)
          )
        );

        renderAccountPicker("");
        closeDropdown(true);

        resetHierarchy();
        syncManagerNav();
        loadRows();
        return;
      }

      const option = event.target.closest("[data-account-id]");
      if (!option) return;

      const id = normalizeAccountId(option.dataset.accountId);

      const account = state.accounts.find(item =>
        normalizeAccountId(item.account_id) === id
      );

      if (!account) return;

      if (state.viewMode === "manager") {
        state.selectedManagerAccountId = id;
        select.value = id;

        closeDropdown(true);
      } else {
        if (state.accountScope === "all") {
          state.accountScope = "custom";

          state.selectedAccountIds = new Set(
            state.accounts.map(item =>
              normalizeAccountId(item.account_id)
            )
          );
        }

        if (state.selectedAccountIds.has(id)) {
          state.selectedAccountIds.delete(id);
        } else {
          state.selectedAccountIds.add(id);
        }

        if (
          state.selectedAccountIds.size ===
          state.accounts.length
        ) {
          state.accountScope = "all";
        } else {
          state.accountScope = "custom";
        }

        if (state.selectedAccountIds.size === 0) {
          state.accountScope = "custom";
        }

        renderAccountPicker(input.value);
        updateAccountPickerLabel();
        input.focus({ preventScroll: true });
      }

      resetHierarchy();
      syncManagerNav();
      loadRows();
    });

    document.addEventListener("click", event => {
      if (!event.target.closest("#accountPicker")) {
        closeDropdown();
      }
    });

    updateAccountPickerLabel();
  }

  // =====================================
  // DATE RANGE PICKER
  // =====================================

  const datePickerState = {
    month: parseISO(hcmToday()),

    appliedStart: $("dateFrom").value,
    appliedEnd: $("dateTo").value,
    appliedPreset: "last7",

    start: $("dateFrom").value,
    end: $("dateTo").value,

    choosingEnd: false,
    preset: "last7",
    focusedDate: $("dateFrom").value || hcmToday()
  };

  const WEEKDAYS = ["CN", "T2", "T3", "T4", "T5", "T6", "T7"];

  function monthStart(date) {
    return new Date(Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      1
    ));
  }

  function shiftMonth(date, amount) {
    return new Date(Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth() + amount,
      1
    ));
  }

  function monthLabel(date) {
    return new Intl.DateTimeFormat("vi-VN", {
      month: "long",
      year: "numeric",
      timeZone: "UTC"
    }).format(date);
  }

  
function selectCalendarDate(value) {
  if (!value || value > hcmToday()) return;
  datePickerState.focusedDate = value;

  if (
    !datePickerState.choosingEnd ||
    !datePickerState.start ||
    datePickerState.end
  ) {
    datePickerState.start = value;
    datePickerState.end = "";
    datePickerState.choosingEnd = true;
  } else {
    if (value < datePickerState.start) {
      datePickerState.end = datePickerState.start;
      datePickerState.start = value;
    } else {
      datePickerState.end = value;
    }

    datePickerState.choosingEnd = false;
  }

  datePickerState.preset = "custom";

  document.querySelectorAll("[data-preset]").forEach(item => {
    item.classList.toggle(
      "active",
      item.dataset.preset === "custom"
    );
  });

  renderCalendar();
  window.requestAnimationFrame(() => {
    $("calendarMonths")?.querySelector('[data-date="' + value + '"]')
      ?.focus({ preventScroll: true });
  });
}


  // =====================================
  // RENDER CALENDAR
  // =====================================

  
function focusCalendarDate(value) {
  if (!value || value > hcmToday()) return;
  const targetMonth = monthStart(parseISO(value));
  const firstMonth = monthStart(datePickerState.month);
  const secondMonth = shiftMonth(firstMonth, 1);
  const visibleEnd = toISO(new Date(Date.UTC(
    secondMonth.getUTCFullYear(),
    secondMonth.getUTCMonth() + 1,
    0
  )));
  if (value < toISO(firstMonth) || value > visibleEnd) datePickerState.month = targetMonth;
  datePickerState.focusedDate = value;
  renderCalendar();
  window.requestAnimationFrame(() => {
    $("calendarMonths")?.querySelector('[data-date="' + value + '"]')
      ?.focus({ preventScroll: true });
  });
}

function shiftCalendarFocusDate(value, monthOffset) {
  const date = parseISO(value);
  const targetMonth = shiftMonth(monthStart(date), monthOffset);
  const finalDay = new Date(Date.UTC(
    targetMonth.getUTCFullYear(),
    targetMonth.getUTCMonth() + 1,
    0
  )).getUTCDate();
  return toISO(new Date(Date.UTC(
    targetMonth.getUTCFullYear(),
    targetMonth.getUTCMonth(),
    Math.min(date.getUTCDate(), finalDay)
  )));
}

function renderCalendar() {
  const host = $("calendarMonths");
  if (!host) return;

  const firstMonth = monthStart(datePickerState.month);
  const secondMonth = shiftMonth(firstMonth, 1);
  const visibleStart = toISO(firstMonth);
  const visibleEnd = toISO(new Date(Date.UTC(
    secondMonth.getUTCFullYear(),
    secondMonth.getUTCMonth() + 1,
    0
  )));
  const today = hcmToday();
  let focusedDate = datePickerState.focusedDate || datePickerState.start || today;
  if (focusedDate > today || focusedDate < visibleStart || focusedDate > visibleEnd) {
    const startIsVisible = datePickerState.start >= visibleStart &&
      datePickerState.start <= visibleEnd && datePickerState.start <= today;
    focusedDate = startIsVisible ? datePickerState.start : visibleStart;
  }
  datePickerState.focusedDate = focusedDate;
  const accessibleDateFormat = new Intl.DateTimeFormat("vi-VN", {
    weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC"
  });
  $("calendarNext").disabled = toISO(firstMonth) >= toISO(monthStart(parseISO(today)));

  host.innerHTML = [firstMonth, secondMonth].map(month => {
    const year = month.getUTCFullYear();
    const monthIndex = month.getUTCMonth();

    const firstDay = new Date(Date.UTC(year, monthIndex, 1));
    const offset = firstDay.getUTCDay();

    const days = new Date(Date.UTC(
      year,
      monthIndex + 1,
      0
    )).getUTCDate();

    let cells = WEEKDAYS.map(day =>
      `<div class="calendar-weekday">${day}</div>`
    ).join("");

    for (let i = 0; i < offset; i++) {
      cells += "<div></div>";
    }

    for (let day = 1; day <= days; day++) {
      const value = toISO(
        new Date(Date.UTC(year, monthIndex, day))
      );

      const selected =
        value === datePickerState.start ||
        value === datePickerState.end;

      const inRange =
        datePickerState.start &&
        datePickerState.end &&
        value > datePickerState.start &&
        value < datePickerState.end;

      const disabled = value > today;
      const accessibleLabel = accessibleDateFormat.format(parseISO(value));

      cells += `
        <button
          type="button"
          class="calendar-day
            ${selected ? "selected" : ""}
            ${inRange ? "in-range" : ""}"
          data-date="${value}"
          aria-label="${safeText(accessibleLabel)}"
          aria-pressed="${selected ? "true" : "false"}"
          ${value === today ? 'aria-current="date"' : ""}
          tabindex="${value === focusedDate && !disabled ? "0" : "-1"}"
          ${disabled ? "disabled" : ""}
        >${day}</button>
      `;
    }

    return `
      <div class="calendar-month">
        <h4>${monthLabel(month)}</h4>
        <div class="calendar-grid" role="group" aria-label="Các ngày trong tháng">${cells}</div>
      </div>
    `;
  }).join("");

  const selectedStart = $("selectedStart");
  const selectedEnd = $("selectedEnd");

  if (selectedStart) {
    selectedStart.textContent =
      formatVietnamDate(datePickerState.start);
  }

  if (selectedEnd) {
    selectedEnd.textContent =
      formatVietnamDate(datePickerState.end);
  }
}


  // =====================================
  // UPDATE DATE LABEL
  // =====================================

  function updateDateRangeLabel() {
    const labels = {
      today: "Hôm nay",
      yesterday: "Hôm qua",
      today_yesterday: "Hôm nay và hôm qua",
      last7: "7 ngày qua",
      last14: "14 ngày qua",
      last28: "28 ngày qua",
      last30: "30 ngày qua",
      this_week: "Tuần này",
      last_week: "Tuần trước",
      this_month: "Tháng này",
      last_month: "Tháng trước",
      maximum: "Tối đa",
      custom: "Tùy chỉnh"
    };

    const label =
      labels[datePickerState.appliedPreset] || "Tùy chỉnh";

    $("dateRangeText").textContent =
      `${label} · ${formatVietnamDate(datePickerState.appliedStart)} – ` +
      `${formatVietnamDate(datePickerState.appliedEnd)}`;
  }

  function updateActivePreset() {
    document.querySelectorAll("[data-preset]")
      .forEach(item => {
        item.classList.toggle(
          "active",
          item.dataset.preset === datePickerState.appliedPreset
        );
      });
  }

  // =====================================
  // APPLY DATE PRESET
  // =====================================

  function applyDatePreset(preset, autoLoad = true) {
    const dateDropdown = $("dateRangeDropdown");
    const wasOpen = Boolean(dateDropdown && !dateDropdown.classList.contains("hidden"));
    const now = hcmToday();
    const todayDate = parseISO(now);

    let start = now;
    let end = now;

    switch (preset) {
      case "today":
        break;

      case "yesterday":
        start = end = addDays(now, -1);
        break;

      case "today_yesterday":
        start = addDays(now, -1);
        break;

      case "last7":
        start = addDays(now, -6);
        break;

      case "last14":
        start = addDays(now, -13);
        break;

      case "last28":
        start = addDays(now, -27);
        break;

      case "last30":
        start = addDays(now, -29);
        break;

      case "this_week":
        start = addDays(now, -todayDate.getUTCDay());
        break;

      case "last_week": {
        const day = todayDate.getUTCDay();
        end = addDays(now, -day - 1);
        start = addDays(end, -6);
        break;
      }

      case "this_month":
        start = toISO(new Date(Date.UTC(
          todayDate.getUTCFullYear(),
          todayDate.getUTCMonth(),
          1
        )));
        break;

      case "last_month": {
        const firstThisMonth = new Date(Date.UTC(
          todayDate.getUTCFullYear(),
          todayDate.getUTCMonth(),
          1
        ));

        end = addDays(toISO(firstThisMonth), -1);

        const lastMonth = parseISO(end);

        start = toISO(new Date(Date.UTC(
          lastMonth.getUTCFullYear(),
          lastMonth.getUTCMonth(),
          1
        )));
        break;
      }

      case "maximum":
        start = addDays(now, -364);
        break;

      case "custom":
        datePickerState.preset = "custom";
        datePickerState.start = datePickerState.appliedStart;
        datePickerState.end = datePickerState.appliedEnd;
        datePickerState.choosingEnd = false;

        datePickerState.month = monthStart(
          parseISO(datePickerState.start || now)
        );

        datePickerState.focusedDate = datePickerState.start || now;
        renderCalendar();
        updateActivePreset();
        if (wasOpen) focusCalendarDate(datePickerState.focusedDate);
        return;
    }

    datePickerState.start = start;
    datePickerState.end = end;
    datePickerState.preset = preset;
    datePickerState.focusedDate = start;
    datePickerState.choosingEnd = false;
    datePickerState.month = monthStart(parseISO(start));

    datePickerState.appliedStart = start;
    datePickerState.appliedEnd = end;
    datePickerState.appliedPreset = preset;

    $("dateFrom").value = start;
    $("dateTo").value = end;

    $("dateRangeDropdown").classList.add("hidden");
    $("dateRangeButton").setAttribute("aria-expanded", "false");

    renderCalendar();
    updateDateRangeLabel();
    updateActivePreset();
    if (wasOpen) $("dateRangeButton").focus({ preventScroll: true });

    if (autoLoad) {
      loadRows();
    }
  }

  // =====================================
  // INIT DATE PICKER
  // =====================================

  function initDatePicker() {
    const dropdown = $("dateRangeDropdown");
    const dateButton = $("dateRangeButton");
    const calendarMonths = $("calendarMonths");
    const datePresets = document.querySelector(".date-presets");

    if (!dropdown || !dateButton || !calendarMonths) {
      console.error("Không tìm thấy thành phần lịch chọn ngày.");
      return;
    }

    dateButton.setAttribute("aria-expanded", "false");

    function restoreAppliedDateRange() {
      datePickerState.start = datePickerState.appliedStart;
      datePickerState.end = datePickerState.appliedEnd;
      datePickerState.preset = datePickerState.appliedPreset;
      datePickerState.focusedDate = datePickerState.appliedStart;
      datePickerState.choosingEnd = false;
      datePickerState.month = monthStart(parseISO(datePickerState.appliedStart));
      renderCalendar();
      updateDateRangeLabel();
      updateActivePreset();
    }

    dropdown.addEventListener("keydown", event => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      restoreAppliedDateRange();
      dropdown.classList.add("hidden");
      dateButton.setAttribute("aria-expanded", "false");
      dateButton.focus({ preventScroll: true });
    });

    calendarMonths.addEventListener("keydown", event => {
      const button = event.target.closest("button.calendar-day");
      if (!button || button.disabled) return;
      const value = button.dataset.date;
      const current = parseISO(value);
      let next = null;
      switch (event.key) {
        case "ArrowLeft": next = addDays(value, -1); break;
        case "ArrowRight": next = addDays(value, 1); break;
        case "ArrowUp": next = addDays(value, -7); break;
        case "ArrowDown": next = addDays(value, 7); break;
        case "Home": next = addDays(value, -current.getUTCDay()); break;
        case "End": next = addDays(value, 6 - current.getUTCDay()); break;
        case "PageUp": next = shiftCalendarFocusDate(value, event.shiftKey ? -12 : -1); break;
        case "PageDown": next = shiftCalendarFocusDate(value, event.shiftKey ? 12 : 1); break;
        default: return;
      }
      event.preventDefault();
      if (next > hcmToday()) next = hcmToday();
      focusCalendarDate(next);
    });

    // Delegate day clicks once; the calendar markup is rebuilt on navigation.
    calendarMonths.addEventListener("click", event => {
      const button = event.target.closest("button.calendar-day");
      if (!button || !calendarMonths.contains(button)) return;

      event.preventDefault();
      event.stopPropagation();

      if (button.disabled) return;
      selectCalendarDate(button.dataset.date);
    });

    // -------------------------------------
    // MỞ / ĐÓNG LỊCH
    // -------------------------------------

    dateButton.addEventListener("click", event => {
      event.stopPropagation();

      const willOpen = dropdown.classList.contains("hidden");

      if (willOpen) {
        // Hủy ngày tạm chưa áp dụng.
        datePickerState.start = datePickerState.appliedStart;
        datePickerState.end = datePickerState.appliedEnd;
        datePickerState.preset = datePickerState.appliedPreset;
        datePickerState.choosingEnd = false;

        datePickerState.month = monthStart(
          parseISO(datePickerState.appliedStart)
        );

        datePickerState.focusedDate = datePickerState.start || hcmToday();
        renderCalendar();
        updateDateRangeLabel();
        updateActivePreset();

        dropdown.classList.remove("hidden");
        dateButton.setAttribute("aria-expanded", "true");
        focusCalendarDate(datePickerState.focusedDate);
      } else {
        dropdown.classList.add("hidden");
        dateButton.setAttribute("aria-expanded", "false");
      }
    });

    // -------------------------------------
    // LÙI THÁNG
    // -------------------------------------

    $("calendarPrev").addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();

      datePickerState.month = shiftMonth(
        datePickerState.month,
        -1
      );

      renderCalendar();
    });

    // -------------------------------------
    // TIẾN THÁNG
    // -------------------------------------

    $("calendarNext").addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();

      datePickerState.month = shiftMonth(
        datePickerState.month,
        1
      );

      renderCalendar();
    });

    // -------------------------------------
    // CLICK PRESET
    // Áp dụng ngay và tải dữ liệu.
    // -------------------------------------

    if (datePresets) {
      datePresets.addEventListener("click", event => {
        const button = event.target.closest("[data-preset]");
        if (!button) return;

        event.preventDefault();
        event.stopPropagation();

        const preset = button.dataset.preset;

        if (preset === "custom") {
          applyDatePreset("custom", false);
          return;
        }

        applyDatePreset(preset, true);
      });
    }

    // -------------------------------------
    // CLICK NGÀY TRÊN LỊCH
    // Chỉ chọn ngày tạm.
    // -------------------------------------


    // -------------------------------------
    // NÚT ÁP DỤNG NGÀY TÙY CHỈNH
    // -------------------------------------

    $("dateRangeApply").addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();

      const start = datePickerState.start;
      const end = datePickerState.end;

      if (!start || !end) {
        showNotice(
          "Hãy chọn đủ ngày bắt đầu và ngày kết thúc.",
          "warning"
        );
        return;
      }

      if (start > end) {
        showNotice(
          "Ngày bắt đầu không được lớn hơn ngày kết thúc.",
          "warning"
        );
        return;
      }

      if (end > hcmToday()) {
        showNotice(
          "Ngày kết thúc không được lớn hơn ngày hiện tại.",
          "warning"
        );
        return;
      }

      // Ghi nhận khoảng ngày đã áp dụng.
      datePickerState.appliedStart = start;
      datePickerState.appliedEnd = end;
      datePickerState.appliedPreset = "custom";

      datePickerState.start = start;
      datePickerState.end = end;
      datePickerState.preset = "custom";
      datePickerState.choosingEnd = false;

      $("dateFrom").value = start;
      $("dateTo").value = end;

      dropdown.classList.add("hidden");
      dateButton.setAttribute("aria-expanded", "false");
      updateDateRangeLabel();
      updateActivePreset();
      dateButton.focus({ preventScroll: true });

      // Chỉ tải dữ liệu một lần tại đây.
      loadRows();
    });

    // -------------------------------------
    // CLICK RA NGOÀI LỊCH
    // -------------------------------------

    document.addEventListener("click", event => {
      const target = event.target;

      // Quan trọng:
      // Không chỉ kiểm tra .date-field.
      // Kiểm tra trực tiếp nút mở lịch và vùng dropdown.
      const clickedDateButton = dateButton.contains(target);
      const clickedDropdown = dropdown.contains(target);
      const clickedPresets =
        datePresets && datePresets.contains(target);

      if (
        clickedDateButton ||
        clickedDropdown ||
        clickedPresets
      ) {
        return;
      }

      if (!dropdown.classList.contains("hidden")) {
        // Khôi phục ngày đã áp dụng nếu người dùng bỏ lịch.
        datePickerState.start = datePickerState.appliedStart;
        datePickerState.end = datePickerState.appliedEnd;
        datePickerState.preset = datePickerState.appliedPreset;
        datePickerState.choosingEnd = false;

        dropdown.classList.add("hidden");
        dateButton.setAttribute("aria-expanded", "false");

        renderCalendar();
        updateDateRangeLabel();
        updateActivePreset();
      }
    });

    // -------------------------------------
    // KHỞI TẠO MẶC ĐỊNH 7 NGÀY
    // Không tải dữ liệu tại đây.
    // -------------------------------------

    applyDatePreset("last7", false);
  }

  // =====================================
  // CONCURRENT WORKER
  // =====================================

  let wakeLoadRowsWorkerPool = null;

  async function Limit(
    items,
    limit,
    worker,
    shouldContinue = null,
    canStart = null,
    onWake = null
  ) {
    let index = 0;
    const waiters = new Set();

    const wakeWaiters = () => {
      if (!waiters.size) return;
      const pending = Array.from(waiters);
      waiters.clear();
      for (const resolve of pending) resolve();
    };

    if (onWake) onWake(wakeWaiters);

    try {
      const workers = Array.from(
        { length: Math.min(limit, items.length) },
        async () => {
          while (
            index < items.length &&
            (!shouldContinue || shouldContinue())
          ) {
            const current = index;
            if (canStart && !canStart(current)) {
              await new Promise(resolve => waiters.add(resolve));
              continue;
            }

            if (
              index >= items.length ||
              (shouldContinue && !shouldContinue())
            ) {
              break;
            }

            index++;
            await worker(items[current], current);
          }
        }
      );

      await Promise.all(workers);
    } finally {
      wakeWaiters();
      if (onWake) onWake(null);
    }
  }

  // =====================================
  // LOAD EXACT REACH FROM META
  // =====================================

  async function fetchReach(
    accountId,
    since,
    until,
    level = "account",
    filterField = null,
    filterId = null
  ) {
    const response = await fetch(REACH_API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        account_id: String(accountId),
        since,
        until,
        level,
        ...(filterField && filterId
          ? {
              filter_field: filterField,
              filter_id: String(filterId)
            }
          : {})
      })
    });

    const result = await response.json();

    if (!response.ok || !result.success) {
      throw new Error(result.error || `HTTP ${response.status}`);
    }

    return Number(result.reach) || 0;
  }

  async function loadReachForSelection(
    accounts,
    since,
    until,
    version
  ) {
    state.reach = null;
    state.reachError = null;

    if (!accounts.length) {
      state.reach = 0;
      return;
    }

    let totalReach = 0;
    const errors = [];

    // Keep every account request in this Reach batch on the same hierarchy
    // snapshot, even if the user changes the Ads Manager selection mid-flight.
    const viewMode = state.viewMode;
    const selectedLevel = state.level;
    const selectedCampaignId = state.selectedCampaignId;
    const selectedAdsetId = state.selectedAdsetId;

    let level = "account";
    let filterField = null;
    let filterId = null;

    if (
      viewMode === "manager" &&
      selectedLevel === "adset" &&
      selectedCampaignId
    ) {
      level = "campaign";
      filterField = "campaign.id";
      filterId = selectedCampaignId;
    }

    if (
      viewMode === "manager" &&
      selectedLevel === "ad" &&
      selectedAdsetId
    ) {
      level = "adset";
      filterField = "adset.id";
      filterId = selectedAdsetId;
    }

    await Limit(accounts, REACH_CONCURRENCY, async account => {
      if (version !== state.loadVersion) return;

      try {
        const value = await fetchReach(
          account.account_id,
          since,
          until,
          level,
          filterField,
          filterId
        );

        if (version !== state.loadVersion) return;
        totalReach += value;
      } catch (error) {
        if (version === state.loadVersion) {
          errors.push(
            `${account.account_id}: ${error.message}`
          );
        }
      }
    }, () => version === state.loadVersion);

    if (version !== state.loadVersion) return;

    state.reach = errors.length === accounts.length
      ? null
      : totalReach;

    state.reachError = errors.length
      ? errors.join(" | ")
      : null;
  }

  // =====================================
  // LOAD ACCOUNT MONTH
  // =====================================

  function trimAccountMonthCache() {
    if (
      state.cache.size <= MAX_CACHED_MONTH_FILES &&
      state.cacheRowCount <= MAX_CACHED_MONTH_ROWS
    ) return;

    // Cache entries own their Campaign indexes as well as the parsed rows.
    // Never evict in-flight requests: concurrent loadRows() jobs may still be
    // awaiting their promise. Remove associated indexes before dropping rows.
    // Subtract the full payload size when an entry leaves the cache.
    for (const [key, entry] of state.cache) {
      if (
        state.cache.size <= MAX_CACHED_MONTH_FILES &&
        state.cacheRowCount <= MAX_CACHED_MONTH_ROWS
      ) break;
      if (!entry.resolved) continue;

      clearManagerChildIndexesForMonth(entry);
      state.cache.delete(key);
      state.cacheRowCount = Math.max(
        0,
        state.cacheRowCount - entry.rowCount
      );
    }
  }

  async function loadAccountMonth(accountId, month, forceReload = false) {
    const key = `${accountId}/${month}`;
    const cached = state.cache.get(key);

    if (cached) {
      // Refresh insertion order to implement least-recently-used eviction.
      state.cache.delete(key);
      state.cache.set(key, cached);
      return {
        rows: await cached.promise,
        cacheEntry: cached
      };
    }

    const entry = {
      key,
      promise: null,
      resolved: false,
      rowCount: 0,
      managerChildIndexes: new Map(),
      levelDayCounts: null,
      // Pairwise [start,end) row spans for each calendar day, only when the
      // monthly payload is valid and date-sorted. This is a compact index:
      // 64 signed 32-bit slots, with no retained per-row objects.
      dateDayRanges: null
    };
    entry.promise = fetchJSON(
      new URL(
        `ads/${encodeURIComponent(accountId)}/${month}.json`,
        DATA_ROOT
      ),
      forceReload ? "reload" : "default"
    ).then(payload => {
      if (!payload || !Array.isArray(payload.data)) {
        throw new Error(`File ${key} không có mảng data hợp lệ.`);
      }

      const rows = payload.data;
      entry.rowCount = rows.length;
      if (rows.length >= DENSE_DAILY_DEDUPE_MIN_ROWS) {
        entry.levelDayCounts = Object.create(null);
      }
      const monthPrefix = `${month}-`;
      const dateDayRanges = new Int32Array(64);
      dateDayRanges.fill(-1);
      let dateDayRangesSafe = true;
      let previousDateStart = "";

      // Compact each freshly parsed row in place. During the same pass,
      // record a tiny day-to-row-span index. Backend month files are sorted
      // by date; any malformed, cross-month or out-of-order row disables the
      // index so the established full scan remains the safe fallback.
      for (let index = 0; index < rows.length; index++) {
        const row = rows[index];
        if (row && typeof row === "object") {
          if (dateDayRangesSafe) {
            const dateStart = row.date_start;
            if (
              typeof dateStart !== "string" ||
              dateStart.length !== 10 ||
              !dateStart.startsWith(monthPrefix)
            ) {
              dateDayRangesSafe = false;
            } else {
              const dayTens = dateStart.charCodeAt(8) - 48;
              const dayOnes = dateStart.charCodeAt(9) - 48;
              const day = dayTens * 10 + dayOnes;
              if (
                dayTens < 0 || dayTens > 9 ||
                dayOnes < 0 || dayOnes > 9 ||
                day < 1 || day > 31 ||
                (previousDateStart && dateStart < previousDateStart)
              ) {
                dateDayRangesSafe = false;
              } else {
                const offset = day * 2;
                if (dateDayRanges[offset] === -1) {
                  dateDayRanges[offset] = index;
                }
                dateDayRanges[offset + 1] = index + 1;
                previousDateStart = dateStart;
              }
            }
          }

          if (
            entry.levelDayCounts &&
            (row.level === "campaign" || row.level === "adset" || row.level === "ad") &&
            typeof row.date_start === "string" &&
            row.date_start.length === 10 &&
            row.date_start.startsWith(monthPrefix)
          ) {
            const dayTens = row.date_start.charCodeAt(8) - 48;
            const dayOnes = row.date_start.charCodeAt(9) - 48;
            const day = dayTens * 10 + dayOnes;
            if (
              dayTens >= 0 && dayTens <= 9 &&
              dayOnes >= 0 && dayOnes <= 9 &&
              day >= 1 && day <= 31
            ) {
              let counts = entry.levelDayCounts[row.level];
              if (!counts) {
                counts = new Uint32Array(32);
                entry.levelDayCounts[row.level] = counts;
              }
              counts[day]++;
            }
          }
          rows[index] = compactInsightRow(row);
        }
      }

      entry.dateDayRanges = dateDayRangesSafe ? dateDayRanges : null;
      entry.resolved = true;
      // A force Refresh may have cleared or replaced this in-flight entry.
      // Its rows still satisfy existing waiters, but only the current cache
      // owner may change the shared row budget or trigger LRU eviction.
      if (state.cache.get(key) === entry) {
        state.cacheRowCount += entry.rowCount;
        trimAccountMonthCache();
      }
      return rows;
    }).catch(error => {
      if (state.cache.get(key) === entry) {
        state.cache.delete(key);
        if (entry.resolved) {
          state.cacheRowCount = Math.max(
            0,
            state.cacheRowCount - entry.rowCount
          );
        }
      }
      throw error;
    });

    state.cache.set(key, entry);
    trimAccountMonthCache();
    return {
      rows: await entry.promise,
      cacheEntry: entry
    };
  }

  // =====================================
  // OBJECT ID
  // =====================================

  // Insight rows are immutable after loading. Cache the object ID because
  // record-key creation and object aggregation both resolve it repeatedly.
  const rowObjectIdCache = new WeakMap();

  function getObjectId(row) {
    if (!row || typeof row !== "object") return "";

    let objectId = rowObjectIdCache.get(row);
    if (objectId !== undefined) return objectId;

    if (row.level === "campaign") {
      objectId = String(row.campaign_id || "").trim();
    } else if (row.level === "adset") {
      objectId = String(row.adset_id || "").trim();
    } else if (row.level === "ad") {
      objectId = String(row.ad_id || "").trim();
    } else {
      objectId = "";
    }

    rowObjectIdCache.set(row, objectId);
    return objectId;
  }

  // =====================================
  // FILTER HIERARCHY
  // =====================================

  // Loaded insight rows are immutable; cache hierarchy IDs because
  // the same rows are checked repeatedly during account/month loading.
  const rowCampaignIdCache = new WeakMap();
  const rowAdsetIdCache = new WeakMap();

  function getRowCampaignId(row) {
    if (!row || typeof row !== "object") return "";
    let value = rowCampaignIdCache.get(row);
    if (value !== undefined) return value;
    value = String(row.campaign_id || "");
    rowCampaignIdCache.set(row, value);
    return value;
  }

  function getRowAdsetId(row) {
    if (!row || typeof row !== "object") return "";
    let value = rowAdsetIdCache.get(row);
    if (value !== undefined) return value;
    value = String(row.adset_id || "");
    rowAdsetIdCache.set(row, value);
    return value;
  }

  function createHierarchyMatcher(
    level,
    campaignIdValue,
    adsetIdValue
  ) {
    // Resolve the selected hierarchy once per load, not once per source row.
    // The resulting predicate also gives each load a stable selection snapshot
    // if the user changes levels while an earlier request is still resolving.
    const campaignId = campaignIdValue ? String(campaignIdValue) : "";
    const adsetId = adsetIdValue ? String(adsetIdValue) : "";

    if (level === "campaign") return () => true;

    if (level === "adset") {
      return campaignId
        ? row => getRowCampaignId(row) === campaignId
        : () => true;
    }

    if (level === "ad") {
      if (!campaignId && !adsetId) return () => true;
      if (!campaignId) {
        return row => getRowAdsetId(row) === adsetId;
      }
      if (!adsetId) {
        return row => getRowCampaignId(row) === campaignId;
      }
      return row =>
        getRowCampaignId(row) === campaignId &&
        getRowAdsetId(row) === adsetId;
    }

    return () => true;
  }

  // =====================================
  // LOAD DATA
  // =====================================

  function prefersDateFirstDedupeIndex(
    rows,
    accountId,
    level,
    candidateIndexes = null
  ) {
    // Choose the orientation with fewer outer groups. A two-row decision is
    // too eager for mixed payloads where the first object has multiple dates
    // but almost every later object appears only once.
    const objectKeys = new Set();
    const dateKeys = new Set();
    const hasCandidates = Array.isArray(candidateIndexes);
    const candidateCount = hasCandidates
      ? candidateIndexes.length
      : rows.length;
    let inspected = 0;

    for (let index = 0; index < candidateCount; index++) {
      const row = rows[
        hasCandidates ? candidateIndexes[index] : index
      ];
      if (!row || typeof row !== "object" || !row.date_start) continue;
      if (
        !hasCandidates &&
        (
          row.level !== level ||
          getRowAccountId(row) !== accountId
        )
      ) continue;

      const objectId = getObjectId(row);
      const dateStart = String(row.date_start || "").trim();
      if (!objectId || !dateStart) continue;

      objectKeys.add(objectId);
      dateKeys.add(dateStart);
      inspected++;
      if (inspected >= 32) break;
    }

    // Date-first uses one inner Map per date; object-first uses one per
    // object. Ties retain the historical object-first fallback.
    return dateKeys.size < objectKeys.size;
  }

  // Retain child rows for the most recently opened Campaign in each
  // account/month cache entry. This avoids allocating a full-file hierarchy
  // index during the initial Campaign table load.
  function createManagerChildIndex(
    rows,
    accountId,
    campaignId,
    firstDay,
    lastDay,
    dateDayRanges
  ) {
    const usesDateSpans = Boolean(dateDayRanges);
    const index = {
      accountId,
      campaignId,
      // Without a validated day-span index, the child list contains all dates
      // and can be reused for any range. With one, the day bounds are part of
      // the per-month cache key because only those date spans were visited.
      firstDay: usesDateSpans ? firstDay : 0,
      lastDay: usesDateSpans ? lastDay : 0,
      adsetRows: [],
      adsByAdset: new Map(),
      rowIndexCount: 0
    };

    const addChildRow = rowIndex => {
      const row = rows[rowIndex];
      if (
        !row ||
        typeof row !== "object" ||
        getRowAccountId(row) !== accountId ||
        !row.date_start ||
        !getObjectId(row) ||
        getRowCampaignId(row) !== campaignId
      ) return;

      if (row.level === "adset") {
        index.adsetRows.push(rowIndex);
        index.rowIndexCount++;
        return;
      }

      if (row.level !== "ad") return;
      const adsetId = getRowAdsetId(row);
      if (!adsetId) return;

      let adsetRows = index.adsByAdset.get(adsetId);
      if (!adsetRows) {
        adsetRows = [];
        index.adsByAdset.set(adsetId, adsetRows);
      }
      adsetRows.push(rowIndex);
      index.rowIndexCount++;
    };

    if (usesDateSpans) {
      // Monthly rows are date-sorted when dateDayRanges is present. Visit only
      // the selected dates, retaining source order for stable table output.
      for (let day = firstDay; day <= lastDay; day++) {
        const offset = day * 2;
        const rangeStart = dateDayRanges[offset];
        const rangeEnd = dateDayRanges[offset + 1];
        if (rangeStart < 0 || rangeEnd <= rangeStart) continue;

        for (let rowIndex = rangeStart; rowIndex < rangeEnd; rowIndex++) {
          addChildRow(rowIndex);
        }
      }
    } else {
      // Legacy, malformed or unsorted month files keep the fully compatible
      // original scan and are not cached against a particular date range.
      for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
        addChildRow(rowIndex);
      }
    }

    return index;
  }

  // The global LRU bounds all Campaign indexes across every cached month.
  // Each month entry owns the corresponding indexes so a month eviction can
  // release them immediately without retaining its source rows through the LRU.
  function removeManagerChildIndex(globalKey, record) {
    if (state.managerChildIndexCache.get(globalKey) !== record) return;

    state.managerChildIndexCache.delete(globalKey);
    if (
      record.cacheEntry?.managerChildIndexes?.get(record.localKey) === record
    ) {
      record.cacheEntry.managerChildIndexes.delete(record.localKey);
    }
    state.managerChildIndexRowCount = Math.max(
      0,
      state.managerChildIndexRowCount - record.rowCount
    );
  }

  function clearManagerChildIndexesForMonth(cacheEntry) {
    const indexes = cacheEntry?.managerChildIndexes;
    if (!indexes?.size) return;

    for (const [localKey, record] of indexes) {
      if (state.managerChildIndexCache.get(record.globalKey) === record) {
        state.managerChildIndexCache.delete(record.globalKey);
        state.managerChildIndexRowCount = Math.max(
          0,
          state.managerChildIndexRowCount - record.rowCount
        );
      }
      indexes.delete(localKey);
    }
  }

  function trimManagerChildIndexCache() {
    while (
      state.managerChildIndexCache.size > MAX_MANAGER_CHILD_INDEXES ||
      state.managerChildIndexRowCount > MAX_MANAGER_CHILD_INDEX_ROWS
    ) {
      const oldest = state.managerChildIndexCache.entries().next().value;
      if (!oldest) break;
      removeManagerChildIndex(oldest[0], oldest[1]);
    }
  }

  // Explicitly release all child indexes when leaving Ads Manager or changing
  // accounts. Switching Campaigns within the same account keeps a small LRU
  // so returning to a recent Campaign does not scan the month again.
  function clearAllManagerChildIndexes() {
    for (const record of state.managerChildIndexCache.values()) {
      if (
        record.cacheEntry?.managerChildIndexes?.get(record.localKey) === record
      ) {
        record.cacheEntry.managerChildIndexes.delete(record.localKey);
      }
    }
    state.managerChildIndexCache.clear();
    state.managerChildIndexRowCount = 0;
  }

  function getManagerChildIndex(
    rows,
    accountId,
    campaignId,
    firstDay,
    lastDay,
    cacheEntry
  ) {
    const dateDayRanges = cacheEntry?.dateDayRanges || null;
    const indexFirstDay = dateDayRanges ? firstDay : 0;
    const indexLastDay = dateDayRanges ? lastDay : 0;
    const localKey = JSON.stringify([
      campaignId,
      indexFirstDay,
      indexLastDay
    ]);
    const globalKey = cacheEntry
      ? cacheEntry.key + "|" + localKey
      : "";
    const cached = cacheEntry?.managerChildIndexes?.get(localKey);

    if (
      cached &&
      state.managerChildIndexCache.get(globalKey) === cached &&
      cached.index.accountId === accountId
    ) {
      // Refresh recency in O(1), preserving independent indexes for the other
      // Campaigns that are still inside the bounded working set.
      state.managerChildIndexCache.delete(globalKey);
      state.managerChildIndexCache.set(globalKey, cached);
      return cached.index;
    }

    if (cached) {
      cacheEntry.managerChildIndexes.delete(localKey);
    }

    const index = createManagerChildIndex(
      rows,
      accountId,
      campaignId,
      firstDay,
      lastDay,
      dateDayRanges
    );

    // An entry may have been evicted by another concurrent month load while
    // this job was waiting. Do not let the child-index LRU retain its rows.
    if (
      cacheEntry &&
      state.cache.get(cacheEntry.key) === cacheEntry &&
      index.rowIndexCount <= MAX_MANAGER_CHILD_INDEX_ROWS
    ) {
      const record = {
        globalKey,
        localKey,
        cacheEntry,
        index,
        rowCount: index.rowIndexCount
      };
      cacheEntry.managerChildIndexes.set(localKey, record);
      state.managerChildIndexCache.set(globalKey, record);
      state.managerChildIndexRowCount += record.rowCount;
      trimManagerChildIndexCache();
    }

    return index;
  }

  function getManagerCandidateRowIndexes(index, level, adsetId) {
    if (level === "adset") return index.adsetRows;
    if (level === "ad") return index.adsByAdset.get(adsetId) || [];
    return null;
  }

  async function loadRows(forceReload = false) {
    const version = ++state.loadVersion;
    // A newer selection must release workers waiting behind the previous
    // selection's ordered-summary backpressure gate.
    if (wakeLoadRowsWorkerPool) {
      const wake = wakeLoadRowsWorkerPool;
      wakeLoadRowsWorkerPool = null;
      wake();
    }
    const start = $("dateFrom").value;
    const end = $("dateTo").value;
    const activeAccounts = getActiveAccounts();
    const loadLevel = state.level;
    const isDashboardLoad = state.viewMode === "dashboard";
    const loadSignature = JSON.stringify({
      start,
      end,
      viewMode: state.viewMode,
      level: loadLevel,
      accountIds: activeAccounts.map(account =>
        normalizeAccountId(account.account_id)
      ),
      campaignId: state.selectedCampaignId || null,
      adsetId: state.selectedAdsetId || null
    });
    const hasReusableSummary = isDashboardLoad
      ? state.dashboardMetrics !== null
      : Array.isArray(state.managerAggregates) &&
        state.managerMetrics !== null;

    // Applying the exact same selection again does not require another
    // 120k-row scan or monthly-file fetch. The dedicated Refresh action
    // passes forceReload=true to deliberately bypass this fast path.
    if (
      !forceReload &&
      start && end && start <= end && activeAccounts.length &&
      state.lastLoadSignature === loadSignature &&
      hasReusableSummary
    ) {
      hideNotice();
      loadReachForSelection(activeAccounts, start, end, version).then(() => {
        if (version !== state.loadVersion) return;
        renderKPIs(
          state.rows,
          isDashboardLoad ? state.dashboardMetrics : state.managerMetrics
        );
      });
      return;
    }

    state.lastLoadSignature = null;

    // Release the previous view's detailed source rows before the next
    // account/range load starts. The Manager view rebuilds its aggregates.
    state.rows = [];
    tableSearchMatchCache = null;
    state.filteredRowCount = 0;
    state.dashboardMetrics = null;
    state.managerAggregates = null;
    state.managerMetrics = null;
    state.aggregateCache = {
      sourceRows: null,
      level: null,
      accountId: null,
      value: null
    };

    // A genuinely new selection no longer needs the previous Chart.js
    // instances or their date-series arrays. Keep charts intact on the
    // same-selection summary fast path above.
    destroyCharts();
    const spendChartHost = $("spendCharts");
    if (spendChartHost) spendChartHost.replaceChildren();

    state.loading = true;

    $("refreshBtn").disabled = true;
    $("loading").classList.remove("hidden");
    $("dashboard").classList.add("hidden");

    hideNotice();

    try {
      if (!start || !end || start > end) {
        throw new Error("Khoảng ngày không hợp lệ.");
      }

      if (!activeAccounts.length) {
        throw new Error(
          state.viewMode === "dashboard"
            ? "Vui lòng chọn ít nhất một tài khoản."
            : "Vui lòng chọn một tài khoản quảng cáo."
        );
      }

      const months = monthKeys(start, end);
      const monthJobs = months.map(month => {
        const year = Number(month.slice(0, 4));
        const monthNumber = Number(month.slice(5, 7));
        const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
        const firstDay = start.slice(0, 7) === month
          ? Number(start.slice(8, 10))
          : 1;
        const lastDay = end.slice(0, 7) === month
          ? Number(end.slice(8, 10))
          : daysInMonth;
        return {
          month,
          firstDay,
          lastDay,
          isFullMonth: firstDay === 1 && lastDay === daysInMonth
        };
      });

      const jobs = activeAccounts.flatMap(account =>
        monthJobs.map(monthJob => ({
          account,
          ...monthJob
        }))
      );

      const matchesSelectedHierarchy = createHierarchyMatcher(
        loadLevel,
        state.selectedCampaignId,
        state.selectedAdsetId
      );
      // Dashboard and Manager summaries are merged in deterministic job order.
      // In-order Dashboard jobs write directly into the final KPI/chart summary;
      // only out-of-order jobs need a temporary month summary while they wait.
      const dashboardPendingSummaries = isDashboardLoad ? new Map() : null;
      let combinedDashboard = null;
      let nextDashboardSummaryIndex = 0;
      const managerPendingSummaries = isDashboardLoad ? null : new Map();
      const combinedManager = isDashboardLoad ? null : createEmptyManagerJobSummary();
      let nextManagerSummaryIndex = 0;
      const errors = [];

      let completed = 0;
      let wakeOrderedSummaryWorkers = null;

      await Limit(
        jobs,
        CONCURRENCY,
        async (job, jobIndex) => {
        let dashboardJobSummary = null;
        let managerJobSummary = null;
        let mergeManagerJobDirectly = false;
        try {
          const loadedMonth = await loadAccountMonth(
            job.account.account_id,
            job.month,
            forceReload
          );
          const data = loadedMonth.rows;

          // A newer selection may have replaced this load while the file
          // request was in flight. Do not scan, deduplicate, or summarize its
          // rows when the result can no longer be displayed.
          if (version !== state.loadVersion) return;

          // There is no await after this point in the task. Manager's next
          // expected job can update its final Map; Dashboard jobs produce
          // month-local summaries that are merged in original account/month order.
          mergeManagerJobDirectly =
            !isDashboardLoad && jobIndex === nextManagerSummaryIndex;

          // One worker task owns exactly one account/month file. Checking the
          // requested account also prevents a bad row from another active
          // account from leaking into all-account Dashboard totals.
          const jobAccountId = normalizeAccountId(job.account.account_id);
          // Each file contains one account and one insight level. The optional
          // per-level/day counts were collected during compaction, so choosing
          // a dense index does not require another scan of the source file.
          // Partial months and low-volume levels keep the existing adaptive Maps.
          const selectedCampaignId = state.selectedCampaignId || "";
          const selectedAdsetId = state.selectedAdsetId || "";
          const childIndex = loadLevel !== "campaign" && selectedCampaignId
            ? getManagerChildIndex(
                data,
                jobAccountId,
                selectedCampaignId,
                job.firstDay,
                job.lastDay,
                loadedMonth.cacheEntry
              )
            : null;
          const candidateIndexes = childIndex
            ? getManagerCandidateRowIndexes(
                childIndex,
                loadLevel,
                selectedAdsetId
              )
            : null;
          const levelDayCounts = loadedMonth.cacheEntry.levelDayCounts?.[loadLevel];
          let selectedLevelRows = 0;
          if (job.isFullMonth && levelDayCounts) {
            for (let day = job.firstDay; day <= job.lastDay; day++) {
              selectedLevelRows += levelDayCounts[day];
            }
          }
          // Dense arrays help only when the current adaptive detector selects
          // object-first indexing. Date-first files already use a compact set
          // of per-date Maps and benchmark neutral/slower with day arrays.
          const dateFirstDedupe = prefersDateFirstDedupeIndex(
            data,
            jobAccountId,
            loadLevel,
            candidateIndexes
          );
          const useDenseDailyDedupe =
            job.isFullMonth &&
            selectedLevelRows >= DENSE_DAILY_DEDUPE_MIN_ROWS &&
            !dateFirstDedupe;
          const denseMonthPrefix = `${job.month}-`;
          const denseDailyDedupeIndex = useDenseDailyDedupe ? new Map() : null;
          const denseDailyFallbackIndex = useDenseDailyDedupe ? new Map() : null;
          const jobDedupeIndex = useDenseDailyDedupe ? null : new Map();
          const jobRows = [];
          // For a partial month without a campaign-child index, visit only
          // the contiguous row spans for the requested days. The index is
          // available only for valid, date-sorted monthly files; unusual
          // legacy files and hierarchy-filtered jobs retain the full path.
          const dateDayRanges = loadedMonth.cacheEntry.dateDayRanges;
          const useDateDayRanges = Boolean(
            !candidateIndexes &&
            !job.isFullMonth &&
            dateDayRanges
          );
          const selectedDateRanges = useDateDayRanges ? [] : null;
          if (selectedDateRanges) {
            for (let day = job.firstDay; day <= job.lastDay; day++) {
              const offset = day * 2;
              const rangeStart = dateDayRanges[offset];
              const rangeEnd = dateDayRanges[offset + 1];
              if (rangeStart >= 0 && rangeEnd > rangeStart) {
                selectedDateRanges.push([rangeStart, rangeEnd]);
              }
            }
          }

          let candidateCount = candidateIndexes
            ? candidateIndexes.length
            : data.length;
          let useSelectedDateRanges = Boolean(selectedDateRanges);
          if (selectedDateRanges) {
            let selectedRowCount = 0;
            for (const range of selectedDateRanges) {
              selectedRowCount += range[1] - range[0];
            }
            // On near-full ranges the extra cursor work is not worthwhile.
            if (selectedRowCount < data.length * 0.9) {
              candidateCount = selectedRowCount;
            } else {
              useSelectedDateRanges = false;
            }
          }

          let selectedRangeIndex = 0;
          let nextSelectedRowIndex = selectedDateRanges?.[0]?.[0] ?? 0;
          for (let candidatePosition = 0; candidatePosition < candidateCount; candidatePosition++) {
            let rowIndex;
            if (candidateIndexes) {
              rowIndex = candidateIndexes[candidatePosition];
            } else if (useSelectedDateRanges) {
              while (
                selectedRangeIndex < selectedDateRanges.length &&
                nextSelectedRowIndex >= selectedDateRanges[selectedRangeIndex][1]
              ) {
                selectedRangeIndex++;
                if (selectedRangeIndex < selectedDateRanges.length) {
                  nextSelectedRowIndex = selectedDateRanges[selectedRangeIndex][0];
                }
              }
              rowIndex = nextSelectedRowIndex++;
            } else {
              rowIndex = candidatePosition;
            }
            const row = data[rowIndex];
            if (!row || typeof row !== "object") continue;

            const accountId = getRowAccountId(row);
            if (accountId !== jobAccountId) continue;
            if (!row.date_start) continue;

            if (row.date_start < start || row.date_start > end) {
              continue;
            }

            if (row.level !== loadLevel) continue;
            if (!matchesSelectedHierarchy(row)) continue;

            const objectId = getObjectId(row);
            const dateStart = String(row.date_start || "").trim();
            if (!objectId || !dateStart) continue;

            if (useDenseDailyDedupe) {
              const isMonthDate =
                dateStart.length === 10 &&
                dateStart.startsWith(denseMonthPrefix);
              const dayTens = isMonthDate ? dateStart.charCodeAt(8) - 48 : -1;
              const dayOnes = isMonthDate ? dateStart.charCodeAt(9) - 48 : -1;
              const dayOfMonth = dayTens * 10 + dayOnes;
              if (
                isMonthDate &&
                dayTens >= 0 && dayTens <= 9 &&
                dayOnes >= 0 && dayOnes <= 9 &&
                dayOfMonth >= 1 && dayOfMonth <= 31
              ) {
                let dayIndexes = denseDailyDedupeIndex.get(objectId);
                if (!dayIndexes) {
                  dayIndexes = new Array(32);
                  denseDailyDedupeIndex.set(objectId, dayIndexes);
                }
                const existingIndex = dayIndexes[dayOfMonth];
                if (existingIndex === undefined) {
                  dayIndexes[dayOfMonth] = jobRows.length;
                  jobRows.push(row);
                } else {
                  jobRows[existingIndex] = row;
                }
              } else {
                // Keep malformed/cross-month rows isolated from day slots.
                let dates = denseDailyFallbackIndex.get(objectId);
                if (!dates) {
                  dates = new Map();
                  denseDailyFallbackIndex.set(objectId, dates);
                }
                const existingIndex = dates.get(dateStart);
                if (existingIndex === undefined) {
                  dates.set(dateStart, jobRows.length);
                  jobRows.push(row);
                } else {
                  jobRows[existingIndex] = row;
                }
              }
            } else {
              const outerKey = dateFirstDedupe ? dateStart : objectId;
              const innerKey = dateFirstDedupe ? objectId : dateStart;
              let innerIndex = jobDedupeIndex.get(outerKey);
              if (!innerIndex) {
                innerIndex = new Map();
                jobDedupeIndex.set(outerKey, innerIndex);
              }

              // Last row wins without changing the first occurrence's position.
              const existingIndex = innerIndex.get(innerKey);
              if (existingIndex === undefined) {
                innerIndex.set(innerKey, jobRows.length);
                jobRows.push(row);
              } else {
                jobRows[existingIndex] = row;
              }
            }
          }

          if (jobRows.length) {
            if (isDashboardLoad) {
              dashboardJobSummary = collectDashboardMetrics(jobRows);
            } else if (mergeManagerJobDirectly) {
              // Preserve per-month KPI summation order, but reuse the final
              // object Map. This avoids allocating one temporary aggregate row
              // per campaign and then merging it immediately into the target.
              const directSummary = {
                groups: combinedManager.groups,
                metrics: createEmptyManagerMetrics()
              };
              const actionMetrics = { results: 0, lead_results: 0 };
              for (const row of jobRows) {
                addManagerJobSummaryRow(
                  directSummary,
                  row,
                  actionMetrics
                );
              }
              mergeManagerMetrics(
                combinedManager.metrics,
                directSummary.metrics
              );
            } else {
              managerJobSummary = createManagerJobSummary(jobRows);
            }
          }

          // Release month-local row references before the next worker task.
          jobRows.length = 0;
          jobDedupeIndex?.clear();
          denseDailyDedupeIndex?.clear();
          denseDailyFallbackIndex?.clear();
        } catch (error) {
          if (version === state.loadVersion) {
            errors.push(
              `${job.account.name || job.account.account_id}/` +
              `${job.month}: ${error.message}`
            );
          }
        }

        if (version !== state.loadVersion) return;

        if (isDashboardLoad) {
          if (jobIndex === nextDashboardSummaryIndex) {
            if (dashboardJobSummary) {
              combinedDashboard = combinedDashboard
                ? mergeDashboardMetrics(combinedDashboard, dashboardJobSummary)
                : dashboardJobSummary;
            }
            // Empty and failed jobs still advance the ordered merge cursor.
            nextDashboardSummaryIndex++;
          } else {
            dashboardPendingSummaries.set(jobIndex, dashboardJobSummary);
          }
          while (dashboardPendingSummaries.has(nextDashboardSummaryIndex)) {
            const nextSummary = dashboardPendingSummaries.get(nextDashboardSummaryIndex);
            dashboardPendingSummaries.delete(nextDashboardSummaryIndex);
            if (nextSummary) {
              combinedDashboard = combinedDashboard
                ? mergeDashboardMetrics(combinedDashboard, nextSummary)
                : nextSummary;
            }
            nextDashboardSummaryIndex++;
          }
        } else {
          if (jobIndex === nextManagerSummaryIndex) {
            // The expected job was already applied directly above. A failed
            // or empty expected job also advances the sequence with no data.
            nextManagerSummaryIndex++;
          } else {
            // Only out-of-order jobs retain a temporary monthly summary.
            managerPendingSummaries.set(
              jobIndex,
              managerJobSummary || createEmptyManagerJobSummary()
            );
          }
          while (managerPendingSummaries.has(nextManagerSummaryIndex)) {
            const nextSummary = managerPendingSummaries.get(nextManagerSummaryIndex);
            managerPendingSummaries.delete(nextManagerSummaryIndex);
            mergeManagerJobSummary(combinedManager, nextSummary);
            nextManagerSummaryIndex++;
          }
        }

        // Wake workers only after the ordered merge cursor advances. At most
        // MAX_SUMMARY_JOBS_AHEAD account/month jobs can be in flight or pending,
        // preventing a delayed first job from retaining hundreds of summaries.
        if (wakeOrderedSummaryWorkers) wakeOrderedSummaryWorkers();

        completed++;

        // Progress is informational, so batch DOM writes instead of forcing
        // a text update for every account/month file in large all-account loads.
        if (
          version === state.loadVersion &&
          $("loading").lastElementChild &&
          (
            completed % (CONCURRENCY * 2) === 0 ||
            completed === jobs.length
          )
        ) {
          $("loading").lastElementChild.textContent =
            `Đang tải dữ liệu ${completed}/${jobs.length} tệp...`;
        }
        },
        () => version === state.loadVersion,
        jobIndex => {
          const nextSummaryIndex = isDashboardLoad
            ? nextDashboardSummaryIndex
            : nextManagerSummaryIndex;
          return jobIndex < nextSummaryIndex + MAX_SUMMARY_JOBS_AHEAD;
        },
        wake => {
          if (wake) {
            wakeOrderedSummaryWorkers = wake;
            wakeLoadRowsWorkerPool = wake;
          } else {
            if (wakeLoadRowsWorkerPool === wakeOrderedSummaryWorkers) {
              wakeLoadRowsWorkerPool = null;
            }
            wakeOrderedSummaryWorkers = null;
          }
        }
      );

      if (version !== state.loadVersion) return;

      if (isDashboardLoad) {
        // In-order jobs were merged directly; pending summaries have been
        // drained in job order as their preceding files completed.
        dashboardPendingSummaries.clear();
        state.rows = [];
        state.dashboardMetrics = combinedDashboard || createEmptyDashboardMetrics();
      } else {
        managerPendingSummaries.clear();

        // All Manager month summaries were merged in job order as they became
        // available. Final object records do not reference daily source rows.
        state.rows = [];
        state.dashboardMetrics = null;
        state.managerAggregates = finalizeManagerAggregates(
          combinedManager.groups
        );
        state.managerMetrics = combinedManager.metrics;
      }

      // Do not sort source Insight rows here: KPIs are additive, charts
      // sort their distinct date labels, and manager rows are aggregated
      // and sorted by spend. Keeping the source order avoids an O(n log n)
      // pass over every selected daily record on each date-range refresh.

      state.page = 1;
      state.reach = null;
      state.reachError = null;

      renderDashboard();

      loadReachForSelection(
        activeAccounts,
        start,
        end,
        version
      ).then(() => {
        if (version !== state.loadVersion) return;

        renderKPIs(
          state.rows,
          state.viewMode === "manager"
            ? state.managerMetrics
            : state.dashboardMetrics
        );
      });

      if (errors.length === 0) {
        state.lastLoadSignature = loadSignature;
      }

      if (errors.length) {
        showNotice(
          `Có ${errors.length}/${jobs.length} tệp dữ liệu không tải được. ` +
          errors.slice(0, 3).join(" | "),
          "warning"
        );
      }

    } catch (error) {
      if (version === state.loadVersion) {
        state.rows = [];
        state.dashboardMetrics = null;
        state.managerAggregates = null;
        state.managerMetrics = null;
        state.filteredRowCount = 0;
        state.reach = null;
        state.reachError = error.message;

        renderDashboard();
        showNotice(error.message, "error");
      }
    } finally {
      if (version === state.loadVersion) {
        state.loading = false;
        $("refreshBtn").disabled = false;
        $("loading").classList.add("hidden");
      }
    }
  }

  // =====================================
  // CURRENCY KPI
  // =====================================

  function groupByCurrency(rows) {
    const groups = {};

    rows.forEach(row => {
      const currency = row.account_currency || "UNKNOWN";

      groups[currency] =
        (groups[currency] || 0) +
        (Number(row.spend) || 0);
    });

    return groups;
  }

  // Dashboard KPIs and charts consume the same daily source rows. Collect
  // both summaries together so a full-range dashboard refresh scans each row
  // once instead of doing one pass for KPIs and another for chart series.
  function collectDashboardMetrics(rows) {
    const spend = {};
    let impressions = 0;
    let clicks = 0;
    let results = 0;
    let leads = 0;

    const dateSet = new Set();
    const currencySet = new Set();
    const spendByCurrencyDate = new Map();
    const resultsByDate = new Map();
    const actionMetrics = { results: 0, lead_results: 0 };

    for (const row of rows) {
      const currency = row.account_currency || "UNKNOWN";
      const date = row.date_start;
      const spendValue = Number(row.spend) || 0;
      getMetricValues(row, actionMetrics);

      spend[currency] =
        (spend[currency] || 0) + spendValue;
      impressions += Number(row.impressions) || 0;
      clicks += Number(row.clicks) || 0;
      results += actionMetrics.results;
      leads += actionMetrics.lead_results;

      dateSet.add(date);
      currencySet.add(currency);
      resultsByDate.set(
        date,
        (resultsByDate.get(date) || 0) + actionMetrics.results
      );

      if (!date) continue;

      let dailyTotals = spendByCurrencyDate.get(currency);
      if (!dailyTotals) {
        dailyTotals = new Map();
        spendByCurrencyDate.set(currency, dailyTotals);
      }
      dailyTotals.set(
        date,
        (dailyTotals.get(date) || 0) + spendValue
      );
    }

    return {
      spend,
      impressions,
      clicks,
      results,
      leads,
      dateSet,
      currencySet,
      spendByCurrencyDate,
      resultsByDate
    };
  }

  function createEmptyDashboardMetrics() {
    return {
      spend: {},
      impressions: 0,
      clicks: 0,
      results: 0,
      leads: 0,
      dateSet: new Set(),
      currencySet: new Set(),
      spendByCurrencyDate: new Map(),
      resultsByDate: new Map()
    };
  }

  function mergeDashboardMetrics(target, source) {
    for (const [currency, value] of Object.entries(source.spend)) {
      target.spend[currency] =
        (target.spend[currency] || 0) + value;
    }

    target.impressions += source.impressions;
    target.clicks += source.clicks;
    target.results += source.results;
    target.leads += source.leads;

    for (const date of source.dateSet) target.dateSet.add(date);
    for (const currency of source.currencySet) target.currencySet.add(currency);

    for (const [currency, sourceDates] of source.spendByCurrencyDate) {
      let targetDates = target.spendByCurrencyDate.get(currency);
      if (!targetDates) {
        targetDates = new Map();
        target.spendByCurrencyDate.set(currency, targetDates);
      }

      for (const [date, value] of sourceDates) {
        targetDates.set(date, (targetDates.get(date) || 0) + value);
      }
    }

    for (const [date, value] of source.resultsByDate) {
      target.resultsByDate.set(
        date,
        (target.resultsByDate.get(date) || 0) + value
      );
    }

    return target;
  }

  function renderKPIs(rows, summary = null) {
    let spend;
    let impressions;
    let clicks;
    let results;
    let leads;

    if (summary) {
      ({ spend, impressions, clicks, results, leads } = summary);
    } else {
      // Reach may finish after the dashboard is first rendered. Keep this
      // standalone KPI path for that lightweight follow-up refresh.
      spend = {};
      impressions = 0;
      clicks = 0;
      results = 0;
      leads = 0;
      const actionMetrics = { results: 0, lead_results: 0 };

      for (const row of rows) {
        const currency = row.account_currency || "UNKNOWN";
        spend[currency] =
          (spend[currency] || 0) + (Number(row.spend) || 0);
        impressions += Number(row.impressions) || 0;
        clicks += Number(row.clicks) || 0;
        getMetricValues(row, actionMetrics);
        results += actionMetrics.results;
        leads += actionMetrics.lead_results;
      }
    }

    const spendEl = $("spendKpis");
    const currencies = Object.keys(spend).sort();

    spendEl.innerHTML = currencies.length
      ? currencies.map(currency => `
          <div class="currency-line">
            <strong>
              ${safeText(fmtMoney(spend[currency], currency))}
            </strong>
            <span>${safeText(currency)}</span>
          </div>
        `).join("")
      : '<div class="muted">Không có chi tiêu trong kỳ</div>';

    $("impressionsKpi").textContent = fmtNumber(impressions);

    $("reachKpi").textContent =
      state.reach === null
        ? "—"
        : fmtNumber(state.reach);

    $("reachKpi").title =
      state.reachError ||
      "Reach lấy trực tiếp từ Meta theo khoảng ngày.";

    $("clicksKpi").textContent = fmtNumber(clicks);
    $("resultsKpi").textContent = fmtNumber(results);

    const leadEl = $("leadKpi");
    if (leadEl) {
      leadEl.textContent = fmtNumber(leads);
    }
  }

  // =====================================
  // CHARTS
  // =====================================

  function destroyCharts() {
    state.spendCharts.forEach(chart => chart.destroy());
    state.spendCharts = [];

    if (state.resultsChart) {
      state.resultsChart.destroy();
      state.resultsChart = null;
    }
  }

  function drawCharts(rows, summary = null) {
    // renderDashboard supplies the KPI+chart summary from the shared row pass.
    // Keep a fallback for any standalone chart refresh.
    const metrics = summary || collectDashboardMetrics(rows);
    const {
      dateSet,
      currencySet,
      spendByCurrencyDate,
      resultsByDate
    } = metrics;

    destroyCharts();

    const dates = [...dateSet].sort();
    const currencies = [...currencySet].sort();

    const spendHost = $("spendCharts");

    spendHost.innerHTML = "";

    if (!currencies.length) {
      spendHost.innerHTML =
        '<div class="muted">Không có dữ liệu chi tiêu trong kỳ.</div>';
    } else {
      currencies.forEach(currency => {
        const card = document.createElement("div");
        card.className = "mini-chart";

        const title = document.createElement("div");
        title.className = "mini-chart-title";
        title.textContent = `CHI TIÊU · ${currency}`;

        const canvasWrap = document.createElement("div");
        canvasWrap.className = "mini-chart-canvas";

        const canvas = document.createElement("canvas");

        canvasWrap.appendChild(canvas);
        card.append(title, canvasWrap);
        spendHost.appendChild(card);

        const dailyTotals = spendByCurrencyDate.get(currency);
        const values = dates.map(date => dailyTotals?.get(date) || 0);

        const chart = new Chart(canvas, {
          type: "line",
          data: {
            labels: dates,
            datasets: [{
              label: currency,
              data: values,
              borderWidth: 2,
              tension: 0.3,
              pointRadius: 2,
              fill: false
            }]
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
              legend: { display: false },
              tooltip: {
                callbacks: {
                  label: context =>
                    `${currency}: ${fmtMoney(
                      context.parsed.y,
                      currency
                    )}`
                }
              }
            },
            scales: {
              x: {
                grid: { display: false },
                ticks: {
                  font: { size: 8 },
                  maxTicksLimit: 6
                }
              },
              y: {
                beginAtZero: true,
                grid: { color: "#eef1f6" },
                ticks: {
                  font: { size: 8 },
                  callback: value =>
                    compactNumberFormatter.format(value)
                }
              }
            }
          }
        });

        state.spendCharts.push(chart);
      });
    }

    const resultsMap = resultsByDate;

    state.resultsChart = new Chart(
      $("resultsChart"),
      {
        type: "bar",
        data: {
          labels: dates,
          datasets: [{
            label: "Kết quả",
            data: dates.map(date => resultsMap.get(date) || 0),
            borderRadius: 4,
            backgroundColor: "#5279ed"
          }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false }
          },
          scales: {
            x: {
              grid: { display: false },
              ticks: {
                font: { size: 9 },
                maxTicksLimit: 9
              }
            },
            y: {
              beginAtZero: true,
              grid: { color: "#eef1f6" },
              ticks: { font: { size: 9 } }
            }
          }
        }
      }
    );
  }

  // =====================================
  // AGGREGATE BY OBJECT ID
  // =====================================

  const AGGREGATE_METADATA_FIELDS = [
    "account_name",
    "campaign_name",
    "adset_name",
    "ad_name",
    "account_currency",
    "result_type"
  ];

  // Most objects have only one daily source row in short date ranges.
  // Keep that row as a direct reference and allocate _source_rows only when
  // a second daily row is found. Advanced columns can request a lazy view.
  const aggregateSourceRowsViewCache = new WeakMap();

  function getAggregateSourceRows(row) {
    if (Array.isArray(row?._source_rows)) {
      return row._source_rows;
    }

    let cached = aggregateSourceRowsViewCache.get(row);
    if (cached) return cached;

    cached = [row?._source_row || row];
    aggregateSourceRowsViewCache.set(row, cached);
    return cached;
  }

  // Ads Manager loads a single selected account before aggregation. Use its
  // object ID directly as the Map key; no composite key string is needed.
  function aggregateByObject(rows) {
    if (
      state.viewMode === "manager" &&
      Array.isArray(state.managerAggregates)
    ) {
      return state.managerAggregates;
    }

    const selectedAccountId = normalizeAccountId(
      state.selectedManagerAccountId || getSelectedAccountId()
    );
    const cached = state.aggregateCache;

    if (
      cached.sourceRows === rows &&
      cached.level === state.level &&
      cached.accountId === selectedAccountId &&
      cached.value
    ) {
      return cached.value;
    }

    const groups = new Map();
    // Record first-seen order directly. This preserves stable spend ties and
    // avoids copying Map.values() into another array after grouping.
    const aggregated = [];
    const actionMetrics = { results: 0, lead_results: 0 };

    // Filter account scope during grouping to avoid allocating a second
    // array containing every selected row.
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      if (row.level !== state.level) continue;

      // loadRows() scopes the manager view to the selected account; retain an
      // explicit guard so mixed-account input can never merge same-ID objects.
      const accountId = getRowAccountId(row);
      if (accountId !== selectedAccountId) continue;

      const objectId = getObjectId(row);
      if (!objectId) continue;

      let item = groups.get(objectId);
      if (!item) {
        // Keep only fields consumed directly by the aggregate table.
        // Compact source rows retain the selectable metric fields, actions,
        // video arrays and ranking values needed by advanced columns.
        item = {
          account_id: row.account_id,
          account_name: row.account_name,
          account_currency: row.account_currency,
          level: row.level,
          campaign_id: row.campaign_id,
          campaign_name: row.campaign_name,
          adset_id: row.adset_id,
          adset_name: row.adset_name,
          ad_id: row.ad_id,
          ad_name: row.ad_name,
          date_start: row.date_start,
          date_stop: row.date_stop,
          frequency: row.frequency,
          cost_per_thruplay: row.cost_per_thruplay,
          result_type: row.result_type,
          _object_id: objectId,
          spend: 0,
          impressions: 0,
          clicks: 0,
          results: 0,
          lead_results: 0,
          reach: null,
          ctr: 0,
          cpc: null,
          _source_row: row
        };
        groups.set(objectId, item);
        aggregated.push(item);
      } else if (item._source_row) {
        // Promote the single-row reference to an array only when necessary.
        item._source_rows = [item._source_row, row];
        delete item._source_row;
      } else {
        item._source_rows.push(row);
      }

      item.spend += Number(row.spend) || 0;
      item.impressions += Number(row.impressions) || 0;
      item.clicks += Number(row.clicks) || 0;
      getMetricValues(row, actionMetrics);
      item.results += actionMetrics.results;
      item.lead_results += actionMetrics.lead_results;

      for (const field of AGGREGATE_METADATA_FIELDS) {
        if (row[field]) {
          item[field] = row[field];
        }
      }
    }

    // Finalize in place: no Map.values() copy and no second map() array.
    for (const item of aggregated) {
      item.ctr = item.impressions
        ? (item.clicks / item.impressions) * 100
        : 0;

      item.cpc = item.clicks
        ? item.spend / item.clicks
        : null;

      item.reach = null;
    }

    // Array#sort is stable, so equal-spend rows keep their first-seen order.
    aggregated.sort((a, b) => b.spend - a.spend);

    state.aggregateCache = {
      sourceRows: rows,
      level: state.level,
      accountId: selectedAccountId,
      value: aggregated
    };

    return aggregated;
  }

  const TABLE_PRESETS = {
    performance: [["Chi tiêu","spend"],["Kết quả","results"],["Lead","lead_results"],["Hiển thị","impressions"],["Nhấp","clicks"],["CTR","ctr"],["CPC","cpc"],["CPM","cpm"]],
    delivery: [["Hiển thị","impressions"],["Tiếp cận","reach"],["Tần suất","frequency"],["Chi tiêu","spend"],["CPM","cpm"]],
    performance_clicks: [["Kết quả","results"],["Lead","lead_results"],["Tiếp cận","reach"],["Hiển thị","impressions"],["Tất cả lượt nhấp","clicks"],["Nhấp duy nhất","unique_clicks"],["Nhấp liên kết","inline_link_clicks"],["CTR (liên kết)","inline_link_click_ctr"],["CPC (liên kết)","cost_per_inline_link_click"],["Nhấp ra ngoài","outbound_clicks"],["CTR (tất cả)","ctr"],["CPC (tất cả)","cpc"]],
    instant_experience: [["Chi tiêu","spend"],["Hiển thị","impressions"],["Nhấp","clicks"],["Nhấp liên kết","inline_link_clicks"],["Nhấp ra ngoài","outbound_clicks"]],
    app: [["Cài đặt ứng dụng","action:mobile_app_install"],["Sự kiện ứng dụng","action:app_custom_event"],["Chi tiêu","spend"],["Hiển thị","impressions"],["Nhấp","clicks"]],
    traffic: [["Nhấp liên kết","inline_link_clicks"],["Nhấp ra ngoài","outbound_clicks"],["Lượt xem trang đích","action:landing_page_view"],["CTR ra ngoài","outbound_clicks_ctr"],["Chi phí/nhấp ra ngoài","cost_per_outbound_click"],["Chi tiêu","spend"]],
    engagement: [["Tương tác bài viết","action:post_engagement"],["Tương tác Trang","action:page_engagement"],["Cảm xúc","action:post_reaction"],["Bình luận","action:comment"],["Lưu bài viết","action:post_save"],["Chi tiêu","spend"]],
    video: [["Lượt phát video","video_play_actions"],["Xem 30 giây","video_30_sec_watched_actions"],["Xem 25%","video_p25_watched_actions"],["Xem 50%","video_p50_watched_actions"],["Xem 75%","video_p75_watched_actions"],["Xem 95%","video_p95_watched_actions"],["Xem 100%","video_p100_watched_actions"],["Chi phí/ThruPlay","cost_per_thruplay"]],
    app_engagement: [["Cài đặt ứng dụng","action:mobile_app_install"],["Sự kiện trong ứng dụng","action:app_custom_event"],["Chi tiêu","spend"]],
    carousel: [["Tương tác bài viết","action:post_engagement"],["Nhấp liên kết","action:link_click"],["Cảm xúc","action:post_reaction"],["Bình luận","action:comment"],["Chi tiêu","spend"]],
    messaging: [["Cuộc trò chuyện","results"],["Phản hồi tin nhắn","action:onsite_conversion.messaging_first_reply"],["Lead","lead_results"],["Chi tiêu","spend"],["Hiển thị","impressions"],["Nhấp","clicks"],["CTR","ctr"]],
    groups: [["Yêu cầu tham gia nhóm","action:onsite_conversion.group_join"],["Chi tiêu","spend"],["Hiển thị","impressions"],["Nhấp","clicks"]],
    messaging_conversion: [["Cuộc trò chuyện","results"],["Phản hồi tin nhắn","action:onsite_conversion.messaging_first_reply"],["Chi tiêu","spend"],["Nhấp ra ngoài","outbound_clicks"]],
    sales: [["Mua hàng","action:purchase"],["Thêm vào giỏ","action:add_to_cart"],["Bắt đầu thanh toán","action:initiated_checkout"],["ROAS mua hàng","purchase_roas"],["Chi tiêu","spend"]],
    settings: [["Chi tiêu","spend"],["Hiển thị","impressions"],["Tiếp cận","reach"],["Tần suất","frequency"],["Xếp hạng chất lượng","quality_ranking"],["Xếp hạng tương tác","engagement_rate_ranking"],["Xếp hạng chuyển đổi","conversion_rate_ranking"]],
    offline: [["Mua hàng offline","action:offline_conversion.purchase"],["Lead offline","action:offline_conversion.lead"],["Chi tiêu","spend"],["Hiển thị","impressions"]],
    funnel: [["Hiển thị","impressions"],["Tiếp cận","reach"],["Nhấp","clicks"],["Trang đích","action:landing_page_view"],["Thêm vào giỏ","action:add_to_cart"],["Thanh toán","action:initiated_checkout"],["Mua hàng","action:purchase"],["Lead","lead_results"],["Tin nhắn","results"]],
    all: [["Chi tiêu","spend"],["Hiển thị","impressions"],["Tiếp cận","reach"],["Tần suất","frequency"],["Nhấp","clicks"],["Nhấp duy nhất","unique_clicks"],["Nhấp liên kết","inline_link_clicks"],["Nhấp ra ngoài","outbound_clicks"],["CTR","ctr"],["CPC","cpc"],["CPM","cpm"],["Lead","lead_results"],["Tin nhắn","results"],["Phát video","video_play_actions"],["Mua hàng","action:purchase"],["ROAS","purchase_roas"]]
  };

  // Cache derived table metrics per aggregated row. A row is rebuilt when data or
  // hierarchy changes, so the WeakMap cannot retain stale values across renders.
  const tableMetricCache = new WeakMap();
  const sourceMetricSummaryCache = new WeakMap();

  // Several derived columns need the same totals from the underlying daily rows.
  // Build those totals once per aggregated row instead of rescanning _source_rows
  // independently for every column.
  function getSourceMetricSummary(row) {
    let summary = sourceMetricSummaryCache.get(row);
    if (summary) return summary;

    const sources = getAggregateSourceRows(row);
    summary = {
      inlineLinkClicks: 0,
      impressions: 0,
      spend: 0,
      outboundClicks: 0,
      actionTotals: new Map()
    };

    for (const source of sources) {
      summary.inlineLinkClicks += Number(source.inline_link_clicks) || 0;
      summary.impressions += Number(source.impressions) || 0;
      summary.spend += Number(source.spend) || 0;
      summary.outboundClicks += Number(source.outbound_clicks) || 0;

      const actions = source.raw_insights?.actions || source.actions || [];
      for (const action of actions) {
        if (!action || action.action_type == null) continue;
        const type = action.action_type;
        summary.actionTotals.set(
          type,
          (summary.actionTotals.get(type) || 0) + (Number(action.value) || 0)
        );
      }
    }

    sourceMetricSummaryCache.set(row, summary);
    return summary;
  }

  const VIDEO_METRIC_KEYS = new Set([
    "video_play_actions",
    "video_30_sec_watched_actions",
    "video_p25_watched_actions",
    "video_p50_watched_actions",
    "video_p75_watched_actions",
    "video_p95_watched_actions",
    "video_p100_watched_actions"
  ]);
  // Indexed fixed lists avoid creating Set iterators in each source-row scan.
  const VIDEO_METRIC_KEY_LIST = [...VIDEO_METRIC_KEYS];

  const videoMetricSummaryCache = new WeakMap();

  function getVideoMetricSummary(row, requestedKey) {
    let summary = videoMetricSummaryCache.get(row);
    if (!summary) {
      summary = {
        totals: new Map(),
        found: new Set(),
        processed: new Set()
      };
      videoMetricSummaryCache.set(row, summary);
    }

    const sources = getAggregateSourceRows(row);

    const processKey = key => {
      if (!key || summary.processed.has(key)) return;

      let total = 0;
      let found = false;
      for (const source of sources) {
        const values = source.raw_insights?.[key] || source[key] || [];
        if (!Array.isArray(values)) continue;

        found = true;
        for (const item of values) {
          total += Number(item.value) || 0;
        }
      }

      if (found) {
        summary.found.add(key);
        summary.totals.set(key, total);
      }
      summary.processed.add(key);
    };

    // Iterate the shared fixed key set directly; avoid allocating a new Set
    // for every metric lookup. Process custom video keys separately.
    for (const key of VIDEO_METRIC_KEYS) {
      processKey(key);
    }
    if (!VIDEO_METRIC_KEYS.has(requestedKey)) {
      processKey(requestedKey);
    }

    return summary;
  }

  function tableMetricValue(row, key) {
    if (!row || typeof row !== "object") return null;

    // Normal Ads Manager rows already carry compact, pre-aggregated metrics.
    // Their lookups are O(1), so a per-row Map only adds retained allocations
    // as users visit more pages or switch presets. Keep memoization for legacy
    // rows whose metric values still need to be derived from source records.
    if (row._managerMetricAccumulator) {
      return computeManagerAggregateMetric(row, key);
    }

    let cached = tableMetricCache.get(row);
    if (!cached) {
      cached = new Map();
      tableMetricCache.set(row, cached);
    }
    if (cached.has(key)) return cached.get(key);
    const value = computeTableMetricValue(row, key);
    cached.set(key, value);
    return value;
  }

  function computeTableMetricValue(row, key) {
    if (row._managerMetricAccumulator) {
      return computeManagerAggregateMetric(row, key);
    }

    // Tính CTR/CPC liên kết trên tổng dữ liệu gốc để đúng khi cộng dồn nhiều ngày.
    if (
      key === "inline_link_click_ctr" ||
      key === "cost_per_inline_link_click" ||
      key.startsWith("action:") ||
      key === "outbound_clicks_ctr" ||
      key === "cost_per_outbound_click"
    ) {
      const summary = getSourceMetricSummary(row);
      if (key === "inline_link_click_ctr") {
        return summary.impressions > 0
          ? summary.inlineLinkClicks / summary.impressions * 100
          : null;
      }
      if (key === "cost_per_inline_link_click") {
        return summary.inlineLinkClicks > 0
          ? summary.spend / summary.inlineLinkClicks
          : null;
      }
      if (key.startsWith("action:")) {
        const type = key.slice(7);
        return summary.actionTotals.has(type)
          ? summary.actionTotals.get(type) || 0
          : null;
      }
      if (key === "outbound_clicks_ctr") {
        return row.impressions
          ? summary.outboundClicks / row.impressions * 100
          : null;
      }
      return summary.outboundClicks
        ? row.spend / summary.outboundClicks
        : null;
    }
    if (key === "results" || key === "lead_results" || key === "reach" || key === "frequency") return row[key] ?? null;
    if (key === "ctr") return row.impressions ? row.clicks / row.impressions * 100 : null;
    if (key === "cpc") return row.clicks ? row.spend / row.clicks : null;
    if (key === "cpm") return row.impressions ? row.spend / row.impressions * 1000 : null;
    if (key === "cost_per_thruplay") return row.cost_per_thruplay ?? null;
    if (key.startsWith("video_")) {
      const summary = getVideoMetricSummary(row, key);
      return summary.found.has(key)
        ? (summary.totals.get(key) || 0)
        : null;
    }
    if (RANKING_METRIC_KEYS.has(key)) {
      const sources = getAggregateSourceRows(row);
      let value;
      for (const source of sources) {
        const candidate = source[key] ?? source.raw_insights?.[key];
        if (candidate !== undefined && candidate !== null) {
          value = candidate;
          break;
        }
      }
      return Array.isArray(value) ? (value[0]?.value ?? null) : (value ?? null);
    }
    const sources = getAggregateSourceRows(row);
    return sources.reduce((sum,x)=>sum+(Number(x[key])||0),0);
  }

  const RANKING_METRIC_KEYS = new Set([
    "quality_ranking",
    "engagement_rate_ranking",
    "conversion_rate_ranking",
    "purchase_roas"
  ]);
  const RANKING_METRIC_KEY_LIST = [...RANKING_METRIC_KEYS];

  const MONEY_METRIC_KEYS = new Set([
    "spend", "cpc", "cpm", "cost_per_inline_link_click",
    "cost_per_outbound_click", "cost_per_thruplay"
  ]);
  const PERCENT_METRIC_KEYS = new Set([
    "ctr", "inline_link_click_ctr", "outbound_clicks_ctr"
  ]);
  const DECIMAL_METRIC_KEYS = new Set(["frequency", "purchase_roas"]);

  function formatTableMetric(value, key, currency) {
    if (value === null || value === undefined || value === "") return "—";
    if (MONEY_METRIC_KEYS.has(key)) return fmtMoney(value, currency);
    if (PERCENT_METRIC_KEYS.has(key)) {
      return percentFormatter.format(Number(value)) + "%";
    }
    if (DECIMAL_METRIC_KEYS.has(key)) {
      return decimalFormatter.format(Number(value));
    }
    return fmtNumber(value);
  }


  // Tùy chỉnh và lưu bộ cột riêng như Meta Ads Manager.
  const IDENTITY_METRIC_KEYS = new Set([
    "date_start", "date_stop", "account_name", "account_id",
    "campaign_name", "campaign_id", "adset_name", "adset_id",
    "ad_name", "ad_id", "account_currency"
  ]);

  const COLUMN_CATALOG = (() => {
    const unique = new Map();
    Object.values(TABLE_PRESETS).flat().forEach(([label,key]) => { if(!unique.has(key)) unique.set(key,{label,key}); });
    [["Ngày bắt đầu","date_start"],["Ngày kết thúc","date_stop"],["Tài khoản","account_name"],["ID tài khoản","account_id"],["Tên chiến dịch","campaign_name"],["ID chiến dịch","campaign_id"],["Tên nhóm quảng cáo","adset_name"],["ID nhóm quảng cáo","adset_id"],["Tên quảng cáo","ad_name"],["ID quảng cáo","ad_id"],["Tiền tệ","account_currency"],["Số tiền đã chi tiêu","spend"],["Hiển thị","impressions"],["Tiếp cận","reach"],["Tần suất","frequency"],["Tất cả lượt nhấp","clicks"],["Nhấp liên kết","inline_link_clicks"],["CTR (liên kết)","inline_link_click_ctr"],["CPC (liên kết)","cost_per_inline_link_click"],["Nhấp ra ngoài","outbound_clicks"],["Lượt xem trang đích","action:landing_page_view"],["CTR (tất cả)","ctr"],["CPC (tất cả)","cpc"],["CPM","cpm"],["Lead","lead_results"],["Kết quả","results"],["Phản hồi tin nhắn mới","action:onsite_conversion.messaging_first_reply"],["Mua hàng","action:purchase"],["Thêm vào giỏ hàng","action:add_to_cart"],["Bắt đầu thanh toán","action:initiated_checkout"],["Tương tác bài viết","action:post_engagement"],["Bình luận","action:comment"],["Cảm xúc","action:post_reaction"],["Lượt phát video","video_play_actions"],["Xem video 25%","video_p25_watched_actions"],["Xem video 50%","video_p50_watched_actions"],["Xem video 75%","video_p75_watched_actions"],["Xem video 95%","video_p95_watched_actions"],["Xem video 100%","video_p100_watched_actions"],["Xếp hạng chất lượng","quality_ranking"],["Xếp hạng tương tác","engagement_rate_ranking"],["Xếp hạng chuyển đổi","conversion_rate_ranking"]].forEach(([label,key])=>{if(!unique.has(key))unique.set(key,{label,key});});
    return [...unique.values()];
  })();
  const COLUMN_BY_KEY = new Map(
    COLUMN_CATALOG.map(column => [column.key, column])
  );

  // The monthly cache is shared by Dashboard and Ads Manager. Retaining the
  // complete Meta raw_insights object wastes memory because the UI reads only
  // action arrays, supported video metrics and ranking fields from it.
  // Keep every selectable table metric while dropping unrelated payload data.
  const COMPACT_INSIGHT_SOURCE_FIELDS = new Set([
    "account_id", "account_name", "account_currency", "level",
    "campaign_id", "campaign_name", "adset_id", "adset_name",
    "ad_id", "ad_name", "date_start", "date_stop",
    "spend", "impressions", "clicks",
    "message_results", "results", "lead_results", "action_totals",
    "frequency", "cost_per_thruplay", "result_type", "actions",
    ...COLUMN_CATALOG
      .map(column => column.key)
      .filter(key => key && !key.startsWith("action:"))
  ]);

  const COMPACT_RAW_INSIGHT_FIELDS = new Set([
    "actions",
    ...VIDEO_METRIC_KEYS,
    ...RANKING_METRIC_KEYS
  ]);

  const hasOwnInsightField = (object, key) =>
    Object.prototype.hasOwnProperty.call(object, key);

  function compactInsightRow(row) {
    if (!row || typeof row !== "object") return row;

    // loadAccountMonth calls this on a freshly JSON-parsed row before the
    // payload enters shared cache state. If every own enumerable field is
    // already in the supported projection, reuse the row rather than creating
    // a second object for every daily record in a 365-day load.
    let needsTopLevelCopy = false;
    for (const key in row) {
      if (!hasOwnInsightField(row, key)) {
        // Keep the historical behavior for unusual non-JSON objects with
        // inherited enumerable properties: the projected row excludes them.
        needsTopLevelCopy = true;
        break;
      }
      if (
        key !== "raw_insights" &&
        !COMPACT_INSIGHT_SOURCE_FIELDS.has(key)
      ) {
        needsTopLevelCopy = true;
        break;
      }
    }

    let compact = row;
    if (needsTopLevelCopy) {
      compact = {};
      for (const key in row) {
        if (
          hasOwnInsightField(row, key) &&
          COMPACT_INSIGHT_SOURCE_FIELDS.has(key)
        ) {
          compact[key] = row[key];
        }
      }
    }

    const rawInsights = row.raw_insights;
    if (
      rawInsights &&
      typeof rawInsights === "object" &&
      !Array.isArray(rawInsights)
    ) {
      let hasCompactRawFields = false;
      let hasUnsupportedRawFields = false;

      // Reuse an already-compact raw_insights object. Only allocate a nested
      // projection when an unsupported own or inherited field is present.
      for (const key in rawInsights) {
        if (!hasOwnInsightField(rawInsights, key)) {
          hasUnsupportedRawFields = true;
          continue;
        }
        if (COMPACT_RAW_INSIGHT_FIELDS.has(key)) {
          hasCompactRawFields = true;
        } else {
          hasUnsupportedRawFields = true;
        }
      }

      if (!hasCompactRawFields) {
        delete compact.raw_insights;
      } else if (!hasUnsupportedRawFields) {
        compact.raw_insights = rawInsights;
      } else {
        const compactRawInsights = {};
        for (const key in rawInsights) {
          if (
            hasOwnInsightField(rawInsights, key) &&
            COMPACT_RAW_INSIGHT_FIELDS.has(key)
          ) {
            compactRawInsights[key] = rawInsights[key];
          }
        }
        compact.raw_insights = compactRawInsights;
      }
    } else {
      delete compact.raw_insights;
    }

    return compact;
  }

  // Ads Manager reduces each account/month payload to object-level summaries.
  // These summaries retain every selectable metric but never hold daily source rows.
  function createEmptyManagerMetrics() {
    return {
      spend: {},
      impressions: 0,
      clicks: 0,
      results: 0,
      leads: 0
    };
  }

  function addManagerKpiRow(
    metrics,
    row,
    spend,
    impressions,
    clicks,
    actionMetrics
  ) {
    const currency = row.account_currency || "UNKNOWN";
    metrics.spend[currency] =
      (metrics.spend[currency] || 0) + spend;
    metrics.impressions += impressions;
    metrics.clicks += clicks;
    metrics.results += actionMetrics.results;
    metrics.leads += actionMetrics.lead_results;
  }

  function createManagerMetricAccumulator() {
    return {
      unique_clicks: 0,
      inline_link_clicks: 0,
      outbound_clicks: 0,
      // Action and video arrays are sparse. Allocate their maps only when a
      // source row carries values for the corresponding custom columns.
      actionTotals: null,
      videoTotals: null,
      rankingValues: null
    };
  }

  function createManagerAggregateRow(row, objectId) {
    return {
      account_id: row.account_id,
      account_name: row.account_name,
      account_currency: row.account_currency,
      level: row.level,
      campaign_id: row.campaign_id,
      campaign_name: row.campaign_name,
      adset_id: row.adset_id,
      adset_name: row.adset_name,
      ad_id: row.ad_id,
      ad_name: row.ad_name,
      date_start: row.date_start,
      date_stop: row.date_stop,
      frequency: row.frequency,
      cost_per_thruplay: row.cost_per_thruplay,
      result_type: row.result_type,
      _object_id: objectId,
      spend: 0,
      impressions: 0,
      clicks: 0,
      results: 0,
      lead_results: 0,
      reach: null,
      ctr: 0,
      cpc: null,
      _managerMetricAccumulator: createManagerMetricAccumulator()
    };
  }

  function addManagerSourceRow(
    item,
    row,
    spend,
    impressions,
    clicks,
    actionMetrics
  ) {
    item.spend += spend;
    item.impressions += impressions;
    item.clicks += clicks;
    item.results += actionMetrics.results;
    item.lead_results += actionMetrics.lead_results;

    // Last truthy daily metadata wins; frequency and cost-per-ThruPlay keep
    // the first source value, matching the original aggregate path.
    if (row.account_name) item.account_name = row.account_name;
    if (row.campaign_name) item.campaign_name = row.campaign_name;
    if (row.adset_name) item.adset_name = row.adset_name;
    if (row.ad_name) item.ad_name = row.ad_name;
    if (row.account_currency) item.account_currency = row.account_currency;
    if (row.result_type) item.result_type = row.result_type;

    const summary = item._managerMetricAccumulator;

    const uniqueClicks = Number(row.unique_clicks) || 0;
    const inlineLinkClicks = Number(row.inline_link_clicks) || 0;
    const outboundClicks = Number(row.outbound_clicks) || 0;
    if (uniqueClicks) summary.unique_clicks += uniqueClicks;
    if (inlineLinkClicks) summary.inline_link_clicks += inlineLinkClicks;
    if (outboundClicks) summary.outbound_clicks += outboundClicks;

    // Current normalized records already carry action_totals. Reuse this
    // compact aggregate for custom action columns; older monthly records keep
    // the raw-actions fallback until they are refreshed by the backend.
    const rawInsights = row.raw_insights;
    const actionTotals = row.action_totals;
    let accumulatedActions = summary.actionTotals;
    if (
      actionTotals &&
      typeof actionTotals === "object" &&
      !Array.isArray(actionTotals)
    ) {
      for (const type of Object.keys(actionTotals)) {
        if (!accumulatedActions) {
          accumulatedActions = summary.actionTotals = Object.create(null);
        }
        accumulatedActions[type] =
          (accumulatedActions[type] || 0) +
          (Number(actionTotals[type]) || 0);
      }
    } else {
      // Missing action arrays need no fallback [] allocation: undefined and
      // an empty array have the same no-items behavior for this loop.
      const actions = rawInsights?.actions || row.actions;
      if (Array.isArray(actions)) {
        for (const action of actions) {
          if (!action || action.action_type == null) continue;
          if (!accumulatedActions) {
            accumulatedActions = summary.actionTotals = Object.create(null);
          }
          const type = String(action.action_type);
          accumulatedActions[type] =
            (accumulatedActions[type] || 0) + (Number(action.value) || 0);
        }
      }
    }

    let videoTotals = summary.videoTotals;
    for (let metricIndex = 0; metricIndex < VIDEO_METRIC_KEY_LIST.length; metricIndex++) {
      const key = VIDEO_METRIC_KEY_LIST[metricIndex];
      // Avoid allocating a new empty array for every missing metric on every
      // source row. Array.isArray(undefined) takes the same early exit.
      const values = rawInsights?.[key] || row[key];
      if (!Array.isArray(values) || values.length === 0) continue;

      if (!videoTotals) {
        videoTotals = summary.videoTotals = Object.create(null);
      }
      let total = videoTotals[key] || 0;
      for (const value of values) {
        total += Number(value?.value) || 0;
      }
      videoTotals[key] = total;
    }

    let rankingValues = summary.rankingValues;
    for (let rankingIndex = 0; rankingIndex < RANKING_METRIC_KEY_LIST.length; rankingIndex++) {
      const key = RANKING_METRIC_KEY_LIST[rankingIndex];
      if (rankingValues && hasOwnInsightField(rankingValues, key)) continue;
      const candidate = row[key] ?? rawInsights?.[key];
      if (candidate === undefined || candidate === null) continue;
      if (!rankingValues) {
        rankingValues = summary.rankingValues = Object.create(null);
      }
      rankingValues[key] = Array.isArray(candidate)
        ? (candidate[0]?.value ?? null)
        : candidate;
    }
  }

  // Add one deduplicated monthly row to a summary. For jobs that complete
  // in deterministic order, the groups Map can be the final combined Map;
  // out-of-order jobs still use an isolated monthly Map and merge later.
  function addManagerJobSummaryRow(summary, row, actionMetrics) {
    // Read the three shared numeric KPIs once; both the page KPIs and each
    // object aggregate consume the same normalized values.
    const spend = Number(row.spend) || 0;
    const impressions = Number(row.impressions) || 0;
    const clicks = Number(row.clicks) || 0;
    getMetricValues(row, actionMetrics);
    addManagerKpiRow(
      summary.metrics,
      row,
      spend,
      impressions,
      clicks,
      actionMetrics
    );

    const objectId = getObjectId(row);
    if (!objectId) return;
    let item = summary.groups.get(objectId);
    if (!item) {
      item = createManagerAggregateRow(row, objectId);
      summary.groups.set(objectId, item);
    }
    addManagerSourceRow(
      item,
      row,
      spend,
      impressions,
      clicks,
      actionMetrics
    );
  }

  function createManagerJobSummary(rows) {
    const summary = {
      groups: new Map(),
      metrics: createEmptyManagerMetrics()
    };
    const actionMetrics = { results: 0, lead_results: 0 };

    for (const row of rows) {
      addManagerJobSummaryRow(summary, row, actionMetrics);
    }

    return summary;
  }

  function mergeManagerMetricAccumulator(target, source) {
    target.unique_clicks += source.unique_clicks;
    target.inline_link_clicks += source.inline_link_clicks;
    target.outbound_clicks += source.outbound_clicks;
    if (source.actionTotals) {
      let targetActionTotals = target.actionTotals;
      if (!targetActionTotals) {
        // The source month is cleared after this merge, so its owned map can
        // become the destination without allocating and copying a duplicate.
        target.actionTotals = source.actionTotals;
      } else {
        for (const key of Object.keys(source.actionTotals)) {
          targetActionTotals[key] =
            (targetActionTotals[key] || 0) + source.actionTotals[key];
        }
      }
    }
    if (source.videoTotals) {
      let targetVideoTotals = target.videoTotals;
      if (!targetVideoTotals) {
        target.videoTotals = source.videoTotals;
      } else {
        for (const key of Object.keys(source.videoTotals)) {
          targetVideoTotals[key] =
            (targetVideoTotals[key] || 0) + source.videoTotals[key];
        }
      }
    }
    if (source.rankingValues) {
      let targetRankingValues = target.rankingValues;
      if (!targetRankingValues) {
        target.rankingValues = source.rankingValues;
      } else {
        for (const key of Object.keys(source.rankingValues)) {
          if (!hasOwnInsightField(targetRankingValues, key)) {
            targetRankingValues[key] = source.rankingValues[key];
          }
        }
      }
    }
  }

  function mergeManagerAggregateRow(target, source) {
    target.spend += source.spend;
    target.impressions += source.impressions;
    target.clicks += source.clicks;
    target.results += source.results;
    target.lead_results += source.lead_results;

    if (source.account_name) target.account_name = source.account_name;
    if (source.campaign_name) target.campaign_name = source.campaign_name;
    if (source.adset_name) target.adset_name = source.adset_name;
    if (source.ad_name) target.ad_name = source.ad_name;
    if (source.account_currency) target.account_currency = source.account_currency;
    if (source.result_type) target.result_type = source.result_type;

    mergeManagerMetricAccumulator(
      target._managerMetricAccumulator,
      source._managerMetricAccumulator
    );
  }

  function mergeManagerMetrics(target, source) {
    for (const [currency, value] of Object.entries(source.spend)) {
      target.spend[currency] =
        (target.spend[currency] || 0) + value;
    }
    target.impressions += source.impressions;
    target.clicks += source.clicks;
    target.results += source.results;
    target.leads += source.leads;
  }

  function createEmptyManagerJobSummary() {
    return {
      groups: new Map(),
      metrics: createEmptyManagerMetrics()
    };
  }

  function mergeManagerJobSummary(target, source) {
    mergeManagerMetrics(target.metrics, source.metrics);

    // The first non-empty monthly summary can hand over its Map directly:
    // this combined summary is the only remaining owner after the ordered
    // merge, so copying every object key into the pre-created empty Map is
    // unnecessary. Later months still merge into the established Map.
    if (target.groups.size === 0 && source.groups.size > 0) {
      target.groups = source.groups;
      return;
    }

    for (const [objectId, sourceRow] of source.groups) {
      const targetRow = target.groups.get(objectId);
      if (!targetRow) {
        target.groups.set(objectId, sourceRow);
      } else {
        mergeManagerAggregateRow(targetRow, sourceRow);
      }
    }

    // Source groups no longer own any rows after this deterministic merge.
    source.groups.clear();
  }

  function finalizeManagerAggregates(groups) {
    const aggregated = [...groups.values()];
    groups.clear();

    for (const item of aggregated) {
      item.ctr = item.impressions
        ? (item.clicks / item.impressions) * 100
        : 0;
      item.cpc = item.clicks
        ? item.spend / item.clicks
        : null;
      item.reach = null;
    }

    // Keep the same stable spend-descending ordering as the daily-row path.
    aggregated.sort((a, b) => b.spend - a.spend);
    return aggregated;
  }

  function computeManagerAggregateMetric(row, key) {
    const summary = row._managerMetricAccumulator;
    if (!summary) return null;

    if (key === "spend" || key === "impressions" || key === "clicks") {
      return Number(row[key]) || 0;
    }

    if (
      key === "inline_link_click_ctr" ||
      key === "cost_per_inline_link_click"
    ) {
      const linkClicks = summary.inline_link_clicks || 0;
      if (key === "inline_link_click_ctr") {
        return row.impressions > 0
          ? linkClicks / row.impressions * 100
          : null;
      }
      return linkClicks > 0 ? row.spend / linkClicks : null;
    }

    if (key.startsWith("action:")) {
      const type = key.slice(7);
      const actionTotals = summary.actionTotals;
      return actionTotals && hasOwnInsightField(actionTotals, type)
        ? (actionTotals[type] || 0)
        : null;
    }

    if (
      key === "outbound_clicks_ctr" ||
      key === "cost_per_outbound_click"
    ) {
      const outboundClicks = summary.outbound_clicks || 0;
      if (key === "outbound_clicks_ctr") {
        return row.impressions > 0
          ? outboundClicks / row.impressions * 100
          : null;
      }
      return outboundClicks > 0 ? row.spend / outboundClicks : null;
    }

    if (
      key === "results" || key === "lead_results" ||
      key === "reach" || key === "frequency"
    ) {
      return row[key] ?? null;
    }
    if (key === "ctr") {
      return row.impressions ? row.clicks / row.impressions * 100 : null;
    }
    if (key === "cpc") {
      return row.clicks ? row.spend / row.clicks : null;
    }
    if (key === "cpm") {
      return row.impressions ? row.spend / row.impressions * 1000 : null;
    }
    if (key === "cost_per_thruplay") {
      return row.cost_per_thruplay ?? null;
    }

    if (key.startsWith("video_")) {
      // Supported video columns historically show 0 even when Meta returns
      // no array. Keep that UI contract with a lazy accumulator map.
      return VIDEO_METRIC_KEYS.has(key)
        ? (summary.videoTotals?.[key] || 0)
        : null;
    }

    if (RANKING_METRIC_KEYS.has(key)) {
      return summary.rankingValues &&
        hasOwnInsightField(summary.rankingValues, key)
        ? summary.rankingValues[key]
        : null;
    }

    return summary[key] || 0;
  }

  const COLUMN_PRESET_STORE = "metaAdsCustomColumnPresets:v1";
  const CUSTOM_COLUMN_STORE = "metaAdsActiveCustomColumns:v1";
  let activeCustomColumns = null;
  let editingColumnKeys = [];
  let editingPresetName = "";
  let customPresetsCache = null;

  function readCustomPresets() {
    if (customPresetsCache !== null) return customPresetsCache;
    try {
      const parsed = JSON.parse(
        localStorage.getItem(COLUMN_PRESET_STORE) || "[]"
      );
      customPresetsCache = Array.isArray(parsed)
        ? parsed.filter(item =>
            item && item.name && Array.isArray(item.columns)
          )
        : [];
    } catch (_) {
      customPresetsCache = [];
    }
    return customPresetsCache;
  }

  function writeCustomPresets(items) {
    const next = Array.isArray(items) ? items : [];
    localStorage.setItem(COLUMN_PRESET_STORE, JSON.stringify(next));
    customPresetsCache = next;
  }

  window.addEventListener("storage", event => {
    if (event.key === COLUMN_PRESET_STORE) {
      customPresetsCache = null;
    }
  });
  function openColumnEditor(){
    const modal=$("columnEditorModal");
    if(!modal.classList.contains("open")) {
      columnEditorReturnFocus=document.activeElement instanceof HTMLElement
        ? document.activeElement
        : $("customizeColumnsBtn");
    }
    const presets=readCustomPresets();
    const activeName=$("columnPreset").value;
    const saved=presets.find(x=>x.id===activeName);
    editingPresetName=saved?.name||"";
    editingColumnKeys=saved?[...saved.columns]:activeCustomColumns?[...activeCustomColumns]:TABLE_PRESETS[$("columnPreset").value]?.map(x=>x[1])||TABLE_PRESETS.performance.map(x=>x[1]);
    renderColumnEditor();
    modal.classList.add("open");
    modal.setAttribute("aria-hidden","false");
    $("columnEditorSearch")?.focus({preventScroll:true});
  }
  function renderColumnEditor(){
    const modal=$("columnEditorModal");
    const q=($("columnEditorSearch")?.value||"").trim().toLocaleLowerCase("vi");
    const categories=[
      ["Kết quả và chi tiêu",["spend","results","lead_results","purchase_roas"]],
      ["Phân phối",["impressions","reach","frequency","cpm"]],
      ["Hiệu quả và lượt click",["clicks","unique_clicks","inline_link_clicks","inline_link_click_ctr","cost_per_inline_link_click","outbound_clicks","ctr","cpc","outbound_clicks_ctr","cost_per_outbound_click"]],
      ["Lưu lượng truy cập",["action:landing_page_view"]],
      ["Lượt tương tác",["action:post_engagement","action:page_engagement","action:post_reaction","action:comment","action:post_save"]],
      ["Lượt tương tác với video",["video_play_actions","video_30_sec_watched_actions","video_p25_watched_actions","video_p50_watched_actions","video_p75_watched_actions","video_p95_watched_actions","video_p100_watched_actions","cost_per_thruplay"]],
      ["Tin nhắn và khách hàng tiềm năng",["action:onsite_conversion.messaging_first_reply","lead_results","results"]],
      ["Doanh số và chuyển đổi",["action:purchase","action:add_to_cart","action:initiated_checkout","purchase_roas"]],
      ["Ứng dụng và nhóm",["action:mobile_app_install","action:app_custom_event","action:onsite_conversion.group_join"]],
      ["Thiết lập và thông tin đối tượng",["quality_ranking","engagement_rate_ranking","conversion_rate_ranking","date_start","date_stop","account_name","account_id","campaign_name","campaign_id","adset_name","adset_id","ad_name","ad_id","account_currency"]]
    ];
    const byKey=COLUMN_BY_KEY;
    const selectedKeys=new Set(editingColumnKeys);
    const selected=editingColumnKeys.map(k=>byKey.get(k)).filter(Boolean);
    $("columnEditorSelectedCount").textContent="Đã chọn "+selected.length+" cột";
    $("columnEditorSelected").innerHTML=selected.map((x,i)=>'<div class="column-selected-item" draggable="true" data-key="'+safeText(x.key)+'"><span class="column-grip">⠿</span><span>'+safeText(x.label)+'</span><button type="button" data-remove-column="'+safeText(x.key)+'" aria-label="Bỏ cột">×</button></div>').join("")||'<p class="column-editor-empty">Chưa chọn cột nào.</p>';
    $("columnEditorCategories").innerHTML=categories.map(([name,keys])=>{
      const items=keys.map(k=>byKey.get(k)).filter(Boolean).filter(x=>!q||x.label.toLocaleLowerCase("vi").includes(q));
      if(!items.length)return "";
      return '<section class="column-category"><h4>'+safeText(name)+'</h4><div class="column-option-grid">'+items.map(x=>'<label class="column-option"><input type="checkbox" data-add-column="'+safeText(x.key)+'" '+(selectedKeys.has(x.key)?"checked":"")+'><span>'+safeText(x.label)+'</span></label>').join("")+'</div></section>';
    }).join("");
    $("columnEditorName").value=editingPresetName;
    $("columnEditorSaved").innerHTML=readCustomPresets().map(x=>'<div class="column-saved-row"><button type="button" data-load-preset="'+safeText(x.id)+'">'+safeText(x.name)+'</button><button type="button" data-delete-preset="'+safeText(x.id)+'" aria-label="Xóa bộ cột">×</button></div>').join("")||'<p class="column-editor-empty">Chưa có bộ cột tự lưu.</p>';
  }
  function closeColumnEditor(){
    const modal=$("columnEditorModal");
    if(!modal)return;
    const wasOpen=modal.classList.contains("open");
    modal.classList.remove("open");
    modal.setAttribute("aria-hidden","true");
    const returnFocus=columnEditorReturnFocus;
    columnEditorReturnFocus=null;
    if(wasOpen && returnFocus?.isConnected) returnFocus.focus({preventScroll:true});
  }
  function saveCustomColumns(){
    const name=$("columnEditorName").value.trim();
    if(!name){showNotice("Hãy nhập tên bộ cột trước khi lưu.","warning");return;}
    if(!editingColumnKeys.length){showNotice("Hãy chọn ít nhất một cột.","warning");return;}
    const presets=readCustomPresets();
    const existing=presets.findIndex(x=>x.name.toLocaleLowerCase("vi")===name.toLocaleLowerCase("vi"));
    const id=existing>=0?presets[existing].id:"custom_"+Date.now().toString(36);
    const item={id,name,columns:[...editingColumnKeys]};
    if(existing>=0)presets[existing]=item;else presets.push(item);
    writeCustomPresets(presets);
    // Add the option before assigning select.value; otherwise the browser
    // cannot activate a custom ID that is not yet present in the <select>.
    renderCustomPresetOptions();
    activateCustomColumns(item);
    closeColumnEditor();
    showNotice("Đã lưu bộ cột: "+name,"success");
  }
  function activateCustomColumns(item){
    activeCustomColumns=[...item.columns];
    $("columnPreset").value=item.id;
    state.page=1;
    renderTable();
  }
  function renderCustomPresetOptions(){
    const select=$("columnPreset");
    if(!select)return;
    select.querySelectorAll("option[data-custom-preset]").forEach(x=>x.remove());
    readCustomPresets().forEach(x=>{const o=document.createElement("option");o.value=x.id;o.textContent="Tùy chỉnh: "+x.name;o.dataset.customPreset="1";select.appendChild(o);});
  }
  function initColumnEditor(){
    if($("columnEditorModal"))return;
    const modal=document.createElement("div");
    modal.id="columnEditorModal";modal.className="column-editor-modal";
    modal.setAttribute("aria-hidden","true");
    modal.innerHTML='<section class="column-editor-dialog" role="dialog" aria-modal="true" aria-labelledby="columnEditorTitle" tabindex="-1"><header class="column-editor-header"><div><strong id="columnEditorTitle">Tùy chỉnh cột</strong><small>Chọn chỉ số, sắp xếp và lưu bộ cột</small></div><button type="button" data-close-column-editor aria-label="Đóng">×</button></header><div class="column-editor-body"><section class="column-editor-left"><input id="columnEditorSearch" type="search" placeholder="Tìm cài đặt cột hoặc số liệu..."><div id="columnEditorCategories"></div></section><aside class="column-editor-right"><strong id="columnEditorSelectedCount">Đã chọn 0 cột</strong><p>Kéo và thả để sắp xếp.</p><div id="columnEditorSelected"></div><div class="column-saved-presets"><strong>Bộ cột đã lưu</strong><div id="columnEditorSaved"></div></div></aside></div><footer class="column-editor-footer"><input id="columnEditorName" type="text" placeholder="Tên bộ cột để lưu"><button type="button" class="btn btn-light" data-close-column-editor>Hủy</button><button type="button" class="btn btn-primary" data-save-column-preset>Lưu</button></footer></section>';
    document.body.appendChild(modal);
    modal.addEventListener("click",e=>{
      if(e.target===modal||e.target.closest("[data-close-column-editor]")){closeColumnEditor();return;}
      const add=e.target.closest("[data-add-column]");
      if(add){const key=add.dataset.addColumn;editingColumnKeys=add.checked?[...editingColumnKeys,key]:editingColumnKeys.filter(x=>x!==key);renderColumnEditor();return;}
      const remove=e.target.closest("[data-remove-column]");
      if(remove){editingColumnKeys=editingColumnKeys.filter(x=>x!==remove.dataset.removeColumn);renderColumnEditor();return;}
      const load=e.target.closest("[data-load-preset]");
      if(load){const p=readCustomPresets().find(x=>x.id===load.dataset.loadPreset);if(p){editingPresetName=p.name;editingColumnKeys=[...p.columns];renderColumnEditor();}return;}
      const del=e.target.closest("[data-delete-preset]");
      if(del){writeCustomPresets(readCustomPresets().filter(x=>x.id!==del.dataset.deletePreset));renderColumnEditor();renderCustomPresetOptions();return;}
      if(e.target.closest("[data-save-column-preset]"))saveCustomColumns();
    });
    modal.addEventListener("input",e=>{if(e.target.id==="columnEditorSearch")renderColumnEditor();});
    const list=$("columnEditorSelected");
    list.addEventListener("dragstart",e=>{const item=e.target.closest("[data-key]");if(item)e.dataTransfer.setData("text/plain",item.dataset.key);});
    list.addEventListener("dragover",e=>{if(e.target.closest("[data-key]"))e.preventDefault();});
    list.addEventListener("drop",e=>{const target=e.target.closest("[data-key]");if(!target)return;e.preventDefault();const key=e.dataTransfer.getData("text/plain"),from=editingColumnKeys.indexOf(key),to=editingColumnKeys.indexOf(target.dataset.key);if(from<0||to<0||from===to)return;editingColumnKeys.splice(to,0,editingColumnKeys.splice(from,1)[0]);renderColumnEditor();});
    renderCustomPresetOptions();
    $("customizeColumnsBtn")?.addEventListener("click",openColumnEditor);
  }

  // =====================================
  // TABLE
  // =====================================
  // TABLE
  // =====================================

  // Debounce rapid search input so a long Ads Manager list is scanned and
  // rendered once after typing pauses, rather than once for every keystroke.
  const TABLE_SEARCH_DEBOUNCE_MS = 120;
  const TABLE_SEARCH_PREFIX_DEBOUNCE_MS = 50;
  let tableSearchTimer = null;

  // Cache normalized search fields on stable aggregated rows. Table search
  // changes frequently, while the underlying row identity and metadata usually
  // remain unchanged between keystrokes.
  const tableSearchCache = new WeakMap();
  const TABLE_SEARCH_MAX_CACHED_MATCHES = 5000;
  const TABLE_SEARCH_CACHE_MAX_SOURCE_RATIO = 0.75;
  // Keep only small result sets so the next character can filter the previous
  // matches instead of rescanning every aggregated object. The source-array
  // identity and hierarchy level guard against stale results after navigation.
  let tableSearchMatchCache = null;

  function getTableSearchValue(row, level) {
    const cached = tableSearchCache.get(row);
    if (cached && cached.level === level) return cached.value;

    // One normalized string replaces a per-row fields array and several small
    // strings while retaining exactly the same searchable metadata.
    const value = level === "campaign"
      ? `${row.campaign_name || ""} ${row.account_name || ""} ${row.account_id || ""} ${row.campaign_id || ""}`.toLocaleLowerCase("vi")
      : level === "adset"
        ? `${row.adset_name || ""} ${row.adset_id || ""}`.toLocaleLowerCase("vi")
        : `${row.ad_name || ""} ${row.ad_id || ""}`.toLocaleLowerCase("vi");

    tableSearchCache.set(row, { level, value });
    return value;
  }

  function renderTable() {
    // Any explicit render (pagination, preset change, drilldown or refresh)
    // supersedes a pending debounced search and uses the latest input value.
    if (tableSearchTimer !== null) {
      window.clearTimeout(tableSearchTimer);
      tableSearchTimer = null;
    }

    const query = $("tableSearch")
      .value
      .trim()
      .toLocaleLowerCase("vi");

    // loadRows() already scopes state.rows to the active account(s). Keep the
    // cached aggregate source intact and avoid constructing a full filtered
    // array for searches that may match thousands of objects.
    const sourceRows = aggregateByObject(state.rows);
    const requestedPage = Math.max(1, state.page || 1);
    let rowCount = 0;
    let visible = [];
    let pages = 1;

    if (!query) {
      // An empty query restores the full source order and releases any cached
      // narrow result set.
      tableSearchMatchCache = null;
      rowCount = sourceRows.length;
      pages = Math.max(1, Math.ceil(rowCount / PAGE_SIZE));
      state.page = Math.min(requestedPage, pages);

      const start = (state.page - 1) * PAGE_SIZE;
      const end = Math.min(start + PAGE_SIZE, rowCount);
      for (let index = start; index < end; index++) {
        visible.push(sourceRows[index]);
      }
    } else {
      const cachedSearch = tableSearchMatchCache;
      const canReusePrefix = Boolean(
        cachedSearch &&
        cachedSearch.sourceRows === sourceRows &&
        cachedSearch.level === state.level &&
        query.startsWith(cachedSearch.query)
      );
      const canReuseExact = canReusePrefix &&
        query === cachedSearch.query;
      const candidateRows = canReusePrefix
        ? cachedSearch.rows
        : sourceRows;

      if (canReuseExact) {
        // Pagination and other renders for the same query can use its cached
        // matches directly: no substring scan and no extra filtered array.
        rowCount = candidateRows.length;
        pages = Math.max(1, Math.ceil(rowCount / PAGE_SIZE));
        state.page = Math.min(requestedPage, pages);
        const start = (state.page - 1) * PAGE_SIZE;
        const end = Math.min(start + PAGE_SIZE, rowCount);
        for (let index = start; index < end; index++) {
          visible.push(candidateRows[index]);
        }
      } else {
        const requestedStart = (requestedPage - 1) * PAGE_SIZE;
        const cacheLimit = Math.min(
          TABLE_SEARCH_MAX_CACHED_MATCHES,
          Math.floor(sourceRows.length * TABLE_SEARCH_CACHE_MAX_SOURCE_RATIO)
        );
        let nextMatches = query.length >= 2 ? [] : null;

        for (const row of candidateRows) {
          if (!getTableSearchValue(row, state.level).includes(query)) continue;
          if (nextMatches) {
            if (nextMatches.length < cacheLimit) {
              nextMatches.push(row);
            } else {
              // Do not retain a second near-full copy for broad searches.
              nextMatches = null;
            }
          }
          if (rowCount >= requestedStart && visible.length < PAGE_SIZE) {
            visible.push(row);
          }
          rowCount++;
        }

        pages = Math.max(1, Math.ceil(rowCount / PAGE_SIZE));
        state.page = Math.min(requestedPage, pages);

        // Only an invalidated page needs a second scan after the page clamp.
        // Reuse the narrower candidate set when the query extends a prior one.
        if (state.page !== requestedPage) {
          visible = [];
          const clampedStart = (state.page - 1) * PAGE_SIZE;
          let matched = 0;
          for (const row of candidateRows) {
            if (!getTableSearchValue(row, state.level).includes(query)) continue;
            if (matched >= clampedStart && visible.length < PAGE_SIZE) {
              visible.push(row);
            }
            matched++;
          }
        }

        if (nextMatches && nextMatches.length === rowCount) {
          tableSearchMatchCache = {
            sourceRows,
            level: state.level,
            query,
            rows: nextMatches
          };
        } else {
          tableSearchMatchCache = null;
        }
      }
    }

    state.filteredRowCount = rowCount;

    const activePreset = $("columnPreset")?.value || "performance";
    const customPreset = readCustomPresets().find(x => x.id === activePreset);
    const customKeys = customPreset?.columns ||
      (activeCustomColumns && activePreset.startsWith("custom_")
        ? activeCustomColumns
        : null);
    const presetMetrics = customKeys
      ? customKeys.map(key => {
          const found = COLUMN_BY_KEY.get(key);
          return found ? [found.label, key] : null;
        }).filter(Boolean)
      : (TABLE_PRESETS[activePreset] || TABLE_PRESETS.performance);
    const identityHeaders = state.level === "campaign"
      ? ["Tài khoản", "Chiến dịch"]
      : state.level === "adset"
        ? ["Nhóm quảng cáo"]
        : ["Quảng cáo"];
    const headers = [
      ...identityHeaders,
      ...(customKeys ? [] : ["Tiền tệ"]),
      ...presetMetrics.map(item => item[0])
    ];

    const headerRow = $("dataTable")
      .closest("table")
      .querySelector("thead tr");
    const columnStorageKey =
      `metaAdsTableColumnOrder:${state.level}:${activePreset}`;

    // Load the persisted order before creating any table DOM. For ordinary
    // unique column labels, both headers and body cells are emitted directly
    // in their final order, avoiding a second DOM pass and one fragment/array
    // allocation per visible row.
    let savedOrder = [];
    try {
      savedOrder = JSON.parse(localStorage.getItem(columnStorageKey) || "[]");
      if (!Array.isArray(savedOrder)) savedOrder = [];
    } catch (_) {
      savedOrder = [];
    }

    const headerKeySet = new Set(headers);
    const savedOrderSet = new Set(savedOrder);
    const desiredOrder = [
      ...savedOrder.filter(key => headerKeySet.has(key)),
      ...headers.filter(key => !savedOrderSet.has(key))
    ];

    const originalIndexByKey = new Map(
      headers.map((key, index) => [key, index])
    );
    const columnIndexes = desiredOrder.map(
      key => originalIndexByKey.get(key)
    );
    const originalKeySet = new Set(headers);
    const columnIndexSet = new Set(columnIndexes);
    const canRenderInDesiredOrder =
      headers.length === identityHeaders.length +
        (customKeys ? 0 : 1) + presetMetrics.length &&
      originalKeySet.size === headers.length &&
      columnIndexes.length === headers.length &&
      columnIndexes.every(index => Number.isInteger(index)) &&
      columnIndexSet.size === headers.length;

    const identityCellRenderers = state.level === "campaign"
      ? [
          row => `<td>${safeText(row.account_name || "—")}</td>`,
          row => `
            <td>
              <button
                class="row-link"
                data-action="open-campaign"
                data-id="${safeText(row.campaign_id)}"
                data-name="${safeText(row.campaign_name)}"
              >
                ${safeText(row.campaign_name || "—")} ↗
              </button>
            </td>
          `
        ]
      : state.level === "adset"
        ? [
            row => `
              <td>
                <button
                  class="row-link"
                  data-action="open-adset"
                  data-id="${safeText(row.adset_id)}"
                  data-name="${safeText(row.adset_name)}"
                >
                  ${safeText(row.adset_name || "—")} ↗
                </button>
              </td>
            `
          ]
        : [
            row => `
              <td>
                <button
                  class="row-link"
                  data-action="open-ad"
                  data-id="${safeText(row.ad_id || row._object_id)}"
                  data-name="${safeText(row.ad_name || "Quảng cáo")}"
                  title="Bấm để xem nội dung và media quảng cáo"
                >
                  ${safeText(row.ad_name || "—")} ↗
                </button>
              </td>
            `
          ];

    const currencyCellRenderers = customKeys
      ? []
      : [
          row => `<td><span class="currency-tag">${safeText(
            row.account_currency || "—"
          )}</td>`
        ];

    const metricCellRenderers = presetMetrics.map(([, key]) => row => {
      const isIdentity = IDENTITY_METRIC_KEYS.has(key);
      const value = isIdentity ? (row[key] ?? null) : tableMetricValue(row, key);
      return `<td class="numeric" title="${value == null
        ? "Meta không trả dữ liệu cho chỉ số này"
        : ""}">${safeText(
          isIdentity
            ? (value ?? "—")
            : formatTableMetric(value, key, row.account_currency)
        )}</td>`;
    });
    const columnRenderers = [
      ...identityCellRenderers,
      ...currencyCellRenderers,
      ...metricCellRenderers
    ];

    // Duplicate labels and malformed legacy orders retain the previous
    // DOM-reorder fallback. Valid unique labels render once, already ordered.
    const renderIndexes = canRenderInDesiredOrder
      ? columnIndexes
      : headers.map((_, index) => index);
    const renderedHeaders = canRenderInDesiredOrder
      ? desiredOrder
      : headers;

    if (headerRow) {
      headerRow.innerHTML = renderedHeaders
        .map(header => `
          <th draggable="true" data-column-key="${safeText(header)}"
              title="Kéo để thay đổi thứ tự cột">
            <span class="column-drag-handle" aria-hidden="true">⠿</span>
            ${safeText(header)}
          </th>
        `)
        .join("");
    }

    $("dataTable").innerHTML = visible.map(row => `
      <tr>${renderIndexes.map(index => columnRenderers[index](row)).join("")}</tr>
    `).join("") || `
      <tr>
        <td colspan="${headers.length}"
            style="text-align:center;padding:30px;color:#929caf">
          Không có dữ liệu phù hợp với bộ lọc.
        </td>
      </tr>
    `;

    if (!canRenderInDesiredOrder) {
      // Preserve the legacy fallback for duplicate labels or malformed
      // persisted orders, where a one-to-one header-to-cell index is unsafe.
      const originalKeys = [...headerRow.children].map(
        th => th.dataset.columnKey
      );
      const originalIndexByHeader = new Map(
        originalKeys.map((key, index) => [key, index])
      );
      const fallbackIndexes = desiredOrder.map(
        key => originalIndexByHeader.get(key)
      );
      const fallbackIndexSet = new Set(fallbackIndexes);
      const canBatchReorder =
        fallbackIndexes.length === headers.length &&
        new Set(originalKeys).size === originalKeys.length &&
        fallbackIndexes.every(index => Number.isInteger(index)) &&
        fallbackIndexSet.size === headers.length;

      if (canBatchReorder) {
        const reorderCells = row => {
          if (row.cells.length !== headers.length) return;
          const cells = [...row.cells];
          const fragment = document.createDocumentFragment();
          for (const index of fallbackIndexes) {
            fragment.appendChild(cells[index]);
          }
          row.appendChild(fragment);
        };

        reorderCells(headerRow);
        [...$("dataTable").rows].forEach(reorderCells);
      } else {
        function moveColumn(fromIndex, toIndex) {
          if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) return;

          headerRow.insertBefore(
            headerRow.children[fromIndex],
            headerRow.children[toIndex] || null
          );

          [...$("dataTable").rows].forEach(row => {
            if (row.cells.length !== headers.length) return;
            row.insertBefore(
              row.cells[fromIndex],
              row.cells[toIndex] || null
            );
          });
        }

        desiredOrder.forEach((key, targetIndex) => {
          const currentIndex = [...headerRow.children].findIndex(
            th => th.dataset.columnKey === key
          );
          moveColumn(currentIndex, targetIndex);
        });
      }
    }

    // Kéo tiêu đề cột để đổi vị trí; cấu hình được giữ sau khi tải lại trang.
    headerRow.ondragstart = event => {
      const th = event.target.closest("th[data-column-key]");
      if (!th) return;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", th.dataset.columnKey);
      th.classList.add("column-dragging");
    };

    headerRow.ondragend = () => {
      headerRow.querySelectorAll("th").forEach(th =>
        th.classList.remove("column-dragging")
      );
    };

    headerRow.ondragover = event => {
      if (event.target.closest("th[data-column-key]")) {
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
      }
    };

    headerRow.ondrop = event => {
      const target = event.target.closest("th[data-column-key]");
      if (!target) return;
      event.preventDefault();

      const draggedKey = event.dataTransfer.getData("text/plain");
      const targetKey = target.dataset.columnKey;
      if (!draggedKey || draggedKey === targetKey) return;

      const order = [...headerRow.children].map(th => th.dataset.columnKey);
      const from = order.indexOf(draggedKey);
      const to = order.indexOf(targetKey);
      if (from < 0 || to < 0) return;

      order.splice(to, 0, order.splice(from, 1)[0]);

      try {
        localStorage.setItem(columnStorageKey, JSON.stringify(order));
      } catch (_) {
        showNotice("Trình duyệt không cho phép lưu thứ tự cột.", "warning");
      }

      renderTable();
    };

    $("rowCount").textContent =
      `${fmtNumber(rowCount)} đối tượng quảng cáo ` +
      "(đã cộng dồn theo ID)";

    $("pageInfo").textContent =
      `Trang ${state.page}/${pages} · Hiển thị ${visible.length}/${rowCount}`;

    $("prevPage").disabled = state.page <= 1;
    $("nextPage").disabled = state.page >= pages;
  }

  // =====================================
  // RENDER DASHBOARD
  // =====================================

  function renderDashboard() {
    // loadRows() has already scoped state.rows to the active accounts.
    const rows = state.rows;
    const isManager = state.viewMode === "manager";
    const activeAccounts = getActiveAccounts();

    let accountLabel = "";

    if (isManager) {
      const account = getSelectedAccount();

      accountLabel = account
        ? `${account.name || "Tài khoản"} · ${account.account_id}`
        : "Chưa chọn tài khoản";
    } else {
      accountLabel = state.accountScope === "all"
        ? `Tất cả ${activeAccounts.length} tài khoản`
        : `${activeAccounts.length} tài khoản được chọn`;
    }

    $("dashboard").classList.remove("hidden");

    $("periodLabel").textContent =
      `${$("dateFrom").value} đến ${$("dateTo").value} · ${accountLabel}`;

    syncManagerNav();

    $("chartGrid").classList.toggle("hidden", isManager);

    const tablePanel = document.querySelector(".table-panel");

    if (tablePanel) {
      tablePanel.classList.toggle("hidden", !isManager);
    }

    $("managerModeHint").classList.toggle("hidden", !isManager);

    if (isManager) {
      renderKPIs(rows, state.managerMetrics);

      $("tableTitle").textContent =
        "Hiệu quả cộng dồn theo đối tượng";

      destroyCharts();
      // Let aggregateByObject cache by the stable state.rows reference so
      // pagination, search, preset changes and column reorders reuse it.
      renderTable();
    } else {
      const metrics =
        state.dashboardMetrics || collectDashboardMetrics(rows);
      renderKPIs(rows, metrics);
      drawCharts(rows, metrics);
    }
  }

  // =====================================
  // VIEW MODE
  // =====================================

  function setViewMode(mode) {
    if (!["dashboard", "manager"].includes(mode)) return;
    if (state.viewMode === mode) return;

    if (state.viewMode === "manager" && mode === "dashboard") {
      clearAllManagerChildIndexes();
    }

    if (mode === "manager") {
      const currentAccounts = getActiveAccounts();
      const nextAccount = currentAccounts[0] || state.accounts[0];

      if (nextAccount) {
        state.selectedManagerAccountId =
          normalizeAccountId(nextAccount.account_id);

        $("accountFilter").value =
          state.selectedManagerAccountId;
      }
    }

    state.viewMode = mode;

    $("dashboardNav").classList.toggle(
      "active",
      mode === "dashboard"
    );

    $("managerNav").classList.toggle(
      "active",
      mode === "manager"
    );

    document.querySelector(".manager-nav")
      .classList.toggle("hidden", mode !== "manager");

    resetHierarchy();

    updateAccountPickerLabel();
    renderAccountPicker("");

    syncManagerNav();
    loadRows();
  }

  // =====================================
  // TABLE NAVIGATION
  // =====================================

  function openCampaign(button, event) {
    if (state.viewMode !== "manager") return;

    const campaignId = button.dataset.id;
    if (!campaignId) return;

    state.selectedCampaignId = campaignId;
    state.selectedCampaignName = button.dataset.name || "";

    state.selectedAdsetId = null;
    state.selectedAdsetName = null;

    state.level = "adset";

    syncManagerNav();
    if (event?.detail === 0) focusManagerLevelTab("adset");
    loadRows();
  }

  function openAdset(button, event) {
    if (state.viewMode !== "manager") return;

    const adsetId = button.dataset.id;
    if (!adsetId) return;

    state.selectedAdsetId = adsetId;
    state.selectedAdsetName = button.dataset.name || "";

    state.level = "ad";

    syncManagerNav();
    if (event?.detail === 0) focusManagerLevelTab("ad");
    loadRows();
  }

  // =====================================
  // AD CREATIVE DETAIL
  // =====================================

  function ensureCreativeModal() {
    let modal = $("adCreativeModal");
    if (modal) return modal;

    modal = document.createElement("div");
    modal.id = "adCreativeModal";
    modal.className = "creative-modal hidden";
    modal.setAttribute("aria-hidden", "true");
    modal.innerHTML = `
      <div class="creative-backdrop" data-creative-close></div>
      <section class="creative-dialog" role="dialog" aria-modal="true" aria-labelledby="creativeModalTitle" tabindex="-1">
        <header class="creative-dialog-header">
          <div>
            <div class="creative-eyebrow">META ADS CREATIVE</div>
            <h2 id="creativeModalTitle">Chi tiết quảng cáo</h2>
            <p id="creativeModalSubtitle"></p>
          </div>
          <button type="button" class="creative-close" data-creative-close aria-label="Đóng">×</button>
        </header>
        <div id="creativeModalBody" class="creative-dialog-body">
          <div class="creative-loading"><span class="spinner"></span> Đang tải nội dung quảng cáo từ Meta...</div>
        </div>
      </section>
    `;
    document.body.appendChild(modal);
    return modal;
  }

  function renderCreativeDetail(payload) {
    const creative = payload.creative || {};
    const ad = payload.ad || {};
    const rawMedia = Array.isArray(creative.media) ? creative.media : [];
    const hasVideoCreative = rawMedia.some(item => item?.type === "video" || item?.video_id || item?.source) ||
      !!creative.video_id || !!creative.object_story_spec?.video_data?.video_id ||
      !!creative.object_story_spec?.link_data?.video_id;

    // Video ad: chỉ hiển thị video, không biến thumbnail thành một ô ảnh riêng.
    // Image ad: chỉ giữ ảnh gốc/ảnh độ phân giải cao; loại thumbnail và các bản crop trùng.
    const media = hasVideoCreative
      ? rawMedia.filter(item => item?.type === "video" || item?.video_id || item?.source)
      : (() => {
          const candidates = rawMedia.filter(item => item?.type === "image" &&
            (item.original_url || item.original_image_url || item.image_url || item.url) &&
            !item.is_thumbnail && !item.is_crop && !/thumbnail|thumb|crop|p64x64|p160x160|sd+xd+/i.test(String(item.variant || item.role || "")));
          const byAsset = new Map();
          for (const item of candidates) {
            const url = item.original_url || item.original_image_url || item.image_url || item.url;
            const key = item.image_hash || item.asset_id || item.id || url.replace(/[?].*$/, "").replace(/_(?:s|p)\d+x\d+(?=\.)/i, "");
            const score = (Number(item.width) || 0) * (Number(item.height) || 0) +
              (item.original_url || item.original_image_url ? 1e12 : item.image_url ? 1e9 : 0);
            const previous = byAsset.get(key);
            if (!previous || score > previous.score) byAsset.set(key, { item: { ...item, url }, score });
          }
          return [...byAsset.values()].map(x => x.item);
        })();

    const mediaHtml = media.length
      ? media.map(item => {
          if (item.type === "image" && item.url) {
            return `
              <a class="creative-media-item" href="${safeText(item.url)}" target="_blank" rel="noopener noreferrer">
                <img src="${safeText(item.url)}" alt="Ảnh quảng cáo" loading="lazy">
                <span>Ảnh quảng cáo · Mở ảnh gốc</span>
              </a>
            `;
          }

          if (item.type === "video") {
            const source = /^https?:\/\//i.test(item.source || "")
              ? safeText(item.source)
              : "";
            const thumb = item.thumbnail_url && /^https?:\/\//i.test(item.thumbnail_url)
              ? `<img src="${safeText(item.thumbnail_url)}" alt="Thumbnail video" loading="lazy">`
              : "";
            const videoWidth = Number(item.width);
            const videoHeight = Number(item.height);
            const videoDimensions = Number.isFinite(videoWidth) &&
              Number.isFinite(videoHeight) &&
              videoWidth > 0 &&
              videoHeight > 0
              ? `width="${Math.round(videoWidth)}" height="${Math.round(videoHeight)}"`
              : "";
            const player = source
              ? `<video ${videoDimensions} class="creative-video-player" controls playsinline preload="metadata" poster="${safeText(item.thumbnail_url || "")}">
                   <source src="${source}" type="video/mp4">
                   Trình duyệt không hỗ trợ phát video.
                 </video>`
              : `<div class="creative-video-label">▶ Video quảng cáo</div>
                 <small>Meta chưa cấp URL phát video. Video ID: ${safeText(item.video_id || "—")}</small>`;
            return `
              <div class="creative-media-item creative-video-item">
                ${source ? "" : thumb}
                ${player}
                ${source ? `<a href="${source}" target="_blank" rel="noopener noreferrer">Mở video riêng ↗</a>` : ""}
              </div>
            `;
          }

          return "";
        }).join("")
      : '<div class="creative-empty">Meta không trả về media có thể hiển thị cho quảng cáo này.</div>';

    const links = [
      creative.instagram_permalink_url
        ? `<a href="${safeText(creative.instagram_permalink_url)}" target="_blank" rel="noopener noreferrer">Mở bài viết Instagram ↗</a>`
        : "",
      creative.destination_url
        ? `<a href="${safeText(creative.destination_url)}" target="_blank" rel="noopener noreferrer">Mở liên kết đích ↗</a>`
        : "",
      creative.object_story_id
        ? `<a href="https://www.facebook.com/${safeText(creative.object_story_id)}" target="_blank" rel="noopener noreferrer">Mở bài viết Facebook ↗</a>`
        : ""
    ].filter(Boolean).join("");

    return `
      <div class="creative-meta-line">
        <span>Ad ID: ${safeText(ad.id || "—")}</span>
        <span>Creative ID: ${safeText(creative.id || "—")}</span>
        <span>Trạng thái: ${safeText(ad.effective_status || ad.status || "—")}</span>
      </div>

      <section class="creative-section">
        <h3>Nội dung quảng cáo</h3>
        <div class="creative-copy">${safeText(creative.primary_text || "Meta không trả về nội dung chính.")}</div>
        ${creative.title ? `<h4>${safeText(creative.title)}</h4>` : ""}
        ${creative.description ? `<p class="creative-description">${safeText(creative.description)}</p>` : ""}
        <div class="creative-cta">CTA: <strong>${safeText(creative.call_to_action_type || "Không có dữ liệu")}</strong></div>
      </section>

      <section class="creative-section">
        <h3>Ảnh và video quảng cáo</h3>
        <div class="creative-media-grid">${mediaHtml}</div>
      </section>

      ${links ? `<section class="creative-section creative-links"><h3>Liên kết</h3>${links}</section>` : ""}
    `;
  }

  async function openAdCreative(button) {
    const adId = String(button.dataset.id || "").trim();
    if (!/^\d+$/.test(adId)) {
      showNotice("Không tìm thấy Ad ID hợp lệ cho quảng cáo này.", "error");
      return;
    }

    const modal = ensureCreativeModal();
    if (!(button.closest("#adCreativeModal") && !modal.classList.contains("hidden"))) {
      creativeModalReturnFocus = button;
    }
    const title = $("creativeModalTitle");
    const subtitle = $("creativeModalSubtitle");
    const body = $("creativeModalBody");

    title.textContent = button.dataset.name || "Chi tiết quảng cáo";
    subtitle.textContent = `Ad ID: ${adId}`;
    body.innerHTML = '<div class="creative-loading"><span class="spinner"></span> Đang tải nội dung quảng cáo từ Meta...</div>';
    modal.classList.remove("hidden");
    modal.setAttribute("aria-hidden", "false");
    document.body.classList.add("creative-modal-open");
    modal.querySelector(".creative-close")?.focus({ preventScroll: true });

    try {
      const response = await fetch(AD_CREATIVE_API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        cache: "no-store",
        body: JSON.stringify({ ad_id: adId })
      });

      const payload = await response.json();

      if (!response.ok || !payload.success) {
        throw new Error(payload.error || `HTTP ${response.status}`);
      }

      body.innerHTML = renderCreativeDetail(payload);
    } catch (error) {
      body.innerHTML = `
        <div class="creative-error">
          <strong>Không tải được nội dung quảng cáo</strong>
          <p>${safeText(error.message || "Lỗi không xác định")}</p>
          <button type="button" class="btn btn-light" data-creative-retry data-id="${safeText(adId)}" data-name="${safeText(button.dataset.name || "")}">Thử lại</button>
        </div>
      `;
    }
  }

  function closeCreativeModal() {
    const modal = $("adCreativeModal");
    if (!modal) return;
    const wasOpen = !modal.classList.contains("hidden");
    modal.classList.add("hidden");
    modal.setAttribute("aria-hidden", "true");
    document.body.classList.remove("creative-modal-open");
    const returnFocus = creativeModalReturnFocus;
    creativeModalReturnFocus = null;
    if (wasOpen && returnFocus?.isConnected) {
      returnFocus.focus({ preventScroll: true });
    }
  }

  // =====================================
  // EVENTS
  // =====================================

  $("dashboardNav").addEventListener(
    "click",
    () => setViewMode("dashboard")
  );

  $("managerNav").addEventListener(
    "click",
    () => setViewMode("manager")
  );

  document.querySelector(".manager-nav")
    .classList.add("hidden");

  $("applyBtn").addEventListener("click", () => {
    loadRows();
  });

  $("refreshBtn").addEventListener("click", async () => {
    clearAllManagerChildIndexes();
    state.cache.clear();
    state.cacheRowCount = 0;
    await loadRows(true);
  });

  document.querySelectorAll(".level-tab")
    .forEach(tab => {
      tab.addEventListener("click", () => {
        setLevel(tab.dataset.level);
      });
      tab.addEventListener("keydown", handleManagerTabKeydown);
    });

  $("hierarchyBreadcrumb").addEventListener(
    "click",
    event => {
      const button = event.target.closest("[data-level]");

      if (button) {
        const level = button.dataset.level;
        setLevel(level);
        // syncManagerNav replaces the breadcrumb buttons; move focus to the
        // newly rendered crumb so mouse and keyboard activation both retain it.
        // Defer until the click's default action completes; otherwise a
        // keyboard-activated crumb removed during this handler can leave focus
        // on body even after the replacement button has received focus.
        window.requestAnimationFrame(() => {
          $("hierarchyBreadcrumb")
            .querySelector('[data-level="' + level + '"]')
            ?.focus({ preventScroll: true });
        });
      }
    }
  );

  $("dataTable").addEventListener("click", event => {
    const button = event.target.closest("[data-action]");
    if (!button) return;

    if (button.dataset.action === "open-campaign") {
      openCampaign(button, event);
    } else if (button.dataset.action === "open-adset") {
      openAdset(button, event);
    } else if (button.dataset.action === "open-ad") {
      openAdCreative(button);
    }
  });

  document.addEventListener("click", event => {
    if (event.target.closest("[data-creative-close]")) {
      closeCreativeModal();
      return;
    }

    const retry = event.target.closest("[data-creative-retry]");
    if (retry) openAdCreative(retry);
  });

  document.addEventListener("keydown", handleAccessibleModalKeydown);

  $("accountFilter").addEventListener("change", () => {
    const account = state.accounts.find(item =>
      normalizeAccountId(item.account_id) ===
      getSelectedAccountId()
    );

    if (!account) return;

    const nextAccountId = normalizeAccountId(account.account_id);
    if (state.selectedManagerAccountId !== nextAccountId) {
      clearAllManagerChildIndexes();
    }
    state.selectedManagerAccountId = nextAccountId;

    updateAccountPickerLabel();

    resetHierarchy();
    syncManagerNav();
    loadRows();
  });

  initColumnEditor();
  $("columnPreset")?.addEventListener("change", () => { activeCustomColumns=null; state.page = 1; renderTable(); });
  $("columnPreset")?.addEventListener("dblclick", openColumnEditor);

  $("tableSearch").addEventListener("input", event => {
    state.page = 1;

    if (tableSearchTimer !== null) {
      window.clearTimeout(tableSearchTimer);
    }

    const query = event.currentTarget.value
      .trim()
      .toLocaleLowerCase("vi");
    const cachedSearch = tableSearchMatchCache;
    const canNarrowCachedMatches = Boolean(
      cachedSearch &&
      query.length > cachedSearch.query.length &&
      query.startsWith(cachedSearch.query)
    );
    // A search that extends a small cached result set can render sooner.
    // Keep the normal delay for first searches, broad results and backspaces.
    const delay = canNarrowCachedMatches
      ? TABLE_SEARCH_PREFIX_DEBOUNCE_MS
      : TABLE_SEARCH_DEBOUNCE_MS;

    tableSearchTimer = window.setTimeout(() => {
      tableSearchTimer = null;
      renderTable();
    }, delay);
  });

  $("prevPage").addEventListener("click", () => {
    if (state.page > 1) {
      state.page--;
      renderTable();
    }
  });

  $("nextPage").addEventListener("click", () => {
    const pages = Math.max(
      1,
      Math.ceil(state.filteredRowCount / PAGE_SIZE)
    );

    if (state.page < pages) {
      state.page++;
      renderTable();
    }
  });

  // =====================================
  // INITIALIZATION
  // =====================================

  (async () => {
    try {
      await loadAccounts();

      initAccountPicker();
      initDatePicker();

      syncManagerNav();
      updateAccountPickerLabel();

      // Tải dữ liệu mặc định đúng một lần.
      await loadRows();

    } catch (error) {
      $("loading").classList.add("hidden");
      $("refreshBtn").disabled = false;

      showNotice(
        `Không tải được dữ liệu: ${error.message}. ` +
        "Hãy kiểm tra GitHub Pages và tệp data/accounts.json.",
        "error"
      );
    }
  })();

})();
