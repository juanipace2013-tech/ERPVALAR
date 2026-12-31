/**
 * Carga en el ERP el historial de cuentas corrientes de Colppy (tabla
 * colppy_historial_movimientos) a partir de lo bajado con
 * scripts/export-colppy-historial.ts.
 *
 *   npx tsx scripts/historial-colppy-importar.ts --dir <carpeta>            (ensayo: arma, controla y no escribe)
 *   npx tsx scripts/historial-colppy-importar.ts --dir <carpeta> --apply    (reemplaza todo el historial cargado)
 *
 * Control: el saldo de cada cliente y proveedor reconstruido del diario se
 * compara con el campo Saldo de su ficha en Colppy.
 */
import 'dotenv/config'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { armarHistorial, type ComprobanteColppy, type FilaHistorial, type LadoHistorial, type MovimientoDiario, type TerceroColppy } from '../src/lib/historial-colppy/armar'

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

async function main() {
  const dir = arg('dir')
  if (!dir) throw new Error('Indicar --dir <carpeta con lo bajado de Colppy>')
  const leer = <T,>(nombre: string): T[] => (existsSync(join(dir, nombre)) ? (JSON.parse(readFileSync(join(dir, nombre), 'utf8')) as T[]) : [])
  const diario: MovimientoDiario[] = []
  const ventas: ComprobanteColppy[] = []
  const compras: ComprobanteColppy[] = []
  for (let y = 2010; y <= 2100; y++) {
    diario.push(...leer<MovimientoDiario>(`diario-${y}.json`))
    ventas.push(...leer<ComprobanteColppy>(`ventas-${y}.json`))
    compras.push(...leer<ComprobanteColppy>(`compras-${y}.json`))
  }
  if (!diario.length) throw new Error(`No hay archivos diario-<año>.json en ${dir}`)
  const clientesRaw = leer<Record<string, string>>('clientes.json')
  const proveedoresRaw = leer<Record<string, string>>('proveedores.json')
  const ficha = (r: Record<string, string>, idKey: string): TerceroColppy => ({ id: String(r[idKey]), razonSocial: r.RazonSocial || r.NombreFantasia || '', cuit: r.CUIT || '' })

  const todas: FilaHistorial[] = []
  const lados: Array<[LadoHistorial, ComprobanteColppy[], Record<string, string>[], string]> = [
    ['CLIENTE', ventas, clientesRaw, 'idCliente'],
    ['PROVEEDOR', compras, proveedoresRaw, 'idProveedor'],
  ]
  for (const [lado, docs, raw, idKey] of lados) {
    const r = armarHistorial(lado, diario, docs, raw.map((x) => ficha(x, idKey)))
    let coincide = 0
    const difieren: string[] = []
    for (const x of raw) {
      const mio = r.saldos.get(String(x[idKey])) ?? 0
      const colppy = Number(x.Saldo) || 0
      if (Math.abs(mio - colppy) < 1) coincide++
      else difieren.push(`${x.RazonSocial}: Colppy ${colppy.toFixed(2)} / historial ${mio.toFixed(2)}`)
    }
    console.log(`${lado}: ${r.filas.length} movimientos, ${r.saldos.size} terceros con movimientos, ${r.sinTercero} renglones sin tercero`)
    console.log(`  saldo igual al de Colppy en ${coincide} de ${raw.length}${difieren.length ? ` · difieren: ${difieren.slice(0, 10).join(' | ')}` : ''}`)
    todas.push(...r.filas)
  }
  console.log(`Total: ${todas.length} movimientos, del ${todas.reduce((m, f) => (f.fecha < m ? f.fecha : m), '9999')} al ${todas.reduce((m, f) => (f.fecha > m ? f.fecha : m), '0000')}`)

  if (!process.argv.includes('--apply')) {
    console.log('Ensayo: no se escribió nada. Con --apply se reemplaza el historial cargado.')
    return
  }
  const { PrismaClient } = await import('@prisma/client')
  const prisma = new PrismaClient()
  try {
    await prisma.colppyHistorialMovimiento.deleteMany({})
    for (let i = 0; i < todas.length; i += 2000) {
      await prisma.colppyHistorialMovimiento.createMany({
        data: todas.slice(i, i + 2000).map((f) => ({ ...f, fecha: new Date(`${f.fecha}T00:00:00.000Z`) })),
      })
    }
    console.log(`Cargados ${await prisma.colppyHistorialMovimiento.count()} movimientos.`)
  } finally {
    await prisma.$disconnect()
  }
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1) })
