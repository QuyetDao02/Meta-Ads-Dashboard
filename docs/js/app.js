
(() => {
  "use strict";

  // =====================================
  // CONFIG
  // =====================================

  const DATA_ROOT = new URL("./data/", window.location.href);
  const PAGE_SIZE = 50;
  const CONCURRENCY = 8;

  const REACH_API_URL =
    "https://meta-ads-reach-api.quyetdao02.workers.dev/api/reach";

  const $ = id => document.getElementById(id);

  const state = {
    accounts: [],
    rows: [],
    filteredRows: [],
    page: 1,
    spendCharts: [],
    resultsChart: null,
    cache: new Map(),
    loading: false,
    reach: null,
    reachError: null,
    loadVersion: 0,
    viewMode: "dashboard",
    level: "campaign",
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
  parts.forEach(p => values[p.type] = p.value);

  return `${values.year}-${values.month}-${values.day}`;
}

function parseISO(value) {
  const [y, m, d] = value.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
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

  const date = parseISO(value);

  return new Intl.DateTimeFormat("vi-VN", {
    timeZone: "UTC",
    day: "numeric",
    month: "long",
    year: "numeric"
  }).format(date);
}

const today = hcmToday();
const defaultFrom = addDays(today, -6);

$("dateFrom").value = defaultFrom;
$("dateTo").value = today;

  // =====================================
  // NOTICE
  // =====================================

  function showNotice(message, type = "warning") {
    const el = $("notice");
    el.textContent = message;
    el.className = `notice ${type === "error" ? "error" : ""}`;
    el.classList.remove("hidden");
  }

  function hideNotice() {
    $("notice").classList.add("hidden");
  }

  // =====================================
  // FORMAT
  // =====================================

  function safeText(value) {
    return String(value ?? "").replace(/[&<>"']/g, ch => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    }[ch]));
  }

  function fmtNumber(value) {
    return new Intl.NumberFormat("vi-VN", {
      maximumFractionDigits: 0
    }).format(Number(value) || 0);
  }

  function fmtMoney(value, currency) {
    if (
      value === null ||
      value === undefined ||
      !Number.isFinite(Number(value))
    ) {
      return "—";
    }

    const n = Number(value);

    try {
      return new Intl.NumberFormat("vi-VN", {
        style: "currency",
        currency: currency || "USD",
        maximumFractionDigits:
          ["VND", "JPY", "KRW"].includes(currency) ? 0 : 2
      }).format(n);
    } catch (_) {
      return `${n.toLocaleString("vi-VN")} ${currency || ""}`;
    }
  }

  function monthKeys(start, end) {
    const result = [];
    const d = new Date(`${start}T00:00:00`);
    const last = new Date(`${end}T00:00:00`);

    d.setDate(1);

    while (d <= last) {
      result.push(
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`
      );
      d.setMonth(d.getMonth() + 1);
    }

    return result;
  }

  function sum(rows, field) {
    return rows.reduce(
      (total, row) => total + (Number(row[field]) || 0),
      0
    );
  }

  // =====================================
  // MANAGER NAVIGATION
  // =====================================

  function syncManagerNav() {
    document.querySelectorAll(".level-tab").forEach(tab => {
      const active = tab.dataset.level === state.level;
      tab.classList.toggle("active", active);
      tab.setAttribute("aria-selected", String(active));
    });

    const account =
      $("accountFilter").selectedOptions[0]?.textContent ||
      "Tất cả tài khoản";

    $("accountContext").textContent = account;

    const crumbs = [];

    crumbs.push(
      '<button class="crumb ' +
      (state.level === "campaign" ? "active" : "") +
      '" data-level="campaign">Tất cả chiến dịch</button>'
    );

    if (state.selectedCampaignId) {
      crumbs.push('<span class="crumb-sep">›</span>');
      crumbs.push(
        '<button class="crumb ' +
        (state.level === "adset" ? "active" : "") +
        '" data-level="adset">' +
        safeText(state.selectedCampaignName || "Chiến dịch đã chọn") +
        '</button>'
      );
    }

    if (state.selectedAdsetId) {
      crumbs.push('<span class="crumb-sep">›</span>');
      crumbs.push(
        '<button class="crumb ' +
        (state.level === "ad" ? "active" : "") +
        '" data-level="ad">' +
        safeText(state.selectedAdsetName || "Nhóm quảng cáo đã chọn") +
        '</button>'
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

    if (level === "campaign") {
      resetHierarchy();
    } else if (level === "adset") {
      state.selectedAdsetId = null;
      state.selectedAdsetName = null;

      if (!state.selectedCampaignId) {
        showNotice("Hãy chọn một chiến dịch trước.", "warning");
        return;
      }
    } else if (level === "ad") {
      if (!state.selectedCampaignId || !state.selectedAdsetId) {
        showNotice("Hãy chọn chiến dịch và nhóm quảng cáo trước.", "warning");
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

  async function fetchJSON(url) {
    const response = await fetch(url, {
      cache: "no-store"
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
      throw new Error("accounts.json không có cấu trúc accounts hợp lệ.");
    }

    state.accounts = payload.accounts.filter(account =>
      account &&
      account.account_id &&
      account.access_status !== "REMOVED_FROM_TOKEN"
    );

    const select = $("accountFilter");

    select.innerHTML =
      '<option value="all">Tất cả tài khoản đang hoạt động</option>';

    state.accounts.forEach(account => {
      const option = document.createElement("option");

      option.value = String(account.account_id);

      option.textContent =
        `${account.name || "Tài khoản"} · ` +
        `${account.account_id} · ` +
        `${account.currency || "?"}`;

      select.appendChild(option);
    });

    $("lastUpdated").textContent =
      `Danh sách TK: ${state.accounts.length}`;
  }

  // =====================================
  // CONCURRENT WORKER
  // =====================================

  async function Limit(items, limit, worker) {
    let index = 0;

    const workers = Array.from(
      { length: Math.min(limit, items.length) },
      async () => {
        while (index < items.length) {
          const current = index++;
          await worker(items[current], current);
        }
      }
    );

    await Promise.all(workers);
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
      throw new Error(
        result.error || `HTTP ${response.status}`
      );
    }

    return Number(result.reach) || 0;
  }

  async function loadReachForSelection(accounts, since, until) {
    state.reach = null;
    state.reachError = null;

    let level = "account";
    let filterField = null;
    let filterId = null;

    if (
      state.viewMode === "manager" &&
      state.level === "adset" &&
      state.selectedCampaignId
    ) {
      level = "campaign";
      filterField = "campaign.id";
      filterId = state.selectedCampaignId;
    }

    if (
      state.viewMode === "manager" &&
      state.level === "ad" &&
      state.selectedAdsetId
    ) {
      level = "adset";
      filterField = "adset.id";
      filterId = state.selectedAdsetId;
    }

    if (filterId) {
      const visibleAccountIds = new Set(
        state.rows.map(row => String(row.account_id))
      );

      accounts = accounts.filter(account =>
        visibleAccountIds.has(String(account.account_id))
      );
    }

    if (!accounts.length) {
      state.reachError = "Không xác định được tài khoản lấy Reach.";
      return;
    }

    let total = 0;
    let success = 0;
    const errors = [];

    await Limit(accounts, 5, async account => {
      try {
        const value = await fetchReach(
          account.account_id,
          since,
          until,
          level,
          filterField,
          filterId
        );

        total += value;
        success++;
      } catch (error) {
        errors.push(
          `${account.name || account.account_id}: ${error.message}`
        );
      }
    });

    if (success > 0) {
      state.reach = total;
    }

    if (errors.length) {
      state.reachError =
        `${errors.length} tài khoản không lấy được Reach: ` +
        errors.slice(0, 2).join(" | ");
    }

    if (!success) {
      state.reach = null;
      state.reachError =
        errors.slice(0, 3).join(" | ") ||
        "Không lấy được Reach từ Meta.";
    }
  }

  // =====================================
  // LOAD ACCOUNT MONTH
  // =====================================

  async function loadAccountMonth(accountId, month) {
    const key = `${accountId}/${month}`;

    if (state.cache.has(key)) {
      return state.cache.get(key);
    }

    const promise = fetchJSON(
      new URL(
        `ads/${encodeURIComponent(accountId)}/${month}.json`,
        DATA_ROOT
      )
    ).then(payload => {
      if (!payload || !Array.isArray(payload.data)) {
        throw new Error(`File ${key} không có mảng data hợp lệ.`);
      }

      return payload.data;
    });

    state.cache.set(key, promise);

    try {
      return await promise;
    } catch (error) {
      state.cache.delete(key);
      throw error;
    }
  }

  // =====================================
  // OBJECT ID
  // =====================================

  function getObjectId(row) {
    if (!row) return "";

    if (row.level === "campaign") {
      return String(row.campaign_id || "").trim();
    }

    if (row.level === "adset") {
      return String(row.adset_id || "").trim();
    }

    if (row.level === "ad") {
      return String(row.ad_id || "").trim();
    }

    return "";
  }

  function recordKey(row) {
    const accountId = String(row.account_id || "").trim();
    const objectId = getObjectId(row);
    const dateStart = String(row.date_start || "").trim();

    if (!accountId || !objectId || !dateStart) {
      return null;
    }

    return [
      accountId,
      row.level,
      objectId,
      dateStart
    ].join("|");
  }

  // =====================================
  // FILTER HIERARCHY
  // =====================================

  function matchesHierarchy(row) {
    if (state.level === "campaign") {
      return true;
    }

    if (
      state.level === "adset" &&
      state.selectedCampaignId
    ) {
      return String(row.campaign_id || "") ===
        String(state.selectedCampaignId);
    }

    if (state.level === "ad") {
      if (
        state.selectedCampaignId &&
        String(row.campaign_id || "") !==
          String(state.selectedCampaignId)
      ) {
        return false;
      }

      if (
        state.selectedAdsetId &&
        String(row.adset_id || "") !==
          String(state.selectedAdsetId)
      ) {
        return false;
      }
    }

    return true;
  }

  // =====================================
  // LOAD ALL DATA
  // =====================================

  async function loadRows() {
    const version = ++state.loadVersion;

    state.loading = true;

    $("refreshBtn").disabled = true;
    $("loading").classList.remove("hidden");
    $("dashboard").classList.add("hidden");

    hideNotice();

    try {
      const start = $("dateFrom").value;
      const end = $("dateTo").value;

      if (!start || !end || start > end) {
        throw new Error("Khoảng ngày không hợp lệ.");
      }

      const chosen = $("accountFilter").value;

      const accounts =
        chosen === "all"
          ? state.accounts
          : state.accounts.filter(
              account => String(account.account_id) === chosen
            );

      if (!accounts.length) {
        throw new Error("Không tìm thấy tài khoản phù hợp.");
      }

      const months = monthKeys(start, end);

      const jobs = accounts.flatMap(account =>
        months.map(month => ({
          account,
          month
        }))
      );

      const loaded = [];
      const errors = [];

      let completed = 0;

      await Limit(jobs, CONCURRENCY, async job => {
        try {
          const data = await loadAccountMonth(
            job.account.account_id,
            job.month
          );

          loaded.push(...data);
        } catch (error) {
          errors.push(
            `${job.account.name || job.account.account_id}/` +
            `${job.month}: ${error.message}`
          );
        }

        completed++;

        if (
          version === state.loadVersion &&
          $("loading").lastElementChild
        ) {
          $("loading").lastElementChild.textContent =
            `Đang tải dữ liệu ${completed}/${jobs.length} tệp...`;
        }
      });

      if (version !== state.loadVersion) return;

      // FILTER + DEDUPLICATE

      const dedupe = new Map();

      loaded.forEach(row => {
        if (!row || typeof row !== "object") return;
        if (!row.date_start) return;

        if (row.date_start < start || row.date_start > end) {
          return;
        }

        if (row.level !== state.level) return;
        if (!matchesHierarchy(row)) return;

        const key = recordKey(row);
        if (!key) return;

        if (!dedupe.has(key)) {
          dedupe.set(key, row);
        }
      });

      state.rows = [...dedupe.values()];

      state.rows.sort((a, b) =>
        (b.date_start || "").localeCompare(a.date_start || "")
      );

      state.page = 1;

      // RENDER

      renderDashboard();

      // LOAD REACH IN BACKGROUND

      state.reach = null;
      renderKPIs(state.rows);

      loadReachForSelection(accounts, start, end)
        .then(() => {
          if (version === state.loadVersion) {
            renderKPIs(state.rows);
          }
        })
        .catch(error => {
          if (version === state.loadVersion) {
            state.reach = null;
            state.reachError = error.message;
            renderKPIs(state.rows);
          }
        });

      if (errors.length) {
        showNotice(
          `Có ${errors.length} tệp dữ liệu không tải được. ` +
          errors.slice(0, 3).join(" | "),
          "warning"
        );
      }

    } catch (error) {
      if (version === state.loadVersion) {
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

  function renderKPIs(rows) {
    const spend = groupByCurrency(rows);
    const spendEl = $("spendKpis");

    const currencies = Object.keys(spend).sort();

    spendEl.innerHTML = currencies.length
      ? currencies.map(currency => `
          <div class="currency-line">
            <strong>${safeText(fmtMoney(spend[currency], currency))}</strong>
            <span>${safeText(currency)}</span>
          </div>
        `).join("")
      : '<div class="muted">Không có chi tiêu trong kỳ</div>';

    $("impressionsKpi").textContent =
      fmtNumber(sum(rows, "impressions"));

    $("reachKpi").textContent =
      state.reach === null
        ? "—"
        : fmtNumber(state.reach);

    $("reachKpi").title =
      state.reachError ||
      "Reach lấy trực tiếp từ Meta theo khoảng ngày.";

    $("clicksKpi").textContent =
      fmtNumber(sum(rows, "clicks"));

    $("resultsKpi").textContent =
      fmtNumber(sum(rows, "results"));

    const leadEl = $("leadKpi");

    if (leadEl) {
      leadEl.textContent =
        fmtNumber(sum(rows, "lead_results"));
    }
  }

  // =====================================
  // DAILY CHART DATA
  // =====================================

  function aggregateDaily(rows, field) {
    const map = new Map();

    rows.forEach(row => {
      const key = row.date_start;

      map.set(
        key,
        (map.get(key) || 0) +
        (Number(row[field]) || 0)
      );
    });

    return map;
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

  function drawCharts(rows) {
    const dates = [
      ...new Set(rows.map(row => row.date_start))
    ].sort();

    const currencies = [
      ...new Set(
        rows.map(row => row.account_currency || "UNKNOWN")
      )
    ].sort();

    const spendHost = $("spendCharts");

    state.spendCharts.forEach(chart => chart.destroy());
    state.spendCharts = [];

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

        const values = dates.map(date =>
          rows
            .filter(row =>
              row.date_start === date &&
              (row.account_currency || "UNKNOWN") === currency
            )
            .reduce(
              (total, row) =>
                total + (Number(row.spend) || 0),
              0
            )
        );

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
                    `${currency}: ${fmtMoney(context.parsed.y, currency)}`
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
                    new Intl.NumberFormat("vi-VN", {
                      notation: "compact",
                      maximumFractionDigits: 1
                    }).format(value)
                }
              }
            }
          }
        });

        state.spendCharts.push(chart);
      });
    }

    const resultsMap = aggregateDaily(rows, "results");

    if (state.resultsChart) {
      state.resultsChart.destroy();
    }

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

  function aggregateByObject(rows) {
    const groups = new Map();

    rows.forEach(row => {
      if (!row || row.level !== state.level) return;

      const accountId = String(row.account_id || "").trim();
      const objectId = getObjectId(row);

      if (!accountId || !objectId) return;

      const key = `${accountId}|${state.level}|${objectId}`;

      if (!groups.has(key)) {
        groups.set(key, {
          ...row,
          _object_id: objectId,
          _period_start: row.date_start || "",
          _period_end: row.date_stop || row.date_start || "",
          spend: 0,
          impressions: 0,
          clicks: 0,
          results: 0,
          lead_results: 0,
          reach: null,
          ctr: 0,
          cpc: null,
          _daily_rows: 0
        });
      }

      const item = groups.get(key);

      item.spend += Number(row.spend) || 0;
      item.impressions += Number(row.impressions) || 0;
      item.clicks += Number(row.clicks) || 0;
      item.results += Number(row.results) || 0;
      item.lead_results += Number(row.lead_results) || 0;
      item._daily_rows++;

      const dateStart = row.date_start || "";
      const dateStop = row.date_stop || dateStart;

      if (
        dateStart &&
        (!item._period_start || dateStart < item._period_start)
      ) {
        item._period_start = dateStart;
      }

      if (
        dateStop &&
        (!item._period_end || dateStop > item._period_end)
      ) {
        item._period_end = dateStop;
      }

      [
        "account_name",
        "campaign_name",
        "adset_name",
        "ad_name",
        "account_currency",
        "result_type"
      ].forEach(field => {
        if (row[field]) {
          item[field] = row[field];
        }
      });
    });

    return [...groups.values()]
      .map(item => {
        item.ctr = item.impressions
          ? (item.clicks / item.impressions) * 100
          : 0;

        item.cpc = item.clicks
          ? item.spend / item.clicks
          : null;

        item.reach = null;

        return item;
      })
      .sort((a, b) => b.spend - a.spend);
  }

  // =====================================
  // TABLE
  // =====================================

  function renderTable() {
    const query = $("tableSearch")
      .value
      .trim()
      .toLocaleLowerCase("vi");

    const sourceRows =
      state.viewMode === "manager"
        ? aggregateByObject(state.rows)
        : state.rows;

    const rows = sourceRows.filter(row => {
      if (!query) return true;

      const searchable = state.level === "campaign"
        ? [
            row.campaign_name,
            row.account_name,
            row.account_id,
            row.campaign_id
          ]
        : state.level === "adset"
          ? [
              row.adset_name,
              row.adset_id
            ]
          : [
              row.ad_name,
              row.ad_id
            ];

      return searchable.some(value =>
        String(value || "")
          .toLocaleLowerCase("vi")
          .includes(query)
      );
    });

    state.filteredRows = rows;

    const pages = Math.max(
      1,
      Math.ceil(rows.length / PAGE_SIZE)
    );

    state.page = Math.min(state.page, pages);

    const start = (state.page - 1) * PAGE_SIZE;
    const visible = rows.slice(start, start + PAGE_SIZE);

    const isManager = state.viewMode === "manager";

    const headers = isManager
      ? state.level === "campaign"
        ? [
            "Khoảng ngày",
            "Tài khoản",
            "Chiến dịch",
            "Tiền tệ",
            "Chi tiêu",
            "Hiển thị",
            "Nhấp",
            "CTR",
            "CPC",
            "Kết quả",
            "Lead"
          ]
        : state.level === "adset"
          ? [
              "Nhóm quảng cáo",
              "Tiền tệ",
              "Chi tiêu",
              "Hiển thị",
              "Nhấp",
              "CTR",
              "CPC",
              "Kết quả",
              "Lead"
            ]
          : [
              "Quảng cáo",
              "Tiền tệ",
              "Chi tiêu",
              "Hiển thị",
              "Nhấp",
              "CTR",
              "CPC",
              "Kết quả",
              "Lead"
            ]
      : [
          "Ngày",
          "Tài khoản",
          "Chiến dịch",
          "Nhóm quảng cáo",
          "Quảng cáo",
          "Tiền tệ",
          "Chi tiêu",
          "Hiển thị",
          "Nhấp",
          "CTR",
          "CPC",
          "Kết quả",
          "Lead"
        ];

    const headerRow = $("dataTable")
      .closest("table")
      .querySelector("thead tr");

    if (headerRow) {
      headerRow.innerHTML = headers
        .map(header => `<th>${safeText(header)}</th>`)
        .join("");
    }

    $("dataTable").innerHTML = visible.map(row => {
      const commonMetrics = `
        <td><span class="currency-tag">
          ${safeText(row.account_currency || "—")}
        </span></td>
        <td class="numeric">
          ${safeText(fmtMoney(row.spend, row.account_currency))}
        </td>
        <td class="numeric">${fmtNumber(row.impressions)}</td>
        <td class="numeric">${fmtNumber(row.clicks)}</td>
        <td class="numeric">
          ${Number(row.ctr || 0).toLocaleString("vi-VN", {
            maximumFractionDigits: 2
          })}%
        </td>
        <td class="numeric">
          ${safeText(fmtMoney(row.cpc, row.account_currency))}
        </td>
        <td class="numeric">${fmtNumber(row.results)}</td>
        <td class="numeric">${fmtNumber(row.lead_results)}</td>
      `;

      if (isManager && state.level === "campaign") {
        return `
          <tr>
            <td>
              ${safeText(
                `${row._period_start || "—"} – ${row._period_end || "—"}`
              )}
            </td>
            <td>${safeText(row.account_name || "—")}</td>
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
            ${commonMetrics}
          </tr>
        `;
      }

      if (isManager && state.level === "adset") {
        return `
          <tr>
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
            ${commonMetrics}
          </tr>
        `;
      }

      if (isManager && state.level === "ad") {
        return `
          <tr>
            <td>${safeText(row.ad_name || "—")}</td>
            ${commonMetrics}
          </tr>
        `;
      }

      return `
        <tr>
          <td>${safeText(row.date_start || "—")}</td>
          <td>${safeText(row.account_name || "—")}</td>
          <td>${safeText(row.campaign_name || "—")}</td>
          <td>${safeText(row.adset_name || "—")}</td>
          <td>${safeText(row.ad_name || "—")}</td>
          ${commonMetrics}
        </tr>
      `;
    }).join("") || `
      <tr>
        <td colspan="${headers.length}"
            style="text-align:center;padding:30px;color:#929caf">
          Không có dữ liệu phù hợp với bộ lọc.
        </td>
      </tr>
    `;

    $("rowCount").textContent =
      isManager
        ? `${fmtNumber(rows.length)} đối tượng quảng cáo (đã cộng dồn theo ID)`
        : `${fmtNumber(rows.length)} bản ghi theo ngày`;

    $("pageInfo").textContent =
      `Trang ${state.page}/${pages} · Hiển thị ${visible.length}/${rows.length}`;

    $("prevPage").disabled = state.page <= 1;
    $("nextPage").disabled = state.page >= pages;
  }

  // =====================================
  // RENDER DASHBOARD
  // =====================================

  function renderDashboard() {
    const rows = state.rows;
    const isManager = state.viewMode === "manager";

    $("dashboard").classList.remove("hidden");

    $("periodLabel").textContent =
      `${$("dateFrom").value} đến ${$("dateTo").value} · ` +
      `${$("accountFilter").selectedOptions[0].textContent}`;

    syncManagerNav();
    renderKPIs(rows);

    // Dashboard: hiện biểu đồ, ẩn bảng.
    // Trình quản lý: ẩn biểu đồ, hiện bảng.
    $("chartGrid").classList.toggle("hidden", isManager);

    const tablePanel = document.querySelector(".table-panel");

    if (tablePanel) {
      tablePanel.classList.toggle("hidden", !isManager);
    }

    $("managerModeHint").classList.toggle("hidden", !isManager);

    if (isManager) {
      $("tableTitle").textContent =
        "Hiệu quả cộng dồn theo đối tượng";

      destroyCharts();
      renderTable();
    } else {
      drawCharts(rows);
    }
  }

  // =====================================
  // VIEW MODE
  // =====================================

  function setViewMode(mode) {
    if (!["dashboard", "manager"].includes(mode)) return;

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
    syncManagerNav();
    loadRows();
  }

  // =====================================
  // TABLE NAVIGATION
  // =====================================

  function openCampaign(button) {
    const campaignId = button.dataset.id;
    if (!campaignId) return;

    state.selectedCampaignId = campaignId;
    state.selectedCampaignName = button.dataset.name || "";

    state.selectedAdsetId = null;
    state.selectedAdsetName = null;

    state.level = "adset";

    syncManagerNav();
    loadRows();
  }

  function openAdset(button) {
    const adsetId = button.dataset.id;
    if (!adsetId) return;

    state.selectedAdsetId = adsetId;
    state.selectedAdsetName = button.dataset.name || "";

    state.level = "ad";

    syncManagerNav();
    loadRows();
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

  $("applyBtn").addEventListener(
    "click",
    loadRows
  );

  $("refreshBtn").addEventListener(
    "click",
    async () => {
      state.cache.clear();
      await loadRows();
    }
  );

  document.querySelectorAll(".level-tab")
    .forEach(tab => {
      tab.addEventListener("click", () => {
        setLevel(tab.dataset.level);
      });
    });

  $("hierarchyBreadcrumb").addEventListener(
    "click",
    event => {
      const button = event.target.closest("[data-level]");

      if (button) {
        setLevel(button.dataset.level);
      }
    }
  );

  $("dataTable").addEventListener(
    "click",
    event => {
      const button = event.target.closest("[data-action]");

      if (!button) return;

      if (button.dataset.action === "open-campaign") {
        openCampaign(button);
      } else if (button.dataset.action === "open-adset") {
        openAdset(button);
      }
    }
  );

  $("accountFilter").addEventListener(
    "change",
    () => {
      resetHierarchy();
      syncManagerNav();
      loadRows();
    }
  );

  $("tableSearch").addEventListener(
    "input",
    () => {
      state.page = 1;
      renderTable();
    }
  );

  $("prevPage").addEventListener(
    "click",
    () => {
      if (state.page > 1) {
        state.page--;
        renderTable();
      }
    }
  );

  $("nextPage").addEventListener(
    "click",
    () => {
      const pages = Math.max(
        1,
        Math.ceil(state.filteredRows.length / PAGE_SIZE)
      );

      if (state.page < pages) {
        state.page++;
        renderTable();
      }
    }
  );

  // =====================================
  // INITIALIZATION
  // =====================================

  (async () => {
    try {
      await loadAccounts();
      syncManagerNav();
      await loadRows();
    } catch (error) {
      $("loading").classList.add("hidden");

      showNotice(
        `Không tải được danh sách tài khoản: ${error.message}. ` +
        `Hãy kiểm tra GitHub Pages và tệp data/accounts.json.`,
        "error"
      );
    }
  })();

})();
