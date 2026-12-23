// Zufallsvergleich der Vault-Zustellung: welchem Arm eine Worker-Sitzung angehört.
// Vault-Eintrag backlog/vault/ob-die-zugestellten-notizen-die-arbeit-der-worker-verbessern-misst-nur-ein-zufallsvergleich.
//
// Drei Gruppen ohne Überschneidung, zugeteilt per Hash der session_id (keine Zufallszahl: gleiche ID,
// gleicher Arm, in jedem Prozess):
//   kontrolle     heutiges Verhalten; der Rest der Anteile
//   ohne-etikett  der Zusatz „Vorgeschichte (Stand …)“ entfällt
//   textentzug    Audit und Research stehen im Textplatz nur als Titelzeile; nur mit Freigabe-Marke
// Anteile, Salz und der Pfad der Marke stehen in <Datenordner>/vault-arm.json. Ohne gültige Datei gibt es
// keine Zuteilung, und der Block ist byte-gleich zu dem ohne diesen Vergleich:
//   { "salt": "2026-11", "anteile": { "ohne-etikett": 33, "textentzug": 10 }, "freigabe_marke": "/pfad/zur/marke" }
// Ohne die Marke (eine vorhandene Datei) wird nie `textentzug` zugeteilt; wer in dessen Anteil fällt, ist Kontrolle.
// Dieses Modul wirft nie: jede Panne heißt „keine Zuteilung“.
import { createHash } from 'crypto';
import { readFileSync, statSync } from 'fs';
import { join } from 'path';
import { resolveDataDir } from '../../shared/paths.js';
import { logger } from '../../utils/logger.js';

export type VaultArm = 'kontrolle' | 'ohne-etikett' | 'textentzug' | 'minimal-aus';

export interface ArmShares { salt: string; ohneEtikett: number; textentzug: number } // Prozent; kontrolle ist der Rest
export interface VaultArmAssignment { arm: VaultArm; taskId: string }

const CONFIG_FILE = 'vault-arm.json';
const SHARE_KEYS = ['ohne-etikett', 'textentzug'];
// ponytail: orch legt Arbeitsbäume unter .../orch[-N]/[sessions/<id>/]tasks/<auftrag>/worktree an; ein Worker
// außerhalb dieser Form (zum Beispiel ~/.cache/ts-build-tmp/wt-…) wird nur über ORCH_ROLE erkannt.
const WORKER_CWD = /\/orch[^/]*\/(?:sessions\/[^/]+\/)?tasks\/[^/]+\/worktree(?:\/|$)/;

/** Hash von Salz und session_id als Zahl in [0, 100). */
function hashPercent(salt: string, sessionId: string): number {
  const digest = createHash('sha256').update(`${salt}\n${sessionId}`).digest();
  return (digest.readUIntBE(0, 6) / 2 ** 48) * 100;
}

/** Der Arm einer Sitzung: reine Funktion von session_id, Anteilen und Freigabe. */
export function vaultArmFor(sessionId: string, shares: ArmShares, released: boolean): VaultArm {
  const u = hashPercent(shares.salt, sessionId);
  if (u < shares.ohneEtikett) return 'ohne-etikett';
  if (u < shares.ohneEtikett + shares.textentzug) return released ? 'textentzug' : 'kontrolle';
  return 'kontrolle';
}

/** ORCH_ROLE entscheidet, wo es gesetzt ist (`main` ist kein Worker); sonst der Arbeitsbaum-Pfad des cwd. */
export function isWorkerSession(env: NodeJS.ProcessEnv, cwd: string | undefined): boolean {
  const role = env.ORCH_ROLE?.trim();
  return role ? role === 'worker' : WORKER_CWD.test(cwd ?? '');
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isShare = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function readConfig(): (ArmShares & { marke: string }) | null {
  const raw: unknown = JSON.parse(readFileSync(join(resolveDataDir(), CONFIG_FILE), 'utf8'));
  if (!isRecord(raw) || !isRecord(raw.anteile)) return null;
  const salt = raw.salt ?? '';
  const marke = raw.freigabe_marke ?? '';
  if (typeof salt !== 'string' || typeof marke !== 'string') return null;
  if (Object.keys(raw.anteile).some(k => !SHARE_KEYS.includes(k))) return null;
  const ohneEtikett = raw.anteile['ohne-etikett'] ?? 0;
  const textentzug = raw.anteile.textentzug ?? 0;
  if (!isShare(ohneEtikett) || !isShare(textentzug) || ohneEtikett + textentzug > 100 + 1e-9) return null;
  return { salt, ohneEtikett, textentzug, marke };
}

const markerExists = (marke: string): boolean => {
  try { return marke !== '' && statSync(marke).isFile(); } catch { return false; }
};

/**
 * Arm und Auftrag dieser Sitzung, oder null: kein Worker, keine (gültige) Konfiguration, keine session_id.
 * Fail-open: jeder Fehler hier (Umgebung, Konfiguration lesen, Hash, Marke) heißt "keine Zuteilung", nie eine
 * ausbleibende Zustellung. Eine fehlende Datei ist der Normalfall vor dem Start und bleibt still.
 */
export function resolveVaultArm(
  sessionId: string | undefined,
  cwd: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): VaultArmAssignment | null {
  try {
    if (!sessionId) return null;
    if (env.ORCH_ADVICE === 'off') return { arm: 'minimal-aus', taskId: env.ORCH_TASK_ID?.trim() ?? '' };
    if (!isWorkerSession(env, cwd)) return null;
    const cfg = readConfig();
    if (!cfg) return null;
    return { arm: vaultArmFor(sessionId, cfg, markerExists(cfg.marke)), taskId: env.ORCH_TASK_ID?.trim() ?? '' };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      logger.debug('HOOK', 'vault arm assignment failed, delivering without arm', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return null;
  }
}
