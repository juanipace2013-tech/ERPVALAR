/**
 * Plazo de un cheque o e-cheq de terceros: se puede depositar o endosar hasta
 * 30 días después de su fecha de pago. Con la fecha de pago cumplida NO está
 * vencido: Santiago los retiene a propósito para endosarlos. Sin dependencias,
 * para usarlo también en las pantallas.
 */
export const DIAS_PLAZO_CHEQUE = 30
/** Desde cuántos días antes del límite se avisa */
export const DIAS_AVISO_CHEQUE = 5

export interface PlazoCheque {
  /** Último día para depositar o endosar, AAAA-MM-DD */
  limite: string
  /** Días que quedan hasta el límite (negativo: ya pasó) */
  diasRestantes: number
  estado: 'VENCIDO' | 'POR_VENCER' | 'EN_PLAZO'
}

export function plazoCheque(fechaPago: string, hoy: string): PlazoCheque {
  const pago = Date.parse(`${fechaPago}T00:00:00Z`)
  const limiteMs = pago + DIAS_PLAZO_CHEQUE * 86400000
  const diasRestantes = Math.round((limiteMs - Date.parse(`${hoy}T00:00:00Z`)) / 86400000)
  return {
    limite: new Date(limiteMs).toISOString().slice(0, 10),
    diasRestantes,
    estado: diasRestantes < 0 ? 'VENCIDO' : diasRestantes <= DIAS_AVISO_CHEQUE ? 'POR_VENCER' : 'EN_PLAZO',
  }
}
