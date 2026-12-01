/**
 * GET /api/cron/monitor-riesgo-clientes  (Authorization: Bearer CRON_SECRET)
 *
 * Revisa un lote de la cartera de clientes contra BCRA, ARCA y la base de
 * apócrifas, y avisa por mail (RIESGO_ALERT_EMAIL) los que empeoraron.
 * Ver src/lib/riesgo/monitor.ts. Pensado para correr una vez por día, de
 * noche (tarda ~10 min con el lote por defecto).
 *
 * GET sin secret devuelve el estado de la última corrida.
 */
import { NextRequest, NextResponse } from 'next/server'
import { cronSecretFromRequest, isCronSecretValid } from '@/lib/cron-auth'
import { runCronJob, getCronStatus, cronSkippedResponse, type CronJob } from '@/lib/cron-run'
import { monitorearCartera } from '@/lib/riesgo/monitor'
import { logger } from '@/lib/logger'

export const maxDuration = 1500

const JOB: CronJob = 'monitor-riesgo-clientes'

export async function GET(req: NextRequest) {
  const secret = cronSecretFromRequest(req)

  if (!secret) {
    const { last, running } = await getCronStatus(JOB)
    return NextResponse.json({
      last: last ? { status: last.status, at: last.finishedAt, result: last.result, error: last.error } : null,
      running: running ? { since: running.startedAt } : null,
    })
  }

  if (!isCronSecretValid(secret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const outcome = await runCronJob(JOB, monitorearCartera)
    if (outcome.skipped) {
      return NextResponse.json(cronSkippedResponse(outcome.reason), { status: 409 })
    }
    return NextResponse.json({ status: 'ok', ...outcome.result })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.error('[CRON] monitor-riesgo-clientes FAILED:', message)
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
