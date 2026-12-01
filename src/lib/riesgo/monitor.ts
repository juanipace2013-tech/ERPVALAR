/**
 * Monitor de riesgo de la cartera de clientes.
 *
 * Cada corrida (cron /api/cron/monitor-riesgo-clientes) revisa un lote de
 * clientes — los que hace más tiempo que no se miran — contra el BCRA
 * (situación y cheques rechazados), el padrón de ARCA (CUIT activo) y la base
 * de apócrifas, compara con la última foto guardada (customer_risk_snapshots)
 * y manda UN mail con los que empeoraron.
 *
 * Va por lotes porque el BCRA limita por IP (10 s entre consultas): con el
 * lote por defecto (60) una corrida tarda ~10 min y la cartera completa se
 * recorre en varios días. Los datos del BCRA cambian una vez por mes.
 *
 * Cartera = clientes activos con CUIT argentino y saldo deudor, o con alguna
 * cotización en los últimos 12 meses.
 */
import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'
import { sendMail } from '@/lib/email/microsoft-graph'
import { isArcaConfigured } from '@/lib/arca/config'
import { consultarPersona } from '@/lib/arca/padron'
import { consultarCentralDeudores, formatCuit } from './bcra-deudores'
import { actualizarBaseApoc } from './apoc'

const LOTE_DEFAULT = 60
const PRESUPUESTO_MS = 20 * 60 * 1000 // por debajo de los 30 min del lock de cron_runs

const SITUACION: Record<number, string> = {
  0: 'sin deudas',
  1: 'normal',
  2: 'con seguimiento',
  3: 'con problemas',
  4: 'alto riesgo',
  5: 'irrecuperable',
}

export interface FotoRiesgo {
  /** null = el BCRA no respondió (no se compara) */
  situacionPeor: number | null
  chequesRechazados: number | null
  /** null = ARCA no respondió (no se compara) */
  arcaActivo: boolean | null
  apocrifo: boolean
}

/**
 * Qué empeoró entre la foto anterior y la nueva (textos para el mail).
 * Sin foto anterior (primera revisión) solo avisa lo grave: apócrifo,
 * situación 3 o peor, CUIT inactivo.
 */
export function detectarCambios(prev: FotoRiesgo | null, next: FotoRiesgo): string[] {
  const cambios: string[] = []
  const sit = (n: number) => `${n} (${SITUACION[n] ?? 'desconocida'})`

  if (!prev) {
    if (next.apocrifo) cambios.push('Figura en la base de facturas apócrifas de ARCA')
    if (next.situacionPeor != null && next.situacionPeor >= 3) {
      cambios.push(`Situación BCRA ${sit(next.situacionPeor)}`)
    }
    if (next.arcaActivo === false) cambios.push('CUIT inactivo en ARCA')
    return cambios
  }

  if (next.apocrifo && !prev.apocrifo) cambios.push('Entró a la base de facturas apócrifas de ARCA')
  if (
    next.situacionPeor != null &&
    prev.situacionPeor != null &&
    next.situacionPeor > prev.situacionPeor &&
    next.situacionPeor >= 2
  ) {
    cambios.push(`Situación BCRA pasó de ${sit(prev.situacionPeor)} a ${sit(next.situacionPeor)}`)
  }
  if (
    next.chequesRechazados != null &&
    prev.chequesRechazados != null &&
    next.chequesRechazados > prev.chequesRechazados
  ) {
    const nuevos = next.chequesRechazados - prev.chequesRechazados
    cambios.push(
      `${nuevos} cheque${nuevos === 1 ? '' : 's'} rechazado${nuevos === 1 ? '' : 's'} nuevo${nuevos === 1 ? '' : 's'} (total ${next.chequesRechazados})`
    )
  }
  if (next.arcaActivo === false && prev.arcaActivo === true) cambios.push('El CUIT pasó a inactivo en ARCA')
  return cambios
}

export interface AlertaRiesgo {
  cuit: string
  nombre: string
  saldo: number
  cambios: string[]
}

