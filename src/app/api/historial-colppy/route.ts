/**
 * GET /api/historial-colppy?lado=CLIENTE|PROVEEDOR&cuit=XXXXXXXXXXX[&colppyId=NNN]
 * Historial de la cuenta corriente en Colppy hasta el corte con la contabilidad
 * propia. Solo consulta: lee colppy_historial_movimientos.
 */
import { auth } from '@/auth'
import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'

export async function GET(request: NextRequest) {
  const session = await auth()
  if (!session?.user?.id) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const sp = request.nextUrl.searchParams
  const lado = sp.get('lado')
  if (lado !== 'CLIENTE' && lado !== 'PROVEEDOR') return NextResponse.json({ error: 'lado tiene que ser CLIENTE o PROVEEDOR' }, { status: 400 })
  const cuit = (sp.get('cuit') || '').replace(/\D/g, '')
  const colppyId = (sp.get('colppyId') || '').trim()
  if (cuit.length !== 11 && !colppyId) return NextResponse.json({ error: 'Indicá el CUIT o el id de Colppy' }, { status: 400 })

  try {
    const filas = await prisma.colppyHistorialMovimiento.findMany({
      where: { lado, ...(cuit.length === 11 ? { cuit } : { colppyTerceroId: colppyId }) },
      orderBy: [{ fecha: 'asc' }, { id: 'asc' }],
    })
    // Clientes: saldo = debe − haber (nos deben). Proveedores: haber − debe (les debemos).
    const signo = lado === 'CLIENTE' ? 1 : -1
    let saldo = 0
    const movimientos = filas.map((f) => {
      const debe = Number(f.debe)
      const haber = Number(f.haber)
      saldo = Math.round((saldo + signo * (debe - haber)) * 100) / 100
      return {
        id: f.id,
        fecha: f.fecha.toISOString().slice(0, 10),
        tipo: f.tipo,
        comprobante: f.comprobante,
        aplicadoA: f.aplicadoA,
        detalle: f.detalle,
        debe,
        haber,
        saldo,
        tipoCambio: f.tipoCambio == null ? null : Number(f.tipoCambio),
      }
    })
    return NextResponse.json({ movimientos, saldoFinal: saldo })
  } catch (e) {
    logger.error('[historial-colppy] No se pudo leer el historial', { error: (e as Error).message })
    return NextResponse.json({ error: 'No se pudo leer el historial de Colppy' }, { status: 500 })
  }
}
