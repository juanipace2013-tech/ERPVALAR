import { auth } from '@/auth'
import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { colppyRegistroActivo } from '@/lib/colppy-registro'
import { logger } from '@/lib/logger'
import { VENDEDOR_SELECCIONABLE } from '@/lib/vendedores'
import {
  getFarthestDelivery,
  getNextDeliveryTranche,
  type KanbanColumn,
  type NextTrancheInfo,
} from '@/lib/facturacion-utils'
import { signoCantidad } from '@/lib/facturacion/cantidades'

/**
 * Indica si el deliveryTime del vendedor es inmediato.
 */
function isDeliveryImmediate(deliveryTime: string | null): boolean {
  if (!deliveryTime) return true // null/vacío = inmediato
  const normalized = deliveryTime.trim().toLowerCase()
  return normalized === 'inmediato' || normalized === 'inmediata' || normalized === 'stock'
}

/**
 * Determina si un item está listo para facturar.
 *
 * Reglas:
 * 1. Producto vinculado con stockQuantity conocido → exigir stock >= remaining.
 * 2. Producto vinculado SIN stockQuantity (null) → considerar SIN stock disponible
 *    (errar conservador). Antes caíamos al deliveryTime acá, lo que producía
 *    falsos verdes en el Kanban cuando un producto no rastreaba inventario
 *    (ej. servicios o productos legacy sin track). Verificado con VAL-2026-521.
 * 3. Item manual sin producto → usar deliveryTime como señal.
 */
function isItemReady(
  stockQuantity: number | null | undefined,
  remainingQuantity: number,
  deliveryTime: string | null,
  hasProduct: boolean
): boolean {
  // Producto vinculado con stock conocido → comparar stock real vs cantidad
  if (hasProduct && stockQuantity != null) {
    return stockQuantity >= remainingQuantity
  }
  // Producto vinculado SIN stock trackeado → conservador, no marcar como listo.
  if (hasProduct && stockQuantity == null) {
    return false
  }
  // Item manual sin producto → confiar en deliveryTime
  if (isDeliveryImmediate(deliveryTime)) return true
  return false
}

/** Código comparable: sin espacios de más y en mayúsculas. */
function normalizarSku(sku: string): string {
  return sku.trim().replace(/\s+/g, ' ').toUpperCase()
}

// Throttle del log [CONSISTENCY]: no loguear más de 1 vez por cotización por
// minuto. Mapa en module scope; se reinicia al reiniciar PM2 (aceptable).
const consistencyLogThrottle = new Map<string, number>()

/**
 * Clasifica una cotización en columna Kanban según cuántos items
 * tienen stock suficiente.
 */
function classifyByStock(
  items: Array<{ isReady: boolean }>
): KanbanColumn {
  if (items.length === 0) return 'pending'
  const readyCount = items.filter((i) => i.isReady).length
  if (readyCount === items.length) return 'ready'
  if (readyCount === 0) return 'pending'
  return 'partial'
}

