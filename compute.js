/**
 * cf-free-tier — Cloudflare Workers + D1 free-tier wall predictor.
 * UMD: browser global `CfFreeTier`, CommonJS export for Node and the Worker.
 * Limits verified 2026-10-17; re-verify Workers Logs around 2026-12-01.
 */
(function (root) {
  "use strict";

  var LIMITS = {
    verified: "2026-10-17",
    workers: {
      freeRequestsPerDay: 100000,
      freeCpuMsPerInvocation: 10,
      freeSubrequestsPerRequest: 50,
      paidBaseUsdPerMonth: 5,
      paidRequestsIncludedPerMonth: 10000000,
      paidRequestOveragePerMillion: 0.3,
      paidCpuMsIncludedPerMonth: 30000000,
      paidCpuMsOveragePerMillion: 0.02
    },
    d1: {
      freeReadsPerDay: 5000000,
      freeWritesPerDay: 100000,
      freeStorageGb: 5,
      freeMaxDbMb: 500,
      freeMaxDatabases: 10,
      paidReadsIncludedPerMonth: 25000000000,
      paidReadOveragePerMillion: 0.001,
      paidWritesIncludedPerMonth: 50000000,
      paidWriteOveragePerMillion: 1.0,
      paidStorageIncludedGb: 5,
      paidStorageOveragePerGbMonth: 0.75,
      freeOveragesFailSince: "2026-09-01"
    },
    notes: {
      workersLogsChange: "2026-12-01 Workers Logs moves to Cloudflare Observability pricing — re-verify then."
    }
  };

  function num(v, fallback) {
    if (v === "" || v == null) return fallback;
    var n = Number(v);
    return isFinite(n) ? n : fallback;
  }

  function daysUntilGrow(current, limit, growthPct) {
    if (current <= 0) return null;
    if (current >= limit) return 0;
    if (!growthPct || growthPct <= 0) return null; // never at constant rate
    var g = growthPct / 100;
    // current * (1+g)^n >= limit → n = log(limit/current) / log(1+g)
    return Math.ceil(Math.log(limit / current) / Math.log(1 + g));
  }

  function util(used, limit) {
    if (!limit) return null;
    return used / limit;
  }

  function helperReads(tableRows, queriesPerVisit, visitsPerDay, indexed) {
    tableRows = Math.max(0, num(tableRows, 0));
    queriesPerVisit = Math.max(0, num(queriesPerVisit, 0));
    visitsPerDay = Math.max(0, num(visitsPerDay, 0));
    var perQuery = indexed ? 1 : tableRows;
    return {
      rowsReadPerDay: perQuery * queriesPerVisit * visitsPerDay,
      rowsScannedPerQuery: perQuery,
      formula: indexed
        ? "1 × queriesPerVisit × visitsPerDay"
        : "tableRows × queriesPerVisit × visitsPerDay"
    };
  }

  function compute(input) {
    input = input || {};
    var requests = Math.max(0, num(input.requests, 0));
    var reads = Math.max(0, num(input.reads, 0));
    var writes = Math.max(0, num(input.writes, 0));
    var storageGb = Math.max(0, num(input.storageGb, 0));
    var growthPct = Math.max(0, num(input.growthPct, 0));
    var cpuMs = Math.max(0, num(input.cpuMs, 0));
    var daysPerMonth = Math.min(31, Math.max(1, num(input.daysPerMonth, 30)));
    var vpsUsd = input.vpsUsd === "" || input.vpsUsd == null ? null : Math.max(0, num(input.vpsUsd, 0));

    if (![requests, reads, writes, storageGb, growthPct, cpuMs, daysPerMonth].every(isFinite)) {
      return { status: "error", error: "all numeric inputs must be finite numbers" };
    }

    var quotas = [
      {
        id: "workers_requests",
        label: "Workers requests",
        used: requests,
        limit: LIMITS.workers.freeRequestsPerDay,
        unit: "req/day",
        kind: "daily",
        utilization: util(requests, LIMITS.workers.freeRequestsPerDay),
        daysUntilHit: daysUntilGrow(requests, LIMITS.workers.freeRequestsPerDay, growthPct)
      },
      {
        id: "d1_reads",
        label: "D1 rows read",
        used: reads,
        limit: LIMITS.d1.freeReadsPerDay,
        unit: "rows/day",
        kind: "daily",
        utilization: util(reads, LIMITS.d1.freeReadsPerDay),
        daysUntilHit: daysUntilGrow(reads, LIMITS.d1.freeReadsPerDay, growthPct)
      },
      {
        id: "d1_writes",
        label: "D1 rows written",
        used: writes,
        limit: LIMITS.d1.freeWritesPerDay,
        unit: "rows/day",
        kind: "daily",
        utilization: util(writes, LIMITS.d1.freeWritesPerDay),
        daysUntilHit: daysUntilGrow(writes, LIMITS.d1.freeWritesPerDay, growthPct)
      },
      {
        id: "d1_storage",
        label: "D1 storage (account)",
        used: storageGb,
        limit: LIMITS.d1.freeStorageGb,
        unit: "GB",
        kind: "cumulative",
        utilization: util(storageGb, LIMITS.d1.freeStorageGb),
        // storage growth: treat growthPct as daily % growth of storage used
        daysUntilHit: daysUntilGrow(storageGb, LIMITS.d1.freeStorageGb, growthPct)
      }
    ];

    quotas.forEach(function (q) {
      if (q.utilization >= 1) {
        q.status = "over";
        q.hitSummary = q.kind === "daily"
          ? "already over today — free queries fail until UTC midnight"
          : "already over free storage cap";
      } else if (q.daysUntilHit === 0) {
        q.status = "over";
        q.hitSummary = "hits today under growth";
      } else if (q.daysUntilHit != null) {
        q.status = "growing";
        q.hitSummary = "hits in ~" + q.daysUntilHit + " day(s) at " + growthPct + "%/day growth";
      } else {
        q.status = "ok";
        q.hitSummary = "ok indefinitely at this constant rate (no growth)";
      }
    });

    var ranked = quotas.slice().sort(function (a, b) {
      return b.utilization - a.utilization;
    });
    var first = ranked[0];

    // Paid monthly bill (Workers Standard + D1)
    var monthlyRequests = requests * daysPerMonth;
    var monthlyReads = reads * daysPerMonth;
    var monthlyWrites = writes * daysPerMonth;
    var monthlyCpuMs = cpuMs * monthlyRequests;

    var w = LIMITS.workers;
    var d = LIMITS.d1;
    var workersRequestOverage = Math.max(0, monthlyRequests - w.paidRequestsIncludedPerMonth);
    var workersCpuOverage = Math.max(0, monthlyCpuMs - w.paidCpuMsIncludedPerMonth);
    var workersBill =
      w.paidBaseUsdPerMonth +
      (workersRequestOverage / 1e6) * w.paidRequestOveragePerMillion +
      (workersCpuOverage / 1e6) * w.paidCpuMsOveragePerMillion;

    var d1ReadOverage = Math.max(0, monthlyReads - d.paidReadsIncludedPerMonth);
    var d1WriteOverage = Math.max(0, monthlyWrites - d.paidWritesIncludedPerMonth);
    var d1StorageOverage = Math.max(0, storageGb - d.paidStorageIncludedGb);
    var d1Bill =
      (d1ReadOverage / 1e6) * d.paidReadOveragePerMillion +
      (d1WriteOverage / 1e6) * d.paidWriteOveragePerMillion +
      d1StorageOverage * d.paidStorageOveragePerGbMonth;

    var paidTotal = workersBill + d1Bill;

    return {
      status: "ok",
      verified: LIMITS.verified,
      input: {
        requests: requests,
        reads: reads,
        writes: writes,
        storageGb: storageGb,
        growthPct: growthPct,
        cpuMs: cpuMs,
        daysPerMonth: daysPerMonth,
        vpsUsd: vpsUsd
      },
      firstToHit: {
        id: first.id,
        label: first.label,
        utilization: first.utilization,
        utilizationPct: first.utilization * 100,
        daysUntilHit: first.daysUntilHit,
        summary: first.hitSummary
      },
      quotas: quotas,
      paidMonthly: {
        currency: "USD",
        workers: {
          base: w.paidBaseUsdPerMonth,
          requestOverageUnits: workersRequestOverage,
          requestOverageUsd: (workersRequestOverage / 1e6) * w.paidRequestOveragePerMillion,
          cpuOverageUnits: workersCpuOverage,
          cpuOverageUsd: (workersCpuOverage / 1e6) * w.paidCpuMsOveragePerMillion,
          total: workersBill
        },
        d1: {
          readOverageUnits: d1ReadOverage,
          readOverageUsd: (d1ReadOverage / 1e6) * d.paidReadOveragePerMillion,
          writeOverageUnits: d1WriteOverage,
          writeOverageUsd: (d1WriteOverage / 1e6) * d.paidWriteOveragePerMillion,
          storageOverageGb: d1StorageOverage,
          storageOverageUsd: d1StorageOverage * d.paidStorageOveragePerGbMonth,
          total: d1Bill
        },
        total: paidTotal,
        vsVps: vpsUsd == null ? null : {
          vpsUsd: vpsUsd,
          paidCheaperBy: vpsUsd - paidTotal,
          note: "VPS price is user-supplied; no default VPS quotes."
        }
      },
      limits: LIMITS,
      caveats: [
        "Daily free quotas reset 00:00 UTC. Constant usage under the cap never 'runs out of days'.",
        "growthPct compounds daily usage (and storage) — use 0 if traffic is flat.",
        "D1 free overages fail until UTC midnight since " + d.freeOveragesFailSince + ".",
        LIMITS.notes.workersLogsChange,
        "CPU 10ms/invocation and 50 subrequests are per-request hard limits, not daily pools — not ranked in firstToHit."
      ]
    };
  }

  var api = { compute: compute, helperReads: helperReads, LIMITS: LIMITS };
  root.CfFreeTier = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);