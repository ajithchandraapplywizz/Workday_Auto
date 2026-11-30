/**
 * csvJobParser.mjs — Robust parser for multi-client job CSVs
 *
 * Supports flexible headers:
 * - Client ID: applywizz_id, awl_id, client_id, candidate_id, client
 * - URL: job_url, url, link, job_link
 * - Company / Role: company, role, role_title
 * Also supports headerless CSVs by auto-detecting AWL pattern and Workday URLs.
 */

import { readFile } from 'fs/promises';
import { validateWorkdayUrl } from './discovery.mjs';

function parseCSVLine(line = '') {
  const parts = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { current += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      parts.push(current.trim()); current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current.trim());
  return parts;
}

export function parseClientJobsCsvContent(content = '') {
  if (!content || typeof content !== 'string') return [];
  const lines = content.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (!lines.length) return [];

  const firstParts = parseCSVLine(lines[0]);
  const lowerFirst = firstParts.map((p) => p.toLowerCase().replace(/[^a-z0-9]/g, ''));

  let idIdx = lowerFirst.findIndex((p) => ['applywizzid', 'awlid', 'awlids', 'clientid', 'candidateid', 'client'].includes(p));
  let urlIdx = lowerFirst.findIndex((p) => ['joburl', 'url', 'link', 'joblink'].includes(p));
  let companyIdx = lowerFirst.findIndex((p) => ['company', 'companyname', 'organization'].includes(p));
  let roleIdx = lowerFirst.findIndex((p) => ['role', 'title', 'roletitle', 'jobtitle'].includes(p));

  const hasHeader = idIdx !== -1 || urlIdx !== -1;
  const dataLines = hasHeader ? lines.slice(1) : lines;

  const results = [];
  const awlGlobalRegex = /\b(AWL[-_]?\d+)\b/gi;
  const urlRegex = /https?:\/\/[^\s,"']+\.myworkdayjobs\.com[^\s,"']*/i;

  for (const line of dataLines) {
    const parts = parseCSVLine(line);
    if (!parts.length || (parts.length === 1 && !parts[0])) continue;

    let rawAwlCell = '';
    let jobUrl = '';
    let company = '';
    let roleTitle = '';

    if (hasHeader) {
      if (idIdx !== -1 && parts[idIdx]) rawAwlCell = parts[idIdx];
      if (urlIdx !== -1 && parts[urlIdx]) jobUrl = parts[urlIdx];
      if (companyIdx !== -1 && parts[companyIdx]) company = parts[companyIdx];
      if (roleIdx !== -1 && parts[roleIdx]) roleTitle = parts[roleIdx];
    }

    const awlIds = [];
    const seenAwl = new Set();
    const collectAwls = (text) => {
      if (!text) return;
      const matches = String(text).match(awlGlobalRegex) || [];
      for (const m of matches) {
        const up = m.toUpperCase();
        if (!seenAwl.has(up)) {
          seenAwl.add(up);
          awlIds.push(up);
        }
      }
    };

    if (rawAwlCell) {
      collectAwls(rawAwlCell);
      if (awlIds.length === 0 && rawAwlCell.trim()) {
        awlIds.push(rawAwlCell.trim().toUpperCase());
      }
    }

    // Auto-detect if missing or headerless
    if (awlIds.length === 0 || !jobUrl) {
      for (const part of parts) {
        if (awlIds.length === 0) {
          collectAwls(part);
        }
        if (!jobUrl) {
          const matchUrl = part.match(urlRegex);
          if (matchUrl) jobUrl = matchUrl[0];
        }
      }
    }

    if (awlIds.length > 0 && jobUrl) {
      const cleanUrl = jobUrl.replace(/[)\].,;]+$/g, '').trim();
      const check = validateWorkdayUrl(cleanUrl);
      if (check.valid) {
        for (const awlId of awlIds) {
          results.push({
            applywizzId: awlId,
            jobUrl: cleanUrl,
            company: company || undefined,
            roleTitle: roleTitle || undefined,
          });
        }
      }
    }
  }

  return results;
}

export async function readClientJobsCsvFile(filePath, { minClients = 1 } = {}) {
  const content = await readFile(filePath, 'utf-8');
  const tasks = parseClientJobsCsvContent(content);
  if (minClients > 1) {
    const { qualifying } = groupAndFilterByMinClients(tasks, minClients);
    return qualifying;
  }
  return tasks;
}

/**
 * Group CSV tasks by canonical job URL and filter for links appearing for >= minClients.
 * @param {Array<{ applywizzId: string, jobUrl: string }>} tasks
 * @param {number} minClients
 */
export function groupAndFilterByMinClients(tasks = [], minClients = 30) {
  const normalize = (u = '') => {
    return String(u || '').trim()
      .replace(/\/(apply(\/.*)?|applicationSubmitted(\/.*)?|jobTasks(\/.*)?)$/i, '')
      .replace(/%2C/gi, ',');
  };

  const groups = new Map();
  for (const t of tasks) {
    const normUrl = normalize(t.jobUrl);
    if (!groups.has(normUrl)) {
      groups.set(normUrl, []);
    }
    groups.get(normUrl).push(t);
  }

  const qualifying = [];
  const linkStats = [];

  for (const [normUrl, clientTasks] of groups.entries()) {
    const count = clientTasks.length;
    linkStats.push({
      jobUrl: normUrl,
      clientCount: count,
      meetsThreshold: count >= minClients,
    });
    if (count >= minClients) {
      qualifying.push(...clientTasks);
    }
  }

  // Sort descending by client count
  linkStats.sort((a, b) => b.clientCount - a.clientCount);

  return {
    qualifying: qualifying.length ? qualifying : (minClients <= 1 ? tasks : []),
    groups,
    linkStats,
    totalOriginalTasks: tasks.length,
    totalUniqueLinks: groups.size,
    qualifyingLinksCount: linkStats.filter((s) => s.meetsThreshold).length,
    qualifyingTasksCount: qualifying.length,
  };
}
