import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * Interruptor MOTOR_CONTABLE en todo lo que se LEE de Colppy: ficha del
 * cliente (adeudadas y cuenta corriente), extracto del proveedor, cron de
 * saldos, stock (inventario y post-facturación) y sync de facturas.
 *
 * Apagado (default) se FIJA el comportamiento de siempre: se llama a Colppy y
 * nunca al motor. Prendido: se llama al motor y nunca a Colppy.
 * La red es un fetch falso que separa los pedidos a Colppy de los del motor.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- filas falsas de Prisma, sin tipar a propósito
type Fila = Record<string, any>

const db = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type F = Record<string, any>
  const estado = { clientes: [] as F[], proveedores: [] as F[], productos: [] as F[], facturas: [] as F[] }
  const actualizar = (lista: () => F[]) =>
    vi.fn(async ({ where, data }: F) => {
      const fila = lista().find((x) => x.id === where.id)
      if (fila) Object.assign(fila, data)
      return fila
    })
  const prisma: F = {
    customer: {
      findMany: vi.fn(async () => estado.clientes),
      findFirst: vi.fn(async ({ where }: F) => {
        const ids = (where.OR ?? []).flatMap((w: F) => [w.id, w.colppyId]).filter(Boolean)
        return estado.clientes.find((c) => ids.includes(c.id) || ids.includes(c.colppyId)) ?? null
      }),
      update: actualizar(() => estado.clientes),
    },
    supplier: {
      findMany: vi.fn(async () => estado.proveedores),
      findUnique: vi.fn(async ({ where }: F) => estado.proveedores.find((s) => s.id === where.id) ?? null),
      update: actualizar(() => estado.proveedores),
    },
    product: {
      findMany: vi.fn(async ({ where }: F = {}) => (where?.sku?.in ? estado.productos.filter((p) => where.sku.in.includes(p.sku)) : estado.productos)),
      update: actualizar(() => estado.productos),
    },
    invoice: {
      findMany: vi.fn(async () => estado.facturas),
      update: actualizar(() => estado.facturas),
    },
  }
  prisma.$transaction = vi.fn(async (fn: (tx: F) => Promise<unknown>) => fn(prisma))
  return { estado, prisma }
})

vi.mock('@/lib/prisma', () => ({ prisma: db.prisma }))
vi.mock('@/auth', () => ({ auth: vi.fn(async () => ({ user: { id: 'u1', email: 'admin@test', role: 'ADMIN' } })) }))
vi.mock('@/lib/cron-run', () => ({
  runCronJob: async (_job: string, fn: () => Promise<unknown>) => ({ skipped: false, result: await fn(), durationMs: 1 }),
  getCronStatus: async () => ({ last: null, running: null }),
  cronSkippedResponse: () => ({}),
}))

// ── Red falsa ───────────────────────────────────────────────────────────────

const red = { colppy: [] as string[], motor: [] as string[] }
let colppyData: Record<string, unknown[]> = {}
let motorRutas: Record<string, unknown> = {}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function redFalsa(input: unknown, init?: { body?: string }) {
  const url = String(input)
  if (url.startsWith('http://127.0.0.1:4317')) {
    const ruta = decodeURIComponent(url.slice('http://127.0.0.1:4317'.length))
    red.motor.push(ruta)
    const clave = Object.keys(motorRutas).find((k) => ruta === k || ruta.startsWith(k))
    return Promise.resolve(clave ? json(motorRutas[clave]) : json({ error: 'Tercero inexistente' }, 400))
  }
  const pedido = JSON.parse(init?.body ?? '{}')
  const operacion = String(pedido?.service?.operacion ?? url)
  red.colppy.push(operacion)
  if (operacion === 'iniciar_sesion') return Promise.resolve(json({ result: { estado: 0 }, response: { success: true, data: { claveSesion: 'sesion-falsa' } } }))
  const data = colppyData[operacion] ?? []
  return Promise.resolve(json({ result: { estado: 0 }, response: { success: true, data, total: String(data.length) } }))
}

