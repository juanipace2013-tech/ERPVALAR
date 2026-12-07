/**
 * GET /api/cron/comprar-sync
 *
 * Barre el buscador público de COMPR.AR (compras del Estado nacional) y carga
 * en /exiros, como plataforma COMPRAR, los procesos publicados que tienen
 * renglones de nuestro rubro (válvulas, instrumentos, etc.). No usa login.
 * Pensado para correr una vez por día hábil vía crontab del VPS.
 *
 * Modos:
 *   GET /api/cron/comprar-sync
 *     → { lastRun, lastError, running }   (estado de la última corrida)
 *
 *   GET /api/cron/comprar-sync?secret=CRON_SECRET&max=60
 *     → corre el barrido; `max` = tope de pliegos a abrir en esta corrida.
 *
 * Rubros: COMPRAR_RUBROS (ids del combo "Rubro" separados por coma); sin la
 * variable usa COMPRAR_RUBROS_DEFAULT de src/lib/comprar/sweep.ts.
 *
 * Mismo patrón de auth, lock y forma de respuesta que los otros /api/cron/*.
 */

import { cronSecretFromRequest, isCronSecretValid } from '@/lib/cron-auth'
import { NextRequest, NextResponse } from 'next/server'
import { logger } from '@/lib/logger'
import { runCronJob, getCronStatus, cronSkippedResponse, type CronJob } from '@/lib/cron-run'
import { sweepComprar, type ComprarSweepResult } from '@/lib/comprar/sweep'

const JOB: CronJob = 'comprar-sync'

export const maxDuration = 600

export async function GET(req: NextRequest) {
  const secret = cronSecretFromRequest(req)

  if (!secret) {
    const { last, running } = await getCronStatus(JOB)
    return NextResponse.json({
      lastRun: last?.status === 'OK' ? (last.result as unknown as ComprarSweepResult) : null,
      lastError: last?.status === 'ERROR' ? { at: last.finishedAt, error: last.error } : null,
      running: running ? { since: running.startedAt } : null,
    })
  }

  if (!isCronSecretValid(secret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const maxRaw = Number(req.nextUrl.searchParams.get('max'))
  const maxDetalles = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.min(maxRaw, 300) : undefined

  try {
    const outcome = await runCronJob(JOB, () => sweepComprar({ maxDetalles }))
    if (outcome.skipped) {
      return NextResponse.json(cronSkippedResponse(outcome.reason), { status: 409 })
    }
    return NextResponse.json({ status: 'ok', ...outcome.result })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.error('[CRON comprar-sync] Error en la corrida', error)
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
