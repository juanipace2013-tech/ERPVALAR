/**
 * Parser del HTML público de COMPR.AR (comprar.gob.ar). Funciones puras: no
 * hacen red, se testean con HTML de ejemplo (tests/comprar-parser.test.ts).
 *
 * El portal es ASP.NET WebForms: todo se navega con postbacks que llevan el
 * __VIEWSTATE de la página anterior, por eso además de los datos se extraen
 * los campos del formulario y los "targets" de cada link.
 */

export interface ComprarProcesoListado {
  numero: string // "40/21-0174-LPU26"
  expediente: string | null
  titulo: string
  tipo: string | null // "Licitación Pública", "Contratación Directa", ...
  apertura: Date | null
  estado: string | null
  uoc: string | null // "40/021 - UOC RYD"
  organismo: string | null // "Estado Mayor General de La Fuerza Aérea"
  /** __EVENTTARGET del link al detalle (válido solo con el viewstate de ESA página). */
  postbackTarget: string
}

export interface ComprarRenglon {
  nro: number
  objetoGasto: string | null
  codigo: string | null
  descripcion: string
  cantidad: number | null
  unidad: string | null
}

const ENTIDADES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  aacute: 'á',
  eacute: 'é',
  iacute: 'í',
  oacute: 'ó',
  uacute: 'ú',
  ntilde: 'ñ',
  Aacute: 'Á',
  Eacute: 'É',
  Iacute: 'Í',
  Oacute: 'Ó',
  Uacute: 'Ú',
  Ntilde: 'Ñ',
  uuml: 'ü',
  Uuml: 'Ü',
  deg: '°',
  ordm: 'º',
  ordf: 'ª',
}

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : m
    }
    return ENTIDADES[e] ?? m
  })
}

/** Texto plano de un fragmento HTML, con espacios colapsados. */
export function textoDe(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\b${name}="([^"]*)"`, 'i').exec(tag)
  return m ? decodeEntities(m[1]) : null
}

/**
 * Campos que hay que reenviar en un postback: inputs hidden/text y el valor
 * seleccionado de cada <select> (o `-2` = "Seleccionar" si no hay ninguno).
 */
export function parseFormFields(html: string): Record<string, string> {
  const fields: Record<string, string> = {}
  for (const m of html.matchAll(/<input\b[^>]*>/gi)) {
    const tag = m[0]
    const name = attr(tag, 'name')
    if (!name) continue
    const type = (attr(tag, 'type') || 'text').toLowerCase()
    if (type !== 'hidden' && type !== 'text') continue
    fields[name] = attr(tag, 'value') ?? ''
  }
  for (const m of html.matchAll(/<select\b[^>]*\bname="([^"]*)"[^>]*>([\s\S]*?)<\/select>/gi)) {
    const sel = /<option\b[^>]*\bselected\b[^>]*>/i.exec(m[2])
    const first = /<option\b[^>]*>/i.exec(m[2])
    fields[decodeEntities(m[1])] = (sel && attr(sel[0], 'value')) ?? (first && attr(first[0], 'value')) ?? '-2'
  }
  return fields
}

/** "18/12/2026 08:00 Hrs." → Date en hora argentina (UTC-3, sin horario de verano). */
export function parseFechaAr(s: string | null | undefined): Date | null {
  if (!s) return null
  const m = /(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}):(\d{2}))?/.exec(s)
  if (!m) return null
  const d = new Date(`${m[3]}-${m[2]}-${m[1]}T${m[4] ?? '00'}:${m[5] ?? '00'}:00-03:00`)
  return Number.isNaN(d.getTime()) ? null : d
}

/** "112,00 UNIDAD" / "1.250,50 METRO" → { cantidad, unidad } */
export function parseCantidad(s: string): { cantidad: number | null; unidad: string | null } {
  const m = /^\s*([\d.]+(?:,\d+)?)\s*(.*)$/.exec(s)
  if (!m) return { cantidad: null, unidad: s.trim() || null }
  const n = Number(m[1].replace(/\./g, '').replace(',', '.'))
  return { cantidad: Number.isFinite(n) ? n : null, unidad: m[2].trim() || null }
}

function celdas(rowHtml: string): string[] {
  return [...rowHtml.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1])
}

const RE_POSTBACK = /__doPostBack\((?:&#39;|')([^'&]+)(?:&#39;|')\s*,\s*(?:&#39;|')([^'&]*)(?:&#39;|')\)/

/** Filas de la grilla de resultados del buscador avanzado. */
export function parseListado(html: string): ComprarProcesoListado[] {
  const out: ComprarProcesoListado[] = []
  for (const row of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    if (!row[1].includes('lnkNumeroProceso')) continue
    const tds = celdas(row[1])
    if (tds.length < 8) continue
    const pb = RE_POSTBACK.exec(tds[0])
    const numero = textoDe(tds[0])
    if (!pb || !numero) continue
    const organismo = textoDe(tds[7]).replace(/^\d+\s*-\s*/, '')
    out.push({
      numero,
      expediente: textoDe(tds[1]).replace(/\s+/g, ' ') || null,
      titulo: textoDe(tds[2]) || numero,
      tipo: textoDe(tds[3]) || null,
      apertura: parseFechaAr(textoDe(tds[4])),
      estado: textoDe(tds[5]) || null,
      uoc: textoDe(tds[6]) || null,
      organismo: organismo || null,
      postbackTarget: pb[1],
    })
  }
  return out
}

/**
 * Paginado de la grilla: devuelve el target del GridView y los números de
 * página linkeados desde la página actual (la actual no viene como link).
 */
export function parsePaginas(html: string): { target: string; paginas: number[] } | null {
  const paginas = new Set<number>()
  let target: string | null = null
  const re = /__doPostBack\((?:&#39;|')([^'&]*GridListaPliegos)(?:&#39;|')\s*,\s*(?:&#39;|')Page\$(\d+)(?:&#39;|')\)/g
  for (const m of html.matchAll(re)) {
    target = m[1]
    paginas.add(Number(m[2]))
  }
  return target ? { target, paginas: [...paginas].sort((a, b) => a - b) } : null
}

/** Renglones ("Detalle de productos o servicios") de la vista pública del pliego. */
export function parseRenglones(html: string): ComprarRenglon[] {
  const out: ComprarRenglon[] = []
  for (const row of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    if (!row[1].includes('lblDescripcion')) continue
    const tds = celdas(row[1])
    if (tds.length < 5) continue
    const nro = Number(textoDe(tds[0]))
    if (!Number.isInteger(nro)) continue
    // Las descripciones largas vienen cortadas con un "Ver más" cuyo title
    // trae el texto completo.
    const verMas = /<span\b[^>]*lblVerMasDescripcion[^>]*>/i.exec(tds[3])
    const completa = verMas ? attr(verMas[0], 'title') : null
    const corta = /<span\b[^>]*lblDescripcion[^>]*>([\s\S]*?)<\/span>/i.exec(tds[3])
    const descripcion = (completa && completa.trim()) || textoDe(corta ? corta[1] : tds[3])
    if (!descripcion) continue
    out.push({
      nro,
      objetoGasto: textoDe(tds[1]) || null,
      codigo: textoDe(tds[2]) || null,
      descripcion: descripcion.replace(/\s+/g, ' ').trim(),
      ...parseCantidad(textoDe(tds[4])),
    })
  }
  return out
}
