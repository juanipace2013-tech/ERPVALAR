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

// ── Sujetos retenidos (padrón de SICORE) ────────────────────────────────────

/**
 * Archivo para IMPORTAR SUJETOS RETENIDOS (punto 4.3.1.2 del instructivo):
 *   N° de documento 11 · Razón social 20 · Domicilio fiscal 20 · Localidad 20 ·
 *   Código de provincia 2 · Código postal 8 · Tipo de documento 2 (80 = CUIT)
 * SICORE controla los repetidos: se puede importar el mismo proveedor más de una vez.
 */
export interface SujetoSicore {
  cuit: string
  razonSocial: string
  domicilio?: string | null
  localidad?: string | null
  provincia?: string | null
  codigoPostal?: string | null
}

/** Códigos de provincia de SICORE */
const PROVINCIAS: Array<[RegExp, string]> = [
  [/CABA|CAPITAL FEDERAL|CIUDAD AUTONOMA|C\.?A\.?B\.?A/, '00'],
  [/BUENOS AIRES|BS\.? ?AS/, '01'],
  [/CATAMARCA/, '02'],
  [/CORDOBA/, '03'],
  [/CORRIENTES/, '04'],
  [/ENTRE RIOS/, '05'],
  [/JUJUY/, '06'],
  [/MENDOZA/, '07'],
  [/LA RIOJA/, '08'],
  [/SALTA/, '09'],
  [/SAN JUAN/, '10'],
  [/SAN LUIS/, '11'],
  [/SANTA FE/, '12'],
  [/SANTIAGO DEL ESTERO/, '13'],
  [/TUCUMAN/, '14'],
  [/CHACO/, '16'],
  [/CHUBUT/, '17'],
  [/FORMOSA/, '18'],
  [/MISIONES/, '19'],
  [/NEUQUEN/, '20'],
  [/LA PAMPA/, '21'],
  [/RIO NEGRO/, '22'],
  [/SANTA CRUZ/, '23'],
  [/TIERRA DEL FUEGO/, '24'],
]

/** Mayúsculas sin acentos ni símbolos fuera de ASCII (el archivo es texto plano) */
export function textoSicore(v: string | null | undefined): string {
  return String(v ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase()
}

/** Código de provincia de SICORE; null si no se reconoce */
export function provinciaSicore(v: string | null | undefined): string | null {
  const t = textoSicore(v)
  if (!t) return null
  return PROVINCIAS.find(([re]) => re.test(t))?.[1] ?? null
}

/** Datos que le faltan al sujeto para entrar completo al padrón (vacío = está bien) */
export function problemasSujetoSicore(s: SujetoSicore): string[] {
  const p: string[] = []
  if (String(s.cuit ?? '').replace(/\D/g, '').length !== 11) p.push('sin CUIT de 11 dígitos')
  if (!textoSicore(s.razonSocial)) p.push('sin razón social')
  if (!textoSicore(s.domicilio)) p.push('sin domicilio')
  if (!textoSicore(s.localidad)) p.push('sin localidad')
  if (provinciaSicore(s.provincia) === null) p.push('sin provincia reconocida')
  if (!textoSicore(s.codigoPostal)) p.push('sin código postal')
  return p
}

export function lineaSujetoSicore(s: SujetoSicore): string {
  const cuit = String(s.cuit ?? '').replace(/\D/g, '')
  if (cuit.length !== 11) throw new Error(`${s.razonSocial || 'Proveedor'}: sin CUIT de 11 dígitos`)
  return [cuit, izq(textoSicore(s.razonSocial), 20), izq(textoSicore(s.domicilio), 20), izq(textoSicore(s.localidad), 20), provinciaSicore(s.provincia) ?? '01', izq(textoSicore(s.codigoPostal), 8), '80'].join('')
}

/** Un registro por CUIT (sin repetir), por razón social, con CR+LF */
export function archivoSujetosSicore(ss: SujetoSicore[]): string {
  const vistos = new Set<string>()
  return [...ss]
    .sort((a, b) => textoSicore(a.razonSocial).localeCompare(textoSicore(b.razonSocial)))
    .filter((s) => {
      const c = String(s.cuit ?? '').replace(/\D/g, '')
      if (vistos.has(c)) return false
      vistos.add(c)
      return true
    })
    .map((s) => lineaSujetoSicore(s) + '\r\n')
    .join('')
}
