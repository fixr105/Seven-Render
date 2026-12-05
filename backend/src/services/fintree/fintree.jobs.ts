/**
 * The only two background intervals the Fintree integration is allowed to have:
 *   - loan-status-batch sweep every 15 min (only rows with poll_again / pollable next_step)
 *   - dealer-list sync twice a day
 * Both no-op unless Config `fintree_product_ids` is set, so an unconfigured deploy costs nothing.
 */

import { defaultLogger } from '../../utils/logger.js';
import { loadFintreeConfig } from './fintreeClient.js';
import { sweepLoans, syncDealers } from './fintree.service.js';

const SWEEP_MS = 15 * 60_000;
const DEALER_SYNC_MS = 12 * 3_600_000;

let timers: NodeJS.Timeout[] = [];

async function enabled(): Promise<boolean> {
  try {
    const cfg = await loadFintreeConfig(true);
    return Boolean(cfg.toolsUrl) && cfg.productIds.length > 0;
  } catch {
    return false;
  }
}

export function startFintreeJobs(): void {
  if (timers.length) return;
  const run = (name: string, fn: () => Promise<unknown>) => async () => {
    if (!(await enabled())) return;
    try {
      const out = await fn();
      defaultLogger.info(`fintree.job.${name}`, { result: out });
    } catch (err) {
      defaultLogger.error(`fintree.job.${name}.failed`, { error: (err as Error).message });
    }
  };
  timers.push(setInterval(run('sweep', sweepLoans), SWEEP_MS));
  timers.push(setInterval(run('dealer_sync', syncDealers), DEALER_SYNC_MS));
  for (const t of timers) t.unref();
  defaultLogger.info('fintree.jobs.started', { sweep_min: 15, dealer_sync_h: 12 });
}

export function stopFintreeJobs(): void {
  for (const t of timers) clearInterval(t);
  timers = [];
}
