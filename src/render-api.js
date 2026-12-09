// The render facade: the one supported entry point for code outside this repo
// (package export `repo-butler/render`). Its consumer is the owner-only private
// view (ADR-018), which fetches private-repo data on demand and renders it with
// the same code as the public dashboard, never persisting it.
//
// This is a CROSS-REPO CONTRACT. Renaming, removing or changing the signature of
// anything here breaks a consumer pinned to a release tag; such a change needs a
// new release tag, and render-api.d.ts must change with it (render-api.test.js
// holds the two to the same names). Everything else in src/ stays internal.

export { createClient } from './github.js';
export { toPortfolioRepo } from './report-shared.js';
export { fetchPortfolioDetails, analyzeDependencyInventory } from './report-portfolio-data.js';
export { generatePortfolioReport, generateDigestReport } from './report-portfolio.js';
export { generateLightRepoReport } from './report-repo.js';
