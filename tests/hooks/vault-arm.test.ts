import { describe, it, expect, beforeEach, afterEach, afterAll, spyOn, mock } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, existsSync } from 'fs';
import { tmpdir, homedir } from 'os';
import { join, resolve } from 'path';
import { spawnSync } from 'child_process';

// Zufallsvergleich der Vault-Zustellung (Vault-Eintrag
// backlog/vault/ob-die-zugestellten-notizen-die-arbeit-der-worker-verbessern-misst-nur-ein-zufallsvergleich):
// Kontrolle / ohne-etikett / textentzug, zugeteilt per Hash der session_id, je Zustellung eine Zeile.
// Gleiche Mock-Konvention wie vault-compaction.test.ts.
import * as realSettingsDefaultsManager from '../../src/shared/SettingsDefaultsManager.js';
import * as realWorkerUtils from '../../src/shared/worker-utils.js';
import * as realProjectName from '../../src/utils/project-name.js';
import * as realProjectFilter from '../../src/utils/project-filter.js';

const realSettingsSnapshot = { ...realSettingsDefaultsManager };
const realWorkerUtilsSnapshot = { ...realWorkerUtils };
const realProjectNameSnapshot = { ...realProjectName };
const realProjectFilterSnapshot = { ...realProjectFilter };

mock.module('../../src/shared/SettingsDefaultsManager.js', () => ({
  SettingsDefaultsManager: {
    get: (key: string) => {
      if (key === 'CLAUDE_MEM_DATA_DIR') return join(homedir(), '.claude-mem');
      return '';
    },
    getInt: () => 0,
    loadFromFile: () => ({ CLAUDE_MEM_EXCLUDED_PROJECTS: [] }),
  },
}));

mock.module('../../src/shared/worker-utils.js', () => ({
  ensureWorkerRunning: () => Promise.resolve(true),
  getWorkerPort: () => 37777,
  workerHttpRequest: (apiPath: string, options?: any) =>
    globalThis.fetch(`http://127.0.0.1:37777${apiPath}`, {
      method: options?.method ?? 'GET',
      headers: options?.headers,
      body: options?.body,
    }),
  // SessionStart handler: the timeline text comes from here.
  executeWithWorkerFallback: () => Promise.resolve('TIMELINE'),
  isWorkerFallback: () => false,
}));

mock.module('../../src/utils/project-name.js', () => ({
  getProjectName: () => 'test-project',
  getProjectContext: () => ({ allProjects: ['test-project'] }),
  resolveHookProjectPath: (p: string) => p,
}));

mock.module('../../src/utils/project-filter.js', () => ({
  isProjectExcluded: () => false,
}));

import { contextHandler } from '../../src/cli/handlers/context.js';
import { fileContextHandler } from '../../src/cli/handlers/file-context.js';
import { claimVaultNoteDelivery, resetVaultNoteDeliveries } from '../../src/cli/handlers/file-context-dedupe.js';
import { Database } from 'bun:sqlite';
import { logger } from '../../src/utils/logger.js';

// Dynamisch: bis das Modul steht, wird nur der Test rot, der es braucht — nicht die ganze Datei.
const loadArm = (): Promise<any> => import('../../src/cli/handlers/vault-arm.js');
const loadNotes = (): Promise<any> => import('../../src/cli/handlers/vault-notes.js'); // vaultLabelWouldAppear kommt mit Nachtrag A
const ARM_FILE = resolve(import.meta.dir, '../../src/cli/handlers/vault-arm.ts');

let tmpDir: string;
let loggerSpies: ReturnType<typeof spyOn>[] = [];
let prevDataDir: string | undefined;
let prevVaultCmd: string | undefined;
let prevRole: string | undefined;
let prevTask: string | undefined;

const ROOT = '/v';
const KINDS = ['decision', 'architecture', 'audit', 'research'] as const;
const DIRS: Record<string, string> = { decision: 'decisions', architecture: 'architecture', audit: 'audits', research: 'research' };
const aged = { alter: { seit: '2026-10-06', commits: 3 } };
const LABEL = 'Vorgeschichte (Stand 2026-10-06 — der Beschluss gilt; Pfade, Zeilen und Zahlen gelten für damals)';
const EMPTY = { continue: true, suppressOutput: true };

const note = (slug: string, extra: Record<string, unknown> = {}) => ({
  slug, title: `Titel ${slug}`, type: 'decision', verified: '2026-09-26', created: '2026-10-01',
  match: 'exact', broad_content: false, npatterns: 1,
  path: `${ROOT}/decisions/${slug}.md`, section: 'Entschieden', text: `Text von ${slug}`, ...extra,
});
/** Eine Notiz der Art `kind`, deren Pfade sich seit dem Prüfen geändert haben (das Etikett erscheint). */
const ofKind = (kind: string, extra: Record<string, unknown> = {}) =>
  note(`n-${kind}`, { type: kind, path: `${ROOT}/${DIRS[kind]}/n-${kind}.md`, ...aged, ...extra });
/** Audit oder Research, die der Vault ausdrücklich nicht ausnimmt (`ausnahme: false`): nur so eine Notiz verliert im Arm textentzug den Text. */
const entziehbar = (kind: 'audit' | 'research', extra: Record<string, unknown> = {}) => ofKind(kind, { ausnahme: false, ...extra });

/** Fake vault command; `byFile` maps the repo-relative file ($4) to the notes the vault returns. */
function setVault(byFile: Record<string, unknown[]>) {
  let body = 'case "$4" in\n';
  for (const [file, notes] of Object.entries(byFile)) {
    const json = join(tmpDir, `notes-${file}.json`);
    writeFileSync(json, JSON.stringify([{ path: file, notes }]));
    writeFileSync(join(tmpDir, file), 'x');
    body += `  ${file}) cat '${json}';;\n`;
  }
  body += '  *) echo "[]";;\nesac';
  const script = join(tmpDir, 'fake-context');
  writeFileSync(script, `#!/bin/sh\n${body}\n`);
  chmodSync(script, 0o755);
  process.env.NORD_VAULT_CONTEXT_CMD = script;
}

const abs = (f: string) => join(tmpDir, f);
const dataDir = () => join(tmpDir, 'data');
const dbPath = () => join(dataDir(), 'claude-mem.db');
const configPath = () => join(dataDir(), 'vault-arm.json');
const markerPath = () => join(tmpDir, 'freigabe-marke');

const asWorker = (taskId = 'orch-test-task') => {
  process.env.ORCH_ROLE = 'worker';
  process.env.ORCH_TASK_ID = taskId;
};
const writeConfig = (cfg: unknown) => {
  mkdirSync(dataDir(), { recursive: true });
  writeFileSync(configPath(), typeof cfg === 'string' ? cfg : JSON.stringify(cfg));
};
/** Alle Worker in einen Arm: die Konfiguration, die genau diesen Arm erzwingt. */
function setArm(arm: 'kontrolle' | 'ohne-etikett' | 'textentzug', withMarker = true) {
  if (arm === 'textentzug' && withMarker) writeFileSync(markerPath(), '');
  writeConfig({
    salt: 'test',
    anteile: { 'ohne-etikett': arm === 'ohne-etikett' ? 100 : 0, textentzug: arm === 'textentzug' ? 100 : 0 },
    freigabe_marke: markerPath(),
  });
}

const touch = (f: string, extra: Record<string, unknown> = {}) =>
  fileContextHandler.execute({
    sessionId: 's1', cwd: tmpDir, toolName: 'Read', toolInput: { file_path: abs(f) }, ...extra,
  } as any);
const blockOf = async (f: string, extra: Record<string, unknown> = {}) =>
  (await touch(f, extra)).hookSpecificOutput?.additionalContext as string | undefined;
