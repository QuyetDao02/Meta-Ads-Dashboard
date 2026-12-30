import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";

const ROOT = process.cwd();
const EXTRA_CAMPAIGNS = Number(process.env.DASHBOARD_SMOKE_EXTRA_CAMPAIGNS || 55);
const EXPECTED_CAMPAIGNS = EXTRA_CAMPAIGNS + 1;
const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8"
};

function campaignRow({
  accountId,
  accountName,
  currency,
  campaignId,
  campaignName,
  date,
  spend,
  impressions,
  clicks,
  actions = [],
  actionTotals = null,
  inlineLinkClicks = 0,
  uniqueClicks = 0,
  purchaseRoas = null,
  outboundClicks = 0,
  postEngagement = null,
  videoPlays = null,
  frequency = 1,
  costPerThruplay = null
}) {
  const rawActions = postEngagement === null
    ? actions
    : [...actions, { action_type: "post_engagement", value: String(postEngagement) }];
  return {
    account_id: accountId,
    account_name: accountName,
    account_currency: currency,
    level: "campaign",
    campaign_id: campaignId,
    campaign_name: campaignName,
    date_start: date,
    date_stop: date,
    spend,
    impressions,
    clicks,
    unique_clicks: uniqueClicks,
    inline_link_clicks: inlineLinkClicks,
    outbound_clicks: outboundClicks,
    frequency,
    ...(costPerThruplay === null ? {} : { cost_per_thruplay: costPerThruplay }),
    ...(actionTotals ? { action_totals: actionTotals } : {}),
    raw_insights: {
      actions: rawActions,
      ...(videoPlays === null ? {} : {
        video_play_actions: [
          { action_type: "video_view", value: String(videoPlays) }
        ]
      }),
      ...(purchaseRoas === null ? {} : {
        purchase_roas: [
          { action_type: "omni_purchase", value: String(purchaseRoas) }
        ]
      })
    }
  };
}

const accounts = {
  accounts: [
    {
      account_id: "123456",
      id: "123456",
      name: "Smoke VND",
      currency: "VND",
      status: "active"
    },
    {
      account_id: "654321",
      id: "654321",
      name: "Smoke USD",
      currency: "USD",
      status: "active"
    }
  ]
};

const accountRows = {
  "123456": [
    campaignRow({
      accountId: "123456",
      accountName: "Smoke VND",
      currency: "VND",
      campaignId: "cmp-1",
      campaignName: "Campaign Alpha",
      date: "2026-12-01",
      spend: 100,
      impressions: 1000,
      clicks: 50,
      // Deliberately differ from raw actions to prove normalized action_totals
      // is the fast path for current rows; other fixtures exercise legacy fallback.
      actionTotals: {
        messaging_conversation_started_7d: 20,
        lead: 10,
        // Deliberately differ from raw actions to verify Manager's normalized fast path.
        post_engagement: 40
      },
      inlineLinkClicks: 10,
      outboundClicks: 5,
      postEngagement: 4,
      videoPlays: 100,
      frequency: 2.5,
      costPerThruplay: 5.5,
      actions: [
        { action_type: "messaging_conversation_started_7d", value: "2" },
        { action_type: "lead", value: "1" }
      ]
    }),
    {
      // Account-month files must not contain rows owned by another account.
      account_id: "654321",
      account_name: "Foreign row in VND file",
      account_currency: "USD",
      level: "campaign",
      campaign_id: "foreign-campaign",
      campaign_name: "Foreign campaign",
      date_start: "2026-12-01",
      date_stop: "2026-12-01",
      spend: 999999,
      impressions: 999999,
      clicks: 999999,
      raw_insights: { actions: [] }
    },
    campaignRow({
      accountId: "123456",
      accountName: "Smoke VND",
      currency: "VND",
      campaignId: "cmp-1",
      campaignName: "Campaign Alpha",
      date: "2026-12-02",
      spend: 200,
      impressions: 2000,
      clicks: 100,
      inlineLinkClicks: 20,
      outboundClicks: 10,
      postEngagement: 6,
      videoPlays: 200,
      uniqueClicks: 5,
      purchaseRoas: 1.2,
      frequency: 3.5,
      costPerThruplay: 8.5,
      actions: [
        // Split duplicate action values must be summed, while lower-priority
        // variants must not override the preferred action type.
        { action_type: "messaging_conversation_started_7d", value: "1" },
        { action_type: "messaging_conversation_started_7d", value: "2" },
        { action_type: "onsite_conversion.messaging_conversation_started", value: "999" },
        { action_type: "lead", value: "1" },
        { action_type: "lead", value: "1" },
        { action_type: "onsite_conversion.lead_grouped", value: "999" }
      ]
    }),
    ...Array.from({ length: EXTRA_CAMPAIGNS }, (_, index) =>
      campaignRow({
        accountId: "123456",
        accountName: "Smoke VND",
        currency: "VND",
        campaignId: `cmp-extra-${String(index + 1).padStart(2, "0")}`,
        campaignName: `Campaign Extra ${String(index + 1).padStart(2, "0")}`,
        date: "2026-12-01",
        spend: 1,
        impressions: 100,
        clicks: 1,
        inlineLinkClicks: 2,
        outboundClicks: 1,
        postEngagement: 3,
        videoPlays: 4,
        frequency: 1.7,
        costPerThruplay: 0.4
      })
    ),
    {
      account_id: "123456",
      account_name: "Smoke VND",
      account_currency: "VND",
      level: "adset",
      campaign_id: "cmp-1",
      campaign_name: "Campaign Alpha",
      adset_id: "set-1",
      adset_name: "Alpha Adset",
      date_start: "2026-12-01",
      date_stop: "2026-12-01",
      spend: 100,
      impressions: 1000,
      clicks: 50,
      raw_insights: { actions: [] }
    },
    {
      // Same campaign, different ad set: this ad must disappear after the
      // user drills into set-1.
      account_id: "123456",
      account_name: "Smoke VND",
      account_currency: "VND",
      level: "adset",
      campaign_id: "cmp-1",
      campaign_name: "Campaign Alpha",
      adset_id: "set-2",
      adset_name: "Beta Adset",
      date_start: "2026-12-01",
      date_stop: "2026-12-01",
      spend: 90,
      impressions: 900,
      clicks: 45,
      raw_insights: { actions: [] }
    },
    {
      account_id: "123456",
      account_name: "Smoke VND",
      account_currency: "VND",
      level: "ad",
      campaign_id: "cmp-1",
      campaign_name: "Campaign Alpha",
      adset_id: "set-1",
      adset_name: "Alpha Adset",
      ad_id: "30001",
      ad_name: "Alpha Ad",
      date_start: "2026-12-01",
      date_stop: "2026-12-01",
      spend: 100,
      impressions: 1000,
      clicks: 50,
      raw_insights: { actions: [] }
    },
    {
      // Same campaign, different ad set: excluded when set-1 is selected.
      account_id: "123456",
      account_name: "Smoke VND",
      account_currency: "VND",
      level: "ad",
      campaign_id: "cmp-1",
      campaign_name: "Campaign Alpha",
      adset_id: "set-2",
      adset_name: "Beta Adset",
      ad_id: "30002",
      ad_name: "Beta Ad",
      date_start: "2026-12-01",
      date_stop: "2026-12-01",
      spend: 90,
      impressions: 900,
      clicks: 45,
      raw_insights: { actions: [] }
    },
    // Duplicate campaign/day row: the later source row must replace the
    // earlier one without moving its first-seen position.
    campaignRow({
      accountId: "123456",
      accountName: "Smoke VND",
      currency: "VND",
      campaignId: "cmp-1",
      campaignName: "Campaign Alpha",
      date: "2026-12-01",
      spend: 150,
      impressions: 1050,
      clicks: 51,
      actionTotals: {
        messaging_conversation_started_7d: 20,
        lead: 10,
        // Deliberately differ from raw actions to verify Manager's normalized fast path.
        post_engagement: 40,
        // Explicit zero must remain present when merged with legacy rows.
        post_save: 0
      },
      inlineLinkClicks: 10,
      outboundClicks: 5,
      postEngagement: 4,
      videoPlays: 100,
      uniqueClicks: 4,
      purchaseRoas: 2.4,
      frequency: 2.5,
      costPerThruplay: 5.5,
      actions: [
        { action_type: "messaging_conversation_started_7d", value: "2" },
        { action_type: "lead", value: "1" }
      ]
    })
  ],
  "654321": [
    campaignRow({
      accountId: "654321",
      accountName: "Smoke USD",
      currency: "USD",
      campaignId: "cmp-1",
      campaignName: "Campaign Dollar",
      date: "2026-12-01",
      spend: 10,
      impressions: 500,
      clicks: 20,
      actions: [
        { action_type: "messaging_conversation_started_7d", value: "1" },
        { action_type: "lead", value: "1" }
      ]
    })
  ]
};