const CUIT = '30710565038'
const PARTY = `C-${CUIT}`

function pedir(url: string) {
  return new NextRequest(`http://localhost${url}`)
}

beforeEach(() => {
  red.colppy = []
  red.motor = []
  colppyData = {}
  motorRutas = {}
  db.estado.clientes = [{ id: 'cus1', colppyId: '555', cuit: '30-71056503-8', balance: 10 }]
  db.estado.proveedores = [{ id: 'sup1', colppyId: '900', name: 'PROVEEDOR', legalName: null, taxId: '30-62653569-7', balance: 5 }]
  db.estado.productos = []
  db.estado.facturas = []
  delete process.env.MOTOR_CONTABLE
  delete process.env.MOTOR_FECHA_CORTE
  process.env.MOTOR_SERVICE_KEY = 'clave-de-servicio-de-tests'
  process.env.CRON_SECRET = 'secreto-cron'
  vi.stubGlobal('fetch', vi.fn(redFalsa))
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  delete process.env.MOTOR_CONTABLE
})

/** Las cuentas corrientes se prueban parados después del corte del 31/12/2026 */
const despuesDelCorte = () => vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-20T15:00:00Z') })

// ── Ficha del cliente ───────────────────────────────────────────────────────

describe('GET /api/colppy/facturas', () => {
  it('apagado (default): lee listar_facturasventa de Colppy y no toca el motor', async () => {
    colppyData.listar_facturasventa = [
      { idFactura: '1', nroFactura: '0003-00013881', idTipoFactura: '0', idTipoComprobante: '4', fechaFactura: '2026-11-10', fechaPago: '2026-12-10', totalFactura: '1000', totalaplicado: '400', idEstadoFactura: '3', idMoneda: '1' },
    ]
    const { GET } = await import('@/app/api/colppy/facturas/route')
    const r = await GET(pedir('/api/colppy/facturas?idCliente=555'))
    const d = await r.json()
    expect(r.status).toBe(200)
    expect(d.facturas).toHaveLength(1)
    expect(d.facturas[0]).toMatchObject({ idFactura: '1', numero: '0003-00013881', tipoLabel: 'FAV A', total: 1000, cobrado: 400, saldo: 600, estado: 'Pendiente' })
    expect(d.origen).toBeUndefined()
    expect(red.colppy).toContain('listar_facturasventa')
    expect(red.motor).toEqual([])
  })

  it('prendido: lo pendiente sale del motor por CUIT, con la misma forma, sin llamar a Colppy', async () => {
    process.env.MOTOR_CONTABLE = '1'
    motorRutas[`/api/pending?party=${PARTY}`] = {
      party: PARTY,
      kind: 'CUSTOMER',
      documents: [{ id: 'ERP-A0007-00000001', reference: 'A0007-00000001', kind: 'invoice', date: '2027-01-04', due: '2027-02-03', currency: 'ARS', rate: '1', total: 36300000, originalTotal: 36300000, pending: 36300000, originalPending: 36300000 }],
      credits: [],
      balance: 36300000,
    }
    const { GET } = await import('@/app/api/colppy/facturas/route')
    // La pantalla vieja solo manda el id de Colppy: el servidor encuentra el CUIT en la ficha del ERP
    const r = await GET(pedir('/api/colppy/facturas?idCliente=555'))
    const d = await r.json()
    expect(r.status).toBe(200)
    expect(d.origen).toBe('motor')
    expect(d.facturas[0]).toMatchObject({ idFactura: 'ERP-A0007-00000001', numero: 'A0007-00000001', total: 363000, saldo: 363000 })
    expect(red.motor).toEqual([`/api/pending?party=${PARTY}`])
    expect(red.colppy).toEqual([])
  })

  it('prendido: un cliente que el motor no conoce no debe nada (no es un error)', async () => {
    process.env.MOTOR_CONTABLE = '1'
    const { GET } = await import('@/app/api/colppy/facturas/route')
    const r = await GET(pedir('/api/colppy/facturas?idCliente=&customerId=cus1'))
    expect(r.status).toBe(200)
    expect((await r.json()).facturas).toEqual([])
    expect(red.colppy).toEqual([])
  })
})

