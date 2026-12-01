/**
 * Base de facturas apócrifas de ARCA (base e-Apoc).
 *
 * ARCA publica el listado completo sin clave ni captcha en
 * servicioscf.afip.gob.ar/Facturacion/facturasApocrifas/DownloadFile.aspx:
 * un ZIP con FacturasApocrifas.txt (visto el 1/12/2026, ~46.000 filas):
 *
 *   # AFIP - Facturas Apocrifas
 *   # Generado - 1/12/2026
 *   # Estructura del Archivo: CUIT, Fecha Condicion Apocrifo, Fecha Publicacion, Descripcion
 *   30703948983,08/11/2005,08/11/2005,,
 *
 * Se guarda entero en apoc_cuits para consultar por CUIT sin salir a la red.
 */
import zlib from 'zlib'
import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'

const APOC_URL = 'https://servicioscf.afip.gob.ar/Facturacion/facturasApocrifas/DownloadFile.aspx'
const DOWNLOAD_TIMEOUT_MS = 60000
/** El listado real tiene ~46.000 CUIT: menos que esto es una descarga rota y NO se pisa la base. */
const MINIMO_FILAS = 10000
const LOTE_INSERT = 5000

export interface FilaApoc {
  cuit: string
  fechaCondicion: Date | null
  fechaPublicacion: Date | null
}

/** "08/11/2005" → Date UTC; cualquier otra cosa → null. */
function fechaAr(s: string): Date | null {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s.trim())
  if (!m) return null
  const d = new Date(Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1])))
  return Number.isNaN(d.getTime()) ? null : d
}

/**
 * Parsea FacturasApocrifas.txt. Ignora comentarios (#) y filas sin un CUIT de
 * 11 dígitos. Un CUIT repetido queda una sola vez, con la condición más vieja.
 */
export function parsearApoc(txt: string): FilaApoc[] {
  const porCuit = new Map<string, FilaApoc>()
  for (const linea of txt.split(/\r?\n/)) {
    if (!linea || linea.startsWith('#')) continue
    const [cuitRaw, condicion = '', publicacion = ''] = linea.split(',')
    const cuit = (cuitRaw ?? '').trim()
    if (!/^\d{11}$/.test(cuit)) continue
    const fila: FilaApoc = { cuit, fechaCondicion: fechaAr(condicion), fechaPublicacion: fechaAr(publicacion) }
    const previa = porCuit.get(cuit)
    if (
      !previa ||
      (fila.fechaCondicion && (!previa.fechaCondicion || fila.fechaCondicion < previa.fechaCondicion))
    ) {
      porCuit.set(cuit, fila)
    }
  }
  return [...porCuit.values()]
}

/**
 * Extrae el primer archivo de un ZIP (método stored o deflate) leyendo el
 * directorio central. Alcanza para el ZIP de un solo archivo de ARCA y evita
 * sumar una dependencia.
 */
export function primerArchivoDeZip(zip: Buffer): Buffer {
  // End of central directory: firma 0x06054b50, buscada desde el final.
  let eocd = -1
  for (let i = zip.length - 22; i >= 0 && i >= zip.length - 22 - 65535; i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('ZIP inválido: no se encontró el directorio central')
  const central = zip.readUInt32LE(eocd + 16)
  if (zip.readUInt32LE(central) !== 0x02014b50) throw new Error('ZIP inválido: directorio central corrupto')
  const metodo = zip.readUInt16LE(central + 10)
  const tamComprimido = zip.readUInt32LE(central + 20)
  const local = zip.readUInt32LE(central + 42)
  if (zip.readUInt32LE(local) !== 0x04034b50) throw new Error('ZIP inválido: encabezado local corrupto')
  const inicio = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
  const datos = zip.subarray(inicio, inicio + tamComprimido)
  if (metodo === 0) return Buffer.from(datos)
  if (metodo === 8) return zlib.inflateRawSync(datos)
  throw new Error(`ZIP con método de compresión no soportado (${metodo})`)
}

async function descargarApoc(): Promise<FilaApoc[]> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS)
  try {
    const res = await fetch(APOC_URL, { signal: controller.signal, cache: 'no-store' })
    if (!res.ok) throw new Error(`ARCA respondió ${res.status} al bajar la base de apócrifas`)
    const zip = Buffer.from(await res.arrayBuffer())
    return parsearApoc(primerArchivoDeZip(zip).toString('latin1'))
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * Baja el listado completo y reemplaza apoc_cuits. Si la descarga viene rota
 * o con muy pocas filas, tira error y deja la base como estaba.
 */
export async function actualizarBaseApoc(): Promise<{ total: number }> {
  const filas = await descargarApoc()
  if (filas.length < MINIMO_FILAS) {
    throw new Error(`Base de apócrifas sospechosa: ${filas.length} filas (se esperan más de ${MINIMO_FILAS}); no se actualiza`)
  }
  const cargadoEl = new Date()
  await prisma.$transaction(
    async (tx) => {
      await tx.apocCuit.deleteMany({})
      for (let i = 0; i < filas.length; i += LOTE_INSERT) {
        await tx.apocCuit.createMany({
          data: filas.slice(i, i + LOTE_INSERT).map((f) => ({ ...f, cargadoEl })),
        })
      }
    },
    { timeout: 120000, maxWait: 15000 }
  )
  logger.info(`[APOC] Base de apócrifas actualizada: ${filas.length} CUIT`)
  return { total: filas.length }
}

let cargaInicial: Promise<unknown> | null = null

/** Si la base nunca se cargó (recién deployado, sin cron todavía), la carga una vez. */
async function asegurarBaseApoc(): Promise<void> {
  if ((await prisma.apocCuit.count()) > 0) return
  cargaInicial ??= actualizarBaseApoc().finally(() => {
    cargaInicial = null
  })
  await cargaInicial
}

export interface ResultadoApoc {
  /** true = el CUIT figura en la base de apócrifas */
  enBase: boolean
  fechaCondicion: string | null
  fechaPublicacion: string | null
  /** Cuándo se bajó el listado de ARCA por última vez */
  baseActualizada: string | null
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null)

export async function consultarApoc(cuitInput: string): Promise<ResultadoApoc> {
  const cuit = cuitInput.replace(/\D/g, '')
  await asegurarBaseApoc()
  const [fila, alguna] = await Promise.all([
    prisma.apocCuit.findUnique({ where: { cuit } }),
    prisma.apocCuit.findFirst({ select: { cargadoEl: true } }),
  ])
  return {
    enBase: !!fila,
    fechaCondicion: iso(fila?.fechaCondicion),
    fechaPublicacion: iso(fila?.fechaPublicacion),
    baseActualizada: alguna?.cargadoEl.toISOString() ?? null,
  }
}
