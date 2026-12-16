/**
 * batchReporter.mjs — Emits a Markdown + JSON dry-run report every 10 links.
 * Zero local screenshots; stores structured text telemetry only.
 */

import fs from 'node:fs';
import path from 'node:path';

export function writeTenLinkReport(results, { batchIndex, reportDir = path.resolve('reports/multi_platform') } = {}) {
  fs.mkdirSync(reportDir, { recursive: true });
  const batchStart = (batchIndex - 1) * 10 + 1;
  const batchEnd = batchStart + results.length - 1;

  const platformCounts = {};
  const statusCounts = {};
  let reachedLastStepCount = 0;

  for (const r of results) {
    platformCounts[r.platform] = (platformCounts[r.platform] || 0) + 1;
    statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;
    if (r.reachedLastStep) reachedLastStepCount += 1;
  }

  const mdLines = [
    `# Multi-Platform Dry-Run Report — Batch ${batchIndex} (Links ${batchStart}–${batchEnd})`,
    '',
    `- **Generated:** ${new Date().toISOString()}`,
    `- **Links in Batch:** ${results.length}`,
    `- **Reached Last Step (Passed):** ${reachedLastStepCount} / ${results.length}`,
    `- **Platforms:** ${Object.entries(platformCounts).map(([k, v]) => `${k}: ${v}`).join(', ')}`,
    `- **Statuses:** ${Object.entries(statusCounts).map(([k, v]) => `${k}: ${v}`).join(', ')}`,
    '',
    '| # | Platform | Status | Last Step | Attempts | Learned / Recovery | URL |',
    '|---|---|---|---|---|---|---|',
  ];

  for (const r of results) {
    const learnedStr = (r.learnedActions || []).join('; ') || '-';
    const shortUrl = String(r.url || '').slice(0, 75);
    mdLines.push(
      `| ${r.index} | ${r.platform} | ${r.status} | ${r.reachedLastStep ? 'YES' : 'NO'} | ${r.attempts} | ${learnedStr.replace(/\|/g, '/')} | ${shortUrl} |`
    );
  }

  const mdPath = path.join(reportDir, `batch_${String(batchIndex).padStart(4, '0')}.md`);
  fs.writeFileSync(mdPath, mdLines.join('\n') + '\n', 'utf8');
  return { mdPath, reachedLastStepCount, platformCounts, statusCounts };
}

export function writeCumulativeSummary(allResults, learnedStore, { reportDir = path.resolve('reports/multi_platform') } = {}) {
  fs.mkdirSync(reportDir, { recursive: true });
  const summary = {
    updatedAt: new Date().toISOString(),
    totalProcessed: allResults.length,
    reachedLastStepTotal: allResults.filter((r) => r.reachedLastStep).length,
    byPlatform: {},
    byStatus: {},
    errorStats: learnedStore?.errorStats || {},
    results: allResults,
  };

  for (const r of allResults) {
    summary.byPlatform[r.platform] = summary.byPlatform[r.platform] || { total: 0, reachedLastStep: 0 };
    summary.byPlatform[r.platform].total += 1;
    if (r.reachedLastStep) summary.byPlatform[r.platform].reachedLastStep += 1;
    summary.byStatus[r.status] = (summary.byStatus[r.status] || 0) + 1;
  }

  const jsonPath = path.join(reportDir, 'summary.json');
  fs.writeFileSync(jsonPath, JSON.stringify(summary, null, 2), 'utf8');
  return { jsonPath, summary };
}
