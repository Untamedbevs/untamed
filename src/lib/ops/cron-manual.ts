/**
 * A scheduled job started by hand from the admin ("Run now").
 *
 * The admin route runs the job's own handler inside this context. The cron
 * wrapper sees the context and lets the run through without the cron secret
 * and without the interval gate. The context lives only inside this server
 * process for the length of that call: nothing a request carries (a header, a
 * query string) can create it, so it cannot be forged from outside.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

export interface ManualRun {
  /** The staff member (super admin) who pressed the button. */
  staffId: string
}

const manualRuns = new AsyncLocalStorage<ManualRun>()

export function runManually<T>(run: ManualRun, fn: () => Promise<T>): Promise<T> {
  return manualRuns.run(run, fn)
}

export function currentManualRun(): ManualRun | undefined {
  return manualRuns.getStore()
}
