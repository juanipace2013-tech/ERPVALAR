import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { auth } from '@/auth'
import { logger } from '@/lib/logger'
import { consultarCentralDeudores, formatCuit, normalizeCuit } from '@/lib/riesgo/bcra-deudores'

const CACHE_TTL_MS = 24 * 60 * 60 * 1000 // 24 horas — los datos BCRA se actualizan mensualmente

/**
 * El BCRA a veces no informa la razón social (denominacion null), típico de
 * CUIT sin deuda vigente. En ese caso se usa el nombre del cliente del ERP y
 * se marca el origen para que la pantalla lo aclare.
 */
async function conNombreErp<T extends { denominacion?: string | null }>(
  cuit: string,
  data: T
): Promise<T & { denominacionOrigen?: 'erp' }> {
  if (data.denominacion) return data
  try {
    const cliente = await prisma.customer.findFirst({
      where: { cuit: { in: [cuit, formatCuit(cuit)] } },
      select: { name: true, businessName: true },
    })
    const nombre = cliente?.businessName?.trim() || cliente?.name?.trim()
    if (nombre) return { ...data, denominacion: nombre, denominacionOrigen: 'erp' }
  } catch (e) {
    logger.warn(`[BCRA] No se pudo buscar el cliente del ERP para ${cuit}`, e)
  }
  return data
}

// ── Route handler ───────────────────────────────────────────────────────────

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ cuit: string }> }
) {
  const { cuit: rawCuit } = await params
  const cuit = normalizeCuit(rawCuit)

  if (cuit.length !== 11 || !/^\d+$/.test(cuit)) {
    return NextResponse.json({ error: 'CUIT inválido' }, { status: 400 })
  }

  const forceRefresh = request.nextUrl.searchParams.get('refresh') === 'true'

  // ── Leer cache una sola vez: sirve para el hit fresco y como fallback stale ──
  const cacheRow = await prisma.bcraCache.findUnique({ where: { cuit } })

  /**
   * Stale-while-error: si el BCRA está caído, devolvemos el último valor
   * cacheado de este CUIT aunque esté vencido (marcado stale). Solo erramos
   * si no hay NADA cacheado para el CUIT (los datos del BCRA cambian ~1 vez
   * por mes, así que un valor viejo sigue siendo útil).
   */
  async function staleFallback(reason: string, error?: unknown): Promise<NextResponse> {
    const cached = cacheRow?.data as any
    if (cached?.resumen && cached?.deudas) {
      const ageH = Math.round(
        (Date.now() - new Date(cacheRow!.consultedAt).getTime()) / 3600000
      )
      logger.warn(`[BCRA] ${reason} — devolviendo valor stale de cache para ${cuit}`, {
        cachedAt: new Date(cacheRow!.consultedAt).toISOString(),
        ageHours: ageH,
        error: error instanceof Error ? error.message : error ? String(error) : undefined,
      })
      return NextResponse.json({ ...(await conNombreErp(cuit, cached)), stale: true })
    }
    logger.error(`[BCRA] ${reason} y sin cache disponible para ${cuit}`, error ?? '')
    return NextResponse.json(
      {
        error:
          'La API del BCRA no responde momentáneamente y no hay datos previos en cache. Intentá de nuevo.',
      },
      { status: 503 }
    )
  }

  // ── Cache 24h: hit fresco ──
  if (!forceRefresh && cacheRow) {
    const age = Date.now() - new Date(cacheRow.consultedAt).getTime()
    if (age < CACHE_TTL_MS) {
      const cached = cacheRow.data as any
      if (cached?.resumen && cached?.deudas) {
        logger.info(`[BCRA] Cache hit for ${cuit} (age: ${Math.round(age / 3600000)}h)`)
        return NextResponse.json({ ...(await conNombreErp(cuit, cached)), stale: false })
      }
      logger.warn(`[BCRA] Cache invalid for ${cuit}, refetching...`)
    }
  } else if (forceRefresh) {
    logger.info(`[BCRA] Force refresh for ${cuit}`)
  }

  // ── Consulta al BCRA (3 endpoints con retry, vía cola global) ──
  const consulta = await consultarCentralDeudores(cuit)

  if (consulta.tipo === 'caido') return staleFallback(consulta.motivo, consulta.error)

  if (consulta.tipo === 'cuit-invalido') {
    return NextResponse.json({ error: 'CUIT inválido', detalle: consulta.detalle }, { status: 400 })
  }

  const result = await conNombreErp(cuit, consulta.data)
  const semaforo = result.resumen.semaforo


  // Upsert cache
  await prisma.bcraCache.upsert({
    where: { cuit },
    update: { data: result as any, consultedAt: new Date() },
    create: { cuit, data: result as any },
  })

  // Historial (best-effort)
  try {
    const session = await auth()
    if (session?.user?.id) {
      await prisma.bcraSearchHistory.create({
        data: {
          cuit,
          customerName: result.denominacion || '',
          semaforo,
          userId: session.user.id,
          result: result as any,
        },
      })
    }
  } catch (e) {
    logger.error('Error saving BCRA search history:', e)
  }

  return NextResponse.json({ ...result, stale: false })
}
