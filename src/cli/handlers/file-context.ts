// IO discipline (see src/shared/hook-io.ts): this handler is PURE. It returns a
// HookResult and MUST NOT call process.stderr.write / process.stdout.write /
// console.* / process.exit. logger.* calls are DIAGNOSTIC; thrown errors are
// caught by hookCommand, logged, and answered with a no-op (never exit 2).
import type { EventHandler, NormalizedHookInput, HookResult } from '../types.js';
import { executeWithWorkerFallback, isWorkerFallback } from '../../shared/worker-utils.js';
import { logger } from '../../utils/logger.js';
import { parseJsonArray } from '../../shared/timeline-formatting.js';
import { statSync } from 'fs';
import path from 'path';
import { shouldTrackProject } from '../../shared/should-track-project.js';
import { getProjectContext } from '../../utils/project-name.js';
import { claimFileContextInjection, claimVaultNoteDelivery, claimVaultNoteText, claimVaultNoteTitle, hasVaultNoteDelivery, recordVaultArmDelivery } from './file-context-dedupe.js';
import { getGoverningVaultNotes, shownVaultSlugs, vaultDelivery, vaultLabelWouldAppear, vaultListSlugs, vaultTextSlugs, type VaultNote } from './vault-notes.js';
import { resolveVaultArm } from './vault-arm.js';

const FILE_READ_GATE_MIN_BYTES = 1_500;

// AK12: hard upper bound for the whole (synchronous) hook handler.
const FILE_CONTEXT_HOOK_MAX_MS = 4_000;

const EDIT_TOOLS =new Set(['Edit', 'Write', 'MultiEdit']);

const FETCH_LOOKAHEAD_LIMIT = 40;

const DISPLAY_LIMIT = 15;
const MAX_FILE_CONTEXT_PATHS = 10;

const TYPE_ICONS: Record<string, string> = {
  decision: '\u2696\uFE0F',
  bugfix: '\uD83D\uDD34',
  feature: '\uD83D\uDFE3',
  refactor: '\uD83D\uDD04',
  discovery: '\uD83D\uDD35',
  change: '\u2705',
};

function compactTime(timeStr: string): string {
  return timeStr.toLowerCase().replace(' am', 'a').replace(' pm', 'p');
}

function formatTime(epoch: number): string {
  const date = new Date(epoch);
  return date.toLocaleString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
}

