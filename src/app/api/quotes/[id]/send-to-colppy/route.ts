/**
 * Endpoint API: POST /api/quotes/[id]/send-to-colppy
 * Envía una cotización a Colppy (remito, factura, o ambos)
 */

import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/auth';
import { prisma } from '@/lib/prisma';
import { sendQuoteToColppy, type SendToColppyOptions, buildSplitItem, calcComponentPrice, splitItemUnitTotal, letraFacturaColppy } from '@/lib/colppy';
import { Prisma, QuoteStatus } from '@prisma/client';
import { calcDueDate } from '@/lib/quote-workflow';
import { logAudit } from '@/lib/audit';
import { logger } from '@/lib/logger'
import { syncStockForSkusFireAndForget } from '@/lib/colppy-inventory';
import { sincronizarComisionesDeQuote } from '@/lib/comisiones/liquidacion';
import { avisoEmisionIncierta, crearHookEmisionArca, getEmisorFacturacion } from '@/lib/facturacion/emision-arca';
import { facturaEnPesos, itemsEnPesos, type MonedaFactura } from '@/lib/facturacion/moneda';
import { esClienteExterior } from '@/lib/cliente-exterior';
import { archivarFacturaEnSharePointBg } from '@/lib/sharepoint/facturas-emitidas';
import { armarBorradorFacturaBg } from '@/lib/email/borrador-factura';
import { registrarVentaEnMotorBg } from '@/lib/motor/ventas';
import { signoCantidad } from '@/lib/facturacion/cantidades';
import { withClientReference } from '@/lib/quotes/client-reference';
import { colppyRegistroActivo, COLPPY_SYNC_NO_APLICA } from '@/lib/colppy-registro';

// ============================================================================
// TIPOS
// ============================================================================

interface EditableItem {
  id: string;
  sku: string;
  descripcion: string;
  cantidad: number;
  precioUnitario: number;
  iva: number;
  comentario: string;
}

interface SendToColppyRequest {
  action: 'remito' | 'factura-cuenta-corriente' | 'factura-contado' | 'remito-factura';
  editedData?: {
    items: EditableItem[];
    condicionPago: string;
    puntoVenta: string;
    descripcion: string;
    remitoNumero?: string;
    ordenCompra?: string;
    exchangeRate?: number;
    exchangeRateModo?: 'BILLETE' | 'DIVISA';
    /** Cotización en USD facturada en pesos (excepción) */
    monedaFactura?: MonedaFactura;
  };
}

