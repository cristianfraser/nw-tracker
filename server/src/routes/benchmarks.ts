/** Benchmarks and the Rentabilidad comparison row (shadow portfolio). */
import { cacheKeyBenchmarkComparison } from "../cacheFamilies.js";
import { buildRequestInputsUnlessCached, HOME_GROUP_SLUG } from "../requestInputs.js";
import express from "express";
import type { BenchmarkOption } from "nw-tracker-contracts/dto";
import { benchmarkComparisonForAccount, benchmarkComparisonForGroup } from "../benchmarkComparison.js";
import { benchmarkFundSeriesHasData, getBenchmark, listBenchmarks } from "../benchmarkLevels.js";
import { db } from "../db.js";
import {
  groupHasPeriodReturns,
  isResolvablePortfolioGroupSlug,
} from "../portfolioGroupTree.js";
import { isKnownClassTabGroup } from "./shared.js";
import { requestDisplayUnit } from "../displayUnits.js";

export function registerBenchmarkRoutes(app: express.Express): void {
  app.get("/api/benchmarks", (_req, res) => {
    // A `portfolio_group` row is named by its group, and is offered only while the group exists.
    const benchmarks = listBenchmarks().flatMap((b): BenchmarkOption[] => {
      // A fund benchmark is offered only while its series has values on file (the demo holds none
      // of Fintual's): one with no series would compare against nothing.
      if (b.kind === "fund_unit" && !benchmarkFundSeriesHasData(b.series_key!)) return [];
      if (b.kind !== "portfolio_group") {
        return [
          {
            slug: b.slug,
            kind: b.kind,
            label_i18n_key: b.label_i18n_key,
            rate_pct: b.rate_pct,
            ...(b.loan ? { loan_account_id: b.loan.account_id } : {}),
            ...(b.loan?.name != null ? { label: b.loan.name } : {}),
          },
        ];
      }
      const group = db
        .prepare(`SELECT label, label_i18n_key FROM portfolio_groups WHERE slug = ?`)
        .get(b.portfolio_group_slug!) as { label: string; label_i18n_key: string | null } | undefined;
      if (!group) return [];
      return [
        {
          slug: b.slug,
          kind: b.kind,
          label_i18n_key: group.label_i18n_key,
          label: group.label,
          rate_pct: null,
        },
      ];
    });
    // The one a Rentabilidad table compares against until the person picks another.
    res.json({ benchmarks, default_benchmark: benchmarks[0]?.slug ?? null });
  });

  /**
   * `?benchmark=<slug>&unit=clp|usd` plus `account_id=<id>` or `portfolio_group=<slug>`
   * (same slug resolution as `/api/groups/:slug/consolidated-tables`). `null` body: the page
   * has no Rentabilidad table.
   */
  app.get("/api/benchmark-comparison", async (req, res) => {
    const slug = typeof req.query.benchmark === "string" ? req.query.benchmark : "";
    const benchmark = getBenchmark(slug);
    if (!benchmark) {
      res.status(400).json({ error: "unknown benchmark" });
      return;
    }
    const unit = requestDisplayUnit(req.query, { surface: "/api/benchmark-comparison" });

    if (req.query.account_id != null) {
      const id = Number(req.query.account_id);
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({ error: "invalid account_id" });
        return;
      }
      res.json(benchmarkComparisonForAccount(id, benchmark, unit));
      return;
    }

    const group = typeof req.query.portfolio_group === "string" ? req.query.portfolio_group.trim() : "";
    if (!group) {
      res.status(400).json({ error: "account_id or portfolio_group required" });
      return;
    }
    const tabSlug = isResolvablePortfolioGroupSlug(group) ? group : null;
    if (!tabSlug || !isKnownClassTabGroup(tabSlug)) {
      res.status(400).json({ error: "unknown group slug" });
      return;
    }
    if (!groupHasPeriodReturns(tabSlug)) {
      res.json(null);
      return;
    }
    if (tabSlug === HOME_GROUP_SLUG) {
      const key = cacheKeyBenchmarkComparison(`pg:${tabSlug}`, benchmark.slug, unit);
      await buildRequestInputsUnlessCached(key, ["daily", "rows", "pct"], unit);
    }
    res.json(benchmarkComparisonForGroup(tabSlug, benchmark, unit));
  });
}