async function startStaticServer() {
  const server = createServer(async (request, response) => {
    try {
      const pathname = decodeURIComponent(
        new URL(request.url, "http://127.0.0.1").pathname
      );
      const relativePath = pathname === "/"
        ? "docs/index.html"
        : pathname.replace(/^\/+/, "");
      const absolutePath = path.resolve(ROOT, relativePath);

      if (
        absolutePath !== ROOT &&
        !absolutePath.startsWith(ROOT + path.sep)
      ) {
        response.writeHead(403).end("Forbidden");
        return;
      }

      const body = await readFile(absolutePath);
      const type = MIME_TYPES[path.extname(absolutePath)] || "application/octet-stream";
      response.writeHead(200, { "Content-Type": type });
      response.end(body);
    } catch {
      response.writeHead(404).end("Not found");
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  return {
    server,
    url: `http://127.0.0.1:${address.port}/docs/index.html`
  };
}

test("dashboard loads metrics, filters accounts, drills down and opens ad creative", async () => {
  const { server, url } = await startStaticServer();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const pageErrors = [];
  const reachRequests = [];
  const creativeRequests = [];
  const monthlyFileRequests = new Map();
  let monthlyFixtureMode = "large";
  let creativeFixtureMode = "video";
  let holdMonthlyResponses = false;
  let heldMonthlyResponses = 0;
  let staleBatchMonthlyRequests = 0;
  const releaseHeldMonthlyResponses = [];
  let holdFirstMonthlyResponse = false;
  let firstMonthlyResponseHeldResolve = null;
  let releaseFirstMonthlyResponse = null;
  let backpressureMonthlyRequests = 0;
  let backpressureWindowResolve = null;
  let holdFirstStaleMonthlyResponse = false;
  let firstStaleMonthlyResponseHeldResolve = null;
  let releaseFirstStaleMonthlyResponse = null;
  let staleBackpressureWindowResolve = null;
  let reachPage = null;
  let holdStaleReachResponses = false;
  let heldReachResponses = 0;
  let staleReachRequestCount = 0;
  let freshReachRequestCount = 0;
  let staleReachKey = null;
  const releaseHeldReachResponses = [];

  page.on("pageerror", error => pageErrors.push(error.message));

  // Install a deterministic Chart stub before page scripts run. Blocking
  // the external CDN prevents the real library from overwriting the stub.
  await page.addInitScript(() => {
    window.__chartConfigs = [];
    window.__chartLiveCount = 0;
    window.__chartDestroyCount = 0;
    window.Chart = class {
      constructor(context, config) {
        this.context = context;
        this.config = config;
        this.destroyed = false;
        window.__chartLiveCount++;
        window.__chartConfigs.push(config);
      }
      destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        window.__chartLiveCount--;
        window.__chartDestroyCount++;
      }
    };
  });
  await page.route(
    "https://cdn.jsdelivr.net/npm/chart.js@4.4.8/dist/chart.umd.min.js",
    route => route.abort()
  );
  await page.route("https://fonts.googleapis.com/**", route => route.abort());
  await page.route("https://fonts.gstatic.com/**", route => route.abort());
  await page.route("https://creative.test/**", async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (!pathname.endsWith(".svg")) return route.abort();
    const isWide = pathname.includes("wide");
    const width = isWide ? 1920 : 1080;
    const height = isWide ? 1080 : 1920;
    return route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#e5e7eb"/></svg>`
    });
  });

  await page.route("**/data/accounts.json", route =>
    route.fulfill({ json: accounts })
  );

  await page.route(/\/data\/ads\/\d+\/\d{4}-\d{2}\.json$/, async route => {
    const match = new URL(route.request().url()).pathname.match(
      /\/data\/ads\/(\d+)\/\d{4}-\d{2}\.json$/
    );
    const accountId = match?.[1];
    const month = new URL(route.request().url()).pathname.match(/\/(\d{4}-\d{2})\.json$/)?.[1];
    const requestKey = `${accountId}/${month}`;
    monthlyFileRequests.set(requestKey, (monthlyFileRequests.get(requestKey) || 0) + 1);
    if (month.startsWith("2027-")) {
      staleBatchMonthlyRequests++;
      if (staleBatchMonthlyRequests === 16) {
        staleBackpressureWindowResolve?.();
      }
    }
    if (holdFirstStaleMonthlyResponse && requestKey === "123456/2027-01") {
      await new Promise(resolve => {
        releaseFirstStaleMonthlyResponse = resolve;
        firstStaleMonthlyResponseHeldResolve?.();
      });
    }
    if (month.startsWith("2028-")) {
      backpressureMonthlyRequests++;
      if (backpressureMonthlyRequests === 16) {
        backpressureWindowResolve?.();
      }
    }
    if (holdFirstMonthlyResponse && requestKey === "123456/2028-01") {
      await new Promise(resolve => {
        releaseFirstMonthlyResponse = resolve;
        firstMonthlyResponseHeldResolve?.();
      });
    }
    if (holdMonthlyResponses) {
      heldMonthlyResponses++;
      await new Promise(resolve => releaseHeldMonthlyResponses.push(resolve));
    }
    const sourceData = accountRows[accountId];
    if (!sourceData) {
      return route.fulfill({ status: 404, json: { error: "unknown account" } });
    }

    const selectedCampaignId = "cmp-1";
    const selectedRows = monthlyFixtureMode === "large"
      ? sourceData
      : sourceData.filter(row =>
          row.level !== "campaign" || row.campaign_id === selectedCampaignId
        );
    const [year, monthNumber] = month.split("-").map(Number);
    const lateMetricCampaignId =
      "cmp-extra-" + String(EXTRA_CAMPAIGNS).padStart(2, "0");
    const data = selectedRows.map(row => {
      const day = Number(String(row.date_start || "").slice(-2)) || 1;
      const dateStart = new Date(Date.UTC(year, monthNumber - 1, day))
        .toISOString()
        .slice(0, 10);
      const result = { ...row, date_start: dateStart, date_stop: dateStart };

      if (row.level === "campaign" && row.campaign_id === lateMetricCampaignId) {
        // This object has no metric maps in January or later months. All three
        // sparse maps first appear in February and must transfer into the
        // already-created January aggregate without changing visible values.
        result.raw_insights = { actions: [] };
        delete result.action_totals;
        if (month === "2026-02") {
          result.action_totals = {
            post_engagement: 7,
            post_save: 0
          };
          result.raw_insights.video_play_actions = [
            { action_type: "video_view", value: "9" }
          ];
          result.raw_insights.purchase_roas = [
            { action_type: "omni_purchase", value: "3.3" }
          ];
        }
      }

      return result;
    });

    return route.fulfill({
      json: {
        account_id: accountId,
        month,
        updated_at: "2026-12-23T00:00:00+00:00",
        data
      }
    });
  });

  await page.route("https://meta-ads-reach-api.quyetdao02.workers.dev/api/reach", async route => {
    const request = route.request().postDataJSON();
    reachRequests.push(request);
    let reach = request.account_id === "123456" ? 333 : 222;
    if (request.level === "campaign") reach = 111;
    if (request.level === "adset") reach = 77;
    await route.fulfill({ json: { success: true, reach } });
  });

  await page.route("https://meta-ads-reach-api.quyetdao02.workers.dev/api/ad-creative", async route => {
    const request = route.request().postDataJSON();
    creativeRequests.push(request);
    await route.fulfill({
      json: {
        success: true,
        ad: { id: request.ad_id, effective_status: "ACTIVE" },
        creative: {
          id: "creative-smoke",
          primary_text: "Primary copy browser smoke test",
          title: "Creative smoke test",
          media: creativeFixtureMode === "video"
            ? [
                {
                  type: "video",
                  video_id: "video-smoke",
                  source: "https://creative.test/portrait-video.mp4",
                  thumbnail_url: "https://creative.test/video-poster.svg",
                  width: 720,
                  height: 1280
                },
                {
                  type: "image",
                  image_hash: "video-poster",
                  url: "https://creative.test/video-poster.svg",
                  variant: "thumbnail",
                  is_thumbnail: true
                }
              ]
            : [
                {
                  type: "image",
                  image_hash: "image-main",
                  original_url: "https://creative.test/original-portrait.svg",
                  width: 1080,
                  height: 1920,
                  variant: "original"
                },
                {
                  type: "image",
                  image_hash: "image-main",
                  image_url: "https://creative.test/thumbnail-portrait.svg",
                  width: 160,
                  height: 160,
                  variant: "p160x160",
                  is_thumbnail: true
                }
              ]
        }
      }
    });
  });

  try {
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() =>
      !document.querySelector("#dashboard")?.classList.contains("hidden")
    );

    const accountCombobox = page.locator("#accountSearch");
    assert.equal(await accountCombobox.getAttribute("role"), "combobox");
    assert.equal(await accountCombobox.getAttribute("aria-expanded"), "false");
    await accountCombobox.focus();
    await page.waitForFunction(() =>
      document.querySelector("#accountSearch")?.getAttribute("aria-expanded") === "true"
    );
    const accountListboxState = await page.evaluate(() => {
      const list = document.querySelector("#accountDropdownList");
      const options = [...(list?.querySelectorAll('[role="option"]') || [])];
      return {
        role: list?.getAttribute("role") || "",
        multiselectable: list?.getAttribute("aria-multiselectable") || "",
        count: options.length,
        allTabStopsRemoved: options.every(option => option.tabIndex === -1),
        activeDescendant: document.querySelector("#accountSearch")?.getAttribute("aria-activedescendant") || ""
      };
    });
    assert.deepEqual(accountListboxState, {
      role: "listbox",
      multiselectable: "true",
      count: 3,
      allTabStopsRemoved: true,
      activeDescendant: "account-option-all"
    }, "account picker must use a searchable listbox instead of placing every account in the Tab sequence");

    await page.keyboard.press("ArrowDown");
    assert.equal(await accountCombobox.getAttribute("aria-activedescendant"), "account-option-123456");
    await page.keyboard.press("End");
    assert.equal(await accountCombobox.getAttribute("aria-activedescendant"), "account-option-654321");
    await page.keyboard.press("Enter");
    assert.equal(await accountCombobox.getAttribute("aria-expanded"), "true");
    assert.equal(await page.evaluate(() => document.activeElement?.id || ""), "accountSearch");
    await page.keyboard.press("Escape");
    assert.equal(await accountCombobox.getAttribute("aria-expanded"), "false");
    assert.equal(await page.evaluate(() => document.activeElement?.id || ""), "accountSearch");

    await page.locator("#accountPickerToggle").click();
    await page.keyboard.press("Home");
    assert.equal(await accountCombobox.getAttribute("aria-activedescendant"), "account-option-all");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() =>
      document.querySelector("#accountSearch")?.value === "Tất cả tài khoản (2)"
    );
    assert.equal(await accountCombobox.getAttribute("aria-expanded"), "false");
    assert.equal(await page.evaluate(() => document.activeElement?.id || ""), "accountPickerToggle");

    await page.locator("#dateRangeButton").click();
    await page.waitForFunction(() =>
      document.querySelector("#dateRangeDropdown")?.getAttribute("aria-modal") === "false" &&
      document.querySelector("#dateRangeButton")?.getAttribute("aria-expanded") === "true"
    );
    await page.waitForFunction(() =>
      document.activeElement?.matches("#calendarMonths .calendar-day[tabindex='0']")
    );
    const initialCalendarFocus = await page.evaluate(() => ({
      day: document.activeElement?.getAttribute("data-date") || "",
      rovingTabStops: document.querySelectorAll("#calendarMonths .calendar-day[tabindex='0']").length,
      labelled: Boolean(document.activeElement?.getAttribute("aria-label")),
      selectedState: document.activeElement?.getAttribute("aria-pressed")
    }));
    assert.equal(initialCalendarFocus.rovingTabStops, 1);
    assert.ok(initialCalendarFocus.day && initialCalendarFocus.labelled);
    assert.ok(["true", "false"].includes(initialCalendarFocus.selectedState));
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction(() =>
      document.activeElement?.matches("#calendarMonths .calendar-day[tabindex='0']")
    );
    const rightCalendarFocus = await page.evaluate(() => document.activeElement?.getAttribute("data-date") || "");
    assert.equal(
      (Date.parse(rightCalendarFocus + "T00:00:00Z") - Date.parse(initialCalendarFocus.day + "T00:00:00Z")) / 86400000,
      1,
      "ArrowRight must move the active calendar day forward by one day"
    );
    await page.keyboard.press("Home");
    await page.waitForFunction(() =>
      document.activeElement?.matches("#calendarMonths .calendar-day[tabindex='0']")
    );
    assert.equal(
      await page.evaluate(() => new Date(document.activeElement.dataset.date + "T00:00:00Z").getUTCDay()),
      0,
      "Home must move calendar focus to Sunday"
    );
    await page.keyboard.press("End");
    await page.waitForFunction(() =>
      document.activeElement?.matches("#calendarMonths .calendar-day[tabindex='0']")
    );
    assert.equal(
      await page.evaluate(() => new Date(document.activeElement.dataset.date + "T00:00:00Z").getUTCDay()),
      6,
      "End must move calendar focus to Saturday"
    );
    const dateBeforePageUp = await page.evaluate(() => document.activeElement.dataset.date);
    await page.keyboard.press("PageUp");
    await page.waitForFunction(() =>
      document.activeElement?.matches("#calendarMonths .calendar-day[tabindex='0']")
    );
    const dateAfterPageUp = await page.evaluate(() => document.activeElement?.dataset.date || "");
    assert.notEqual(dateAfterPageUp.slice(0, 7), dateBeforePageUp.slice(0, 7));
    await page.keyboard.press("PageDown");
    await page.waitForFunction(() =>
      document.activeElement?.matches("#calendarMonths .calendar-day[tabindex='0']")
    );
    assert.equal(await page.locator("#dateRangeButton").getAttribute("aria-expanded"), "true");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() =>
      document.querySelector("#dateRangeDropdown")?.classList.contains("hidden")
    );
    assert.equal(await page.locator("#dateRangeButton").getAttribute("aria-expanded"), "false");
    assert.equal(await page.evaluate(() => document.activeElement?.id || ""), "dateRangeButton");

    await page.locator("#dateFrom").evaluate(element => {
      element.value = "2026-12-01";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.locator("#dateTo").evaluate(element => {
      element.value = "2026-12-02";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const expectedImpressionsLabel =
      (3550 + EXTRA_CAMPAIGNS * 100).toLocaleString("vi-VN");
    const sourceLoadStarted = performance.now();
    await page.locator("#applyBtn").click();

    await page.waitForFunction(expected =>
      document.querySelector("#impressionsKpi")?.textContent === expected,
      expectedImpressionsLabel
    );
    const sourceLoadAndDashboardRenderMs =
      performance.now() - sourceLoadStarted;
    console.log(
      `[frontend-load-perf] source_rows=${EXTRA_CAMPAIGNS + 3} load_and_dashboard_render_ms=${sourceLoadAndDashboardRenderMs.toFixed(1)}`
    );
    assert.ok(
      sourceLoadAndDashboardRenderMs < 10000,
      `Loading and rendering source rows took ${sourceLoadAndDashboardRenderMs.toFixed(1)} ms`
    );

    await page.waitForFunction(() =>
      document.querySelectorAll("#spendKpis .currency-line").length === 2
    );
    await page.waitForFunction(() =>
      Array.isArray(window.__chartConfigs) &&
      window.__chartConfigs.some(config =>
        Array.isArray(config?.data?.labels) &&
        config.data.labels.length === 2 &&
        config.data.labels[0] === "2026-12-01" &&
        config.data.labels[1] === "2026-12-02"
      )
    );
    const chartDates = await page.evaluate(() =>
      window.__chartConfigs
        .filter(config =>
          Array.isArray(config?.data?.labels) &&
          config.data.labels.length === 2
        )
        .at(-1)
        .data.labels
    );
    assert.deepEqual(
      chartDates,
      ["2026-12-01", "2026-12-02"],
      "dashboard charts must keep chronological date labels"
    );
    const dailyResultValues = await page.evaluate(() =>
      window.__chartConfigs
        .filter(config => config.type === "bar")
        .at(-1)
        .data.datasets[0].data
    );
    assert.deepEqual(
      dailyResultValues,
      [21, 3],
      "the combined KPI/chart pass must preserve per-day result totals"
    );
    await page.waitForFunction(() =>
      document.querySelector("#reachKpi")?.textContent === "555"
    );
    assert.equal(
      await page.locator("#impressionsKpi").textContent(),
      (3550 + EXTRA_CAMPAIGNS * 100).toLocaleString("vi-VN")
    );
    assert.equal(
      await page.locator("#clicksKpi").textContent(),
      (171 + EXTRA_CAMPAIGNS).toLocaleString("vi-VN")
    );
    assert.equal(
      await page.locator("#resultsKpi").textContent(),
      "24",
      "current rows must prefer action_totals while legacy rows still use raw actions"
    );
    assert.equal(
      await page.locator("#leadKpi").textContent(),
      "13",
      "lead KPI must reuse normalized totals and retain legacy fallback"
    );

    // A 24-file load across two accounts should update the progress label
    // only twice (after 16 and 24 files), not once for every monthly file.
    monthlyFixtureMode = "small";
    await page.evaluate(() => {
      const target = document.querySelector("#loading")?.lastElementChild;
      window.__loadProgressMutationCount = 0;
      window.__loadProgressObserver = new MutationObserver(records => {
        window.__loadProgressMutationCount += records.length;
      });
      if (target) {
        window.__loadProgressObserver.observe(target, {
          childList: true,
          characterData: true,
          subtree: true
        });
      }
    });
    const monthlyRequestsBeforeProgressBatch = [...monthlyFileRequests.values()]
      .reduce((total, count) => total + count, 0);
    await page.locator("#dateFrom").evaluate(element => {
      element.value = "2028-01-01";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.locator("#dateTo").evaluate(element => {
      element.value = "2028-12-31";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const firstMonthlyResponseHeld = new Promise(resolve => {
      firstMonthlyResponseHeldResolve = resolve;
    });
    const backpressureWindowFilled = new Promise(resolve => {
      backpressureWindowResolve = resolve;
    });
    holdFirstMonthlyResponse = true;
    backpressureMonthlyRequests = 0;
    await page.locator("#applyBtn").click();
    await firstMonthlyResponseHeld;
    await backpressureWindowFilled;
    // Give any incorrectly unbounded workers time to start later jobs while
    // the first account/month request remains blocked.
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(
      backpressureMonthlyRequests,
      16,
      "a delayed first job must prevent more than 16 account/month requests from starting"
    );
    assert.equal(
      typeof releaseFirstMonthlyResponse,
      "function",
      "the first account/month response must be held until the window assertion"
    );
    releaseFirstMonthlyResponse();
    releaseFirstMonthlyResponse = null;
    holdFirstMonthlyResponse = false;

    await page.waitForFunction(() =>
      !document.querySelector("#loading")?.classList.contains("hidden")
    );
    await page.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    await page.waitForFunction(() =>
      document.querySelector("#reachKpi")?.textContent.trim() === "555"
    );
    const chartStateBeforeSameSelection = await page.evaluate(() => ({
      live: window.__chartLiveCount,
      destroyed: window.__chartDestroyCount
    }));
    assert.ok(
      chartStateBeforeSameSelection.live > 0,
      "the completed Dashboard selection must have live chart instances"
    );
    const sameSelectionReachResponse = page.waitForResponse(response =>
      response.url().includes("meta-ads-reach-api.quyetdao02.workers.dev/api/reach")
    );
    await page.locator("#applyBtn").click();
    await sameSelectionReachResponse;
    const chartStateAfterSameSelection = await page.evaluate(() => ({
      live: window.__chartLiveCount,
      destroyed: window.__chartDestroyCount
    }));
    assert.deepEqual(
      chartStateAfterSameSelection,
      chartStateBeforeSameSelection,
      "the same-selection summary fast path must reuse existing charts"
    );
    const progressBatchResult = await page.evaluate(() => {
      window.__loadProgressObserver?.disconnect();
      return window.__loadProgressMutationCount;
    });
    const progressBatchMonthlyRequests = [...monthlyFileRequests.values()]
      .reduce((total, count) => total + count, 0) - monthlyRequestsBeforeProgressBatch;
    assert.equal(progressBatchMonthlyRequests, 24, "two accounts across 12 months must load 24 files");
    assert.equal(
      progressBatchResult,
      2,
      "progress label should update after each 16-file batch and at the final file"
    );
    console.log(
      `[load-progress-perf] jobs=${progressBatchMonthlyRequests} dom_updates=${progressBatchResult} ` +
      `reduction_percent=${((1 - progressBatchResult / progressBatchMonthlyRequests) * 100).toFixed(1)}`
    );
    console.log(
      `[summary-backpressure] jobs=${backpressureMonthlyRequests} max_jobs_ahead=16 first_job_was_delayed=true`
    );

    // Supersede a 24-file range after its first job is held and 15 later
    // jobs have completed. The remaining workers are blocked by the ordered
    // summary window and must wake/cancel when the selection changes.
    monthlyFixtureMode = "small";
    holdMonthlyResponses = false;
    heldMonthlyResponses = 0;
    staleBatchMonthlyRequests = 0;
    releaseHeldMonthlyResponses.length = 0;
    holdFirstStaleMonthlyResponse = true;
    const firstStaleMonthlyResponseHeld = new Promise(resolve => {
      firstStaleMonthlyResponseHeldResolve = resolve;
    });
    const staleBackpressureWindowFilled = new Promise(resolve => {
      staleBackpressureWindowResolve = resolve;
    });

    await page.locator("#dateFrom").evaluate(element => {
      element.value = "2027-01-01";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.locator("#dateTo").evaluate(element => {
      element.value = "2027-12-31";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    // Capture live charts immediately before the new 2027 selection starts.
    // loadRows must release them while its first monthly files remain pending.
    const chartsBeforeNewSelection = await page.evaluate(() => ({
      live: window.__chartLiveCount,
      destroyed: window.__chartDestroyCount
    }));
    assert.ok(chartsBeforeNewSelection.live > 0);
    await page.locator("#applyBtn").click();

    await firstStaleMonthlyResponseHeld;
    await staleBackpressureWindowFilled;
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(staleBatchMonthlyRequests, 16);
    assert.equal(
      typeof releaseFirstStaleMonthlyResponse,
      "function",
      "the first stale month response must remain held while the other 15 jobs finish"
    );

    // The 2027 response is still pending. Its newer selection should already
    // have destroyed every old Dashboard chart and released the chart data.
    const chartsDuringNewSelection = await page.evaluate(() => ({
      live: window.__chartLiveCount,
      destroyed: window.__chartDestroyCount
    }));
    assert.equal(
      chartsDuringNewSelection.live,
      0,
      "old chart instances must be released before the new selection finishes loading"
    );
    assert.ok(
      chartsDuringNewSelection.destroyed >=
        chartsBeforeNewSelection.destroyed + chartsBeforeNewSelection.live,
      "every chart from the previous selection must be destroyed immediately"
    );

    monthlyFixtureMode = "large";
    holdMonthlyResponses = false;
    await page.locator("#dateFrom").evaluate(element => {
      element.value = "2029-01-01";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.locator("#dateTo").evaluate(element => {
      element.value = "2029-01-02";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    // Use a fresh month so this selection exercises the normal Apply path
    // without reusing the small-fixture month cached by the previous scenario.
    await page.locator("#applyBtn").click();
    // Cached month responses can finish before Playwright observes the brief
    // loading-panel transition. Wait for the new data, not the transient spinner.
    await page.waitForFunction(expected =>
      document.querySelector("#impressionsKpi")?.textContent === expected,
      expectedImpressionsLabel
    );
    await page.waitForFunction(() =>
      document.querySelector("#reachKpi")?.textContent.trim() === "555"
    );
    assert.equal(
      await page.locator("#impressionsKpi").textContent(),
      expectedImpressionsLabel,
      "the new date selection must render while old file requests remain pending"
    );

    // Refresh while the superseded 2027 first-month request is still in flight.
    // The older worker pool must not resume queued work or add its stale rows
    // to the current selection's cache after the response is finally released.
    const refreshMonthKey = "123456/2029-01";
    const refreshMonthRequestsBefore = monthlyFileRequests.get(refreshMonthKey) || 0;
    const refreshedMonthResponse = page.waitForResponse(response =>
      new URL(response.url()).pathname.endsWith("/ads/123456/2029-01.json")
    );
    await page.locator("#refreshBtn").click();
    await refreshedMonthResponse;
    await page.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    assert.equal(
      monthlyFileRequests.get(refreshMonthKey),
      refreshMonthRequestsBefore + 1,
      "Refresh must fetch the selected month again even when its previous load completed"
    );

    holdFirstStaleMonthlyResponse = false;
    releaseFirstStaleMonthlyResponse?.();
    releaseFirstStaleMonthlyResponse = null;
    releaseHeldMonthlyResponses.splice(0).forEach(resolve => resolve());
    await page.waitForLoadState("networkidle");
    assert.equal(
      staleBatchMonthlyRequests,
      16,
      "cancelled workers must not start queued account/month requests after the newer load wins"
    );
    assert.equal(
      await page.locator("#impressionsKpi").textContent(),
      expectedImpressionsLabel,
      "completion of stale requests must not overwrite the newer dashboard"
    );

    // The held 2027 requests now resolve with large payloads, but they no
    // longer belong to state.cache. A fresh 12-month load should therefore
    // retain its recent months under the true 100,000-row budget. June is
    // expected to remain cached after the year load and must not be fetched
    // again when revisited; orphaned row-count accounting would evict it.
    const juneCacheKey = "123456/2026-06";
    const juneRequestsBeforeYearLoad = monthlyFileRequests.get(juneCacheKey) || 0;
    await page.locator("#dateFrom").evaluate(element => {
      element.value = "2026-01-01";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.locator("#dateTo").evaluate(element => {
      element.value = "2026-12-31";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.locator("#applyBtn").click();
    await page.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    assert.equal(await page.locator("#resultsKpi").textContent(), "288");
    assert.equal(await page.locator("#leadKpi").textContent(), "156");
    assert.equal(
      monthlyFileRequests.get(juneCacheKey),
      juneRequestsBeforeYearLoad + 1,
      "the June payload should be loaded once in the 12-month cache fill"
    );

    await page.locator("#dateFrom").evaluate(element => {
      element.value = "2026-06-01";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.locator("#dateTo").evaluate(element => {
      element.value = "2026-06-02";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.locator("#applyBtn").click();
    await page.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    assert.equal(
      monthlyFileRequests.get(juneCacheKey),
      juneRequestsBeforeYearLoad + 1,
      "a June month retained within the LRU budget must be reused without a refetch"
    );

    // Restore the original fixture-backed dates expected by the later
    // Campaign/Ad Set/Ad browser assertions.
    const decemberCacheKey = "123456/2026-12";
    const decemberRequestsBeforeRestore = monthlyFileRequests.get(decemberCacheKey) || 0;
    await page.locator("#dateFrom").evaluate(element => {
      element.value = "2026-12-01";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.locator("#dateTo").evaluate(element => {
      element.value = "2026-12-02";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.locator("#applyBtn").click();
    await page.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    assert.equal(
      monthlyFileRequests.get(decemberCacheKey),
      decemberRequestsBeforeRestore,
      "the most recent December payload must remain available after the cache-budget test"
    );

    const aggregationStarted = performance.now();
    await page.locator("#managerNav").click();
    await page.waitForSelector("#dataTable [data-action='open-campaign']");

    const initialManagerTabs = await page.locator(".level-tabs .level-tab").evaluateAll(tabs =>
      tabs.map(tab => ({
        id: tab.id, role: tab.getAttribute("role"),
        selected: tab.getAttribute("aria-selected"),
        disabled: tab.getAttribute("aria-disabled"), tabIndex: tab.tabIndex,
        controls: tab.getAttribute("aria-controls")
      }))
    );
    assert.deepEqual(initialManagerTabs, [
      { id: "managerTabCampaign", role: "tab", selected: "true", disabled: "false", tabIndex: 0, controls: "managerLevelPanel" },
      { id: "managerTabAdset", role: "tab", selected: "false", disabled: "true", tabIndex: -1, controls: "managerLevelPanel" },
      { id: "managerTabAd", role: "tab", selected: "false", disabled: "true", tabIndex: -1, controls: "managerLevelPanel" }
    ], "the tablist must expose only the current, valid hierarchy level in the Tab sequence");
    assert.equal(await page.locator("#managerLevelPanel").getAttribute("aria-labelledby"), "managerTabCampaign");
    await page.locator("#managerTabCampaign").focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.evaluate(() => document.activeElement?.id || ""), "managerTabCampaign",
      "arrow navigation must not move into levels without a selected parent");

    const expectedCampaignLabel = EXPECTED_CAMPAIGNS.toLocaleString("vi-VN");
    await page.waitForFunction(expected =>
      document.querySelector("#rowCount")?.textContent.includes(expected),
      expectedCampaignLabel
    );
    const aggregationAndFirstRenderMs = performance.now() - aggregationStarted;
    const expectedPages = Math.ceil(EXPECTED_CAMPAIGNS / 50);
    assert.match(
      await page.locator("#pageInfo").textContent(),
      new RegExp(`Trang 1\\/${expectedPages}`)
    );
    const firstPageCampaignIds = await page.locator(
      '#dataTable button[data-action="open-campaign"]'
    ).evaluateAll(buttons => buttons.map(button => button.dataset.id));
    assert.deepEqual(
      firstPageCampaignIds.slice(0, 3),
      ["cmp-1", "cmp-extra-01", "cmp-extra-02"],
      "equal-spend aggregate rows must keep their first-seen order after sorting"
    );

    const alphaRow = page.locator('#dataTable tr:has(button[data-id="cmp-1"])');
    await page.locator("#columnPreset").selectOption("performance_clicks");
    let alphaCells = await alphaRow.locator("td").allTextContents();
    assert.equal(alphaCells[8].trim(), "9", "generic selectable source metrics must sum after compaction");
    assert.equal(alphaCells[9].trim(), "30", "multi-day link clicks must aggregate");
    assert.equal(alphaCells[10].trim(), "0,98%", "multi-day inline-link CTR must use summed source metrics after a later duplicate updates impressions");

    await page.locator("#columnPreset").selectOption("engagement");
    alphaCells = await alphaRow.locator("td").allTextContents();
    assert.equal(
      alphaCells[3].trim(),
      "46",
      "Manager must sum normalized action_totals and fall back to raw actions for legacy monthly rows"
    );

    assert.equal(
      alphaCells[7].trim(),
      "0",
      "an explicitly present zero action total must remain distinguishable from a missing action"
    );

    await page.locator("#columnPreset").selectOption("video");
    alphaCells = await alphaRow.locator("td").allTextContents();
    assert.equal(alphaCells[3].trim(), "300", "multi-day video actions must sum source rows");

    const singletonRow = page.locator('#dataTable tr:has(button[data-id="cmp-extra-01"])');
    alphaCells = await singletonRow.locator("td").allTextContents();
    assert.equal(alphaCells[3].trim(), "4", "single-row video metrics must resolve the compact source row");

    await page.locator("#columnPreset").selectOption("engagement");
    const singletonActionCells = await singletonRow.locator("td").allTextContents();
    assert.equal(
      singletonActionCells[7].trim(),
      "—",
      "an action absent from every source row must remain unavailable rather than becoming zero"
    );

    await page.locator("#columnPreset").selectOption("sales");
    alphaCells = await alphaRow.locator("td").allTextContents();
    assert.equal(alphaCells[6].trim(), "2,4", "raw_insights ROAS must retain the first available source value after compaction");
    const singletonSalesCells = await singletonRow.locator("td").allTextContents();
    assert.equal(
      singletonSalesCells[6].trim(),
      "—",
      "an object with no ranking data must remain unavailable when its ranking accumulator is not allocated"
    );

    await page.locator("#columnPreset").selectOption("delivery");
    alphaCells = await alphaRow.locator("td").allTextContents();
    assert.match(alphaCells[5].trim(), /^2[,.]5$/, "frequency must retain the first source row value");
    alphaCells = await singletonRow.locator("td").allTextContents();
    assert.match(alphaCells[5].trim(), /^1[,.]7$/, "singleton frequency must remain directly available");

    await page.locator("#columnPreset").selectOption("performance");
    console.log(
      `[frontend-perf] rows=${EXPECTED_CAMPAIGNS} aggregation_plus_first_page_ms=${aggregationAndFirstRenderMs.toFixed(1)}`
    );
    assert.ok(
      aggregationAndFirstRenderMs < 10000,
      `Aggregation and first page render took ${aggregationAndFirstRenderMs.toFixed(1)} ms`
    );

    await page.locator("#nextPage").focus();
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => document.activeElement?.id || ""), "nextPage",
      "keyboard pagination must retain focus on the persistent Next control");
    assert.match(
      await page.locator("#pageInfo").textContent(),
      new RegExp(`Trang 2\\/${expectedPages}`)
    );

    // A burst of keystrokes should schedule only one full search/render pass.
    const burstRenderCount = await page.locator("#tableSearch").evaluate(input =>
      new Promise(resolve => {
        const tableBody = document.querySelector("#dataTable");
        let mutationCount = 0;
        const observer = new MutationObserver(records => {
          mutationCount += records.length;
        });
        observer.observe(tableBody, { childList: true });

        for (const value of ["Campaign E", "Campaign Ex", "Campaign Extra"]) {
          input.value = value;
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }

        window.setTimeout(() => {
          observer.disconnect();
          resolve(mutationCount);
        }, 240);
      })
    );
    assert.equal(
      burstRenderCount,
      1,
      "three rapid search input events must produce one table-body render"
    );

    // Broad search: count 10,000 matches, but retain/render only the 50 rows
    // belonging to the visible page. Timing includes the debounce and actual render.
    const multiMatchSearchRenderMs = await page.locator("#tableSearch").evaluate(input =>
      new Promise(resolve => {
        const tableBody = document.querySelector("#dataTable");
        const started = performance.now();
        const observer = new MutationObserver(() => {
          observer.disconnect();
          resolve(performance.now() - started);
        });
        observer.observe(tableBody, { childList: true });
        input.value = "Campaign Extra";
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })
    );
    assert.equal(
      await page.locator("#rowCount").textContent(),
      "10.000 đối tượng quảng cáo (đã cộng dồn theo ID)"
    );
    assert.equal(
      (await page.locator("#pageInfo").textContent()).trim(),
      "Trang 1/200 · Hiển thị 50/10000"
    );
    let matchingPageIds = await page.locator(
      "#dataTable button[data-action='open-campaign']"
    ).evaluateAll(buttons => buttons.map(button => button.dataset.id));
    assert.equal(matchingPageIds.length, 50);
    assert.equal(matchingPageIds[0], "cmp-extra-01");
    assert.equal(matchingPageIds[49], "cmp-extra-50");

    await page.locator("#nextPage").click();
    assert.equal(
      (await page.locator("#pageInfo").textContent()).trim(),
      "Trang 2/200 · Hiển thị 50/10000"
    );
    matchingPageIds = await page.locator(
      "#dataTable button[data-action='open-campaign']"
    ).evaluateAll(buttons => buttons.map(button => button.dataset.id));
    assert.equal(matchingPageIds[0], "cmp-extra-51");
    assert.equal(matchingPageIds[49], "cmp-extra-100");
    console.log(
      `[manager-search-many-perf] matches=10000 visible=50 render_ms=${multiMatchSearchRenderMs.toFixed(1)}`
    );

    // A narrow result set is cached so adding another character scans only
    // the previous matches. Backspacing must return to the wider cached set
    // (or rescan its source) without losing or reordering any result.
    const prefixNames = Array.from(
      { length: EXTRA_CAMPAIGNS },
      (_, index) => String(index + 1).padStart(2, "0")
    );
    const prefixSearchCount = prefixNames.filter(name => name.startsWith("1")).length;
    const narrowedSearchCount = prefixNames.filter(name => name.startsWith("10")).length;
    const expectedPageInfo = count =>
      `Trang 1/${Math.max(1, Math.ceil(count / 50))} · Hiển thị ${Math.min(count, 50)}/${count}`;
    const measureSearchRender = async query =>
      page.locator("#tableSearch").evaluate(
        (input, value) => new Promise(resolve => {
          const tableBody = document.querySelector("#dataTable");
          const started = performance.now();
          const observer = new MutationObserver(() => {
            observer.disconnect();
            resolve(performance.now() - started);
          });
          observer.observe(tableBody, { childList: true });
          input.value = value;
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }),
        query
      );

    const prefixSearchRenderMs = await measureSearchRender("Campaign Extra 1");
    assert.equal(
      (await page.locator("#pageInfo").textContent()).trim(),
      expectedPageInfo(prefixSearchCount),
      "the first narrow search must count every matching campaign"
    );
    const narrowedSearchRenderMs = await measureSearchRender("Campaign Extra 10");
    assert.equal(
      (await page.locator("#pageInfo").textContent()).trim(),
      expectedPageInfo(narrowedSearchCount),
      "adding a character must return the exact narrower result count"
    );
    await page.locator("#tableSearch").fill("Campaign Extra 1");
    await page.waitForFunction(expected =>
      document.querySelector("#pageInfo")?.textContent?.trim() === expected,
      expectedPageInfo(prefixSearchCount)
    );
    assert.equal(
      (await page.locator("#pageInfo").textContent()).trim(),
      expectedPageInfo(prefixSearchCount),
      "backspacing must restore all matches for the shorter query"
    );
    console.log(
      `[manager-search-prefix-perf] prefix_matches=${prefixSearchCount} narrowed_matches=${narrowedSearchCount} first_render_ms=${prefixSearchRenderMs.toFixed(1)} narrowed_render_ms=${narrowedSearchRenderMs.toFixed(1)}`
    );

    await page.locator("#tableSearch").fill("Campaign Alpha");
    const campaignButton = page.locator(
      "#dataTable [data-action='open-campaign']"
    );
    await page.waitForFunction(() =>
      document.querySelector("#rowCount")?.textContent ===
      "1 đối tượng quảng cáo (đã cộng dồn theo ID)"
    );
    assert.equal(await campaignButton.count(), 1);

    const searchQuery = `Campaign Extra ${EXTRA_CAMPAIGNS}`;
    const managerSearchRenderMs = await page.locator("#tableSearch").evaluate(
      (input, query) => new Promise(resolve => {
        const tableBody = document.querySelector("#dataTable");
        const started = performance.now();
        const observer = new MutationObserver(() => {
          observer.disconnect();
          resolve(performance.now() - started);
        });
        observer.observe(tableBody, { childList: true });
        input.value = query;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }),
      searchQuery
    );
    const lastCampaignId = `cmp-extra-${String(EXTRA_CAMPAIGNS).padStart(2, "0")}`;
    const lastCampaignButton = page.locator(
      '#dataTable button[data-action="open-campaign"]'
    );
    assert.equal(await lastCampaignButton.count(), 1);
    assert.equal(
      await lastCampaignButton.first().getAttribute("data-id"),
      lastCampaignId,
      "search must still match the final campaign in the full object set"
    );
    console.log(
      `[manager-search-perf] objects=${EXPECTED_CAMPAIGNS} search_render_ms=${managerSearchRenderMs.toFixed(1)}`
    );
    assert.ok(
      managerSearchRenderMs < 10000,
      `Searching ${EXPECTED_CAMPAIGNS} objects took ${managerSearchRenderMs.toFixed(1)} ms`
    );

    // Clear the campaign-specific search before moving to the ad set level,
    // whose searchable fields intentionally no longer include campaign name.
    await page.locator("#tableSearch").fill("");
    const campaignDrilldownButton = page.locator(
      "#dataTable [data-action='open-campaign']"
    ).filter({ hasText: "Campaign Alpha" });
    await campaignDrilldownButton.focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector("#dataTable [data-action='open-adset']");
    assert.equal(await page.evaluate(() => document.activeElement?.id || ""), "managerTabAdset",
      "keyboard Campaign drilldown must move focus to the Ad Set tab");
    assert.deepEqual(
      await page.locator(".level-tabs .level-tab").evaluateAll(tabs => tabs.map(tab =>
        [tab.id, tab.getAttribute("aria-selected"), tab.getAttribute("aria-disabled"), tab.tabIndex])),
      [
        ["managerTabCampaign", "false", "false", -1],
        ["managerTabAdset", "true", "false", 0],
        ["managerTabAd", "false", "true", -1]
      ],
      "selecting a Campaign enables only the Ad Set level"
    );
    await page.locator("#managerTabCampaign").focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(
      await page.evaluate(() => document.activeElement?.id || ""),
      "managerTabAdset",
      "ArrowRight from Campaign must focus the available Ad Set tab"
    );
    const adsetButtons = page.locator("#dataTable [data-action='open-adset']");
    assert.equal(
      await adsetButtons.count(),
      2,
      "both ad sets in the selected campaign must be visible"
    );
    const alphaAdsetButton = adsetButtons.filter({ hasText: "Alpha Adset" });
    assert.equal(await alphaAdsetButton.count(), 1);
    assert.equal(
      (await alphaAdsetButton.textContent()).trim(),
      "Alpha Adset ↗"
    );
    await page.waitForFunction(() =>
      document.querySelector("#reachKpi")?.textContent === "111"
    );

    await alphaAdsetButton.focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector("#dataTable [data-action='open-ad']");
    assert.equal(await page.evaluate(() => document.activeElement?.id || ""), "managerTabAd",
      "keyboard Ad Set drilldown must move focus to the Ad tab");
    assert.deepEqual(
      await page.locator(".level-tabs .level-tab").evaluateAll(tabs => tabs.map(tab =>
        [tab.id, tab.getAttribute("aria-selected"), tab.getAttribute("aria-disabled"), tab.tabIndex])),
      [
        ["managerTabCampaign", "false", "false", -1],
        ["managerTabAdset", "false", "false", -1],
        ["managerTabAd", "true", "false", 0]
      ],
      "selecting an Ad Set enables all three hierarchy levels"
    );
    await page.keyboard.press("ArrowLeft");
    assert.equal(await page.evaluate(() => document.activeElement?.id || ""), "managerTabAdset",
      "ArrowLeft from Ad must activate and focus Ad Set");
    await page.waitForSelector("#dataTable [data-action='open-adset']");
    assert.deepEqual(
      await page.locator(".level-tabs .level-tab").evaluateAll(tabs =>
        tabs.map(tab => [tab.id, tab.getAttribute("aria-disabled"), tab.tabIndex])
      ),
      [
        ["managerTabCampaign", "false", -1],
        ["managerTabAdset", "false", 0],
        ["managerTabAd", "true", -1]
      ],
      "moving up to Ad Set must make Ad unavailable until an Ad Set is selected again"
    );
    const reselectedAlphaAdset = page.locator("#dataTable [data-action='open-adset']")
      .filter({ hasText: "Alpha Adset" });
    await reselectedAlphaAdset.focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector("#dataTable [data-action='open-ad']");
    assert.equal(
      await page.evaluate(() => document.activeElement?.id || ""),
      "managerTabAd",
      "selecting an Ad Set again must restore keyboard focus to the Ad tab"
    );
    assert.equal(
      await page.locator("#dataTable [data-action='open-ad']").count(),
      1,
      "drilling into set-1 must exclude ads belonging to another ad set"
    );
    assert.equal(
      await page.locator("#rowCount").textContent(),
      "1 đối tượng quảng cáo (đã cộng dồn theo ID)"
    );
    assert.equal(
      (await page.locator("#dataTable [data-action='open-ad']").textContent()).trim(),
      "Alpha Ad ↗"
    );
    await page.waitForFunction(() =>
      document.querySelector("#reachKpi")?.textContent === "77"
    );

    // Breadcrumb navigation should reuse the row-index hierarchy held by the
    // cached account/month payload. It must not fetch the JSON files again.
    const monthlyRequestsBeforeHierarchyBacktrack = [
      ...monthlyFileRequests.entries()
    ];
    const adsetBreadcrumb = page.locator("#hierarchyBreadcrumb [data-level='adset']");
    await adsetBreadcrumb.focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector("#dataTable [data-action='open-adset']");
    await page.waitForFunction(() =>
      document.activeElement?.matches("#hierarchyBreadcrumb [data-level='adset']")
    );
    assert.equal(
      await page.locator("#hierarchyBreadcrumb [data-level='adset']").getAttribute("aria-current"),
      "location",
      "keyboard breadcrumb navigation must restore focus to the refreshed Ad Set crumb"
    );
    assert.equal(
      await page.locator("#dataTable [data-action='open-adset']").count(),
      2,
      "returning from Ad to Ad Set must restore both child ad sets"
    );
    const campaignBreadcrumb = page.locator("#hierarchyBreadcrumb [data-level='campaign']");
    await campaignBreadcrumb.focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector("#dataTable [data-action='open-campaign']");
    await page.waitForFunction(() =>
      document.activeElement?.matches("#hierarchyBreadcrumb [data-level='campaign']")
    );
    assert.equal(
      await page.locator("#hierarchyBreadcrumb [data-level='campaign']").getAttribute("aria-current"),
      "location",
      "keyboard Campaign breadcrumb navigation must retain focus"
    );
    const restoredCampaignButton = page.locator(
      "#dataTable [data-action='open-campaign']"
    ).filter({ hasText: "Campaign Alpha" });
    assert.equal(
      await restoredCampaignButton.count(),
      1,
      "returning to Campaign must restore the selected account's campaign rows"
    );
    await restoredCampaignButton.click();
    await page.waitForSelector("#dataTable [data-action='open-adset']");
    await page.locator("#dataTable [data-action='open-adset']")
      .filter({ hasText: "Alpha Adset" }).click();
    await page.waitForSelector("#dataTable [data-action='open-ad']");
    assert.deepEqual(
      [...monthlyFileRequests.entries()],
      monthlyRequestsBeforeHierarchyBacktrack,
      "moving up and down the hierarchy must reuse cached account/month JSON payloads"
    );
    assert.equal(
      await page.locator("#dataTable [data-action='open-ad']").count(),
      1,
      "re-entering an ad set must use its indexed ads only"
    );
    await page.waitForFunction(() =>
      document.querySelector("#reachKpi")?.textContent === "77"
    );

    // Switching to a different Campaign must release the previous Campaign's
    // child indexes while retaining the account/month payloads. Re-opening
    // Campaign Alpha rebuilds only its scoped index and keeps navigation exact.
    const monthlyRequestsBeforeCampaignSwitch = [
      ...monthlyFileRequests.entries()
    ];
    await page.locator("#hierarchyBreadcrumb [data-level='campaign']").click();
    await page.waitForSelector("#dataTable [data-action='open-campaign']");
    await page.locator("#tableSearch").fill("Campaign Extra 01");
    const alternateCampaign = page.locator(
      "#dataTable [data-action='open-campaign']"
    ).filter({ hasText: "Campaign Extra 01" });
    await alternateCampaign.waitFor();
    await alternateCampaign.click();
    await page.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    assert.equal(
      await page.locator("#dataTable [data-action='open-adset']").count(),
      0,
      "the alternate campaign fixture intentionally has no child ad sets"
    );

    await page.locator("#hierarchyBreadcrumb [data-level='campaign']").click();
    await page.waitForSelector("#dataTable [data-action='open-campaign']");
    await page.locator("#tableSearch").fill("");
    const reopenedCampaign = page.locator(
      "#dataTable [data-action='open-campaign']"
    ).filter({ hasText: "Campaign Alpha" });
    await reopenedCampaign.waitFor();
    await reopenedCampaign.click();
    await page.waitForSelector("#dataTable [data-action='open-adset']");
    assert.equal(
      await page.locator("#dataTable [data-action='open-adset']").count(),
      2,
      "reopening a previously visited Campaign must rebuild its released child index"
    );
    await page.locator("#dataTable [data-action='open-adset']")
      .filter({ hasText: "Alpha Adset" }).click();
    await page.waitForSelector("#dataTable [data-action='open-ad']");
    assert.equal(
      await page.locator("#dataTable [data-action='open-ad']").count(),
      1,
      "the rebuilt index must still return only ads for the selected Ad Set"
    );
    assert.deepEqual(
      [...monthlyFileRequests.entries()],
      monthlyRequestsBeforeCampaignSwitch,
      "switching Campaigns must release only index references, not refetch cached monthly payloads"
    );

    // Switching Manager accounts releases all child indexes, but keeps each
    // account/month payload. Returning to the first account must rebuild the
    // selected Campaign index and still show the exact Ad Set/Ad descendants.
    const monthlyRequestsBeforeAccountSwitch = [
      ...monthlyFileRequests.entries()
    ];
    await page.locator("#accountFilter").evaluate(element => {
      element.value = "654321";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForSelector("#dataTable [data-action='open-campaign']");
    assert.equal(
      await page.locator("#dataTable [data-action='open-campaign']").count(),
      1,
      "the second account should show only its own campaign"
    );
    assert.match(
      await page.locator("#dataTable [data-action='open-campaign']").first().textContent(),
      /Campaign Dollar/
    );
    await page.locator("#accountFilter").evaluate(element => {
      element.value = "123456";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForSelector("#dataTable [data-action='open-campaign']");
    const accountRestoredCampaign = page.locator(
      "#dataTable [data-action='open-campaign']"
    ).filter({ hasText: "Campaign Alpha" });
    await accountRestoredCampaign.waitFor();
    await accountRestoredCampaign.click();
    await page.waitForSelector("#dataTable [data-action='open-adset']");
    assert.equal(
      await page.locator("#dataTable [data-action='open-adset']").count(),
      2,
      "returning to the original account must rebuild its Campaign child index"
    );
    await page.locator("#dataTable [data-action='open-adset']")
      .filter({ hasText: "Alpha Adset" }).click();
    await page.waitForSelector("#dataTable [data-action='open-ad']");
    assert.equal(await page.locator("#dataTable [data-action='open-ad']").count(), 1);

    // Leaving Ads Manager for Dashboard drops hierarchy indexes. Re-entering
    // Manager must still navigate correctly from the retained month payloads.
    await page.locator("#dashboardNav").click();
    await page.waitForFunction(() =>
      !document.querySelector("#dashboard")?.classList.contains("hidden") &&
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    await page.locator("#managerNav").click();
    await page.waitForSelector("#dataTable [data-action='open-campaign']");
    const viewRestoredCampaign = page.locator(
      "#dataTable [data-action='open-campaign']"
    ).filter({ hasText: "Campaign Alpha" });
    await viewRestoredCampaign.waitFor();
    await viewRestoredCampaign.click();
    await page.waitForSelector("#dataTable [data-action='open-adset']");
    assert.equal(
      await page.locator("#dataTable [data-action='open-adset']").count(),
      2,
      "re-entering Ads Manager must rebuild cleared child indexes from cached rows"
    );
    assert.deepEqual(
      [...monthlyFileRequests.entries()],
      monthlyRequestsBeforeAccountSwitch,
      "account and view switches must not refetch monthly payloads still in the LRU"
    );

    await page.locator("#dataTable [data-action='open-adset']")
      .filter({ hasText: "Alpha Adset" }).click();
    await page.waitForSelector("#dataTable [data-action='open-ad']");
    assert.equal(await page.locator("#dataTable [data-action='open-ad']").count(), 1);

    // At phone width, both hierarchy breadcrumbs and the creative close
    // action must remain comfortably tappable without overflowing the page.
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileHierarchyTargets = await page.evaluate(() => {
      const heights = selector => [...document.querySelectorAll(selector)]
        .filter(element => element.getClientRects().length > 0)
        .map(element => element.getBoundingClientRect().height);
      return {
        breadcrumbs: heights("#hierarchyBreadcrumb .crumb"),
        levelTabs: heights(".level-tabs .level-tab"),
        documentWidth: document.documentElement.scrollWidth
      };
    });
    assert.ok(
      mobileHierarchyTargets.breadcrumbs.length >= 2 &&
      mobileHierarchyTargets.breadcrumbs.every(height => height >= 44) &&
      mobileHierarchyTargets.levelTabs.length === 3 &&
      mobileHierarchyTargets.levelTabs.every(height => height >= 44) &&
      mobileHierarchyTargets.documentWidth <= 390,
      `mobile hierarchy navigation must remain tappable and contained: ${JSON.stringify(mobileHierarchyTargets)}`
    );

    const creativeOpenButton = page.locator("#dataTable [data-action='open-ad']").first();
    await creativeOpenButton.click();
    await page.waitForSelector("#adCreativeModal:not(.hidden)");
    await page.waitForSelector("#creativeModalBody .creative-copy");
    const creativeAccessibility = await page.evaluate(() => {
      const modal = document.querySelector("#adCreativeModal");
      const dialog = modal?.querySelector(".creative-dialog");
      return {
        role: dialog?.getAttribute("role") || "",
        ariaModal: dialog?.getAttribute("aria-modal") || "",
        labelledBy: dialog?.getAttribute("aria-labelledby") || "",
        modalHidden: modal?.getAttribute("aria-hidden") || "",
        initialFocus: document.activeElement?.classList.contains("creative-close") || false,
        videoKeyboardFocusable: [...(dialog?.querySelectorAll('a[href],area[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),audio[controls],video[controls],iframe,object,embed,summary,[contenteditable]:not([contenteditable="false"]),[tabindex]:not([tabindex="-1"])') || [])]
          .includes(dialog?.querySelector("video[controls]"))
      };
    });
    assert.deepEqual(creativeAccessibility, {
      role: "dialog",
      ariaModal: "true",
      labelledBy: "creativeModalTitle",
      modalHidden: "false",
      initialFocus: true,
      videoKeyboardFocusable: true
    }, "creative modal must announce itself, focus its close control and include the video player in keyboard navigation");

    const mobileCreativeState = await page.evaluate(() => {
      const dialog = document.querySelector(".creative-dialog").getBoundingClientRect();
      const close = document.querySelector(".creative-close").getBoundingClientRect();
      return {
        dialog: { left: dialog.left, top: dialog.top, right: dialog.right, bottom: dialog.bottom },
        closeWidth: close.width,
        closeHeight: close.height,
        documentWidth: document.documentElement.scrollWidth
      };
    });
    assert.ok(
      mobileCreativeState.dialog.left >= 0 &&
      mobileCreativeState.dialog.top >= 0 &&
      mobileCreativeState.dialog.right <= 390 &&
      mobileCreativeState.dialog.bottom <= 844 &&
      mobileCreativeState.closeWidth >= 44 &&
      mobileCreativeState.closeHeight >= 44 &&
      mobileCreativeState.documentWidth <= 390,
      `creative details and close action must fit a 390 x 844 viewport: ${JSON.stringify(mobileCreativeState)}`
    );
    assert.equal(
      await page.locator("#creativeModalBody .creative-copy").textContent(),
      "Primary copy browser smoke test"
    );
    await page.waitForSelector("#creativeModalBody .creative-video-player");
    const videoMediaState = await page.evaluate(() => {
      const video = document.querySelector("#creativeModalBody .creative-video-player");
      const source = video?.querySelector("source");
      const mediaGrid = document.querySelector(".creative-media-grid");
      return {
        videoCount: mediaGrid?.querySelectorAll("video").length || 0,
        imageCount: mediaGrid?.querySelectorAll("img").length || 0,
        mediaItemCount: mediaGrid?.querySelectorAll(".creative-media-item").length || 0,
        width: video?.getAttribute("width") || "",
        height: video?.getAttribute("height") || "",
        source: source?.getAttribute("src") || "",
        objectFit: video ? getComputedStyle(video).objectFit : "",
        maxHeight: video ? getComputedStyle(video).maxHeight : ""
      };
    });
    assert.deepEqual(
      {
        videoCount: videoMediaState.videoCount,
        imageCount: videoMediaState.imageCount,
        mediaItemCount: videoMediaState.mediaItemCount,
        width: videoMediaState.width,
        height: videoMediaState.height,
        source: videoMediaState.source,
        objectFit: videoMediaState.objectFit
      },
      {
        videoCount: 1,
        imageCount: 0,
        mediaItemCount: 1,
        width: "720",
        height: "1280",
        source: "https://creative.test/portrait-video.mp4",
        objectFit: "contain"
      },
      "video creatives must show only the real player and preserve the 9:16 Meta dimensions"
    );
    assert.match(videoMediaState.maxHeight, /px$/);
    await page.keyboard.press("Tab");
    assert.equal(
      await page.evaluate(() => document.activeElement?.matches("video[controls]") || false),
      true,
      "Tab from Close must reach the native video player controls"
    );
    await page.keyboard.press("Tab");
    assert.equal(
      await page.evaluate(() => document.activeElement?.tagName === "A" && document.activeElement?.closest(".creative-dialog") !== null),
      true,
      "Tab from the video player must continue to the next creative link"
    );
    await page.keyboard.press("Shift+Tab");
    assert.equal(
      await page.evaluate(() => document.activeElement?.matches("video[controls]") || false),
      true,
      "Shift+Tab must return from the link to the video player"
    );
    await page.keyboard.press("Shift+Tab");
    assert.equal(
      await page.evaluate(() => document.activeElement?.classList.contains("creative-close")),
      true,
      "Shift+Tab from the video player must return to Close"
    );
    await page.keyboard.press("Shift+Tab");
    assert.equal(
      await page.evaluate(() => {
        const dialog = document.querySelector(".creative-dialog");
        const focusable = [...dialog.querySelectorAll('a[href],area[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),audio[controls],video[controls],iframe,object,embed,summary,[contenteditable]:not([contenteditable="false"]),[tabindex]:not([tabindex="-1"])')]
          .filter(element => element.getClientRects().length > 0);
        return document.activeElement === focusable[focusable.length - 1];
      }),
      true,
      "Shift+Tab from the first creative control must wrap to the last control"
    );
    await page.keyboard.press("Tab");
    assert.equal(
      await page.evaluate(() => document.activeElement?.classList.contains("creative-close")),
      true,
      "Tab from the last creative control must wrap to the close control"
    );
    await page.keyboard.press("Escape");
    await page.waitForFunction(() =>
      document.querySelector("#adCreativeModal")?.classList.contains("hidden")
    );
    assert.equal(
      await page.evaluate(() => document.activeElement?.dataset.action || ""),
      "open-ad",
      "closing the creative modal must restore focus to the Ad button that opened it"
    );
    await page.setViewportSize({ width: 1280, height: 900 });

    assert.deepEqual(creativeRequests, [{ ad_id: "30001" }]);
    // Close the creative overlay before interacting with date controls.
    await page.locator("#adCreativeModal").evaluate(element => {
      element.classList.add("hidden");
    });
    assert.ok(
      reachRequests.some(request =>
        request.level === "campaign" &&
        request.filter_field === "campaign.id" &&
        request.filter_id === "cmp-1"
      ),
      "campaign-level Reach request must be scoped to selected campaign"
    );
    assert.ok(
      reachRequests.some(request =>
        request.level === "adset" &&
        request.filter_field === "adset.id" &&
        request.filter_id === "set-1"
      ),
      "adset-level Reach request must be scoped to selected ad set"
    );
    // Switch back to Dashboard so the long-range tests exercise the compact
    // summary path rather than Ads Manager's intentionally retained source rows.
    await page.locator("#dashboardNav").click();
    await page.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    // Restore the all-account scope before asserting dashboard totals.
    await page.locator("#accountSearch").focus();
    await page.locator('#accountDropdownList [data-account-action="all"]').click();
    await page.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    assert.equal(
      await page.locator("#accountSearch").inputValue(),
      "Tất cả tài khoản (2)"
    );

    // Exercise the row-count cache budget independently of the 96-file cap.
    // The two accounts expose only 24 month files in this range, but their
    // combined payload rows exceed the 100,000-row budget.
    await page.locator("#dateFrom").evaluate(element => {
      element.value = "2027-01-01";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.locator("#dateTo").evaluate(element => {
      element.value = "2027-12-31";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const weightedCacheKey = "123456/2027-01";
    const weightedCacheRequestsAtStart =
      monthlyFileRequests.get(weightedCacheKey) || 0;
    await page.locator("#applyBtn").click();
    await page.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );

    const weightedCacheRequestsBefore =
      monthlyFileRequests.get(weightedCacheKey) || 0;
    assert.equal(
      weightedCacheRequestsBefore,
      weightedCacheRequestsAtStart + 1,
      "the January file must be fetched exactly once by this row-budget load"
    );
    assert.equal(
      await page.locator("#resultsKpi").textContent(),
      "288",
      "Dashboard summaries must add the 12 monthly partitions once each"
    );
    assert.equal(
      await page.locator("#leadKpi").textContent(),
      "156",
      "Dashboard lead summaries must retain the same monthly partition totals"
    );

    await page.locator("#dateTo").evaluate(element => {
      element.value = "2027-01-01";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const weightedCacheReload = page.waitForResponse(response =>
      new URL(response.url()).pathname.endsWith("/ads/123456/2027-01.json")
    );
    await page.locator("#applyBtn").click();
    await weightedCacheReload;
    await page.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    assert.equal(
      monthlyFileRequests.get(weightedCacheKey),
      weightedCacheRequestsBefore + 1,
      "large monthly payloads must be evicted by row budget even below the 96-file limit"
    );

    // Exercise the file-count LRU too: load more than 96 account/month files,
    // then revisit the oldest month and verify it is fetched again.
    monthlyFixtureMode = "small";
    await page.locator("#dateFrom").evaluate(element => {
      element.value = "2018-01-01";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.locator("#dateTo").evaluate(element => {
      element.value = "2026-12-31";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.locator("#applyBtn").click();
    await page.waitForFunction(() =>
      !document.querySelector("#loading")?.classList.contains("hidden")
    );
    await page.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    assert.ok(
      monthlyFileRequests.size > 96,
      `Expected more than 96 monthly files, got ${monthlyFileRequests.size}`
    );
    assert.equal(
      await page.locator("#resultsKpi").textContent(),
      "2.592",
      "each account/month summary must contribute once across the 108-month range"
    );
    assert.equal(
      await page.locator("#leadKpi").textContent(),
      "1.404",
      "monthly lead summaries must merge without multiplying by concurrent job count"
    );

    const oldestMonthKey = "123456/2018-01";
    const oldestMonthRequestsBefore = monthlyFileRequests.get(oldestMonthKey) || 0;
    assert.equal(oldestMonthRequestsBefore, 1);

    await page.locator("#dateTo").evaluate(element => {
      element.value = "2018-01-01";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const oldestMonthReload = page.waitForResponse(response =>
      new URL(response.url()).pathname.endsWith("/ads/123456/2018-01.json")
    );
    await page.locator("#applyBtn").click();
    await oldestMonthReload;
    await page.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    assert.equal(
      monthlyFileRequests.get(oldestMonthKey),
      oldestMonthRequestsBefore + 1,
      "an evicted oldest monthly payload must be fetched again when revisited"
    );

    // Verify the responsive mobile layout at a common phone width. The
    // dashboard view is already active after the cache-budget scenarios.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );

    const mobileShell = await page.evaluate(() => {
      const sidebar = document.querySelector(".sidebar");
      const navButtons = [...document.querySelectorAll(".sidebar .nav-item")];
      return {
        viewportWidth: document.documentElement.clientWidth,
        documentWidth: document.documentElement.scrollWidth,
        sidebarPosition: getComputedStyle(sidebar).position,
        sidebarBottom: sidebar.getBoundingClientRect().bottom,
        navButtonsVisible: navButtons.length === 2 &&
          navButtons.every(button => {
            const rect = button.getBoundingClientRect();
            return rect.width > 0 && rect.left >= 0 &&
              rect.right <= document.documentElement.clientWidth;
          })
      };
    });
    assert.equal(mobileShell.viewportWidth, 390);
    assert.ok(
      mobileShell.documentWidth <= mobileShell.viewportWidth,
      `mobile page must not overflow horizontally: ${JSON.stringify(mobileShell)}`
    );
    assert.equal(mobileShell.sidebarPosition, "fixed");
    assert.ok(mobileShell.sidebarBottom >= 843, "mobile navigation must stay at the bottom edge");
    assert.equal(mobileShell.navButtonsVisible, true, "both mobile navigation items must remain visible");

    const mobilePrimaryActionHeights = await page.evaluate(() =>
      ["refreshBtn", "applyBtn"].map(id => {
        const element = document.getElementById(id);
        return element ? element.getBoundingClientRect().height : 0;
      })
    );
    assert.ok(
      mobilePrimaryActionHeights.length === 2 &&
      mobilePrimaryActionHeights.every(height => height >= 44),
      `refresh and main Apply buttons must have 44 px tap targets: ${JSON.stringify(mobilePrimaryActionHeights)}`
    );

    const mobileAccountToggle = await page.locator("#accountPickerToggle").boundingBox();
    assert.ok(
      mobileAccountToggle && mobileAccountToggle.width >= 44 && mobileAccountToggle.height >= 44,
      `account picker toggle must have a 44 px mobile tap target: ${JSON.stringify(mobileAccountToggle)}`
    );

    // The date picker is a fixed, viewport-bounded panel on narrow screens.
    await page.locator("#dateRangeButton").click();
    await page.waitForFunction(() =>
      !document.querySelector("#dateRangeDropdown")?.classList.contains("hidden")
    );
    const dateDropdown = await page.locator("#dateRangeDropdown").boundingBox();
    assert.ok(dateDropdown);
    assert.ok(dateDropdown.x >= 0 && dateDropdown.y >= 0);
    assert.ok(
      dateDropdown.x + dateDropdown.width <= 390 &&
      dateDropdown.y + dateDropdown.height <= 844,
      `date picker must fit the mobile viewport: ${JSON.stringify(dateDropdown)}`
    );
    const datePickerTargets = await page.evaluate(() => {
      const visibleButtons = selector =>
        [...document.querySelectorAll(selector)].filter(button =>
          button.getClientRects().length > 0
        );
      const days = visibleButtons("#dateRangeDropdown .calendar-day");
      const presets = visibleButtons("#dateRangeDropdown .date-presets button");
      const monthNav = visibleButtons("#calendarPrev, #calendarNext");
      return {
        dayCount: days.length,
        presetCount: presets.length,
        monthNavCount: monthNav.length,
        minDayHeight: Math.min(...days.map(button => button.getBoundingClientRect().height)),
        minPresetHeight: Math.min(...presets.map(button => button.getBoundingClientRect().height)),
        minMonthNavWidth: Math.min(...monthNav.map(button => button.getBoundingClientRect().width)),
        minMonthNavHeight: Math.min(...monthNav.map(button => button.getBoundingClientRect().height)),
        applyHeight: document.getElementById("dateRangeApply")?.getBoundingClientRect().height || 0
      };
    });
    assert.ok(
      datePickerTargets.dayCount > 0 &&
      datePickerTargets.presetCount > 0 &&
      datePickerTargets.monthNavCount === 2 &&
      datePickerTargets.minMonthNavWidth >= 44 &&
      datePickerTargets.minMonthNavHeight >= 44 &&
      datePickerTargets.applyHeight >= 44,
      `calendar month navigation and Apply action must have 44 px tap targets: ${JSON.stringify(datePickerTargets)}`
    );
    assert.ok(
      datePickerTargets.minDayHeight >= 44,
      `calendar day touch targets must be at least 44 px: ${JSON.stringify(datePickerTargets)}`
    );
    assert.ok(
      datePickerTargets.minPresetHeight >= 44,
      `date preset touch targets must be at least 44 px: ${JSON.stringify(datePickerTargets)}`
    );
    await page.locator("#dashboardNav").click();
    await page.waitForFunction(() =>
      document.querySelector("#dateRangeDropdown")?.classList.contains("hidden")
    );

    // Restore a fixture-backed period after the LRU test's January 2018 range.
    await page.locator("#dateFrom").evaluate(element => {
      element.value = "2026-12-01";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.locator("#dateTo").evaluate(element => {
      element.value = "2026-12-02";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.locator("#applyBtn").click();
    await page.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );

    // Wide ad tables must scroll inside their own container, not the whole page.
    await page.locator("#managerNav").click();
    await page.waitForSelector("#dataTable [data-action='open-campaign']");
    const mobileTable = await page.locator(".table-scroll").evaluate(element => ({
      clientWidth: element.clientWidth,
      scrollWidth: element.scrollWidth,
      documentWidth: document.documentElement.scrollWidth
    }));
    assert.ok(
      mobileTable.scrollWidth > mobileTable.clientWidth,
      `the data table should retain horizontal scrolling on mobile: ${JSON.stringify(mobileTable)}`
    );
    assert.ok(
      mobileTable.documentWidth <= 390,
      `table overflow must stay inside its scroll container: ${JSON.stringify(mobileTable)}`
    );

    const mobileAdsTouchTargets = await page.evaluate(() => {
      const height = id => {
        const element = document.getElementById(id);
        return element ? element.getBoundingClientRect().height : 0;
      };
      const rowLink = document.querySelector("#dataTable [data-action='open-campaign']");
      return {
        controls: ["customizeColumnsBtn", "columnPreset", "tableSearch", "prevPage", "nextPage"]
          .map(height),
        rowLinkHeight: rowLink ? rowLink.getBoundingClientRect().height : 0
      };
    });
    assert.ok(
      mobileAdsTouchTargets.controls.every(height => height >= 44) &&
      mobileAdsTouchTargets.rowLinkHeight >= 44,
      `Ads Manager tools, pagination and drill-down must have 44 px touch targets: ${JSON.stringify(mobileAdsTouchTargets)}`
    );

    // The column editor must also stay within a phone viewport.
    await page.locator("#customizeColumnsBtn").click();
    await page.waitForSelector("#columnEditorModal.open");
    const columnDialog = await page.locator(".column-editor-dialog").boundingBox();
    assert.ok(columnDialog);
    assert.ok(columnDialog.x >= 0 && columnDialog.y >= 0);
    assert.ok(
      columnDialog.x + columnDialog.width <= 390 &&
      columnDialog.y + columnDialog.height <= 844,
      `column editor must fit the mobile viewport: ${JSON.stringify(columnDialog)}`
    );
    const editorTouchState = await page.evaluate(() => {
      const rectHeight = element => element ? element.getBoundingClientRect().height : 0;
      const left = document.querySelector(".column-editor-left");
      const right = document.querySelector(".column-editor-right");
      const categoryOption = document.querySelector("#columnEditorCategories .column-option");
      const removeSelected = document.querySelector("#columnEditorSelected [data-remove-column]");
      const close = document.querySelector(".column-editor-header [data-close-column-editor]");
      const footerInput = document.querySelector("#columnEditorName");
      const footerButtons = [...document.querySelectorAll(".column-editor-footer .btn")];
      if (left) left.scrollTop = Math.min(60, left.scrollHeight - left.clientHeight);
      if (right) right.scrollTop = Math.min(60, right.scrollHeight - right.clientHeight);
      return {
        viewport: { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight },
        dialog: (() => { const r = document.querySelector(".column-editor-dialog").getBoundingClientRect(); return { left:r.left, top:r.top, right:r.right, bottom:r.bottom }; })(),
        left: { clientHeight:left?.clientHeight||0, scrollHeight:left?.scrollHeight||0, scrollTop:left?.scrollTop||0, moved:(left?.scrollTop||0)>0 },
        right: { clientHeight:right?.clientHeight||0, scrollHeight:right?.scrollHeight||0, scrollTop:right?.scrollTop||0, moved:(right?.scrollTop||0)>0 },
        optionHeight: rectHeight(categoryOption),
        removeHeight: rectHeight(removeSelected),
        closeHeight: rectHeight(close),
        inputHeight: rectHeight(footerInput),
        footerButtonHeights: footerButtons.map(rectHeight)
      };
    });
    assert.ok(
      editorTouchState.left.scrollHeight > editorTouchState.left.clientHeight &&
      editorTouchState.left.moved,
      `column choices must scroll inside the left pane: ${JSON.stringify(editorTouchState)}`
    );
    assert.ok(
      editorTouchState.right.scrollHeight > editorTouchState.right.clientHeight &&
      editorTouchState.right.moved,
      `selected columns must scroll inside the right pane: ${JSON.stringify(editorTouchState)}`
    );
    assert.ok(
      editorTouchState.optionHeight >= 44 &&
      editorTouchState.removeHeight >= 44 &&
      editorTouchState.closeHeight >= 44 &&
      editorTouchState.inputHeight >= 44 &&
      editorTouchState.footerButtonHeights.every(height => height >= 44),
      `column editor controls must have 44 px touch targets: ${JSON.stringify(editorTouchState)}`
    );
    const columnEditorAccessibility = await page.evaluate(() => {
      const modal = document.querySelector("#columnEditorModal");
      const dialog = modal?.querySelector(".column-editor-dialog");
      return {
        role: dialog?.getAttribute("role") || "",
        ariaModal: dialog?.getAttribute("aria-modal") || "",
        labelledBy: dialog?.getAttribute("aria-labelledby") || "",
        modalHidden: modal?.getAttribute("aria-hidden") || "",
        initialFocus: document.activeElement?.id || ""
      };
    });
    assert.deepEqual(columnEditorAccessibility, {
      role: "dialog",
      ariaModal: "true",
      labelledBy: "columnEditorTitle",
      modalHidden: "false",
      initialFocus: "columnEditorSearch"
    }, "column editor must be announced as a dialog and focus its search field");

    await page.keyboard.press("Shift+Tab");
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute("aria-label") || ""),
      "Đóng",
      "Shift+Tab from the search field must reach the dialog's first control"
    );
    await page.keyboard.press("Shift+Tab");
    assert.equal(
      await page.evaluate(() => document.activeElement?.matches("[data-save-column-preset]") || false),
      true,
      "Shift+Tab from the first editor control must wrap to Save"
    );
    await page.keyboard.press("Tab");
    assert.equal(
      await page.evaluate(() => document.activeElement?.matches("[data-close-column-editor]") || false),
      true,
      "Tab from the last editor control must wrap to Close"
    );
    await page.keyboard.press("Escape");
    await page.waitForFunction(() =>
      !document.querySelector("#columnEditorModal")?.classList.contains("open")
    );
    assert.equal(
      await page.evaluate(() => document.activeElement?.id || ""),
      "customizeColumnsBtn",
      "closing the column editor must restore focus to its opener"
    );

    // Exercise the narrow side of the 380 px breakpoint, not only 320/390 px.
    await page.setViewportSize({ width: 375, height: 812 });
    const breakpointMobile = await page.evaluate(() => {
      const sidebar = document.querySelector(".sidebar");
      const navItems = [...document.querySelectorAll(".sidebar .nav-item")];
      const table = document.querySelector(".table-scroll");
      return {
        viewportWidth: document.documentElement.clientWidth,
        documentWidth: document.documentElement.scrollWidth,
        sidebarPosition: getComputedStyle(sidebar).position,
        sidebarBottom: sidebar.getBoundingClientRect().bottom,
        navItemsUsable: navItems.length === 2 && navItems.every(item => {
          const rect = item.getBoundingClientRect();
          return rect.width > 0 && rect.left >= 0 &&
            rect.right <= document.documentElement.clientWidth &&
            rect.height >= 44;
        }),
        tableClientWidth: table?.clientWidth || 0,
        tableScrollWidth: table?.scrollWidth || 0
      };
    });
    assert.equal(breakpointMobile.viewportWidth, 375);
    assert.ok(
      breakpointMobile.documentWidth <= 375,
      `375 px layout must not overflow horizontally: ${JSON.stringify(breakpointMobile)}`
    );
    assert.equal(breakpointMobile.sidebarPosition, "fixed");
    assert.ok(breakpointMobile.sidebarBottom >= 811);
    assert.equal(breakpointMobile.navItemsUsable, true);
    assert.ok(
      breakpointMobile.tableScrollWidth > breakpointMobile.tableClientWidth,
      `wide table must remain independently scrollable at 375 px: ${JSON.stringify(breakpointMobile)}`
    );

    // Also guard the 320 px minimum layout so controls do not force page overflow.
    await page.setViewportSize({ width: 320, height: 740 });
    const narrowPage = await page.evaluate(() => ({
      viewportWidth: document.documentElement.clientWidth,
      documentWidth: document.documentElement.scrollWidth
    }));
    assert.equal(narrowPage.viewportWidth, 320);
    assert.ok(
      narrowPage.documentWidth <= narrowPage.viewportWidth,
      `320 px layout must not overflow horizontally: ${JSON.stringify(narrowPage)}`
    );

    // At the minimum supported width, keep the bottom navigation, table
    // scrolling, date picker and column editor inside the phone viewport.
    const narrowMobileState = await page.evaluate(() => {
      const sidebar = document.querySelector(".sidebar");
      const navItems = [...document.querySelectorAll(".sidebar .nav-item")];
      const table = document.querySelector(".table-scroll");
      if (table) {
        table.scrollLeft = Math.min(140, table.scrollWidth - table.clientWidth);
      }
      return {
        documentWidth: document.documentElement.scrollWidth,
        sidebarPosition: getComputedStyle(sidebar).position,
        sidebarBottom: sidebar.getBoundingClientRect().bottom,
        navItemsVisible: navItems.length === 2 && navItems.every(item => {
          const rect = item.getBoundingClientRect();
          return rect.width > 0 && rect.left >= 0 &&
            rect.right <= document.documentElement.clientWidth &&
            rect.height >= 44;
        }),
        tableClientWidth: table?.clientWidth || 0,
        tableScrollWidth: table?.scrollWidth || 0,
        tableScrollLeft: table?.scrollLeft || 0,
        primaryActionHeights: ["refreshBtn", "applyBtn"].map(id => {
          const element = document.getElementById(id);
          return element ? element.getBoundingClientRect().height : 0;
        }),
        accountToggle: (() => {
          const toggle = document.getElementById("accountPickerToggle")?.getBoundingClientRect();
          return toggle ? { width: toggle.width, height: toggle.height } : null;
        })(),
        tableControlHeights: ["customizeColumnsBtn", "columnPreset", "tableSearch", "prevPage", "nextPage"]
          .map(id => {
            const element = document.getElementById(id);
            return element ? element.getBoundingClientRect().height : 0;
          }),
        rowLinkHeight: (() => {
          const link = document.querySelector("#dataTable [data-action='open-campaign']");
          return link ? link.getBoundingClientRect().height : 0;
        })()
      };
    });
    assert.ok(
      narrowMobileState.documentWidth <= 320,
      `320 px layout must keep page overflow contained: ${JSON.stringify(narrowMobileState)}`
    );
    assert.equal(narrowMobileState.sidebarPosition, "fixed");
    assert.ok(narrowMobileState.sidebarBottom >= 739, "bottom navigation must remain pinned to the phone viewport");
    assert.equal(narrowMobileState.navItemsVisible, true, "both mobile navigation targets must remain usable");
    assert.ok(
      narrowMobileState.primaryActionHeights.length === 2 &&
      narrowMobileState.primaryActionHeights.every(height => height >= 44),
      `320 px refresh and Apply buttons must retain 44 px tap targets: ${JSON.stringify(narrowMobileState.primaryActionHeights)}`
    );
    assert.ok(
      narrowMobileState.accountToggle &&
      narrowMobileState.accountToggle.width >= 44 &&
      narrowMobileState.accountToggle.height >= 44,
      `320 px account picker toggle must retain a 44 px tap target: ${JSON.stringify(narrowMobileState.accountToggle)}`
    );
    assert.ok(
      narrowMobileState.tableScrollWidth > narrowMobileState.tableClientWidth &&
      narrowMobileState.tableScrollLeft > 0,
      `wide table must scroll horizontally inside its own container at 320 px: ${JSON.stringify(narrowMobileState)}`
    );
    assert.ok(
      narrowMobileState.tableControlHeights.every(height => height >= 44) &&
      narrowMobileState.rowLinkHeight >= 44,
      `Ads Manager controls and drill-down must retain 44 px touch targets at 320 px: ${JSON.stringify(narrowMobileState)}`
    );

    await page.locator("#dateRangeButton").click();
    await page.waitForFunction(() =>
      !document.querySelector("#dateRangeDropdown")?.classList.contains("hidden")
    );
    const narrowDateDropdown = await page.locator("#dateRangeDropdown").boundingBox();
    assert.ok(narrowDateDropdown);
    assert.ok(
      narrowDateDropdown.x >= 0 && narrowDateDropdown.y >= 0 &&
      narrowDateDropdown.x + narrowDateDropdown.width <= 320 &&
      narrowDateDropdown.y + narrowDateDropdown.height <= 740,
      `date picker must fit a 320 x 740 viewport: ${JSON.stringify(narrowDateDropdown)}`
    );
    const narrowDateTargets = await page.evaluate(() => {
      const visibleButtons = selector =>
        [...document.querySelectorAll(selector)].filter(button =>
          button.getClientRects().length > 0
        );
      const days = visibleButtons("#dateRangeDropdown .calendar-day");
      const presets = visibleButtons("#dateRangeDropdown .date-presets button");
      const monthNav = visibleButtons("#calendarPrev, #calendarNext");
      return {
        minDayHeight: Math.min(...days.map(button => button.getBoundingClientRect().height)),
        minPresetHeight: Math.min(...presets.map(button => button.getBoundingClientRect().height)),
        monthNavCount: monthNav.length,
        minMonthNavWidth: Math.min(...monthNav.map(button => button.getBoundingClientRect().width)),
        minMonthNavHeight: Math.min(...monthNav.map(button => button.getBoundingClientRect().height)),
        applyHeight: document.getElementById("dateRangeApply")?.getBoundingClientRect().height || 0
      };
    });
    assert.ok(
      narrowDateTargets.minDayHeight >= 44 &&
      narrowDateTargets.minPresetHeight >= 44 &&
      narrowDateTargets.applyHeight >= 44 &&
      narrowDateTargets.monthNavCount === 2 &&
      narrowDateTargets.minMonthNavWidth >= 44 &&
      narrowDateTargets.minMonthNavHeight >= 44,
      `320 px date controls and month navigation must keep 44 px touch targets: ${JSON.stringify(narrowDateTargets)}`
    );
    // The open panel covers its trigger on narrow screens, so close it
    // by clicking the visible bottom navigation outside the fixed panel.
    await page.locator("#managerNav").click();
    await page.waitForFunction(() =>
      document.querySelector("#dateRangeDropdown")?.classList.contains("hidden")
    );

    await page.locator("#customizeColumnsBtn").click();
    await page.waitForSelector("#columnEditorModal.open");
    const narrowColumnDialog = await page.locator(".column-editor-dialog").boundingBox();
    assert.ok(narrowColumnDialog);
    assert.ok(
      narrowColumnDialog.x >= 0 && narrowColumnDialog.y >= 0 &&
      narrowColumnDialog.x + narrowColumnDialog.width <= 320 &&
      narrowColumnDialog.y + narrowColumnDialog.height <= 740,
      `column editor must fit a 320 x 740 viewport: ${JSON.stringify(narrowColumnDialog)}`
    );
    const narrowEditorTouchState = await page.evaluate(() => {
      const rectHeight = element => element ? element.getBoundingClientRect().height : 0;
      const left = document.querySelector(".column-editor-left");
      const right = document.querySelector(".column-editor-right");
      const categoryOption = document.querySelector("#columnEditorCategories .column-option");
      const removeSelected = document.querySelector("#columnEditorSelected [data-remove-column]");
      const close = document.querySelector(".column-editor-header [data-close-column-editor]");
      const footerInput = document.querySelector("#columnEditorName");
      const footerButtons = [...document.querySelectorAll(".column-editor-footer .btn")];
      if (left) left.scrollTop = Math.min(60, left.scrollHeight - left.clientHeight);
      if (right) right.scrollTop = Math.min(60, right.scrollHeight - right.clientHeight);
      return {
        viewport: { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight },
        dialog: (() => { const r = document.querySelector(".column-editor-dialog").getBoundingClientRect(); return { left:r.left, top:r.top, right:r.right, bottom:r.bottom }; })(),
        left: { clientHeight:left?.clientHeight||0, scrollHeight:left?.scrollHeight||0, scrollTop:left?.scrollTop||0, moved:(left?.scrollTop||0)>0 },
        right: { clientHeight:right?.clientHeight||0, scrollHeight:right?.scrollHeight||0, scrollTop:right?.scrollTop||0, moved:(right?.scrollTop||0)>0 },
        optionHeight: rectHeight(categoryOption),
        removeHeight: rectHeight(removeSelected),
        closeHeight: rectHeight(close),
        inputHeight: rectHeight(footerInput),
        footerButtonHeights: footerButtons.map(rectHeight)
      };
    });
    assert.ok(
      narrowEditorTouchState.left.scrollHeight > narrowEditorTouchState.left.clientHeight &&
      narrowEditorTouchState.left.moved &&
      narrowEditorTouchState.right.scrollHeight > narrowEditorTouchState.right.clientHeight &&
      narrowEditorTouchState.right.moved,
      `both column editor panes must scroll independently at 320 px: ${JSON.stringify(narrowEditorTouchState)}`
    );
    assert.ok(
      narrowEditorTouchState.optionHeight >= 44 &&
      narrowEditorTouchState.removeHeight >= 44 &&
      narrowEditorTouchState.closeHeight >= 44 &&
      narrowEditorTouchState.inputHeight >= 44 &&
      narrowEditorTouchState.footerButtonHeights.every(height => height >= 44),
      `all column editor controls must retain 44 px targets at 320 px: ${JSON.stringify(narrowEditorTouchState)}`
    );
    await page.locator("[data-close-column-editor]").first().click();

    // Check landscape phones separately: height is constrained even when
    // horizontal overflow and portrait touch targets are already correct.
    for (const viewport of [
      { width: 667, height: 375 },
      { width: 568, height: 320 }
    ]) {
      await page.setViewportSize(viewport);
      const landscapeShell = await page.evaluate(() => {
        const sidebar = document.querySelector(".sidebar");
        const table = document.querySelector(".table-scroll");
        return {
          width: document.documentElement.clientWidth,
          documentWidth: document.documentElement.scrollWidth,
          height: document.documentElement.clientHeight,
          sidebarPosition: getComputedStyle(sidebar).position,
          sidebarBottom: sidebar.getBoundingClientRect().bottom,
          tableClientWidth: table?.clientWidth || 0,
          tableScrollWidth: table?.scrollWidth || 0
        };
      });
      assert.equal(landscapeShell.width, viewport.width);
      assert.ok(
        landscapeShell.documentWidth <= viewport.width,
        `landscape layout must not overflow horizontally at ${viewport.width} px: ${JSON.stringify(landscapeShell)}`
      );
      assert.equal(landscapeShell.sidebarPosition, "fixed");
      assert.ok(
        landscapeShell.sidebarBottom >= viewport.height - 1,
        `landscape bottom navigation must remain pinned at ${viewport.width} px: ${JSON.stringify(landscapeShell)}`
      );
      assert.ok(
        landscapeShell.tableScrollWidth > landscapeShell.tableClientWidth,
        `Ads Manager table must remain independently scrollable in landscape at ${viewport.width} px`
      );

      await page.locator("#dateRangeButton").click();
      await page.waitForFunction(() =>
        !document.querySelector("#dateRangeDropdown")?.classList.contains("hidden")
      );
      const landscapeDatePanel = await page.locator("#dateRangeDropdown").boundingBox();
      const landscapeNavTop = await page.locator("#managerNav").evaluate(
        element => element.getBoundingClientRect().top
      );
      assert.ok(
        landscapeDatePanel &&
        landscapeDatePanel.x >= 0 &&
        landscapeDatePanel.y >= 0 &&
        landscapeDatePanel.x + landscapeDatePanel.width <= viewport.width &&
        landscapeDatePanel.y + landscapeDatePanel.height <= viewport.height &&
        landscapeDatePanel.y + landscapeDatePanel.height <= landscapeNavTop,
        `date picker must fit above the bottom navigation in landscape viewport ${viewport.width}x${viewport.height}: panel=${JSON.stringify(landscapeDatePanel)}, navTop=${landscapeNavTop}`
      );
      await page.locator("#managerNav").click();
      await page.waitForFunction(() =>
        document.querySelector("#dateRangeDropdown")?.classList.contains("hidden")
      );

      await page.locator("#customizeColumnsBtn").click();
      await page.waitForSelector("#columnEditorModal.open");
      const landscapeEditor = await page.evaluate(() => {
        const dialog = document.querySelector(".column-editor-dialog").getBoundingClientRect();
        const body = document.querySelector(".column-editor-body");
        const left = document.querySelector(".column-editor-left");
        const right = document.querySelector(".column-editor-right");
        const footerButtons = [...document.querySelectorAll(".column-editor-footer .btn")];
        return {
          viewport: { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight },
          dialog: { left: dialog.left, top: dialog.top, right: dialog.right, bottom: dialog.bottom },
          gridColumns: getComputedStyle(body).gridTemplateColumns.split(" ").length,
          left: { width: left.clientWidth, height: left.clientHeight, scrollHeight: left.scrollHeight },
          right: { width: right.clientWidth, height: right.clientHeight, scrollHeight: right.scrollHeight },
          footerButtonHeights: footerButtons.map(button => button.getBoundingClientRect().height),
          documentWidth: document.documentElement.scrollWidth
        };
      });
      assert.ok(
        landscapeEditor.dialog.left >= 0 &&
        landscapeEditor.dialog.top >= 0 &&
        landscapeEditor.dialog.right <= viewport.width &&
        landscapeEditor.dialog.bottom <= viewport.height,
        `column editor must fit landscape viewport ${viewport.width}x${viewport.height}: ${JSON.stringify(landscapeEditor)}`
      );
      assert.ok(
        landscapeEditor.gridColumns >= 2 &&
        landscapeEditor.left.width > 0 &&
        landscapeEditor.right.width > 0 &&
        landscapeEditor.left.height > 0 &&
        landscapeEditor.right.height > 0,
        `landscape column editor must keep both panes side by side: ${JSON.stringify(landscapeEditor)}`
      );
      assert.ok(
        landscapeEditor.footerButtonHeights.length === 2 &&
        landscapeEditor.footerButtonHeights.every(height => height >= 44) &&
        landscapeEditor.documentWidth <= viewport.width,
        `landscape column editor footer controls must remain tappable without page overflow: ${JSON.stringify(landscapeEditor)}`
      );
      await page.locator("[data-close-column-editor]").first().click();
    }

    // Exercise Ads Manager with a full 12-month range and 10,001 campaigns
    // per monthly payload. The combined row volume crosses the 100,000-row
    // cache budget while the table still retains only one row per object.
    monthlyFixtureMode = "large";
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator("#dateFrom").evaluate(element => {
      element.value = "2026-01-01";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.locator("#dateTo").evaluate(element => {
      element.value = "2026-12-31";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    // Clear earlier small-month fixtures so all 12 files are loaded with the
    // 10,001-campaign payload and the 100,000-row cache budget is exercised.
    const manager365Started = await page.evaluate(() => performance.now());
    await page.locator("#refreshBtn").click();
    await page.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    await page.waitForSelector('#dataTable button[data-action="open-campaign"]');
    const manager365LoadMs = await page.evaluate(
      started => performance.now() - started,
      manager365Started
    );
    console.log(
      `[manager-365d-perf] payload_rows=120060 objects=10001 load_and_first_render_ms=${manager365LoadMs.toFixed(1)}`
    );
    assert.ok(
      manager365LoadMs < 30000,
      `365-day Ads Manager load took ${manager365LoadMs.toFixed(1)} ms`
    );
    assert.equal(
      await page.locator("#rowCount").textContent(),
      "10.001 đối tượng quảng cáo (đã cộng dồn theo ID)"
    );
    assert.equal(await page.locator("#impressionsKpi").textContent(), "12.036.600");
    assert.equal(await page.locator("#resultsKpi").textContent(), "276");
    assert.equal(await page.locator("#leadKpi").textContent(), "144");

    let yearlyCells = await page.locator("#dataTable tr").first().locator("td").allTextContents();
    assert.match(yearlyCells[3].trim(), /^4\.200(?:\s| |$)/, "12 monthly partitions must merge spend once each, retaining the localized currency suffix");

    await page.locator("#columnPreset").selectOption("performance_clicks");
    yearlyCells = await page.locator("#dataTable tr").first().locator("td").allTextContents();
    assert.equal(yearlyCells[8].trim(), "108", "12 monthly partitions must preserve unique-click totals");
    assert.equal(yearlyCells[9].trim(), "360", "12 monthly partitions must preserve inline-link click totals");
    assert.equal(yearlyCells[10].trim(), "0,98%", "link CTR must use summed monthly click and impression totals");

    await page.locator("#columnPreset").selectOption("engagement");
    yearlyCells = await page.locator("#dataTable tr").first().locator("td").allTextContents();
    assert.equal(
      yearlyCells[3].trim(),
      "552",
      "365-day action totals must prefer normalized action_totals and retain raw-actions fallback for legacy records"
    );

    await page.locator("#columnPreset").selectOption("video");
    yearlyCells = await page.locator("#dataTable tr").first().locator("td").allTextContents();
    assert.equal(yearlyCells[3].trim(), "3.600", "video action arrays must aggregate across all monthly partitions");
    assert.equal(yearlyCells[5].trim(), "0", "video metrics with no source array must retain explicit zero semantics");

    await page.locator("#columnPreset").selectOption("sales");
    yearlyCells = await page.locator("#dataTable tr").first().locator("td").allTextContents();
    assert.equal(yearlyCells[6].trim(), "2,4", "ranking-style ROAS must retain the first available source value across months");

    await page.locator("#columnPreset").selectOption("performance");

    // Exercise the sparse-map adoption path: this campaign has no action,
    // video or ranking values in January; all three first appear in February.
    const lateMetricCampaignId =
      "cmp-extra-" + String(EXTRA_CAMPAIGNS).padStart(2, "0");
    await page.locator("#tableSearch").fill(
      "Campaign Extra " + String(EXTRA_CAMPAIGNS).padStart(2, "0")
    );
    const lateMetricRow = page.locator(
      "#dataTable tr:has(button[data-action='open-campaign'][data-id='" +
      lateMetricCampaignId + "'])"
    );
    await lateMetricRow.waitFor();

    await page.locator("#columnPreset").selectOption("engagement");
    let lateMetricCells = await lateMetricRow.locator("td").allTextContents();
    assert.equal(lateMetricCells[3].trim(), "7");
    assert.equal(
      lateMetricCells[7].trim(),
      "0",
      "an explicit zero must survive adoption of a later-month action map"
    );

    await page.locator("#columnPreset").selectOption("video");
    lateMetricCells = await lateMetricRow.locator("td").allTextContents();
    assert.equal(
      lateMetricCells[3].trim(),
      "9",
      "a video map first seen in a later month must be adopted"
    );

    await page.locator("#columnPreset").selectOption("sales");
    lateMetricCells = await lateMetricRow.locator("td").allTextContents();
    assert.equal(
      lateMetricCells[6].trim(),
      "3,3",
      "the first available ranking map must be adopted without changing ROAS"
    );

    await page.locator("#tableSearch").fill("");
    await page.locator("#columnPreset").selectOption("performance");

    // Repeat search progressively at a phone viewport over the full 365-day,
    // 10,001-campaign workload. Narrow prefixes should reuse the preceding
    // bounded result set and preserve the exact result count.
    const progressiveSearchStarted = await page.evaluate(() => performance.now());
    const progressiveSearchCases = [
      { query: "Campaign Extra 1", count: "1.111" },
      { query: "Campaign Extra 10", count: "112" },
      { query: "Campaign Extra 100", count: "12" },
      { query: "Campaign Extra 1000", count: "2" },
      { query: "Campaign Extra 10000", count: "1" }
    ];
    for (const searchCase of progressiveSearchCases) {
      await page.locator("#tableSearch").fill(searchCase.query);
      await page.waitForFunction(expected =>
        document.querySelector("#rowCount")?.textContent
          .startsWith(expected + " đối tượng"),
        searchCase.count
      );
    }
    const progressiveSearchMs = await page.evaluate(
      started => performance.now() - started,
      progressiveSearchStarted
    );
    assert.ok(
      await page.locator(
        '#dataTable button[data-action="open-campaign"][data-id="cmp-extra-10000"]'
      ).count() === 1,
      "progressive mobile search must retain the exact matching campaign"
    );
    assert.ok(
      progressiveSearchMs < 10000,
      "progressive mobile search over 10,001 campaigns exceeded 10 seconds: " +
        progressiveSearchMs.toFixed(1) + " ms"
    );

    // Exercise Campaign → Ad Set → Ad on the same mobile 365-day dataset,
    // rather than relying only on the smaller desktop navigation fixture.
    await page.locator("#tableSearch").fill("Campaign Alpha");
    await page.waitForFunction(() =>
      document.querySelector("#rowCount")?.textContent.startsWith("1 đối tượng")
    );
    // Campaign names are not part of the Ad Set / Ad search fields, so clear
    // the parent-level filter before navigating down the hierarchy.
    await page.locator("#tableSearch").fill("");
    await page.waitForFunction(() =>
      document.querySelector("#rowCount")?.textContent.startsWith("10.001 đối tượng")
    );
    const campaignMobileStarted = await page.evaluate(() => performance.now());
    await page.locator(
      '#dataTable button[data-action="open-campaign"][data-id="cmp-1"]'
    ).click();
    await page.waitForFunction(() =>
      document.querySelectorAll('#dataTable button[data-action="open-adset"]').length === 2 &&
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    const campaignToAdsetMs = await page.evaluate(
      started => performance.now() - started,
      campaignMobileStarted
    );
    assert.equal(
      await page.locator('#dataTable button[data-action="open-adset"]').count(),
      2,
      "mobile Campaign drilldown must retain both Ad Sets across 12 monthly partitions"
    );

    const adsetMobileStarted = await page.evaluate(() => performance.now());
    await page.locator(
      '#dataTable button[data-action="open-adset"][data-id="set-1"]'
    ).click();
    await page.waitForFunction(() =>
      document.querySelectorAll('#dataTable button[data-action="open-ad"]').length === 1 &&
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    const adsetToAdMs = await page.evaluate(
      started => performance.now() - started,
      adsetMobileStarted
    );
    assert.equal(
      await page.locator('#dataTable button[data-action="open-ad"][data-id="30001"]').count(),
      1,
      "mobile Ad Set drilldown must show only its own Ad"
    );

    const mobileDrilldownLayout = await page.evaluate(() => {
      const heights = selector => [...document.querySelectorAll(selector)]
        .filter(element => element.getClientRects().length > 0)
        .map(element => element.getBoundingClientRect().height);
      return {
        viewportWidth: document.documentElement.clientWidth,
        documentWidth: document.documentElement.scrollWidth,
        breadcrumbs: heights("#hierarchyBreadcrumb .crumb"),
        levelTabs: heights(".level-tabs .level-tab"),
        rowLinks: heights("#dataTable button.row-link")
      };
    });
    assert.equal(mobileDrilldownLayout.viewportWidth, 390);
    assert.ok(
      mobileDrilldownLayout.documentWidth <= 390,
      "10,001-campaign mobile drilldown must not overflow the viewport: " +
        JSON.stringify(mobileDrilldownLayout)
    );
    assert.ok(
      mobileDrilldownLayout.breadcrumbs.length >= 2 &&
      mobileDrilldownLayout.breadcrumbs.every(height => height >= 44) &&
      mobileDrilldownLayout.levelTabs.length === 3 &&
      mobileDrilldownLayout.levelTabs.every(height => height >= 44) &&
      mobileDrilldownLayout.rowLinks.length === 1 &&
      mobileDrilldownLayout.rowLinks.every(height => height >= 44),
      "mobile breadcrumbs, level tabs and Ad links must remain touch-friendly: " +
        JSON.stringify(mobileDrilldownLayout)
    );

    // Switch the deterministic Worker fixture to an image-only creative for
    // the full 365-day phone scenario. Include a thumbnail duplicate to verify
    // that only the original asset is presented, without crop or blur.
    creativeFixtureMode = "image";
    await page.locator(
      '#dataTable button[data-action="open-ad"][data-id="30001"]'
    ).click();
    await page.waitForSelector("#adCreativeModal:not(.hidden)");
    await page.waitForSelector("#creativeModalBody .creative-copy");
    await page.waitForSelector("#creativeModalBody .creative-media-item img");
    await page.waitForFunction(() => {
      const image = document.querySelector("#creativeModalBody .creative-media-item img");
      return Boolean(image?.complete && image.naturalWidth > 0);
    });
    const imageMediaState = await page.evaluate(() => {
      const mediaGrid = document.querySelector(".creative-media-grid");
      const image = mediaGrid?.querySelector("img");
      const anchor = image?.closest("a");
      return {
        imageCount: mediaGrid?.querySelectorAll("img").length || 0,
        videoCount: mediaGrid?.querySelectorAll("video").length || 0,
        src: image?.getAttribute("src") || "",
        href: anchor?.getAttribute("href") || "",
        naturalWidth: image?.naturalWidth || 0,
        naturalHeight: image?.naturalHeight || 0,
        objectFit: image ? getComputedStyle(image).objectFit : "",
        filter: image ? getComputedStyle(image).filter : "",
        documentWidth: document.documentElement.scrollWidth,
        viewportWidth: document.documentElement.clientWidth
      };
    });
    assert.deepEqual(
      {
        imageCount: imageMediaState.imageCount,
        videoCount: imageMediaState.videoCount,
        src: imageMediaState.src,
        href: imageMediaState.href,
        naturalWidth: imageMediaState.naturalWidth,
        naturalHeight: imageMediaState.naturalHeight,
        objectFit: imageMediaState.objectFit,
        filter: imageMediaState.filter
      },
      {
        imageCount: 1,
        videoCount: 0,
        src: "https://creative.test/original-portrait.svg",
        href: "https://creative.test/original-portrait.svg",
        naturalWidth: 1080,
        naturalHeight: 1920,
        objectFit: "contain",
        filter: "none"
      },
      "image creatives must show one original portrait asset without thumbnail, crop or blur"
    );
    assert.ok(
      imageMediaState.documentWidth <= imageMediaState.viewportWidth,
      "original image creative must remain contained on the mobile viewport"
    );
    const mobile365Creative = await page.evaluate(() => {
      const dialog = document.querySelector(".creative-dialog").getBoundingClientRect();
      const close = document.querySelector(".creative-close").getBoundingClientRect();
      return {
        left: dialog.left,
        top: dialog.top,
        right: dialog.right,
        bottom: dialog.bottom,
        closeWidth: close.width,
        closeHeight: close.height,
        documentWidth: document.documentElement.scrollWidth
      };
    });
    assert.ok(
      mobile365Creative.left >= 0 &&
      mobile365Creative.top >= 0 &&
      mobile365Creative.right <= 390 &&
      mobile365Creative.bottom <= 844 &&
      mobile365Creative.closeWidth >= 44 &&
      mobile365Creative.closeHeight >= 44 &&
      mobile365Creative.documentWidth <= 390,
      "creative modal opened from the full mobile workload must fit the phone viewport: " +
        JSON.stringify(mobile365Creative)
    );

    // Exercise narrow portrait and short landscape phone dimensions while the
    // original image is still open. The dialog and media must stay in bounds,
    // while the close action remains a usable touch target.
    for (const viewport of [
      { width: 320, height: 740 },
      { width: 667, height: 375 }
    ]) {
      await page.setViewportSize(viewport);
      const resizedCreative = await page.evaluate(() => {
        const dialog = document.querySelector(".creative-dialog").getBoundingClientRect();
        const close = document.querySelector(".creative-close").getBoundingClientRect();
        const image = document.querySelector(".creative-media-grid img").getBoundingClientRect();
        return {
          viewportWidth: document.documentElement.clientWidth,
          viewportHeight: document.documentElement.clientHeight,
          documentWidth: document.documentElement.scrollWidth,
          dialog: { left: dialog.left, top: dialog.top, right: dialog.right, bottom: dialog.bottom },
          close: { width: close.width, height: close.height },
          image: { left: image.left, right: image.right, top: image.top, bottom: image.bottom }
        };
      });
      assert.ok(
        resizedCreative.documentWidth <= viewport.width &&
        resizedCreative.dialog.left >= 0 &&
        resizedCreative.dialog.top >= 0 &&
        resizedCreative.dialog.right <= viewport.width &&
        resizedCreative.dialog.bottom <= viewport.height &&
        resizedCreative.close.width >= 44 &&
        resizedCreative.close.height >= 44 &&
        resizedCreative.image.left >= resizedCreative.dialog.left &&
        resizedCreative.image.right <= resizedCreative.dialog.right,
        "creative image modal must fit " + viewport.width + "x" + viewport.height +
          " without clipping or page overflow: " + JSON.stringify(resizedCreative)
      );
    }
    await page.setViewportSize({ width: 390, height: 844 });
    console.log("[creative-media-mobile-layout] image_modal=320x740,667x375 passed");

    assert.equal(
      await page.locator("#creativeModalBody .creative-copy").textContent(),
      "Primary copy browser smoke test"
    );
    await page.locator(".creative-close").click();
    await page.waitForFunction(() =>
      document.querySelector("#adCreativeModal")?.classList.contains("hidden")
    );

    // Save and reuse a custom metric preset while still at Ad level on mobile.
    // This covers the real editor workflow on the same 365-day dataset, not
    // only the modal's initial dimensions in the smaller viewport smoke test.
    await page.locator("#customizeColumnsBtn").click();
    await page.waitForSelector("#columnEditorModal.open");
    const mobileColumnDialog = await page.locator(".column-editor-dialog").boundingBox();
    assert.ok(mobileColumnDialog);
    assert.ok(
      mobileColumnDialog.x >= 0 &&
      mobileColumnDialog.y >= 0 &&
      mobileColumnDialog.x + mobileColumnDialog.width <= 390 &&
      mobileColumnDialog.y + mobileColumnDialog.height <= 844,
      "custom column editor at Ad level must fit the mobile viewport: " +
        JSON.stringify(mobileColumnDialog)
    );

    await page.locator("#columnEditorSearch").fill("CTR (liên kết)");
    const linkCtrOption = page.locator(
      '#columnEditorCategories [data-add-column="inline_link_click_ctr"]'
    );
    await linkCtrOption.waitFor({ state: "visible" });
    await linkCtrOption.check();
    await page.locator("#columnEditorSearch").fill("CPC (liên kết)");
    const linkCpcOption = page.locator(
      '#columnEditorCategories [data-add-column="cost_per_inline_link_click"]'
    );
    await linkCpcOption.waitFor({ state: "visible" });
    await linkCpcOption.check();
    assert.equal(
      await page.locator("#columnEditorSelectedCount").textContent(),
      "Đã chọn 10 cột",
      "the two selected link metrics must be added to the eight-column Performance preset"
    );

    const mobileEditorControls = await page.evaluate(() => {
      const rect = selector => {
        const element = document.querySelector(selector);
        if (!element) return null;
        const box = element.getBoundingClientRect();
        return { width: box.width, height: box.height, left: box.left, right: box.right };
      };
      return {
        viewportWidth: document.documentElement.clientWidth,
        documentWidth: document.documentElement.scrollWidth,
        close: rect(".column-editor-header [data-close-column-editor]"),
        save: rect(".column-editor-footer [data-save-column-preset]"),
        name: rect("#columnEditorName")
      };
    });
    assert.ok(
      mobileEditorControls.documentWidth <= 390 &&
      mobileEditorControls.close?.height >= 44 &&
      mobileEditorControls.save?.height >= 44 &&
      mobileEditorControls.name?.height >= 44,
      "custom column editor actions must remain tappable without page overflow: " +
        JSON.stringify(mobileEditorControls)
    );

    await page.locator("#columnEditorName").fill("Ad Mobile Diagnostics 365D");
    await page.locator("[data-save-column-preset]").click();
    await page.locator("#columnEditorModal").waitFor({ state: "hidden" });
    const savedMobilePresetId = await page.locator("#columnPreset").inputValue();
    assert.match(savedMobilePresetId, /^custom_/);
    const savedAdHeaders = await page.locator("#dataTable").evaluate(table =>
      [...table.closest("table").querySelectorAll("thead th")]
        .map(header => header.dataset.columnKey)
    );
    assert.ok(savedAdHeaders.includes("CTR (liên kết)"));
    assert.ok(savedAdHeaders.includes("CPC (liên kết)"));
    assert.equal(
      await page.locator("#rowCount").textContent(),
      "1 đối tượng quảng cáo (đã cộng dồn theo ID)",
      "saving a custom preset must not change the selected Ad result set"
    );

    // Search is scoped to Ad name/ID; exact hit, no-hit and clear must keep the
    // same single Ad and recover the original count on the mobile table.
    await page.locator("#tableSearch").fill("30001");
    await page.waitForFunction(() =>
      document.querySelector("#rowCount")?.textContent.startsWith("1 đối tượng")
    );
    assert.equal(
      await page.locator('#dataTable button[data-action="open-ad"][data-id="30001"]').count(),
      1
    );
    await page.locator("#tableSearch").fill("not-a-real-ad");
    await page.waitForFunction(() =>
      document.querySelector("#rowCount")?.textContent.startsWith("0 đối tượng")
    );
    await page.locator("#tableSearch").fill("");
    await page.waitForFunction(() =>
      document.querySelector("#rowCount")?.textContent.startsWith("1 đối tượng")
    );

    // The preset must remain saved when switching away and back, and the
    // editor's saved-preset list must be able to restore its selected columns.
    await page.locator("#columnPreset").selectOption("delivery");
    await page.locator("#columnPreset").selectOption(savedMobilePresetId);
    const restoredAdHeaders = await page.locator("#dataTable").evaluate(table =>
      [...table.closest("table").querySelectorAll("thead th")]
        .map(header => header.dataset.columnKey)
    );
    assert.deepEqual(restoredAdHeaders, savedAdHeaders);

    await page.locator("#customizeColumnsBtn").click();
    await page.waitForSelector("#columnEditorModal.open");
    const savedPresetButton = page.locator(
      '#columnEditorSaved [data-load-preset="' + savedMobilePresetId + '"]'
    );
    await savedPresetButton.waitFor({ state: "visible" });
    await savedPresetButton.click();
    assert.equal(
      await page.locator("#columnEditorName").inputValue(),
      "Ad Mobile Diagnostics 365D"
    );
    assert.equal(
      await page.locator("#columnEditorSelectedCount").textContent(),
      "Đã chọn 10 cột"
    );
    await page.locator("[data-close-column-editor]").first().click();
    await page.locator("#columnEditorModal").waitFor({ state: "hidden" });

    const adTableSearchPerf = await page.locator("#tableSearch").boundingBox();
    assert.ok(adTableSearchPerf && adTableSearchPerf.height >= 44);
    assert.ok(
      await page.evaluate(() =>
        document.documentElement.scrollWidth <= document.documentElement.clientWidth
      ),
      "customized Ad table must remain contained at the 390 px viewport"
    );

    // Restore the Campaign table and unfiltered 365-day count before the
    // existing saved-column-order and same-range cache assertions.
    await page.locator('#hierarchyBreadcrumb [data-level="campaign"]').click();
    await page.waitForSelector('#dataTable button[data-action="open-campaign"]');
    await page.locator("#tableSearch").fill("");
    await page.waitForFunction(() =>
      document.querySelector("#rowCount")?.textContent.startsWith("10.001 đối tượng")
    );
    // The custom preset from the Ad-level test remains saved; restore the
    // stock Performance preset before the independent campaign column-order test.
    await page.locator("#columnPreset").selectOption("performance");
    console.log(
      "[manager-mobile-365d-navigation] " +
        "source_campaigns=10001 progressive_search_ms=" + progressiveSearchMs.toFixed(1) +
        " campaign_to_adset_ms=" + campaignToAdsetMs.toFixed(1) +
        " adset_to_ad_ms=" + adsetToAdMs.toFixed(1) +
        " viewport=390x844 creative_modal=passed"
    );
    assert.deepEqual(pageErrors, []);

    // A saved order is applied while building the table, without moving
    // already-created DOM cells. Every displayed value must stay paired
    // with the same header, including the identity and currency columns.
    const originalTableColumns = await page.locator("#dataTable").evaluate(table => ({
      headers: [...table.closest("table").querySelectorAll("thead th")]
        .map(header => header.dataset.columnKey),
      cells: [...table.rows[0].cells].map(cell => cell.textContent.trim())
    }));
    const reorderedColumnKeys = [
      "Chi tiêu", "Tài khoản", "Chiến dịch", "Tiền tệ",
      "Kết quả", "Lead", "Hiển thị", "Nhấp", "CTR", "CPC", "CPM"
    ];
    await page.evaluate(order => {
      localStorage.setItem(
        "metaAdsTableColumnOrder:campaign:performance",
        JSON.stringify(order)
      );
    }, reorderedColumnKeys);
    await page.locator("#columnPreset").selectOption("delivery");
    await page.locator("#columnPreset").selectOption("performance");
    const reorderedTableColumns = await page.locator("#dataTable").evaluate(table => ({
      headers: [...table.closest("table").querySelectorAll("thead th")]
        .map(header => header.dataset.columnKey),
      cells: [...table.rows[0].cells].map(cell => cell.textContent.trim())
    }));
    assert.deepEqual(reorderedTableColumns.headers, reorderedColumnKeys);
    const originalCellByHeader = new Map(
      originalTableColumns.headers.map((header, index) => [
        header,
        originalTableColumns.cells[index]
      ])
    );
    assert.deepEqual(
      reorderedTableColumns.cells,
      reorderedTableColumns.headers.map(header => originalCellByHeader.get(header)),
      "persisted column order must keep each cell aligned with its original metric header"
    );
    await page.evaluate(() => {
      localStorage.removeItem("metaAdsTableColumnOrder:campaign:performance");
    });
    await page.locator("#columnPreset").selectOption("delivery");
    await page.locator("#columnPreset").selectOption("performance");

    // Re-applying the exact same account/level/date range reuses the
    // completed Manager summary instead of rescanning 120,060 cached rows.
    // Reach is still refreshed independently for the current selection.
    const monthlyRequestsBeforeRepeat = new Map(monthlyFileRequests);
    const reachRequestsBeforeRepeat = reachRequests.length;
    const repeatLoadStarted = await page.evaluate(() => performance.now());
    const repeatedReachResponse = page.waitForResponse(response =>
      response.url().includes("meta-ads-reach-api.quyetdao02.workers.dev/api/reach")
    );
    await page.locator("#applyBtn").click();
    await repeatedReachResponse;
    await page.waitForLoadState("networkidle");
    const repeatLoadMs = await page.evaluate(
      started => performance.now() - started,
      repeatLoadStarted
    );
    assert.ok(reachRequests.length > reachRequestsBeforeRepeat, "same-range Apply must still refresh exact Reach");
    assert.deepEqual(
      [...monthlyFileRequests.entries()],
      [...monthlyRequestsBeforeRepeat.entries()],
      "same-range Apply must reuse the completed summary without refetching evicted monthly files"
    );
    assert.equal(await page.locator("#rowCount").textContent(), "10.001 đối tượng quảng cáo (đã cộng dồn theo ID)");
    assert.equal(await page.locator("#impressionsKpi").textContent(), "12.036.600");
    console.log(`[same-range-load-perf] reused_summary=true elapsed_ms=${repeatLoadMs.toFixed(1)}`);
    assert.ok(repeatLoadMs < 1500, `same-range summary reuse took ${repeatLoadMs.toFixed(1)} ms`);
    assert.deepEqual(pageErrors, []);

    // Reach has its own 5-account concurrency queue. Use a separate page
    // with 12 active accounts to verify that a superseded Reach batch stops
    // after its first 5 in-flight requests instead of draining all 12.
    reachPage = await browser.newPage();
    const reachPageErrors = [];
    reachPage.on("pageerror", error => reachPageErrors.push(error.message));
    const reachOnlyAccounts = {
      accounts: Array.from({ length: 12 }, (_, index) => ({
        account_id: String(900001 + index),
        id: String(900001 + index),
        name: `Reach account ${index + 1}`,
        currency: "USD",
        status: "active"
      }))
    };
    await reachPage.addInitScript(() => {
      window.Chart = class { constructor() {} destroy() {} };
    });
    await reachPage.route(
      "https://cdn.jsdelivr.net/npm/chart.js@4.4.8/dist/chart.umd.min.js",
      route => route.abort()
    );
    await reachPage.route("https://fonts.googleapis.com/**", route => route.abort());
    await reachPage.route("https://fonts.gstatic.com/**", route => route.abort());
    await reachPage.route("**/data/accounts.json", route =>
      route.fulfill({ json: reachOnlyAccounts })
    );
    await reachPage.route(/\/data\/ads\/\d+\/\d{4}-\d{2}\.json$/, async route => {
      const match = new URL(route.request().url()).pathname.match(
        /\/data\/ads\/(\d+)\/(\d{4}-\d{2})\.json$/
      );
      return route.fulfill({
        json: { account_id: match?.[1], month: match?.[2], data: [] }
      });
    });
    holdStaleReachResponses = true;
    await reachPage.route(
      "https://meta-ads-reach-api.quyetdao02.workers.dev/api/reach",
      async route => {
        const request = route.request().postDataJSON();
        const requestKey = `${request.since}/${request.until}`;
        if (staleReachKey === null) staleReachKey = requestKey;
        if (requestKey === staleReachKey) {
          staleReachRequestCount++;
          if (holdStaleReachResponses) {
            heldReachResponses++;
            await new Promise(resolve => releaseHeldReachResponses.push(resolve));
          }
        } else {
          freshReachRequestCount++;
        }
        await route.fulfill({ json: { success: true, reach: 1 } });
      }
    );
    await reachPage.goto(url, { waitUntil: "domcontentloaded" });
    await new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const poll = () => {
        if (heldReachResponses >= 5) return resolve();
        if (Date.now() - startedAt > 5000) {
          return reject(new Error(
            `Expected 5 held Reach requests, got ${heldReachResponses}`
          ));
        }
        setTimeout(poll, 10);
      };
      poll();
    });
    assert.equal(heldReachResponses, 5);
    assert.equal(staleReachRequestCount, 5);

    holdStaleReachResponses = false;
    await reachPage.locator("#dateFrom").evaluate(element => {
      element.value = "2026-12-01";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await reachPage.locator("#dateTo").evaluate(element => {
      element.value = "2026-12-02";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await reachPage.locator("#applyBtn").click();
    await new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const poll = () => {
        if (freshReachRequestCount === 12) return resolve();
        if (Date.now() - startedAt > 10000) {
          return reject(new Error(
            `Expected 12 fresh Reach requests, got ${freshReachRequestCount}; ` +
            `old=${staleReachRequestCount}, held=${heldReachResponses}`
          ));
        }
        setTimeout(poll, 10);
      };
      poll();
    });
    await reachPage.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    await reachPage.waitForFunction(() =>
      document.querySelector("#reachKpi")?.textContent.trim() === "12"
    );

    releaseHeldReachResponses.splice(0).forEach(resolve => resolve());
    await reachPage.waitForLoadState("networkidle");
    assert.equal(
      staleReachRequestCount,
      5,
      "a superseded Reach batch must not issue the remaining 7 account requests"
    );
    assert.equal(
      await reachPage.locator("#reachKpi").textContent(),
      "12",
      "completion of stale Reach requests must not overwrite the current total"
    );
    assert.deepEqual(reachPageErrors, []);
  } finally {
    releaseHeldMonthlyResponses.splice(0).forEach(resolve => resolve());
    releaseHeldReachResponses.splice(0).forEach(resolve => resolve());
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});


test("all 134 accounts load a full 365-day Dashboard range on mobile across 1,608 monthly files", async () => {
  const ACCOUNT_COUNT = 134;
  const CAMPAIGNS_PER_ACCOUNT = 20;
  const YEAR = 2026;
  const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const DAYS = MONTH_DAYS.reduce((sum, value) => sum + value, 0);
  const CURRENCIES = ["VND", "USD", "EUR"];
  const accounts = Array.from({ length: ACCOUNT_COUNT }, (_, index) => {
    const accountId = String(7000000000000 + index);
    return {
      account_id: accountId,
      id: accountId,
      name: "Synthetic account " + String(index + 1).padStart(3, "0"),
      currency: CURRENCIES[index % CURRENCIES.length],
      status: "active"
    };
  });
  const accountById = new Map(
    accounts.map((account, index) => [account.account_id, { account, index }])
  );
  const expectedRows = ACCOUNT_COUNT * CAMPAIGNS_PER_ACCOUNT * DAYS;
  const expected = {
    impressions: expectedRows * 100,
    clicks: expectedRows,
    results: expectedRows * 2,
    leads: expectedRows,
    spend: { VND: 0, USD: 0, EUR: 0 }
  };

  for (let accountIndex = 0; accountIndex < ACCOUNT_COUNT; accountIndex++) {
    const currency = CURRENCIES[accountIndex % CURRENCIES.length];
    for (let monthIndex = 0; monthIndex < MONTH_DAYS.length; monthIndex++) {
      for (let day = 1; day <= MONTH_DAYS[monthIndex]; day++) {
        for (let campaignIndex = 0; campaignIndex < CAMPAIGNS_PER_ACCOUNT; campaignIndex++) {
          expected.spend[currency] +=
            1000 + accountIndex + campaignIndex + day + monthIndex;
        }
      }
    }
  }

  const { server, url } = await startStaticServer();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true
  });
  const pageErrors = [];
  const monthlyFileRequests = new Map();
  const reachRequests = [];
  let monthlyInFlight = 0;
  let maximumMonthlyInFlight = 0;

  page.on("pageerror", error => pageErrors.push(error.message));
  await page.addInitScript(() => {
    window.__chartConfigs = [];
    window.Chart = class {
      constructor(context, config) {
        this.context = context;
        this.config = config;
        window.__chartConfigs.push(config);
      }
      destroy() {}
    };
  });
  await page.route(
    "https://cdn.jsdelivr.net/npm/chart.js@4.4.8/dist/chart.umd.min.js",
    route => route.abort()
  );
  await page.route("https://fonts.googleapis.com/**", route => route.abort());
  await page.route("https://fonts.gstatic.com/**", route => route.abort());

  await page.route("**/data/accounts.json", route =>
    route.fulfill({ json: { accounts } })
  );

  await page.route(/\/data\/ads\/\d+\/\d{4}-\d{2}\.json$/, async route => {
    const pathname = new URL(route.request().url()).pathname;
    const match = pathname.match(/\/data\/ads\/(\d+)\/(\d{4}-\d{2})\.json$/);
    const accountId = match?.[1];
    const month = match?.[2];
    const key = accountId + "/" + month;
    monthlyFileRequests.set(key, (monthlyFileRequests.get(key) || 0) + 1);
    monthlyInFlight++;
    maximumMonthlyInFlight = Math.max(maximumMonthlyInFlight, monthlyInFlight);

    try {
      const record = accountById.get(accountId);
      if (!record || !month) {
        await route.fulfill({ status: 404, json: { error: "unknown account/month" } });
        return;
      }

      const [year, monthNumber] = month.split("-").map(Number);
      const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
      const { account, index: accountIndex } = record;
      const data = [];

      for (let day = 1; day <= daysInMonth; day++) {
        const dateStart =
          year + "-" +
          String(monthNumber).padStart(2, "0") + "-" +
          String(day).padStart(2, "0");

        for (let campaignIndex = 0; campaignIndex < CAMPAIGNS_PER_ACCOUNT; campaignIndex++) {
          data.push({
            account_id: account.account_id,
            account_name: account.name,
            account_currency: account.currency,
            level: "campaign",
            campaign_id: "campaign-" + campaignIndex,
            campaign_name: "Campaign " + campaignIndex,
            date_start: dateStart,
            date_stop: dateStart,
            spend: 1000 + accountIndex + campaignIndex + day + (monthNumber - 1),
            impressions: 100,
            clicks: 1,
            action_totals: {
              messaging_conversation_started_7d: 2,
              lead: 1
            }
          });
        }
      }

      await route.fulfill({
        json: {
          account_id: account.account_id,
          month,
          updated_at: "2026-12-28T00:00:00+07:00",
          data
        }
      });
    } finally {
      monthlyInFlight--;
    }
  });

  await page.route("https://meta-ads-reach-api.quyetdao02.workers.dev/api/reach", async route => {
    const request = route.request().postDataJSON();
    reachRequests.push(request);
    await route.fulfill({ json: { success: true, reach: 1 } });
  });

  async function waitForCondition(predicate, label, timeoutMs = 120000) {
    await new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const poll = () => {
        if (predicate()) return resolve();
        if (Date.now() - startedAt > timeoutMs) {
          return reject(new Error("Timed out waiting for " + label));
        }
        setTimeout(poll, 20);
      };
      poll();
    });
  }

  try {
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() =>
      !document.querySelector("#dashboard")?.classList.contains("hidden")
    );

    // Finish the default seven-day load before measuring the 365-day selection.
    await waitForCondition(
      () => monthlyInFlight === 0 && reachRequests.length >= ACCOUNT_COUNT,
      "initial all-account load"
    );

    await page.locator("#dateFrom").evaluate(element => {
      element.value = "2026-01-01";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.locator("#dateTo").evaluate(element => {
      element.value = "2026-12-31";
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const startedAt = performance.now();
    await page.locator("#applyBtn").click();

    await page.waitForFunction(expectedValue =>
      document.querySelector("#impressionsKpi")?.textContent.trim() === expectedValue,
      expected.impressions.toLocaleString("vi-VN")
    );
    await page.waitForFunction(expectedValue =>
      document.querySelector("#clicksKpi")?.textContent.trim() === expectedValue,
      expected.clicks.toLocaleString("vi-VN")
    );
    await page.waitForFunction(expectedValue =>
      document.querySelector("#resultsKpi")?.textContent.trim() === expectedValue,
      expected.results.toLocaleString("vi-VN")
    );
    await page.waitForFunction(expectedValue =>
      document.querySelector("#leadKpi")?.textContent.trim() === expectedValue,
      expected.leads.toLocaleString("vi-VN")
    );

    await waitForCondition(
      () =>
        monthlyFileRequests.size === ACCOUNT_COUNT * MONTH_DAYS.length &&
        monthlyInFlight === 0 &&
        reachRequests.length >= ACCOUNT_COUNT * 2,
      "all 1,608 account/month requests and 365-day Reach requests"
    );
    // Requests are counted when dispatched, before fetchReach has parsed all
    // responses and updated state.reach. Wait for the aggregated KPI itself.
    await page.waitForFunction(expectedValue =>
      document.querySelector("#reachKpi")?.textContent.trim() === expectedValue,
      String(ACCOUNT_COUNT)
    );

    const elapsedMs = performance.now() - startedAt;
    assert.equal(monthlyFileRequests.size, 1608);
    const totalMonthlyRequests = [...monthlyFileRequests.values()]
      .reduce((sum, count) => sum + count, 0);
    const decemberFiles = [...monthlyFileRequests.entries()]
      .filter(([key]) => key.endsWith("/2026-12"));
    const nonDecemberFiles = [...monthlyFileRequests.entries()]
      .filter(([key]) => !key.endsWith("/2026-12"));
    // The initial seven-day dashboard load fills the 96-file LRU with the
    // current month for 96 of the 134 accounts. The subsequent 12-month load
    // evicts those entries before its December jobs reach them, so December
    // is intentionally fetched twice; every other month is fetched once.
    assert.equal(decemberFiles.length, ACCOUNT_COUNT);
    assert.ok(decemberFiles.every(([, count]) => count === 2));
    assert.ok(nonDecemberFiles.every(([, count]) => count === 1));
    assert.equal(totalMonthlyRequests, 1608 + ACCOUNT_COUNT);
    assert.ok(
      maximumMonthlyInFlight <= 8,
      "monthly fetch concurrency must stay within the configured eight workers"
    );
    assert.equal(
      await page.locator("#reachKpi").textContent(),
      String(ACCOUNT_COUNT),
      "all 134 account-level Reach values must be included"
    );

    const spendKpis = await page.locator("#spendKpis").innerText();
    assert.equal(
      await page.locator("#spendKpis .currency-line").count(),
      3,
      "VND, USD and EUR totals must remain separate"
    );
    for (const currency of CURRENCIES) {
      assert.ok(spendKpis.includes(currency), "missing " + currency + " spend line");
      assert.ok(
        spendKpis.includes(expected.spend[currency].toLocaleString("vi-VN")),
        "incorrect " + currency + " spend total"
      );
    }

    const mobileLayout = await page.evaluate(() => ({
      viewportWidth: document.documentElement.clientWidth,
      documentWidth: document.documentElement.scrollWidth,
      sidebarPosition: getComputedStyle(document.querySelector(".sidebar")).position,
      sidebarBottom: document.querySelector(".sidebar").getBoundingClientRect().bottom
    }));
    assert.ok(
      mobileLayout.documentWidth <= mobileLayout.viewportWidth,
      "all-account 365-day mobile Dashboard must not overflow horizontally: " + JSON.stringify(mobileLayout)
    );
    assert.equal(mobileLayout.viewportWidth, 390);
    assert.equal(mobileLayout.sidebarPosition, "fixed");
    assert.ok(
      mobileLayout.sidebarBottom >= 843,
      "mobile navigation must remain pinned to the 390 × 844 viewport: " + JSON.stringify(mobileLayout)
    );

    assert.deepEqual(pageErrors, []);
    console.log(
      "[all-account-365d-mobile-perf] " +
      "accounts=" + ACCOUNT_COUNT +
      " monthly_files=" + monthlyFileRequests.size +
      " source_rows=" + expectedRows +
      " elapsed_ms=" + elapsedMs.toFixed(1) +
      " max_monthly_in_flight=" + maximumMonthlyInFlight +
      " viewport=390x844"
    );
    assert.ok(
      elapsedMs < 120000,
      "all-account 365-day mobile Dashboard load exceeded 120 seconds: " + elapsedMs.toFixed(1) + " ms"
    );
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});


test("monthly JSON uses the browser HTTP cache and forced refresh replaces it", async () => {
  const todayParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  const todayValues = Object.fromEntries(
    todayParts.map(part => [part.type, part.value])
  );
  const today = todayValues.year + "-" + todayValues.month + "-" + todayValues.day;
  const month = today.slice(0, 7);
  const requests = { accounts: 0, monthly: 0 };
  const server = createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url, "http://127.0.0.1").pathname;
      if (pathname === "/docs/data/accounts.json") {
        requests.accounts++;
        response.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "public, max-age=600",
          "ETag": '"accounts-cache-fixture"'
        });
        response.end(JSON.stringify({
          accounts: [{
            account_id: "987654",
            id: "987654",
            name: "HTTP cache fixture",
            currency: "VND",
            status: "active"
          }]
        }));
        return;
      }

      if (pathname === "/docs/data/ads/987654/" + month + ".json") {
        requests.monthly++;
        const version = requests.monthly;
        const row = {
          account_id: "987654",
          account_name: "HTTP cache fixture",
          account_currency: "VND",
          level: "campaign",
          campaign_id: "cache-campaign",
          campaign_name: "Cache fixture campaign",
          date_start: today,
          date_stop: today,
          spend: version * 100,
          impressions: version * 100,
          clicks: version * 10,
          raw_insights: { actions: [] }
        };
        response.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "public, max-age=600",
          "ETag": '"monthly-cache-fixture-' + version + '"'
        });
        response.end(JSON.stringify({
          account_id: "987654",
          month,
          updated_at: "2026-12-27T00:00:00+00:00",
          data: [row]
        }));
        return;
      }

      const relativePath = pathname.replace(/^\/+/, "");
      const absolutePath = path.resolve(ROOT, relativePath);
      if (
        absolutePath !== ROOT &&
        !absolutePath.startsWith(ROOT + path.sep)
      ) {
        response.writeHead(403).end("Forbidden");
        return;
      }

      let body = await readFile(absolutePath);
      const contentType = MIME_TYPES[path.extname(absolutePath)] ||
        "application/octet-stream";
      if (pathname === "/docs/index.html") {
        body = Buffer.from(body.toString("utf8").replace(
          '<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.8/dist/chart.umd.min.js"></script>',
          ""
        ));
      }
      response.writeHead(200, { "Content-Type": contentType });
      response.end(body);
    } catch {
      response.writeHead(404).end("Not found");
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  const url = "http://127.0.0.1:" + address.port + "/docs/index.html";
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const pageErrors = [];

  page.on("pageerror", error => pageErrors.push(error.message));
  await page.addInitScript(() => {
    window.__dataFetchCacheModes = [];
    window.Chart = class {
      constructor() {}
      destroy() {}
    };
    const nativeFetch = window.fetch.bind(window);
    window.fetch = (input, init = {}) => {
      const requestUrl = input && typeof input.url === "string"
        ? input.url
        : String(input);
      if (
        requestUrl.includes("/docs/data/accounts.json") ||
        requestUrl.includes("/docs/data/ads/")
      ) {
        window.__dataFetchCacheModes.push({
          url: requestUrl,
          cache: init.cache || "default"
        });
      }
      if (requestUrl.includes("/api/reach")) {
        return Promise.resolve(new Response(
          JSON.stringify({ success: true, reach: 123 }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        ));
      }
      return nativeFetch(input, init);
    };
  });

  try {
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() =>
      !document.querySelector("#dashboard")?.classList.contains("hidden") &&
      document.querySelector("#impressionsKpi")?.textContent.trim() === "100"
    );
    await page.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    assert.equal(requests.accounts, 1, "the first accounts request should reach the server");
    assert.equal(requests.monthly, 1, "the first monthly request should reach the server");
    const initialModes = await page.evaluate(() => window.__dataFetchCacheModes.slice());
    assert.ok(initialModes.length >= 2);
    assert.ok(
      initialModes.every(item => item.cache === "default"),
      "normal accounts/monthly requests should use the browser's default HTTP cache policy"
    );

    // A same-origin reload within the 10-minute freshness window should reuse
    // the cached JSON response rather than downloading it again.
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() =>
      document.querySelector("#impressionsKpi")?.textContent.trim() === "100"
    );
    await page.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    assert.equal(requests.accounts, 1, "a warm page reload should reuse cached accounts.json");
    assert.equal(requests.monthly, 1, "a warm page reload should reuse the cached monthly JSON");

    // The Refresh button must bypass a still-fresh cached monthly response,
    // fetch a new version, and make that response the next cached version.
    await page.locator("#refreshBtn").click();
    await page.waitForFunction(() =>
      document.querySelector("#impressionsKpi")?.textContent.trim() === "200"
    );
    await page.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    assert.equal(requests.monthly, 2, "forced refresh must request the latest monthly JSON");
    const modesAfterRefresh = await page.evaluate(() => window.__dataFetchCacheModes.slice());
    assert.ok(
      modesAfterRefresh.some(item => item.cache === "reload"),
      "manual Refresh must use the reload cache mode"
    );

    // The forced response should replace the previous HTTP-cache entry.
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() =>
      document.querySelector("#impressionsKpi")?.textContent.trim() === "200"
    );
    await page.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    assert.equal(requests.monthly, 2, "the refreshed monthly JSON should be reused on the next reload");
    assert.deepEqual(pageErrors, []);
    console.log(
      "[monthly-http-cache] initial_month_downloads=1 warm_reload_downloads=0 " +
      "forced_refresh_downloads=1 post_refresh_reload_downloads=0"
    );
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});


test("compare browser JSON response parsing strategies on a large monthly payload", async () => {
  const rowCount = 10005;
  const rows = Array.from({ length: rowCount }, (_, index) => ({
    account_id: "123456789",
    account_name: "JSON parse benchmark",
    account_currency: "VND",
    level: "campaign",
    campaign_id: "campaign_" + (index % 10001),
    campaign_name: "Campaign " + (index % 10001),
    adset_id: "adset_" + (index % 25000),
    adset_name: "Ad Set " + (index % 25000),
    ad_id: "ad_" + index,
    ad_name: "Ad " + index,
    date_start: "2026-12-" + String(1 + (index % 27)).padStart(2, "0"),
    date_stop: "2026-12-27",
    spend: (index % 1000) / 3,
    impressions: 1000 + index,
    clicks: index % 50,
    reach: 500 + index,
    frequency: 1.7,
    cpc: 2.2,
    ctr: 1.8,
    raw_insights: {
      actions: [
        { action_type: "lead", value: String(index % 6) },
        { action_type: "link_click", value: String(index % 60) }
      ],
      video_p25_watched_actions: [{ value: String(index % 100) }]
    },
    action_totals: { lead: index % 6, link_click: index % 60 },
    custom_data: "x".repeat(40)
  }));
  const payload = JSON.stringify({
    account_id: "123456789",
    month: "2026-12",
    updated_at: "2026-12-27T00:00:00Z",
    data: rows
  });
  const payloadBytes = Buffer.byteLength(payload);
  const server = createServer((request, response) => {
    const pathname = new URL(request.url, "http://127.0.0.1").pathname;
    if (pathname === "/parse-bench") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end("<!doctype html><html><body>parse benchmark</body></html>");
      return;
    }
    if (pathname === "/parse-bench.json") {
      response.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(payloadBytes),
        "Cache-Control": "no-store"
      });
      response.end(payload);
      return;
    }
    response.writeHead(404).end("Not found");
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  try {
    await page.goto(
      "http://127.0.0.1:" + address.port + "/parse-bench",
      { waitUntil: "domcontentloaded" }
    );
    const result = await page.evaluate(async rowCount => {
      const sourceResponse = await fetch("/parse-bench.json", { cache: "no-store" });
      if (!sourceResponse.ok) throw new Error("Unable to fetch parse benchmark payload");
      const sourceBytes = await sourceResponse.arrayBuffer();
      const strategies = [
        {
          name: "response.json",
          parse: response => response.json()
        },
        {
          name: "response.text+JSON.parse",
          parse: async response => JSON.parse(await response.text())
        },
        {
          name: "arrayBuffer+TextDecoder+JSON.parse",
          parse: async response => JSON.parse(
            new TextDecoder().decode(await response.arrayBuffer())
          )
        }
      ];
      const samples = Object.fromEntries(strategies.map(item => [item.name, []]));
      const checks = Object.create(null);

      // One warm-up followed by five measured iterations. Rotate execution
      // order to reduce systematic first/last strategy bias.
      for (let iteration = 0; iteration < 6; iteration++) {
        const offset = iteration % strategies.length;
        const ordered = strategies.slice(offset).concat(strategies.slice(0, offset));
        for (const strategy of ordered) {
          const response = new Response(sourceBytes.slice(0), {
            headers: { "Content-Type": "application/json" }
          });
          const startedAt = performance.now();
          const parsed = await strategy.parse(response);
          const elapsed = performance.now() - startedAt;
          if (
            !parsed ||
            !Array.isArray(parsed.data) ||
            parsed.data.length !== rowCount ||
            parsed.data[0].ad_id !== "ad_0" ||
            parsed.data[rowCount - 1].ad_id !== "ad_" + (rowCount - 1)
          ) {
            throw new Error(strategy.name + " produced an invalid parsed payload");
          }
          checks[strategy.name] = parsed.data.length;
          if (iteration > 0) samples[strategy.name].push(elapsed);
        }
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      return { byteLength: sourceBytes.byteLength, samples, checks };
    }, rowCount);

    const medians = {};
    for (const [name, values] of Object.entries(result.samples)) {
      assert.equal(values.length, 5, name + " should have five measured samples");
      const sorted = [...values].sort((a, b) => a - b);
      medians[name] = Number(sorted[2].toFixed(2));
      assert.equal(result.checks[name], rowCount);
    }
    console.log(
      "[json-parse-strategy] rows=" + rowCount +
      " bytes=" + result.byteLength +
      " median_ms=" + JSON.stringify(medians) +
      " samples_ms=" + JSON.stringify(result.samples)
    );
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});


test("partial month loads visit only selected sorted-day spans and safely fall back for unsorted data", async () => {
  const todayParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  const todayValues = Object.fromEntries(
    todayParts.map(part => [part.type, part.value])
  );
  const today = todayValues.year + "-" + todayValues.month + "-" + todayValues.day;
  const month = today.slice(0, 7);
  const todayDay = Number(today.slice(8, 10));
  const rowCount = 10005;
  const rows = [];
  const perDay = Math.floor(rowCount / todayDay);
  const extraRows = rowCount % todayDay;
  let rowIndex = 0;
  let selectedRows = 0;
  const firstSelectedDay = Math.max(1, todayDay - 6);

  for (let day = 1; day <= todayDay; day++) {
    const count = perDay + (day <= extraRows ? 1 : 0);
    if (day >= firstSelectedDay) selectedRows += count;
    for (let offset = 0; offset < count; offset++) {
      rows.push({
        account_id: "987654",
        account_name: "Day range fixture",
        account_currency: "VND",
        level: "campaign",
        campaign_id: "day-range-campaign-" + rowIndex,
        campaign_name: "Day range campaign " + rowIndex,
        date_start: month + "-" + String(day).padStart(2, "0"),
        date_stop: month + "-" + String(day).padStart(2, "0"),
        spend: 1,
        impressions: 1,
        clicks: 1,
        raw_insights: { actions: [] }
      });
      rowIndex++;
    }
  }
  assert.equal(rows.length, rowCount);
  const payloadBase = {
    account_id: "987654",
    month,
    updated_at: "2026-12-27T00:00:00+00:00"
  };
  let monthlyBody = JSON.stringify({ ...payloadBase, data: rows });
  const server = createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url, "http://127.0.0.1").pathname;
      if (pathname === "/docs/data/accounts.json") {
        response.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store"
        });
        response.end(JSON.stringify({
          accounts: [{
            account_id: "987654",
            id: "987654",
            name: "Day range fixture",
            currency: "VND",
            status: "active"
          }]
        }));
        return;
      }
      if (pathname === "/docs/data/ads/987654/" + month + ".json") {
        response.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store"
        });
        response.end(monthlyBody);
        return;
      }

      const relativePath = pathname.replace(/^\/+/, "");
      const absolutePath = path.resolve(ROOT, relativePath);
      if (
        absolutePath !== ROOT &&
        !absolutePath.startsWith(ROOT + path.sep)
      ) {
        response.writeHead(403).end("Forbidden");
        return;
      }
      let body = await readFile(absolutePath);
      const contentType = MIME_TYPES[path.extname(absolutePath)] ||
        "application/octet-stream";
      if (pathname === "/docs/index.html") {
        body = Buffer.from(body.toString("utf8").replace(
          '<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.8/dist/chart.umd.min.js"></script>',
          ""
        ));
      }
      response.writeHead(200, { "Content-Type": contentType });
      response.end(body);
    } catch {
      response.writeHead(404).end("Not found");
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.addInitScript(() => {
    window.__monthJsonArrayReads = 0;
    const nativeJson = Response.prototype.json;
    Response.prototype.json = function (...args) {
      return nativeJson.apply(this, args).then(payload => {
        if (Array.isArray(payload?.data)) {
          payload.data = new Proxy(payload.data, {
            get(target, property, receiver) {
              if (
                typeof property === "string" &&
                /^(0|[1-9]\d*)$/.test(property)
              ) {
                window.__monthJsonArrayReads++;
              }
              return Reflect.get(target, property, receiver);
            }
          });
        }
        return payload;
      });
    };

    window.Chart = class {
      constructor() {}
      destroy() {}
    };
    const nativeFetch = window.fetch.bind(window);
    window.fetch = (input, init = {}) => {
      const requestUrl = input && typeof input.url === "string"
        ? input.url
        : String(input);
      if (requestUrl.includes("/api/reach")) {
        return Promise.resolve(new Response(
          JSON.stringify({ success: true, reach: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        ));
      }
      return nativeFetch(input, init);
    };
  });

  try {
    const url = "http://127.0.0.1:" + address.port + "/docs/index.html";
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(expected => {
      const value = document.querySelector("#impressionsKpi")?.textContent.trim();
      return value === new Intl.NumberFormat("vi-VN", {
        maximumFractionDigits: 0
      }).format(expected);
    }, selectedRows);
    await page.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );

    const indexedReads = await page.evaluate(() => window.__monthJsonArrayReads);
    assert.ok(
      indexedReads <= rowCount + selectedRows + 100,
      "sorted partial-month load should scan the month once for compaction and only selected-day rows afterward"
    );

    // Reverse the same rows. The cache index must reject this non-monotonic
    // file and use the original full-scan path without changing KPI results.
    monthlyBody = JSON.stringify({
      ...payloadBase,
      data: [...rows].reverse()
    });
    await page.evaluate(() => { window.__monthJsonArrayReads = 0; });
    await page.locator("#refreshBtn").click();
    await page.waitForFunction(expected => {
      const value = document.querySelector("#impressionsKpi")?.textContent.trim();
      return value === new Intl.NumberFormat("vi-VN", {
        maximumFractionDigits: 0
      }).format(expected);
    }, selectedRows);
    await page.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );

    const fallbackReads = await page.evaluate(() => window.__monthJsonArrayReads);
    assert.ok(
      fallbackReads >= rowCount * 2,
      "unsorted monthly data must fall back to the existing full scan"
    );
    assert.deepEqual(pageErrors, []);
    console.log(
      "[month-day-range-index] rows=" + rowCount +
      " selected_days=" + (todayDay - firstSelectedDay + 1) +
      " selected_rows=" + selectedRows +
      " sorted_array_reads=" + indexedReads +
      " unsorted_fallback_reads=" + fallbackReads
    );
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});


test("Ads Manager child index scans only the selected date span and rebuilds when the range changes", async () => {
  const todayParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  const todayValues = Object.fromEntries(
    todayParts.map(part => [part.type, part.value])
  );
  const today = todayValues.year + "-" + todayValues.month + "-" + todayValues.day;
  const month = today.slice(0, 7);
  const todayDay = Number(today.slice(8, 10));
  const daysInMonth = new Date(Date.UTC(
    Number(today.slice(0, 4)),
    Number(today.slice(5, 7)),
    0
  )).getUTCDate();

  const accountId = "876543";
  const campaignCount = 3000;
  const adsetsPerCampaign = 3;
  const adsPerAdset = 3;
  const rows = [];

  function campaignId(index) {
    return "cmp-" + String(index).padStart(5, "0");
  }

  function addRow(level, campaignIndex, dateStart, adsetIndex = -1, adIndex = -1) {
    const campaign = campaignId(campaignIndex);
    const row = {
      account_id: accountId,
      account_name: "Hierarchy range fixture",
      account_currency: "VND",
      level,
      campaign_id: campaign,
      campaign_name: "Campaign " + campaign,
      date_start: dateStart,
      date_stop: dateStart,
      spend: level === "campaign"
        ? 10000 + campaignIndex
        : level === "adset" ? 100 + adsetIndex : 10 + adIndex,
      impressions: 100,
      clicks: 5,
      raw_insights: { actions: [] }
    };
    if (adsetIndex >= 0) {
      row.adset_id = "set-" + campaign + "-" + adsetIndex;
      row.adset_name = "Ad Set " + adsetIndex + " · " + campaign;
    }
    if (adIndex >= 0) {
      row.ad_id = "ad-" + campaign + "-" + adsetIndex + "-" + adIndex;
      row.ad_name = "Ad " + adIndex + " · " + campaign;
    }
    rows.push(row);
  }

  // Match backend ordering: date, then level, then object ID. Each campaign's
  // hierarchy is assigned to one calendar date to keep the 30-day file dense.
  for (let day = 1; day <= daysInMonth; day++) {
    const dateStart = month + "-" + String(day).padStart(2, "0");
    const campaignsForDay = [];
    for (let index = 0; index < campaignCount; index++) {
      if ((index % daysInMonth) + 1 === day) campaignsForDay.push(index);
    }
    for (const index of campaignsForDay) {
      addRow("campaign", index, dateStart);
    }
    for (const index of campaignsForDay) {
      for (let adset = 0; adset < adsetsPerCampaign; adset++) {
        addRow("adset", index, dateStart, adset);
      }
    }
    for (const index of campaignsForDay) {
      for (let adset = 0; adset < adsetsPerCampaign; adset++) {
        for (let ad = 0; ad < adsPerAdset; ad++) {
          addRow("ad", index, dateStart, adset, ad);
        }
      }
    }
  }

  const targetDay = Math.max(1, todayDay - 2);
  const targetCampaignIndex = targetDay - 1;
  const targetCampaignId = campaignId(targetCampaignIndex);
  const secondCampaignId = campaignId(targetCampaignIndex + daysInMonth);
  const targetStart = month + "-" + String(Math.max(1, todayDay - 6)).padStart(2, "0");
  const targetEnd = today;
  assert.ok(targetDay >= Number(targetStart.slice(8, 10)));
  assert.ok(targetDay <= todayDay);
  assert.equal(rows.length, campaignCount * (
    1 + adsetsPerCampaign + adsetsPerCampaign * adsPerAdset
  ));

  const server = createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url, "http://127.0.0.1").pathname;
      if (pathname === "/docs/data/accounts.json") {
        response.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store"
        });
        response.end(JSON.stringify({
          accounts: [{
            account_id: accountId,
            id: accountId,
            name: "Hierarchy range fixture",
            currency: "VND",
            status: "active"
          }]
        }));
        return;
      }
      if (pathname === "/docs/data/ads/" + accountId + "/" + month + ".json") {
        response.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store"
        });
        response.end(JSON.stringify({
          account_id: accountId,
          month,
          updated_at: "2026-12-27T00:00:00+00:00",
          data: rows
        }));
        return;
      }

      const relativePath = pathname.replace(/^\/+/, "");
      const absolutePath = path.resolve(ROOT, relativePath);
      if (
        absolutePath !== ROOT &&
        !absolutePath.startsWith(ROOT + path.sep)
      ) {
        response.writeHead(403).end("Forbidden");
        return;
      }
      let body = await readFile(absolutePath);
      const contentType = MIME_TYPES[path.extname(absolutePath)] ||
        "application/octet-stream";
      if (pathname === "/docs/index.html") {
        body = Buffer.from(body.toString("utf8").replace(
          '<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.8/dist/chart.umd.min.js"></script>',
          ""
        ));
      }
      response.writeHead(200, { "Content-Type": contentType });
      response.end(body);
    } catch {
      response.writeHead(404).end("Not found");
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));

  await page.addInitScript(() => {
    window.__managerArrayReads = 0;
    const nativeJson = Response.prototype.json;
    Response.prototype.json = function (...args) {
      return nativeJson.apply(this, args).then(payload => {
        if (Array.isArray(payload?.data)) {
          payload.data = new Proxy(payload.data, {
            get(target, property, receiver) {
              if (
                typeof property === "string" &&
                /^(0|[1-9]\d*)$/.test(property)
              ) {
                window.__managerArrayReads++;
              }
              return Reflect.get(target, property, receiver);
            }
          });
        }
        return payload;
      });
    };
    window.Chart = class {
      constructor() {}
      destroy() {}
    };
    const nativeFetch = window.fetch.bind(window);
    window.fetch = (input, init = {}) => {
      const requestUrl = input && typeof input.url === "string"
        ? input.url
        : String(input);
      if (requestUrl.includes("/api/reach")) {
        return Promise.resolve(new Response(
          JSON.stringify({ success: true, reach: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        ));
      }
      return nativeFetch(input, init);
    };
  });

  try {
    const url = "http://127.0.0.1:" + address.port + "/docs/index.html";
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() =>
      document.querySelector("#loading")?.classList.contains("hidden")
    );

    await page.locator("#managerNav").click();
    await page.waitForSelector('#dataTable button[data-action="open-campaign"]');
    await page.locator("#tableSearch").fill(targetCampaignId);
    const targetButton = page.locator(
      '#dataTable button[data-action="open-campaign"][data-id="' + targetCampaignId + '"]'
    );
    await targetButton.waitFor({ state: "visible" });

    await page.evaluate(() => { window.__managerArrayReads = 0; });
    await targetButton.click();
    await page.waitForFunction(() =>
      document.querySelectorAll('#dataTable button[data-action="open-adset"]').length === 3 &&
      document.querySelector("#loading")?.classList.contains("hidden")
    );

    const firstRangeReads = await page.evaluate(() => window.__managerArrayReads);
    assert.ok(
      firstRangeReads < rows.length * 0.5,
      "the selected Campaign child index should scan only the 7-day date spans, not the complete month"
    );

    // Open a second Campaign in the same monthly payload, then revisit the
    // first one. Its cached child index should be reused rather than rebuilt.
    await page.locator('#hierarchyBreadcrumb button[data-level="campaign"]').click();
    await page.locator("#tableSearch").fill(secondCampaignId);
    const secondButton = page.locator(
      '#dataTable button[data-action="open-campaign"][data-id="' + secondCampaignId + '"]'
    );
    await secondButton.waitFor({ state: "visible" });
    await page.evaluate(() => { window.__managerArrayReads = 0; });
    await secondButton.click();
    await page.waitForFunction(() =>
      document.querySelectorAll('#dataTable button[data-action="open-adset"]').length === 3 &&
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    const secondCampaignReads = await page.evaluate(() => window.__managerArrayReads);
    assert.ok(
      secondCampaignReads < rows.length * 0.5,
      "the second Campaign should also use the selected day spans"
    );

    await page.locator('#hierarchyBreadcrumb button[data-level="campaign"]').click();
    await page.locator("#tableSearch").fill(targetCampaignId);
    const revisitButton = page.locator(
      '#dataTable button[data-action="open-campaign"][data-id="' + targetCampaignId + '"]'
    );
    await revisitButton.waitFor({ state: "visible" });
    await page.evaluate(() => { window.__managerArrayReads = 0; });
    await revisitButton.click();
    await page.waitForFunction(() =>
      document.querySelectorAll('#dataTable button[data-action="open-adset"]').length === 3 &&
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    const revisitReads = await page.evaluate(() => window.__managerArrayReads);
    assert.ok(
      revisitReads < firstRangeReads * 0.25,
      "revisiting the first Campaign should reuse its cached child index"
    );

    // Keep the same Campaign but narrow the Manager date selection to 3 days.
    // The per-month child index must be rebuilt for the new date-span key.
    const narrowedStart = month + "-" + String(Math.max(1, todayDay - 2)).padStart(2, "0");
    await page.evaluate(value => {
      // dateFrom is a compatibility-hidden input; the visible control is the
      // custom calendar. Set the underlying value as a user selection would.
      document.querySelector("#dateFrom").value = value;
      window.__managerArrayReads = 0;
    }, narrowedStart);
    await page.locator("#applyBtn").click();
    await page.waitForFunction(() =>
      document.querySelectorAll('#dataTable button[data-action="open-adset"]').length === 3 &&
      document.querySelector("#loading")?.classList.contains("hidden")
    );

    const narrowedRangeReads = await page.evaluate(() => window.__managerArrayReads);
    assert.ok(
      narrowedRangeReads < firstRangeReads,
      "narrowing the date range should rebuild the child index against fewer day spans"
    );
    assert.ok(
      narrowedRangeReads < rows.length * 0.25,
      "a 3-day selected hierarchy index should avoid most of the monthly rows"
    );

    // Widen back to the earlier seven-day selection. Both date-range variants
    // are distinct LRU entries, so the original Campaign index should be warm.
    await page.evaluate(value => {
      document.querySelector("#dateFrom").value = value;
      window.__managerArrayReads = 0;
    }, targetStart);
    await page.locator("#applyBtn").click();
    await page.waitForFunction(() =>
      document.querySelectorAll('#dataTable button[data-action="open-adset"]').length === 3 &&
      document.querySelector("#loading")?.classList.contains("hidden")
    );
    const restoredRangeReads = await page.evaluate(() => window.__managerArrayReads);
    assert.ok(
      restoredRangeReads < firstRangeReads * 0.25,
      "restoring the earlier date range should reuse its matching Campaign index"
    );

    assert.deepEqual(pageErrors, []);
    console.log(
      "[manager-child-date-index] rows=" + rows.length +
      " first_range_days=7 first_range_reads=" + firstRangeReads +
      " second_campaign_reads=" + secondCampaignReads +
      " revisit_cached_reads=" + revisitReads +
      " narrowed_range_days=3 narrowed_range_reads=" + narrowedRangeReads +
      " restored_range_reads=" + restoredRangeReads
    );
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});
