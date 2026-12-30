/**
 * Retención de Ganancias para el corte: lleva al motor contable lo que hoy
 * solo sabe Colppy y que la apertura no trae.
 *
 *  1. El RÉGIMEN de Ganancias de cada proveedor (el 78, etc.): sin él, la orden
 *     de pago sale sin retención.
 *  2. La BASE (neto gravado + no gravado, sin IVA ni percepciones) de cada
 *     factura que entró como saldo de apertura: sin ella, la retención se
 *     calcularía sobre el total con IVA.
 *
 * Se corre después de la apertura, con Colppy ya cerrado (solo lectura):
 *   npx tsx scripts/motor-retenciones-apertura.ts            (muestra qué haría)
 *   npx tsx scripts/motor-retenciones-apertura.ts --apply    (lo graba en el motor)
 *   ... --cuit 30651570758                                   (un solo proveedor)
 *
 * El neto de cada factura sale de la factura de compra cargada en el ERP y, si
 * no está, de las impagas de Colppy. Solo LEE de Colppy y del ERP; escribe en el motor que indique MOTOR_URL.
 * Se puede correr más de una vez: vuelve a dejar lo mismo.
 */
import { prisma } from '@/lib/prisma'
import { colppyDetalleProveedor, colppyImpagasProveedor, colppyNetosFacturas } from '@/lib/pagos-proveedores/colppy-pagos'
import { idTerceroMotor, motorFicha, motorPendientes, motorPost, motorSalud, type FichaMotor } from '@/lib/motor/cliente'
import { numeroYTipo } from '@/lib/motor/terceros'
import { motorRegimenesGanancias } from '@/lib/motor/regimen-ganancias'
import { baseRetencionApertura, fichaConRegimen, mismaFactura } from '@/lib/motor/retenciones-apertura'

const APPLY = process.argv.includes('--apply')
const iCuit = process.argv.indexOf('--cuit')
const SOLO_CUIT = iCuit > -1 ? String(process.argv[iCuit + 1] ?? '').replace(/\D/g, '') : ''
const ACTOR = 'motor-retenciones-apertura'

