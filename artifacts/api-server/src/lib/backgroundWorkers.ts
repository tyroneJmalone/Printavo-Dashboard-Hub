/**
 * Development-only background-worker isolation.
 *
 * When HUB_DEV_DISABLE_BACKGROUND_WORKERS=true is set in a NON-production
 * runtime, the API boots and serves requests but starts none of the
 * background workers (Printavo sync, file mirror, catalog refresh/AI tagging,
 * swatch measuring, task sync, email sync, AutoPrint, SepScope, etc.).
 *
 * Production ignores the flag entirely: if NODE_ENV is "production" or the
 * process runs inside a Replit deployment, every worker starts as before.
 */

export const DEV_WORKER_ISOLATION_FLAG = "HUB_DEV_DISABLE_BACKGROUND_WORKERS";

type Env = Record<string, string | undefined>;

export function backgroundWorkersIsolated(env: Env = process.env): boolean {
  if (env.NODE_ENV === "production") return false;
  if (env.REPLIT_DEPLOYMENT) return false;
  return env[DEV_WORKER_ISOLATION_FLAG] === "true";
}

export interface WorkerStarter {
  name: string;
  start: () => void;
}

export interface WorkerLaunchResult {
  isolated: boolean;
  started: string[];
  skipped: string[];
}

interface MinimalLogger {
  info: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
  error: (obj: object, msg: string) => void;
}

export function launchBackgroundWorkers(
  starters: WorkerStarter[],
  log: MinimalLogger,
  env: Env = process.env,
): WorkerLaunchResult {
  const names = starters.map((s) => s.name);
  if (backgroundWorkersIsolated(env)) {
    log.warn(
      { flag: DEV_WORKER_ISOLATION_FLAG, skipped: names },
      "DEV WORKER ISOLATION ACTIVE — no background workers started",
    );
    return { isolated: true, started: [], skipped: names };
  }
  const started: string[] = [];
  for (const s of starters) {
    try {
      s.start();
      started.push(s.name);
    } catch (err) {
      log.error({ err, worker: s.name }, "background worker failed to start");
    }
  }
  return { isolated: false, started, skipped: [] };
}
