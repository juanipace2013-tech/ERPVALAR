/**
 * GET /api/pagos-proveedores/sicore?periodo=AAAA-MM&tramo=1|2|mes[&formato=json][&impuesto=3][&archivo=sujetos]
 * archivo=sujetos: el padrón de los proveedores retenidos en el período, para
 * importar en SICORE antes que las retenciones.
 * Retenciones de Ganancias practicadas en las órdenes de pago REGISTRADAS del
 * período, como archivo de texto para importar en SICORE (o como JSON, para
 * la vista previa). Solo lectura. Ver src/lib/pagos-proveedores/sicore.ts.
 * Roles: ADMIN, GERENTE, CONTADOR.
 */
import { auth } from '@/auth'
import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { requireRole, ROLES } from '@/lib/authz'
import { archivoSicore, archivoSujetosSicore, problemasSicore, problemasSujetoSicore, rangoSicore, type RetencionSicore, type SujetoSicore } from '@/lib/pagos-proveedores/sicore'

export async function GET(req: NextRequest) {
  const session = await auth()
  if (!session?.user?.id) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const forbidden = requireRole(session, ROLES.FINANZAS)
  if (forbidden) return forbidden

  const sp = req.nextUrl.searchParams
  const periodo = sp.get('periodo') || ''
  const tramoPedido = sp.get('tramo')
  const tramo = tramoPedido === '1' || tramoPedido === '2' ? tramoPedido : 'mes'
  let rango: { desde: string; hasta: string }
  try {
    rango = rangoSicore(periodo, tramo)
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 })
  }

  const ordenes = await prisma.supplierPaymentOrder.findMany({
    where: {
      status: 'REGISTRADA',
      retentionAmount: { gt: 0 },
      paymentDate: { gte: new Date(`${rango.desde}T00:00:00Z`), lte: new Date(`${rango.hasta}T00:00:00Z`) },
    },
    orderBy: [{ paymentDate: 'asc' }, { paymentNumber: 'asc' }],
    include: { supplier: { select: { name: true, legalName: true, taxId: true, address: true, city: true, province: true, postalCode: true } }, applications: { select: { netAmount: true } } },
  })

  const filas = ordenes.map((o) => {
    const r: RetencionSicore = {
      fecha: o.paymentDate.toISOString().slice(0, 10),
      numeroOp: o.paymentNumber ?? '',
      importeComprobante: Number(o.invoicesTotal),
      regimen: o.retentionRegime ?? '',
      // Base de ESTE pago: el neto de lo pagado (retentionBase guarda la acumulada del mes)
      base: Math.round(o.applications.reduce((a, x) => a + Number(x.netAmount), 0) * 100) / 100,
      retencion: Number(o.retentionAmount),
      cuit: o.supplier.taxId ?? '',
    }
    const sujeto: SujetoSicore = { cuit: r.cuit, razonSocial: o.supplier.legalName || o.supplier.name, domicilio: o.supplier.address, localidad: o.supplier.city, provincia: o.supplier.province, codigoPostal: o.supplier.postalCode }
    return { id: o.id, proveedor: sujeto.razonSocial, ...r, problemas: problemasSicore(r), sujeto, faltantesPadron: problemasSujetoSicore(sujeto) }
  })
  const buenas = filas.filter((f) => !f.problemas.length)
  const total = Math.round(buenas.reduce((a, f) => a + f.retencion, 0) * 100) / 100

  if (sp.get('formato') === 'json') return NextResponse.json({ ...rango, filas: filas.map((f) => ({ ...f, sujeto: undefined })), total })

  const sufijo = `${periodo}${tramo === 'mes' ? '' : `-q${tramo}`}`
  if (sp.get('archivo') === 'sujetos') {
    const conCuit = filas.filter((f) => f.sujeto.cuit.replace(/\D/g, '').length === 11)
    return new NextResponse(archivoSujetosSicore(conCuit.map((f) => f.sujeto)), {
      headers: { 'Content-Type': 'text/plain; charset=us-ascii', 'Content-Disposition': `attachment; filename="SICORE-sujetos-${sufijo}.txt"` },
    })
  }

  const conProblemas = filas.filter((f) => f.problemas.length)
  if (conProblemas.length) {
    return NextResponse.json(
      { error: `Hay retenciones que no se pueden informar: ${conProblemas.map((f) => `OP ${f.numeroOp || f.id} (${f.problemas.join(', ')})`).join(' · ')}` },
      { status: 422 }
    )
  }
  const texto = archivoSicore(buenas, { anchoImpuesto: sp.get('impuesto') === '3' ? 3 : 4 })
  const nombre = `SICORE-ganancias-${sufijo}.txt`
  return new NextResponse(texto, { headers: { 'Content-Type': 'text/plain; charset=us-ascii', 'Content-Disposition': `attachment; filename="${nombre}"` } })
}