describe('GET /api/colppy/cuenta-corriente', () => {
  it('apagado (default): arma los movimientos con las facturas de Colppy', async () => {
    colppyData.listar_facturasventa = [
      { idFactura: '1', nroFactura: '0003-00013881', idTipoFactura: '0', idTipoComprobante: '4', fechaFactura: '2026-11-10', totalFactura: '1000', totalaplicado: '400', record_update_ts: '2026-11-20 10:00:00' },
    ]
    const { GET } = await import('@/app/api/colppy/cuenta-corriente/route')
    const d = await (await GET(pedir('/api/colppy/cuenta-corriente?idCliente=556'))).json()
    expect(d.saldo).toBe(600)
    expect(d.movimientos).toHaveLength(2)
    expect(d.movimientos[0]).toMatchObject({ tipo: 'REC', haber: 400, saldo: 600 })
    expect(d.movimientos[1]).toMatchObject({ tipo: 'FAV A', debe: 1000, saldo: 1000 })
    expect(red.motor).toEqual([])
  })

  it('prendido: saldo al 31/12/2026 y lo posterior, del motor; la NC resta y no se llama a Colppy', async () => {
    despuesDelCorte()
    process.env.MOTOR_CONTABLE = '1'
    const party = { id: PARTY, kind: 'CUSTOMER', name: 'CLIENTE SA' }
    motorRutas[`/api/statement?party=${PARTY}&date=2026-12-31`] = { party, date: '2026-12-31', documents: [], settlements: [], credits: [], balance: 5000000 }
    motorRutas[`/api/statement?party=${PARTY}&date=`] = {
      party,
      date: '2027-01-20',
      documents: [{ id: 'ERP-A0007-00000001', date: '2027-01-04', amount: 10000000, pending: 9800000 }],
      settlements: [],
      credits: [{ id: 'ERP-A0007-00000002', date: '2027-01-12', amount: 200000, unapplied: 0, kind: 'CREDIT_NOTE' }],
      balance: 14800000,
    }
    motorRutas[`/api/pending?party=${PARTY}`] = {
      party: PARTY,
      kind: 'CUSTOMER',
      documents: [{ id: 'ERP-A0007-00000001', reference: 'A0007-00000001', kind: 'invoice', date: '2027-01-04', due: '2027-02-03', currency: 'ARS', rate: '1', total: 10000000, originalTotal: 10000000, pending: 9800000, originalPending: 9800000 }],
      credits: [],
      balance: 14800000,
    }
    motorRutas['/api/operation?id=ERP-A0007-00000002'] = { id: 'ERP-A0007-00000002', kind: 'creditNote', status: 'CONFIRMED' }
    const { GET } = await import('@/app/api/colppy/cuenta-corriente/route')
    const d = await (await GET(pedir('/api/colppy/cuenta-corriente?idCliente=555'))).json()
    expect(d.origen).toBe('motor')
    expect(d.saldo).toBe(148000)
    expect(d.saldoApertura).toBe(50000)
    expect(d.movimientos.map((m: Fila) => [m.tipo, m.debe, m.haber, m.saldo])).toEqual([
      ['NCV', 0, 2000, 148000],
      ['FAV', 100000, 0, 150000],
      ['SALDO', 50000, 0, 50000],
    ])
    expect(red.colppy).toEqual([])
  })
})

