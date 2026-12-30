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
}

export const motorRegimenesGanancias = () => motorGet<RegimenGanancias[]>('/api/ret-regimes')

const numero = (n: number, decimales: number) => n.toLocaleString('es-AR', { minimumFractionDigits: decimales, maximumFractionDigits: 2 })

/** "78 · Enajenación de bienes muebles y bienes de cambio" */
export const nombreRegimen = (r: RegimenGanancias) => `${r.code} · ${r.name}`
/** "2 % sobre lo que supere $ 224.000,00 en el mes" */
export const reglaRegimen = (r: RegimenGanancias) => `${numero(r.rate / 100, 0)} % sobre lo que supere $ ${numero(r.minimum / 100, 2)} en el mes`
