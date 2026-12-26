/**
 * GET /api/cron/motor-pendientes  (Authorization: Bearer CRON_SECRET, o ?secret=)
 *
 * Reintenta el registro en el motor contable propio de las ventas (facturas,
 * notas de débito y de crédito) que quedaron pendientes: el motor no respondió,
 * el proceso se cortó entre el CAE y el registro, o un error ya corregido.
 * El alta es idempotente por id, así que reintentar no duplica nada.
 *
 * Con MOTOR_CONTABLE apagado no hace nada. Sin secret devuelve la última corrida.
 * Sugerido en el crontab del servidor: cada 10 minutos.
 */
import { NextRequest, NextResponse } from 'next/server'
import { cronSecretFromRequest, isCronSecretValid } from '@/lib/cron-auth'
import { runCronJob, getCronStatus, cronSkippedResponse, type CronJob } from '@/lib/cron-run'
import { motorHabilitado } from '@/lib/motor/cliente'
import { registrarPendientesMotor } from '@/lib/motor/ventas'
import { logger } from '@/lib/logger'

const JOB: CronJob = 'motor-pendientes'

export async function GET(req: NextRequest) {
  const secret = cronSecretFromRequest(req)
  if (!secret) {
    const { last, running } = await getCronStatus(JOB)
    return NextResponse.json({
      habilitado: motorHabilitado(),
      last: last ? { status: last.status, at: last.finishedAt, result: last.result, error: last.error } : null,
      running: running ? { since: running.startedAt } : null,
    })
  }
  if (!isCronSecretValid(secret)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!motorHabilitado()) return NextResponse.json({ status: 'ok', habilitado: false, revisadas: 0 })

  try {
    const outcome = await runCronJob(JOB, () => registrarPendientesMotor())
    if (outcome.skipped) return NextResponse.json(cronSkippedResponse(outcome.reason), { status: 409 })
    const r = outcome.result
    if (r.revisadas) logger.info(`[CRON motor-pendientes] ${r.revisadas} revisadas: ${r.ok} registradas, ${r.pendientes} pendientes, ${r.errores} con error`)
    return NextResponse.json({ status: 'ok', habilitado: true, ...r })
  } catch (error) {
    const msg = (error as Error).message
    logger.error(`[CRON motor-pendientes] Falló: ${msg}`)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
