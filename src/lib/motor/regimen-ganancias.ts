/**
 * Régimen de retención de Ganancias (RG 830) de un proveedor en el motor
 * contable propio. Es lo que en Colppy se elegía en la ficha del proveedor:
 * con régimen, la orden de pago calcula y retiene; sin régimen, no retiene.
 */
import { motorGet } from './cliente'

export interface RegimenGanancias {
  code: string
  name: string
  /** Mínimo no sujeto, en centavos */
  minimum: number
  /** Alícuota en centésimas de punto: 200 = 2 % */
  rate: number
  /** true: retiene por la escala de la RG 830 (honorarios, comisiones, profesiones) y `rate` es 0 */
  scale?: boolean
}

export const motorRegimenesGanancias = () => motorGet<RegimenGanancias[]>('/api/ret-regimes')

const numero = (n: number, decimales: number) => n.toLocaleString('es-AR', { minimumFractionDigits: decimales, maximumFractionDigits: 2 })

/** "78 · Enajenación de bienes muebles y bienes de cambio" */
export const nombreRegimen = (r: RegimenGanancias) => `${r.code} · ${r.name}`
/** "2 % sobre lo que supere $ 224.000,00 en el mes"; con escala o sin monto no sujeto cambia el texto */
export function reglaRegimen(r: RegimenGanancias): string {
  const cuanto = r.scale ? 'según la escala de la RG 830' : `el ${numero(r.rate / 100, 0)} %`
  return r.minimum > 0 ? `${cuanto} sobre lo que supere $ ${numero(r.minimum / 100, 2)} en el mes` : `${cuanto} sobre todo lo pagado en el mes`
}
