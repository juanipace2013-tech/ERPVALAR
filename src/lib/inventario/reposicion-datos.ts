/**
 * Junta los datos del inventario a reposición: existencias y costo contable
 * (de la contabilidad propia si está prendida; si no, del ERP), última compra
 * de cada artículo y cotizaciones del dólar.
 */
import { prisma } from '@/lib/prisma'
import { motorHabilitado } from '@/lib/motor/cliente'
import { cotizacionesPorFecha } from '@/lib/motor/bimonetario'
import { costoDeStock, motorStock, unidadesDeStock } from '@/lib/motor/lecturas'
import { armarInventarioReposicion, type ArticuloStock, type InventarioReposicion, type UltimaCompra } from './reposicion'

export async function inventarioReposicion(fecha: string): Promise<InventarioReposicion> {
  const hasta = new Date(`${fecha}T23:59:59.999Z`)
  const conMotor = motorHabilitado()
  const [productos, items, tcs, stock] = await Promise.all([
    prisma.product.findMany({
      where: conMotor ? {} : { stockQuantity: { gt: 0 } },
      select: { sku: true, name: true, brand: true, stockQuantity: true, lastCostUsd: true, listPriceUSD: true, lastCost: true, averageCost: true },
    }),
    prisma.purchaseInvoiceItem.findMany({
      where: {
        productId: { not: null },
        unitPrice: { gt: 0 },
        purchaseInvoice: { invoiceType: 'FA', status: { notIn: ['CANCELLED', 'DRAFT'] }, invoiceDate: { lte: hasta } },
      },
      select: {
        unitPrice: true,
        product: { select: { sku: true } },
        purchaseInvoice: { select: { invoiceDate: true, invoiceNumber: true, currency: true, exchangeRate: true } },
      },
    }),
    prisma.exchangeRate.findMany({ where: { fromCurrency: 'USD', toCurrency: 'ARS' }, select: { validFrom: true, rate: true, source: true } }),
    conMotor ? motorStock() : Promise.resolve(null),
  ])

  const compras = new Map<string, UltimaCompra>()
  for (const i of items) {
    const sku = i.product?.sku
    if (!sku) continue
    const f = i.purchaseInvoice.invoiceDate.toISOString().slice(0, 10)
    const actual = compras.get(sku)
    if (actual && actual.fecha >= f) continue
    compras.set(sku, {
      fecha: f,
      precio: Number(i.unitPrice),
      moneda: i.purchaseInvoice.currency || 'ARS',
      tc: Number(i.purchaseInvoice.exchangeRate) || 1,
      comprobante: `FC ${i.purchaseInvoice.invoiceNumber}`,
    })
  }

  const porSku = new Map(productos.map((p) => [p.sku, p]))
  let articulos: ArticuloStock[]
  if (stock) {
    articulos = stock.map((s) => {
      const p = porSku.get(s.code)
      return {
        sku: s.code,
        nombre: p?.name || s.name,
        marca: p?.brand ?? null,
        cantidad: unidadesDeStock(s.quantity),
        costoContable: costoDeStock(s.unitCost),
        costoUsd: p?.lastCostUsd == null ? null : Number(p.lastCostUsd),
        listaUsd: p?.listPriceUSD == null ? null : Number(p.listPriceUSD),
      }
    })
  } else {
    articulos = productos.map((p) => ({
      sku: p.sku,
      nombre: p.name,
      marca: p.brand,
      cantidad: p.stockQuantity,
      costoContable: p.averageCost != null ? Number(p.averageCost) : p.lastCost != null ? Number(p.lastCost) : null,
      costoUsd: p.lastCostUsd == null ? null : Number(p.lastCostUsd),
      listaUsd: p.listPriceUSD == null ? null : Number(p.listPriceUSD),
    }))
  }
  return armarInventarioReposicion(articulos, compras, cotizacionesPorFecha(tcs), fecha, stock ? 'MOTOR' : 'ERP')
}
