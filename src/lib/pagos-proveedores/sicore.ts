/**
 * Archivo de texto para IMPORTAR en SICORE las retenciones de Ganancias
 * practicadas en las órdenes de pago (formato estándar del aplicativo, ancho
 * fijo). Diseño tomado del instructivo de AFIP "SI.CO.RE. – Instructivo de
 * Ayuda" (punto 4.3.1.1, Importar / Exportar retenciones):
 *
 *   campo                               largo  formato
 *   Código de comprobante                  2   06 = Orden de Pago
 *   Fecha de emisión del comprobante      10   dd/mm/aaaa
 *   Número del comprobante                16   sin guiones, a la izquierda
 *   Importe del comprobante               16   con coma decimal, a la derecha
 *   Código de impuesto                     4   0217 = Ganancias (3 en versiones viejas: 217)
 *   Código de régimen                      3   078, 030, 031...
 *   Código de operación                    1   1 = Retención
 *   Base de cálculo                       14
 *   Fecha de emisión de la retención      10
 *   Código de condición                    2   01 = Inscripto
 *   Retención a sujetos suspendidos        1   0 = Ninguno
 *   Importe de la retención               14
 *   Porcentaje de exclusión                6
 *   Fecha de emisión del boletín          10   en blanco
 *   Tipo de documento del retenido         2   80 = CUIT
 *   Número de documento del retenido      20   sin guiones, a la izquierda
 *   Número de certificado original        14   ceros (solo notas de crédito)
 *
 * El número de certificado lo asigna SICORE al cargar la operación.
 * Funciones puras.
 */

export interface RetencionSicore {
  /** YYYY-MM-DD: fecha de la orden de pago (es también la de la retención) */
  fecha: string
  /** 0001-00005610 */
  numeroOp: string
  /** Total de las facturas pagadas en la orden (lo pagado más lo retenido) */
  importeComprobante: number
  /** Régimen RG 830: "78", "30"... */
  regimen: string
  /** Base de este pago (neto sin IVA) */
  base: number
  retencion: number
  cuit: string
}

export interface OpcionesSicore {
  /** Largo del código de impuesto: 4 ("0217", versiones actuales) o 3 ("217") */
  anchoImpuesto?: 3 | 4
}

const izq = (s: string, n: number) => s.slice(0, n).padEnd(n, ' ')
const der = (s: string, n: number) => s.slice(-n).padStart(n, ' ')
const importe = (v: number, n: number) => der((Math.round(v * 100) / 100).toFixed(2).replace('.', ','), n)

function fechaSicore(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso)
  if (!m) throw new Error(`Fecha inválida para SICORE: ${iso}`)
  return `${m[3]}/${m[2]}/${m[1]}`
}

/** Motivos por los que una retención no puede ir al archivo (vacío = está bien) */
export function problemasSicore(r: RetencionSicore): string[] {
  const p: string[] = []
  if (!/^\d{4}-\d{2}-\d{2}/.test(r.fecha)) p.push('sin fecha')
  if (!String(r.numeroOp ?? '').replace(/\D/g, '')) p.push('sin número de orden de pago')
  if (String(r.cuit ?? '').replace(/\D/g, '').length !== 11) p.push('el proveedor no tiene un CUIT de 11 dígitos')
  if (!/^\d{1,3}$/.test(String(r.regimen ?? '').trim())) p.push('sin régimen de Ganancias')
  if (!(r.retencion > 0)) p.push('sin importe retenido')
  if (!(r.base > 0)) p.push('sin base de cálculo')
  return p
}

export function lineaSicore(r: RetencionSicore, o: OpcionesSicore = {}): string {
  const errores = problemasSicore(r)
  if (errores.length) throw new Error(`OP ${r.numeroOp || '(sin número)'}: ${errores.join(', ')}`)
  const ancho = o.anchoImpuesto ?? 4
  const fecha = fechaSicore(r.fecha)
  return [
    '06',
    fecha,
    izq(r.numeroOp.replace(/\D/g, ''), 16),
    importe(r.importeComprobante, 16),
    '217'.padStart(ancho, '0'),
    r.regimen.trim().padStart(3, '0'),
    '1',
    importe(r.base, 14),
    fecha,
    '01',
    '0',
    importe(r.retencion, 14),
    importe(0, 6),
    ' '.repeat(10),
    '80',
    izq(r.cuit.replace(/\D/g, ''), 20),
    '0'.repeat(14),
  ].join('')
}

/** Largo de cada registro: 145 con código de impuesto de 4, 144 con 3 */
export const largoRegistroSicore = (o: OpcionesSicore = {}) => 141 + (o.anchoImpuesto ?? 4)

/** Archivo completo: un registro por retención, por fecha y número, con CR+LF */
export function archivoSicore(rs: RetencionSicore[], o: OpcionesSicore = {}): string {
  return [...rs]
    .sort((a, b) => a.fecha.localeCompare(b.fecha) || a.numeroOp.localeCompare(b.numeroOp))
    .map((r) => lineaSicore(r, o) + '\r\n')
    .join('')
}

/** Rango de fechas de una quincena o del mes: periodo AAAA-MM, tramo 1 (1 al 15), 2 (16 a fin) o mes */
export function rangoSicore(periodo: string, tramo: '1' | '2' | 'mes'): { desde: string; hasta: string } {
  const m = /^(\d{4})-(\d{2})$/.exec(periodo)
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) throw new Error('Período inválido (AAAA-MM)')
  const fin = new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).getUTCDate()
  return { desde: `${periodo}-${tramo === '2' ? '16' : '01'}`, hasta: `${periodo}-${tramo === '1' ? '15' : String(fin).padStart(2, '0')}` }
}
