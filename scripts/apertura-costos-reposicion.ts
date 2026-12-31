/**
 * Costos de reposición para la apertura del motor contable: un JSON con el
 * costo en pesos de cada artículo del ERP (lista menos descuento de compra,
 * costo en dólares o última compra, al dólar de la fecha), para pasarle a
 * `apertura-definitiva.js --costos`.
 *
 *   npx tsx scripts/apertura-costos-reposicion.ts --fecha 2026-12-31 --salida costos.json
 *
 * Solo lee. Los artículos sin dato de reposición no salen: abren al costo de Colppy.
 */
import fs from 'node:fs'
import { prisma } from '../src/lib/prisma'
import { cotizacionesPorFecha } from '../src/lib/motor/bimonetario'
import { armarInventarioReposicion, type ArticuloStock, type UltimaCompra } from '../src/lib/inventario/reposicion'

const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`)
  return i > 0 ? process.argv[i + 1] : undefined
}

async function main() {
  const fecha = arg('fecha') || ''
  const salida = arg('salida') || ''
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || !salida) throw new Error('Uso: --fecha AAAA-MM-DD --salida archivo.json')
  const [productos, items, tcs] = await Promise.all([
    prisma.product.findMany({ select: { sku: true, name: true, brand: true, lastCostUsd: true, listPriceUSD: true } }),
    prisma.purchaseInvoiceItem.findMany({
      where: { productId: { not: null }, unitPrice: { gt: 0 }, purchaseInvoice: { invoiceType: 'FA', status: { notIn: ['CANCELLED', 'DRAFT'] }, invoiceDate: { lte: new Date(`${fecha}T23:59:59.999Z`) } } },
      select: { unitPrice: true, product: { select: { sku: true } }, purchaseInvoice: { select: { invoiceDate: true, invoiceNumber: true, currency: true } } },
    }),
    prisma.exchangeRate.findMany({ where: { fromCurrency: 'USD', toCurrency: 'ARS' }, select: { validFrom: true, rate: true, source: true } }),
  ])
  const compras = new Map<string, UltimaCompra>()
  for (const i of items) {
    const sku = i.product?.sku
    if (!sku) continue
    const f = i.purchaseInvoice.invoiceDate.toISOString().slice(0, 10)
    if ((compras.get(sku)?.fecha ?? '') >= f) continue
    compras.set(sku, { fecha: f, precio: Number(i.unitPrice), moneda: i.purchaseInvoice.currency || 'ARS', tc: 1, comprobante: `FC ${i.purchaseInvoice.invoiceNumber}` })
  }
  const arts: ArticuloStock[] = productos.map((p) => ({
    sku: p.sku,
    nombre: p.name,
    marca: p.brand,
    cantidad: 1,
    costoContable: null,
    costoUsd: p.lastCostUsd == null ? null : Number(p.lastCostUsd),
    listaUsd: p.listPriceUSD == null ? null : Number(p.listPriceUSD),
  }))
  const inv = armarInventarioReposicion(arts, compras, cotizacionesPorFecha(tcs), fecha, 'ERP')
  const costos: Record<string, number> = {}
  for (const f of inv.filas) if (f.origen !== 'SIN_DATO' && f.costoReposicion && f.costoReposicion > 0) costos[f.sku] = f.costoReposicion
  const motivo = `Costo de reposición al ${fecha.split('-').reverse().join('/')} (dólar ${inv.tc} del ${inv.tcDeFecha.split('-').reverse().join('/')}): lista menos descuento de compra, costo en dólares o última compra`
  fs.writeFileSync(salida, JSON.stringify({ fecha, tc: inv.tc, tcDeFecha: inv.tcDeFecha, motivo, costos }, null, 1))
  console.log(`${Object.keys(costos).length} artículos con costo de reposición (de ${productos.length}) → ${salida}`)
}

main()
  .catch((e) => {
    console.error(e.message)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