describe('GET /api/proveedores/[id]/account-statement (prendido)', () => {
  it('devuelve el extracto del motor con la forma de siempre', async () => {
    despuesDelCorte()
    process.env.MOTOR_CONTABLE = '1'
    const P = 'P-30626535697'
    const party = { id: P, kind: 'SUPPLIER', name: 'PROVEEDOR' }
    motorRutas[`/api/statement?party=${P}&date=2026-12-31`] = { party, date: '2026-12-31', documents: [], settlements: [], credits: [], balance: 1000000 }
    motorRutas[`/api/statement?party=${P}&date=`] = {
      party,
      date: '2027-01-20',
      documents: [],
      // El estado de cuenta ya trae el número de la orden de pago
      settlements: [{ id: 'OP-1', date: '2027-01-15', amount: 400000, unapplied: 0, number: '0001-00005507' }],
      credits: [],
      balance: 600000,
    }
    motorRutas[`/api/pending?party=${P}`] = { party: P, kind: 'SUPPLIER', documents: [], credits: [], balance: 600000 }
    const { GET } = await import('@/app/api/proveedores/[id]/account-statement/route')
    const d = await (await GET(pedir('/api/proveedores/sup1/account-statement'), { params: Promise.resolve({ id: 'sup1' }) })).json()
    expect(d.currentBalance).toBe(6000)
    expect(d.supplier).toMatchObject({ id: 'sup1', balance: 6000 })
    expect(d.movements.map((m: Fila) => [m.type, m.reference, m.debit, m.credit, m.balance])).toEqual([
      ['OPENING', '', 10000, 0, 10000],
      ['PAYMENT', '0001-00005507', 0, 4000, 6000],
    ])
    expect(d.totalPayments).toBe(4000)
    // Con el número en el estado de cuenta no hace falta consultar cada operación
    expect(red.motor.some((r) => r.startsWith('/api/operation'))).toBe(false)
    expect(red.colppy).toEqual([])
  })
})

// ── Saldos ──────────────────────────────────────────────────────────────────

describe('GET /api/cron/sync-balances', () => {
  const correr = async () => {
    const { GET } = await import('@/app/api/cron/sync-balances/route')
    return (await GET(pedir('/api/cron/sync-balances?secret=secreto-cron'))).json()
  }

  it('apagado (default): copia el Saldo de Colppy por colppyId y no toca el motor', async () => {
    colppyData.listar_cliente = [{ idCliente: '555', Saldo: '1234.5' }]
    colppyData.listar_proveedor = [{ idProveedor: '900', Saldo: '77' }]
    const d = await correr()
    expect(d).toMatchObject({ status: 'ok', updated: 1, suppliersUpdated: 1 })
    expect(d.origen).toBeUndefined()
    expect(db.estado.clientes[0].balance).toBe(1234.5)
    expect(db.estado.proveedores[0].balance).toBe(77)
    expect(red.colppy).toEqual(expect.arrayContaining(['listar_cliente', 'listar_proveedor']))
    expect(red.motor).toEqual([])
  })

  it('prendido: saldos del motor por CUIT (centavos → pesos); el que no figura queda en cero', async () => {
    process.env.MOTOR_CONTABLE = '1'
    db.estado.clientes.push({ id: 'cus2', colppyId: null, cuit: '20-12345678-6', balance: 999 })
    motorRutas['/api/balances?kind=CUSTOMER'] = [
      { party: PARTY, name: 'CLIENTE SA', tax_id: '30-71056503-8', balance: 36300050 },
      { party: 'C-27111111114', name: 'SIN FICHA EN EL ERP', tax_id: '', balance: 100 },
    ]
    motorRutas['/api/balances?kind=SUPPLIER'] = [{ party: 'P-30626535697', name: 'PROVEEDOR', tax_id: '', balance: 12345600 }]
    const d = await correr()
    expect(d).toMatchObject({ status: 'ok', origen: 'motor', updated: 2, suppliersUpdated: 1 })
    expect(d.sinFicha).toEqual(['27111111114'])
    expect(db.estado.clientes[0].balance).toBe(363000.5)
    expect(db.estado.clientes[1].balance).toBe(0)
    expect(db.estado.proveedores[0].balance).toBe(123456)
    expect(red.colppy).toEqual([])
  })

  it('prendido: si el motor no devuelve ningún tercero no se pone ningún saldo en cero', async () => {
    process.env.MOTOR_CONTABLE = '1'
    motorRutas['/api/balances?kind=CUSTOMER'] = []
    motorRutas['/api/balances?kind=SUPPLIER'] = []
    const d = await correr()
    expect(d).toMatchObject({ status: 'ok', updated: 0, suppliersUpdated: 0 })
    expect(db.estado.clientes[0].balance).toBe(10)
    expect(db.estado.proveedores[0].balance).toBe(5)
  })
})

