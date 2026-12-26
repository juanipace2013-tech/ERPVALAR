/**
 * Filtros del historial de facturación (/api/facturacion/historial).
 * Módulo puro (sin imports) para poder testearlo.
 */

/** Envíos (CotizacionFactura) que cuentan como factura vigente */
export const FACTURA_VIGENTE = { estado: { notIn: ['ANULADA', 'ERROR_GUARDADO', 'NOTA_CREDITO'] } }

/**
 * ¿Qué cotizaciones están facturadas?
 *  - Registro en Colppy prendido (default): las que tienen la marca de envío a
 *    Colppy (colppySyncedAt), como siempre.
 *  - Apagado: esas, o las que tienen una factura vigente en el ERP.
 */
export function cotizacionFacturadaWhere(sinColppy: boolean) {
  return sinColppy
    ? { OR: [{ colppySyncedAt: { not: null } }, { facturas: { some: FACTURA_VIGENTE } }] }
    : { colppySyncedAt: { not: null } }
}

/**
 * Filtro del historial con el registro en Colppy apagado: la cotización
 * aparece si tiene la marca de Colppy (las de antes) O una factura vigente en
 * el ERP. El rango de fechas se aplica a la que corresponda.
 */
export function historialWhereSinColppy(p: {
  facturada: Record<string, unknown>
  vendedorId: string | null
  clienteId: string | null
  search: string | null
  dateFrom: string | null
  dateTo: string | null
}) {
  const rango = {
    ...(p.dateFrom && { gte: new Date(p.dateFrom) }),
    ...(p.dateTo && { lte: new Date(p.dateTo + 'T23:59:59.999Z') }),
  }
  return {
    AND: [
      p.facturada,
      ...(p.vendedorId ? [{ salesPersonId: p.vendedorId }] : []),
      ...(p.clienteId ? [{ customerId: p.clienteId }] : []),
      ...(p.search
        ? [
            {
              OR: [
                { quoteNumber: { contains: p.search, mode: 'insensitive' } },
                { customer: { name: { contains: p.search, mode: 'insensitive' } } },
                { purchaseOrderNumber: { contains: p.search, mode: 'insensitive' } },
              ],
            },
          ]
        : []),
      ...(p.dateFrom || p.dateTo
        ? [
            {
              OR: [
                { colppySyncedAt: rango },
                { colppySyncedAt: null, facturas: { some: { ...FACTURA_VIGENTE, fecha: rango } } },
              ],
            },
          ]
        : []),
    ],
  }
}