const sessionStart = async (sessionSource: string | undefined, sessionId = 'main') =>
  (await contextHandler.execute({ sessionId, cwd: tmpDir, platform: 'claude-code', sessionSource } as any))
    .hookSpecificOutput!.additionalContext as string;
const seed = (session: string, file: string, slugs: string[], agent = '') =>
  claimVaultNoteDelivery(session, agent, abs(file), slugs);

function query(sql: string): any[] {
  if (!existsSync(dbPath())) return [];
  const db = new Database(dbPath(), { readonly: true });
  const r = db.query(sql).all() as any[];
  db.close();
  return r;
}
const armRows = () => query('SELECT * FROM vault_arm_deliveries ORDER BY rowid');

/** Der Block mit dem Etikett, ohne das Etikett: Zusatz im Abschnittskopf und Kopf ohne Abschnittsnamen entfallen. */
const withoutLabel = (s: string) => s.split('\n')
  .map(l => l.replace(` — ${LABEL}`, '')).filter(l => l !== `  ${LABEL}:`).join('\n');

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'vault-arm-test-'));
  spawnSync('git', ['init', '-q', tmpDir]);
  prevDataDir = process.env.CLAUDE_MEM_DATA_DIR;
  process.env.CLAUDE_MEM_DATA_DIR = dataDir();
  prevVaultCmd = process.env.NORD_VAULT_CONTEXT_CMD;
  prevRole = process.env.ORCH_ROLE;
  prevTask = process.env.ORCH_TASK_ID;
  delete process.env.ORCH_ROLE; // hermetisch: der Test läuft vielleicht selbst in einer Worker-Sitzung
  delete process.env.ORCH_TASK_ID;
  loggerSpies = [
    spyOn(logger, 'info').mockImplementation(() => {}),
    spyOn(logger, 'debug').mockImplementation(() => {}),
    spyOn(logger, 'warn').mockImplementation(() => {}),
    spyOn(logger, 'error').mockImplementation(() => {}),
  ];
});

