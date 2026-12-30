/**
 * Piezas puras de scripts/motor-retenciones-apertura.ts: el régimen de
 * Ganancias del proveedor y la base (sin IVA) de las facturas de apertura.
 */
import type { FichaMotor } from '@/lib/motor/cliente'

type Defaults = NonNullable<FichaMotor['defaults']>

/**
 * Cuerpo de /api/party-defaults con el régimen puesto, conservando el resto de
 * la ficha (cuenta de gastos, plazo, CBU). null si ya tiene ese régimen.
 */
export function fichaConRegimen(party: string, actual: Defaults | null, regimen: string): (Defaults & { party: string }) | null {
  if ((actual?.retention_regime ?? '').trim() === regimen) return null
  return {
    party,
    expense_account: actual?.expense_account ?? '',
    vat: actual?.vat ?? '',
    payment_days: actual?.payment_days ?? null,
    bank: actual?.bank ?? '',
    cbu: actual?.cbu ?? '',
    retention_regime: regimen,
  }
}

/** Solo dígitos, sin ceros a la izquierda de cada parte: "00031-00304305" = "31-304305" */
function claveFactura(n: string): string {
  return String(n ?? '')
    .split(/[^0-9]+/)
    .filter(Boolean)
    .map((p) => String(Number(p)))
    .join('-')
}

/** ¿Es el mismo número de comprobante? (tolera ceros a la izquierda y letra/tipo adelante) */
export function mismaFactura(a: string, b: string): boolean {
  const ka = claveFactura(a)
  return ka !== '' && ka === claveFactura(b)
}

/**
 * Base RG 830 de una factura de apertura, en centavos: neto gravado + no
 * gravado de la factura de compra (sin IVA ni percepciones). null si su total no
 * es el del comprobante del motor (no es la misma factura o cambió).
 */
export function baseRetencionApertura(f: { totalMotor: number; totalOrigen: number; netoGravado: number; netoNoGravado: number }): number | null {
  const totalOrigen = Math.round(f.totalOrigen * 100)
  if (Math.abs(totalOrigen - f.totalMotor) > 100) return null
  const base = Math.round((f.netoGravado + f.netoNoGravado) * 100)
  if (!(base >= 0)) return null
  return Math.min(base, f.totalMotor)
}
