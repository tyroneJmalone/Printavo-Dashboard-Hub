// tests/autoPrintSchedule.test.ts
import assert from "node:assert/strict";
import test from "node:test";

// src/lib/printQueue/autoPrint/independentTicks.ts
function independentTicks(schedule, retry, error) {
  let scheduling = false, retrying = false;
  return () => {
    if (!scheduling) {
      scheduling = true;
      void schedule().catch(error).finally(() => {
        scheduling = false;
      });
    }
    if (!retrying) {
      retrying = true;
      void retry().catch(error).finally(() => {
        retrying = false;
      });
    }
  };
}

// src/lib/printQueue/autoPrint/configValidation.ts
var DEFAULT_DAILY_TIMES = ["06:00"];
var MAX_DAILY_TIMES = 12;
var DAILY_TIME_PATTERN = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/;
var DEFAULT_AUTO_PRINT_CONFIG = {
  retryDelaysMinutes: [2, 10, 30],
  enabled: false,
  scheduleMode: "interval",
  scheduleHours: 6,
  dailyTimes: [...DEFAULT_DAILY_TIMES],
  sourceStatusIds: [],
  errorStatusId: null,
  errorStatusName: null,
  printerId: null,
  printerName: null,
  copies: 1,
  dryRun: true,
  excludeAttachments: true,
  coverSheet: true,
  categoryMappings: [],
  routingMode: "simple",
  routingRules: []
};
var DECORATIONS = /* @__PURE__ */ new Set(["any", "print", "heat", "embroidery", "samples", "mixed"]);
var COMPARATORS = /* @__PURE__ */ new Set(["more_than", "at_most"]);
function isValidAutoPrintRoutingRule(value) {
  if (!value || typeof value !== "object") return false;
  const r = value;
  if (r.sourceStatusIds != null && (!Array.isArray(r.sourceStatusIds) || r.sourceStatusIds.some((s) => typeof s !== "string" || !s))) return false;
  if (r.requiredMethods != null && (!Array.isArray(r.requiredMethods) || r.requiredMethods.some((s) => !["print", "embroidery", "heat"].includes(s)))) return false;
  if (r.merchCategoryAction != null && !["none", "evidence", "all_lines"].includes(r.merchCategoryAction)) return false;
  if (r.merchCategoryAction === "all_lines" && !r.requiredMethods?.length) return false;
  if (typeof r.id !== "string" || !r.id || typeof r.enabled !== "boolean" || !DECORATIONS.has(String(r.decoration)) || typeof r.statusId !== "string" || !r.statusId || typeof r.statusName !== "string") return false;
  if (r.dueComparator == null !== (r.dueBusinessDays == null)) return false;
  if (r.dueComparator != null && (!COMPARATORS.has(r.dueComparator) || !Number.isInteger(r.dueBusinessDays) || r.dueBusinessDays < 0)) return false;
  return r.nicknameKeywords == null || Array.isArray(r.nicknameKeywords) && r.nicknameKeywords.length <= 20 && r.nicknameKeywords.every(
    (word) => typeof word === "string" && word.trim().length > 0 && word.length <= 60
  );
}
function isAutoPrintScheduleMode(value) {
  return value === "interval" || value === "daily";
}
function isDailyTime(value) {
  return typeof value === "string" && DAILY_TIME_PATTERN.test(value);
}
function normalizeDailyTimes(value) {
  if (!Array.isArray(value)) return [...DEFAULT_DAILY_TIMES];
  const times = [
    ...new Set(value.filter((item) => isDailyTime(item)))
  ].sort();
  return times.length > 0 ? times.slice(0, MAX_DAILY_TIMES) : [...DEFAULT_DAILY_TIMES];
}
function normalizeAutoPrintConfig(raw) {
  const v = raw ?? {};
  const d = DEFAULT_AUTO_PRINT_CONFIG;
  return {
    retryDelaysMinutes: Array.isArray(v.retryDelaysMinutes) && v.retryDelaysMinutes.length <= 6 && v.retryDelaysMinutes.every((n) => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 1440) ? v.retryDelaysMinutes : [...d.retryDelaysMinutes],
    enabled: typeof v.enabled === "boolean" ? v.enabled : d.enabled,
    scheduleMode: isAutoPrintScheduleMode(v.scheduleMode) ? v.scheduleMode : d.scheduleMode,
    scheduleHours: typeof v.scheduleHours === "number" && Number.isInteger(v.scheduleHours) && v.scheduleHours >= 1 && v.scheduleHours <= 24 ? v.scheduleHours : d.scheduleHours,
    dailyTimes: normalizeDailyTimes(v.dailyTimes),
    sourceStatusIds: Array.isArray(v.sourceStatusIds) ? v.sourceStatusIds.filter((s) => typeof s === "string") : d.sourceStatusIds,
    errorStatusId: typeof v.errorStatusId === "string" ? v.errorStatusId : null,
    errorStatusName: typeof v.errorStatusName === "string" ? v.errorStatusName : null,
    printerId: typeof v.printerId === "string" ? v.printerId : null,
    printerName: typeof v.printerName === "string" ? v.printerName : null,
    copies: typeof v.copies === "number" && Number.isInteger(v.copies) && v.copies >= 1 && v.copies <= 10 ? v.copies : d.copies,
    dryRun: typeof v.dryRun === "boolean" ? v.dryRun : d.dryRun,
    excludeAttachments: true,
    coverSheet: typeof v.coverSheet === "boolean" ? v.coverSheet : true,
    categoryMappings: Array.isArray(v.categoryMappings) ? v.categoryMappings.filter(
      (m) => !!m && typeof m.category === "string" && m.category.length > 0 && typeof m.statusId === "string" && typeof m.statusName === "string"
    ) : d.categoryMappings,
    routingMode: v.routingMode === "conditional" ? "conditional" : "simple",
    routingRules: Array.isArray(v.routingRules) ? v.routingRules.filter(isValidAutoPrintRoutingRule).map((rule) => ({
      ...rule,
      nicknameKeywords: rule.nicknameKeywords ? [...new Map(rule.nicknameKeywords.map((word) => [word.trim().toLowerCase(), word.trim()])).values()] : null
    })) : []
  };
}

// src/lib/printQueue/autoPrint/scheduleUtils.ts
var AUTO_PRINT_TIME_ZONE = "America/New_York";
var AUTO_PRINT_CHECK_INTERVAL_MS = 60 * 1e3;
var easternFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: AUTO_PRINT_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23"
});
function formatterParts(date) {
  const parts = easternFormatter.formatToParts(date);
  return Object.fromEntries(
    parts.filter(
      (part) => part.type === "year" || part.type === "month" || part.type === "day" || part.type === "hour" || part.type === "minute"
    ).map((part) => [part.type, part.value])
  );
}
function easternLocalMinute(date) {
  if (Number.isNaN(date.getTime())) {
    throw new Error("Cannot calculate an Eastern schedule slot for an invalid date");
  }
  const parts = formatterParts(date);
  const datePart = `${parts.year}-${parts.month}-${parts.day}`;
  const time = `${parts.hour}:${parts.minute}`;
  return { date: datePart, time, slotKey: `${datePart}T${time}` };
}
function currentDailySlotKey(now, dailyTimes) {
  const local = easternLocalMinute(now);
  const times = new Set(
    normalizeDailyTimes(dailyTimes).filter((time) => isDailyTime(time))
  );
  return times.has(local.time) ? local.slotKey : null;
}
function isDailyScheduleDue(now, dailyTimes, lastScheduledRunAt) {
  const slotKey = currentDailySlotKey(now, dailyTimes);
  if (!slotKey) return false;
  if (!lastScheduledRunAt) return true;
  return easternLocalMinute(lastScheduledRunAt).slotKey < slotKey;
}

