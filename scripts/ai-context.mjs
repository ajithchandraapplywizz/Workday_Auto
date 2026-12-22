#!/usr/bin/env node
/**
 * Branch-Aware AI Context Manager for Workday_Auto.
 *
 * Keeps shared master context in tracked `.ai/` files untouched, while storing
 * branch-specific context in a separate local directory outside the Git repo
 * (`~/.ai-context/Workday_Auto/`) and exposing the active branch's context in
 * `.ai/.branch-context.md` (gitignored).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const STORE_ROOT = path.join(os.homedir(), '.ai-context', 'Workday_Auto');
const BRANCHES_DIR = path.join(STORE_ROOT, 'branches');
const WORKTREES_FILE = path.join(STORE_ROOT, 'worktrees.json');

/** Run a read-only git command and return trimmed stdout, or null on failure. */
function gitRead(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return null;
  }
}

/** Resolve the current Git worktree root path (normalized). */
function getRepoRoot(startDir = process.cwd()) {
  const root = gitRead(['rev-parse', '--show-toplevel'], startDir);
  if (!root) {
    throw new Error('Not inside a Git repository.');
  }
  return path.resolve(root);
}

/** Return the current branch name, or a detached-HEAD identifier. */
function getCurrentBranch(repoRoot) {
  const branch = gitRead(['branch', '--show-current'], repoRoot);
  if (branch) return branch;
  const shortSha = gitRead(['rev-parse', '--short', 'HEAD'], repoRoot) || 'unknown';
  return `detached-${shortSha}`;
}

/** Return latest commit info for a ref (defaults to the branch ref or HEAD). */
function getHeadCommit(repoRoot, ref = 'HEAD') {
  let raw = gitRead(['log', '-1', '--format=%H|%h|%s|%cI', ref], repoRoot);
  if (!raw && ref !== 'HEAD') {
    raw = gitRead(['log', '-1', '--format=%H|%h|%s|%cI', 'HEAD'], repoRoot);
  }
  if (!raw) {
    return { hash: 'none', shortHash: 'none', subject: 'No commits', date: '' };
  }
  const [hash, shortHash, subject, date] = raw.split('|');
  return { hash, shortHash, subject, date };
}

/** Return list of dirty/untracked files from `git status --porcelain`. */
function getDirtyFiles(repoRoot) {
  const raw = gitRead(['status', '--porcelain'], repoRoot);
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean);
}

