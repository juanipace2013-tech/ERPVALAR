/**
 * GET /api/contabilidad/impuestos/archivo?periodo=AAAA-MM&id=...
 * Baja uno de los archivos del mes para la contadora (TXT de SIFERE, TXT del
 * Libro IVA Digital o Excel); id=todos baja un ZIP con todos. Los ids salen de GET /api/contabilidad/impuestos.
 * Solo con MOTOR_CONTABLE=1. Roles: ADMIN, GERENTE, CONTADOR.
 */
import { auth } from '@/auth'
import { NextRequest, NextResponse } from 'next/server'
import { requireRole, ROLES } from '@/lib/authz'
import { MotorError, motorHabilitado } from '@/lib/motor/cliente'
import { armarArchivo, armarZip, PERIODO } from '@/lib/motor/impuestos'
import { impuestosDelMes } from '@/lib/motor/impuestos-datos'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const session = await auth()
  if (!session?.user?.id) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const forbidden = requireRole(session, ROLES.FINANZAS)
  if (forbidden) return forbidden
  if (!motorHabilitado()) return NextResponse.json({ error: 'La contabilidad propia está apagada' }, { status: 409 })
  const periodo = req.nextUrl.searchParams.get('periodo') || ''
  const id = req.nextUrl.searchParams.get('id') || ''
  if (!PERIODO.test(periodo) || !id) return NextResponse.json({ error: 'Falta el mes o el archivo' }, { status: 400 })
  try {
    const datos = await impuestosDelMes(periodo)
    const archivo = id === 'todos' ? await armarZip(datos) : await armarArchivo(datos, id)
    if (!archivo) return NextResponse.json({ error: 'Ese archivo no está disponible para el mes elegido' }, { status: 404 })
    return new NextResponse(new Uint8Array(archivo.contenido), {
      headers: {
        'Content-Type': archivo.tipo,
        'Content-Disposition': `attachment; filename="${archivo.nombre}"; filename*=UTF-8''${encodeURIComponent(archivo.nombre)}`,
        'Cache-Control': 'no-store',
      },
    })
  } catch (e) {
    const status = e instanceof MotorError ? (e.status < 500 ? e.status : 502) : 500
    return NextResponse.json({ error: (e as Error).message }, { status })
  }
}