export async function GET(request: NextRequest) {
  try {
    const session = await auth()
    if (!session?.user) {
      return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
    }

    const { searchParams } = new URL(request.url)
    const vendedorId = searchParams.get('vendedorId')
    const clienteId = searchParams.get('clienteId')
    const moneda = searchParams.get('moneda')
    const dateFrom = searchParams.get('dateFrom')
    const dateTo = searchParams.get('dateTo')

    // Buscar cotizaciones facturables: ACCEPTED (sin facturar) y FACTURADA_PARCIAL
    // (ya tienen al menos una factura parcial enviada a Colppy y quedan items pendientes).
    // select acotado en todos los niveles: los modelos completos (Quote/QuoteItem/
    // InvoiceItem) tienen muchas columnas que el tablero no usa y esta query trae
    // todas las cotizaciones facturables, así que el ancho de fila importa.
    // Vendedores y clientes para los filtros no dependen de las quotes → misma tanda.
    const [quotes, vendedores, clientes] = await Promise.all([
      prisma.quote.findMany({
        where: {
          status: { in: ['ACCEPTED', 'FACTURADA_PARCIAL'] },
          ...(vendedorId && { salesPersonId: vendedorId }),
          ...(clienteId && { customerId: clienteId }),
          ...(moneda && { currency: moneda as 'USD' | 'ARS' }),
          ...((dateFrom || dateTo) && {
            date: {
              ...(dateFrom && { gte: new Date(dateFrom) }),
              ...(dateTo && { lte: new Date(dateTo + 'T23:59:59.999Z') }),
            },
          }),
        },
        select: {
          id: true,
          quoteNumber: true,
          status: true,
          currency: true,
          total: true,
          exchangeRate: true,
          mostrarEnPesos: true,
          bonification: true,
          terms: true,
          notes: true,
          purchaseOrderNumber: true,
          date: true,
          colppySyncedAt: true,
          colppyInvoiceId: true,
          billingTargetDate: true,
          billingNote: true,
          billingNoteUpdatedAt: true,
          billingNoteUpdatedBy: true,
          deliverySchedules: {
            select: { fecha: true, cantidad: true },
            orderBy: { fecha: 'asc' },
          },
          customer: {
            // country/taxIdExterior: clientes del exterior se facturan con Factura E (exportación)
            select: { id: true, name: true, cuit: true, taxCondition: true, country: true, taxIdExterior: true, paymentTerms: true, exchangeRateType: true },
          },
          salesPerson: {
            select: { id: true, name: true },
          },
          items: {
            where: { isAlternative: false },
            select: {
              id: true,
              itemNumber: true,
              description: true,
              manualSku: true,
              quantity: true,
              cantidadFacturada: true,
              unitPrice: true,
              totalPrice: true,
              deliveryTime: true,
              clientReference: true,
              isAlternative: true,
              product: { select: { sku: true, name: true, stockQuantity: true, trackInventory: true } },
              additionals: {
                select: {
                  description: true,
                  product: { select: { sku: true, name: true, stockQuantity: true } },
                },
              },
              invoiceItems: {
                select: {
                  quantity: true,
                  invoice: { select: { status: true, notes: true, transactionType: true } },
                },
              },
            },
          },
        },
        orderBy: { date: 'desc' },
      }),
      prisma.user.findMany({
        where: VENDEDOR_SELECCIONABLE,
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      }),
      prisma.customer.findMany({
        where: {
          quotes: {
            some: { status: { in: ['ACCEPTED', 'FACTURADA_PARCIAL'] } },
          },
        },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      }),
    ])

    // Procesar cada cotización
    interface AdditionalStockInfo {
      sku: string | null
      name: string | null
      stockQuantity: number | null
      hasStock: boolean // true si stock >= remainingQuantity del item padre
      shortage: number | null // cuánto falta (null si no falta)
    }

    interface ProcessedItem {
      id: string
      itemNumber: number
      description: string
      productSku: string | null
      quantity: number
      invoicedQuantity: number
      remainingQuantity: number
      unitPrice: number
      totalPrice: number
      deliveryTime: string | null
      clientReference: string | null
      isInStock: boolean
      isAlternative: boolean
      sentToColppy: boolean
      stockQuantity: number | null
      stockShortage: number | null // cantidad faltante del principal (null = sin problema)
      additionals: AdditionalStockInfo[] // info de stock de adicionales
    }

    interface BoardCardType {
      id: string
      quoteNumber: string
      customer: typeof quotes[0]['customer']
      salesPerson: typeof quotes[0]['salesPerson']
      currency: string
      total: number
      exchangeRate: number
      mostrarEnPesos: boolean
      bonification: number
      terms: string | null
      notes: string | null
      purchaseOrderNumber: string | null
      date: string
      readyItemsCount: number
      totalItemsCount: number
      farthestDelivery: string
      items: ProcessedItem[]
      column: KanbanColumn
      colppySyncedAt: string | null
      colppyRegistro: boolean
      colppyInvoiceId: string | null
      billingTargetDate: string | null
      billingNote: string | null
      billingNoteUpdatedAt: string | null
      billingNoteUpdatedByName: string | null
      deliverySchedule: Array<{ fecha: string; cantidad: number }>
      nextDelivery: NextTrancheInfo | null
    }

    // Resolver nombres de los últimos editores de billingNote en una sola query
    const editorIds = Array.from(
      new Set(quotes.map((q) => q.billingNoteUpdatedBy).filter((v): v is string => !!v))
    )
    const editorMap = new Map<string, string>()
    if (editorIds.length > 0) {
      const editors = await prisma.user.findMany({
        where: { id: { in: editorIds } },
        select: { id: true, name: true },
      })
      for (const e of editors) editorMap.set(e.id, e.name)
    }

    // Ítems manuales (sin producto vinculado) cuyo código coincide con un
    // artículo del ERP: pasa cuando se cotiza algo que todavía no estaba
    // cargado y el artículo se da de alta después, al entrar la mercadería.
    // Sin esto el tablero se guiaba por el plazo ("90 días") y nunca veía el
    // stock que sí muestra Inventario (caso VAL-2026-2084, 2252N 06 06 04/05).
    const manualSkus = new Set<string>()
    for (const q of quotes) {
      for (const it of q.items) {
        if (it.product == null && it.manualSku?.trim()) {
          const s = it.manualSku.trim()
          manualSkus.add(s)
          manualSkus.add(s.toUpperCase())
        }
      }
    }
    const manualSkuStock = new Map<string, number | null>()
    if (manualSkus.size > 0) {
      const found = await prisma.product.findMany({
        where: { sku: { in: Array.from(manualSkus) } },
        select: { sku: true, stockQuantity: true },
      })
      for (const p of found) manualSkuStock.set(normalizarSku(p.sku), p.stockQuantity)
    }

    const boardCards: BoardCardType[] = []

    for (const quote of quotes) {
      // Calcular cantidad facturada por ítem
      const processedItems: ProcessedItem[] = quote.items.map((item) => {
        // Facturado efectivo = max(InvoiceItems vigentes, cantidadFacturada) —
        // misma regla que generate-invoice. La columna cantidadFacturada
        // sobrevive aunque la Invoice borrador se pierda o el sync de Colppy
        // la reimporte sin items (caso VAL-2026-2331).
        const fromInvoiceItems = item.invoiceItems
          .filter((ii) => ii.invoice.status !== 'CANCELLED')
          .reduce((sum, ii) => sum + signoCantidad(ii.invoice) * Number(ii.quantity), 0)
        const invoicedQuantity = Math.max(fromInvoiceItems, Number(item.cantidadFacturada))

        const remainingQuantity = item.quantity - invoicedQuantity

        // Determinar si este ítem fue enviado a Colppy (tiene invoiceItems DRAFT)
        const sentToColppy = item.invoiceItems.some(
          (ii) => ii.invoice.status === 'DRAFT' && ii.invoice.notes?.includes('Colppy')
        )

        // Producto vinculado, o artículo del ERP con el mismo código si el ítem es manual.
        const manualKey = item.product == null && item.manualSku ? normalizarSku(item.manualSku) : null
        const manualMatch = manualKey != null && manualSkuStock.has(manualKey)
        const stockQty = item.product
          ? item.product.stockQuantity ?? null
          : manualMatch ? manualSkuStock.get(manualKey!) ?? null : null
        const hasProduct = item.product != null || manualMatch
        const safeRemaining = Math.max(remainingQuantity, 0)
        const mainReady = isItemReady(stockQty, safeRemaining, item.deliveryTime, hasProduct)

        // Calcular shortage del principal
        let stockShortage: number | null = null
        if (!mainReady && hasProduct && stockQty != null && safeRemaining > 0) {
          stockShortage = safeRemaining - Math.max(stockQty, 0)
        }

        // Verificar stock de adicionales
        const additionalsInfo: AdditionalStockInfo[] = (item.additionals || []).map((add) => {
          const addStock = add.product?.stockQuantity ?? null
          const addHasProduct = add.product != null
          const addHasStock = addHasProduct ? (addStock != null && addStock >= safeRemaining) : true
          const addShortage = (add.product != null && addStock != null && !addHasStock && safeRemaining > 0)
            ? safeRemaining - Math.max(addStock, 0)
            : null
          return {
            sku: add.product?.sku || null,
            name: add.product?.name || add.description || null,
            stockQuantity: addStock,
            hasStock: addHasStock,
            shortage: addShortage,
          }
        })

        // Item listo solo si principal + todos los adicionales tienen stock
        const allAdditionalsReady = additionalsInfo.every((a) => a.hasStock)
        const ready = mainReady && allAdditionalsReady

        return {
          id: item.id,
          itemNumber: item.itemNumber,
          description: item.product?.name || item.description || 'Sin descripción',
          productSku: item.product?.sku || item.manualSku || null,
          quantity: item.quantity,
          invoicedQuantity,
          remainingQuantity,
          unitPrice: Number(item.unitPrice),
          totalPrice: Number(item.totalPrice),
          deliveryTime: item.deliveryTime,
          clientReference: item.clientReference,
          isInStock: ready,
          isAlternative: item.isAlternative,
          sentToColppy,
          stockQuantity: stockQty,
          stockShortage,
          additionals: additionalsInfo,
        }
      })

      // Solo items pendientes de facturar para clasificación
      const pendingItems = processedItems.filter((i) => i.remainingQuantity > 0)

      // Log temporal de monitoreo: items con producto vinculado pero stockQuantity=null
      // ahora se tratan como sin stock. Para medir el impacto del cambio durante 1-2 días.
      // Después se puede sacar o convertir en métrica formal.
      for (let i = 0; i < processedItems.length; i++) {
        const pi = processedItems[i]
        const orig = quote.items[i]
        if (
          orig.product != null &&
          orig.product.stockQuantity == null &&
          pi.remainingQuantity > 0
        ) {
          logger.info(
            `[BOARD_STOCK_NULL] quote=${quote.quoteNumber} item=${pi.productSku ?? 'n/a'} remaining=${pi.remainingQuantity} → tratado como sin stock`
          )
        }
      }

      // Clasificar por stock real
      const column = classifyByStock(
        pendingItems.map((i) => ({ isReady: i.isInStock }))
      )

      // Inconsistencia: FACTURADA_PARCIAL sin items pendientes debería ser CONVERTED.
      // Throttle 1 por cotización por minuto para no spamear si rebota.
      if (quote.status === 'FACTURADA_PARCIAL' && pendingItems.length === 0) {
        const last = consistencyLogThrottle.get(quote.id)
        const now = Date.now()
        if (!last || now - last > 60_000) {
          logger.warn(
            `[CONSISTENCY] Quote en FACTURADA_PARCIAL pero todos los items completamente facturados, debería ser CONVERTED — quote=${quote.quoteNumber}`
          )
          consistencyLogThrottle.set(quote.id, now)
        }
      }

      const readyItemsCount = pendingItems.filter((i) => i.isInStock).length
      const totalItemsCount = pendingItems.length

      // Cronograma de entregas parciales: próximo tramo pendiente según
      // unidades ya facturadas (suma de todos los ítems principales).
      const deliverySchedule = quote.deliverySchedules.map((t) => ({
        fecha: t.fecha.toISOString(),
        cantidad: Number(t.cantidad),
      }))
      const totalInvoicedUnits = processedItems.reduce(
        (sum, i) => sum + i.invoicedQuantity,
        0
      )
      const nextDelivery = getNextDeliveryTranche(deliverySchedule, totalInvoicedUnits)

      // Determinar estado Colppy de la cotización
      const colppySyncedAt = quote.colppySyncedAt
        ? quote.colppySyncedAt.toISOString()
        : null
      const colppyInvoiceId = quote.colppyInvoiceId || null

      boardCards.push({
        id: quote.id,
        quoteNumber: quote.quoteNumber,
        customer: quote.customer,
        salesPerson: quote.salesPerson,
        currency: quote.currency,
        total: Number(quote.total),
        exchangeRate: Number(quote.exchangeRate),
        mostrarEnPesos: quote.mostrarEnPesos,
        bonification: Number(quote.bonification ?? 0),
        terms: quote.terms,
        notes: quote.notes,
        purchaseOrderNumber: quote.purchaseOrderNumber,
        date: quote.date.toISOString(),
        readyItemsCount,
        totalItemsCount,
        farthestDelivery: getFarthestDelivery(
          quote.items.map((i) => ({
            deliveryTime: i.deliveryTime,
            isAlternative: i.isAlternative,
          }))
        ),
        items: processedItems,
        column,
        // Estado Colppy
        colppySyncedAt,
        colppyInvoiceId,
        // false = registro en Colppy apagado (COLPPY_REGISTRO=0): las etiquetas dicen "Facturado"
        colppyRegistro: colppyRegistroActivo(),
        // Programación de facturación
        billingTargetDate: quote.billingTargetDate ? quote.billingTargetDate.toISOString() : null,
        billingNote: quote.billingNote ?? null,
        billingNoteUpdatedAt: quote.billingNoteUpdatedAt ? quote.billingNoteUpdatedAt.toISOString() : null,
        billingNoteUpdatedByName: quote.billingNoteUpdatedBy ? (editorMap.get(quote.billingNoteUpdatedBy) ?? null) : null,
        // Cronograma de entregas parciales
        deliverySchedule,
        nextDelivery,
      })
    }

    // Agrupar por columna
    const columns: Record<KanbanColumn, BoardCardType[]> = {
      ready: [],
      partial: [],
      pending: [],
    }

    for (const card of boardCards) {
      columns[card.column].push(card)
    }

    // Calcular totales por columna
    const computeColumnStats = (cards: BoardCardType[]) => ({
      quotes: cards,
      count: cards.length,
      totalUSD: cards
        .filter((c) => c.currency === 'USD')
        .reduce((sum, c) => sum + c.total, 0),
      totalARS: cards
        .filter((c) => c.currency === 'ARS')
        .reduce((sum, c) => sum + c.total, 0),
    })

    return NextResponse.json({
      columns: {
        ready: computeColumnStats(columns.ready),
        partial: computeColumnStats(columns.partial),
        pending: computeColumnStats(columns.pending),
      },
      filters: { vendedores, clientes },
    })
  } catch (error) {
    logger.error('Error fetching facturacion board:', error)
    return NextResponse.json(
      { error: 'Error al cargar tablero de facturación' },
      { status: 500 }
    )
  }
}