// ── Stock ───────────────────────────────────────────────────────────────────

describe('stock (src/lib/colppy-inventory)', () => {
  beforeEach(async () => {
    const { invalidateInventoryCache } = await import('@/lib/colppy-inventory')
    invalidateInventoryCache()
    db.estado.productos = [
      { id: 'p1', sku: '2025 04', colppyItemId: 11, stockQuantity: 3, averageCost: 100 },
      { id: 'p2', sku: 'NO-ESTA', colppyItemId: null, stockQuantity: 7, averageCost: 50 },
      { id: 'p3', sku: 'NEGATIVO', colppyItemId: null, stockQuantity: 1, averageCost: 80 },
    ]
  })

  it('apagado (default): el stock sale de listar_itemsinventario de Colppy y el costo no se toca', async () => {
    colppyData.listar_itemsinventario = [{ idItem: '11', codigo: '2025 04', descripcion: 'VALVULA', disponibilidad: '25', costoCalculado: '999' }]
    const { syncStockForSkus } = await import('@/lib/colppy-inventory')
    const r = await syncStockForSkus(['2025 04', 'NO-ESTA'])
    expect(r).toMatchObject({ updated: 1, notFound: 1, notFoundSkus: ['NO-ESTA'] })
    expect(db.estado.productos[0]).toMatchObject({ stockQuantity: 25, averageCost: 100 })
    expect(red.motor).toEqual([])
  })

  it('prendido: cantidad (milésimas) y costo (centavos) del motor por SKU; el SKU que no existe no se pisa', async () => {
    process.env.MOTOR_CONTABLE = '1'
    motorRutas['/api/stock'] = [
      { code: '2025 04', name: 'VALVULA ESFERA 1/2', quantity: 25000, value: 46250000, unitCost: 1850000 },
      { code: 'NEGATIVO', name: 'VENDIDA SIN STOCK', quantity: -2000, value: 0, unitCost: null },
    ]
    const { syncStockForSkus } = await import('@/lib/colppy-inventory')
    const r = await syncStockForSkus(['2025 04', 'NO-ESTA', 'NEGATIVO'])
    expect(r).toMatchObject({ updated: 2, notFound: 1, notFoundSkus: ['NO-ESTA'] })
    expect(db.estado.productos[0]).toMatchObject({ stockQuantity: 25, averageCost: 18500 })
    // No existe en el motor: queda como estaba
    expect(db.estado.productos[1]).toMatchObject({ stockQuantity: 7, averageCost: 50 })
    // Negativo: se guarda tal cual y, sin costo informado, el costo guardado no se pisa
    expect(db.estado.productos[2]).toMatchObject({ stockQuantity: -2, averageCost: 80 })
    expect(red.colppy).toEqual([])
  })

  it('prendido: hacia Mercado Libre un stock negativo se publica como 0', async () => {
    const { computeTarget } = await import('@/lib/mercadolibre/listings')
    expect(computeTarget(-2, 0, null)).toBe(0)
  })

  it('prendido: GET /api/colppy/inventario contesta con el stock del motor', async () => {
    process.env.MOTOR_CONTABLE = '1'
    motorRutas['/api/stock'] = [{ code: '2025 04', name: 'VALVULA', quantity: 25000, value: 1, unitCost: 1 }]
    const { GET } = await import('@/app/api/colppy/inventario/route')
    const d = await (await GET(pedir(`/api/colppy/inventario?skus=${encodeURIComponent('2025 04,NO-ESTA')}`))).json()
    expect(d.items['2025 04']).toMatchObject({ found: true, stock: 25, colppyItemId: null })
    expect(d.items['NO-ESTA']).toMatchObject({ found: false, stock: 0 })
    expect(red.colppy).toEqual([])
  })

  it('post-facturación: con el motor prendido refresca el stock aunque Colppy esté apagado', async () => {
    process.env.MOTOR_CONTABLE = '1'
    process.env.COLPPY_REGISTRO = '0'
    motorRutas['/api/stock'] = [{ code: '2025 04', name: 'VALVULA', quantity: 9000, value: 1, unitCost: null }]
    const { syncStockForSkusFireAndForget } = await import('@/lib/colppy-inventory')
    syncStockForSkusFireAndForget(['2025 04'], { quoteNumber: 'VAL-1', action: 'test' })
    await vi.waitFor(() => expect(db.estado.productos[0].stockQuantity).toBe(9))
    delete process.env.COLPPY_REGISTRO
    expect(red.colppy).toEqual([])
  })
})

