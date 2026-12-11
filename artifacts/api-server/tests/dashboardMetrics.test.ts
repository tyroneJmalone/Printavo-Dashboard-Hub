import assert from "node:assert/strict";
import { test } from "node:test";
import { periodBounds, periodRanges, DASHBOARD_SQL, DASHBOARD_CTES, getDashboardMetrics } from "../src/lib/hub/dashboardMetrics";
import { dashboardDetailsSql, PERFORMANCE_METRICS } from "../src/lib/hub/dashboardDetails";
import { REPORT_DATE_PRESETS, reportDateRange } from "../../hub/src/lib/report-date-presets";
import { easternCalendarRange } from "../src/lib/hub/reportCalendar";

test("Eastern calendar starts are Monday, quarter and year; DST does not shift dates", () => {
  assert.deepEqual(periodBounds("2026-01-01"), {
    today: "2026-01-01", wtd: "2025-12-29", lw: "2025-12-22", mtd: "2026-01-01",
    qtd: "2026-01-01", ytd: "2026-01-01",
    yesterday: "2025-12-31", lm: "2025-12-01", lq: "2025-10-01", ly: "2025-01-01",
  });
  assert.deepEqual(periodBounds("2026-04-01"), {
    today: "2026-04-01", wtd: "2026-03-30", lw: "2026-03-23", mtd: "2026-04-01",
    qtd: "2026-04-01", ytd: "2026-01-01",
    yesterday: "2026-03-31", lm: "2026-03-01", lq: "2026-01-01", ly: "2025-01-01",
  });
  assert.equal(periodBounds("2026-03-08").wtd, "2026-03-02");
  assert.equal(periodBounds("2026-11-01").wtd, "2026-10-26");
  assert.throws(() => periodBounds("2026-02-30"));
  assert.deepEqual(periodRanges("2026-01-01").lw, { start: "2025-12-22", end: "2025-12-28" });
  assert.deepEqual(periodRanges("2026-03-09").lw, { start: "2026-03-02", end: "2026-03-08" });
  assert.deepEqual(periodRanges("2026-11-02").lw, { start: "2026-10-26", end: "2026-11-01" });
  for (const day of ["2026-01-01", "2026-03-09", "2026-11-02", "2024-03-01", "2026-10-07"]) {
    for (const [preset] of REPORT_DATE_PRESETS) {
      assert.deepEqual(periodRanges(day)[preset], reportDateRange(preset, new Date(`${day}T12:00:00Z`)));
    }
  }
  assert.deepEqual(reportDateRange("lm", new Date("2024-03-01T12:00:00Z")), { start: "2024-02-01", end: "2024-02-29" });
});

test("SQL retains separate populations, complete-detail quantity, status history and shell filters", () => {
  assert.match(DASHBOARD_SQL, /bool_or\(order_type = 'invoice' AND created_day < DATE '2026-01-01'\) AS is_repeat/);
  assert.match(DASHBOARD_SQL, /GROUP BY r\.key, o\.customer_id, h\.is_repeat/);
  assert.match(DASHBOARD_SQL, /coalesce\(o\.status_name, ''\) !~\* '\(archive\|duplicat\|reference\)'/);
  assert.match(DASHBOARD_SQL, /DISTINCT ON \(customer_id, visual_id\)/);
  assert.match(DASHBOARD_SQL, /detail_sync_state = 'complete'/);
  assert.match(DASHBOARD_SQL, /e\.event_type = 'status_change'/);
  assert.match(DASHBOARD_SQL, /NOT IN \('won', 'done'\)/);
  assert.match(DASHBOARD_SQL, /p\.order_type = 'quote'/);
  assert.match(DASHBOARD_SQL, /transaction_date BETWEEN/);
  assert.match(DASHBOARD_SQL, /FILTER \(WHERE o\.order_type = 'invoice'\)/);
  assert.match(DASHBOARD_SQL, /WHEN quotes = 0 THEN NULL/);
});

test("Eastern timestamp report boundaries include DST days correctly", () => {
  const spring = easternCalendarRange("2026-03-08", "2026-03-08");
  assert.equal(spring.start.toISOString(), "2026-03-08T05:00:00.000Z");
  assert.equal(spring.end.toISOString(), "2026-03-09T04:00:00.000Z");
  const fall = easternCalendarRange("2026-11-01", "2026-11-01");
  assert.equal(fall.end.valueOf() - fall.start.valueOf(), 25 * 3600000);
  assert.throws(() => easternCalendarRange("2026-02-30", "2026-03-01"));
  assert.throws(() => easternCalendarRange("2026-03-02", "2026-03-01"));
});