function formatDate(epoch: number): string {
  const date = new Date(epoch);
  return date.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

interface ObservationRow {
  id: number;
  memory_session_id: string;
  title: string | null;
  type: string;
  created_at_epoch: number;
  files_read: string | null;
  files_modified: string | null;
}

function deduplicateObservations(
  observations: ObservationRow[],
  targetPath: string,
  displayLimit: number
): ObservationRow[] {
  const seenSessions = new Set<string>();
  const dedupedBySession: ObservationRow[] = [];
  for (const obs of observations) {
    const sessionKey = obs.memory_session_id ?? `no-session-${obs.id}`;
    if (!seenSessions.has(sessionKey)) {
      seenSessions.add(sessionKey);
      dedupedBySession.push(obs);
    }
  }

  const scored = dedupedBySession.map(obs => {
    const filesRead = parseJsonArray(obs.files_read);
    const filesModified = parseJsonArray(obs.files_modified);
    const totalFiles = filesRead.length + filesModified.length;
    const normalizedTarget = targetPath.replace(/\\/g, '/');
    const inModified = filesModified.some(f => f.replace(/\\/g, '/') === normalizedTarget);

    let specificityScore = 0;
    if (inModified) specificityScore += 2;
    if (totalFiles <= 3) specificityScore += 2;
    else if (totalFiles <= 8) specificityScore += 1;

    return { obs, specificityScore };
  });

  scored.sort((a, b) => b.specificityScore - a.specificityScore);

  return scored.slice(0, displayLimit).map(s => s.obs);
}

function formatFileTimeline(
  observations: ObservationRow[],
  filePath: string
): string {
  const safePath = filePath.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
  const byDay = new Map<string, ObservationRow[]>();
  for (const obs of observations) {
    const day = formatDate(obs.created_at_epoch);
    if (!byDay.has(day)) {
      byDay.set(day, []);
    }
    byDay.get(day)!.push(obs);
  }

  const sortedDays = Array.from(byDay.entries()).sort((a, b) => {
    const aEpoch = Math.min(...a[1].map(o => o.created_at_epoch));
    const bEpoch = Math.min(...b[1].map(o => o.created_at_epoch));
    return aEpoch - bEpoch;
  });

  const now = new Date();
  const currentDate = now.toLocaleDateString('en-CA'); 
  const currentTime = now.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  }).toLowerCase().replace(' ', '');
  const currentTimezone = now.toLocaleTimeString('en-US', { timeZoneName: 'short' }).split(' ').pop();

  const lines: string[] = [
    `Current: ${currentDate} ${currentTime} ${currentTimezone}`,
    `This file has prior observations — supplementary context follows. The Read result below is the full requested section.`,
    `- **Need details on a past observation?** get_observations([IDs]) — ~300 tokens each.`,
    `- **Need a structural map first?** smart_outline("${safePath}") — line numbers only, cheaper than re-reading.`,
  ];

  for (const [day, dayObservations] of sortedDays) {
    const chronological = [...dayObservations].sort((a, b) => a.created_at_epoch - b.created_at_epoch);
    lines.push(`### ${day}`);
    for (const obs of chronological) {
      const title = (obs.title || 'Untitled').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
      const icon = TYPE_ICONS[obs.type] || '\u2753';
      const time = compactTime(formatTime(obs.created_at_epoch));
      lines.push(`${obs.id} ${time} ${icon} ${title}`);
    }
  }

  return lines.join('\n');
}