// ── Sync de facturas ────────────────────────────────────────────────────────

describe('syncColppyFacturas', () => {
  it('apagado (default): abre sesión en Colppy y lista las facturas', async () => {
    const { syncColppyFacturas } = await import('@/lib/facturacion/sync-colppy')
    // El resto del sync necesita una base de verdad: alcanza con ver que fue a Colppy
    await syncColppyFacturas(new Date('2026-12-01'), new Date('2026-12-26')).catch(() => {})
    expect(red.colppy[0]).toBe('iniciar_sesion')
    expect(red.colppy).toContain('listar_facturasventa')
    expect(red.motor).toEqual([])
  })

  it('prendido: no va a Colppy; solo trae del motor el estado de cobro por número de comprobante', async () => {
    process.env.MOTOR_CONTABLE = '1'
    const base = { transactionType: 'SALE', status: 'AUTHORIZED', currency: 'ARS', paymentStatus: 'UNPAID', paidDate: null, customerId: 'cus1', customer: { cuit: '30-71056503-8' } }
    db.estado.facturas = [
      { ...base, id: 'f1', invoiceNumber: 'A0007-00000001', total: 1000, balance: 1000, issueDate: new Date('2027-01-04T15:00:00Z'), colppySyncStatus: 'MOTOR_OK' },
      { ...base, id: 'f2', invoiceNumber: 'A0007-00000002', total: 500, balance: 500, issueDate: new Date('2027-01-05T15:00:00Z'), colppySyncStatus: 'MOTOR_OK' },
      { ...base, id: 'f3', invoiceNumber: 'A0007-00000003', total: 700, balance: 700, issueDate: new Date('2027-01-06T15:00:00Z'), colppySyncStatus: 'MOTOR_PENDIENTE' },
    ]
    motorRutas[`/api/pending?party=${PARTY}`] = {
      party: PARTY,
      kind: 'CUSTOMER',
      documents: [{ id: 'ERP-A0007-00000001', reference: 'A0007-00000001', kind: 'invoice', date: '2027-01-04', due: '2027-02-03', currency: 'ARS', rate: '1', total: 100000, originalTotal: 100000, pending: 25000, originalPending: 25000 }],
      credits: [],
      balance: 25000,
    }
    const { syncColppyFacturas } = await import('@/lib/facturacion/sync-colppy')
    const r = await syncColppyFacturas(new Date('2027-01-01'), new Date('2027-01-20'))
    expect(r).toMatchObject({ totalColppy: 0, created: 0, updated: 2, skipped: 1, errors: 0 })
    expect(db.estado.facturas[0]).toMatchObject({ balance: 250, paymentStatus: 'PARTIAL', status: 'AUTHORIZED' })
    expect(db.estado.facturas[1]).toMatchObject({ balance: 0, paymentStatus: 'PAID', status: 'PAID' })
    // Todavía no registrada en el motor: no se toca
    expect(db.estado.facturas[2]).toMatchObject({ balance: 700, paymentStatus: 'UNPAID' })
    expect(red.colppy).toEqual([])
  })
})