test("read-only dev smoke: helper aggregate shape, counts and elapsed time", {
  skip: process.env.DASHBOARD_READONLY_SMOKE !== "1" ? "opt in with DASHBOARD_READONLY_SMOKE=1" : false,
}, async () => {
  const started = performance.now();
  const result = await getDashboardMetrics();
  const elapsedMs = Math.round(performance.now() - started);
  assert.equal(result.timeZone, "America/New_York");
  assert.ok(result.periods.today.totalOrders >= 0);
  assert.ok(result.recent.quotesCreated.total >= result.recent.quotesCreated.items.length);
  assert.ok(result.recent.dealsWon.total >= result.recent.dealsWon.items.length);
  console.log(JSON.stringify({
    elapsedMs, asOf: result.asOf, todayOrders: result.periods.today.totalOrders,
    ytdOrders: result.periods.ytd.totalOrders,
    recentQuotes: result.recent.quotesCreated.total,
    recentWon: result.recent.dealsWon.total,
    quoteCoverage: result.coverage.quotesCreated,
  }));
});

// Only run with an explicit opt-in: all fixture tables are TEMP and every
// statement executes in one transaction on one connection, then ROLLBACK.
test("isolated PostgreSQL fixture: repeat events, conversions, method overlap, won transitions", {
  skip: process.env.DASHBOARD_PG_FIXTURE !== "1" ? "opt in with DASHBOARD_PG_FIXTURE=1" : false,
}, async () => {
  const { pool } = await import("@workspace/db");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const table of ["pv_orders", "pv_customers", "pv_line_items", "pv_imprints", "pv_payments", "change_events"]) {
      await client.query(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING DEFAULTS) ON COMMIT DROP`);
    }
    // LIKE INCLUDING DEFAULTS otherwise inherits the public event sequence;
    // nextval is not rolled back, even though every fixture row is temporary.
    await client.query("CREATE TEMP SEQUENCE dashboard_fixture_event_id");
    await client.query("ALTER TABLE pg_temp.change_events ALTER COLUMN id SET DEFAULT nextval('pg_temp.dashboard_fixture_event_id')");
    const today = (await client.query(
      "SELECT (now() AT TIME ZONE 'America/New_York')::date::text AS today",
    )).rows[0].today as string;
    const instant = `${today} 12:00:00 America/New_York`;
    const insertOrder = async (id: string, visual: number, customer: string, type: string,
      status = "Quote", total = 100, nickname = "Normal") => {
      await client.query(`INSERT INTO pv_orders
        (printavo_id, visual_id, customer_id, order_type, status_name, nickname,
         total, printavo_created_at, detail_sync_state, data, content_hash)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8::timestamptz,'complete','{}','fixture')`,
      [id, visual, customer, type, status, nickname, total, instant]);
    };
    await insertOrder("q1", 101, "returning", "quote");
    await insertOrder("i1", 101, "returning", "invoice"); // converted identity, not a second repeat
    await insertOrder("q2", 102, "returning", "quote");
    await insertOrder("i2", 103, "returning", "invoice", "Ready to Go", 200);
    await insertOrder("x1", 104, "returning", "quote", "ARCHIVED");
    await insertOrder("x2", 105, "returning", "invoice", "DUPLICATED");
    await insertOrder("x3", 106, "returning", "quote", "REFERENCE");
    await insertOrder("shell", 107, "returning", "invoice", "Quote", 999, "123456 Store HEAT:");
    await insertOrder("first", 201, "fresh", "invoice");
    await insertOrder("returning-history", 99, "returning", "invoice");
    await client.query("UPDATE pv_orders SET printavo_created_at = '2025-12-31T23:59:59-05:00' WHERE printavo_id = 'returning-history'");
    await client.query(`INSERT INTO pv_customers (printavo_id, company_name, printavo_created_at, data, content_hash)
      VALUES ('fresh', 'Fixture Customer', $1::timestamptz, '{}', 'fixture')`, [instant]);
    await client.query(`INSERT INTO pv_payments
      (printavo_id, typename, amount, order_id, order_visual_id, transaction_date, data, content_hash) VALUES
      ('pay1','Payment',120,'i2',103,$1::date,'{}','fixture'),
      ('refund1','Refund',-20,'i2',103,$1::date,'{}','fixture'),
      ('orphan1','Payment',30,'missing-order',999,$1::date,'{}','fixture'),
      ('shell-pay','Payment',999,'shell',107,$1::date,'{}','fixture')`, [today]);
    await client.query(`INSERT INTO pv_line_items
      (printavo_id, order_id, group_id, items, category_name) VALUES
      ('li1','i2','g1',10,' Screen   Printing '),
      ('li2','i2','g1',5,'Embroidery'),
      ('li3','i2','g2',2,'Heat Applied Graphics'),
      ('blank','i2','g3',25,'Blank Goods'),
      ('imprinted','i2','g4',3,'Unclassified'),
      ('zero','first','g5',0,'Unclassified')`);
    await client.query(`INSERT INTO pv_imprints (printavo_id, order_id, group_id) VALUES
      ('imp1','i2','g1'), ('imp2','i2','g1'), ('imp3','i2','g4')`);
    // Quote/invoice transition histories are attached to the currently mirrored id.
    await client.query(`INSERT INTO change_events (entity_type, entity_id, event_type,
      old_value, new_value, occurred_at) VALUES
      ('order','i2','status_change','"Quote"','"Ready to Go"',$1::timestamptz),
      ('order','i2','status_change','"Ready to Go"','"Complete"',$1::timestamptz),
      ('order','first','status_change','"Quote"','"Follow Up 1"',$1::timestamptz)`, [instant]);
    await client.query(`INSERT INTO change_events (entity_type, entity_id, visual_id, event_type,
      old_value, new_value, occurred_at) VALUES
      ('order','q-old',201,'status_change','"Quote"','"Complete"',$1::timestamptz),
      ('order','first',201,'converted','{"printavoId":"q-old","orderType":"quote"}',
       '{"printavoId":"first","orderType":"invoice"}',$1::timestamptz)`, [instant]);
    const row = (await client.query(DASHBOARD_SQL)).rows[0];
    assert.equal(row.periods.today.totalOrders, 4); // excluded repeat statuses still count in base invoice totals
    assert.equal(row.periods.today.totalRevenue, 500);
    assert.equal(row.periods.today.netPayments, 130);
    assert.equal(row.periods.today.newCustomers, 1);
    assert.equal(row.periods.today.repeatCustomers, 1); // returning account once, not one per order
    assert.equal(row.periods.today.newCustomerInvoices, 1);
    assert.equal(row.periods.today.newCustomerQuotes, 0);
    assert.equal(row.periods.today.repeatCustomerInvoices, 1);
    assert.equal(row.periods.today.repeatCustomerQuotes, 0); // invoice wins over quotes
    assert.equal(row.periods.today.itemsDecorated, 20); // 15+2+3 decorated, no blank goods, no imprint fanout
    assert.equal(row.averages.today.all.quantityKnownOrders, 2); // zero-line order is known; absent detail is not
    assert.equal(row.averages.today.all.averageOrderVolume, 22.5); // (15+2+25+3+0)/2
    assert.equal(row.averages.today.print.orders, 1);
    assert.equal(row.averages.today.embroidery.orders, 1);
    assert.equal(row.averages.today.heat.orders, 1);
    assert.equal(row.averages.today.print.averageOrderValue, 200);
    assert.equal(row.recent.dealsWon.total, 2); // done followup not another win; converted quote resolved
    assert.equal(row.recent.quotesCreated.total, 5); // eligible logical quotes including converted invoices
    for (const metric of PERFORMANCE_METRICS) {
      const detail = (await client.query(dashboardDetailsSql(metric), ["today", 50, 0])).rows[0];
      assert.equal(detail.value, row.periods.today[metric], `${metric} uses exactly the aggregate definition`);
      assert.equal(detail.items.length, detail.total);
      assert.equal(detail.items.reduce((sum: number, item: { value: number | null }) => sum + (item.value ?? 0), 0), detail.value);
      if (detail.total > 1) {
        const page = (await client.query(dashboardDetailsSql(metric), ["today", 1, 1])).rows[0];
        assert.equal(page.total, detail.total);
        assert.deepEqual(page.items, detail.items.slice(1, 2));
      }
    }
    await client.query("SAVEPOINT customer_split_cases");
    await client.query(`INSERT INTO pv_customers (printavo_id, company_name, printavo_created_at, data, content_hash)
      SELECT id, id, $1::timestamptz, '{}'::jsonb, 'fixture'
      FROM unnest(ARRAY['quote-only','no-order','excluded-only']) id`, [instant]);
    await insertOrder("new-quote", 301, "quote-only", "quote");
    await insertOrder("new-quote-2", 302, "quote-only", "quote");
    await insertOrder("new-excluded", 303, "excluded-only", "invoice", "ARCHIVED");
    await insertOrder("fresh-also-quote", 304, "fresh", "quote");
    const splits = (await client.query(DASHBOARD_SQL)).rows[0].periods.today;
    assert.equal(splits.newCustomers, 2); // fresh + quote-only; account creation alone is irrelevant
    assert.equal(splits.newCustomerInvoices, 1); // invoice wins over fresh's quote
    assert.equal(splits.newCustomerQuotes, 1); // two quotes still one new customer
    assert.equal(splits.newCustomers, splits.newCustomerInvoices + splits.newCustomerQuotes);
    assert.equal(splits.repeatCustomers, splits.repeatCustomerInvoices + splits.repeatCustomerQuotes);
    for (const metric of ["newCustomerInvoices", "newCustomerQuotes", "repeatCustomerInvoices", "repeatCustomerQuotes"] as const) {
      const detail = (await client.query(dashboardDetailsSql(metric), ["today", 50, 0])).rows[0];
      assert.equal(detail.total, splits[metric]);
      assert.equal(detail.value, splits[metric]);
    }
    // Account age is irrelevant: an old account's first business in 2026 is New.
    await client.query("UPDATE pv_customers SET printavo_created_at = '2020-01-01T12:00:00Z' WHERE printavo_id = 'quote-only'");
    // Exactly midnight Eastern on Jan 1 belongs to 2026, even with several later orders.
    await insertOrder("fresh-year-start", 305, "fresh", "invoice");
    await client.query("UPDATE pv_orders SET printavo_created_at = '2026-01-01T05:00:00Z' WHERE printavo_id = 'fresh-year-start'");
    await insertOrder("fresh-excluded-history", 306, "fresh", "invoice", "ARCHIVED");
    await client.query("UPDATE pv_orders SET printavo_created_at = '2025-12-30T12:00:00Z' WHERE printavo_id = 'fresh-excluded-history'");
    // Prior unconverted quotes must NOT classify an account as Repeat.
    await insertOrder("quote-history", 307, "quote-only", "quote");
    await client.query("UPDATE pv_orders SET printavo_created_at = '2026-01-01T04:59:59Z' WHERE printavo_id = 'quote-history'");
    const quoteHistory = (await client.query(DASHBOARD_SQL)).rows[0].periods.today;
    assert.equal(quoteHistory.newCustomers, 2);
    assert.equal(quoteHistory.repeatCustomers, 1);
    assert.equal(quoteHistory.newCustomerQuotes, 1);
    // One second before the Eastern cutoff is prior-year despite the UTC year.
    await client.query("UPDATE pv_orders SET order_type = 'invoice' WHERE printavo_id = 'quote-history'");
    const boundary = (await client.query(DASHBOARD_SQL)).rows[0];
    assert.equal(boundary.periods.today.newCustomers, 1);
    assert.equal(boundary.periods.today.repeatCustomers, 2);
    assert.equal(boundary.periods.today.repeatCustomerQuotes, 1);
    assert.equal(boundary.periods.today.repeatCustomerInvoices, 1);
    assert.equal(boundary.periods.today.newCustomerInvoices, 1);
    for (const [period, p] of Object.entries(boundary.periods) as [string, any][]) {
      assert.equal(p.newCustomers, p.newCustomerInvoices + p.newCustomerQuotes);
      assert.equal(p.repeatCustomers, p.repeatCustomerInvoices + p.repeatCustomerQuotes);
      for (const metric of ["newCustomers", "repeatCustomers"] as const) {
        const detail = (await client.query(dashboardDetailsSql(metric), [period, 50, 0])).rows[0];
        assert.equal(detail.total, p[metric]);
        assert.equal(new Set(detail.items.map((item: { customerId: string }) => item.customerId)).size, detail.items.length);
      }
    }
    await client.query("DELETE FROM pv_orders WHERE printavo_id = 'quote-history'");
    const oldAccount = (await client.query(DASHBOARD_SQL)).rows[0].periods.today;
    assert.equal(oldAccount.newCustomers, 2);
    assert.equal(oldAccount.repeatCustomers, 1);
    await client.query("ROLLBACK TO SAVEPOINT customer_split_cases");
    await client.query("UPDATE pv_orders SET detail_sync_state = 'incomplete' WHERE printavo_id = 'x2'");
    const incomplete = (await client.query(DASHBOARD_SQL)).rows[0];
    assert.equal(incomplete.periods.today.itemsDecorated, null);
    const incompleteDetail = (await client.query(dashboardDetailsSql("itemsDecorated"), ["today", 50, 0])).rows[0];
    assert.equal(incompleteDetail.value, null);
    assert.ok(incompleteDetail.items.some((item: { note: string; value: number | null }) => item.value === null && item.note.includes("Incomplete")));
    assert.equal(row.close_rate.today.percentage, 80); // four invoices / five eligible logical quotes
    assert.equal(row.close_rate.lw.percentage, null); // zero denominator
    assert.equal(row.activity.lw.quotesCreated.total, 0);

    // Reset temporary fixtures only. Exercise a fixed cross-year reporting day.
    await client.query("TRUNCATE pg_temp.pv_orders, pg_temp.change_events, pg_temp.pv_line_items, pg_temp.pv_imprints, pg_temp.pv_payments, pg_temp.pv_customers");
    const fixedSql = DASHBOARD_SQL.replace(
      "(now() AT TIME ZONE 'America/New_York')::date AS today",
      "'2026-01-01'::date AS today",
    );
    const add = async (id: string, visual: number, type: string, date: string, status = "Quote") => {
      await insertOrder(id, visual, `c${visual}`, type, status);
      await client.query("UPDATE pg_temp.pv_orders SET printavo_created_at = $2::timestamptz WHERE printavo_id = $1", [id, date]);
    };
    await add("open", 301, "quote", "2025-12-23T12:00:00-05:00");
    await add("converted", 302, "invoice", "2026-01-01T12:00:00-05:00");
    const noHistory = (await client.query(fixedSql)).rows[0].close_rate.lw;
    assert.equal(noHistory.quotes, 1);
    assert.equal(noHistory.converted, 0);
    assert.equal(noHistory.percentage, 0); // current eligible quote, genuinely no conversions
    assert.equal(noHistory.coverageComplete, true);
    assert.match(noHistory.note, /estimated period allocation/);
    const fallback = (await client.query(fixedSql)).rows[0].close_rate.today;
    assert.equal(fallback.percentage, 100); // even a non-won invoice began as a quote
    assert.equal(fallback.estimatedDateOrders, 1);
    const event = async (id: string, visual: number, date: string | null) => {
      await client.query(`INSERT INTO pg_temp.change_events
        (entity_type, entity_id, visual_id, event_type, old_value, new_value, occurred_at)
        VALUES ('order',$1,$2,'converted',$3::jsonb,$4::jsonb,'2026-01-01T12:00:00-05:00')`,
      [id, visual, JSON.stringify({ printavoId: `q-${id}`, orderType: "quote",
        quoteHistoryVersion: "1", quoteCreatedAt: date, customerId: `c${visual}` }),
      JSON.stringify({ printavoId: id, orderType: "invoice" })]);
    };
    await event("converted", 302, "2025-12-24T12:00:00-05:00");
    await event("converted", 302, "2025-12-24T12:00:00-05:00"); // repeated evidence, one cohort
    for (const [i, status] of ["mErCh", "cOnTrAcT", "dEaD", "aRcHiVe", "rEfErEnCe"].entries()) {
      await add(`excluded${i}`, 310 + i, "invoice", "2025-12-24T12:00:00-05:00", `In ${status} review`);
      await event(`excluded${i}`, 310 + i, "2025-12-24T12:00:00-05:00");
      await add(`excludedQuote${i}`, 320 + i, "quote", "2025-12-24T12:00:00-05:00", status);
    }
    await add("sunday", 330, "quote", "2025-12-29T04:59:59Z");
    await add("monday", 331, "quote", "2025-12-29T05:00:00Z");
    const cohort = (await client.query(fixedSql)).rows[0];
    assert.equal(cohort.periods.lw.start, "2025-12-22");
    assert.equal(cohort.periods.lw.end, "2025-12-28"); // not today
    assert.equal(cohort.periods.lw.totalOrders, 5); // rate exclusions do not affect base totals
    assert.equal(cohort.averages.lw.all.orders, 5);
    assert.equal(cohort.close_rate.lw.quotes, 3); // open, Sunday, original quote date of converted invoice
    assert.equal(cohort.close_rate.lw.converted, 1);
    assert.ok(Math.abs(cohort.close_rate.lw.percentage - 100 / 3) < 0.000001);
    assert.equal(cohort.close_rate.lw.estimatedDateOrders, 0);
    assert.equal(cohort.close_rate.today.percentage, null);
    assert.equal(cohort.close_rate.lw.coverageComplete, true);
    assert.equal(cohort.activity.lw.quotesCreated.total, 3);
    assert.equal(cohort.activity.lw.quotesCreated.items.length, 3);
    assert.equal(cohort.activity.lw.quotesCreated.truncated, false);
    await event("converted", 302, null); // known dated evidence prevents duplicate unknown poison
    assert.equal((await client.query(fixedSql)).rows[0].close_rate.lw.converted, 1);
    await add("legacy", 340, "invoice", "2026-01-01T12:00:00-05:00");
    await event("legacy", 340, null);
    const unknown = (await client.query(fixedSql)).rows[0];
    assert.ok(Math.abs(unknown.close_rate.lw.percentage - 100 / 3) < 0.000001);
    assert.equal(unknown.activity.lw.quotesCreated.total, 3);
    assert.equal(unknown.close_rate.today.estimatedDateOrders, 1);
    assert.equal(unknown.close_rate.today.percentage, 100);
    // Conversion must retain original order periods and pre-2026 cohort evidence.
    // All fixtures live in pg_temp, never mutate production or upstream records.
    await client.query("TRUNCATE pg_temp.pv_orders, pg_temp.change_events");
    await add("converted-first", 600, "invoice", "2026-01-01T12:00:00-05:00");
    await add("repeat-quote", 601, "quote", "2025-12-26T12:00:00-05:00");
    await client.query("UPDATE pg_temp.pv_orders SET customer_id = 'c600' WHERE printavo_id = 'repeat-quote'");
    await event("converted-first", 600, "2025-12-23T12:00:00-05:00");
    await event("converted-first", 600, "2025-12-23T12:00:00-05:00");
    const chronology = (await client.query(fixedSql)).rows[0];
    assert.equal(chronology.periods.today.repeatCustomers, 0);
    assert.equal(chronology.periods.lw.repeatCustomers, 1);
    assert.equal(chronology.activity.lw.quotesCreated.total, 2);
    assert.equal(chronology.unknown_quote_dates, 0);
    assert.equal(chronology.quote_history_from.toISOString(), "2026-01-01T17:00:00.000Z");
    const repeatDetailSql = dashboardDetailsSql("repeatCustomers").replace(
      "(now() AT TIME ZONE 'America/New_York')::date AS today", "'2026-01-01'::date AS today");
    const repeatDetail = (await client.query(repeatDetailSql, ["lw", 50, 0])).rows[0];
    assert.equal(repeatDetail.value, chronology.periods.lw.repeatCustomers);
    assert.equal(repeatDetail.total, 1);
    assert.equal(repeatDetail.items[0].customerId, "c600");
    assert.equal(repeatDetail.items[0].kind, "customer");
    assert.equal(repeatDetail.items[0].orderId, null);
    assert.equal(repeatDetail.items[0].date, "2025-12-26");
    // Recoverable evidence still works if the current invoice lacks createdAt.
    await client.query("UPDATE pg_temp.pv_orders SET printavo_created_at = NULL WHERE printavo_id = 'converted-first'");
    assert.equal((await client.query(fixedSql)).rows[0].periods.lw.repeatCustomers, 1);
    // Mismatched customer/visual IDs and unversioned legacy events cannot supply dates.
    for (const change of [
      "old_value = jsonb_set(old_value, '{customerId}', '\"another-customer\"')",
      "visual_id = 9999",
      "old_value = old_value - 'quoteHistoryVersion'",
    ]) {
      await client.query("SAVEPOINT evidence_fixture");
      await client.query(`UPDATE pg_temp.change_events SET ${change}`);
      const rejected = (await client.query(fixedSql)).rows[0];
      assert.equal(rejected.quote_history_from, null);
      assert.equal(rejected.unknown_quote_dates, 1);
      assert.equal(rejected.missing_quote_dates, 1);
      assert.equal(rejected.periods.lw.repeatCustomers, 0); // surviving quote alone cannot establish Repeat
      assert.equal(rejected.periods.lw.newCustomers, 1);
      assert.equal(rejected.periods.lw.newCustomerQuotes, 1);
      assert.equal(rejected.periods.lw.repeatCustomerQuotes, 0);
      assert.equal(rejected.periods.lw.repeatCustomerInvoices, 0);
      await client.query("ROLLBACK TO SAVEPOINT evidence_fixture");
    }
    // Close Rate is independently computable without any historical events.
    await client.query("TRUNCATE pg_temp.pv_orders, pg_temp.change_events");
    const empty = (await client.query(fixedSql)).rows[0];
    for (const key of ["today", "wtd", "lw", "mtd", "qtd", "ytd"]) {
      assert.deepEqual([empty.close_rate[key].quotes, empty.close_rate[key].converted,
        empty.close_rate[key].percentage, empty.close_rate[key].coverageComplete], [0, 0, null, true]);
    }
    const date = "2026-01-01T12:00:00-05:00";
    await add("won", 500, "invoice", date, "READY   TO GO");
    await add("done", 501, "invoice", date, "Complete");
    await add("won-quote", 502, "quote", date, "Ready to Go");
    await add("done-quote", 503, "quote", date, "Complete");
    await add("art-conflict", 504, "invoice", date, "Art Complete Ready to Go");
    await add("nurture-conflict", 505, "invoice", date, "Nurturing Complete");
    await add("duplicate-conflict", 506, "invoice", date, "Duplicated Complete");
    await add("literal-won", 507, "invoice", date, "Won"); // not a pipeline won status
    await add("same-quote", 500, "quote", "2025-12-24T12:00:00-05:00", "Quote");
    await add("null-one", 508, "invoice", date, "Need 2 Order");
    await add("null-two", 508, "quote", date, "Quote");
    await client.query("UPDATE pg_temp.pv_orders SET customer_id = NULL WHERE visual_id = 508");
    for (const [i, status] of ["mErCh", "cOnTrAcT", "dEaD", "aRcHiVe", "rEfErEnCe"].entries()) {
      await add(`exclude-win-${i}`, 520 + i, "invoice", date, `${status} Complete Ready to Go`);
      await add(`exclude-quote-${i}`, 530 + i, "quote", date, `${status} Quote`);
    }
    await add("shell-won", 540, "invoice", date, "Complete");
    await client.query("UPDATE pg_temp.pv_orders SET nickname = '123456 Store HEAT:' WHERE printavo_id = 'shell-won'");
    const statusRate = (await client.query(fixedSql)).rows[0];
    for (const key of ["today", "wtd", "mtd", "qtd", "ytd"]) {
      assert.equal(statusRate.close_rate[key].quotes, 9);
      assert.equal(statusRate.close_rate[key].converted, 6);
      assert.ok(Math.abs(statusRate.close_rate[key].percentage - 200 / 3) < 0.000001);
      assert.equal(statusRate.close_rate[key].estimatedDateOrders, 6);
      assert.equal(statusRate.activity[key].quotesCreated.total, statusRate.close_rate[key].quotes);
      assert.equal(typeof statusRate.close_rate[key].percentage, "number");
    }
    assert.equal(statusRate.close_rate.lw.percentage, 100); // surviving original quote date wins
    assert.equal(statusRate.close_rate.lw.quotes, 1); // quote/invoice counted only once
    assert.equal(statusRate.close_rate.lw.estimatedDateOrders, 0);
    assert.equal(statusRate.activity.lw.quotesCreated.items[0].orderId, "won"); // valid current invoice link
    for (const boundary of [
      { today: "2026-03-09", start: "2026-03-02", end: "2026-03-08",
        inside: "2026-03-09T03:59:59Z", outside: "2026-03-09T04:00:00Z" },
      { today: "2026-11-02", start: "2026-10-26", end: "2026-11-01",
        inside: "2026-11-02T04:59:59Z", outside: "2026-11-02T05:00:00Z" },
    ]) {
      await client.query("TRUNCATE pg_temp.pv_orders, pg_temp.change_events");
      await add("dst-in", 401, "invoice", boundary.inside, "Complete");
      await add("dst-out", 402, "invoice", boundary.outside, "Ready to Go");
      const dst = (await client.query(DASHBOARD_SQL.replace(
        "(now() AT TIME ZONE 'America/New_York')::date AS today",
        `'${boundary.today}'::date AS today`,
      ))).rows[0];
      assert.equal(dst.periods.lw.start, boundary.start);
      assert.equal(dst.periods.lw.end, boundary.end);
      assert.equal(dst.periods.lw.totalOrders, 1);
      assert.equal(dst.periods.today.totalOrders, 1);
      assert.equal(dst.close_rate.lw.quotes, 1);
      assert.equal(dst.close_rate.lw.converted, 1);
      assert.equal(dst.close_rate.lw.percentage, 100);
      assert.equal(dst.close_rate.today.percentage, 100);
    }
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});
// Same-ID conversion (live #23056 shape): the snapshot written by the sync
// supplies a verified original date, so the dashboard must not estimate it.
test("isolated PostgreSQL fixture: same-ID conversion snapshot yields date_estimated=false", {
  skip: process.env.DASHBOARD_PG_FIXTURE !== "1" ? "opt in with DASHBOARD_PG_FIXTURE=1" : false,
}, async () => {
  const { pool } = await import("@workspace/db");
  const { sameIdConversionEvent } = await import("../src/lib/sync/upserts");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const table of ["pv_orders", "change_events"]) {
      await client.query(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING DEFAULTS) ON COMMIT DROP`);
    }
    await client.query("CREATE TEMP SEQUENCE same_id_fixture_event_id");
    await client.query("ALTER TABLE pg_temp.change_events ALTER COLUMN id SET DEFAULT nextval('pg_temp.same_id_fixture_event_id')");
    const quoteCreatedAt = new Date("2026-09-21T15:32:33.000Z");
    // Current row after conversion: same internal ID, now an invoice. Its stored
    // createdAt is deliberately later to prove the snapshot (not fallback) wins.
    await client.query(`INSERT INTO pg_temp.pv_orders
      (printavo_id, visual_id, customer_id, order_type, status_name, nickname,
       total, printavo_created_at, detail_sync_state, data, content_hash)
      VALUES ('24547639', 23056, '2055118', 'invoice', 'PRINT - Complete', 'Normal',
       100, '2026-10-16T03:32:16Z', 'complete', '{}', 'fixture')`);
    const originalDates = `${DASHBOARD_CTES} SELECT printavo_id, chronology_at, date_estimated FROM original_dates`;
    const before = (await client.query(originalDates)).rows[0];
    assert.equal(before.date_estimated, true); // no evidence yet: honestly estimated
    const event = sameIdConversionEvent(
      { printavoId: "24547639", printavoCreatedAt: quoteCreatedAt, customerId: "2055118",
        statusName: "Quote", visualId: 23056 },
      { printavoId: "24547639", customerId: "2055118", statusName: "PRINT - Complete" },
      { entityType: "order", entityId: "24547639", visualId: 23056, syncRunId: null },
    );
    const insertEvent = (e: typeof event) => client.query(`INSERT INTO pg_temp.change_events
      (entity_type, entity_id, visual_id, event_type, field, old_value, new_value)
      VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb)`,
      [e.entityType, e.entityId, e.visualId, e.eventType, e.field,
        JSON.stringify(e.oldValue), JSON.stringify(e.newValue)]);
    await insertEvent(event);
    const after = (await client.query(originalDates)).rows[0];
    assert.equal(after.printavo_id, "24547639");
    assert.equal(after.date_estimated, false);
    assert.equal(after.chronology_at.toISOString(), quoteCreatedAt.toISOString());
    // Customer identity changed during conversion: evidence must not apply.
    await client.query("UPDATE pg_temp.pv_orders SET customer_id = 'someone-else'");
    assert.equal((await client.query(originalDates)).rows[0].date_estimated, true);
    await client.query("UPDATE pg_temp.pv_orders SET customer_id = '2055118'");
    // Unknown original date stays estimated rather than borrowing observation time.
    await client.query("TRUNCATE pg_temp.change_events");
    await insertEvent(sameIdConversionEvent(
      { printavoId: "24547639", printavoCreatedAt: null, customerId: "2055118", statusName: "Quote", visualId: 23056 },
      { printavoId: "24547639", customerId: "2055118", statusName: "PRINT - Complete" },
      { entityType: "order", entityId: "24547639", visualId: 23056, syncRunId: null },
    ));
    assert.equal((await client.query(originalDates)).rows[0].date_estimated, true);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});
