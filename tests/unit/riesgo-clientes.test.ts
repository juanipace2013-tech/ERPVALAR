import { describe, it, expect, vi } from 'vitest'
import zlib from 'zlib'

/**
 * Riesgo de clientes: parseo de la base de apócrifas de ARCA (formato real
 * visto el 1/12/2026) y reglas de aviso del monitor de cartera. Sin red ni DB.
 */

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock('@/lib/prisma', () => ({ prisma: {} }))
vi.mock('@/lib/email/microsoft-graph', () => ({ sendMail: vi.fn() }))

import { parsearApoc, primerArchivoDeZip } from '@/lib/riesgo/apoc'
import { detectarCambios, type FotoRiesgo } from '@/lib/riesgo/monitor'

const TXT =
  '# AFIP - Facturas Apocrifas\t\r\n' +
  '# Generado - 1/12/2026\t\r\n' +
  '# Estructura del Archivo: CUIT, Fecha Condicion Apocrifo, Fecha Publicacion, Descripcion \t\r\n' +
  '30703948983,08/11/2005,08/11/2005,,\t\r\n' +
  '20367234440,25/04/2022,01/12/2026,,\t\r\n' +
  '20367234440,01/01/2020,05/05/2020,,\t\r\n' +
  'basura,01/01/2020,,\r\n' +
  '\r\n'

/** ZIP mínimo de un archivo (deflate), como el de ARCA. */
function zipDe(nombre: string, contenido: Buffer, metodo: 0 | 8): Buffer {
  const datos = metodo === 8 ? zlib.deflateRawSync(contenido) : contenido
  const name = Buffer.from(nombre)
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(metodo, 8)
  local.writeUInt32LE(datos.length, 18)
  local.writeUInt32LE(contenido.length, 22)
  local.writeUInt16LE(name.length, 26)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(metodo, 10)
  central.writeUInt32LE(datos.length, 20)
  central.writeUInt32LE(contenido.length, 24)
  central.writeUInt16LE(name.length, 28)
  central.writeUInt32LE(0, 42)
  const centralOffset = local.length + name.length + datos.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(central.length + name.length, 12)
  eocd.writeUInt32LE(centralOffset, 16)
  return Buffer.concat([local, name, datos, central, name, eocd])
}

describe('base de apócrifas', () => {
  it('parsea el TXT de ARCA: saltea comentarios y basura, fechas dd/mm/aaaa', () => {
    const filas = parsearApoc(TXT)
    expect(filas).toHaveLength(2)
    expect(filas[0]).toEqual({
      cuit: '30703948983',
      fechaCondicion: new Date(Date.UTC(2005, 10, 8)),
      fechaPublicacion: new Date(Date.UTC(2005, 10, 8)),
    })
  })

  it('CUIT repetido: queda una fila, con la condición más vieja', () => {
    const fila = parsearApoc(TXT).find((f) => f.cuit === '20367234440')
    expect(fila?.fechaCondicion).toEqual(new Date(Date.UTC(2020, 0, 1)))
  })

  it('extrae el archivo del ZIP (deflate y stored)', () => {
    const contenido = Buffer.from(TXT, 'latin1')
    expect(primerArchivoDeZip(zipDe('FacturasApocrifas.txt', contenido, 8)).equals(contenido)).toBe(true)
    expect(primerArchivoDeZip(zipDe('FacturasApocrifas.txt', contenido, 0)).equals(contenido)).toBe(true)
  })

  it('un HTML de error en vez del ZIP tira error (no se pisa la base)', () => {
    expect(() => primerArchivoDeZip(Buffer.from('<html>Error</html>'.padEnd(200, ' ')))).toThrow(/ZIP inválido/)
  })
})

describe('monitor: detectarCambios', () => {
  const ok: FotoRiesgo = { situacionPeor: 1, chequesRechazados: 0, arcaActivo: true, apocrifo: false }

  it('sin cambios: no avisa', () => {
    expect(detectarCambios(ok, { ...ok })).toEqual([])
  })

  it('situación BCRA que empeora a 2 o más: avisa con el antes y el después', () => {
    expect(detectarCambios(ok, { ...ok, situacionPeor: 3 })).toEqual([
      'Situación BCRA pasó de 1 (normal) a 3 (con problemas)',
    ])
    // de sin deuda a normal no es empeorar
    expect(detectarCambios({ ...ok, situacionPeor: 0 }, ok)).toEqual([])
    // mejorar no avisa
    expect(detectarCambios({ ...ok, situacionPeor: 4 }, { ...ok, situacionPeor: 2 })).toEqual([])
  })

  it('cheques rechazados nuevos', () => {
    expect(detectarCambios({ ...ok, chequesRechazados: 1 }, { ...ok, chequesRechazados: 3 })).toEqual([
      '2 cheques rechazados nuevos (total 3)',
    ])
    expect(detectarCambios(ok, { ...ok, chequesRechazados: 1 })).toEqual(['1 cheque rechazado nuevo (total 1)'])
  })

  it('CUIT que pasa a inactivo y entrada a apócrifas', () => {
    expect(detectarCambios(ok, { ...ok, arcaActivo: false, apocrifo: true })).toEqual([
      'Entró a la base de facturas apócrifas de ARCA',
      'El CUIT pasó a inactivo en ARCA',
    ])
  })

  it('BCRA o ARCA sin respuesta (null): no se compara, no avisa', () => {
    expect(
      detectarCambios({ ...ok, situacionPeor: 1 }, { situacionPeor: null, chequesRechazados: null, arcaActivo: null, apocrifo: false })
    ).toEqual([])
    expect(detectarCambios({ ...ok, situacionPeor: null, chequesRechazados: null }, { ...ok, situacionPeor: 5, chequesRechazados: 4 })).toEqual([])
  })

  it('primera revisión: solo lo grave', () => {
    expect(detectarCambios(null, ok)).toEqual([])
    expect(detectarCambios(null, { ...ok, situacionPeor: 2, chequesRechazados: 2 })).toEqual([])
    expect(detectarCambios(null, { situacionPeor: 4, chequesRechazados: 0, arcaActivo: false, apocrifo: true })).toEqual([
      'Figura en la base de facturas apócrifas de ARCA',
      'Situación BCRA 4 (alto riesgo)',
      'CUIT inactivo en ARCA',
    ])
  })
})
