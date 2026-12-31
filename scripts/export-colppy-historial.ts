/**
 * Bajada de SÓLO LECTURA del historial completo de Colppy, para conservarlo
 * cuando la contabilidad pasa al sistema propio. No da de alta, modifica ni
 * borra nada: sólo operaciones listar_* de la API.
 *
 * Archivos (JSON) en --out, uno por año para poder retomar si se corta:
 *   diario-<año>.json    diario contable: todos los asientos (ventas, compras, cobros, pagos, manuales)
 *   ventas-<año>.json    facturas, notas de crédito y débito de venta (cabecera, con lo aplicado)
 *   compras-<año>.json   facturas y notas de compra (cabecera, con lo aplicado)
 *   clientes.json, proveedores.json   fichas completas
 *
 * Uso:
 *   npx tsx scripts/export-colppy-historial.ts --desde 2017 --hasta 2026 --out <carpeta>
 * Lo que ya está bajado no se vuelve a pedir (borrar el archivo para rehacer un año).
 */
import 'dotenv/config'
import { existsSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { callColppyAPI, colppyLogin, colppyLogout, getColppyConfig, md5Hash } from '../src/lib/colppy'

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const espera = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const desde = Number(arg('desde') || 2017)
  const hasta = Number(arg('hasta') || new Date().getFullYear())
  const out = arg('out')
  if (!out) throw new Error('Indicar --out <carpeta>')
  if (!(desde >= 2000 && hasta >= desde && hasta <= 2100)) throw new Error('Años inválidos')
  mkdirSync(out, { recursive: true })
  const config = getColppyConfig()
  let session = await colppyLogin()

  const call = async (provision: string, operacion: string, parameters: Record<string, unknown>) => {
    if (!/^listar_/.test(operacion)) throw new Error(`Operación no permitida (sólo lectura): ${operacion}`)
    let ultimo = ''
    for (let intento = 1; intento <= 4; intento++) {
      try {
        const r = await callColppyAPI<any>(
          {
            auth: { usuario: config.user, password: md5Hash(config.password) },
            service: { provision, operacion },
            parameters: { sesion: { usuario: session.usuario, claveSesion: session.claveSesion }, idEmpresa: session.idEmpresa, ...parameters },
          } as any,
          180000,
          { throwOnEstadoError: false },
        )
        if (r?.result?.estado === 0) return r.response
        ultimo = String(r?.result?.mensaje ?? 'error')
        if (/sesi[oó]n/i.test(ultimo)) session = await colppyLogin()
      } catch (e) {
        ultimo = (e as Error).message
      }
      await espera(3000 * intento)
    }
    throw new Error(`${provision}/${operacion}: ${ultimo}`)
  }

  const guardar = (nombre: string, datos: unknown[]) => {
    writeFileSync(join(out, nombre), JSON.stringify(datos))
    console.log(`  ${nombre}: ${datos.length}`)
  }
  const falta = (nombre: string) => !existsSync(join(out, nombre))

  const paginado = async (provision: string, operacion: string, extra: Record<string, unknown>, campo = 'data') => {
    const all: any[] = []
    for (let start = 0; ; start += 1000) {
      const r = await call(provision, operacion, { start, limit: 1000, ...extra })
      const data = r?.[campo] ?? []
      all.push(...data)
      if (data.length < 1000) return all
      await espera(300)
    }
  }

  try {
    if (falta('clientes.json')) guardar('clientes.json', await paginado('Cliente', 'listar_cliente', { order: [{ field: 'RazonSocial', dir: 'asc' }] }))
    if (falta('proveedores.json')) guardar('proveedores.json', await paginado('Proveedor', 'listar_proveedor', { order: [{ field: 'RazonSocial', dir: 'asc' }] }))

    for (let y = desde; y <= hasta; y++) {
      console.log(`Año ${y}`)
      const rango = [{ field: 'fechaFactura', op: '>=', value: `${y}-01-01` }, { field: 'fechaFactura', op: '<=', value: `${y}-12-31` }]
      if (falta(`ventas-${y}.json`)) {
        guardar(`ventas-${y}.json`, await paginado('FacturaVenta', 'listar_facturasventa', { filter: rango, order: { field: ['idFactura'], order: 'asc' } }))
      }
      if (falta(`compras-${y}.json`)) {
        guardar(`compras-${y}.json`, await paginado('FacturaCompra', 'listar_facturasCompra', { filter: rango, order: { field: ['idFactura'], order: 'asc' } }))
      }
      if (falta(`diario-${y}.json`)) {
        // Por mes: el diario de un año entero es muy grande para pedirlo de una
        const diario: any[] = []
        for (let m = 1; m <= 12; m++) {
          const mm = String(m).padStart(2, '0')
          const fin = new Date(Date.UTC(y, m, 0)).getUTCDate()
          diario.push(...(await paginado('Contabilidad', 'listar_movimientosdiario', { fromDate: `${y}-${mm}-01`, toDate: `${y}-${mm}-${fin}` }, 'movimientos')))
        }
        guardar(`diario-${y}.json`, diario)
      }
    }
    console.log('Listo. Sólo lectura: no se modificó nada en Colppy.')
  } finally {
    await colppyLogout(session).catch(() => {})
  }
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1) })