async function main() {
  const salud = await motorSalud()
  console.log(`Motor: ${process.env.MOTOR_URL || 'http://127.0.0.1:4317'} · base ${salud.db}${APPLY ? '' : ' · SOLO MUESTRA (sin --apply)'}`)

  /** Regímenes que el motor sabe calcular (los lee de su tabla) */
  const REGIMENES = new Set((await motorRegimenesGanancias()).map((r) => String(r.code)))

  const proveedores = await prisma.supplier.findMany({
    where: { colppyId: { not: null }, taxId: { not: null } },
    select: { id: true, name: true, legalName: true, taxId: true, colppyId: true },
    orderBy: { name: 'asc' },
  })
  let conRegimen = 0
  let regimenesPuestos = 0
  let basesPuestas = 0
  const problemas: string[] = []

  for (const s of proveedores) {
    const cuit = String(s.taxId).replace(/\D/g, '')
    if (cuit.length !== 11 || !s.colppyId) continue
    if (SOLO_CUIT && cuit !== SOLO_CUIT) continue
    const nombre = s.legalName || s.name
    try {
      const regimen = (await colppyDetalleProveedor(s.colppyId)).idRetGanancias.trim()
      if (!regimen || regimen === '0') continue
      conRegimen++
      if (!REGIMENES.has(regimen)) {
        problemas.push(`${nombre}: régimen ${regimen} de Colppy que el sistema contable no calcula (cargarlo en sus parámetros o retener a mano)`)
        continue
      }
      const party = idTerceroMotor('PROVEEDOR', cuit)
      let ficha: FichaMotor | null = await motorFicha(party)
      if (!ficha) {
        if (!APPLY) {
          console.log(`${nombre}: régimen ${regimen} (se crearía su ficha en el sistema contable)`)
          regimenesPuestos++
          continue
        }
        await motorPost('/api/party', { id: party, kind: 'SUPPLIER', name: nombre, tax_id: cuit }, ACTOR)
        ficha = await motorFicha(party)
      }
      const nueva = fichaConRegimen(party, ficha?.defaults ?? null, regimen)
      if (nueva) {
        if (APPLY) await motorPost('/api/party-defaults', nueva, ACTOR)
        regimenesPuestos++
      }

      // Base de cada factura que entró como saldo de apertura
      const abiertas = (await motorPendientes(party)).documents.filter((d) => d.kind === 'opening' && d.currency === 'ARS')
      if (!abiertas.length) {
        console.log(`${nombre}: régimen ${regimen}${nueva ? '' : ' (ya estaba)'} · sin facturas de apertura`)
        continue
      }
      // El neto sale de la factura de compra cargada en el ERP; si no está, de las impagas de Colppy
      const delErp = await prisma.purchaseInvoice.findMany({
        where: { supplierId: s.id, currency: 'ARS' },
        select: { invoiceNumber: true, pointOfSale: true, invoiceNumberSuffix: true, netAmount: true, notTaxedAmount: true, total: true },
      })
      let impagas: Awaited<ReturnType<typeof colppyImpagasProveedor>> | null = null
      let puestas = 0
      for (const d of abiertas) {
        const { numero } = numeroYTipo(d, 'PROVEEDOR')
        let base: number | null = null
        let motivo = 'no está cargada en el ERP ni entre las impagas de Colppy'
        const e = delErp.filter((x) => mismaFactura(`${x.pointOfSale}-${x.invoiceNumberSuffix}`, numero))
        for (const x of e) {
          base = baseRetencionApertura({ totalMotor: d.total, totalOrigen: Number(x.total), netoGravado: Number(x.netAmount), netoNoGravado: Number(x.notTaxedAmount) })
          if (base !== null) break
          motivo = `el total no coincide (sistema contable ${d.total / 100}, ERP ${Number(x.total)})`
        }
        if (base === null) {
          impagas ??= await colppyImpagasProveedor(s.colppyId)
          const f = impagas.filter((x) => mismaFactura(x.nroFactura, numero))
          if (f.length === 1) {
            const total = Math.round(Number(f[0].totalFactura) * 100) / 100
            const n = (await colppyNetosFacturas([{ id: f[0].idFactura, totalFactura: total }], { fresco: true })).get(f[0].idFactura)!
            base = baseRetencionApertura({ totalMotor: d.total, totalOrigen: n.totalFactura, netoGravado: n.netoGravado, netoNoGravado: n.netoNoGravado })
            if (base === null) motivo = `el total no coincide (sistema contable ${d.total / 100}, Colppy ${n.totalFactura})`
          }
        }
        if (base === null) {
          problemas.push(`${nombre} ${numero}: ${motivo}; sin base, la retención se calcularía sobre el total con IVA`)
          continue
        }
        if (APPLY) await motorPost('/api/retention-base', { document: d.id, base }, ACTOR)
        puestas++
      }
      basesPuestas += puestas
      console.log(`${nombre}: régimen ${regimen}${nueva ? '' : ' (ya estaba)'} · base sin IVA en ${puestas} de ${abiertas.length} facturas de apertura`)
    } catch (e) {
      problemas.push(`${nombre}: ${(e as Error).message}`)
    }
  }

  console.log(`\nProveedores con régimen de Ganancias en Colppy: ${conRegimen}`)
  console.log(`Régimen ${APPLY ? 'cargado' : 'a cargar'} en el sistema contable: ${regimenesPuestos}`)
  console.log(`Facturas de apertura ${APPLY ? 'con base cargada' : 'a las que se les cargaría la base'}: ${basesPuestas}`)
  if (problemas.length) {
    console.log(`\nPARA REVISAR (${problemas.length}):`)
    for (const p of problemas) console.log(' - ' + p)
  }
}

main()
  .catch((e) => {
    console.error('ERROR', (e as Error).message)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
