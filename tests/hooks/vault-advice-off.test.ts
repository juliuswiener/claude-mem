// ORCH_ADVICE=off in claude-mem: kein Vault-Notiz-Block im Datei-Gate, kein Digest nach der Verdichtung, keine breite Notiz beim Start; Arm minimal-aus markiert die Zustellung (Vault-Versuch). Nur der Wert off wirkt.
import { describe, it, expect, beforeEach, afterEach, afterAll, spyOn, mock } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, existsSync, readFileSync } from 'fs';
import { tmpdir, homedir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { Database } from 'bun:sqlite';

const ROOT = process.env.CM_ROOT ?? join(import.meta.dir, "..", "..");
const S = (p: string) => `${ROOT}/src/${p}`;
// Same mock/restore convention as file-context-vault.test.ts: mock.module is process-global and sticky,
// so snapshot the real modules first and re-register them in afterAll (else file-context.test.ts breaks
// when it runs after this file in one process).
const realSDM = { ...(await import(S('shared/SettingsDefaultsManager.js'))) };
const realPN = { ...(await import(S('utils/project-name.js'))) };
const realPF = { ...(await import(S('utils/project-filter.js'))) };
mock.module(S('shared/SettingsDefaultsManager.js'), () => ({
  SettingsDefaultsManager: {
    get: (key: string) => (key === 'CLAUDE_MEM_DATA_DIR' ? join(homedir(), '.claude-mem') : ''),
    getInt: () => 0,
    loadFromFile: () => ({ CLAUDE_MEM_EXCLUDED_PROJECTS: [] }),
  },
}));
const realWU = { ...(await import(S('shared/worker-utils.js'))) };
mock.module(S('shared/worker-utils.js'), () => ({
  ...realWU,
  ensureWorkerRunning: () => Promise.resolve(true),
  getWorkerPort: () => 37777,
  workerHttpRequest: () => Promise.reject(new Error('kein Worker im Test')),
  executeWithWorkerFallback: () => Promise.resolve('TIMELINE'),
  isWorkerFallback: () => false,
}));
mock.module(S('utils/project-name.js'), () => ({
  getProjectName: () => 'test-project',
  getProjectContext: () => ({ allProjects: ['test-project'] }),
  resolveHookProjectPath: (p: string) => p,
}));
mock.module(S('utils/project-filter.js'), () => ({ isProjectExcluded: () => false }));

afterAll(() => {
  mock.module(S('shared/SettingsDefaultsManager.js'), () => realSDM);
  mock.module(S('shared/worker-utils.js'), () => realWU);
  mock.module(S('utils/project-name.js'), () => realPN);
  mock.module(S('utils/project-filter.js'), () => realPF);
});

const { contextHandler } = await import(S('cli/handlers/context.js'));
const { fileContextHandler } = await import(S('cli/handlers/file-context.js'));
const { claimVaultNoteDelivery } = await import(S('cli/handlers/file-context-dedupe.js'));
const { logger } = await import(S('utils/logger.js'));

let tmpDir: string;
let spies: any[] = [];
const saved: Record<string, string | undefined> = {};
const KEYS = ['CLAUDE_MEM_DATA_DIR', 'NORD_VAULT_CONTEXT_CMD', 'ORCH_ROLE', 'ORCH_TASK_ID', 'ORCH_ADVICE'];
const abs = (f: string) => join(tmpDir, f);
const dbPath = () => join(tmpDir, 'data', 'claude-mem.db');
const LABEL_HEAD = 'Vault-Notizen, die diese Datei regieren';
const note = (slug: string) => ({
  slug, title: `Titel ${slug}`, type: 'decision', verified: '2026-09-26', created: '2026-10-01', match: 'exact',
  broad_content: false, npatterns: 1, path: `/v/decisions/${slug}.md`, section: 'Entschieden', text: `Text von ${slug}`,
});

/** Attrappe fuer den Vault: je Datei Notizen; `--broad` liefert die breite Notiz; calls.log haelt jede argv. */
function setVault() {
  const files: Record<string, unknown[]> = { 'a.py': [note('p')] };
  let body = `echo "$@" >> '${join(tmpDir, 'calls.log')}'\nif [ "$1" = --broad ]; then cat '${join(tmpDir, 'broad.json')}'; exit 0; fi\ncase "$4" in\n`;
  for (const [f, notes] of Object.entries(files)) {
    writeFileSync(join(tmpDir, `n-${f}.json`), JSON.stringify([{ path: f, notes }]));
    writeFileSync(join(tmpDir, f), 'x');
    body += `  ${f}) cat '${join(tmpDir, `n-${f}.json`)}';;\n`;
  }
  body += '  *) echo "[]";;\nesac';
  writeFileSync(join(tmpDir, 'broad.json'), JSON.stringify({ notes: [{ slug: 'breit', title: 'Breite Notiz', type: 'decision', section: 'Kurzfassung', text: 'Breiter Text', path: '/v/decisions/breit.md' }] }));
  const script = join(tmpDir, 'fake-context');
  writeFileSync(script, `#!/bin/sh\n${body}\n`);
  chmodSync(script, 0o755);
  process.env.NORD_VAULT_CONTEXT_CMD = script;
}
const callsLog = () => (existsSync(join(tmpDir, 'calls.log')) ? readFileSync(join(tmpDir, 'calls.log'), 'utf8') : '');
function armRows(): any[] {
  if (!existsSync(dbPath())) return [];
  const db = new Database(dbPath(), { readonly: true });
  try { return db.query('SELECT session_id, agent_id, file_path, arm, task_id, text_entzogen FROM vault_arm_deliveries ORDER BY rowid').all() as any[]; }
  catch { return []; } finally { db.close(); }
}
const gate = async (toolName: string, sessionId = 's1') =>
  (await fileContextHandler.execute({ sessionId, cwd: tmpDir, toolName, toolInput: { file_path: abs('a.py') } } as any))
    .hookSpecificOutput?.additionalContext as string | undefined;
const start = async (src: string, sessionId = 'main') =>
  (await contextHandler.execute({ sessionId, cwd: tmpDir, platform: 'claude-code', sessionSource: src } as any))
    .hookSpecificOutput!.additionalContext as string;
const advice = (v: string | undefined) => { if (v === undefined) delete process.env.ORCH_ADVICE; else process.env.ORCH_ADVICE = v; };

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'advice-off-'));
  spawnSync('git', ['init', '-q', tmpDir]);
  for (const k of KEYS) saved[k] = process.env[k];
  process.env.CLAUDE_MEM_DATA_DIR = join(tmpDir, 'data');
  process.env.ORCH_ROLE = 'worker';
  process.env.ORCH_TASK_ID = 'orch-test-task';
  delete process.env.ORCH_ADVICE;
  setVault();
  spies = [spyOn(logger, 'info'), spyOn(logger, 'debug'), spyOn(logger, 'warn'), spyOn(logger, 'error')].map(s => s.mockImplementation(() => {}));
});
afterEach(() => {
  spies.forEach(s => s.mockRestore());
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

describe('ORCH_ADVICE=off — Weg 1: Datei-Gate (Read, Edit, Write)', () => {
  for (const tool of ['Read', 'Edit', 'Write']) {
    it(`${tool} F1 ohne Variable: Block da, Arm-Zeile fehlt (keine Konfiguration), wie heute`, async () => {
      const block = await gate(tool);
      expect(block).toContain(LABEL_HEAD);
      expect(block).toContain('Text von p');
      expect(armRows()).toEqual([]);
    });
    it(`${tool} F2 mit off: kein Block, genau eine Zeile Arm minimal-aus mit Auftrag`, async () => {
      advice('off');
      expect(await gate(tool)).toBeUndefined();
      expect(armRows().map(r => [r.session_id, r.agent_id, r.file_path, r.arm, r.task_id, r.text_entzogen]))
        .toEqual([['s1', '', abs('a.py'), 'minimal-aus', 'orch-test-task', 0]]);
    });
  }
  it('F2b mit off: ein zweiter Read derselben Datei macht keine zweite Zeile', async () => {
    advice('off');
    await gate('Read'); await gate('Read');
    expect(armRows()).toHaveLength(1);
  });
  for (const v of ['on', '1', '', 'OFF', ' off']) {
    it(`F3 Wert ${JSON.stringify(v)} gilt wie ohne Variable (nur der Wert off wirkt)`, async () => {
      advice(v);
      const block = await gate('Read');
      expect(block).toContain('Text von p');
      expect(armRows()).toEqual([]);
    });
  }
});

describe('ORCH_ADVICE=off — Weg 2: nach der Verdichtung', () => {
  const seed = (s: string) => claimVaultNoteDelivery(s, '', abs('a.py'), ['p']);
  it('F1 ohne Variable: der Digest steht im Kontext', async () => {
    seed('main');
    expect(await start('compact')).toContain('Vault-Notizen aus der bisherigen Arbeit');
  });
  it('F2 mit off: kein Digest, nur die Zeitleiste; der Schnitt (Claim-Loeschung) laeuft trotzdem', async () => {
    seed('main');
    advice('off');
    expect(await start('compact')).toBe('TIMELINE');
    expect(claimVaultNoteDelivery('main', '', abs('a.py'), ['p'])).toBe(true); // Claim war weg -> neu zu gewinnen
  });
  for (const v of ['on', '1', '']) {
    it(`F3 Wert ${JSON.stringify(v)} gilt wie ohne Variable`, async () => {
      seed('main');
      advice(v);
      expect(await start('compact')).toContain('Vault-Notizen aus der bisherigen Arbeit');
    });
  }
});

describe('ORCH_ADVICE=off — Weg 3: breite Notizen beim Start (ohne Arm, keine Zeile)', () => {
  for (const src of ['startup', 'resume', 'clear']) {
    it(`${src} F1 ohne Variable: breite Notizen da`, async () => {
      expect(await start(src)).toContain('Breite Vault-Notizen');
    });
    it(`${src} F2 mit off: keine breite Notiz, kein Vault-Aufruf, keine Zeile`, async () => {
      advice('off');
      expect(await start(src)).toBe('TIMELINE');
      expect(callsLog()).not.toContain('--broad');
      expect(armRows()).toEqual([]);
    });
  }
  for (const v of ['on', '1', '']) {
    it(`F3 Wert ${JSON.stringify(v)} gilt wie ohne Variable`, async () => {
      advice(v);
      expect(await start('startup')).toContain('Breite Vault-Notizen');
    });
  }
});