afterEach(() => {
  loggerSpies.forEach(s => s.mockRestore());
  const restore = (k: string, v: string | undefined) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  restore('CLAUDE_MEM_DATA_DIR', prevDataDir);
  restore('NORD_VAULT_CONTEXT_CMD', prevVaultCmd);
  restore('ORCH_ROLE', prevRole);
  restore('ORCH_TASK_ID', prevTask);
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

afterAll(() => {
  mock.module('../../src/shared/SettingsDefaultsManager.js', () => realSettingsSnapshot);
  mock.module('../../src/shared/worker-utils.js', () => realWorkerUtilsSnapshot);
  mock.module('../../src/utils/project-name.js', () => realProjectNameSnapshot);
  mock.module('../../src/utils/project-filter.js', () => realProjectFilterSnapshot);
});

// ───────────────────────────── TEIL A ─────────────────────────────

describe('vault arm — AK1 dauerhafte Arm-Tabelle', () => {
  it('AK1 die Tabelle entsteht beim Öffnen der Datenbank, ohne Konfiguration und ohne Worker', async () => {
    setVault({ 'a.py': [note('p')] });
    await blockOf('a.py');
    const cols = query("SELECT name FROM pragma_table_info('vault_arm_deliveries')").map(r => r.name);
    expect(cols).toEqual(['session_id', 'agent_id', 'file_path', 'arm', 'task_id', 'delivered_at_epoch', 'etikett_haette', 'text_entzogen']);
  });

  it('AK1 eine Datenbank im alten Stand bekommt die Tabelle und behält ihre Zeilen', async () => {
    setVault({ 'a.py': [note('p')] });
    mkdirSync(dataDir(), { recursive: true });
    const old = new Database(dbPath());
    old.run('CREATE TABLE file_context_injections (session_id TEXT NOT NULL, file_path TEXT NOT NULL, observation_epoch INTEGER NOT NULL, injected_at_epoch INTEGER NOT NULL, PRIMARY KEY (session_id, file_path))');
    old.run('CREATE TABLE vault_note_deliveries (session_id TEXT NOT NULL, agent_id TEXT NOT NULL, file_path TEXT NOT NULL, slugs TEXT NOT NULL, delivered_at_epoch INTEGER NOT NULL, PRIMARY KEY (session_id, agent_id, file_path))');
    old.run('CREATE TABLE vault_note_texts (session_id TEXT NOT NULL, agent_id TEXT NOT NULL, slug TEXT NOT NULL, delivered_at_epoch INTEGER NOT NULL, PRIMARY KEY (session_id, agent_id, slug))');
    old.run('CREATE TABLE vault_note_titles (session_id TEXT NOT NULL, agent_id TEXT NOT NULL, slug TEXT NOT NULL, delivered_at_epoch INTEGER NOT NULL, PRIMARY KEY (session_id, agent_id, slug))');
    old.query('INSERT INTO vault_note_deliveries VALUES (?,?,?,?,?)').run('alt', '', '/alt.py', '["x"]', Date.now() - 1000);
    old.query('INSERT INTO file_context_injections VALUES (?,?,?,?)').run('alt', '/alt.py', 5, Date.now() - 1000);
    old.close();

    await blockOf('a.py');

    expect(query("SELECT name FROM sqlite_master WHERE name='vault_arm_deliveries'")).toHaveLength(1);
    expect(query("SELECT slugs FROM vault_note_deliveries WHERE session_id='alt'")).toEqual([{ slugs: '["x"]' }]);
    expect(query("SELECT observation_epoch FROM file_context_injections WHERE session_id='alt'")).toEqual([{ observation_epoch: 5 }]);
  });

  it('AK1 eine Zeile über der 7-Tage-Frist überlebt eine spätere Zustellung und den Kompaktierungsschnitt', async () => {
    setVault({ 'a.py': [note('p')], 'b.py': [note('q')] });
    await blockOf('a.py'); // legt die Datenbank samt Tabelle an
    const alt = Date.now() - 30 * 86_400_000;
    const w = new Database(dbPath());
    const insert = w.query('INSERT INTO vault_arm_deliveries (session_id, agent_id, file_path, arm, task_id, delivered_at_epoch, etikett_haette, text_entzogen) VALUES (?,?,?,?,?,?,?,?)');
    insert.run('s1', '', abs('alt.py'), 'kontrolle', 'alt-main', alt, 0, 0);
    insert.run('s1', 'sub-1', abs('alt.py'), 'kontrolle', 'alt-sub', alt, 0, 0);
    // Dieselbe Zeit in den drei Tabellen mit Frist: der Aufräumlauf hat sichtbar etwas zu tun (sonst bewiese "bleibt stehen" nichts).
    w.query('INSERT INTO vault_note_deliveries (session_id, agent_id, file_path, slugs, delivered_at_epoch) VALUES (?,?,?,?,?)').run('alt', '', abs('alt.py'), '["x"]', alt);
    w.query('INSERT INTO vault_note_texts (session_id, agent_id, slug, delivered_at_epoch) VALUES (?,?,?,?)').run('alt', '', 'x', alt);
    w.query('INSERT INTO vault_note_titles (session_id, agent_id, slug, delivered_at_epoch) VALUES (?,?,?,?)').run('alt', '', 'x', alt);
    w.close();
    const alteZeilen = () => ['vault_note_deliveries', 'vault_note_texts', 'vault_note_titles']
      .map(t => query(`SELECT 1 FROM ${t} WHERE session_id = 'alt'`).length);
    expect(alteZeilen()).toEqual([1, 1, 1]);                 // Vorbedingung: die alten Zeilen stehen da

    await blockOf('b.py');                                   // der Claim räumt die drei Tabellen mit Frist auf ...
    expect(alteZeilen()).toEqual([0, 0, 0]);                 // ... das ist wirklich geschehen
    const hauptsitzung = () => query("SELECT 1 FROM vault_note_deliveries WHERE session_id = 's1' AND agent_id = ''").length;
    expect(hauptsitzung()).toBe(2);                          // Vorbedingung des Schnitts: a.py und b.py stehen für die Hauptsitzung da
    await resetVaultNoteDeliveries('s1');                    // der Schnitt löscht die Hauptsitzung ...
    expect(hauptsitzung()).toBe(0);                          // ... das ist wirklich geschehen

    expect(armRows().map(r => r.task_id)).toEqual(['alt-main', 'alt-sub']);   // und die Arm-Zeilen bleiben, obwohl beides lief
  });
});

describe('vault arm — AK2 Zuteilung', () => {
  const cfg = (ohne: number, text: number) => ({ salt: 'test', ohneEtikett: ohne, textentzug: text });

  it('AK2 gleiche ID, gleicher Arm: 1 000 Aufrufe', async () => {
    const { vaultArmFor } = await loadArm();
    const c = cfg(33, 10);
    const first = vaultArmFor('sitzung-42', c, true);
    for (let i = 0; i < 1000; i++) expect(vaultArmFor('sitzung-42', c, true)).toBe(first);
  });

  it('AK2 gleiche ID, gleicher Arm: in zwei Prozessen', async () => {
    const { vaultArmFor } = await loadArm();
    const ids = Array.from({ length: 60 }, (_, i) => `id-${i}`);
    const c = cfg(33, 10);
    const here = ids.map(id => vaultArmFor(id, c, true));
    const code = `const { vaultArmFor } = await import(${JSON.stringify(ARM_FILE)});
      console.log(JSON.stringify(${JSON.stringify(ids)}.map(id => vaultArmFor(id, ${JSON.stringify(c)}, true))));`;
    const out = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
    expect(out.status).toBe(0);
    expect(JSON.parse(out.stdout.trim().split('\n').pop()!)).toEqual(here);
    expect(new Set(here).size).toBeGreaterThan(1); // der Vergleich sagt etwas: nicht überall derselbe Arm
  });

  it('AK2 Anteile 100/0/0 ergeben nur kontrolle, 0/100/0 nur ohne-etikett', async () => {
    const { vaultArmFor } = await loadArm();
    const ids = Array.from({ length: 500 }, (_, i) => `id-${i}`);
    expect(new Set(ids.map(id => vaultArmFor(id, cfg(0, 0), true)))).toEqual(new Set(['kontrolle']));
    expect(new Set(ids.map(id => vaultArmFor(id, cfg(100, 0), true)))).toEqual(new Set(['ohne-etikett']));
  });

  it('AK2 bei je einem Drittel kommen in 300 künstlichen IDs alle drei Arme vor', async () => {
    const { vaultArmFor } = await loadArm();
    const arms = Array.from({ length: 300 }, (_, i) => vaultArmFor(`kuenstlich-${i}`, cfg(100 / 3, 100 / 3), true));
    expect(new Set(arms)).toEqual(new Set(['kontrolle', 'ohne-etikett', 'textentzug']));
  });

  it('AK2 der Hash hängt von der session_id ab, nicht von einer Konstante', async () => {
    const { vaultArmFor } = await loadArm();
    const arms = new Set(Array.from({ length: 300 }, (_, i) => vaultArmFor(`s-${i}`, cfg(100 / 3, 100 / 3), true)));
    expect(arms.size).toBe(3);
  });

  it('AK2 zugeteilt werden nur Worker-Sitzungen: ORCH_ROLE=worker, sonst nicht', async () => {
    setVault({ 'a.py': [ofKind('decision')], 'b.py': [ofKind('decision')], 'c.py': [ofKind('decision')] });
    setArm('ohne-etikett');
    expect(await blockOf('a.py', { sessionId: 'a' })).toContain(LABEL);   // ohne ORCH_ROLE: keine Zuteilung
    process.env.ORCH_ROLE = 'main';
    expect(await blockOf('b.py', { sessionId: 'b' })).toContain(LABEL);   // Hauptsitzung des Instructors
    expect(armRows()).toHaveLength(0);
    asWorker();
    expect(await blockOf('c.py', { sessionId: 'c' })).not.toContain('Vorgeschichte');
    expect(armRows().map(r => r.arm)).toEqual(['ohne-etikett']);
  });

  it('AK2 ohne ORCH_ROLE entscheidet der cwd-Pfad eines Worker-Arbeitsbaums; ORCH_ROLE=main sticht den Pfad', async () => {
    setVault({ 'a.py': [ofKind('decision')], 'b.py': [ofKind('decision')], 'c.py': [ofKind('decision')], 'd.py': [ofKind('decision')] });
    setArm('ohne-etikett');
    const wt = (p: string) => join(tmpDir, p);
    for (const [f, cwd] of [
      ['a.py', wt('.local/state/orch/sessions/ab12/tasks/auftrag/worktree')],
      ['b.py', wt('.local/state/orch-2/tasks/auftrag/worktree/src')],
    ]) {
      expect(await blockOf(f, { cwd, sessionId: f })).not.toContain('Vorgeschichte');
    }
    expect(await blockOf('c.py', { cwd: wt('00_projects/vault'), sessionId: 'c' })).toContain(LABEL); // kein Worker-Pfad
    process.env.ORCH_ROLE = 'main';
    expect(await blockOf('d.py', { cwd: wt('.local/state/orch/sessions/ab12/tasks/auftrag/worktree'), sessionId: 'd' })).toContain(LABEL);
    expect(armRows().map(r => r.file_path)).toEqual([abs('a.py'), abs('b.py')]);
  });

  it('AK2 ohne Konfigurationsdatei gibt es keine Zuteilung: der Block ist byte-gleich zu dem einer Nicht-Worker-Sitzung', async () => {
    setVault({ 'a.py': ['decision', 'architecture', 'audit'].map(k => ofKind(k)), 'b.py': ['decision', 'architecture', 'audit'].map(k => ofKind(k)) });
    const plain = (await blockOf('a.py', { sessionId: 'plain' }))!;
    asWorker();
    const worker = (await blockOf('b.py', { sessionId: 'worker' }))!;
    expect(plain).toContain(LABEL);
    expect(worker).toBe(plain);
    expect(armRows()).toHaveLength(0);
  });

  it('AK2 eine unlesbare oder widersprüchliche Konfiguration teilt niemanden zu', async () => {
    setVault({ 'a.py': [ofKind('decision')] });
    asWorker();
    const bad: unknown[] = [
      '{kaputt', '[]', '"text"', { anteile: { 'ohne-etikett': 60, textentzug: 60 } }, { anteile: { 'ohne-etikett': -1 } },
      { anteile: { 'ohne-etikett': 'viel' } }, { anteile: { kontrolle: 50 } }, { anteile: 5 }, { salt: 7, anteile: {} },
    ];
    for (const [i, c] of bad.entries()) {
      writeConfig(c);
      expect(await blockOf('a.py', { sessionId: `bad-${i}` })).toContain(LABEL);
    }
    expect(armRows()).toHaveLength(0);
  });
});

describe('vault arm — AK3 Etikett-Arm', () => {
  const files = () => Object.fromEntries(KINDS.map(k => [`${k}.py`, [ofKind(k)]]));
  const allBlocks = async (sessionId: string) =>
    (await Promise.all(KINDS.map(k => blockOf(`${k}.py`, { sessionId })))).join('\n=====\n');

  it('AK3 ohne-etikett: kein „Vorgeschichte“ bei Notizen aller vier Arten, sonst byte-gleich zur Kontrolle', async () => {
    setVault(files());
    asWorker();
    setArm('kontrolle');
    const control = await allBlocks('kontrolle');
    expect(control.split(LABEL).length - 1).toBe(4);             // die Kontrolle trägt das Etikett wie heute
    setArm('ohne-etikett');
    const etikett = await allBlocks('etikett');
    expect(etikett).not.toContain('Vorgeschichte');
    expect(etikett).toBe(withoutLabel(control));
    expect(etikett).toContain('3 Commits auf diesen Pfaden seit 2026-10-06'); // das Alter bleibt in der Titelzeile
    expect(etikett).toContain('  Entschieden:\n    Text von n-audit');      // Abschnittsname und Text bleiben
  });

  it('AK3 ohne-etikett: eine Notiz ohne Abschnittsnamen verliert die Kopfzeile ganz', async () => {
    setVault({ 'a.py': [ofKind('decision', { section: '' })], 'b.py': [ofKind('decision', { section: '' })] });
    asWorker();
    setArm('kontrolle');
    const control = (await blockOf('a.py', { sessionId: 'kontrolle' }))!;
    expect(control).toContain(`  ${LABEL}:\n    Text von n-decision`);
    setArm('ohne-etikett');
    const etikett = (await blockOf('b.py', { sessionId: 'etikett' }))!;
    expect(etikett).toBe(withoutLabel(control));
    expect(etikett).toContain('\n    Text von n-decision');
    expect(etikett).not.toContain(':\n    Text von'); // keine leere Kopfzeile
  });

  it('AK3 ohne-etikett gilt auch im Kompaktierungs-Digest', async () => {
    setVault({ 'a.py': KINDS.map(k => ofKind(k)) });
    asWorker();
    const slugs = KINDS.map(k => `n-${k}`);
    seed('kontrolle', 'a.py', slugs);
    seed('etikett', 'a.py', slugs);
    setArm('kontrolle');
    const control = await sessionStart('compact', 'kontrolle');
    expect(control).toContain(LABEL);
    setArm('ohne-etikett');
    const etikett = await sessionStart('compact', 'etikett');
    expect(etikett).toContain('Vault-Notizen aus der bisherigen Arbeit');
    expect(etikett).not.toContain('Vorgeschichte');
    expect(etikett).toContain('Text von n-decision');
    expect(etikett).toBe(withoutLabel(control));
  });
});

describe('vault arm — AK4 eine Zeile je Zustellung', () => {
  it('AK4 Lesen und Schreiben: je Zustellung eine Zeile mit allen Feldern, in jedem Arm', async () => {
    setVault({ 'a.py': [note('p')], 'b.py': [note('q')] });
    asWorker('orch-test-auftrag');
    for (const arm of ['kontrolle', 'ohne-etikett', 'textentzug'] as const) {
      setArm(arm);
      const before = Date.now();
      await blockOf('a.py', { sessionId: `s-${arm}` });
      await blockOf('b.py', { sessionId: `s-${arm}`, toolName: 'Edit' });
      const after = Date.now();
      const rows = armRows().filter(r => r.session_id === `s-${arm}`);
      expect(rows.map(r => [r.agent_id, r.file_path, r.arm, r.task_id])).toEqual([
        ['', abs('a.py'), arm, 'orch-test-auftrag'],
        ['', abs('b.py'), arm, 'orch-test-auftrag'],
      ]);
      for (const r of rows) {
        expect(r.delivered_at_epoch).toBeGreaterThanOrEqual(before);
        expect(r.delivered_at_epoch).toBeLessThanOrEqual(after);
      }
    }
  });

  it('AK4 ohne ORCH_TASK_ID bleibt task_id leer; ein Subagent hat seine eigene Zeile mit dem Arm der Sitzung', async () => {
    setVault({ 'a.py': [note('p')] });
    process.env.ORCH_ROLE = 'worker';
    setArm('ohne-etikett');
    await blockOf('a.py');
    await blockOf('a.py', { agentId: 'sub-1' });
    expect(armRows().map(r => [r.session_id, r.agent_id, r.arm, r.task_id])).toEqual([
      ['s1', '', 'ohne-etikett', ''],
      ['s1', 'sub-1', 'ohne-etikett', ''],
    ]);
  });

  it('AK4 ein zweiter Read (der Kurzschluss: schon geliefert), ein Vault ohne Notiz und eine Sitzung ohne Zuteilung erzeugen keine Zeile', async () => {
    setVault({ 'a.py': [note('p')], 'leer.py': [] });
    asWorker();
    setArm('kontrolle');
    await blockOf('a.py');
    expect(await touch('a.py')).toEqual(EMPTY);                  // zweiter Read: hasVaultNoteDelivery kürzt ab, der Claim kommt nicht dran
    await blockOf('leer.py');                                    // der Vault nennt keine Notiz
    expect(armRows()).toHaveLength(1);
    delete process.env.ORCH_ROLE;
    await blockOf('a.py', { sessionId: 'andere' });              // kein Worker
    expect(armRows()).toHaveLength(1);
  });

  it('AK4 verliert die Instanz den Zustell-Claim selbst (eine zweite war während der Vault-Antwort schneller), entsteht keine Zeile', async () => {
    const notesMod = await loadNotes();
    setVault({ 'a.py': [], 'b.py': [] });
    asWorker();
    setArm('kontrolle');
    let wettlauf = true;
    // Der Kurzschluss liegt vor der Vault-Antwort und sieht noch nichts; erst der Claim danach verliert.
    const spy = spyOn(notesMod, 'getGoverningVaultNotes').mockImplementation(async (file: string) => {
      if (wettlauf) claimVaultNoteDelivery('s1', '', file, ['p']);
      return [note('p')];
    });
    try {
      expect(await touch('a.py')).toEqual(EMPTY);                // Claim verloren: kein Block
      expect(armRows()).toHaveLength(0);                         // und keine Zeile
      expect(query('SELECT file_path FROM vault_note_deliveries')).toEqual([{ file_path: abs('a.py') }]);   // nur der Claim der anderen Instanz
      wettlauf = false;
      expect(await blockOf('b.py')).toContain('Text von p');     // Gegenprobe: ohne Wettlauf kommen Block und Zeile
      expect(armRows().map(r => r.file_path)).toEqual([abs('b.py')]);
    } finally {
      spy.mockRestore();
    }
  });

  it('AK4 F3 Mehrpfad-Aufruf mit gemeinsamer Notiz, bei einer Datei geht der Claim verloren: keine Zeile für sie, eine für die andere', async () => {
    // Im Einzelpfad maskiert der M3-Filter ein zu frühes wonFiles.push (die verlorene Datei zeigt nichts). Im Mehrpfad nicht:
    // die andere Datei bringt die gemeinsame Notiz p in den Block, und die verlorene bekäme dann zu Unrecht eine Zeile.
    const notesMod = await loadNotes();
    setVault({ 'a.py': [], 'b.py': [] });
    asWorker();
    setArm('kontrolle');
    const spy = spyOn(notesMod, 'getGoverningVaultNotes').mockImplementation(async (file: string) => {
      if (file === abs('a.py')) claimVaultNoteDelivery('s1', '', file, ['p']);   // bei a.py war eine zweite Instanz schneller
      return [note('p')];                                                         // beide Dateien nennen dieselbe Notiz
    });
    try {
      const out = await fileContextHandler.execute({
        sessionId: 's1', cwd: tmpDir, toolName: 'Read', toolInput: { filePaths: [abs('a.py'), abs('b.py')] },
      } as any);
      expect(out.hookSpecificOutput?.additionalContext).toContain('Text von p');   // b.py bringt p: der Block kommt
      expect(armRows().map(r => r.file_path)).toEqual([abs('b.py')]);               // nur b.py hat seine Zeile
    } finally {
      spy.mockRestore();
    }
  });

  it('AK4 nach dem Kompaktierungsschnitt zählt die erneute Zustellung als neue Zeile', async () => {
    setVault({ 'a.py': [note('p')] });
    asWorker();
    setArm('kontrolle');
    await blockOf('a.py');
    await sessionStart('compact', 's1');
    await blockOf('a.py');
    expect(armRows()).toHaveLength(2);
  });
});

// ───────────────────────────── TEIL B ─────────────────────────────

describe('vault arm — AK6 Textentzug', () => {
  const full = (kind: string) => `  Entschieden — ${LABEL}:\n    Text von n-${kind}`;
  const titleOnly = (kind: string) => `[[n-${kind}]] — Titel n-${kind} (${kind}, verified 2026-09-26) — 3 Commits auf diesen Pfaden seit 2026-10-06`;

  it('AK6 textentzug: Audit und Research stehen nur als Titelzeile, Entscheidung und Architektur bleiben voll', async () => {
    setVault({ 'a.py': [ofKind('decision'), ofKind('architecture'), entziehbar('audit')], 'b.py': [entziehbar('research')] });
    asWorker();
    setArm('textentzug');
    const a = (await blockOf('a.py'))!;
    const b = (await blockOf('b.py'))!;
    expect(a).toContain(`${titleOnly('decision')}\n${full('decision')}`);
    expect(a).toContain(`${titleOnly('architecture')}\n${full('architecture')}`);
    expect(a.endsWith(titleOnly('audit'))).toBe(true);           // Titelzeile, danach nichts
    expect(b.endsWith(titleOnly('research'))).toBe(true);
    for (const s of [a, b]) {
      expect(s).not.toContain('Text von n-audit');
      expect(s).not.toContain('Text von n-research');
    }
    expect(armRows().map(r => r.arm)).toEqual(['textentzug', 'textentzug']);
  });

  it('AK6 in kontrolle und ohne-etikett bleibt alles voll', async () => {
    setVault({ 'a.py': [ofKind('audit'), ofKind('research')], 'b.py': [ofKind('audit'), ofKind('research')] });
    asWorker();
    setArm('kontrolle');
    const control = (await blockOf('a.py', { sessionId: 'k' }))!;
    expect(control).toContain('Text von n-audit');
    expect(control).toContain('Text von n-research');
    setArm('ohne-etikett');
    const etikett = (await blockOf('b.py', { sessionId: 'e' }))!;
    expect(etikett).toContain('  Entschieden:\n    Text von n-audit');
    expect(etikett).toContain('  Entschieden:\n    Text von n-research');
  });

  it('AK6 der Textentzug gilt auch im Kompaktierungs-Digest', async () => {
    setVault({ 'a.py': [ofKind('decision'), entziehbar('audit'), entziehbar('research')] });
    asWorker();
    setArm('textentzug');
    seed('main', 'a.py', ['n-decision', 'n-audit', 'n-research']);
    const out = await sessionStart('compact', 'main');
    expect(out).toContain('Vault-Notizen aus der bisherigen Arbeit');
    expect(out).toContain('Text von n-decision');
    expect(out).toContain('[[n-audit]] — Titel n-audit (audit');
    expect(out).toContain('[[n-research]] — Titel n-research (research');
    expect(out).not.toContain('Text von n-audit');
    expect(out).not.toContain('Text von n-research');
  });

  it('AK6 der Digest bleibt in kontrolle voll', async () => {
    setVault({ 'a.py': [ofKind('audit'), ofKind('research')] });
    asWorker();
    setArm('kontrolle');
    seed('main', 'a.py', ['n-audit', 'n-research']);
    const out = await sessionStart('compact', 'main');
    expect(out).toContain('Text von n-audit');
    expect(out).toContain('Text von n-research');
  });
});

describe('vault arm — AK7 Freigabe-Marke', () => {
  it('AK7 ohne Marke weist die Zuteilung nie textentzug zu, auch nicht bei Anteil 100 %', async () => {
    const { vaultArmFor } = await loadArm();
    const ids = Array.from({ length: 300 }, (_, i) => `id-${i}`);
    const all = { salt: 'test', ohneEtikett: 0, textentzug: 100 };
    expect(new Set(ids.map(id => vaultArmFor(id, all, false)))).toEqual(new Set(['kontrolle']));
    expect(new Set(ids.map(id => vaultArmFor(id, all, true)))).toEqual(new Set(['textentzug']));
  });

  it('AK7 der Handler: ohne Marke volle Notizen und Arm kontrolle, mit Marke Titelzeile und Arm textentzug', async () => {
    setVault({ 'a.py': [entziehbar('audit')], 'b.py': [entziehbar('audit')], 'c.py': [entziehbar('audit')] });
    asWorker();
    setArm('textentzug', false);                                 // Anteil 100 %, Marke fehlt
    expect(await blockOf('a.py', { sessionId: 'a' })).toContain('Text von n-audit');
    writeConfig({ salt: 'test', anteile: { textentzug: 100 } }); // Konfiguration ohne Verweis auf eine Marke
    expect(await blockOf('b.py', { sessionId: 'b' })).toContain('Text von n-audit');
    expect(armRows().map(r => r.arm)).toEqual(['kontrolle', 'kontrolle']);
    setArm('textentzug', true);                                  // Marke da
    expect(await blockOf('c.py', { sessionId: 'c' })).not.toContain('Text von n-audit');
    expect(armRows().map(r => r.arm)).toEqual(['kontrolle', 'kontrolle', 'textentzug']);
  });

  it('AK7 die Marke ist eine Datei: leer, fehlend und Verzeichnis zählen nicht, eine Datei zählt (je Marke eine Sitzung)', async () => {
    setVault({ 'a.py': [entziehbar('audit')] });
    asWorker();
    mkdirSync(join(tmpDir, 'ein-verzeichnis'));
    writeFileSync(join(tmpDir, 'echte-marke'), '');
    const faelle: [string, string, boolean][] = [   // Sitzung, Pfad der Marke, wird der Text entzogen?
      ['leer', '', false],
      ['fehlt', join(tmpDir, 'gibt-es-nicht'), false],
      ['verzeichnis', join(tmpDir, 'ein-verzeichnis'), false],
      ['datei', join(tmpDir, 'echte-marke'), true],   // Gegenprobe: die Schleife unterscheidet wirklich
    ];
    for (const [sitzung, marke, entzogen] of faelle) {
      writeConfig({ salt: 'test', anteile: { textentzug: 100 }, freigabe_marke: marke });
      const out = (await blockOf('a.py', { sessionId: sitzung }))!;
      expect([sitzung, out.includes('Text von n-audit')]).toEqual([sitzung, !entzogen]);
    }
    expect(armRows().map(r => [r.session_id, r.arm])).toEqual([
      ['leer', 'kontrolle'], ['fehlt', 'kontrolle'], ['verzeichnis', 'kontrolle'], ['datei', 'textentzug'],
    ]);
  });
});

describe('vault arm — AK8 Ausnahme der Pfadliste', () => {
  // Eine Audit-Notiz, die die Pfadliste ausnimmt (`bin/context --governing` setzt das Feld `ausnahme`).
  const ausnahme = () => ofKind('audit', {
    slug: 'n-ausnahme', title: 'Titel n-ausnahme', text: 'Text von n-ausnahme', ausnahme: true });

  it('AK8 eine Notiz mit ausnahme: true bleibt im Arm textentzug voll, eine mit ausnahme: false wird gekürzt, eine ohne das Feld bleibt voll (H1)', async () => {
    setVault({ 'a.py': [ausnahme(), entziehbar('research'), ofKind('audit')] });
    asWorker();
    setArm('textentzug');
    const out = (await blockOf('a.py'))!;
    expect(out).toContain('  Entschieden — ' + LABEL + ':\n    Text von n-ausnahme');
    expect(out).not.toContain('Text von n-research');
    expect(out).toContain('[[n-research]] — Titel n-research (research');
    expect(out).toContain('    Text von n-audit');                  // n-audit trägt das Feld nicht: der Vault weiß es nicht, der Text bleibt
  });

  it('AK8 die Ausnahme gilt auch im Digest', async () => {
    setVault({ 'a.py': [ausnahme(), entziehbar('research')] });
    asWorker();
    setArm('textentzug');
    seed('main', 'a.py', ['n-ausnahme', 'n-research']);
    const out = await sessionStart('compact', 'main');
    expect(out).toContain('Text von n-ausnahme');
    expect(out).not.toContain('Text von n-research');
  });
});

// ───────────────────── NACHTRAG A: etikett_haette ─────────────────────

describe('vault arm — AK4 etikett_haette: hätte die Kontrolle in diesem Block ein Etikett gezeigt?', () => {
  it('A1 Kontrolle: 1, wenn im Block eine Notiz mit Text ein Etikett trägt, sonst 0', async () => {
    setVault({ 'alt.py': [ofKind('decision')], 'frisch.py': [note('f')] });
    asWorker();
    setArm('kontrolle');
    expect(await blockOf('alt.py')).toContain(LABEL);
    expect(await blockOf('frisch.py')).not.toContain('Vorgeschichte');
    expect(armRows().map(r => [r.file_path, r.etikett_haette])).toEqual([[abs('alt.py'), 1], [abs('frisch.py'), 0]]);
  });

  it('A2 in allen drei Armen gleich bestimmt: im Etikett-Arm trotz entferntem Etikett, im Textentzug trotz gekürztem Text', async () => {
    setVault({ 'alt.py': [entziehbar('audit')], 'frisch.py': [note('f', { type: 'audit' })] });
    asWorker();
    for (const arm of ['kontrolle', 'ohne-etikett', 'textentzug'] as const) {
      setArm(arm);
      const alt = (await blockOf('alt.py', { sessionId: arm }))!;
      await blockOf('frisch.py', { sessionId: arm });
      expect(alt.includes('Vorgeschichte')).toBe(arm === 'kontrolle'); // nur die Kontrolle zeigt das Etikett wirklich
      expect(armRows().filter(r => r.session_id === arm).map(r => r.etikett_haette)).toEqual([1, 0]);
    }
  });

  it('A3 gezählt wird der Block, der kommt: eine schon gelieferte Notiz mit Etikett zählt nicht mehr', async () => {
    setVault({ 'a.py': [ofKind('decision')], 'b.py': [ofKind('decision'), note('q')] });
    asWorker();
    setArm('kontrolle');
    await blockOf('a.py');
    const b = (await blockOf('b.py'))!;                  // n-decision wurde schon genannt, nur q kommt
    expect(b).toContain('Text von q');
    expect(b).not.toContain('Vorgeschichte');
    expect(armRows().map(r => r.etikett_haette)).toEqual([1, 0]);
  });

  it('A4 eine Notiz mit Etikett ohne Text (Rangliste, leerer Text) zählt nicht', async () => {
    setVault({
      'liste.py': [note('a1'), note('a2'), note('a3'), ofKind('decision')], // die vierte steht nur als Titelzeile in der Rangliste
      'leer.py': [ofKind('architecture', { text: '' })],
    });
    asWorker();
    setArm('kontrolle');
    expect(await blockOf('liste.py')).toContain('[[n-decision]]');
    await blockOf('leer.py');
    expect(armRows().map(r => r.etikett_haette)).toEqual([0, 0]);
  });

  it('A5 mehrere Pfade in einem Aufruf: eine Zeile je gewonnener Zustellung, alle mit dem Wert des gemeinsamen Blocks', async () => {
    setVault({ 'a.py': [ofKind('decision')], 'b.py': [note('q')] });
    asWorker();
    setArm('kontrolle');
    await fileContextHandler.execute({
      sessionId: 's1', cwd: tmpDir, toolName: 'Read', toolInput: { filePaths: [abs('a.py'), abs('b.py')] },
    } as any);
    // Die Pfade laufen nebenläufig; die Reihenfolge der gewonnenen Claims ist nicht festgelegt.
    expect(armRows().map(r => [r.file_path, r.etikett_haette]).sort())
      .toEqual([[abs('a.py'), 1], [abs('b.py'), 1]]);
  });
});

// ───────── M4 (Reviewer): text_entzogen — fehlt im Block bei mindestens einer Notiz der Text wegen Textentzug? ─────────

describe('vault arm — M4 text_entzogen', () => {
  const entzogen = () => armRows().map(r => r.text_entzogen);

  it('M4-1 nur im Arm textentzug und nur bei einer Notiz mit Text, die der Entzug trifft: 1; in den anderen Armen 0', async () => {
    setVault({ 'a.py': [entziehbar('audit')] });
    asWorker();
    for (const arm of ['kontrolle', 'ohne-etikett', 'textentzug'] as const) {
      setArm(arm);
      await blockOf('a.py', { sessionId: arm });
    }
    expect(armRows().map(r => [r.arm, r.text_entzogen])).toEqual([['kontrolle', 0], ['ohne-etikett', 0], ['textentzug', 1]]);
  });

  it('M4-2 Gegenproben im Arm textentzug: Entscheidung, Architektur, ausgenommene Notiz, Research ohne Text, Notiz nur in der Rangliste: 0', async () => {
    setVault({
      'decision.py': [ofKind('decision')],
      'architektur.py': [ofKind('architecture')],
      'ausnahme.py': [entziehbar('audit', { ausnahme: true })],
      'leer.py': [entziehbar('research', { text: '' })],
      'liste.py': [note('a1'), note('a2'), note('a3'), entziehbar('audit')],   // die Audit-Notiz steht nur als Titelzeile in der Rangliste
    });
    asWorker();
    setArm('textentzug');
    for (const f of ['decision.py', 'architektur.py', 'ausnahme.py', 'leer.py', 'liste.py']) await blockOf(f);
    expect(entzogen()).toEqual([0, 0, 0, 0, 0]);
  });

  it('M4-3 gezählt wird der Block, der kommt: eine schon genannte Audit-Notiz zählt nicht mehr', async () => {
    setVault({ 'a.py': [entziehbar('audit')], 'b.py': [entziehbar('audit'), ofKind('decision')] });
    asWorker();
    setArm('textentzug');
    expect(await blockOf('a.py')).not.toContain('Text von n-audit');   // Titelzeile statt Text
    const b = (await blockOf('b.py'))!;                                 // n-audit ist genannt, nur die Entscheidung kommt
    expect(b).toContain('Text von n-decision');
    expect(entzogen()).toEqual([1, 0]);
  });

  it('M4-4 etikett_haette und text_entzogen sind unabhängig: Audit mit Etikett im Textentzug 1/1, im Etikett-Arm 1/0', async () => {
    setVault({ 'a.py': [entziehbar('audit')] });
    asWorker();
    for (const arm of ['textentzug', 'ohne-etikett'] as const) {
      setArm(arm);
      await blockOf('a.py', { sessionId: arm });
    }
    expect(armRows().map(r => [r.arm, r.etikett_haette, r.text_entzogen])).toEqual([['textentzug', 1, 1], ['ohne-etikett', 1, 0]]);
  });

  it('M4-5 mehrere Pfade in einem Aufruf: alle Zeilen tragen den Wert des gemeinsamen Blocks', async () => {
    setVault({ 'a.py': [entziehbar('audit')], 'b.py': [ofKind('decision')] });
    asWorker();
    setArm('textentzug');
    await fileContextHandler.execute({
      sessionId: 's1', cwd: tmpDir, toolName: 'Read', toolInput: { filePaths: [abs('a.py'), abs('b.py')] },
    } as any);
    expect(entzogen()).toEqual([1, 1]);
  });
});

// ───────── M3 (Reviewer): eine Zeile nur für eine Zustellung, deren Block eine Notiz zeigt ─────────

describe('vault arm — M3 keine Zeile für eine Zustellung ohne gezeigte Notiz', () => {
  it('M3 eine schon genannte Notiz regiert eine zweite Datei: der Claim steht, der Block ist leer, keine Arm-Zeile', async () => {
    setVault({ 'a.py': [note('p')], 'b.py': [note('p')] });
    asWorker();
    setArm('kontrolle');
    expect(await blockOf('a.py')).toContain('Text von p');
    expect(await touch('b.py')).toEqual(EMPTY);                                             // p ist genannt: nichts Neues
    expect(query('SELECT file_path FROM vault_note_deliveries ORDER BY file_path').map(r => r.file_path))
      .toEqual([abs('a.py'), abs('b.py')]);                                                 // das bestehende Protokoll hat beide Claims
    expect(armRows().map(r => r.file_path)).toEqual([abs('a.py')]);                         // der Nenner zählt nur gelieferte Blöcke
  });

  it('M3 Gegenprobe: zeigt die zweite Datei eine neue Notiz, hat auch sie ihre Zeile', async () => {
    setVault({ 'a.py': [note('p')], 'b.py': [note('p'), note('q')] });
    asWorker();
    setArm('kontrolle');
    await blockOf('a.py');
    expect(await blockOf('b.py')).toContain('Text von q');
    expect(armRows().map(r => r.file_path)).toEqual([abs('a.py'), abs('b.py')]);
  });

  it('M3 mehrere Pfade: nur die Dateien, deren Notizen im gemeinsamen Block stehen, bekommen eine Zeile', async () => {
    setVault({ 'x.py': [note('p')], 'a.py': [note('p')], 'b.py': [note('q')] });
    asWorker();
    setArm('kontrolle');
    await blockOf('x.py');                                                                  // p ist genannt
    const out = await fileContextHandler.execute({
      sessionId: 's1', cwd: tmpDir, toolName: 'Read', toolInput: { filePaths: [abs('a.py'), abs('b.py')] },
    } as any);
    expect(out.hookSpecificOutput?.additionalContext).toContain('Text von q');
    expect(out.hookSpecificOutput?.additionalContext).not.toContain('Text von p');
    expect(armRows().map(r => r.file_path)).toEqual([abs('x.py'), abs('b.py')]);            // a.py: Claim gewonnen, nichts davon gezeigt
  });
});

// ───────── M1 (Reviewer): die Arm-Tabelle gefährdet die alten Tabellen des Gates nie ─────────

describe('vault arm — M1 scheitert CREATE TABLE vault_arm_deliveries, bleibt das Gate ganz', () => {
  it('M1 ein Index trägt den Namen der Arm-Tabelle: Block, Dedupe, Claims und Digest laufen weiter, nur die Zeilen fehlen', async () => {
    setVault({ 'a.py': [note('p')], 'b.py': [note('q')] });
    mkdirSync(dataDir(), { recursive: true });
    const pre = new Database(dbPath());
    pre.run('CREATE TABLE vault_note_texts (session_id TEXT NOT NULL, agent_id TEXT NOT NULL, slug TEXT NOT NULL, delivered_at_epoch INTEGER NOT NULL, PRIMARY KEY (session_id, agent_id, slug))');
    pre.run('CREATE INDEX vault_arm_deliveries ON vault_note_texts (slug)');   // CREATE TABLE gleichen Namens wirft jetzt
    pre.close();
    asWorker();
    setArm('kontrolle');

    const first = await blockOf('a.py');

    expect(first).toContain('Text von p');                                                       // der Block kommt
    expect(await touch('a.py')).toEqual(EMPTY);                                                  // Dedupe lebt: openGateDb war nicht null
    expect(query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vault_arm_deliveries'")).toHaveLength(0); // die DDL ist wirklich gescheitert
    expect(query('SELECT slug FROM vault_note_texts')).toEqual([{ slug: 'p' }]);                 // die Text-Claims stehen
    expect(query('SELECT file_path FROM vault_note_deliveries')).toEqual([{ file_path: abs('a.py') }]);
    expect(await sessionStart('compact', 's1')).toContain('[[p]]');                              // der Digest lebt
    expect(await blockOf('b.py')).toContain('Text von q');                                       // und die nächste Zustellung geht
  });
});

// ───── H1 (Reviewer): der Handler entzieht den Text nur bei ausnahme === false; ein fehlendes Feld heißt: der Text bleibt ─────
// Die Vault-Seite (bin/context, bin/test_context_ausnahme.py) setzt das Feld bei audit und research auf true oder false,
// wenn die Pfadliste geladen ist, und lässt es weg, wenn die Liste fehlt, unlesbar ist oder die Rechnung scheitert.
// Für den Handler sind das drei Fälle: false, true und kein Feld.

describe('vault arm — H1 Textentzug nur bei ausnahme: false', () => {
  /** Eine Audit-Notiz mit eigenem Slug; `ausnahme` weggelassen = das Feld fehlt. */
  const audit = (slug: string, ausnahme?: unknown) => ofKind('audit', {
    slug, title: `Titel ${slug}`, text: `Text von ${slug}`, ...(ausnahme === undefined ? {} : { ausnahme }),
  });

  it('H1-1 das Feld fehlt (Liste fehlt oder unlesbar, Fehler im Vault): der Text bleibt bei Audit und Research, text_entzogen ist 0', async () => {
    setVault({ 'a.py': [ofKind('audit')], 'b.py': [ofKind('research')] });
    asWorker();
    setArm('textentzug');
    expect(await blockOf('a.py')).toContain('    Text von n-audit');
    expect(await blockOf('b.py')).toContain('    Text von n-research');
    expect(armRows().map(r => [r.arm, r.text_entzogen])).toEqual([['textentzug', 0], ['textentzug', 0]]);
  });

  it('H1-2 je Notiz entschieden: true und ein fehlendes Feld bleiben voll, false wird zur Titelzeile', async () => {
    setVault({ 'a.py': [audit('n-wahr', true), audit('n-falsch', false), audit('n-fehlt')] });
    asWorker();
    setArm('textentzug');
    const out = (await blockOf('a.py'))!;
    expect(out).toContain('    Text von n-wahr');
    expect(out).toContain('    Text von n-fehlt');
    expect(out).not.toContain('Text von n-falsch');
    expect(out).toContain('[[n-falsch]] — Titel n-falsch (audit');
    expect(armRows().map(r => r.text_entzogen)).toEqual([1]);                  // eine Notiz des Blocks hat ihren Text verloren
  });

  it('H1-3 dasselbe im Digest nach der Kompaktierung', async () => {
    setVault({ 'a.py': [audit('n-wahr', true), audit('n-falsch', false), audit('n-fehlt')] });
    asWorker();
    setArm('textentzug');
    seed('main', 'a.py', ['n-wahr', 'n-falsch', 'n-fehlt']);
    const out = await sessionStart('compact', 'main');
    expect(out).toContain('Text von n-wahr');
    expect(out).toContain('Text von n-fehlt');
    expect(out).not.toContain('Text von n-falsch');
    expect(out).toContain('[[n-falsch]] — Titel n-falsch (audit');
  });

  it('H1-4 in kontrolle und ohne-etikett ändert das Feld nichts: auch false lässt den Text stehen', async () => {
    setVault({ 'a.py': [audit('n-falsch', false)] });
    asWorker();
    for (const arm of ['kontrolle', 'ohne-etikett'] as const) {
      setArm(arm);
      expect(await blockOf('a.py', { sessionId: arm })).toContain('    Text von n-falsch');
    }
  });
});

// ─────────────── NACHTRAG B: der neue Pfad verhindert nie die Zustellung ───────────────

describe('vault arm — Fail-open: ein Fehler im neuen Pfad verhindert die Zustellung nie', () => {
  it('B1 ein Fehler im INSERT (Tabelle fehlt) verhindert die Zustellung nicht: der Block kommt wie ohne Feature, die Claims stehen', async () => {
    setVault({ 'a.py': [ofKind('decision')], 'b.py': [ofKind('decision')] });
    const plain = await blockOf('b.py', { sessionId: 'plain' });  // Sitzung ohne Worker: der Block ohne Feature
    asWorker();
    setArm('kontrolle');
    await blockOf('a.py', { sessionId: 'w0' });                   // legt die Datenbank samt Tabelle an
    const d = new Database(dbPath());
    d.run('DROP TABLE vault_arm_deliveries');                     // ab jetzt wirft der INSERT
    d.close();

    const block = await blockOf('b.py', { sessionId: 'w1' });

    expect(block).toBe(plain);
    expect(query("SELECT name FROM sqlite_master WHERE name = 'vault_arm_deliveries'")).toHaveLength(0); // der INSERT hat wirklich gefehlt
    expect(query("SELECT * FROM vault_note_deliveries WHERE session_id = 'w1'")).toHaveLength(1);        // das bestehende Protokoll lief
  });

  it('B2 ein Fehler in resolveVaultArm (Konfiguration unlesbar) verhindert die Zustellung nicht: Gate und Digest wie ohne Feature', async () => {
    setVault({ 'a.py': [ofKind('decision'), ofKind('audit')] });
    const slugs = ['n-decision', 'n-audit'];
    const plainGate = await blockOf('a.py', { sessionId: 'plain-gate' });
    seed('plain', 'a.py', slugs);
    const plainDigest = await sessionStart('compact', 'plain');
    expect(plainGate).toContain('Text von n-audit');
    expect(plainDigest).toContain('Text von n-audit');
    asWorker();
    const broken = [
      () => writeConfig('{kaputt'),                                // JSON.parse wirft
      () => { rmSync(configPath()); mkdirSync(configPath()); },    // readFileSync wirft EISDIR
    ];
    for (const [i, breakIt] of broken.entries()) {
      breakIt();
      seed(`w${i}`, 'a.py', slugs);
      expect(await blockOf('a.py', { sessionId: `g${i}` })).toBe(plainGate);
      expect(await sessionStart('compact', `w${i}`)).toBe(plainDigest);
    }
    expect(armRows()).toHaveLength(0);
  });

  it('B2 resolveVaultArm wirft nie, auch nicht bei einer Umgebung oder einem cwd, die selbst werfen', async () => {
    const { resolveVaultArm } = await loadArm();
    const env = { get ORCH_ROLE(): string { throw new Error('Umgebung kaputt'); } };
    const cwd = { toString(): string { throw new Error('cwd kaputt'); } };
    expect(resolveVaultArm('s1', '/x', env)).toBeNull();
    expect(resolveVaultArm('s1', cwd, {})).toBeNull();
  });

  it('B3 ein Fehler in der armspezifischen Darstellung (Kürzung, Feld ausnahme) fällt auf die Darstellung der Kontrolle zurück', async () => {
    const { formatVaultNotes, shownVaultSlugs, formatVaultDigest } = await loadNotes();
    const bad = ofKind('audit');
    Object.defineProperty(bad, 'ausnahme', { enumerable: true, get() { throw new Error('ausnahme kaputt'); } });
    const notes = [bad, ofKind('decision')];
    const control = [ofKind('audit'), ofKind('decision')];
    const controlBlock = formatVaultNotes(control);
    expect(controlBlock).toContain('Text von n-audit');
    expect(formatVaultNotes(notes)).toBe(controlBlock);                                  // ohne Arm liest niemand das Feld
    expect(formatVaultNotes(notes, undefined, undefined, 'textentzug')).toBe(controlBlock);
    expect(shownVaultSlugs(notes, 'textentzug')).toEqual(shownVaultSlugs(control));
    const digest = (n: unknown[], arm?: string) =>
      formatVaultDigest([{ file: '/x/a.py', notes: n, seen: ['n-audit', 'n-decision'] }], arm);
    expect(digest(notes, 'textentzug')).toBe(digest(control));
  });

  it('B3 im Handler: wirft die armspezifische Darstellung, kommen Gate-Block und Digest der Kontrolle', async () => {
    const notesMod = await loadNotes();
    const withBadField = () => {
      const bad = ofKind('audit');
      Object.defineProperty(bad, 'ausnahme', { enumerable: true, get() { throw new Error('ausnahme kaputt'); } });
      return [bad, ofKind('decision')];
    };
    setVault({ 'a.py': [], 'b.py': [] });
    const spy = spyOn(notesMod, 'getGoverningVaultNotes').mockImplementation(async () => withBadField());
    try {
      const plain = (await blockOf('a.py', { sessionId: 'plain' }))!;                // ohne Arm liest niemand das Feld
      seed('plain-d', 'a.py', ['n-audit', 'n-decision']);
      const plainDigest = await sessionStart('compact', 'plain-d');
      expect(plain).toContain('Text von n-audit');
      expect(plainDigest).toContain('Text von n-audit');
      asWorker();
      setArm('textentzug');                                                          // hier liest die Kürzung das Feld und wirft
      seed('w-d', 'a.py', ['n-audit', 'n-decision']);
      expect(await blockOf('b.py', { sessionId: 'w' })).toBe(plain);
      expect(await sessionStart('compact', 'w-d')).toBe(plainDigest);
      expect(armRows().map(r => r.arm)).toEqual(['textentzug']);                     // die Zuteilung selbst ging durch
    } finally {
      spy.mockRestore();
    }
  });

  it('B4 ein unbrauchbarer Wert im Feld ausnahme (alles außer dem Wert false) stört die Zustellung nicht und entzieht nichts (H1)', async () => {
    // Nur ausnahme === false entzieht den Text. Auch das, was nach false aussieht (0, null, 'false'), sagt nichts Ausdrückliches.
    const faelle: [unknown, boolean][] = [['ja', false], [null, false], [{}, false], [1, false], [[], false], [0, false], ['false', false], [false, true]];
    setVault(Object.fromEntries(faelle.map(([v], i) => [`j${i}.py`, [ofKind('audit', { slug: `n-j${i}`, text: `Text von n-j${i}`, ausnahme: v })]])));
    asWorker();
    setArm('textentzug');
    for (const [i, [, entzogen]] of faelle.entries()) {
      const out = (await blockOf(`j${i}.py`, { sessionId: `j${i}` }))!;
      expect(out).toContain(`[[n-j${i}]]`);
      expect([i, out.includes(`Text von n-j${i}`)]).toEqual([i, !entzogen]);   // false entzieht, jeder andere Wert nicht
    }
  });

  it('B5 vaultLabelWouldAppear wirft nie: ein Fehler beim Bestimmen heißt nein', async () => {
    const { vaultLabelWouldAppear } = await loadNotes();
    const kaputt = { slug: 'x', title: 't', get text(): string { throw new Error('kaputt'); } };
    expect(vaultLabelWouldAppear([kaputt])).toBe(false);
    expect(vaultLabelWouldAppear([ofKind('decision')])).toBe(true);   // Gegenprobe: die Funktion sagt auch ja
    expect(vaultLabelWouldAppear([note('f')])).toBe(false);
  });
});