export const fileContextHandler: EventHandler = {
  async execute(input: NormalizedHookInput): Promise<HookResult> {
    const toolInput = input.toolInput as Record<string, unknown> | undefined;
    const filePaths = Array.isArray(toolInput?.filePaths)
      ? (toolInput.filePaths as unknown[]).filter((p): p is string => typeof p === 'string').slice(0, MAX_FILE_CONTEXT_PATHS)
      : [];
    const filePath = toolInput?.file_path as string | undefined;
    const candidatePaths = filePaths.length > 0 ? filePaths : (filePath ? [filePath] : []);

    if (candidatePaths.length === 0) {
      return { continue: true, suppressOutput: true };
    }

    // Timeline only for main-session Reads of tracked projects (#2094: subagents
    // get no Read mutation; Edit/Write/MultiEdit: the timeline would only be
    // noise). The vault block is delivered in every one of these cases.
    const timelineWanted =
      !input.agentId &&
      !EDIT_TOOLS.has(input.toolName ?? '') &&
      !(input.cwd && !shouldTrackProject(input.cwd));
    if (!timelineWanted) {
      logger.debug('HOOK', 'Skipping file context timeline, vault notes only', {
        sessionId: input.sessionId,
        agentId: input.agentId,
        toolName: input.toolName,
      });
    }

    // Vault notes are independent of the timeline: they apply even to files
    // without observations. The adapter never throws.
    // AK4: once per (session, agent, file). Claimed only when notes exist, with
    // the slugs actually shown; Read and Edit share the protocol.
    // ponytail: with several paths the merged block may rank differently than
    // the per-path slugs claimed; per-path blocks if that ever matters.
    // Random comparison (vault-arm.ts): a worker session may sit in an arm; null = as before. Each
    // won delivery claim leaves one permanent row (vault_arm_deliveries) with that arm, written below once
    // the block is known. Fail-open: resolveVaultArm, the arm rendering and the row never throw.
    const assignment = resolveVaultArm(input.sessionId, input.cwd);
    const arm = assignment?.arm ?? null;
    const wonFiles: { file: string; slugs: string[] }[] = [];
    const vaultNotesPromise = Promise.all(
      candidatePaths.map(async p => {
        const abs = path.resolve(input.cwd || process.cwd(), p);
        // Shortcut only (~120 ms vault call); the claim below stays authoritative.
        if (input.sessionId && hasVaultNoteDelivery(input.sessionId, input.agentId ?? '', abs)) return [];
        const notes = await getGoverningVaultNotes(abs);
        const slugs = shownVaultSlugs(notes, arm);
        if (slugs.length === 0) return [];
        if (input.sessionId && !claimVaultNoteDelivery(input.sessionId, input.agentId ?? '', abs, slugs)) return [];
        if (assignment) wonFiles.push({ file: abs, slugs: notes.map(n => n.slug) });
        return notes;
      })
    );
    // AK12: the Read hook is synchronous, so a hang here would block every Read.
    // One hard ceiling for the whole handler: a late timeline is dropped (vault
    // block still delivered), a late vault part counts as "no notes" (silent).
    const deadline = Date.now() + FILE_CONTEXT_HOOK_MAX_MS;
    const timelineResults = timelineWanted
      ? await withDeadline(
          Promise.allSettled(candidatePaths.map(candidatePath => buildFileContextTimeline(input, candidatePath))),
          deadline,
          [] as PromiseSettledResult<string | null>[],
        )
      : [];
    // null = the vault part was late: nothing was delivered, so there is no arm row either.
    const delivered = await withDeadline<VaultNote[][] | null>(vaultNotesPromise, deadline, null);
    const vaultNotes = (delivered ?? []).flat();
    // A note is named to (session, agent) once per segment (compaction resets):
    // its text in rank 1–3 once, its title in the ranked list once, and never as
    // a title after its text. A note already named is left out. Claims come only
    // now, after every file claim above was won: an instance that lost the file
    // claim returned [] and sets none. Texts first: they lock out the titles.
    // ponytail: a claimed text or title that the 9000-char fit then cuts away is not re-offered.
    const agentId = input.agentId ?? '';
    const textAllowed = new Set(vaultTextSlugs(vaultNotes).filter(
      slug => claimVaultNoteText(input.sessionId, agentId, slug)));
    const titleAllowed = new Set(vaultListSlugs(vaultNotes).filter(
      slug => claimVaultNoteTitle(input.sessionId, agentId, slug)));
    const delivery = vaultDelivery(vaultNotes, textAllowed, titleAllowed, arm);
    const vaultBlock = arm === 'minimal-aus' ? null : delivery.block;
    // Random comparison: one row per delivery won above whose block shows at least one of the file's notes.
    // A file whose notes were all named before won its claim but brought the agent nothing: no row, or the
    // denominator per arm would count blocks that were never delivered. Written only now, because the block
    // (and "would the control have printed a label in it") depends on what the text and title claims left.
    if (assignment && delivered) {
      const shown = new Set(delivery.slugs);
      const etikettHaette = vaultLabelWouldAppear(vaultNotes, textAllowed, titleAllowed);
      for (const { file, slugs } of wonFiles) {
        if (!slugs.some(slug => shown.has(slug))) continue;
        recordVaultArmDelivery(input.sessionId, agentId, file, assignment.arm, assignment.taskId, etikettHaette, delivery.withheld);
      }
    }
    const timelines: string[] = [];

    timelineResults.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        if (result.value) timelines.push(result.value);
        return;
      }
      logger.debug('HOOK', 'File context timeline lookup failed, skipping path', {
        filePath: candidatePaths[index],
        error: result.reason instanceof Error ? result.reason.message : String(result.reason),
      });
    });

    if (vaultBlock) timelines.push(vaultBlock);

    if (timelines.length === 0) {
      return { continue: true, suppressOutput: true };
    }

    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: timelines.join('\n\n---\n\n'),
        // No permissionDecision for any tool: both hooks are synchronous, and a
        // synchronous 'allow' would override the user's permission prompt.
      },
    };
  },
};

