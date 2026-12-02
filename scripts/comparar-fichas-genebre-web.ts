/**
 * Compara las fichas técnicas GENEBRE que tenemos (carpeta de SharePoint) contra
 * la versión publicada en genebre.es y baja las de la web a una carpeta aparte.
 *
 * La web publica una ficha por artículo en
 *   https://pim.genebre.es/genebre/documents/fichas_tecnicas/<código>.pdf
 * y cada ficha trae "FECHA DE REVISIÓN: dd/mm/aaaa  NUMERO DE REVISIÓN: n".
 *
 * No toca la carpeta de origen ni la base: solo descarga y deja un CSV con el
 * resultado por código (NUEVA / IGUAL / WEB_MAS_VIEJA / SIN_WEB / SIN_DATO).
 * Con la carpeta de salida después se corre cargar-fichas-tecnicas.ts --overwrite.
 *
 * Uso:
 *   npx tsx scripts/comparar-fichas-genebre-web.ts <carpeta-fichas-actuales> <carpeta-salida>
 */
import { mkdir, readdir, readFile, stat, writeFile } from 'fs/promises'
import path from 'path'
import { extractText, getDocumentProxy } from 'unpdf'

const BASE = 'https://pim.genebre.es/genebre/documents/fichas_tecnicas'
const CODE_REGEX = /^(\d{3,5}[A-Z]?)(?=[\s.\-_]|$)/i
const CONCURRENCY = 4

interface Rev {
  fecha: string | null // aaaa-mm-dd
  numero: number | null
}

async function leerRevision(buf: Buffer): Promise<Rev> {
  try {
    const pdf = await getDocumentProxy(new Uint8Array(buf))
    const { text } = await extractText(pdf, { mergePages: true })
    const f = text.match(/FECHA\s+DE\s+REVISI[ÓO]N\s*:?\s*(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/i)
    const n = text.match(/N[UÚ]MERO\s+DE\s+REVISI[ÓO]N\s*:?\s*(\d+)/i)
    const anio = f ? (f[3].length === 2 ? `20${f[3]}` : f[3]) : null
    return {
      fecha: f ? `${anio}-${f[2].padStart(2, '0')}-${f[1].padStart(2, '0')}` : null,
      numero: n ? Number(n[1]) : null,
    }
  } catch {
    return { fecha: null, numero: null }
  }
}

function estado(local: Rev, web: Rev): string {
  if (local.fecha && web.fecha) {
    if (web.fecha > local.fecha) return 'NUEVA'
    if (web.fecha < local.fecha) return 'WEB_MAS_VIEJA'
    if (local.numero != null && web.numero != null && web.numero !== local.numero) {
      return web.numero > local.numero ? 'NUEVA' : 'WEB_MAS_VIEJA'
    }
    return 'IGUAL'
  }
  if (local.numero != null && web.numero != null) {
    if (web.numero > local.numero) return 'NUEVA'
    if (web.numero < local.numero) return 'WEB_MAS_VIEJA'
    return 'IGUAL'
  }
  return 'SIN_DATO'
}

async function main() {
  const [origen, salida] = process.argv.slice(2)
  if (!origen || !salida) throw new Error('Uso: comparar-fichas-genebre-web.ts <carpeta-actual> <carpeta-salida>')
  await mkdir(salida, { recursive: true })

  // Solo la raíz de la carpeta: ahí están las fichas por código (las subcarpetas son manuales, catálogos, otras marcas)
  const porCodigo = new Map<string, { nombre: string; size: number }[]>()
  for (const e of await readdir(origen, { withFileTypes: true })) {
    if (!e.isFile() || path.extname(e.name).toLowerCase() !== '.pdf') continue
    const m = e.name.match(CODE_REGEX)
    if (!m) continue
    const info = await stat(path.join(origen, e.name))
    const code = m[1].toUpperCase()
    porCodigo.set(code, [...(porCodigo.get(code) || []), { nombre: e.name, size: info.size }])
  }
  const codigos = Array.from(porCodigo.keys()).sort()
  console.log(`${codigos.length} códigos en ${origen}`)

  const filas: string[] = ['codigo;estado;archivo_local;fecha_local;rev_local;fecha_web;rev_web;kb_web']
  const cuenta: Record<string, number> = {}

  let idx = 0
  async function worker() {
    while (idx < codigos.length) {
      const code = codigos[idx++]
      // Misma preferencia que el cargador: sin "manual", con " - ", el más grande
      const archivos = porCodigo.get(code)!
      const local = [...archivos].sort((a, b) => {
        const s = (f: { nombre: string; size: number }) =>
          (f.nombre.toLowerCase().includes('manual') ? 0 : 100) + (f.nombre.includes(' - ') ? 10 : 0) + f.size / 1e9
        return s(b) - s(a)
      })[0]
      const revLocal = await leerRevision(await readFile(path.join(origen, local.nombre)))

      let est = 'SIN_WEB'
      let revWeb: Rev = { fecha: null, numero: null }
      let kb = ''
      try {
        const res = await fetch(`${BASE}/${code}.pdf`)
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer())
          if (buf.subarray(0, 5).toString('latin1') === '%PDF-') {
            revWeb = await leerRevision(buf)
            est = estado(revLocal, revWeb)
            kb = String(Math.round(buf.length / 1024))
            await writeFile(path.join(salida, local.nombre), buf)
          }
        }
      } catch (e) {
        est = 'ERROR_RED'
      }
      cuenta[est] = (cuenta[est] || 0) + 1
      filas.push([code, est, local.nombre, revLocal.fecha ?? '', revLocal.numero ?? '', revWeb.fecha ?? '', revWeb.numero ?? '', kb].join(';'))
      console.log(`${code}  ${est}  local ${revLocal.fecha ?? '?'} r${revLocal.numero ?? '?'}  web ${revWeb.fecha ?? '?'} r${revWeb.numero ?? '?'}`)
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker))

  filas.splice(1, filas.length - 1, ...filas.slice(1).sort())
  await writeFile(path.join(salida, '_comparacion.csv'), '﻿' + filas.join('\r\n'), 'utf8')
  console.log('\nResumen:', cuenta)
}

main().catch((e) => {
  console.error('ERROR:', e.message)
  process.exit(1)
})