// ============================================================================
// HANDLER POST
// ============================================================================

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // 1. Autenticación
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json(
        { error: 'No autorizado' },
        { status: 401 }
      );
    }

    // 2. Obtener parámetros
    const { id } = await params;

    // 3. Parsear body
    const body = await request.json() as SendToColppyRequest;
    const { action, editedData } = body;

    // 4. Validar acción
    const validActions: SendToColppyRequest['action'][] = [
      'remito',
      'factura-cuenta-corriente',
      'factura-contado',
      'remito-factura',
    ];

    if (!action || !validActions.includes(action)) {
      return NextResponse.json(
        { error: 'Acción inválida. Debe ser: remito, factura-cuenta-corriente, factura-contado, o remito-factura' },
        { status: 400 }
      );
    }

    // 5. Buscar cotización con includes
    const quote = await prisma.quote.findUnique({
      where: { id },
      include: {
        customer: true,
        items: {
          include: {
            product: true,
            additionals: {
              include: {
                product: true,
              },
            },
            invoiceItems: {
              include: {
                invoice: { select: { status: true, transactionType: true } },
              },
            },
          },
          orderBy: {
            itemNumber: 'asc',
          },
        },
      },
    });

    if (!quote) {
      return NextResponse.json(
        { error: 'Cotización no encontrada' },
        { status: 404 }
      );
    }

    // 5. Validar estado: ACCEPTED (sin facturar) o FACTURADA_PARCIAL (con items pendientes)
    if (quote.status !== QuoteStatus.ACCEPTED && quote.status !== QuoteStatus.FACTURADA_PARCIAL) {
      return NextResponse.json(
        { error: `La cotización debe estar en estado ACCEPTED o FACTURADA_PARCIAL (actual: ${quote.status})` },
        { status: 400 }
      );
    }

    // Cliente del exterior: no se le puede emitir Factura A/B ni se envía a
    // Colppy desde acá; va con Factura E (POST /api/quotes/[id]/factura-exportacion).
    if (esClienteExterior(quote.customer)) {
      return NextResponse.json(
        { error: 'Cliente del exterior: se factura con Factura E de exportación (botón «Emitir Factura E» en la cotización o el tablero), no con Factura A/B. Tampoco se envía a Colppy desde acá.' },
        { status: 422 }
      );
    }

    // 6. Validar remito previo. Para factura permitimos múltiples envíos (parcial).
    if (action.includes('remito') && quote.colppyDeliveryNoteId) {
      return NextResponse.json(
        { error: 'Esta cotización ya tiene un remito asociado en Colppy' },
        { status: 409 }
      );
    }

    // 6b. Calcular cantidades ya facturadas por item (max entre cantidadFacturada y suma de InvoiceItems no cancelados)
    const alreadyInvoicedByItem = new Map<string, number>();
    for (const item of quote.items) {
      const fromInvoiceItems = item.invoiceItems
        .filter((ii) => ii.invoice.status !== 'CANCELLED')
        .reduce((sum, ii) => sum + signoCantidad(ii.invoice) * Number(ii.quantity), 0);
      const fromColumn = Number(item.cantidadFacturada);
      alreadyInvoicedByItem.set(item.id, Math.max(fromInvoiceItems, fromColumn));
    }

    // 6c. Si es una factura, validar que haya algo pendiente de facturar
    if (action.includes('factura')) {
      const pendingItems = quote.items.filter((i) => {
        if (i.isAlternative) return false;
        const already = alreadyInvoicedByItem.get(i.id) ?? 0;
        return i.quantity - already > 0;
      });
      if (pendingItems.length === 0) {
        return NextResponse.json(
          { error: 'No hay items pendientes de facturar en esta cotización' },
          { status: 400 }
        );
      }

      // Validar cada item del editedData contra su cantidadPendiente
      if (editedData?.items) {
        if (editedData.items.length === 0) {
          return NextResponse.json(
            { error: 'No hay ítems seleccionados para facturar' },
            { status: 400 }
          );
        }
        for (const editedItem of editedData.items) {
          const original = quote.items.find((i) => i.id === editedItem.id);
          if (!original) continue;
          if (editedItem.cantidad <= 0) {
            return NextResponse.json(
              { error: `Ítem "${editedItem.descripcion}": la cantidad debe ser mayor a 0` },
              { status: 400 }
            );
          }
          const already = alreadyInvoicedByItem.get(original.id) ?? 0;
          const pending = original.quantity - already;
          if (editedItem.cantidad > pending) {
            return NextResponse.json(
              {
                error: `Ítem "${original.description || (original as any).product?.name || editedItem.sku}": cantidad solicitada (${editedItem.cantidad}) excede la pendiente (${pending}, ya facturado ${already} de ${original.quantity})`,
              },
              { status: 400 }
            );
          }
        }
      }
    }

    // 7. Obtener el último tipo de cambio del ERP (para USD)
    let currentExchangeRate = quote.exchangeRate ? Number(quote.exchangeRate) : null;
    let exchangeRateDate: Date | null = null;

    const tcElegido = Number(body.editedData?.exchangeRate);
    if (quote.currency === 'USD' && tcElegido > 0) {
      // TC elegido en el dialogo (billete del sistema o divisa/manual)
      currentExchangeRate = tcElegido;
      logger.info(`[Send to Colppy] Usando TC elegido en el dialogo: ${tcElegido} (${body.editedData?.exchangeRateModo || 'manual'})`);
    } else if (quote.currency === 'USD') {
      const latestRate = await prisma.exchangeRate.findFirst({
        where: { fromCurrency: 'USD', toCurrency: 'ARS' },
        orderBy: { validFrom: 'desc' },
      });

      if (latestRate) {
        currentExchangeRate = Number(latestRate.rate);
        exchangeRateDate = latestRate.validFrom;
        logger.info(`[Send to Colppy] Usando TC del ERP: ${currentExchangeRate} (del ${latestRate.validFrom.toISOString()}), TC cotización: ${quote.exchangeRate}`);
      } else if (!quote.exchangeRate) {
        return NextResponse.json(
          { error: 'No hay tipo de cambio disponible. Cargue uno en la sección Tipo de Cambio.' },
          { status: 400 }
        );
      } else {
        logger.warn(`[Send to Colppy] No se encontró TC en el ERP, usando TC de la cotización: ${quote.exchangeRate}`);
      }
    }

    // Excepción: cotización en USD facturada en pesos con el TC de la factura.
    // Los montos para comisiones (CotizacionFactura.montoUSD) siguen en USD.
    const enPesos = facturaEnPesos(quote.currency, editedData?.monedaFactura) && !!currentExchangeRate;
    const fx = enPesos ? currentExchangeRate! : 1;

    // 8. Preparar datos para Colppy
    // IMPORTANTE: QuoteItem.unitPrice INCLUYE adicionales (listPrice + additionalsPrices) * discount * multiplier
    // Necesitamos descomponer el precio en principal + adicionales separados
    // UNA SOLA FUENTE DE VERDAD: el `split` por línea alimenta el payload Colppy
    // y, vía splitByItemId, también los montos persistidos (cabecera + items).
    // splitItemUnitTotal(split) = principal + Σ adicionales ya redondeados = el
    // número exacto que factura Colppy (evita la deriva de usar el unitPrice
    // combinado sin redondear por componente).
    const splitByItemId = new Map<string, ReturnType<typeof buildSplitItem>>();
    const quoteItems = (editedData
      ? editedData.items.map((editedItem) => {
          const originalItem = quote.items.find((i) => i.id === editedItem.id);
          if (!originalItem) {
            return {
              productName: editedItem.descripcion,
              productSku: editedItem.sku,
              quantity: editedItem.cantidad,
              unitPrice: editedItem.precioUnitario,
              iva: editedItem.iva,
              comentario: editedItem.comentario,
              deliveryTime: undefined as string | undefined,
              additionals: [] as Array<{ name: string; unitPrice: number; sku: string }>,
            };
          }
          const split = buildSplitItem(originalItem, calcComponentPrice, quote, editedItem);
          splitByItemId.set(originalItem.id, split);
          return split;
        })
      : quote.items.map((item) => {
          const split = buildSplitItem(item, calcComponentPrice, quote);
          splitByItemId.set(item.id, split);
          return split;
        })
    );

    // Precio unitario combinado (principal + adicionales) por quoteItemId, con
    // fallback al unitPrice combinado del item si no hubiera split (no debería
    // pasar en los flujos reales, pero evita NaN).
    const unitTotalForItem = (itemId: string, fallbackUnitPrice: number): number => {
      const split = splitByItemId.get(itemId);
      return split ? splitItemUnitTotal(split) : Math.round(fallbackUnitPrice * 100) / 100;
    };

    logger.info('[Send to Colppy] Items a enviar:', JSON.stringify(quoteItems, null, 2));

    const quoteData = {
      id: quote.id,
      quoteNumber: quote.quoteNumber,
      currency: enPesos ? 'ARS' : quote.currency,
      exchangeRate: enPesos ? null : currentExchangeRate,
      bonification: Number(quote.bonification ?? 0),
      pricesIncludeTax: quote.pricesIncludeTax,
      customer: {
        name: quote.customer.name,
        cuit: quote.customer.cuit,
        taxCondition: quote.customer.taxCondition,
        address: quote.customer.address || undefined,
        // Solo se usa con el registro en Colppy apagado (condición de pago del ERP)
        paymentTerms: quote.customer.paymentTerms,
        phone: quote.customer.phone || undefined,
        email: quote.customer.email || undefined,
      },
      items: enPesos ? itemsEnPesos(quoteItems, fx) : quoteItems,
    };

    // N° de OC del diálogo: si cambió, se guarda en la cotización (el PDF de la
    // factura lo toma de ahí, fila "Orden de Compra N°").
    const ocDialogo = (editedData?.ordenCompra || '').trim();
    if (ocDialogo && ocDialogo !== (quote.purchaseOrderNumber || '')) {
      await prisma.quote.update({ where: { id: quote.id }, data: { purchaseOrderNumber: ocDialogo } });
    }

    // 9. Llamar a sendQuoteToColppy
    // Emisor: 'arca' → el ERP pide el CAE (PV 7) y Colppy recibe la factura ya
    // emitida (Aprobada). Mismo circuito que /api/facturacion/generate-invoice.
    const emiteFactura = action.includes('factura');
    const emisor = emiteFactura ? getEmisorFacturacion() : 'colppy';
    const hookArca = emisor === 'arca'
      ? crearHookEmisionArca({
          name: quote.customer.name,
          cuit: quote.customer.cuit,
          taxCondition: quote.customer.taxCondition,
          fceObligado: quote.customer.fceObligado,
          fceTransmision: quote.customer.fceTransmision,
        })
      : null;
    const options: SendToColppyOptions = {
      action,
      condicionPago: editedData?.condicionPago,
      puntoVenta: editedData?.puntoVenta,
      descripcion: editedData?.descripcion,
      emisionExterna: hookArca?.hook,
    };
    const result = await sendQuoteToColppy(options, quoteData);
    // Registro en Colppy apagado (COLPPY_REGISTRO=0): la factura se emitió en
    // ARCA y no se mandó nada a Colppy. No es un error ni queda pendiente.
    const sinColppy = !!result.colppyOmitido;

    // Emisión ARCA ya realizada (aunque Colppy haya fallado después)
    const emisionArca = hookArca?.getEmision() ?? null;

    // 10. Verificar resultado
    if (!result.success && !emisionArca) {
      // Se pidió el CAE y ARCA no lo confirmó: pudo haberlo autorizado. Nada
      // de "reintentá": bloquear hasta revisarlo en ARCA (log [ARCA_INCIERTO]).
      const incierta = avisoEmisionIncierta(hookArca, { quoteId: quote.id, quoteNumber: quote.quoteNumber, error: result.error });
      if (incierta) {
        return NextResponse.json({ error: incierta, errorStage: 'arca', codigo: 'ARCA_INCIERTO' }, { status: 502 });
      }
      const prefix = result.errorStage === 'arca' ? 'ARCA rechazó la factura' : 'Error al enviar a Colppy';
      return NextResponse.json(
        { error: `${prefix}: ${result.error}`, errorStage: result.errorStage ?? 'colppy' },
        { status: result.errorStage === 'arca' ? 422 : 500 }
      );
    }

    // CAE obtenido pero el alta en Colppy falló: la factura EXISTE fiscalmente,
    // se persiste igual marcada PENDIENTE y se reintenta desde /facturas/[id].
    const colppyPendiente = !result.success && !!emisionArca;
    if (colppyPendiente) {
      logger.error('[ARCA_SIN_COLPPY] Factura emitida en ARCA pero el alta en Colppy falló', {
        quoteId: quote.id,
        quoteNumber: quote.quoteNumber,
        numero: emisionArca!.numeroFormateado,
        cae: emisionArca!.cae,
        error: result.error,
      });
    }
    const payloadColppy = result.colppyInvoicePayload;
    const esFceEmitida = !!emisionArca && emisionArca.cbteTipo >= 201;
    const letraArca = emisionArca ? ([1, 201].includes(emisionArca.cbteTipo) ? 'A' : 'B') : null;
    const numeroArca = emisionArca ? `${esFceEmitida ? 'FCE' : ''}${letraArca}-${emisionArca.numeroFormateado}` : null;
    let invoiceIdCreado: string | null = null;
    // Referencia de remito (diálogo) para las notas y el PDF ("Remito N°")
    const remitoRef: string | null = (editedData?.remitoNumero || '').trim() || result.remitoNumber || null;

    // 11. Persistir resultado en una transacción:
    //   - crear Invoice + InvoiceItem (legacy tracking)
    //   - incrementar QuoteItem.cantidadFacturada
    //   - actualizar Quote.status (FACTURADA_PARCIAL o CONVERTED) y colppyIds
    //
    // TODO: deduplicar este flujo con el endpoint hermano.
    // Ver src/app/api/facturacion/generate-invoice/route.ts (transacción equivalente).
    // Cualquier cambio en uno debe replicarse en el otro hasta que se haga el
    // refactor a src/lib/colppy-billing.ts.
    const now = new Date();
    const invoiceType = letraArca ?? letraFacturaColppy(quote.customer.taxCondition);

    // Mapa de cantidades realmente enviadas por quoteItemId
    const sentQtyByItemId = new Map<string, number>();
    for (const editedItem of (editedData?.items || [])) {
      const original = quote.items.find((i) => i.id === editedItem.id);
      if (original) sentQtyByItemId.set(original.id, editedItem.cantidad);
    }
    // Fallback: si no vino editedData, asumir cantidad pendiente para cada item no-alternativo
    if (sentQtyByItemId.size === 0) {
      for (const item of quote.items) {
        if (item.isAlternative) continue;
        const already = alreadyInvoicedByItem.get(item.id) ?? 0;
        const pending = item.quantity - already;
        if (pending > 0) sentQtyByItemId.set(item.id, pending);
      }
    }

    // Cálculos previos a la transacción. Los necesitamos también para el
    // breadcrumb del caso COLPPY_ORPHAN (factura emitida + persistencia fallida).
    const subtotalPre = action.includes('factura')
      ? Math.round(
          Array.from(sentQtyByItemId.entries()).reduce((sum, [itemId, qty]) => {
            const item = quote.items.find((i) => i.id === itemId);
            if (!item) return sum;
            return sum + Math.round(unitTotalForItem(itemId, Number(item.unitPrice)) * qty * 100) / 100;
          }, 0) * 100
        ) / 100
      : 0;
    // TC realmente usado en la factura (el enviado a Colppy/ARCA), no el de la cotizacion
    const tcUsado = (quote.currency === 'USD' && currentExchangeRate) ? currentExchangeRate : (quote.exchangeRate ? Number(quote.exchangeRate) : 1);
    // Montos para comisiones: neto facturado, con la bonificación global de
    // cabecera descontada (Colppy/ARCA la aplican como % por línea).
    const subtotalNetoPre = Math.round(subtotalPre * (1 - Number(quote.bonification ?? 0) / 100) * 100) / 100;
    const montoUSDPre = quote.currency === 'USD' ? subtotalNetoPre : Math.round((subtotalNetoPre / (tcUsado || 1)) * 100) / 100;
    const montoARSPre = quote.currency === 'USD' ? Math.round(subtotalNetoPre * tcUsado * 100) / 100 : subtotalNetoPre;

    try {
    await prisma.$transaction(async (tx) => {
      if (action.includes('factura')) {
        // Crear Invoice + InvoiceItems (consistente con generate-invoice)
        const subtotal = subtotalPre;

        const newInvoice = await tx.invoice.create({
          data: {
            invoiceNumber: numeroArca ?? `BORRADOR-COLPPY-${result.facturaNumber || result.remitoNumber || Date.now()}`,
            invoiceType,
            transactionType: 'SALE',
            quoteId: quote.id,
            customerId: quote.customerId,
            userId: quote.salesPersonId || session.user!.id!,
            status: emisionArca ? 'AUTHORIZED' : 'DRAFT',
            currency: enPesos ? 'ARS' : quote.currency,
            exchangeRate: quote.currency === 'USD' && currentExchangeRate ? currentExchangeRate : quote.exchangeRate,
            colppyId: result.facturaId || null,
            // Emisión ARCA: totales fiscales reales (los mismos que recibió Colppy)
            subtotal: emisionArca && payloadColppy ? Number(payloadColppy.netoGravado) : Math.round(subtotal * fx * 100) / 100,
            taxAmount: emisionArca && payloadColppy ? Number(payloadColppy.totalIVA) : 0,
            discount: 0,
            total: emisionArca && payloadColppy ? Number(payloadColppy.totalFactura) : Math.round(subtotal * fx * 100) / 100,
            balance: emisionArca && payloadColppy ? Number(payloadColppy.totalFactura) : Math.round(subtotal * fx * 100) / 100,
            issueDate: now,
            dueDate: calcDueDate(now, quote.customer.paymentTerms),
            notes: emisionArca
              ? `Emitida por el ERP (ARCA) el ${now.toLocaleString('es-AR')}. CAE ${emisionArca.cae}. ${enPesos ? `Facturada en pesos (cotización en USD, TC ${fx}). ` : ''}${sinColppy ? '' : colppyPendiente ? 'PENDIENTE de registrar en Colppy.' : result.colppyBorradorFce ? `Borrador FCE en Colppy (${result.facturaId}): tildar FCE MiPyME y aprobar.` : `Registrada en Colppy (${result.facturaId}).`} ${remitoRef ? `Remito: ${remitoRef}` : ''}`.trim()
              : `Borrador enviado a Colppy el ${now.toLocaleString('es-AR')}. ${result.facturaNumber ? `Factura: ${result.facturaNumber}` : ''} ${result.remitoNumber ? `Remito: ${result.remitoNumber}` : ''}`.trim(),
            afipStatus: emisionArca ? 'APPROVED' : 'PENDING',
            paymentStatus: 'UNPAID',
            ...(emisionArca
              ? {
                  emitidaPor: 'ARCA',
                  pointOfSale: emisionArca.puntoVenta,
                  cbteTipo: emisionArca.cbteTipo,
                  cbteNumero: emisionArca.numero,
                  cae: emisionArca.cae,
                  caeExpiration: emisionArca.caeVencimiento,
                  docTipo: hookArca?.getReceptor()?.docTipo ?? null,
                  docNro: hookArca?.getReceptor()?.docNro ?? null,
                  qrUrl: hookArca?.getQrUrl() ?? null,
                  fceVtoPago: hookArca?.getFceVtoPago() ?? null,
                  arcaObservaciones: emisionArca.observaciones.length
                    ? emisionArca.observaciones.map((o) => `[${o.Code}] ${o.Msg}`).join(' · ')
                    : null,
                  colppySyncStatus: sinColppy ? COLPPY_SYNC_NO_APLICA : colppyPendiente ? 'PENDIENTE' : result.colppyBorradorFce ? 'BORRADOR_FCE' : 'OK',
                  colppySyncError: colppyPendiente ? (result.error || 'error desconocido').slice(0, 2000) : null,
                  colppyPayload: payloadColppy ? (JSON.parse(JSON.stringify(payloadColppy)) as Prisma.InputJsonValue) : Prisma.JsonNull,
                }
              : {}),
            items: {
              create: Array.from(sentQtyByItemId.entries()).map(([itemId, qty]) => {
                const item = quote.items.find((i) => i.id === itemId)!;
                const unit = Math.round(unitTotalForItem(itemId, Number(item.unitPrice)) * fx * 100) / 100;
                const comentario = (editedData?.items.find((e) => e.id === itemId)?.comentario || '').trim() || null;
                return {
                  comment: comentario,
                  productId: item.productId || null,
                  quoteItemId: item.id,
                  description: withClientReference(
                    item.description || (item as any).product?.name || 'Item',
                    item.clientReference,
                  ),
                  quantity: qty,
                  unitPrice: unit,
                  discount: 0,
                  taxRate: 21,
                  subtotal: Math.round(unit * qty * 100) / 100,
                };
              }),
            },
          },
        });

        invoiceIdCreado = newInvoice.id;

        // Crear CotizacionFactura (modelo nuevo) + items, linkeado a Invoice.
        const montoUSD = montoUSDPre;
        const montoARS = montoARSPre;
        await tx.cotizacionFactura.create({
          data: {
            cotizacionId: quote.id,
            invoiceId: newInvoice.id,
            colppyInvoiceId: result.facturaId || null,
            numeroFactura: numeroArca ?? (result.facturaNumber || result.remitoNumber || null),
            fecha: now,
            montoUSD,
            montoARS,
            tipoCambio: tcUsado,
            estado: emisionArca ? 'EMITIDA' : 'BORRADOR',
            createdById: session.user!.id!,
            items: {
              create: Array.from(sentQtyByItemId.entries()).map(([itemId, qty]) => {
                const item = quote.items.find((i) => i.id === itemId)!;
                const unit = unitTotalForItem(itemId, Number(item.unitPrice));
                return {
                  cotizacionItemId: item.id,
                  cantidad: qty,
                  precioUnitario: unit,
                  subtotal: Math.round(unit * qty * 100) / 100,
                };
              }),
            },
          },
        });

        // Incrementar cantidadFacturada por item enviado, en UN solo UPDATE
        // (antes: una query por item)
        if (sentQtyByItemId.size > 0) {
          const values = Array.from(sentQtyByItemId.entries()).map(
            ([itemId, qty]) => Prisma.sql`(${itemId}, ${qty}::numeric)`
          );
          await tx.$executeRaw`
            UPDATE quote_items AS qi
            SET "cantidadFacturada" = qi."cantidadFacturada" + v.qty,
                "updatedAt" = NOW()
            FROM (VALUES ${Prisma.join(values)}) AS v(id, qty)
            WHERE qi.id = v.id
          `;
        }
      }

      // Determinar nuevo estado: CONVERTED si todo está facturado, sino FACTURADA_PARCIAL.
      // Calculado en memoria en lugar de releer de la DB: alreadyInvoicedByItem ya
      // tiene max(invoiceItems no cancelados, cantidadFacturada) previo, y la Invoice
      // DRAFT creada arriba suma sentQtyByItemId a ambas fuentes por igual.
      const isFullyInvoiced = action.includes('factura') && quote.items
        .filter((item) => !item.isAlternative)
        .every((item) => {
          const already = alreadyInvoicedByItem.get(item.id) ?? 0;
          const sent = sentQtyByItemId.get(item.id) || 0;
          return already + sent >= item.quantity;
        });

      const updateData: any = {
        colppySyncedAt: now,
        statusUpdatedAt: now,
        statusUpdatedBy: session.user!.id!,
      };
      if (result.remitoId) updateData.colppyDeliveryNoteId = result.remitoId;
      if (result.facturaId) updateData.colppyInvoiceId = result.facturaId;

      const fromStatus = quote.status;
      if (action.includes('factura')) {
        updateData.status = isFullyInvoiced ? QuoteStatus.CONVERTED : QuoteStatus.FACTURADA_PARCIAL;
      }

      await tx.quote.update({
        where: { id: quote.id },
        data: updateData,
      });

      await tx.quoteStatusHistory.create({
        data: {
          quoteId: quote.id,
          fromStatus,
          toStatus: updateData.status || fromStatus,
          changedBy: session.user!.id!,
          notes: `${emisionArca ? `Emitida por el ERP (ARCA): ${action}. Factura: ${emisionArca.numeroFormateado} CAE ${emisionArca.cae}.` : `Enviado a Colppy: ${action}.`} ${result.remitoNumber ? `Remito: ${result.remitoNumber}` : ''} ${!emisionArca && result.facturaNumber ? `Factura: ${result.facturaNumber}` : ''}${action.includes('factura') ? (isFullyInvoiced ? ' (facturación completa)' : ' (facturación parcial)') : ''}`.trim(),
        },
      });
    }, { maxWait: 10000, timeout: 60000 });
    } catch (txError: any) {
      // CASO CRÍTICO: Colppy YA emitió la factura/remito (result.success === true
      // arriba), pero la persistencia local falló (timeout, deadlock, etc.).
      // Misma lógica que el endpoint hermano /api/facturacion/generate-invoice.

      // a) Log SIEMPRE primero, último resorte para grepabilidad.
      logger.error('[COLPPY_ORPHAN] Factura emitida en Colppy pero persistencia ERP falló', {
        quoteId: quote.id,
        quoteNumber: quote.quoteNumber,
        action,
        facturaId: result.facturaId,
        facturaNumber: result.facturaNumber,
        arca: emisionArca ? { numero: emisionArca.numeroFormateado, cae: emisionArca.cae } : undefined,
        remitoId: result.remitoId,
        remitoNumber: result.remitoNumber,
        error: txError?.message,
        stack: txError?.stack,
      });

      // b) Best-effort: breadcrumb en cotizacion_facturas con estado='ERROR_GUARDADO'
      //    SOLO si la acción incluía facturación. Para 'remito' puro no aplica el
      //    modelo CotizacionFactura, así que el breadcrumb queda solo en logs + audit.
      if (action.includes('factura')) {
        try {
          const stackTrunc = `${txError?.message || 'sin mensaje'}\n---\n${txError?.stack || 'sin stack'}`.slice(0, 2000);
          await prisma.cotizacionFactura.create({
            data: {
              cotizacionId: quote.id,
              colppyInvoiceId: result.facturaId || null,
              numeroFactura: result.facturaNumber || result.remitoNumber || null,
              fecha: now,
              montoUSD: montoUSDPre,
              montoARS: montoARSPre,
              tipoCambio: tcUsado,
              estado: 'ERROR_GUARDADO',
              errorMessage: stackTrunc,
              createdById: session.user!.id!,
            },
          });
        } catch (breadcrumbError: any) {
          logger.error('[COLPPY_ORPHAN_BREADCRUMB_FAILED] No se pudo persistir el breadcrumb de error', {
            quoteId: quote.id,
            quoteNumber: quote.quoteNumber,
            facturaId: result.facturaId,
            facturaNumber: result.facturaNumber,
            breadcrumbError: breadcrumbError?.message,
          });
        }
      }

      // c) AuditLog best-effort.
      try {
        logAudit({
          userId: session.user.id,
          userName: session.user.name || '',
          userEmail: session.user.email || '',
          action: 'COLPPY_ORPHAN',
          entity: 'QUOTE',
          entityId: quote.id,
          entityRef: quote.quoteNumber,
          description: `Factura emitida en Colppy pero persistencia ERP falló — quote=${quote.quoteNumber}, action=${action}, facturaColppy=${result.facturaNumber || result.facturaId || 'n/a'}, remitoColppy=${result.remitoNumber || 'n/a'}`,
        });
      } catch {
        // logAudit no debería tirar (fire-and-forget) pero por las dudas
      }

      // d) Response estructurado para que el cliente muestre AlertDialog bloqueante.
      return NextResponse.json(
        {
          errorCode: 'COLPPY_ORPHAN',
          message: emisionArca
            ? `La factura ${emisionArca.numeroFormateado} se emitió en ARCA (CAE ${emisionArca.cae}) pero el ERP no pudo registrarla. NO REINTENTES — contactá a soporte con ese número para reconciliar manualmente.`
            : 'La factura se emitió correctamente en Colppy pero el ERP no pudo registrarla. NO REINTENTES — contactá a soporte con el número de factura de Colppy para reconciliar manualmente.',
          colppyFacturaId: result.facturaId || null,
          colppyFacturaNumber: emisionArca?.numeroFormateado || result.facturaNumber || null,
          colppyRemitoNumber: result.remitoNumber || null,
          arcaCae: emisionArca?.cae || null,
        },
        { status: 500 }
      );
    }

    // 11b. Sincronizar paymentTerms del cliente desde Colppy a DB local
    if (result.customerPaymentTermsDays != null && quote.customerId) {
      try {
        await prisma.customer.update({
          where: { id: quote.customerId },
          data: { paymentTerms: result.customerPaymentTermsDays },
        });
        logger.info(`[Colppy Sync] paymentTerms=${result.customerPaymentTermsDays} guardado para cliente ${quote.customerId}`);
      } catch (syncErr: any) {
        // No bloquear la operación principal si falla el sync
        logger.warn(`[Colppy Sync] Error al sincronizar paymentTerms: ${syncErr.message}`);
      }
    }

    // 11c. Impactar la facturación en la liquidación de comisiones del mes
    // del vendedor (crea la liquidación ABIERTA si no existe). Best-effort en
    // background: son decenas de queries que el usuario no necesita esperar.
    if (action.includes('factura')) {
      sincronizarComisionesDeQuote(quote.id, { crearLiquidacion: true }).catch((err) =>
        logger.error('[COMISIONES_POST_BILLING] Error sincronizando comisiones', {
          quoteId: quote.id,
          quoteNumber: quote.quoteNumber,
          error: err?.message,
        })
      );
    }

    // 13. Registrar auditoría
    logAudit({
      userId: session.user.id,
      userName: session.user.name || '',
      userEmail: session.user.email || '',
      action: 'SEND',
      entity: 'QUOTE',
      entityId: quote.id,
      entityRef: quote.quoteNumber,
      description: `${sinColppy ? 'Facturó cotización' : 'Envió cotización'} ${quote.quoteNumber}${sinColppy ? '' : ' a Colppy'} (${action}). ${result.remitoNumber ? `Remito: ${result.remitoNumber}` : ''} ${result.facturaNumber ? `Factura: ${result.facturaNumber}` : ''}`.trim(),
    });

    // 13b. Re-sync de stock asíncrono (fire-and-forget) SOLO para los productos
    // efectivamente enviados a Colppy. No bloquea la respuesta; logs con prefijo
    // [STOCK_SYNC_POST_BILLING]. Si falla, queda stale hasta el próximo botón
    // "Actualizar Stock" o próxima facturación.
    const skusFacturados: string[] = [];
    for (const itemId of sentQtyByItemId.keys()) {
      const qi = quote.items.find((i) => i.id === itemId);
      if (!qi) continue;
      if (qi.product?.sku) skusFacturados.push(qi.product.sku);
      for (const add of qi.additionals || []) {
        if (add.product?.sku) skusFacturados.push(add.product.sku);
      }
    }
    // PDF a SharePoint (Facturas Emitidas / VAL ARG S.R.L / "MM AAAA")
    if (emisionArca) archivarFacturaEnSharePointBg(invoiceIdCreado);
    // Borrador del mail al cliente en el buzón de administración
    if (emisionArca) armarBorradorFacturaBg(invoiceIdCreado);
    // Motor contable propio (MOTOR_CONTABLE=1): ya con CAE, en segundo plano
    if (emisionArca) registrarVentaEnMotorBg(invoiceIdCreado, session.user.email);

    syncStockForSkusFireAndForget(skusFacturados, {
      quoteId: quote.id,
      quoteNumber: quote.quoteNumber,
      action,
    });

    // 14. Retornar resultado
    return NextResponse.json({
      success: true,
      message: emisionArca
        ? colppyPendiente
          ? `Factura ${emisionArca.numeroFormateado} emitida (CAE ${emisionArca.cae}). ATENCIÓN: no se pudo registrar en Colppy, reintentar desde la factura.`
          : sinColppy
            ? `Factura ${emisionArca.numeroFormateado} emitida (CAE ${emisionArca.cae})`
          : result.colppyBorradorFce
            ? `Factura de Crédito MiPyME ${emisionArca.numeroFormateado} emitida (CAE ${emisionArca.cae}). En Colppy quedó como BORRADOR: abrilo, verificá que esté tildada "Factura de crédito electrónica MiPyME (FCE)" y el N° ${emisionArca.numeroFormateado}, y aprobalo.`
            : `Factura ${emisionArca.numeroFormateado} emitida (CAE ${emisionArca.cae}) y registrada en Colppy`
        : 'Cotización enviada a Colppy exitosamente',
      remitoId: result.remitoId,
      remitoNumber: result.remitoNumber,
      facturaId: result.facturaId,
      facturaNumber: emisionArca?.numeroFormateado || result.facturaNumber,
      emisor,
      invoiceId: invoiceIdCreado,
      cae: emisionArca?.cae,
      caeVencimiento: emisionArca?.caeVencimiento?.toISOString(),
      colppyPendiente,
      colppyBorradorFce: !!result.colppyBorradorFce,
      colppyRegistro: colppyRegistroActivo(),
      pdfUrl: invoiceIdCreado && emisionArca ? `/api/facturas/${invoiceIdCreado}/pdf` : undefined,
      exchangeRateUsed: currentExchangeRate,
      exchangeRateDate: exchangeRateDate?.toISOString() || null,
    });
  } catch (error: any) {
    logger.error('Error en POST /api/quotes/[id]/send-to-colppy:', error);

    return NextResponse.json(
      { error: error.message || 'Error interno del servidor' },
      { status: 500 }
    );
  }
}