/** Resolves with `fallback` once `deadline` (epoch ms) has passed; never rejects late. */
function withDeadline<T>(p: Promise<T>, deadline: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<T>(resolve => {
    timer = setTimeout(() => resolve(fallback), Math.max(0, deadline - Date.now()));
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

async function buildFileContextTimeline(input: NormalizedHookInput, filePath: string): Promise<string | null> {
  let fileMtimeMs = 0;
  try {
    const statPath = path.isAbsolute(filePath)
      ? filePath
      : path.resolve(input.cwd || process.cwd(), filePath);
    const stat = statSync(statPath);
    if (!stat.isFile() || stat.size < FILE_READ_GATE_MIN_BYTES) {
      return null;
    }
    fileMtimeMs = stat.mtimeMs;
  } catch (err) {
    if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    logger.debug('HOOK', 'File stat failed, proceeding with gate', { error: err instanceof Error ? err.message : String(err) });
  }

  const context = getProjectContext(input.cwd);
  const cwd = input.cwd || process.cwd();
  // path.resolve normalizes dot-segments (`a/../b` -> `b`) for BOTH absolute and
  // relative inputs, so `/p/src/../src/f.ts` and `/p/src/f.ts` collapse to one
  // canonical dedupe key instead of two. It ignores `cwd` when `filePath` is
  // already absolute, so absolute inputs are still honored verbatim (minus the
  // redundant `.`/`..` segments).
  const absolutePath = path.resolve(cwd, filePath);
  const relativePath = path.relative(cwd, absolutePath).split(path.sep).join("/");

  // #2691 — PostToolUse stores whatever path form the observer recorded
  // (absolute tool-input path, or project-root-relative per the prompt). The
  // PreToolUse:Read query previously sent ONLY the cwd-relative form, so it
  // never matched absolute-path storage. Send both candidate forms (forward-
  // slashed, de-duped) as repeated `path` params so the key matches across
  // both events regardless of how the path was stored.
  const candidateQueryPaths = Array.from(new Set([
    absolutePath.split(path.sep).join("/"),
    relativePath,
  ].filter(Boolean)));
  const queryParams = new URLSearchParams();
  for (const candidate of candidateQueryPaths) {
    queryParams.append('path', candidate);
  }
  if (context.allProjects.length > 0) {
    queryParams.set('projects', context.allProjects.join(','));
  }
  queryParams.set('limit', String(FETCH_LOOKAHEAD_LIMIT));

  const result = await executeWithWorkerFallback<{ observations: ObservationRow[]; count: number }>(
    `/api/observations/by-file?${queryParams.toString()}`,
    'GET',
  );
  if (isWorkerFallback(result)) {
    return null;
  }
  if (!result || !Array.isArray((result as any).observations)) {
    logger.warn('HOOK', 'File context query returned malformed body, skipping', { filePath });
    return null;
  }
  const data = result;

  if (!data.observations || data.observations.length === 0) {
    return null;
  }

  const newestObservationMs = Math.max(...data.observations.map(o => o.created_at_epoch));

  if (fileMtimeMs > 0 && fileMtimeMs >= newestObservationMs) {
    logger.debug('HOOK', 'File modified since last observation, skipping context injection', {
      filePath: relativePath,
      fileMtimeMs,
      newestObservationMs,
    });
    return null;
  }

  // Never empty: the `observations.length === 0` guard above already returned,
  // and deduplicateObservations only ever drops same-session duplicates and
  // truncates to DISPLAY_LIMIT, so at least one row always survives.
  const dedupedObservations = deduplicateObservations(data.observations, relativePath, DISPLAY_LIMIT);

  // #3480 — skip re-injecting the same still-valid timeline for a file already
  // surfaced this session; re-inject only once a newer observation has landed.
  // Claimed last, after every other reason to bail out, so a suppressed
  // injection never burns the claim — and claiming IS recording, so two
  // concurrent Reads of this file cannot both inject.
  if (!claimFileContextInjection(input.sessionId, absolutePath, newestObservationMs)) {
    logger.debug('HOOK', 'File context already surfaced this session, skipping re-injection', {
      filePath: relativePath,
      sessionId: input.sessionId,
      newestObservationMs,
    });
    return null;
  }

  return formatFileTimeline(dedupedObservations, filePath);
}