// tests/autoPrintSchedule.test.ts
test("slow retry crossing a daily slot does not suppress the scheduled tick", async () => {
  let now = /* @__PURE__ */ new Date("2026-10-05T09:59:00Z");
  let starts = 0, retryStarts = 0;
  let last = null;
  let finishRetry;
  const slowRetry = new Promise((resolve) => {
    finishRetry = resolve;
  });
  const tick = independentTicks(async () => {
    if (isDailyScheduleDue(now, ["06:00"], last)) {
      starts++;
      last = now;
    }
  }, async () => {
    retryStarts++;
    await slowRetry;
  }, (err) => {
    throw err;
  });
  tick();
  await new Promise((resolve) => setImmediate(resolve));
  now = /* @__PURE__ */ new Date("2026-10-05T10:00:01Z");
  tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(starts, 1);
  assert.equal(retryStarts, 1);
  now = /* @__PURE__ */ new Date("2026-10-05T10:01:02Z");
  finishRetry();
  await new Promise((resolve) => setImmediate(resolve));
  tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(starts, 1, "no catch-up or duplicate daily starts");
});
test("old interval-only configs retain interval behavior and safe daily defaults", () => {
  const normalized = normalizeAutoPrintConfig({
    enabled: true,
    scheduleHours: 4,
    sourceStatusIds: ["source"],
    dryRun: true
  });
  assert.equal(normalized.scheduleMode, "interval");
  assert.equal(normalized.scheduleHours, 4);
  assert.deepEqual(normalized.dailyTimes, ["06:00"]);
  assert.equal(normalized.dryRun, true);
});
test("daily config normalizes valid unique times and caps at twelve", () => {
  const normalized = normalizeAutoPrintConfig({
    scheduleMode: "daily",
    dailyTimes: [
      "23:59",
      "00:00",
      "12:30",
      "12:30",
      "bad",
      ...Array.from({ length: 12 }, (_, index) => `${String(index).padStart(2, "0")}:15`)
    ]
  });
  assert.equal(normalized.scheduleMode, "daily");
  assert.equal(normalized.dailyTimes.length, 12);
  assert.deepEqual(normalized.dailyTimes, [
    "00:00",
    "00:15",
    "01:15",
    "02:15",
    "03:15",
    "04:15",
    "05:15",
    "06:15",
    "07:15",
    "08:15",
    "09:15",
    "10:15"
  ]);
});
test("invalid or missing daily times fall back to 06:00", () => {
  assert.deepEqual(
    normalizeAutoPrintConfig({ scheduleMode: "daily", dailyTimes: ["25:00", "1:00"] }).dailyTimes,
    ["06:00"]
  );
  assert.deepEqual(DEFAULT_AUTO_PRINT_CONFIG.dailyTimes, ["06:00"]);
});
test("daily mode supports multiple times and does not catch up an old slot", () => {
  const morning = /* @__PURE__ */ new Date("2024-01-15T11:00:00.000Z");
  const afternoon = /* @__PURE__ */ new Date("2024-01-15T17:30:00.000Z");
  assert.equal(currentDailySlotKey(morning, ["06:00", "12:30"]), "2024-01-15T06:00");
  assert.equal(
    isDailyScheduleDue(afternoon, ["06:00", "12:30"], morning),
    true
  );
  assert.equal(
    isDailyScheduleDue(
      /* @__PURE__ */ new Date("2024-01-15T17:31:00.000Z"),
      ["06:00", "12:30"],
      morning
    ),
    false
  );
  assert.equal(currentDailySlotKey(/* @__PURE__ */ new Date("2024-01-15T17:31:00.000Z"), ["12:30"]), null);
});
test("midnight daily slots use the Eastern calendar date", () => {
  const todayMidnight = /* @__PURE__ */ new Date("2024-01-15T05:00:00.000Z");
  const yesterdayMidnight = /* @__PURE__ */ new Date("2024-01-14T05:00:00.000Z");
  assert.equal(easternLocalMinute(todayMidnight).slotKey, "2024-01-15T00:00");
  assert.equal(isDailyScheduleDue(todayMidnight, ["00:00"], yesterdayMidnight), true);
  assert.equal(isDailyScheduleDue(todayMidnight, ["00:00"], todayMidnight), false);
});
test("DST spring-forward skips nonexistent times", () => {
  const springForward = /* @__PURE__ */ new Date("2024-03-10T07:30:00.000Z");
  assert.equal(easternLocalMinute(springForward).time, "03:30");
  assert.equal(currentDailySlotKey(springForward, ["02:30"]), null);
});
test("DST fall-back repeated local hour is one durable slot", () => {
  const firstOccurrence = /* @__PURE__ */ new Date("2024-11-03T05:30:00.000Z");
  const repeatedOccurrence = /* @__PURE__ */ new Date("2024-11-03T06:30:00.000Z");
  assert.equal(easternLocalMinute(firstOccurrence).slotKey, "2024-11-03T01:30");
  assert.equal(easternLocalMinute(repeatedOccurrence).slotKey, "2024-11-03T01:30");
  assert.equal(isDailyScheduleDue(firstOccurrence, ["01:30"], null), true);
  assert.equal(isDailyScheduleDue(repeatedOccurrence, ["01:30"], firstOccurrence), false);
});
test("DST fall-back multiple times do not rerun an earlier time", () => {
  const first0130 = /* @__PURE__ */ new Date("2024-11-03T05:30:00.000Z");
  const first0145 = /* @__PURE__ */ new Date("2024-11-03T05:45:00.000Z");
  const second0130 = /* @__PURE__ */ new Date("2024-11-03T06:30:00.000Z");
  const second0145 = /* @__PURE__ */ new Date("2024-11-03T06:45:00.000Z");
  assert.equal(isDailyScheduleDue(first0130, ["01:30", "01:45"], null), true);
  assert.equal(isDailyScheduleDue(first0145, ["01:30", "01:45"], first0130), true);
  assert.equal(isDailyScheduleDue(second0130, ["01:30", "01:45"], first0145), false);
  assert.equal(isDailyScheduleDue(second0145, ["01:30", "01:45"], first0145), false);
});
test("daily dedup survives restart using the persisted scheduled start", () => {
  const persistedRun = /* @__PURE__ */ new Date("2024-06-15T10:00:42.000Z");
  const sameMinuteAfterRestart = /* @__PURE__ */ new Date("2024-06-15T10:00:59.000Z");
  assert.equal(
    isDailyScheduleDue(sameMinuteAfterRestart, ["06:00"], persistedRun),
    false
  );
  assert.equal(AUTO_PRINT_TIME_ZONE, "America/New_York");
  assert.equal(AUTO_PRINT_CHECK_INTERVAL_MS, 6e4);
});
//# sourceMappingURL=data:application/json;base64,ewogICJ2ZXJzaW9uIjogMywKICAic291cmNlcyI6IFsidGVzdHMvYXV0b1ByaW50U2NoZWR1bGUudGVzdC50cyIsICJzcmMvbGliL3ByaW50UXVldWUvYXV0b1ByaW50L2luZGVwZW5kZW50VGlja3MudHMiLCAic3JjL2xpYi9wcmludFF1ZXVlL2F1dG9QcmludC9jb25maWdWYWxpZGF0aW9uLnRzIiwgInNyYy9saWIvcHJpbnRRdWV1ZS9hdXRvUHJpbnQvc2NoZWR1bGVVdGlscy50cyJdLAogICJzb3VyY2VzQ29udGVudCI6IFsiaW1wb3J0IGFzc2VydCBmcm9tIFwibm9kZTphc3NlcnQvc3RyaWN0XCI7XG5pbXBvcnQgdGVzdCBmcm9tIFwibm9kZTp0ZXN0XCI7XG5pbXBvcnQgeyBpbmRlcGVuZGVudFRpY2tzIH0gZnJvbSBcIi4uL3NyYy9saWIvcHJpbnRRdWV1ZS9hdXRvUHJpbnQvaW5kZXBlbmRlbnRUaWNrc1wiO1xuaW1wb3J0IHtcbiAgREVGQVVMVF9BVVRPX1BSSU5UX0NPTkZJRyxcbiAgbm9ybWFsaXplQXV0b1ByaW50Q29uZmlnLFxufSBmcm9tIFwiLi4vc3JjL2xpYi9wcmludFF1ZXVlL2F1dG9QcmludC9jb25maWdWYWxpZGF0aW9uLnRzXCI7XG5pbXBvcnQge1xuICBBVVRPX1BSSU5UX0NIRUNLX0lOVEVSVkFMX01TLFxuICBBVVRPX1BSSU5UX1RJTUVfWk9ORSxcbiAgY3VycmVudERhaWx5U2xvdEtleSxcbiAgZWFzdGVybkxvY2FsTWludXRlLFxuICBpc0RhaWx5U2NoZWR1bGVEdWUsXG59IGZyb20gXCIuLi9zcmMvbGliL3ByaW50UXVldWUvYXV0b1ByaW50L3NjaGVkdWxlVXRpbHMudHNcIjtcblxudGVzdChcInNsb3cgcmV0cnkgY3Jvc3NpbmcgYSBkYWlseSBzbG90IGRvZXMgbm90IHN1cHByZXNzIHRoZSBzY2hlZHVsZWQgdGlja1wiLCBhc3luYyAoKSA9PiB7XG4gIGxldCBub3cgPSBuZXcgRGF0ZShcIjIwMjYtMTAtMDVUMDk6NTk6MDBaXCIpO1xuICBsZXQgc3RhcnRzID0gMCwgcmV0cnlTdGFydHMgPSAwO1xuICBsZXQgbGFzdDogRGF0ZSB8IG51bGwgPSBudWxsO1xuICBsZXQgZmluaXNoUmV0cnkhOiAoKSA9PiB2b2lkO1xuICBjb25zdCBzbG93UmV0cnkgPSBuZXcgUHJvbWlzZTx2b2lkPihyZXNvbHZlID0+IHsgZmluaXNoUmV0cnkgPSByZXNvbHZlOyB9KTtcbiAgY29uc3QgdGljayA9IGluZGVwZW5kZW50VGlja3MoYXN5bmMgKCkgPT4ge1xuICAgIGlmIChpc0RhaWx5U2NoZWR1bGVEdWUobm93LCBbXCIwNjowMFwiXSwgbGFzdCkpIHsgc3RhcnRzKys7IGxhc3QgPSBub3c7IH1cbiAgfSwgYXN5bmMgKCkgPT4geyByZXRyeVN0YXJ0cysrOyBhd2FpdCBzbG93UmV0cnk7IH0sIGVyciA9PiB7IHRocm93IGVycjsgfSk7XG4gIHRpY2soKTtcbiAgYXdhaXQgbmV3IFByb21pc2UocmVzb2x2ZSA9PiBzZXRJbW1lZGlhdGUocmVzb2x2ZSkpO1xuICBub3cgPSBuZXcgRGF0ZShcIjIwMjYtMTAtMDVUMTA6MDA6MDFaXCIpO1xuICB0aWNrKCk7IC8vIFJldHJ5IGZyb20gdGhlIHByZXZpb3VzIG1pbnV0ZSBpcyBzdGlsbCBydW5uaW5nLlxuICBhd2FpdCBuZXcgUHJvbWlzZShyZXNvbHZlID0+IHNldEltbWVkaWF0ZShyZXNvbHZlKSk7XG4gIGFzc2VydC5lcXVhbChzdGFydHMsIDEpO1xuICBhc3NlcnQuZXF1YWwocmV0cnlTdGFydHMsIDEpO1xuICBub3cgPSBuZXcgRGF0ZShcIjIwMjYtMTAtMDVUMTA6MDE6MDJaXCIpO1xuICBmaW5pc2hSZXRyeSgpO1xuICBhd2FpdCBuZXcgUHJvbWlzZShyZXNvbHZlID0+IHNldEltbWVkaWF0ZShyZXNvbHZlKSk7XG4gIHRpY2soKTtcbiAgYXdhaXQgbmV3IFByb21pc2UocmVzb2x2ZSA9PiBzZXRJbW1lZGlhdGUocmVzb2x2ZSkpO1xuICBhc3NlcnQuZXF1YWwoc3RhcnRzLCAxLCBcIm5vIGNhdGNoLXVwIG9yIGR1cGxpY2F0ZSBkYWlseSBzdGFydHNcIik7XG59KTtcblxudGVzdChcIm9sZCBpbnRlcnZhbC1vbmx5IGNvbmZpZ3MgcmV0YWluIGludGVydmFsIGJlaGF2aW9yIGFuZCBzYWZlIGRhaWx5IGRlZmF1bHRzXCIsICgpID0+IHtcbiAgY29uc3Qgbm9ybWFsaXplZCA9IG5vcm1hbGl6ZUF1dG9QcmludENvbmZpZyh7XG4gICAgZW5hYmxlZDogdHJ1ZSxcbiAgICBzY2hlZHVsZUhvdXJzOiA0LFxuICAgIHNvdXJjZVN0YXR1c0lkczogW1wic291cmNlXCJdLFxuICAgIGRyeVJ1bjogdHJ1ZSxcbiAgfSk7XG5cbiAgYXNzZXJ0LmVxdWFsKG5vcm1hbGl6ZWQuc2NoZWR1bGVNb2RlLCBcImludGVydmFsXCIpO1xuICBhc3NlcnQuZXF1YWwobm9ybWFsaXplZC5zY2hlZHVsZUhvdXJzLCA0KTtcbiAgYXNzZXJ0LmRlZXBFcXVhbChub3JtYWxpemVkLmRhaWx5VGltZXMsIFtcIjA2OjAwXCJdKTtcbiAgYXNzZXJ0LmVxdWFsKG5vcm1hbGl6ZWQuZHJ5UnVuLCB0cnVlKTtcbn0pO1xuXG50ZXN0KFwiZGFpbHkgY29uZmlnIG5vcm1hbGl6ZXMgdmFsaWQgdW5pcXVlIHRpbWVzIGFuZCBjYXBzIGF0IHR3ZWx2ZVwiLCAoKSA9PiB7XG4gIGNvbnN0IG5vcm1hbGl6ZWQgPSBub3JtYWxpemVBdXRvUHJpbnRDb25maWcoe1xuICAgIHNjaGVkdWxlTW9kZTogXCJkYWlseVwiLFxuICAgIGRhaWx5VGltZXM6IFtcbiAgICAgIFwiMjM6NTlcIixcbiAgICAgIFwiMDA6MDBcIixcbiAgICAgIFwiMTI6MzBcIixcbiAgICAgIFwiMTI6MzBcIixcbiAgICAgIFwiYmFkXCIsXG4gICAgICAuLi5BcnJheS5mcm9tKHsgbGVuZ3RoOiAxMiB9LCAoXywgaW5kZXgpID0+IGAke1N0cmluZyhpbmRleCkucGFkU3RhcnQoMiwgXCIwXCIpfToxNWApLFxuICAgIF0sXG4gIH0pO1xuXG4gIGFzc2VydC5lcXVhbChub3JtYWxpemVkLnNjaGVkdWxlTW9kZSwgXCJkYWlseVwiKTtcbiAgYXNzZXJ0LmVxdWFsKG5vcm1hbGl6ZWQuZGFpbHlUaW1lcy5sZW5ndGgsIDEyKTtcbiAgYXNzZXJ0LmRlZXBFcXVhbChub3JtYWxpemVkLmRhaWx5VGltZXMsIFtcbiAgICBcIjAwOjAwXCIsXG4gICAgXCIwMDoxNVwiLFxuICAgIFwiMDE6MTVcIixcbiAgICBcIjAyOjE1XCIsXG4gICAgXCIwMzoxNVwiLFxuICAgIFwiMDQ6MTVcIixcbiAgICBcIjA1OjE1XCIsXG4gICAgXCIwNjoxNVwiLFxuICAgIFwiMDc6MTVcIixcbiAgICBcIjA4OjE1XCIsXG4gICAgXCIwOToxNVwiLFxuICAgIFwiMTA6MTVcIixcbiAgXSk7XG59KTtcblxudGVzdChcImludmFsaWQgb3IgbWlzc2luZyBkYWlseSB0aW1lcyBmYWxsIGJhY2sgdG8gMDY6MDBcIiwgKCkgPT4ge1xuICBhc3NlcnQuZGVlcEVxdWFsKFxuICAgIG5vcm1hbGl6ZUF1dG9QcmludENvbmZpZyh7IHNjaGVkdWxlTW9kZTogXCJkYWlseVwiLCBkYWlseVRpbWVzOiBbXCIyNTowMFwiLCBcIjE6MDBcIl0gfSlcbiAgICAgIC5kYWlseVRpbWVzLFxuICAgIFtcIjA2OjAwXCJdLFxuICApO1xuICBhc3NlcnQuZGVlcEVxdWFsKERFRkFVTFRfQVVUT19QUklOVF9DT05GSUcuZGFpbHlUaW1lcywgW1wiMDY6MDBcIl0pO1xufSk7XG5cbnRlc3QoXCJkYWlseSBtb2RlIHN1cHBvcnRzIG11bHRpcGxlIHRpbWVzIGFuZCBkb2VzIG5vdCBjYXRjaCB1cCBhbiBvbGQgc2xvdFwiLCAoKSA9PiB7XG4gIC8vIEphbnVhcnkgaXMgc3RhbmRhcmQgdGltZTogMDY6MDAgRVQgPSAxMTowMFogYW5kIDEyOjMwIEVUID0gMTc6MzBaLlxuICBjb25zdCBtb3JuaW5nID0gbmV3IERhdGUoXCIyMDI0LTAxLTE1VDExOjAwOjAwLjAwMFpcIik7XG4gIGNvbnN0IGFmdGVybm9vbiA9IG5ldyBEYXRlKFwiMjAyNC0wMS0xNVQxNzozMDowMC4wMDBaXCIpO1xuICBhc3NlcnQuZXF1YWwoY3VycmVudERhaWx5U2xvdEtleShtb3JuaW5nLCBbXCIwNjowMFwiLCBcIjEyOjMwXCJdKSwgXCIyMDI0LTAxLTE1VDA2OjAwXCIpO1xuICBhc3NlcnQuZXF1YWwoXG4gICAgaXNEYWlseVNjaGVkdWxlRHVlKGFmdGVybm9vbiwgW1wiMDY6MDBcIiwgXCIxMjozMFwiXSwgbW9ybmluZyksXG4gICAgdHJ1ZSxcbiAgKTtcbiAgYXNzZXJ0LmVxdWFsKFxuICAgIGlzRGFpbHlTY2hlZHVsZUR1ZShcbiAgICAgIG5ldyBEYXRlKFwiMjAyNC0wMS0xNVQxNzozMTowMC4wMDBaXCIpLFxuICAgICAgW1wiMDY6MDBcIiwgXCIxMjozMFwiXSxcbiAgICAgIG1vcm5pbmcsXG4gICAgKSxcbiAgICBmYWxzZSxcbiAgKTtcbiAgLy8gQSBjaGVjayBhdCAxMjozMSBjYW5ub3QgY2F0Y2ggdXAgdGhlIDEyOjMwIHNsb3QuXG4gIGFzc2VydC5lcXVhbChjdXJyZW50RGFpbHlTbG90S2V5KG5ldyBEYXRlKFwiMjAyNC0wMS0xNVQxNzozMTowMC4wMDBaXCIpLCBbXCIxMjozMFwiXSksIG51bGwpO1xufSk7XG5cbnRlc3QoXCJtaWRuaWdodCBkYWlseSBzbG90cyB1c2UgdGhlIEVhc3Rlcm4gY2FsZW5kYXIgZGF0ZVwiLCAoKSA9PiB7XG4gIGNvbnN0IHRvZGF5TWlkbmlnaHQgPSBuZXcgRGF0ZShcIjIwMjQtMDEtMTVUMDU6MDA6MDAuMDAwWlwiKTtcbiAgY29uc3QgeWVzdGVyZGF5TWlkbmlnaHQgPSBuZXcgRGF0ZShcIjIwMjQtMDEtMTRUMDU6MDA6MDAuMDAwWlwiKTtcbiAgYXNzZXJ0LmVxdWFsKGVhc3Rlcm5Mb2NhbE1pbnV0ZSh0b2RheU1pZG5pZ2h0KS5zbG90S2V5LCBcIjIwMjQtMDEtMTVUMDA6MDBcIik7XG4gIGFzc2VydC5lcXVhbChpc0RhaWx5U2NoZWR1bGVEdWUodG9kYXlNaWRuaWdodCwgW1wiMDA6MDBcIl0sIHllc3RlcmRheU1pZG5pZ2h0KSwgdHJ1ZSk7XG4gIGFzc2VydC5lcXVhbChpc0RhaWx5U2NoZWR1bGVEdWUodG9kYXlNaWRuaWdodCwgW1wiMDA6MDBcIl0sIHRvZGF5TWlkbmlnaHQpLCBmYWxzZSk7XG59KTtcblxudGVzdChcIkRTVCBzcHJpbmctZm9yd2FyZCBza2lwcyBub25leGlzdGVudCB0aW1lc1wiLCAoKSA9PiB7XG4gIC8vIDAyOjMwIG5ldmVyIG9jY3VycyBvbiB0aGlzIEVhc3Rlcm4gZGF0ZTsgMDc6MzBaIGlzIDAzOjMwIEVEVC5cbiAgY29uc3Qgc3ByaW5nRm9yd2FyZCA9IG5ldyBEYXRlKFwiMjAyNC0wMy0xMFQwNzozMDowMC4wMDBaXCIpO1xuICBhc3NlcnQuZXF1YWwoZWFzdGVybkxvY2FsTWludXRlKHNwcmluZ0ZvcndhcmQpLnRpbWUsIFwiMDM6MzBcIik7XG4gIGFzc2VydC5lcXVhbChjdXJyZW50RGFpbHlTbG90S2V5KHNwcmluZ0ZvcndhcmQsIFtcIjAyOjMwXCJdKSwgbnVsbCk7XG59KTtcblxudGVzdChcIkRTVCBmYWxsLWJhY2sgcmVwZWF0ZWQgbG9jYWwgaG91ciBpcyBvbmUgZHVyYWJsZSBzbG90XCIsICgpID0+IHtcbiAgLy8gMDE6MzAgb2NjdXJzIGF0IGJvdGggMDU6MzBaIChFRFQpIGFuZCAwNjozMFogKEVTVCkuXG4gIGNvbnN0IGZpcnN0T2NjdXJyZW5jZSA9IG5ldyBEYXRlKFwiMjAyNC0xMS0wM1QwNTozMDowMC4wMDBaXCIpO1xuICBjb25zdCByZXBlYXRlZE9jY3VycmVuY2UgPSBuZXcgRGF0ZShcIjIwMjQtMTEtMDNUMDY6MzA6MDAuMDAwWlwiKTtcbiAgYXNzZXJ0LmVxdWFsKGVhc3Rlcm5Mb2NhbE1pbnV0ZShmaXJzdE9jY3VycmVuY2UpLnNsb3RLZXksIFwiMjAyNC0xMS0wM1QwMTozMFwiKTtcbiAgYXNzZXJ0LmVxdWFsKGVhc3Rlcm5Mb2NhbE1pbnV0ZShyZXBlYXRlZE9jY3VycmVuY2UpLnNsb3RLZXksIFwiMjAyNC0xMS0wM1QwMTozMFwiKTtcbiAgYXNzZXJ0LmVxdWFsKGlzRGFpbHlTY2hlZHVsZUR1ZShmaXJzdE9jY3VycmVuY2UsIFtcIjAxOjMwXCJdLCBudWxsKSwgdHJ1ZSk7XG4gIGFzc2VydC5lcXVhbChpc0RhaWx5U2NoZWR1bGVEdWUocmVwZWF0ZWRPY2N1cnJlbmNlLCBbXCIwMTozMFwiXSwgZmlyc3RPY2N1cnJlbmNlKSwgZmFsc2UpO1xufSk7XG5cbnRlc3QoXCJEU1QgZmFsbC1iYWNrIG11bHRpcGxlIHRpbWVzIGRvIG5vdCByZXJ1biBhbiBlYXJsaWVyIHRpbWVcIiwgKCkgPT4ge1xuICBjb25zdCBmaXJzdDAxMzAgPSBuZXcgRGF0ZShcIjIwMjQtMTEtMDNUMDU6MzA6MDAuMDAwWlwiKTtcbiAgY29uc3QgZmlyc3QwMTQ1ID0gbmV3IERhdGUoXCIyMDI0LTExLTAzVDA1OjQ1OjAwLjAwMFpcIik7XG4gIGNvbnN0IHNlY29uZDAxMzAgPSBuZXcgRGF0ZShcIjIwMjQtMTEtMDNUMDY6MzA6MDAuMDAwWlwiKTtcbiAgY29uc3Qgc2Vjb25kMDE0NSA9IG5ldyBEYXRlKFwiMjAyNC0xMS0wM1QwNjo0NTowMC4wMDBaXCIpO1xuXG4gIGFzc2VydC5lcXVhbChpc0RhaWx5U2NoZWR1bGVEdWUoZmlyc3QwMTMwLCBbXCIwMTozMFwiLCBcIjAxOjQ1XCJdLCBudWxsKSwgdHJ1ZSk7XG4gIGFzc2VydC5lcXVhbChpc0RhaWx5U2NoZWR1bGVEdWUoZmlyc3QwMTQ1LCBbXCIwMTozMFwiLCBcIjAxOjQ1XCJdLCBmaXJzdDAxMzApLCB0cnVlKTtcbiAgLy8gVGhlIGxhdGVzdCBwZXJzaXN0ZWQgZmlyc3Qtb2NjdXJyZW5jZSBzbG90IGlzIDAxOjQ1LCBzbyB0aGUgcmVwZWF0ZWRcbiAgLy8gMDE6MzAgbXVzdCBub3QgcnVuIGFmdGVyIGEgcmVzdGFydCBvciBhbiBpbi1wcm9jZXNzIHBvbGwuXG4gIGFzc2VydC5lcXVhbChpc0RhaWx5U2NoZWR1bGVEdWUoc2Vjb25kMDEzMCwgW1wiMDE6MzBcIiwgXCIwMTo0NVwiXSwgZmlyc3QwMTQ1KSwgZmFsc2UpO1xuICBhc3NlcnQuZXF1YWwoaXNEYWlseVNjaGVkdWxlRHVlKHNlY29uZDAxNDUsIFtcIjAxOjMwXCIsIFwiMDE6NDVcIl0sIGZpcnN0MDE0NSksIGZhbHNlKTtcbn0pO1xuXG50ZXN0KFwiZGFpbHkgZGVkdXAgc3Vydml2ZXMgcmVzdGFydCB1c2luZyB0aGUgcGVyc2lzdGVkIHNjaGVkdWxlZCBzdGFydFwiLCAoKSA9PiB7XG4gIGNvbnN0IHBlcnNpc3RlZFJ1biA9IG5ldyBEYXRlKFwiMjAyNC0wNi0xNVQxMDowMDo0Mi4wMDBaXCIpO1xuICBjb25zdCBzYW1lTWludXRlQWZ0ZXJSZXN0YXJ0ID0gbmV3IERhdGUoXCIyMDI0LTA2LTE1VDEwOjAwOjU5LjAwMFpcIik7XG4gIGFzc2VydC5lcXVhbChcbiAgICBpc0RhaWx5U2NoZWR1bGVEdWUoc2FtZU1pbnV0ZUFmdGVyUmVzdGFydCwgW1wiMDY6MDBcIl0sIHBlcnNpc3RlZFJ1biksXG4gICAgZmFsc2UsXG4gICk7XG4gIGFzc2VydC5lcXVhbChBVVRPX1BSSU5UX1RJTUVfWk9ORSwgXCJBbWVyaWNhL05ld19Zb3JrXCIpO1xuICBhc3NlcnQuZXF1YWwoQVVUT19QUklOVF9DSEVDS19JTlRFUlZBTF9NUywgNjBfMDAwKTtcbn0pOyIsICIvKiogUmV0cnkgSS9PIG11c3Qgbm90IGhvbGQgdGhlIGRhaWx5LXNsb3QgY2hlY2sncyBpbi1wcm9jZXNzIGd1YXJkLiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGluZGVwZW5kZW50VGlja3Moc2NoZWR1bGU6ICgpID0+IFByb21pc2U8dm9pZD4sIHJldHJ5OiAoKSA9PiBQcm9taXNlPHZvaWQ+LCBlcnJvcjogKGVycjogdW5rbm93bikgPT4gdm9pZCkge1xuICBsZXQgc2NoZWR1bGluZyA9IGZhbHNlLCByZXRyeWluZyA9IGZhbHNlO1xuICByZXR1cm4gKCkgPT4ge1xuICAgIGlmICghc2NoZWR1bGluZykge1xuICAgICAgc2NoZWR1bGluZyA9IHRydWU7XG4gICAgICB2b2lkIHNjaGVkdWxlKCkuY2F0Y2goZXJyb3IpLmZpbmFsbHkoKCkgPT4geyBzY2hlZHVsaW5nID0gZmFsc2U7IH0pO1xuICAgIH1cbiAgICBpZiAoIXJldHJ5aW5nKSB7XG4gICAgICByZXRyeWluZyA9IHRydWU7XG4gICAgICB2b2lkIHJldHJ5KCkuY2F0Y2goZXJyb3IpLmZpbmFsbHkoKCkgPT4geyByZXRyeWluZyA9IGZhbHNlOyB9KTtcbiAgICB9XG4gIH07XG59XG4iLCAiLyoqXG4gKiBQdXJlIGF1dG8tcHJpbnQgY29uZmlndXJhdGlvbiB2YWxpZGF0aW9uIGFuZCBub3JtYWxpemF0aW9uLlxuICpcbiAqIEtlZXAgdGhpcyBtb2R1bGUgZnJlZSBvZiBkYXRhYmFzZSBpbXBvcnRzIHNvIHNjaGVkdWxlIGJlaGF2aW9yIGNhbiBiZVxuICogdGVzdGVkIG9mZmxpbmUgYW5kIG9sZCBhcHBfc2V0dGluZ3Mgcm93cyBjYW4gYmUgdXBncmFkZWQgb24gcmVhZC5cbiAqL1xuXG5leHBvcnQgY29uc3QgQVVUT19QUklOVF9TQ0hFRFVMRV9NT0RFUyA9IFtcImludGVydmFsXCIsIFwiZGFpbHlcIl0gYXMgY29uc3Q7XG5leHBvcnQgdHlwZSBBdXRvUHJpbnRTY2hlZHVsZU1vZGUgPSAodHlwZW9mIEFVVE9fUFJJTlRfU0NIRURVTEVfTU9ERVMpW251bWJlcl07XG5cbmV4cG9ydCBjb25zdCBERUZBVUxUX0RBSUxZX1RJTUVTID0gW1wiMDY6MDBcIl0gYXMgY29uc3Q7XG5leHBvcnQgY29uc3QgTUFYX0RBSUxZX1RJTUVTID0gMTI7XG5leHBvcnQgY29uc3QgREFJTFlfVElNRV9QQVRURVJOID0gL14oPzpbMDFdWzAtOV18MlswLTNdKTpbMC01XVswLTldJC87XG5cbmV4cG9ydCBpbnRlcmZhY2UgQ2F0ZWdvcnlNYXBwaW5nIHtcbiAgLyoqIERlY29yYXRpb24gY2F0ZWdvcnkvZ3JvdXAgbGFiZWwgdXNlZCBmb3IgYSBwb3N0LXByaW50IGRlc3RpbmF0aW9uLiAqL1xuICBjYXRlZ29yeTogc3RyaW5nO1xuICAvKiogUHJpbnRhdm8gc3RhdHVzIHRvIG1vdmUgdGhlIG9yZGVyIHRvIGFmdGVyIGEgc3VjY2Vzc2Z1bCBwcmludC4gKi9cbiAgc3RhdHVzSWQ6IHN0cmluZztcbiAgc3RhdHVzTmFtZTogc3RyaW5nO1xufVxuXG5leHBvcnQgdHlwZSBBdXRvUHJpbnRSb3V0aW5nTW9kZSA9IFwic2ltcGxlXCIgfCBcImNvbmRpdGlvbmFsXCI7XG5leHBvcnQgdHlwZSBBdXRvUHJpbnREZWNvcmF0aW9uID0gXCJhbnlcIiB8IFwicHJpbnRcIiB8IFwiaGVhdFwiIHwgXCJlbWJyb2lkZXJ5XCIgfCBcInNhbXBsZXNcIiB8IFwibWl4ZWRcIjtcblxuZXhwb3J0IGludGVyZmFjZSBBdXRvUHJpbnRSb3V0aW5nUnVsZSB7XG4gIHNvdXJjZVN0YXR1c0lkcz86IHN0cmluZ1tdO1xuICByZXF1aXJlZE1ldGhvZHM/OiAoXCJwcmludFwiIHwgXCJlbWJyb2lkZXJ5XCIgfCBcImhlYXRcIilbXTtcbiAgbWVyY2hDYXRlZ29yeUFjdGlvbj86IFwibm9uZVwiIHwgXCJldmlkZW5jZVwiIHwgXCJhbGxfbGluZXNcIjtcbiAgaWQ6IHN0cmluZztcbiAgZW5hYmxlZDogYm9vbGVhbjtcbiAgZGVjb3JhdGlvbjogQXV0b1ByaW50RGVjb3JhdGlvbjtcbiAgZHVlQ29tcGFyYXRvcjogXCJtb3JlX3RoYW5cIiB8IFwiYXRfbW9zdFwiIHwgbnVsbDtcbiAgZHVlQnVzaW5lc3NEYXlzOiBudW1iZXIgfCBudWxsO1xuICBuaWNrbmFtZUtleXdvcmRzOiBzdHJpbmdbXSB8IG51bGw7XG4gIHN0YXR1c0lkOiBzdHJpbmc7XG4gIHN0YXR1c05hbWU6IHN0cmluZztcbn1cblxuZXhwb3J0IGludGVyZmFjZSBBdXRvUHJpbnRDb25maWcge1xuICByZXRyeURlbGF5c01pbnV0ZXM6IG51bWJlcltdO1xuICBlbmFibGVkOiBib29sZWFuO1xuICAvKiogV2hpY2ggb25lIHNjaGVkdWxlIGlzIGFjdGl2ZTogaW50ZXJ2YWwgb3IgZGFpbHkuICovXG4gIHNjaGVkdWxlTW9kZTogQXV0b1ByaW50U2NoZWR1bGVNb2RlO1xuICAvKiogSG91cnMgYmV0d2VlbiBzY2hlZHVsZWQgcnVucyAoMVx1MjAxMzI0KSBpbiBpbnRlcnZhbCBtb2RlLiAqL1xuICBzY2hlZHVsZUhvdXJzOiBudW1iZXI7XG4gIC8qKiBFYXN0ZXJuIGxvY2FsIHRpbWVzIGF0IHdoaWNoIGRhaWx5IG1vZGUgbWF5IHJ1biAobWF4aW11bSAxMikuICovXG4gIGRhaWx5VGltZXM6IHN0cmluZ1tdO1xuICAvKiogUHJpbnRhdm8gc3RhdHVzIGlkcyB0aGUgZW5naW5lIHB1bGxzIG9yZGVycyBmcm9tLiAqL1xuICBzb3VyY2VTdGF0dXNJZHM6IHN0cmluZ1tdO1xuICAvKiogU3RhdHVzIHNldCBvbiBhbiBvcmRlciB3aGVuIGl0cyBwcmludCBmYWlscyAobnVsbCA9IGxlYXZlIGFsb25lKS4gKi9cbiAgZXJyb3JTdGF0dXNJZDogc3RyaW5nIHwgbnVsbDtcbiAgZXJyb3JTdGF0dXNOYW1lOiBzdHJpbmcgfCBudWxsO1xuICAvKiogUHJpbnROb2RlIHByaW50ZXIgZm9yIHdvcmtvcmRlcnMuICovXG4gIHByaW50ZXJJZDogc3RyaW5nIHwgbnVsbDtcbiAgcHJpbnRlck5hbWU6IHN0cmluZyB8IG51bGw7XG4gIGNvcGllczogbnVtYmVyO1xuICAvKiogU2ltdWxhdGUgcnVucyB3aXRob3V0IHNlbmRpbmcgYW55dGhpbmcgdG8gUHJpbnROb2RlLiAqL1xuICBkcnlSdW46IGJvb2xlYW47XG4gIC8qKiBIaWRlIFByaW50YXZvIGF0dGFjaG1lbnQvbW9ja3VwIGJsb2NrcyBmcm9tIGF1dG8tcHJpbnRlZCB3b3Jrb3JkZXJzLiAqL1xuICBleGNsdWRlQXR0YWNobWVudHM6IGJvb2xlYW47XG4gIGNvdmVyU2hlZXQ/OiBib29sZWFuO1xuICAvKiogRGVjb3JhdGlvbiBjYXRlZ29yeS9ncm91cCBcdTIxOTIgcG9zdC1wcmludCB0YXJnZXQgc3RhdHVzLiAqL1xuICBjYXRlZ29yeU1hcHBpbmdzOiBDYXRlZ29yeU1hcHBpbmdbXTtcbiAgLyoqIFNlbGVjdHMgZWl0aGVyIGxlZ2FjeSBtYXBwaW5ncyBvciB0aGUgaW5kZXBlbmRlbnQsIHByaW9yaXRpemVkIHJ1bGUgbGlzdC4gKi9cbiAgcm91dGluZ01vZGU6IEF1dG9QcmludFJvdXRpbmdNb2RlO1xuICByb3V0aW5nUnVsZXM6IEF1dG9QcmludFJvdXRpbmdSdWxlW107XG59XG5cbmV4cG9ydCBjb25zdCBERUZBVUxUX0FVVE9fUFJJTlRfQ09ORklHOiBBdXRvUHJpbnRDb25maWcgPSB7XG4gIHJldHJ5RGVsYXlzTWludXRlczogWzIsIDEwLCAzMF0sXG4gIGVuYWJsZWQ6IGZhbHNlLFxuICBzY2hlZHVsZU1vZGU6IFwiaW50ZXJ2YWxcIixcbiAgc2NoZWR1bGVIb3VyczogNixcbiAgZGFpbHlUaW1lczogWy4uLkRFRkFVTFRfREFJTFlfVElNRVNdLFxuICBzb3VyY2VTdGF0dXNJZHM6IFtdLFxuICBlcnJvclN0YXR1c0lkOiBudWxsLFxuICBlcnJvclN0YXR1c05hbWU6IG51bGwsXG4gIHByaW50ZXJJZDogbnVsbCxcbiAgcHJpbnRlck5hbWU6IG51bGwsXG4gIGNvcGllczogMSxcbiAgZHJ5UnVuOiB0cnVlLFxuICBleGNsdWRlQXR0YWNobWVudHM6IHRydWUsXG4gIGNvdmVyU2hlZXQ6IHRydWUsXG4gIGNhdGVnb3J5TWFwcGluZ3M6IFtdLFxuICByb3V0aW5nTW9kZTogXCJzaW1wbGVcIixcbiAgcm91dGluZ1J1bGVzOiBbXSxcbn07XG5cbmNvbnN0IERFQ09SQVRJT05TID0gbmV3IFNldChbXCJhbnlcIiwgXCJwcmludFwiLCBcImhlYXRcIiwgXCJlbWJyb2lkZXJ5XCIsIFwic2FtcGxlc1wiLCBcIm1peGVkXCJdKTtcbmNvbnN0IENPTVBBUkFUT1JTID0gbmV3IFNldChbXCJtb3JlX3RoYW5cIiwgXCJhdF9tb3N0XCJdKTtcblxuZXhwb3J0IGZ1bmN0aW9uIGlzVmFsaWRBdXRvUHJpbnRSb3V0aW5nUnVsZSh2YWx1ZTogdW5rbm93bik6IHZhbHVlIGlzIEF1dG9QcmludFJvdXRpbmdSdWxlIHtcbiAgaWYgKCF2YWx1ZSB8fCB0eXBlb2YgdmFsdWUgIT09IFwib2JqZWN0XCIpIHJldHVybiBmYWxzZTtcbiAgY29uc3QgciA9IHZhbHVlIGFzIFBhcnRpYWw8QXV0b1ByaW50Um91dGluZ1J1bGU+O1xuICBpZiAoci5zb3VyY2VTdGF0dXNJZHMgIT0gbnVsbCAmJiAoIUFycmF5LmlzQXJyYXkoci5zb3VyY2VTdGF0dXNJZHMpIHx8IHIuc291cmNlU3RhdHVzSWRzLnNvbWUocyA9PiB0eXBlb2YgcyAhPT0gXCJzdHJpbmdcIiB8fCAhcykpKSByZXR1cm4gZmFsc2U7XG4gIGlmIChyLnJlcXVpcmVkTWV0aG9kcyAhPSBudWxsICYmICghQXJyYXkuaXNBcnJheShyLnJlcXVpcmVkTWV0aG9kcykgfHwgci5yZXF1aXJlZE1ldGhvZHMuc29tZShzID0+ICFbXCJwcmludFwiLCBcImVtYnJvaWRlcnlcIiwgXCJoZWF0XCJdLmluY2x1ZGVzKHMpKSkpIHJldHVybiBmYWxzZTtcbiAgaWYgKHIubWVyY2hDYXRlZ29yeUFjdGlvbiAhPSBudWxsICYmICFbXCJub25lXCIsIFwiZXZpZGVuY2VcIiwgXCJhbGxfbGluZXNcIl0uaW5jbHVkZXMoci5tZXJjaENhdGVnb3J5QWN0aW9uKSkgcmV0dXJuIGZhbHNlO1xuICBpZiAoci5tZXJjaENhdGVnb3J5QWN0aW9uID09PSBcImFsbF9saW5lc1wiICYmICFyLnJlcXVpcmVkTWV0aG9kcz8ubGVuZ3RoKSByZXR1cm4gZmFsc2U7XG4gIGlmIChcbiAgICB0eXBlb2Ygci5pZCAhPT0gXCJzdHJpbmdcIiB8fFxuICAgICFyLmlkIHx8XG4gICAgdHlwZW9mIHIuZW5hYmxlZCAhPT0gXCJib29sZWFuXCIgfHxcbiAgICAhREVDT1JBVElPTlMuaGFzKFN0cmluZyhyLmRlY29yYXRpb24pKSB8fFxuICAgIHR5cGVvZiByLnN0YXR1c0lkICE9PSBcInN0cmluZ1wiIHx8XG4gICAgIXIuc3RhdHVzSWQgfHxcbiAgICB0eXBlb2Ygci5zdGF0dXNOYW1lICE9PSBcInN0cmluZ1wiXG4gICkgcmV0dXJuIGZhbHNlO1xuICBpZiAoKHIuZHVlQ29tcGFyYXRvciA9PSBudWxsKSAhPT0gKHIuZHVlQnVzaW5lc3NEYXlzID09IG51bGwpKSByZXR1cm4gZmFsc2U7XG4gIGlmIChcbiAgICByLmR1ZUNvbXBhcmF0b3IgIT0gbnVsbCAmJlxuICAgICghQ09NUEFSQVRPUlMuaGFzKHIuZHVlQ29tcGFyYXRvcikgfHxcbiAgICAgICFOdW1iZXIuaXNJbnRlZ2VyKHIuZHVlQnVzaW5lc3NEYXlzKSB8fFxuICAgICAgKHIuZHVlQnVzaW5lc3NEYXlzIGFzIG51bWJlcikgPCAwKVxuICApIHJldHVybiBmYWxzZTtcbiAgcmV0dXJuIChcbiAgICByLm5pY2tuYW1lS2V5d29yZHMgPT0gbnVsbCB8fFxuICAgIChBcnJheS5pc0FycmF5KHIubmlja25hbWVLZXl3b3JkcykgJiZcbiAgICAgIHIubmlja25hbWVLZXl3b3Jkcy5sZW5ndGggPD0gMjAgJiZcbiAgICAgIHIubmlja25hbWVLZXl3b3Jkcy5ldmVyeShcbiAgICAgICAgKHdvcmQpID0+IHR5cGVvZiB3b3JkID09PSBcInN0cmluZ1wiICYmIHdvcmQudHJpbSgpLmxlbmd0aCA+IDAgJiYgd29yZC5sZW5ndGggPD0gNjAsXG4gICAgICApKVxuICApO1xufVxuXG5leHBvcnQgZnVuY3Rpb24gdmFsaWRhdGVBdXRvUHJpbnRSb3V0aW5nUnVsZXModmFsdWU6IHVua25vd24pOiBzdHJpbmcgfCBudWxsIHtcbiAgaWYgKCFBcnJheS5pc0FycmF5KHZhbHVlKSkgcmV0dXJuIFwiQ29uZGl0aW9uYWwgcnVsZXMgbXVzdCBiZSBhIGxpc3RcIjtcbiAgaWYgKHZhbHVlLnNvbWUoKHJ1bGUpID0+ICFpc1ZhbGlkQXV0b1ByaW50Um91dGluZ1J1bGUocnVsZSkpKSB7XG4gICAgcmV0dXJuIFwiRWFjaCBjb25kaXRpb25hbCBydWxlIG5lZWRzIGEgdmFsaWQgZGVjb3JhdGlvbiwgcGFpcmVkIGR1ZSBjb21wYXJhdG9yIGFuZCBub24tbmVnYXRpdmUgYnVzaW5lc3MtZGF5IGNvdW50LCB1cCB0byAyMCBuaWNrbmFtZSBrZXl3b3JkcywgYW5kIGEgdGFyZ2V0IHN0YXR1c1wiO1xuICB9XG4gIGNvbnN0IGlkcyA9IHZhbHVlLm1hcCgocnVsZSkgPT4gKHJ1bGUgYXMgQXV0b1ByaW50Um91dGluZ1J1bGUpLmlkKTtcbiAgaWYgKG5ldyBTZXQoaWRzKS5zaXplICE9PSBpZHMubGVuZ3RoKSByZXR1cm4gXCJDb25kaXRpb25hbCBydWxlIGlkcyBtdXN0IGJlIHVuaXF1ZVwiO1xuICByZXR1cm4gbnVsbDtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIGlzQXV0b1ByaW50U2NoZWR1bGVNb2RlKFxuICB2YWx1ZTogdW5rbm93bixcbik6IHZhbHVlIGlzIEF1dG9QcmludFNjaGVkdWxlTW9kZSB7XG4gIHJldHVybiB2YWx1ZSA9PT0gXCJpbnRlcnZhbFwiIHx8IHZhbHVlID09PSBcImRhaWx5XCI7XG59XG5cbmV4cG9ydCBmdW5jdGlvbiBpc0RhaWx5VGltZSh2YWx1ZTogdW5rbm93bik6IHZhbHVlIGlzIHN0cmluZyB7XG4gIHJldHVybiB0eXBlb2YgdmFsdWUgPT09IFwic3RyaW5nXCIgJiYgREFJTFlfVElNRV9QQVRURVJOLnRlc3QodmFsdWUpO1xufVxuXG4vKipcbiAqIE5vcm1hbGl6ZSBwZXJzaXN0ZWQgdmFsdWVzIHdpdGhvdXQgYWxsb3dpbmcgbWFsZm9ybWVkIHNldHRpbmdzIHRvIGRpc2FibGVcbiAqIHNhZmV0eSBkZWZhdWx0cy4gSW52YWxpZC9taXNzaW5nIHRpbWVzIHVzZSB0aGUgZG9jdW1lbnRlZCAwNjowMCBkZWZhdWx0O1xuICogdmFsaWQgdmFsdWVzIGFyZSBkZWR1cGxpY2F0ZWQsIHNvcnRlZCwgYW5kIGNhcHBlZCBhdCB0aGUgQVBJIG1heGltdW0uXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiBub3JtYWxpemVEYWlseVRpbWVzKHZhbHVlOiB1bmtub3duKTogc3RyaW5nW10ge1xuICBpZiAoIUFycmF5LmlzQXJyYXkodmFsdWUpKSByZXR1cm4gWy4uLkRFRkFVTFRfREFJTFlfVElNRVNdO1xuICBjb25zdCB0aW1lcyA9IFtcbiAgICAuLi5uZXcgU2V0KHZhbHVlLmZpbHRlcigoaXRlbSk6IGl0ZW0gaXMgc3RyaW5nID0+IGlzRGFpbHlUaW1lKGl0ZW0pKSksXG4gIF0uc29ydCgpO1xuICByZXR1cm4gdGltZXMubGVuZ3RoID4gMFxuICAgID8gdGltZXMuc2xpY2UoMCwgTUFYX0RBSUxZX1RJTUVTKVxuICAgIDogWy4uLkRFRkFVTFRfREFJTFlfVElNRVNdO1xufVxuXG5leHBvcnQgZnVuY3Rpb24gbm9ybWFsaXplQXV0b1ByaW50Q29uZmlnKHJhdzogdW5rbm93bik6IEF1dG9QcmludENvbmZpZyB7XG4gIGNvbnN0IHYgPSAocmF3ID8/IHt9KSBhcyBQYXJ0aWFsPEF1dG9QcmludENvbmZpZz47XG4gIGNvbnN0IGQgPSBERUZBVUxUX0FVVE9fUFJJTlRfQ09ORklHO1xuICByZXR1cm4ge1xuICAgIHJldHJ5RGVsYXlzTWludXRlczogQXJyYXkuaXNBcnJheSh2LnJldHJ5RGVsYXlzTWludXRlcykgJiYgdi5yZXRyeURlbGF5c01pbnV0ZXMubGVuZ3RoIDw9IDYgJiZcbiAgICAgIHYucmV0cnlEZWxheXNNaW51dGVzLmV2ZXJ5KG4gPT4gdHlwZW9mIG4gPT09IFwibnVtYmVyXCIgJiYgTnVtYmVyLmlzSW50ZWdlcihuKSAmJiBuID49IDEgJiYgbiA8PSAxNDQwKVxuICAgICAgPyB2LnJldHJ5RGVsYXlzTWludXRlcyBhcyBudW1iZXJbXSA6IFsuLi5kLnJldHJ5RGVsYXlzTWludXRlc10sXG4gICAgZW5hYmxlZDogdHlwZW9mIHYuZW5hYmxlZCA9PT0gXCJib29sZWFuXCIgPyB2LmVuYWJsZWQgOiBkLmVuYWJsZWQsXG4gICAgc2NoZWR1bGVNb2RlOiBpc0F1dG9QcmludFNjaGVkdWxlTW9kZSh2LnNjaGVkdWxlTW9kZSlcbiAgICAgID8gdi5zY2hlZHVsZU1vZGVcbiAgICAgIDogZC5zY2hlZHVsZU1vZGUsXG4gICAgc2NoZWR1bGVIb3VyczpcbiAgICAgIHR5cGVvZiB2LnNjaGVkdWxlSG91cnMgPT09IFwibnVtYmVyXCIgJiZcbiAgICAgIE51bWJlci5pc0ludGVnZXIodi5zY2hlZHVsZUhvdXJzKSAmJlxuICAgICAgdi5zY2hlZHVsZUhvdXJzID49IDEgJiZcbiAgICAgIHYuc2NoZWR1bGVIb3VycyA8PSAyNFxuICAgICAgICA/IHYuc2NoZWR1bGVIb3Vyc1xuICAgICAgICA6IGQuc2NoZWR1bGVIb3VycyxcbiAgICBkYWlseVRpbWVzOiBub3JtYWxpemVEYWlseVRpbWVzKHYuZGFpbHlUaW1lcyksXG4gICAgc291cmNlU3RhdHVzSWRzOiBBcnJheS5pc0FycmF5KHYuc291cmNlU3RhdHVzSWRzKVxuICAgICAgPyB2LnNvdXJjZVN0YXR1c0lkcy5maWx0ZXIoKHMpOiBzIGlzIHN0cmluZyA9PiB0eXBlb2YgcyA9PT0gXCJzdHJpbmdcIilcbiAgICAgIDogZC5zb3VyY2VTdGF0dXNJZHMsXG4gICAgZXJyb3JTdGF0dXNJZDogdHlwZW9mIHYuZXJyb3JTdGF0dXNJZCA9PT0gXCJzdHJpbmdcIiA/IHYuZXJyb3JTdGF0dXNJZCA6IG51bGwsXG4gICAgZXJyb3JTdGF0dXNOYW1lOlxuICAgICAgdHlwZW9mIHYuZXJyb3JTdGF0dXNOYW1lID09PSBcInN0cmluZ1wiID8gdi5lcnJvclN0YXR1c05hbWUgOiBudWxsLFxuICAgIHByaW50ZXJJZDogdHlwZW9mIHYucHJpbnRlcklkID09PSBcInN0cmluZ1wiID8gdi5wcmludGVySWQgOiBudWxsLFxuICAgIHByaW50ZXJOYW1lOiB0eXBlb2Ygdi5wcmludGVyTmFtZSA9PT0gXCJzdHJpbmdcIiA/IHYucHJpbnRlck5hbWUgOiBudWxsLFxuICAgIGNvcGllczpcbiAgICAgIHR5cGVvZiB2LmNvcGllcyA9PT0gXCJudW1iZXJcIiAmJlxuICAgICAgTnVtYmVyLmlzSW50ZWdlcih2LmNvcGllcykgJiZcbiAgICAgIHYuY29waWVzID49IDEgJiZcbiAgICAgIHYuY29waWVzIDw9IDEwXG4gICAgICAgID8gdi5jb3BpZXNcbiAgICAgICAgOiBkLmNvcGllcyxcbiAgICBkcnlSdW46IHR5cGVvZiB2LmRyeVJ1biA9PT0gXCJib29sZWFuXCIgPyB2LmRyeVJ1biA6IGQuZHJ5UnVuLFxuICAgIGV4Y2x1ZGVBdHRhY2htZW50czogdHJ1ZSxcbiAgICBjb3ZlclNoZWV0OiB0eXBlb2Ygdi5jb3ZlclNoZWV0ID09PSBcImJvb2xlYW5cIiA/IHYuY292ZXJTaGVldCA6IHRydWUsXG4gICAgY2F0ZWdvcnlNYXBwaW5nczogQXJyYXkuaXNBcnJheSh2LmNhdGVnb3J5TWFwcGluZ3MpXG4gICAgICA/IHYuY2F0ZWdvcnlNYXBwaW5ncy5maWx0ZXIoXG4gICAgICAgICAgKG0pOiBtIGlzIENhdGVnb3J5TWFwcGluZyA9PlxuICAgICAgICAgICAgISFtICYmXG4gICAgICAgICAgICB0eXBlb2YgbS5jYXRlZ29yeSA9PT0gXCJzdHJpbmdcIiAmJlxuICAgICAgICAgICAgbS5jYXRlZ29yeS5sZW5ndGggPiAwICYmXG4gICAgICAgICAgICB0eXBlb2YgbS5zdGF0dXNJZCA9PT0gXCJzdHJpbmdcIiAmJlxuICAgICAgICAgICAgdHlwZW9mIG0uc3RhdHVzTmFtZSA9PT0gXCJzdHJpbmdcIixcbiAgICAgICAgKVxuICAgICAgOiBkLmNhdGVnb3J5TWFwcGluZ3MsXG4gICAgcm91dGluZ01vZGU6IHYucm91dGluZ01vZGUgPT09IFwiY29uZGl0aW9uYWxcIiA/IFwiY29uZGl0aW9uYWxcIiA6IFwic2ltcGxlXCIsXG4gICAgcm91dGluZ1J1bGVzOiBBcnJheS5pc0FycmF5KHYucm91dGluZ1J1bGVzKVxuICAgICAgPyB2LnJvdXRpbmdSdWxlcy5maWx0ZXIoaXNWYWxpZEF1dG9QcmludFJvdXRpbmdSdWxlKS5tYXAoKHJ1bGUpID0+ICh7XG4gICAgICAgICAgLi4ucnVsZSxcbiAgICAgICAgICBuaWNrbmFtZUtleXdvcmRzOiBydWxlLm5pY2tuYW1lS2V5d29yZHNcbiAgICAgICAgICAgID8gWy4uLm5ldyBNYXAocnVsZS5uaWNrbmFtZUtleXdvcmRzLm1hcCgod29yZCkgPT4gW3dvcmQudHJpbSgpLnRvTG93ZXJDYXNlKCksIHdvcmQudHJpbSgpXSkpLnZhbHVlcygpXVxuICAgICAgICAgICAgOiBudWxsLFxuICAgICAgICB9KSlcbiAgICAgIDogW10sXG4gIH07XG59IiwgIi8qKlxuICogUHVyZSBkYWlseSBhdXRvLXByaW50IHNjaGVkdWxlIGhlbHBlcnMuXG4gKlxuICogRGFpbHkgc2NoZWR1bGVzIGludGVudGlvbmFsbHkgY29tcGFyZSB0aGUgY3VycmVudCBFYXN0ZXJuIGxvY2FsIG1pbnV0ZVxuICogcmF0aGVyIHRoYW4gY2FsY3VsYXRpbmcgYSBVVEMgb2Zmc2V0LiBUaGF0IGdpdmVzIHRoZSBkZXNpcmVkIERTVCBiZWhhdmlvcjpcbiAqIG5vbmV4aXN0ZW50IHNwcmluZy1mb3J3YXJkIGxvY2FsIHRpbWVzIG5ldmVyIG1hdGNoLCB3aGlsZSBib3RoIG9jY3VycmVuY2VzXG4gKiBvZiBhIHJlcGVhdGVkIGZhbGwtYmFjayBob3VyIHNoYXJlIG9uZSBkdXJhYmxlIGxvY2FsIHNsb3Qga2V5LlxuICovXG5cbmltcG9ydCB7XG4gIGlzRGFpbHlUaW1lLFxuICBub3JtYWxpemVEYWlseVRpbWVzLFxuICB0eXBlIEF1dG9QcmludENvbmZpZyxcbn0gZnJvbSBcIi4vY29uZmlnVmFsaWRhdGlvblwiO1xuXG5leHBvcnQgY29uc3QgQVVUT19QUklOVF9USU1FX1pPTkUgPSBcIkFtZXJpY2EvTmV3X1lvcmtcIjtcbmV4cG9ydCBjb25zdCBBVVRPX1BSSU5UX0NIRUNLX0lOVEVSVkFMX01TID0gNjAgKiAxMDAwO1xuXG5jb25zdCBlYXN0ZXJuRm9ybWF0dGVyID0gbmV3IEludGwuRGF0ZVRpbWVGb3JtYXQoXCJlbi1VU1wiLCB7XG4gIHRpbWVab25lOiBBVVRPX1BSSU5UX1RJTUVfWk9ORSxcbiAgeWVhcjogXCJudW1lcmljXCIsXG4gIG1vbnRoOiBcIjItZGlnaXRcIixcbiAgZGF5OiBcIjItZGlnaXRcIixcbiAgaG91cjogXCIyLWRpZ2l0XCIsXG4gIG1pbnV0ZTogXCIyLWRpZ2l0XCIsXG4gIGhvdXJDeWNsZTogXCJoMjNcIixcbn0pO1xuXG5leHBvcnQgaW50ZXJmYWNlIEVhc3Rlcm5Mb2NhbE1pbnV0ZSB7XG4gIGRhdGU6IHN0cmluZztcbiAgdGltZTogc3RyaW5nO1xuICBzbG90S2V5OiBzdHJpbmc7XG59XG5cbmZ1bmN0aW9uIGZvcm1hdHRlclBhcnRzKGRhdGU6IERhdGUpOiBSZWNvcmQ8c3RyaW5nLCBzdHJpbmc+IHtcbiAgY29uc3QgcGFydHMgPSBlYXN0ZXJuRm9ybWF0dGVyLmZvcm1hdFRvUGFydHMoZGF0ZSk7XG4gIHJldHVybiBPYmplY3QuZnJvbUVudHJpZXMoXG4gICAgcGFydHNcbiAgICAgIC5maWx0ZXIoXG4gICAgICAgIChwYXJ0KTogcGFydCBpcyBJbnRsLkRhdGVUaW1lRm9ybWF0UGFydCAmIHtcbiAgICAgICAgICB0eXBlOiBcInllYXJcIiB8IFwibW9udGhcIiB8IFwiZGF5XCIgfCBcImhvdXJcIiB8IFwibWludXRlXCI7XG4gICAgICAgIH0gPT5cbiAgICAgICAgICBwYXJ0LnR5cGUgPT09IFwieWVhclwiIHx8XG4gICAgICAgICAgcGFydC50eXBlID09PSBcIm1vbnRoXCIgfHxcbiAgICAgICAgICBwYXJ0LnR5cGUgPT09IFwiZGF5XCIgfHxcbiAgICAgICAgICBwYXJ0LnR5cGUgPT09IFwiaG91clwiIHx8XG4gICAgICAgICAgcGFydC50eXBlID09PSBcIm1pbnV0ZVwiLFxuICAgICAgKVxuICAgICAgLm1hcCgocGFydCkgPT4gW3BhcnQudHlwZSwgcGFydC52YWx1ZV0pLFxuICApO1xufVxuXG5leHBvcnQgZnVuY3Rpb24gZWFzdGVybkxvY2FsTWludXRlKGRhdGU6IERhdGUpOiBFYXN0ZXJuTG9jYWxNaW51dGUge1xuICBpZiAoTnVtYmVyLmlzTmFOKGRhdGUuZ2V0VGltZSgpKSkge1xuICAgIHRocm93IG5ldyBFcnJvcihcIkNhbm5vdCBjYWxjdWxhdGUgYW4gRWFzdGVybiBzY2hlZHVsZSBzbG90IGZvciBhbiBpbnZhbGlkIGRhdGVcIik7XG4gIH1cbiAgY29uc3QgcGFydHMgPSBmb3JtYXR0ZXJQYXJ0cyhkYXRlKTtcbiAgY29uc3QgZGF0ZVBhcnQgPSBgJHtwYXJ0cy55ZWFyfS0ke3BhcnRzLm1vbnRofS0ke3BhcnRzLmRheX1gO1xuICBjb25zdCB0aW1lID0gYCR7cGFydHMuaG91cn06JHtwYXJ0cy5taW51dGV9YDtcbiAgcmV0dXJuIHsgZGF0ZTogZGF0ZVBhcnQsIHRpbWUsIHNsb3RLZXk6IGAke2RhdGVQYXJ0fVQke3RpbWV9YCB9O1xufVxuXG4vKipcbiAqIFJldHVybnMgdGhlIGxvY2FsIHNsb3Qga2V5IG9ubHkgd2hlbiB0aGlzIGluc3RhbnQgaXMgZXhhY3RseSBvbmUgb2YgdGhlXG4gKiBjb25maWd1cmVkIHNjaGVkdWxlIG1pbnV0ZXMuIEEgc2xvdCBpcyBuZXZlciBjYXVnaHQgdXAgYWZ0ZXIgaXRzIG1pbnV0ZS5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGN1cnJlbnREYWlseVNsb3RLZXkoXG4gIG5vdzogRGF0ZSxcbiAgZGFpbHlUaW1lczogcmVhZG9ubHkgc3RyaW5nW10sXG4pOiBzdHJpbmcgfCBudWxsIHtcbiAgY29uc3QgbG9jYWwgPSBlYXN0ZXJuTG9jYWxNaW51dGUobm93KTtcbiAgY29uc3QgdGltZXMgPSBuZXcgU2V0KFxuICAgIG5vcm1hbGl6ZURhaWx5VGltZXMoZGFpbHlUaW1lcykuZmlsdGVyKCh0aW1lKSA9PiBpc0RhaWx5VGltZSh0aW1lKSksXG4gICk7XG4gIHJldHVybiB0aW1lcy5oYXMobG9jYWwudGltZSkgPyBsb2NhbC5zbG90S2V5IDogbnVsbDtcbn1cblxuLyoqXG4gKiBEZWNpZGUgd2hldGhlciBhIGRhaWx5IHJ1biBtYXkgc3RhcnQgbm93LiBgbGFzdFNjaGVkdWxlZFJ1bkF0YCBpcyByZWFkIGZyb21cbiAqIHRoZSBwZXJzaXN0ZW50IHBxX3ByaW50X3J1bnMgcm93LCBzbyB0aGUgc2FtZSBsb2NhbCBzbG90IGlzIG5vdCByZXJ1biBhZnRlclxuICogYSBwcm9jZXNzIHJlc3RhcnQgb3Igb24gdGhlIHJlcGVhdGVkIERTVCBmYWxsLWJhY2sgaG91ci5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGlzRGFpbHlTY2hlZHVsZUR1ZShcbiAgbm93OiBEYXRlLFxuICBkYWlseVRpbWVzOiByZWFkb25seSBzdHJpbmdbXSxcbiAgbGFzdFNjaGVkdWxlZFJ1bkF0OiBEYXRlIHwgbnVsbCxcbik6IGJvb2xlYW4ge1xuICBjb25zdCBzbG90S2V5ID0gY3VycmVudERhaWx5U2xvdEtleShub3csIGRhaWx5VGltZXMpO1xuICBpZiAoIXNsb3RLZXkpIHJldHVybiBmYWxzZTtcbiAgaWYgKCFsYXN0U2NoZWR1bGVkUnVuQXQpIHJldHVybiB0cnVlO1xuICAvKlxuICAgKiBMb2NhbCBzbG90IGtleXMgYXJlIElTTy1zb3J0YWJsZS4gRHVyaW5nIGZhbGwtYmFjaywgYSBydW4gYXQgdGhlIGZpcnN0XG4gICAqIDAxOjQ1IG11c3QgY29uc3VtZSB0aGUgc2Vjb25kIG9jY3VycmVuY2UncyAwMTozMCBhcyB3ZWxsIGFzIDAxOjQ1OlxuICAgKiBjb21wYXJpbmcgb25seSBmb3IgZXF1YWxpdHkgd291bGQgaW5jb3JyZWN0bHkgcmVydW4gdGhlIGVhcmxpZXIgbG9jYWxcbiAgICogdGltZS4gQSBsYXRlciBwZXJzaXN0ZWQgc2xvdCBvbiB0aGUgc2FtZSBsb2NhbCBkYXRlIG1lYW5zIHRoaXMgcGFzcyBoYXNcbiAgICogYWxyZWFkeSBwcm9ncmVzc2VkIHRocm91Z2ggdGhhdCBkYXRlJ3Mgc2NoZWR1bGUuXG4gICAqL1xuICByZXR1cm4gZWFzdGVybkxvY2FsTWludXRlKGxhc3RTY2hlZHVsZWRSdW5BdCkuc2xvdEtleSA8IHNsb3RLZXk7XG59XG5cbmV4cG9ydCBmdW5jdGlvbiBpc0RhaWx5TW9kZShjb25maWc6IFBpY2s8QXV0b1ByaW50Q29uZmlnLCBcInNjaGVkdWxlTW9kZVwiPik6IGJvb2xlYW4ge1xuICByZXR1cm4gY29uZmlnLnNjaGVkdWxlTW9kZSA9PT0gXCJkYWlseVwiO1xufSJdLAogICJtYXBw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