/** Convert a branch name into a safe directory name. */
function sanitizeBranchName(branch) {
  return branch.replace(/\//g, '__').replace(/[^a-zA-Z0-9._-]/g, '_');
}

function getBranchDir(branch) {
  return path.join(BRANCHES_DIR, sanitizeBranchName(branch));
}

function getActiveContextFile(repoRoot) {
  return path.join(repoRoot, '.ai', '.branch-context.md');
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonSafe(filePath, data) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function getWorktreeKey(repoRoot) {
  return path.resolve(repoRoot).toLowerCase();
}

function getLastTrackedBranch(repoRoot) {
  const map = readJsonSafe(WORKTREES_FILE, {});
  return map[getWorktreeKey(repoRoot)] || null;
}

function setLastTrackedBranch(repoRoot, branch) {
  const map = readJsonSafe(WORKTREES_FILE, {});
  map[getWorktreeKey(repoRoot)] = branch;
  writeJsonSafe(WORKTREES_FILE, map);
}

/** Build initial markdown template for a branch that has no saved context yet. */
function buildInitialTemplate(branch, commit, repoRoot) {
  const now = new Date().toISOString();
  return [
    `# Branch AI Context: \`${branch}\``,
    '',
    '> **Shared Master Context:** Always load `.ai/projectbrief.md`, `.ai/systemPatterns.md`, `.ai/techContext.md`, `AGENTS.md`, `rules.md`, and `GEMINI.md` first.',
    '> **Storage:** Saved locally outside Git in `~/.ai-context/Workday_Auto/` (never pushed to GitHub).',
    '',
    '## Branch Metadata',
    `- **Branch:** \`${branch}\``,
    `- **Last Commit:** \`${commit.shortHash}\` — ${commit.subject}`,
    `- **Last Updated:** ${now}`,
    `- **Worktree:** \`${repoRoot}\``,
    '',
    '## Branch-Specific Instructions',
    '- (Add any instructions or constraints specific to this branch here.)',
    '',
    '## Last Working Status',
    '- Initialized branch AI context.',
    '',
    '## Completed Tasks',
    '- (Record completed features/fixes on this branch.)',
    '',
    '## Pending Tasks',
    '- (Record remaining tasks for this branch.)',
    '',
    '## Bugs & Debugging Progress',
    '- (Record active bugs, root causes, and debugging notes.)',
    '',
    '## Technical Decisions',
    '- (Record branch-specific architectural or implementation decisions.)',
    '',
    '## Recent Commits',
    `- \`${commit.shortHash}\` (${commit.date || now}): ${commit.subject}`,
    '',
    '## Milestone & Uncommitted Notes',
    '- (Use `npm run ai:save -- --note "..."` to log uncommitted progress.)',
    '',
  ].join('\n');
}

/** Update metadata lines inside an existing branch context markdown string. */
function refreshMetadata(markdown, branch, commit, repoRoot) {
  const now = new Date().toISOString();
  let updated = markdown;
  updated = updated.replace(/^- \*\*Branch:\*\* .*$/m, `- **Branch:** \`${branch}\``);
  updated = updated.replace(
    /^- \*\*Last Commit:\*\* .*$/m,
    `- **Last Commit:** \`${commit.shortHash}\` — ${commit.subject}`
  );
  updated = updated.replace(/^- \*\*Last Updated:\*\* .*$/m, `- **Last Updated:** ${now}`);
  updated = updated.replace(/^- \*\*Worktree:\*\* .*$/m, `- **Worktree:** \`${repoRoot}\``);
  return updated;
}

/** Append a line under a given markdown `## Heading` if not already present. */
function appendToSection(markdown, heading, line) {
  const marker = `## ${heading}`;
  const idx = markdown.indexOf(marker);
  if (idx === -1) {
    return `${markdown.trimEnd()}\n\n${marker}\n${line}\n`;
  }
  const afterHeading = idx + marker.length;
  const nextHeadingRel = markdown.slice(afterHeading).search(/\r?\n## /);
  const insertPos = nextHeadingRel === -1 ? markdown.length : afterHeading + nextHeadingRel;
  const before = markdown.slice(0, insertPos).trimEnd();
  const after = markdown.slice(insertPos);
  if (before.includes(line)) return markdown;
  return `${before}\n${line}${after.startsWith('\n') ? after : `\n${after}`}`;
}

/** Write a timestamped recovery snapshot into `<branchDir>/history/`. */
function writeSnapshot(branch, reason, contextMarkdown, state) {
  const historyDir = path.join(getBranchDir(branch), 'history');
  ensureDir(historyDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `${stamp}_${reason}.json`;
  writeJsonSafe(path.join(historyDir, fileName), {
    branch,
    reason,
    savedAt: new Date().toISOString(),
    state,
    contextMarkdown,
  });
  return fileName;
}

/** Save a branch's context + state + optional snapshot to the external store. */
function saveBranchContext(repoRoot, branch, { note = null, commitEntry = null, reason = 'save' } = {}) {
  const branchDir = getBranchDir(branch);
  ensureDir(branchDir);
  const contextPath = path.join(branchDir, 'context.md');
  const statePath = path.join(branchDir, 'state.json');
  const activeFile = getActiveContextFile(repoRoot);

  const commit = getHeadCommit(repoRoot, branch.startsWith('detached-') ? 'HEAD' : branch);
  const dirtyFiles = getDirtyFiles(repoRoot);

  // Prefer active workspace edits if `.ai/.branch-context.md` belongs to this branch
  let markdown = '';
  if (fs.existsSync(activeFile)) {
    const activeText = fs.readFileSync(activeFile, 'utf8');
    if (activeText.includes(`\`${branch}\``)) {
      markdown = activeText;
    }
  }
  if (!markdown && fs.existsSync(contextPath)) {
    markdown = fs.readFileSync(contextPath, 'utf8');
  }
  if (!markdown) {
    markdown = buildInitialTemplate(branch, commit, repoRoot);
  }

  markdown = refreshMetadata(markdown, branch, commit, repoRoot);

  if (commitEntry) {
    markdown = appendToSection(markdown, 'Recent Commits', commitEntry);
  }
  if (note) {
    const dirtySummary = dirtyFiles.length > 0 ? ` *(dirty files: ${dirtyFiles.length})*` : '';
    markdown = appendToSection(
      markdown,
      'Milestone & Uncommitted Notes',
      `- [${new Date().toISOString()}] (${commit.shortHash}) ${note}${dirtySummary}`
    );
  }

  const state = {
    branch,
    lastCommitHash: commit.hash,
    lastCommitShort: commit.shortHash,
    lastCommitSubject: commit.subject,
    updatedAt: new Date().toISOString(),
    worktree: repoRoot,
    dirtyFiles,
  };

  writeSnapshot(branch, reason, markdown, state);
  fs.writeFileSync(contextPath, markdown, 'utf8');
  writeJsonSafe(statePath, state);

  return { contextPath, statePath, state, markdown };
}

/** Load (or initialize) a branch's context into `.ai/.branch-context.md`. */
function loadBranchContext(repoRoot, branch) {
  const branchDir = getBranchDir(branch);
  ensureDir(branchDir);
  const contextPath = path.join(branchDir, 'context.md');
  const statePath = path.join(branchDir, 'state.json');
  const activeFile = getActiveContextFile(repoRoot);
  ensureDir(path.dirname(activeFile));

  const commit = getHeadCommit(repoRoot, branch.startsWith('detached-') ? 'HEAD' : branch);
  let markdown;
  let created = false;

  if (fs.existsSync(contextPath)) {
    markdown = fs.readFileSync(contextPath, 'utf8');
    markdown = refreshMetadata(markdown, branch, commit, repoRoot);
  } else {
    created = true;
    markdown = buildInitialTemplate(branch, commit, repoRoot);
    const state = {
      branch,
      lastCommitHash: commit.hash,
      lastCommitShort: commit.shortHash,
      lastCommitSubject: commit.subject,
      updatedAt: new Date().toISOString(),
      worktree: repoRoot,
      dirtyFiles: getDirtyFiles(repoRoot),
    };
    writeSnapshot(branch, 'init', markdown, state);
    writeJsonSafe(statePath, state);
  }

  fs.writeFileSync(contextPath, markdown, 'utf8');
  fs.writeFileSync(activeFile, markdown, 'utf8');
  setLastTrackedBranch(repoRoot, branch);

  return { created, contextPath, activeFile };
}

function parseFlag(args, flagName) {
  const idx = args.indexOf(flagName);
  if (idx !== -1 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  const prefix = `${flagName}=`;
  const eq = args.find((a) => a.startsWith(prefix));
  return eq ? eq.slice(prefix.length) : null;
}

function cmdStatus(repoRoot) {
  const branch = getCurrentBranch(repoRoot);
  const commit = getHeadCommit(repoRoot, branch.startsWith('detached-') ? 'HEAD' : branch);
  const dirty = getDirtyFiles(repoRoot);
  const branchDir = getBranchDir(branch);
  const state = readJsonSafe(path.join(branchDir, 'state.json'), null);
  const activeExists = fs.existsSync(getActiveContextFile(repoRoot));
  const historyDir = path.join(branchDir, 'history');
  const snapshotCount = fs.existsSync(historyDir) ? fs.readdirSync(historyDir).length : 0;

  console.log(`Branch:          ${branch}`);
  console.log(`HEAD Commit:     ${commit.shortHash} — ${commit.subject}`);
  console.log(`Worktree:        ${repoRoot}`);
  console.log(`Context Store:   ${branchDir}`);
  console.log(`Active File:     ${getActiveContextFile(repoRoot)} (${activeExists ? 'present' : 'missing'})`);
  console.log(`Last Saved:      ${state ? state.updatedAt : 'not yet initialized'}`);
  console.log(`Snapshots:       ${snapshotCount}`);
  console.log(`Dirty Files:     ${dirty.length}`);
}

function cmdSync(repoRoot) {
  const currentBranch = getCurrentBranch(repoRoot);
  const prevBranch = getLastTrackedBranch(repoRoot);
  if (prevBranch && prevBranch !== currentBranch) {
    saveBranchContext(repoRoot, prevBranch, { reason: 'pre-switch' });
  }
  const result = loadBranchContext(repoRoot, currentBranch);
  console.log(
    `[ai-context] ${result.created ? 'Initialized' : 'Loaded'} context for branch "${currentBranch}" -> .ai/.branch-context.md`
  );
}

function cmdSave(repoRoot, args) {
  const currentBranch = getCurrentBranch(repoRoot);
  const note = parseFlag(args, '--note');
  const saved = saveBranchContext(repoRoot, currentBranch, { note, reason: 'manual-save' });
  fs.writeFileSync(getActiveContextFile(repoRoot), saved.markdown, 'utf8');
  setLastTrackedBranch(repoRoot, currentBranch);
  console.log(`[ai-context] Saved context for "${currentBranch}" (commit ${saved.state.lastCommitShort}).`);
}

function cmdHookCheckout(repoRoot, args) {
  const isBranchFlag = args[2];
  if (isBranchFlag !== undefined && isBranchFlag !== '1') {
    return; // File-level checkout, not a branch switch
  }
  const currentBranch = getCurrentBranch(repoRoot);
  const prevBranch = getLastTrackedBranch(repoRoot);

  if (prevBranch && prevBranch !== currentBranch) {
    saveBranchContext(repoRoot, prevBranch, { reason: 'post-checkout-prev' });
  }
  const result = loadBranchContext(repoRoot, currentBranch);
  console.log(
    `[ai-context] Branch "${currentBranch}" ${result.created ? 'initialized' : 'restored'} in .ai/.branch-context.md`
  );
}

function cmdHookCommit(repoRoot) {
  const currentBranch = getCurrentBranch(repoRoot);
  const commit = getHeadCommit(repoRoot, branch.startsWith('detached-') ? 'HEAD' : branch);
  const entry = `- \`${commit.shortHash}\` (${commit.date}): ${commit.subject}`;
  const saved = saveBranchContext(repoRoot, currentBranch, {
    commitEntry: entry,
    reason: 'post-commit',
  });
  fs.writeFileSync(getActiveContextFile(repoRoot), saved.markdown, 'utf8');
  setLastTrackedBranch(repoRoot, currentBranch);
  console.log(`[ai-context] Recorded commit ${commit.shortHash} in "${currentBranch}" context.`);
}

function cmdHistory(repoRoot) {
  const branch = getCurrentBranch(repoRoot);
  const historyDir = path.join(getBranchDir(branch), 'history');
  if (!fs.existsSync(historyDir)) {
    console.log(`No snapshots found for branch "${branch}".`);
    return;
  }
  const files = fs.readdirSync(historyDir).sort().reverse();
  console.log(`Snapshots for "${branch}" (${files.length}):`);
  for (const file of files.slice(0, 15)) {
    console.log(`  - ${file}`);
  }
}

function cmdRestore(repoRoot, args) {
  const branch = getCurrentBranch(repoRoot);
  const branchDir = getBranchDir(branch);
  const historyDir = path.join(branchDir, 'history');
  if (!fs.existsSync(historyDir)) {
    console.error(`No history directory found for "${branch}".`);
    process.exitCode = 1;
    return;
  }
  const files = fs.readdirSync(historyDir).sort();
  if (files.length === 0) {
    console.error(`No snapshots available for "${branch}".`);
    process.exitCode = 1;
    return;
  }
  const requested = parseFlag(args, '--snapshot');
  const targetFile = requested || files[files.length - 1];
  const snapshotPath = path.join(historyDir, targetFile);
  if (!fs.existsSync(snapshotPath)) {
    console.error(`Snapshot not found: ${targetFile}`);
    process.exitCode = 1;
    return;
  }
  const snapshot = readJsonSafe(snapshotPath, null);
  if (!snapshot || !snapshot.contextMarkdown) {
    console.error(`Invalid snapshot data in ${targetFile}`);
    process.exitCode = 1;
    return;
  }
  fs.writeFileSync(path.join(branchDir, 'context.md'), snapshot.contextMarkdown, 'utf8');
  if (snapshot.state) {
    writeJsonSafe(path.join(branchDir, 'state.json'), snapshot.state);
  }
  ensureDir(path.dirname(getActiveContextFile(repoRoot)));
  fs.writeFileSync(getActiveContextFile(repoRoot), snapshot.contextMarkdown, 'utf8');
  setLastTrackedBranch(repoRoot, branch);
  console.log(`[ai-context] Restored "${branch}" from snapshot ${targetFile}.`);
}

function main() {
  const [, , command = 'status', ...rest] = process.argv;
  const repoRoot = getRepoRoot();

  switch (command) {
    case 'status':
      cmdStatus(repoRoot);
      break;
    case 'sync':
      cmdSync(repoRoot);
      break;
    case 'save':
      cmdSave(repoRoot, rest);
      break;
    case 'hook-checkout':
      cmdHookCheckout(repoRoot, rest);
      break;
    case 'hook-commit':
      cmdHookCommit(repoRoot);
      break;
    case 'history':
      cmdHistory(repoRoot);
      break;
    case 'restore':
      cmdRestore(repoRoot, rest);
      break;
    default:
      console.log('Usage: node scripts/ai-context.mjs <status|sync|save|history|restore>');
      process.exitCode = 1;
  }
}

try {
  main();
} catch (err) {
  console.warn(`[ai-context] Warning: ${err.message}`);
}