export interface ResultadoMonitor {
  cartera: number
  revisados: number
  bcraSinRespuesta: number
  alertas: AlertaRiesgo[]
  apoc: { total: number } | { error: string }
  mailEnviado: boolean
  duration: string
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

async function enviarMailAlertas(alertas: AlertaRiesgo[]): Promise<boolean> {
  const to = process.env.RIESGO_ALERT_EMAIL ?? 'administracion@val-ar.com.ar'
  const base = (process.env.NEXTAUTH_URL ?? 'https://crm.val-ar.com.ar').replace(/\/$/, '')
  const pesos = (n: number) => n.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  const subject = `[ERP] Riesgo de clientes: ${alertas.length} con novedades`
  const html =
    `<p>El control de la cartera encontró clientes cuya situación empeoró:</p><ul>` +
    alertas
      .map(
        (a) =>
          `<li><strong>${esc(a.nombre)}</strong> (CUIT ${formatCuit(a.cuit)}, saldo $ ${pesos(a.saldo)}): ` +
          `${a.cambios.map(esc).join('; ')}. ` +
          `<a href="${base}/analisis-crediticio?cuit=${a.cuit}">Ver análisis</a></li>`
      )
      .join('') +
    `</ul><p>Fuentes: Central de Deudores del BCRA, padrón de ARCA y base de facturas apócrifas de ARCA.</p>`
  const text = alertas
    .map((a) => `${a.nombre} (CUIT ${formatCuit(a.cuit)}, saldo $ ${pesos(a.saldo)}): ${a.cambios.join('; ')}`)
    .join('\n')
  try {
    await sendMail({ to, subject, html, text })
    return true
  } catch (e) {
    logger.error('[Riesgo] No se pudo mandar el mail de alertas', e)
    return false
  }
}

export async function monitorearCartera(): Promise<ResultadoMonitor> {
  const inicio = Date.now()
  const lote = Number(process.env.RIESGO_MONITOR_LOTE) > 0 ? Number(process.env.RIESGO_MONITOR_LOTE) : LOTE_DEFAULT

  // 1. Base de apócrifas al día (si falla, se sigue con la que haya)
  let apoc: ResultadoMonitor['apoc']
  try {
    apoc = await actualizarBaseApoc()
  } catch (e) {
    logger.error('[Riesgo] No se pudo actualizar la base de apócrifas', e)
    apoc = { error: e instanceof Error ? e.message : String(e) }
  }

  // 2. Cartera, ordenada por lo que hace más que no se revisa
  const hace12Meses = new Date()
  hace12Meses.setMonth(hace12Meses.getMonth() - 12)
  const clientes = await prisma.customer.findMany({
    where: {
      status: 'ACTIVE',
      OR: [{ balance: { gt: 0 } }, { quotes: { some: { date: { gte: hace12Meses } } } }],
    },
    select: { cuit: true, name: true, businessName: true, balance: true },
  })
  const cartera = clientes
    .map((c) => ({ ...c, cuit: c.cuit.replace(/\D/g, '') }))
    .filter((c) => /^\d{11}$/.test(c.cuit))

  const fotos = new Map(
    (await prisma.customerRiskSnapshot.findMany({ where: { cuit: { in: cartera.map((c) => c.cuit) } } })).map(
      (f) => [f.cuit, f]
    )
  )
  const pendientes = [...cartera]
    .sort((a, b) => (fotos.get(a.cuit)?.revisadoEl.getTime() ?? 0) - (fotos.get(b.cuit)?.revisadoEl.getTime() ?? 0))
    .slice(0, lote)

  const arcaDisponible = isArcaConfigured()
  const alertas: AlertaRiesgo[] = []
  let revisados = 0
  let bcraSinRespuesta = 0

  for (const cliente of pendientes) {
    if (Date.now() - inicio > PRESUPUESTO_MS) {
      logger.warn(`[Riesgo] Corte por tiempo: ${revisados}/${pendientes.length} revisados`)
      break
    }
    const { cuit } = cliente
    const previa = fotos.get(cuit) ?? null

    // BCRA (respeta el cooldown global compartido con la pantalla)
    const bcra = await consultarCentralDeudores(cuit)
    let situacionPeor = previa?.situacionPeor ?? null
    let chequesRechazados = previa?.chequesRechazados ?? null
    let montoDeuda: number | null = previa?.montoDeuda != null ? Number(previa.montoDeuda) : null
    let bcraRevisadoEl = previa?.bcraRevisadoEl ?? null
    if (bcra.tipo === 'ok') {
      situacionPeor = bcra.data.resumen.situacionPeor
      chequesRechazados = bcra.data.resumen.cantidadChequesRechazados
      montoDeuda = bcra.data.resumen.montoTotalDeuda
      bcraRevisadoEl = new Date()
      // La pantalla aprovecha la consulta: queda en el cache de 24 h
      await prisma.bcraCache
        .upsert({
          where: { cuit },
          update: { data: bcra.data as object, consultedAt: new Date() },
          create: { cuit, data: bcra.data as object },
        })
        .catch((e) => logger.warn(`[Riesgo] No se pudo cachear el BCRA de ${cuit}`, e))
    } else {
      bcraSinRespuesta++
    }

    // ARCA
    let arcaActivo: boolean | null = null
    let empleador: boolean | null = null
    if (arcaDisponible) {
      try {
        const p = await consultarPersona(cuit)
        arcaActivo = p.activo
        empleador = p.empleador
      } catch (e) {
        logger.info(`[Riesgo] ARCA sin datos para ${cuit}: ${e instanceof Error ? e.message : e}`)
      }
    }

    // Apócrifas
    const apocrifo = !!(await prisma.apocCuit.findUnique({ where: { cuit }, select: { cuit: true } }))

    const nueva: FotoRiesgo = {
      situacionPeor: bcra.tipo === 'ok' ? situacionPeor : null,
      chequesRechazados: bcra.tipo === 'ok' ? chequesRechazados : null,
      arcaActivo,
      apocrifo,
    }
    const cambios = detectarCambios(previa, nueva)
    if (cambios.length) {
      alertas.push({
        cuit,
        nombre: cliente.businessName?.trim() || cliente.name,
        saldo: Number(cliente.balance),
        cambios,
      })
    }

    const data = {
      situacionPeor,
      chequesRechazados,
      montoDeuda,
      // Si ARCA no respondió se conserva el último dato conocido
      arcaActivo: arcaActivo ?? previa?.arcaActivo ?? null,
      empleador: empleador ?? previa?.empleador ?? null,
      apocrifo,
      bcraRevisadoEl,
      revisadoEl: new Date(),
    }
    await prisma.customerRiskSnapshot.upsert({ where: { cuit }, update: data, create: { cuit, ...data } })
    revisados++
  }

  const mailEnviado = alertas.length > 0 ? await enviarMailAlertas(alertas) : false
  const duration = `${((Date.now() - inicio) / 1000).toFixed(1)}s`
  logger.info(
    `[Riesgo] Monitor: ${revisados} revisados de ${cartera.length} en cartera, ${alertas.length} con novedades, ${duration}`
  )
  return { cartera: cartera.length, revisados, bcraSinRespuesta, alertas, apoc, mailEnviado, duration }
}
