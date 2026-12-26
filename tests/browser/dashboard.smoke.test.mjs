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
  let holdMonthlyResponses = false;
  let heldMonthlyResponses = 0;
  let staleBatchMonthlyRequests = 0;
  const releaseHeldMonthlyResponses = [];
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
    if (month.startsWith("2027-")) staleBatchMonthlyRequests++;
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
          media: []
        }
      }
    });
  });

  try {
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() =>
      !document.querySelector("#dashboard")?.classList.contains("hidden")
    );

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
    await page.locator("#applyBtn").click();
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

    // Supersede a 24-file range while its first 8 requests are in flight.
    // Releasing those requests must not cause stale workers to pull the
    // remaining 16 queued account/month files.
    monthlyFixtureMode = "small";
    holdMonthlyResponses = true;
    heldMonthlyResponses = 0;
    staleBatchMonthlyRequests = 0;
    releaseHeldMonthlyResponses.length = 0;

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

    await new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const poll = () => {
        if (heldMonthlyResponses >= 8) return resolve();
        if (Date.now() - startedAt > 5000) {
          return reject(new Error(
            `Expected 8 in-flight monthly requests, got ${heldMonthlyResponses}`
          ));
        }
        setTimeout(poll, 10);
      };
      poll();
    });
    assert.equal(heldMonthlyResponses, 8);
    assert.equal(staleBatchMonthlyRequests, 8);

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

    // Refresh while the superseded 2027 responses are still in flight.
    // Refresh clears the cache and requests a fresh copy of the current 2029
    // selection. When the old 2027 payloads later resolve, they must not add
    // their row counts to the new cache's 100,000-row budget.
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

    releaseHeldMonthlyResponses.splice(0).forEach(resolve => resolve());
    await page.waitForLoadState("networkidle");
    assert.equal(
      staleBatchMonthlyRequests,
      8,
      "stale workers must not start queued account/month requests after the newer load wins"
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

    await page.locator("#nextPage").click();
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
    await page.locator(
      "#dataTable [data-action='open-campaign']"
    ).filter({ hasText: "Campaign Alpha" }).click();

    await page.waitForSelector("#dataTable [data-action='open-adset']");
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

    await alphaAdsetButton.click();
    await page.waitForSelector("#dataTable [data-action='open-ad']");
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
    await page.locator("#hierarchyBreadcrumb [data-level='adset']").click();
    await page.waitForSelector("#dataTable [data-action='open-adset']");
    assert.equal(
      await page.locator("#dataTable [data-action='open-adset']").count(),
      2,
      "returning from Ad to Ad Set must restore both child ad sets"
    );
    await page.locator("#hierarchyBreadcrumb [data-level='campaign']").click();
    await page.waitForSelector("#dataTable [data-action='open-campaign']");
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

    await page.locator("#dataTable [data-action='open-ad']").click();
    await page.waitForSelector("#adCreativeModal:not(.hidden)");
    await page.waitForSelector("#creativeModalBody .creative-copy");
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
    await page.locator(".creative-close").click();
    await page.waitForFunction(() =>
      document.querySelector("#adCreativeModal")?.classList.contains("hidden")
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
    await page.locator("[data-close-column-editor]").first().click();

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
