/**
 * POST /api/cron/comprar-ingest
 *
 * Recibe el barrido de COMPR.AR hecho desde una PC de la oficina
 * (scripts/comprar-barrido-local.ts). comprar.gob.ar no acepta conexiones desde
 * este servidor, así que el recorrido del portal corre afuera y acá queda solo
 * el guardado: filtro de rubro, clasificación con IA y alta en /exiros.
 *
 * Auth: Authorization: Bearer CRON_SECRET (igual que los otros /api/cron/*).
 *
 * Cuerpo (JSON), según `op`:
 *   { op: 'inicio' }                          → { runId }  (409 si ya hay una corrida)
 *   { op: 'tanda', procesos: [{numero, apertura}] } → { vistos: string[] }
 *   { op: 'proceso', proc, url, renglones }   → { cargada: boolean }
 *   { op: 'fin', runId, result | error }      → { ok: true }
 *
 * La corrida queda en cron_runs como 'comprar-sync': GET /api/cron/comprar-sync
 * (sin secret) muestra la última.
 */

import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { cronSecretFromRequest, isCronSecretValid } from '@/lib/cron-auth'
import { acquireCronRun, finishCronRun, cronSkippedResponse } from '@/lib/cron-run'
import { logger } from '@/lib/logger'
import { comprarDbStore } from '@/lib/comprar/sweep'

export const maxDuration = 120

const fecha = z
  .string()
  .nullable()
  .transform((s) => {
    if (!s) return null
    const d = new Date(s)
    return Number.isNaN(d.getTime()) ? null : d
  })

const texto = z.string().max(2000)
const textoOpcional = texto.nullable()

const cuerpo = z.discriminatedUnion('op', [
  z.object({ op: z.literal('inicio') }),
  z.object({
    op: z.literal('tanda'),
    procesos: z.array(z.object({ numero: texto.min(1), apertura: fecha })).max(200),
  }),
  z.object({
    op: z.literal('proceso'),
    proc: z.object({
      numero: texto.min(1),
      titulo: texto,
      tipo: textoOpcional,
      apertura: fecha,
      uoc: textoOpcional,
      organismo: textoOpcional,
    }),
    url: z.string().url().startsWith('https://comprar.gob.ar/'),
    renglones: z
      .array(
        z.object({
          nro: z.number().int(),
          objetoGasto: textoOpcional,
          codigo: textoOpcional,
          descripcion: z.string().max(20000),
          cantidad: z.number().nullable(),
          unidad: textoOpcional,
        })
      )
      .max(5000),
  }),
  z.object({
    op: z.literal('fin'),
    runId: z.string().min(1),
    result: z.record(z.string(), z.unknown()).optional(),
    error: z.string().max(4000).optional(),
  }),
])

export async function POST(req: NextRequest) {
  if (!isCronSecretValid(cronSecretFromRequest(req))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const parsed = cuerpo.safeParse(await req.json().catch(() => null))
  if (!parsed.success) {
    return NextResponse.json({ error: 'Cuerpo inválido', detalle: parsed.error.issues.slice(0, 5) }, { status: 400 })
  }
  const body = parsed.data

  try {
    switch (body.op) {
      case 'inicio': {
        const run = await acquireCronRun('comprar-sync')
        if (!run) return NextResponse.json(cronSkippedResponse('Ya hay una corrida en curso'), { status: 409 })
        return NextResponse.json({ runId: run.id })
      }
      case 'tanda':
        return NextResponse.json({ vistos: await comprarDbStore.tanda(body.procesos) })
      case 'proceso':
        return NextResponse.json({
          cargada: await comprarDbStore.guardar(body.proc, { url: body.url, renglones: body.renglones }),
        })
      case 'fin':
        await finishCronRun(body.runId, body.error ? 'ERROR' : 'OK', { result: body.result, error: body.error })
        return NextResponse.json({ ok: true })
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.error(`[CRON comprar-ingest] Error en op ${body.op}`, error)
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
