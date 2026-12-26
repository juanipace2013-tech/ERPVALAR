/**
 * Interruptor ÚNICO del registro en Colppy (salida de Colppy, enero 2027).
 *
 *   COLPPY_REGISTRO sin definir / 1 / true  → PRENDIDO: todo como siempre.
 *   COLPPY_REGISTRO=0 (o false / off / no)  → APAGADO: ningún flujo de venta
 *     abre sesión en Colppy ni le manda nada.
 *
 * Con el interruptor apagado:
 *   - Facturar (cotización, Mercado Libre, directa, FCE) pide el CAE a ARCA con
 *     los datos del ERP (Customer / Product) y guarda la factura completa con
 *     colppySyncStatus = 'NO_APLICA' (no es un error ni queda "pendiente").
 *   - El detalle por renglón (Invoice.colppyPayload) se guarda igual: lo leen
 *     el PDF de la factura y la nota de crédito por unidades.
 *   - La nota de crédito y el reintento no van a Colppy.
 *   - El buscador de clientes y la ficha usan la tabla Customer del ERP.
 *   - El alta de cliente no se replica en Colppy.
 *
 * Módulo sin imports: lo pueden usar el servidor y los tests. Se lee en cada
 * llamada (no se cachea) para que alcance con cambiar el .env y reiniciar.
 */

/** Estado de Invoice.colppySyncStatus para una factura que no se registra en Colppy */
export const COLPPY_SYNC_NO_APLICA = 'NO_APLICA'

const APAGADO = new Set(['0', 'false', 'off', 'no'])

/** true (default) = se registra en Colppy como siempre; false = Colppy apagado */
export function colppyRegistroActivo(): boolean {
  return !APAGADO.has((process.env.COLPPY_REGISTRO ?? '').trim().toLowerCase())
}

/** Mensaje para las acciones que solo existen en Colppy (remito de Colppy, borrador para emitir allá) */
export const MSG_COLPPY_APAGADO = 'El registro en Colppy está apagado (COLPPY_REGISTRO=0)'
