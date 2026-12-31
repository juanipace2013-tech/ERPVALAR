/**
 * GET /api/contabilidad/inventario-reposicion?fecha=AAAA-MM-DD[&formato=xlsx]
 * Inventario valuado a costo de reposición (última compra al tipo de cambio de
 * la fecha). Las cantidades son las de hoy: no reconstruye existencias pasadas.
 * Solo lectura. Roles: ADMIN, GERENTE, CONTADOR.
 */
import { auth } from '@/auth'
import { NextRequest, NextResponse } from 'next/server'
import { requireRole, ROLES } from '@/lib/authz'
import { MotorError } from '@/lib/motor/cliente'
import { excelReposicion, nombreExcelReposicion } from '@/lib/inventario/reposicion'
import { inventarioReposicion } from '@/lib/inventario/reposicion-datos'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const session = await auth()
  if (!session?.user?.id) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const forbidden = requireRole(session, ROLES.FINANZAS)
  if (forbidden) return forbidden
  const fecha = req.nextUrl.searchParams.get('fecha') || ''
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || Number.isNaN(Date.parse(`${fecha}T00:00:00Z`))) return NextResponse.json({ error: 'Elegí la fecha' }, { status: 400 })
  try {
    const inv = await inventarioReposicion(fecha)
    if (req.nextUrl.searchParams.get('formato') !== 'xlsx') return NextResponse.json(inv)
    const nombre = nombreExcelReposicion(fecha)
    return new NextResponse(new Uint8Array(await excelReposicion(inv)), {
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${nombre}"`,
        'Cache-Control': 'no-store',
      },
    })
  } catch (e) {
    const status = e instanceof MotorError ? (e.status < 500 ? e.status : 502) : 500
    return NextResponse.json({ error: (e as Error).message }, { status })
  }
}
