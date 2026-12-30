import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Cobros, pagos a proveedores y compras contra el motor contable propio
// (MOTOR_CONTABLE=1). Sin servicios reales: el cliente del motor y la base
// están simulados.

// ── Base simulada (lo justo para los registros de cobros y pagos) ───────────
type Fila = Record<string, any>
const db = { cobros: [] as Fila[], ordenes: [] as Fila[], apps: [] as Fila[], medios: [] as Fila[], clientes: [] as Fila[], proveedores: [] as Fila[], compras: [] as Fila[] }
let serie = 0
const coincide = (f: Fila, where: Fila = {}) => Object.entries(where).every(([k, v]) => (k === 'OR' || (v && typeof v === 'object') ? true : f[k] === v))
function tabla(filas: () => Fila[]) {
  return {
    findUnique: async ({ where }: Fila) => filas().find((f) => coincide(f, where)) ?? null,
    findUniqueOrThrow: async ({ where }: Fila) => filas().find((f) => coincide(f, where))!,
    // Solo se usa para "otro cobro/orden sin confirmar del mismo tercero"
    findFirst: async ({ where }: Fila) =>
      filas().find((f) => (where.customerId ? f.customerId === where.customerId : where.supplierId ? f.supplierId === where.supplierId : true) && f.idempotencyKey !== where.idempotencyKey?.not && f.status === 'INCIERTO') ?? null,
    findMany: async () => [],
    create: async ({ data }: Fila) => {
      const f = { id: `id${++serie}`, receiptNumber: null, paymentNumber: null, colppyCobroId: null, colppyPaymentId: null, colppyRequest: null, lastError: null, updatedAt: new Date(), ...data }
      filas().push(f)
      return f
    },
    update: async ({ where, data }: Fila) => {
      const f = filas().find((x) => coincide(x, where))!
      Object.assign(f, data, { updatedAt: new Date() })
      return f
    },
    updateMany: async ({ where, data }: Fila) => {
      const fs = filas().filter((x) => coincide(x, where))
      fs.forEach((f) => Object.assign(f, data))
      return { count: fs.length }
    },
    createMany: async ({ data }: Fila) => {
      filas().push(...data)
      return { count: data.length }
    },
    deleteMany: async () => ({ count: 0 }),
  }
}
vi.mock('@/lib/prisma', () => ({
  prisma: {
    customer: tabla(() => db.clientes),
    supplier: tabla(() => db.proveedores),
    customerCollection: tabla(() => db.cobros),
    customerCollectionApplication: tabla(() => db.apps),
    customerCollectionMedium: tabla(() => db.medios),
    supplierPaymentOrder: tabla(() => db.ordenes),
    supplierPaymentApplication: tabla(() => db.apps),
    supplierPaymentMedium: { ...tabla(() => db.medios), findFirst: async () => null },
    purchaseInvoice: tabla(() => db.compras),
    $transaction: async (ops: Promise<unknown>[]) => Promise.all(ops),
  },
}))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock('@/lib/currency', () => ({ getExchangeRate: vi.fn(async () => 1500) }))
vi.mock('@/lib/review-reasons', () => ({ reviewReasonLabel: () => null }))

// ── Motor simulado ──────────────────────────────────────────────────────────
const motor = {
  motorAsegurarTercero: vi.fn(async (t: { id: string }) => ({ id: t.id, existing: false })),
  motorPendientes: vi.fn(),
  motorBancos: vi.fn(),
  motorChequeras: vi.fn(),
  motorCheques: vi.fn(async () => []),
  motorFicha: vi.fn(),
  motorOperacion: vi.fn(),
  motorRetGanancias: vi.fn(),
  motorStage: vi.fn(),
}
vi.mock('@/lib/motor/cliente', async (original) => ({
  ...(await original<typeof import('@/lib/motor/cliente')>()),
  motorAsegurarTercero: (...a: unknown[]) => (motor.motorAsegurarTercero as any)(...a),
  motorPendientes: (...a: unknown[]) => motor.motorPendientes(...a),
  motorBancos: (...a: unknown[]) => motor.motorBancos(...a),
  motorChequeras: (...a: unknown[]) => motor.motorChequeras(...a),
  motorCheques: (...a: unknown[]) => motor.motorCheques(...(a as [])),
  motorFicha: (...a: unknown[]) => motor.motorFicha(...a),
  motorOperacion: (...a: unknown[]) => motor.motorOperacion(...a),
  motorRetGanancias: (...a: unknown[]) => motor.motorRetGanancias(...a),
  motorStage: (...a: unknown[]) => motor.motorStage(...a),
}))

import { MotorError, type BancoMotor, type PendientesMotor } from '@/lib/motor/cliente'
import { validarPedidoCobro, type PedidoCobro } from '@/lib/cobros-colppy/registrar'
import { validarPedidoOrdenPago, hoyAr, type PedidoOrdenPago } from '@/lib/pagos-proveedores/registrar'
import { armarReciboMotor } from '@/lib/motor/cobro'
import { impagasDesdeMotor, pedidoGuardado, prepararCobroMotor, reciboDesdeFormulario, registrarCobroMotor, tcQueCierra, verificarCobroMotor } from '@/lib/motor/cobros'
import { armarOrdenPagoMotor, OrdenPagoMotorError } from '@/lib/motor/pago'
import { calcularOrdenDePagoMotor, facturasAdeudadasMotor, impagasProveedorDesdeMotor, prepararOrdenDePagoMotor, regimenDesdeFicha, registrarOrdenDePagoMotor, resolverMediosPago } from '@/lib/motor/pagos'
import { armarCompraMotor, CompraMotorError, fiscalCompra, type CompraErp } from '@/lib/motor/compra'
import { enviarCompraAlMotor } from '@/lib/motor/compras'
import { cuentasDesdeBancos, numeroYTipo } from '@/lib/motor/terceros'

const CLAVE = '3f2b8c1e-6a4d-4f7b-9c2a-1d5e8f0a7b63'
const BANCOS: BancoMotor[] = [
  { id: 'GALICIA-ARS', name: 'Banco Galicia', currency: 'ARS', account: '111200', active: true },
  { id: 'GALICIA-USD', name: 'Banco Galicia USD', currency: 'USD', account: '111260', active: true },
  { id: 'MERCADOPAGO', name: 'Mercado Pago', currency: 'ARS', account: '111220', active: true },
  { id: 'TARJETA-GALICIA', name: 'Tarjeta Galicia', currency: 'ARS', account: '111301', active: true },
  { id: 'BANK-ARS', name: 'Banco ARS de prueba', currency: 'ARS', account: 'BANCO', active: false },
]
const CUENTAS = cuentasDesdeBancos(BANCOS)

const pendientesCliente: PendientesMotor = {
  party: 'C-30710565038',
  name: 'CLIENTE SA',
  tax_id: '30-71056503-8',
  kind: 'CUSTOMER',
  documents: [
    { id: 'FAV-A0007-00000012', reference: 'A0007-00000012', kind: 'invoice', date: '2027-01-04', due: '2027-02-03', currency: 'ARS', rate: '1', total: 36300000, originalTotal: 36300000, pending: 36300000, originalPending: 36300000 },
    { id: 'AP-C-1', reference: 'C-30710565038 FAV A 0003-00013881', kind: 'opening', date: '2026-12-31', due: '2026-12-31', currency: 'USD', rate: '1570', total: 38771150, originalTotal: 24695, pending: 38771150, originalPending: 24695 },
  ],
  credits: [{ id: 'RC-9', reference: '0001-00012600', kind: 'ADVANCE', date: '2027-01-05', currency: 'ARS', rate: '1', total: 700000, originalTotal: 700000, unapplied: 700000, originalUnapplied: 700000 }],
  balance: 74371150,
}

const pedidoCobro = (extra: Partial<PedidoCobro> = {}): PedidoCobro => ({
  idempotencyKey: CLAVE,
  customerId: 'cli1',
  fecha: hoyAr(),
  cobros: { 'FAV-A0007-00000012': 363000 },
  tcCobro: {},
  retenciones: [],
  medios: [{ medio: 'Transferencia', cuenta: 'Banco Galicia', importe: 363000 }],
  descripcion: '',
  ...extra,
})

beforeEach(() => {
  for (const k of Object.keys(db) as Array<keyof typeof db>) db[k].length = 0
  Object.values(motor).forEach((m) => m.mockReset())
  motor.motorAsegurarTercero.mockImplementation(async (t: { id: string }) => ({ id: t.id, existing: false }))
  motor.motorBancos.mockResolvedValue(BANCOS)
  motor.motorOperacion.mockResolvedValue(null)
  db.clientes.push({ id: 'cli1', name: 'Cliente', businessName: 'CLIENTE SA', cuit: '30-71056503-8', balance: 0 })
  db.proveedores.push({ id: 'prov1', name: 'Genebre', legalName: 'GENEBRE ARGENTINA SA', taxId: '30-62653569-7', balance: 0 })
})
afterEach(() => {
  delete process.env.MOTOR_CONTABLE
})

// ── Interruptor apagado: todo como hoy ──────────────────────────────────────
describe('MOTOR_CONTABLE apagado (default): las rutas siguen yendo a Colppy', () => {
  const colppy = {
    prepararCobro: vi.fn(async () => ({ origen: 'colppy' })),
    registrarCobro: vi.fn(async () => ({ id: 'x', estado: 'REGISTRADA', numero: '0001-00000001', repetida: true, totalCobrado: 1, error: null, colppyCobroId: '1' })),
    verificarCobro: vi.fn(async () => ({ origen: 'colppy' })),
    prepararOrdenDePago: vi.fn(async () => ({ origen: 'colppy' })),
    previsualizarOrdenDePago: vi.fn(async () => ({ origen: 'colppy' })),
    registrarOrdenDePago: vi.fn(async () => ({ id: 'x', estado: 'REGISTRADA', numero: '0001-00000001', repetida: true, totalPagado: 1, error: null, colppyPaymentId: '1' })),
    verificarOrdenDePago: vi.fn(async () => ({ origen: 'colppy' })),
  }
  const delMotor = {
    prepararCobroMotor: vi.fn(async () => ({ origen: 'motor' })),
    registrarCobroMotor: vi.fn(async () => ({ id: 'x', estado: 'REGISTRADA', repetida: true })),
    verificarCobroMotor: vi.fn(async () => ({ origen: 'motor' })),
    prepararOrdenDePagoMotor: vi.fn(async () => ({ origen: 'motor' })),
    previsualizarOrdenDePagoMotor: vi.fn(async () => ({ origen: 'motor' })),
    registrarOrdenDePagoMotor: vi.fn(async () => ({ id: 'x', estado: 'REGISTRADA', repetida: true })),
    verificarOrdenDePagoMotor: vi.fn(async () => ({ origen: 'motor' })),
    enviarCompraAlMotor: vi.fn(async () => ({ success: true, motor: true })),
  }

  // Lo que usa la ruta de enviar la compra a Colppy
  const colppyCompras = {
    colppyLogin: vi.fn(async () => ({ claveSesion: 's' })),
    colppyLogout: vi.fn(async () => undefined),
    colppyFindSupplierByCUIT: vi.fn(async () => null),
    colppyCreatePurchaseInvoice: vi.fn(),
    getColppyItemId: vi.fn(),
    ColppySessionExpiredError: class extends Error {},
  }

  async function rutas() {
    vi.resetModules()
    vi.doMock('@/auth', () => ({ auth: async () => ({ user: { id: 'u1', name: 'Santiago', email: 'santiago@val-ar.com.ar', role: 'ADMIN' } }) }))
    vi.doMock('@/lib/authz', () => ({ requireRole: () => null, ROLES: { FINANZAS: [] } }))
    vi.doMock('@/lib/audit', () => ({ logAudit: vi.fn() }))
    vi.doMock('@/lib/cobros-colppy/registrar', async (o) => ({ ...(await o<Fila>()), ...colppy }))
    vi.doMock('@/lib/pagos-proveedores/registrar', async (o) => ({ ...(await o<Fila>()), ...colppy }))
    vi.doMock('@/lib/motor/cobros', () => delMotor)
    vi.doMock('@/lib/motor/pagos', () => delMotor)
    vi.doMock('@/lib/motor/compras', () => ({ ...delMotor, EnvioCompraError: class extends Error {} }))
    vi.doMock('@/lib/colppy', () => colppyCompras)
    return {
      cobros: await import('@/app/api/cobros/route'),
      cobrosPreparar: await import('@/app/api/cobros/preparar/route'),
      cobrosVerificar: await import('@/app/api/cobros/[id]/verificar/route'),
      pagos: await import('@/app/api/pagos-proveedores/route'),
      pagosPreparar: await import('@/app/api/pagos-proveedores/preparar/route'),
      pagosPreview: await import('@/app/api/pagos-proveedores/preview/route'),
      pagosVerificar: await import('@/app/api/pagos-proveedores/[id]/verificar/route'),
      enviarCompra: await import('@/app/api/purchase-invoices/[id]/send-to-colppy/route'),
    }
  }
  const pedir = (url: string, body?: unknown) => {
    const u = new URL(url, 'http://erp.test')
    return { nextUrl: u, json: async () => body } as any
  }
  const cuerpoCobro = { idempotencyKey: CLAVE, customerId: 'cli1', fecha: hoyAr(), cobros: { '54854713': 100 }, medios: [{ medio: 'Transferencia', cuenta: 'Cta Cte Galicia', importe: 100 }] }
  const cuerpoPago = { idempotencyKey: CLAVE, supplierId: 'prov1', fecha: hoyAr(), pagos: { '9001': 100 }, medios: [{ cuenta: 'Cta Cte Galicia', importe: 100 }] }
  const params = { params: Promise.resolve({ id: 'x' }) }

  async function recorrer() {
    const r = await rutas()
    await r.cobrosPreparar.GET(pedir('/api/cobros/preparar?customerId=cli1'))
    await r.cobros.POST(pedir('/api/cobros', cuerpoCobro))
    await r.cobrosVerificar.POST(pedir('/x'), params)
    await r.pagosPreparar.GET(pedir(`/api/pagos-proveedores/preparar?supplierId=prov1&fecha=${hoyAr()}`))
    await r.pagosPreview.POST(pedir('/x', cuerpoPago))
    await r.pagos.POST(pedir('/x', cuerpoPago))
    await r.pagosVerificar.POST(pedir('/x'), params)
  }

  beforeEach(() => [...Object.values(colppy), ...Object.values(delMotor), colppyCompras.colppyLogin].forEach((f) => f.mockClear()))
  afterEach(() => {
    for (const m of ['@/auth', '@/lib/authz', '@/lib/audit', '@/lib/cobros-colppy/registrar', '@/lib/pagos-proveedores/registrar', '@/lib/motor/cobros', '@/lib/motor/pagos', '@/lib/motor/compras', '@/lib/colppy']) vi.doUnmock(m)
    vi.resetModules()
  })

  it('sin la variable, cobros y pagos llaman solo al circuito de Colppy', async () => {
    await recorrer()
    for (const [nombre, f] of Object.entries(colppy)) expect(f, nombre).toHaveBeenCalledTimes(1)
    for (const [nombre, f] of Object.entries(delMotor)) expect(f, nombre).not.toHaveBeenCalled()
  })

  it('con cualquier valor que no sea "1" también', async () => {
    process.env.MOTOR_CONTABLE = '0'
    await recorrer()
    for (const f of Object.values(delMotor)) expect(f).not.toHaveBeenCalled()
    expect(colppy.registrarCobro).toHaveBeenCalledTimes(1)
  })

  it('con MOTOR_CONTABLE=1 van al motor y Colppy no se toca', async () => {
    process.env.MOTOR_CONTABLE = '1'
    await recorrer()
    for (const [nombre, f] of Object.entries(colppy)) expect(f, nombre).not.toHaveBeenCalled()
    for (const nombre of ['prepararCobroMotor', 'registrarCobroMotor', 'verificarCobroMotor', 'prepararOrdenDePagoMotor', 'previsualizarOrdenDePagoMotor', 'registrarOrdenDePagoMotor', 'verificarOrdenDePagoMotor'] as const) {
      expect(delMotor[nombre], nombre).toHaveBeenCalledTimes(1)
    }
  })

  it('enviar una factura de compra: apagado sigue el circuito de Colppy y no toca el motor', async () => {
    const r = await rutas()
    for (const valor of [undefined, '0', 'true']) {
      if (valor === undefined) delete process.env.MOTOR_CONTABLE
      else process.env.MOTOR_CONTABLE = valor
      // Factura inexistente: el circuito de Colppy la busca en el ERP y corta ahí
      const res = await r.enviarCompra.POST(pedir('/x'), { params: Promise.resolve({ id: 'no-existe' }) })
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ error: 'Factura no encontrada' })
    }
    expect(delMotor.enviarCompraAlMotor).not.toHaveBeenCalled()
  })

  it('enviar una factura de compra: con MOTOR_CONTABLE=1 va al motor y Colppy no se toca', async () => {
    process.env.MOTOR_CONTABLE = '1'
    const r = await rutas()
    const res = await r.enviarCompra.POST(pedir('/x'), { params: Promise.resolve({ id: 'pi1' }) })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, motor: true })
    expect(delMotor.enviarCompraAlMotor).toHaveBeenCalledWith('pi1', { email: 'santiago@val-ar.com.ar' })
    expect(colppyCompras.colppyLogin).not.toHaveBeenCalled()
  })

  it('apagado, un id de comprobante que no es el número de Colppy se sigue rechazando', async () => {
    const r = await rutas()
    const res = await r.cobros.POST(pedir('/x', { ...cuerpoCobro, cobros: { 'FAV-A0007-00000012': 100 } }))
    expect(res.status).toBe(400)
    const res2 = await r.pagos.POST(pedir('/x', { ...cuerpoPago, pagos: { 'ERP-FC-abc': 100 } }))
    expect(res2.status).toBe(400)
    expect(colppy.registrarCobro).not.toHaveBeenCalled()
    expect(colppy.registrarOrdenDePago).not.toHaveBeenCalled()
  })
})

describe('validación de pedidos', () => {
  it('por defecto los ids son los numéricos de Colppy; con idsTexto, los del motor', () => {
    const body = { idempotencyKey: CLAVE, customerId: 'c', fecha: '2027-01-05', cobros: { 'FAV-A0007-00000012': 10 }, medios: [{ medio: 'Transferencia', cuenta: 'Banco Galicia', importe: 10 }] }
    expect(() => validarPedidoCobro(body)).toThrow(/Importe inválido para el comprobante/)
    expect(validarPedidoCobro(body, { idsTexto: true }).cobros).toEqual({ 'FAV-A0007-00000012': 10 })
    const pago = { idempotencyKey: CLAVE, supplierId: 's', fecha: '2027-01-05', pagos: { 'ERP-FC-abc': 10 }, medios: [{ cuenta: 'Banco Galicia', importe: 10 }] }
    expect(() => validarPedidoOrdenPago(pago, { requiereClave: true })).toThrow(/Importe inválido para la factura/)
    expect(validarPedidoOrdenPago(pago, { requiereClave: true, idsTexto: true }).pagos).toEqual({ 'ERP-FC-abc': 10 })
  })
})

// ── Cuentas y comprobantes ──────────────────────────────────────────────────
describe('cuentas y comprobantes del motor con la forma de las pantallas', () => {
  it('cuentas: solo activas en pesos; la tarjeta se reconoce por el nombre', () => {
    expect(CUENTAS.map((c) => [c.nombre, c.idMotor, c.medio])).toEqual([
      ['Banco Galicia', 'GALICIA-ARS', 'Transferencia'],
      ['Mercado Pago', 'MERCADOPAGO', 'Transferencia'],
      ['Tarjeta Galicia', 'TARJETA-GALICIA', 'Tarjeta de Crédito'],
    ])
  })

  it('dos cuentas con el mismo nombre se distinguen por el id', () => {
    const c = cuentasDesdeBancos([BANCOS[0], { ...BANCOS[0], id: 'GALICIA-2' }])
    expect(c.map((x) => x.nombre)).toEqual(['Banco Galicia (GALICIA-ARS)', 'Banco Galicia (GALICIA-2)'])
  })

  it('número y tipo: lo del ERP trae el número; la apertura "<tercero> <TIPO> <número>"', () => {
    expect(numeroYTipo({ id: 'x', kind: 'invoice', reference: 'A0007-00000012' }, 'CLIENTE')).toEqual({ numero: 'A0007-00000012', tipo: 'FAV' })
    expect(numeroYTipo({ id: 'x', kind: 'opening', reference: 'C-30710565038 FAV A 0003-00013881' }, 'CLIENTE')).toEqual({ numero: '0003-00013881', tipo: 'FAV' })
    expect(numeroYTipo({ id: 'x', kind: 'opening', reference: 'P-30626535697 FAC A 00031-00287518' }, 'PROVEEDOR')).toEqual({ numero: '00031-00287518', tipo: 'FAC' })
    expect(numeroYTipo({ id: 'DOC-1', kind: 'debitNote', reference: null }, 'PROVEEDOR')).toEqual({ numero: 'DOC-1', tipo: 'NDC' })
  })

  it('impagas del cliente: pesos, dólares al T/C de la factura y créditos en negativo sin cobrar', () => {
    const [ars, usd, credito] = impagasDesdeMotor(pendientesCliente)
    // Ordenadas por vencimiento: primero la apertura en dólares
    expect(ars).toMatchObject({ idFactura: 'AP-C-1', nroFactura: '0003-00013881', moneda: 'USD', tcFactura: 1570, saldoUsd: 246.95, saldo: 387711.5, cobrable: true, vencimiento: '31-12-2026' })
    expect(usd).toMatchObject({ idFactura: 'FAV-A0007-00000012', moneda: 'ARS', saldo: 363000, totalFactura: 363000, tcFactura: null, cobrable: true })
    expect(credito).toMatchObject({ idFactura: 'RC-9', tipoComprobante: 'ANT', saldo: -7000, cobrable: false })
  })

  it('preparar cobro: misma forma que usa el formulario, sin tarjetas y con el alta habilitada', async () => {
    motor.motorPendientes.mockResolvedValue(pendientesCliente)
    const p = await prepararCobroMotor('cli1', 'santiago@val-ar.com.ar')
    expect(motor.motorAsegurarTercero).toHaveBeenCalledWith({ id: 'C-30710565038', kind: 'CUSTOMER', name: 'CLIENTE SA', tax_id: '30-71056503-8' }, 'santiago@val-ar.com.ar')
    expect(p.cliente).toEqual({ id: 'cli1', nombre: 'CLIENTE SA', cuit: '30-71056503-8', colppyId: 'C-30710565038' })
    expect(p.cuentas.map((c) => c.nombre)).toEqual(['Banco Galicia', 'Mercado Pago'])
    expect(p.impagas).toHaveLength(3)
    expect(p.altasHabilitadas).toBe(true)
    expect(p.tcDia).toBe(1500)
  })
})

// ── Cobros ──────────────────────────────────────────────────────────────────
describe('recibo desde el formulario', () => {
  it('pesos: aplica el importe y la cuenta va por su id del motor', () => {
    const r = reciboDesdeFormulario(pedidoCobro(), '2027-01-05', 'C-30710565038', pendientesCliente, CUENTAS)
    const { operacion } = armarReciboMotor(r.pedido)
    expect(operacion).toEqual({
      id: `ERP-RC-${CLAVE}`,
      kind: 'receipt',
      data: { party: 'C-30710565038', date: '2027-01-05', applications: [{ document: 'FAV-A0007-00000012', amount: 36300000 }], retentions: [], media: [{ kind: 'TRANSFERENCIA', bank: 'GALICIA-ARS', amount: 36300000 }] },
    })
    expect(r.filas[0]).toMatchObject({ nroFactura: 'A0007-00000012', saldo: 363000, importe: 363000, moneda: 'ARS' })
  })

  it('dólares cobrados en total: usa los dólares exactos del comprobante y el T/C del cobro', () => {
    // El formulario manda 387.711,50 (246,95 × 1570) y cobra a 1600 → 395.120,00
    const p = pedidoCobro({ cobros: { 'AP-C-1': 387711.5 }, tcCobro: { 'AP-C-1': 1600 }, medios: [{ medio: 'Transferencia', cuenta: 'Banco Galicia', importe: 395120 }] })
    const { operacion, aplicadoPesos } = armarReciboMotor(reciboDesdeFormulario(p, '2027-01-05', 'C-30710565038', pendientesCliente, CUENTAS).pedido)
    expect((operacion.data as Fila).applications).toEqual([{ document: 'AP-C-1', amount: 24695, rate: '1600' }])
    expect(aplicadoPesos).toBe(39512000)
  })

  it('dólares parciales: los pesos que entraron mandan, el T/C se ajusta para cerrar al centavo', () => {
    // 100.000 a T/C factura 1570 = USD 63,69; el formulario calcula 100000/1570×1600 = 101.910,83
    const p = pedidoCobro({ cobros: { 'AP-C-1': 100000 }, tcCobro: { 'AP-C-1': 1600 }, medios: [{ medio: 'Transferencia', cuenta: 'Mercado Pago', importe: 101910.83 }] })
    const armado = reciboDesdeFormulario(p, '2027-01-05', 'C-30710565038', pendientesCliente, CUENTAS)
    const { operacion, totalCobrado, aplicadoPesos } = armarReciboMotor(armado.pedido)
    const app = (operacion.data as Fila).applications[0]
    expect(app.amount).toBe(6369)
    expect(Math.round(app.amount * Number(app.rate))).toBe(10191083)
    expect(Number(app.rate)).toBeCloseTo(1600.107, 2)
    expect(aplicadoPesos).toBe(totalCobrado)
  })

  it('con retenciones y e-cheq recibido', () => {
    const p = pedidoCobro({
      retenciones: [
        { tipo: 'IIBB', jurisdiccion: 'Buenos Aires', certificado: '123', importe: 3000 },
        { tipo: 'Ganancias', certificado: '', importe: 2000 },
      ],
      medios: [
        { medio: 'Echeqs', cuenta: '', banco: 'Banco Nación', numero: '4521', fechaPago: '2027-02-10', importe: 300000 },
        { medio: 'Transferencia', cuenta: 'Banco Galicia', importe: 58000 },
      ],
    })
    const armado = reciboDesdeFormulario(p, '2027-01-05', 'C-30710565038', pendientesCliente, CUENTAS)
    const d = armarReciboMotor(armado.pedido).operacion.data as Fila
    expect(d.retentions).toEqual([
      { kind: 'RET_IIBB', jurisdiction: 'Buenos Aires', certificate: '123', amount: 300000 },
      { kind: 'RET_GCIAS', amount: 200000 },
    ])
    expect(d.media).toEqual([
      { kind: 'CHEQUE_TERCERO', number: '4521', bank: 'Banco Nación', due: '2027-02-10', amount: 30000000 },
      { kind: 'TRANSFERENCIA', bank: 'GALICIA-ARS', amount: 5800000 },
    ])
    expect(armado.medios[0].cuenta).toBe('E-cheq Banco Nación N° 4521 (pago 10/02/2027)')
  })

  it('rechaza un comprobante que ya no está impago, una cuenta desconocida y una tarjeta', () => {
    const base = (extra: Partial<PedidoCobro>) => () => reciboDesdeFormulario(pedidoCobro(extra), '2027-01-05', 'C-30710565038', pendientesCliente, CUENTAS)
    expect(base({ cobros: { 'FAV-X': 10 } })).toThrow(/ya no figura impago/)
    expect(base({ medios: [{ medio: 'Transferencia', cuenta: 'Cta Cte Galicia', importe: 363000 }] })).toThrow(/no es una cuenta activa en pesos/)
    expect(base({ medios: [{ medio: 'Transferencia', cuenta: 'Tarjeta Galicia', importe: 363000 }] })).toThrow(/no es una cuenta activa en pesos/)
  })

  it('redondeo en pesos: el cliente pagó 80 centavos de menos, la factura se cobra entera y la diferencia va a Redondeo', () => {
    const p = pedidoCobro({ medios: [{ medio: 'Transferencia', cuenta: 'Banco Galicia', importe: 362999.2 }], redondeo: -0.8 })
    const armado = reciboDesdeFormulario(p, '2027-01-05', 'C-30710565038', pendientesCliente, CUENTAS)
    const { operacion, totalCobrado, aplicadoPesos } = armarReciboMotor(armado.pedido)
    const d = operacion.data as Fila
    expect(d.applications).toEqual([{ document: 'FAV-A0007-00000012', amount: 36300000 }])
    expect(d.rounding).toBe(-80)
    expect(d.discount).toBeUndefined()
    expect([aplicadoPesos, totalCobrado]).toEqual([36300000, 36299920])
    // Lo que queda guardado para el listado y el PDF del recibo
    expect(pedidoGuardado(operacion, armado, p).redondeo).toBe(-0.8)
  })

  it('redondeo en dólares: se cobran los dólares completos al T/C indicado, sin tocar el T/C', () => {
    // USD 246,95 a 1570 = 387.711,50; entraron 387.712,00 (50 centavos de más)
    const p = pedidoCobro({ cobros: { 'AP-C-1': 387711.5 }, tcCobro: { 'AP-C-1': 1570 }, medios: [{ medio: 'Transferencia', cuenta: 'Banco Galicia', importe: 387712 }], redondeo: 0.5 })
    const d = armarReciboMotor(reciboDesdeFormulario(p, '2027-01-05', 'C-30710565038', pendientesCliente, CUENTAS).pedido).operacion.data as Fila
    expect(d.applications).toEqual([{ document: 'AP-C-1', amount: 24695, rate: '1570' }])
    expect(d.rounding).toBe(50)
  })

  it('sin declarar el redondeo, los centavos de menos en pesos no cierran; más de $ 10 no es redondeo', () => {
    const sin = pedidoCobro({ medios: [{ medio: 'Transferencia', cuenta: 'Banco Galicia', importe: 362999.2 }] })
    expect(() => armarReciboMotor(reciboDesdeFormulario(sin, '2027-01-05', 'C-30710565038', pendientesCliente, CUENTAS).pedido)).toThrow(/Los medios de cobro suman/)
    const mucho = pedidoCobro({ medios: [{ medio: 'Transferencia', cuenta: 'Banco Galicia', importe: 362980 }], redondeo: -20 })
    expect(() => armarReciboMotor(reciboDesdeFormulario(mucho, '2027-01-05', 'C-30710565038', pendientesCliente, CUENTAS).pedido)).toThrow(/Redondeo inválido/)
  })

  it('cheque físico: viaja al motor con su tipo; el e-cheq va como siempre', () => {
    const p = pedidoCobro({
      medios: [
        { medio: 'Echeqs', cuenta: '', banco: 'Banco Galicia', numero: '48402461', fechaPago: '2027-01-18', importe: 300000, fisico: true },
        { medio: 'Echeqs', cuenta: '', banco: 'ICBC', numero: '15024871', fechaPago: '2027-01-06', importe: 63000 },
      ],
    })
    const armado = reciboDesdeFormulario(p, '2027-01-05', 'C-30710565038', pendientesCliente, CUENTAS)
    expect((armarReciboMotor(armado.pedido).operacion.data as Fila).media).toEqual([
      { kind: 'CHEQUE_TERCERO', number: '48402461', bank: 'Banco Galicia', due: '2027-01-18', amount: 30000000, type: 'FISICO' },
      { kind: 'CHEQUE_TERCERO', number: '15024871', bank: 'ICBC', due: '2027-01-06', amount: 6300000 },
    ])
    expect(armado.medios.map((m) => m.cuenta)).toEqual(['Cheque Banco Galicia N° 48402461 (pago 18/01/2027)', 'E-cheq ICBC N° 15024871 (pago 06/01/2027)'])
  })

  it('tcQueCierra: encuentra el T/C exacto o avisa que no hay', () => {
    expect(tcQueCierra(6369, 10191083)).not.toBeNull()
    expect(tcQueCierra(0, 100)).toBeNull()
  })
})

describe('registro de cobros en el motor', () => {
  beforeEach(() => motor.motorPendientes.mockResolvedValue(pendientesCliente))

  it('registra, guarda como hoy (número del motor) y actualiza el saldo del cliente desde el motor', async () => {
    motor.motorStage.mockResolvedValue({ estado: 'OK', id: `ERP-RC-${CLAVE}`, duplicada: false, numero: '0001-00000001', avisos: null })
    const r = await registrarCobroMotor(pedidoCobro(), { id: 'u1', email: 'santiago@val-ar.com.ar' })
    expect(r).toMatchObject({ estado: 'REGISTRADA', numero: '0001-00000001', colppyCobroId: `ERP-RC-${CLAVE}`, totalCobrado: 363000, repetida: false })
    expect(motor.motorStage).toHaveBeenCalledTimes(1)
    expect(motor.motorStage.mock.calls[0][0]).toMatchObject({ id: `ERP-RC-${CLAVE}`, kind: 'receipt' })
    expect(motor.motorStage.mock.calls[0][1]).toBe('santiago@val-ar.com.ar')
    const c = db.cobros[0]
    expect(c).toMatchObject({ status: 'REGISTRADA', colppyCustomerId: 'C-30710565038', receiptNumber: '0001-00000001', appliedTotal: 363000 })
    // El pedido al motor queda en el JSON existente, con las filas que lee el listado de recibos
    expect(c.colppyRequest.motor.kind).toBe('receipt')
    expect(c.colppyRequest.cobros).toEqual([{ idFactura: 'FAV-A0007-00000012', tipoComprobante: 'FAV', currency: null, rate: null, tcCobroRate: null }])
    expect(db.apps[0]).toMatchObject({ colppyInvoiceId: 'FAV-A0007-00000012', invoiceNumber: 'A0007-00000012', amount: 363000 })
    expect(db.medios[0]).toMatchObject({ method: 'Transferencia', accountName: 'Banco Galicia', accountCode: '111200' })
    // Saldo: /api/pending → balance, en centavos
    expect(db.clientes[0].balance).toBe(743711.5)
  })

  it('la misma clave no se manda dos veces', async () => {
    motor.motorStage.mockResolvedValue({ estado: 'OK', id: 'x', duplicada: false, numero: '0001-00000001', avisos: null })
    await registrarCobroMotor(pedidoCobro(), { id: 'u1' })
    const r2 = await registrarCobroMotor(pedidoCobro(), { id: 'u1' })
    expect(r2.repetida).toBe(true)
    expect(motor.motorStage).toHaveBeenCalledTimes(1)
  })

  it('rechazo del motor → ERROR; se puede reintentar con la misma clave', async () => {
    motor.motorStage.mockResolvedValueOnce({ estado: 'RECHAZADO', error: 'Período cerrado' })
    const r = await registrarCobroMotor(pedidoCobro(), { id: 'u1' })
    expect(r).toMatchObject({ estado: 'ERROR', numero: null })
    expect(r.error).toMatch(/Período cerrado/)
    motor.motorStage.mockResolvedValueOnce({ estado: 'OK', id: 'x', duplicada: false, numero: '0001-00000002', avisos: null })
    expect(await registrarCobroMotor(pedidoCobro(), { id: 'u1' })).toMatchObject({ estado: 'REGISTRADA', numero: '0001-00000002' })
  })

  it('sin respuesta clara → INCIERTO; verificar le pregunta al motor por el id y lo confirma', async () => {
    motor.motorStage.mockResolvedValue({ estado: 'INCIERTO', error: 'timeout' })
    const r = await registrarCobroMotor(pedidoCobro(), { id: 'u1' })
    expect(r.estado).toBe('INCIERTO')
    // Con un incierto del cliente no se arma otro cobro
    await expect(registrarCobroMotor(pedidoCobro({ idempotencyKey: CLAVE.replace('3f', '4a') }), { id: 'u1' })).rejects.toMatchObject({ codigo: 'HAY_PENDIENTE' })

    motor.motorOperacion.mockResolvedValue({ id: `ERP-RC-${CLAVE}`, kind: 'receipt', status: 'CONFIRMED', number: '0001-00000007', date: '2027-01-05', party: 'C-30710565038' })
    const v = await verificarCobroMotor(r.id)
    expect(motor.motorOperacion).toHaveBeenLastCalledWith(`ERP-RC-${CLAVE}`)
    expect(v).toMatchObject({ estado: 'REGISTRADA', numero: '0001-00000007' })
  })

  it('incierto que el motor no tiene → ERROR (se puede volver a mandar)', async () => {
    motor.motorStage.mockResolvedValue({ estado: 'INCIERTO', error: 'timeout' })
    const r = await registrarCobroMotor(pedidoCobro(), { id: 'u1' })
    const v = await verificarCobroMotor(r.id)
    expect(v.estado).toBe('ERROR')
    expect(v.error).toMatch(/no tiene este recibo/)
  })

  it('si un intento anterior ya quedó en el motor, no lo arma de nuevo', async () => {
    motor.motorOperacion.mockResolvedValue({ id: `ERP-RC-${CLAVE}`, kind: 'receipt', status: 'CONFIRMED', number: '0001-00000009', date: '2027-01-05', party: 'C-30710565038' })
    const r = await registrarCobroMotor(pedidoCobro(), { id: 'u1' })
    expect(r).toMatchObject({ estado: 'REGISTRADA', numero: '0001-00000009' })
    expect(motor.motorStage).not.toHaveBeenCalled()
  })

  it('cliente sin CUIT válido: no llega al motor', async () => {
    db.clientes[0].cuit = 'EXT-123'
    await expect(registrarCobroMotor(pedidoCobro(), { id: 'u1' })).rejects.toMatchObject({ codigo: 'SIN_CUIT' })
    expect(motor.motorAsegurarTercero).not.toHaveBeenCalled()
  })

  it('un problema de validación deja el cobro en ERROR sin mandar nada', async () => {
    await expect(registrarCobroMotor(pedidoCobro({ medios: [{ medio: 'Transferencia', cuenta: 'Banco Galicia', importe: 100 }] }), { id: 'u1' })).rejects.toMatchObject({ codigo: 'VALIDACION' })
    expect(db.cobros[0].status).toBe('ERROR')
    expect(motor.motorStage).not.toHaveBeenCalled()
  })
})

// ── Pagos ───────────────────────────────────────────────────────────────────
const pendientesProveedor: PendientesMotor = {
  party: 'P-30626535697',
  name: 'GENEBRE',
  tax_id: '30-62653569-7',
  kind: 'SUPPLIER',
  documents: [
    { id: 'ERP-FC-pi1', reference: 'A00031-00293139', kind: 'purchase', date: '2027-01-04', due: '2027-02-03', currency: 'ARS', rate: '1', total: 121000000, originalTotal: 121000000, pending: 121000000, originalPending: 121000000 },
    { id: 'ERP-FC-pi2', reference: 'A00031-00293200', kind: 'purchase', date: '2027-01-04', due: '2027-02-03', currency: 'USD', rate: '1500', total: 150000000, originalTotal: 100000, pending: 150000000, originalPending: 100000 },
  ],
  credits: [],
  balance: 271000000,
}
const ficha78 = { id: 'P-30626535697', kind: 'SUPPLIER' as const, name: 'GENEBRE', tax_id: '30-62653569-7', details: null, defaults: { expense_account: '', vat: '', retention_regime: '78', payment_days: 30, bank: '', cbu: '' } }
const sugerencia = {
  regime: '78 - Enajenación de bienes muebles y bienes de cambio',
  regimeCode: '78',
  minimum: 22400000,
  rate: 200,
  currentBase: 100000000,
  priorBase: 0,
  priorRetained: 0,
  accumulatedBase: 100000000,
  suggested: 1552000,
  schedule: [],
  warnings: ['Cálculo para inscriptos en Ganancias, sin exención...', 'Verificar los parámetros vigentes a la fecha del pago.'],
}
const CHEQUERAS = [{ id: 'CHQ-GAL', bank: 'GALICIA-ARS', bank_name: 'Banco Galicia', kind: 'ECHEQ' as const, prefix: '', next: 10, to: 99999999, remaining: 100, active: true }]
const pedidoPago = (extra: Partial<PedidoOrdenPago> = {}): PedidoOrdenPago => ({
  idempotencyKey: CLAVE,
  supplierId: 'prov1',
  fecha: hoyAr(),
  pagos: { 'ERP-FC-pi1': 1210000 },
  retencionManual: null,
  sinRetencion: false,
  medios: [{ cuenta: 'Banco Galicia', importe: 1194480 }],
  descripcion: '',
  ...extra,
})

describe('orden de pago para el motor', () => {
  it('transferencia con retención de Ganancias: medios = aplicado − retención', () => {
    const a = armarOrdenPagoMotor({
      idempotencyKey: CLAVE,
      proveedor: 'P-30626535697',
      fecha: '2027-01-05',
      aplicaciones: [{ documento: 'ERP-FC-pi1', numero: 'A00031-00293139', pendiente: 121000000, importe: 1210000 }],
      regimenGanancias: '78',
      retencion: { regimen: sugerencia.regime, baseAcumulada: 1000000, importe: 15520 },
      medios: [{ medio: 'Transferencia', banco: 'GALICIA-ARS', importe: 1194480 }],
      descripcion: 'Pago enero',
    })
    expect(a.operacion).toEqual({
      id: `ERP-OP-${CLAVE}`,
      kind: 'paymentOrder',
      data: {
        party: 'P-30626535697',
        date: '2027-01-05',
        applications: [{ document: 'ERP-FC-pi1', amount: 121000000 }],
        retentions: [{ kind: 'RET_GCIAS', regime: sugerencia.regime, base: 100000000, amount: 1552000 }],
        media: [{ kind: 'TRANSFERENCIA', bank: 'GALICIA-ARS', amount: 119448000 }],
        description: 'Pago enero',
        incomeTaxRegime: '78',
      },
    })
    expect(a).toMatchObject({ totalFacturas: 121000000, retencion: 1552000, totalPagado: 119448000 })
  })

  it('sin retener igual informa el concepto RG 830, para el acumulado del mes', () => {
    const a = armarOrdenPagoMotor({ idempotencyKey: CLAVE, proveedor: 'P-1', fecha: '2027-01-05', aplicaciones: [{ documento: 'D', numero: 'N', pendiente: 1000, importe: 10 }], regimenGanancias: '78', retencion: null, medios: [{ medio: 'Transferencia', banco: 'GALICIA-ARS', importe: 10 }] })
    expect(a.operacion.data).toMatchObject({ retentions: [], incomeTaxRegime: '78' })
  })

  it('e-cheq propio: chequera, número informado y diferido si la fecha de pago es posterior', () => {
    const base = { idempotencyKey: CLAVE, proveedor: 'P-1', fecha: '2027-01-05', aplicaciones: [{ documento: 'D', numero: 'N', pendiente: 100000, importe: 1000 }] }
    const dif = armarOrdenPagoMotor({ ...base, medios: [{ medio: 'Echeqs', chequera: 'CHQ-GAL', numero: '713', fechaPago: '2027-02-04', importe: 1000 }] })
    expect((dif.operacion.data as Fila).media).toEqual([{ kind: 'CHEQUE_PROPIO', checkbook: 'CHQ-GAL', due: '2027-02-04', amount: 100000, number: '713', deferred: true }])
    const alDia = armarOrdenPagoMotor({ ...base, medios: [{ medio: 'Echeqs', chequera: 'CHQ-GAL', numero: '714', fechaPago: '2027-01-05', importe: 1000 }] })
    expect((alDia.operacion.data as Fila).media[0].deferred).toBeUndefined()
  })

  it('no arma si los medios no cuadran, se paga de más o el e-cheq vence antes', () => {
    const base = { idempotencyKey: CLAVE, proveedor: 'P-1', fecha: '2027-01-05', aplicaciones: [{ documento: 'D', numero: 'N', pendiente: 100000, importe: 1000 }] }
    expect(() => armarOrdenPagoMotor({ ...base, medios: [{ medio: 'Transferencia', banco: 'G', importe: 999 }] })).toThrow(OrdenPagoMotorError)
    expect(() => armarOrdenPagoMotor({ ...base, aplicaciones: [{ documento: 'D', numero: 'N', pendiente: 100, importe: 1000 }], medios: [{ medio: 'Transferencia', banco: 'G', importe: 1000 }] })).toThrow(/más que el saldo/)
    expect(() => armarOrdenPagoMotor({ ...base, medios: [{ medio: 'Echeqs', chequera: 'C', numero: '1', fechaPago: '2027-01-01', importe: 1000 }] })).toThrow(/anterior a la de la orden/)
  })

  it('régimen de la ficha: 78, otro (30 alquileres) o ninguno', () => {
    expect(regimenDesdeFicha(ficha78)).toEqual({ tipo: '78' })
    expect(regimenDesdeFicha({ ...ficha78, defaults: { ...ficha78.defaults, retention_regime: '30' } })).toEqual({ tipo: '78', codigo: '30' })
    expect(regimenDesdeFicha({ ...ficha78, defaults: null })).toEqual({ tipo: 'NINGUNO' })
    expect(regimenDesdeFicha(null)).toEqual({ tipo: 'NINGUNO' })
  })

  it('impagas del proveedor: las de dólares se muestran pero no se pagan desde el ERP', () => {
    const [a, b] = impagasProveedorDesdeMotor(pendientesProveedor)
    expect(a).toMatchObject({ idFactura: 'ERP-FC-pi1', nroFactura: 'A00031-00293139', tipoComprobante: 'FAC', saldo: 1210000, pagable: true })
    expect(b).toMatchObject({ idFactura: 'ERP-FC-pi2', pagable: false })
    expect(b.motivoNoPagable).toMatch(/dólares/)
  })

  it('medios: banco y tarjeta son transferencias; el e-cheq necesita chequera del banco', () => {
    const m = resolverMediosPago([{ cuenta: 'Banco Galicia', importe: 100 }, { cuenta: 'Tarjeta Galicia', importe: 50 }, { cuenta: 'Banco Galicia', importe: 30, cheque: { numero: '713', fecha: '2027-02-04' } }], CUENTAS, CHEQUERAS)
    expect(m.map((x) => x.motor)).toEqual([
      { medio: 'Transferencia', banco: 'GALICIA-ARS', importe: 100 },
      { medio: 'Transferencia', banco: 'TARJETA-GALICIA', importe: 50 },
      { medio: 'Echeqs', chequera: 'CHQ-GAL', numero: '713', fechaPago: '2027-02-04', importe: 30 },
    ])
    expect(m.map((x) => x.erp.medio)).toEqual(['Transferencia', 'Tarjeta de Crédito', 'Echeqs'])
    expect(() => resolverMediosPago([{ cuenta: 'Mercado Pago', importe: 1, cheque: { numero: '1', fecha: '2027-02-04' } }], CUENTAS, CHEQUERAS)).toThrow(/no tiene una chequera/)
    expect(() => resolverMediosPago([{ cuenta: 'Tarjeta Galicia', importe: 1, cheque: { numero: '1', fecha: '2027-02-04' } }], CUENTAS, CHEQUERAS)).toThrow(/tiene que salir de un banco/)
    expect(() => resolverMediosPago([{ cuenta: 'Cta Cte Galicia', importe: 1 }], CUENTAS, CHEQUERAS)).toThrow(/no es un banco ni una tarjeta/)
    // Endoso de un cheque de un cliente: entero, por su importe, y solo si sigue en cartera
    const cartera = [{ id: 'CH-1', numero: '4851', banco: 'Galicia', tipo: 'ECHEQ' as const, cliente: 'FUEGOTECNIC', vencimiento: '2027-01-07', importe: 659734.25, estado: 'EN_CARTERA' as const }]
    const [e] = resolverMediosPago([{ cuenta: '', importe: 659734.25, endoso: { id: 'CH-1' } }], CUENTAS, CHEQUERAS, cartera)
    expect(e.motor).toEqual({ medio: 'Endoso', cheque: 'CH-1', importe: 659734.25 })
    expect(e.erp).toMatchObject({ medio: 'Endoso', cuenta: 'E-cheq Galicia N° 4851 de FUEGOTECNIC (pago 07/01/2027)' })
    expect(() => resolverMediosPago([{ cuenta: '', importe: 600000, endoso: { id: 'CH-1' } }], CUENTAS, CHEQUERAS, cartera)).toThrow(/importe completo/)
    expect(() => resolverMediosPago([{ cuenta: '', importe: 1, endoso: { id: 'CH-9' } }], CUENTAS, CHEQUERAS, cartera)).toThrow(/ya no está en cartera/)
  })
})

describe('cálculo de la orden de pago con la retención del motor', () => {
  const opciones = { retencionManual: null, sinRetencion: false }
  const calcular = (o = opciones, ficha: typeof ficha78 | null = ficha78, pagos: Record<string, number> = { 'ERP-FC-pi1': 1210000 }) =>
    calcularOrdenDePagoMotor('P-30626535697', '2027-01-05', pagos, pendientesProveedor, ficha, o)

  it('pide la sugerencia RG 830 al motor con el régimen de la ficha y arma el total a pagar', async () => {
    motor.motorRetGanancias.mockResolvedValue(sugerencia)
    const { calc, regimenTexto } = await calcular()
    expect(motor.motorRetGanancias).toHaveBeenCalledWith({ party: 'P-30626535697', date: '2027-01-05', applications: [{ document: 'ERP-FC-pi1', amount: 121000000 }], regime: '78' })
    expect(calc.retencion).toMatchObject({ regimen: '78', baseEstePago: 1000000, baseAcumulada: 1000000, retencion: 15520, importe: 15520, minimoNoSujeto: 224000, alicuota: 0.02, corregida: false })
    expect(calc).toMatchObject({ totalFacturas: 1210000, totalAPagar: 1194480 })
    expect(calc.aplicaciones[0]).toMatchObject({ idFactura: 'ERP-FC-pi1', nroFactura: 'A00031-00293139', neto: 1000000 })
    // Los avisos genéricos del motor no se muestran
    expect(calc.avisos).toEqual([])
    expect(regimenTexto).toBe(sugerencia.regime)
  })

  it('con pagos previos en el mes: el aviso del acumulado va en pesos, no en centavos', async () => {
    motor.motorRetGanancias.mockResolvedValue({
      ...sugerencia,
      priorBase: 5578844028,
      priorRetained: 111128881,
      warnings: [...sugerencia.warnings, 'Acumulado del mes con este proveedor: base previa 5578844028 y retenido previo del régimen 111128881 (centavos); la sugerencia descuenta lo ya retenido.'],
    })
    const { calc } = await calcular()
    expect(calc.avisos).toEqual(['Este mes ya hubo pagos a este proveedor: base acumulada $ 55.788.440,28 y retenido $ 1.111.288,81. La retención de este pago ya descuenta lo retenido antes.'])
  })

  it('retención corregida a mano y "no retener"', async () => {
    motor.motorRetGanancias.mockResolvedValue(sugerencia)
    const manual = await calcular({ retencionManual: 10000, sinRetencion: false })
    expect(manual.calc.retencion).toMatchObject({ importe: 10000, corregida: true })
    expect(manual.calc.totalAPagar).toBe(1200000)
    const sin = await calcular({ retencionManual: null, sinRetencion: true })
    expect(sin.calc.retencion).toBeNull()
    expect(sin.calc.totalAPagar).toBe(1210000)
    expect(sin.calc.avisos.join(' ')).toMatch(/se eligió no retener/)
  })

  it('si el motor no puede calcular, pide la retención a mano (y con ella sigue)', async () => {
    motor.motorRetGanancias.mockRejectedValue(new MotorError('El pago previo X no tiene concepto/base RG 830', 400))
    await expect(calcular()).rejects.toMatchObject({ codigo: 'RETENCION_MANUAL' })
    const conManual = await calcular({ retencionManual: 5000, sinRetencion: false })
    expect(conManual.calc.retencion?.importe).toBe(5000)
    expect(conManual.calc.avisos.join(' ')).toMatch(/se usa la puesta a mano/)
  })

  it('proveedor sin régimen cargado: no retiene y avisa', async () => {
    const { calc } = await calcular(opciones, null)
    expect(motor.motorRetGanancias).not.toHaveBeenCalled()
    expect(calc.retencion).toBeNull()
    expect(calc.avisos.join(' ')).toMatch(/no tiene régimen de Ganancias cargado/)
  })

  it('no deja pagar una factura en dólares, una que ya no está o más que el saldo', async () => {
    await expect(calcular(opciones, ficha78, { 'ERP-FC-pi2': 100 })).rejects.toThrow(/dólares/)
    await expect(calcular(opciones, ficha78, { 'ERP-FC-zzz': 100 })).rejects.toThrow(/ya no figura impaga/)
    await expect(calcular(opciones, ficha78, { 'ERP-FC-pi1': 1210000.01 })).rejects.toThrow(/el saldo es/)
  })
})

describe('registro de pagos en el motor', () => {
  beforeEach(() => {
    motor.motorPendientes.mockResolvedValue(pendientesProveedor)
    motor.motorFicha.mockResolvedValue(ficha78)
    motor.motorRetGanancias.mockResolvedValue(sugerencia)
    motor.motorChequeras.mockResolvedValue(CHEQUERAS)
    db.compras.push({ id: 'pi1', supplierId: 'prov1', colppyInvoiceId: 'ERP-FC-pi1', status: 'APPROVED', balance: 1210000 })
  })

  it('preparar: régimen, impagas y bancos del motor con la forma del formulario', async () => {
    const p = await prepararOrdenDePagoMotor('prov1', hoyAr(), 'santiago@val-ar.com.ar')
    expect(motor.motorAsegurarTercero).toHaveBeenCalledWith({ id: 'P-30626535697', kind: 'SUPPLIER', name: 'GENEBRE ARGENTINA SA', tax_id: '30-62653569-7' }, 'santiago@val-ar.com.ar')
    expect(p.proveedor).toMatchObject({ id: 'prov1', colppyId: 'P-30626535697', regimen: { tipo: '78' } })
    expect(p.bancos.map((b) => [b.nombre, b.medio])).toEqual([['Banco Galicia', 'Transferencia'], ['Mercado Pago', 'Transferencia'], ['Tarjeta Galicia', 'Tarjeta de Crédito']])
    expect(p.impagas).toHaveLength(2)
    expect(p.altasHabilitadas).toBe(true)
  })

  it('facturas adeudadas del panel: lee del motor sin dar de alta el tercero', async () => {
    const r = await facturasAdeudadasMotor('prov1')
    expect(motor.motorPendientes).toHaveBeenCalledWith('P-30626535697')
    expect(motor.motorAsegurarTercero).not.toHaveBeenCalled()
    expect(r.colppyId).toBe('P-30626535697')
    expect(r.impagas).toHaveLength(2)
    expect(r.saldo).toBe(Math.round(Number(pendientesProveedor.balance)) / 100)
  })

  it('facturas adeudadas del panel: un proveedor que el motor no conoce no debe nada', async () => {
    const { MotorError } = await import('@/lib/motor/cliente')
    motor.motorPendientes.mockRejectedValue(new MotorError('Tercero inexistente', 400))
    expect(await facturasAdeudadasMotor('prov1')).toEqual({ colppyId: 'P-30626535697', impagas: [], saldo: 0 })
  })

  it('registra con el número de OP del motor, guarda como hoy y actualiza el saldo del proveedor', async () => {
    motor.motorStage.mockResolvedValue({ estado: 'OK', id: `ERP-OP-${CLAVE}`, duplicada: false, numero: '0001-00000001', avisos: null })
    const r = await registrarOrdenDePagoMotor(pedidoPago(), { id: 'u1', email: 'santiago@val-ar.com.ar' })
    expect(r).toMatchObject({ estado: 'REGISTRADA', numero: '0001-00000001', colppyPaymentId: `ERP-OP-${CLAVE}`, totalPagado: 1194480 })
    const [op, actor] = motor.motorStage.mock.calls[0]
    expect(actor).toBe('santiago@val-ar.com.ar')
    expect(op.data).toMatchObject({ party: 'P-30626535697', incomeTaxRegime: '78', retentions: [{ kind: 'RET_GCIAS', amount: 1552000 }], media: [{ kind: 'TRANSFERENCIA', bank: 'GALICIA-ARS', amount: 119448000 }] })
    expect(db.ordenes[0]).toMatchObject({ status: 'REGISTRADA', colppySupplierId: 'P-30626535697', invoicesTotal: 1210000, retentionRegime: '78', retentionAmount: 15520, totalPaid: 1194480 })
    expect(db.ordenes[0].colppyRequest.motor.kind).toBe('paymentOrder')
    expect(db.apps[0]).toMatchObject({ colppyInvoiceId: 'ERP-FC-pi1', amount: 1210000, netAmount: 1000000 })
    expect(db.proveedores[0].balance).toBe(2710000)
  })

  it('e-cheq propio: va con la chequera del banco y queda guardado el número', async () => {
    motor.motorStage.mockResolvedValue({ estado: 'OK', id: 'x', duplicada: false, numero: '0001-00000002', avisos: null })
    await registrarOrdenDePagoMotor(pedidoPago({ medios: [{ cuenta: 'Banco Galicia', importe: 1194480, cheque: { numero: '713', fecha: hoyAr() } }] }), { id: 'u1' })
    expect(motor.motorStage.mock.calls[0][0].data.media).toEqual([{ kind: 'CHEQUE_PROPIO', checkbook: 'CHQ-GAL', due: hoyAr(), amount: 119448000, number: '713' }])
    expect(db.medios[0]).toMatchObject({ method: 'Echeqs', accountName: 'Banco Galicia', chequeNumber: '00000713' })
  })

  it('sin respuesta clara → INCIERTO; el rechazo → ERROR sin número', async () => {
    motor.motorStage.mockResolvedValueOnce({ estado: 'INCIERTO', error: 'timeout' })
    expect((await registrarOrdenDePagoMotor(pedidoPago(), { id: 'u1' })).estado).toBe('INCIERTO')
    db.ordenes.length = 0
    motor.motorStage.mockResolvedValueOnce({ estado: 'RECHAZADO', error: 'Los medios de pago no coinciden' })
    const r = await registrarOrdenDePagoMotor(pedidoPago(), { id: 'u1' })
    expect(r).toMatchObject({ estado: 'ERROR', numero: null })
  })

  it('los medios que no cuadran con el total a pagar no llegan al motor', async () => {
    await expect(registrarOrdenDePagoMotor(pedidoPago({ medios: [{ cuenta: 'Banco Galicia', importe: 1210000 }] }), { id: 'u1' })).rejects.toMatchObject({ codigo: 'VALIDACION' })
    expect(motor.motorStage).not.toHaveBeenCalled()
    expect(db.ordenes[0].status).toBe('ERROR')
  })
})

// ── Compras ─────────────────────────────────────────────────────────────────
const compra = (extra: Partial<CompraErp> = {}): CompraErp => ({
  id: 'pi1',
  invoiceNumber: 'A00031-00293139',
  invoiceType: 'FA',
  invoiceDate: new Date('2027-01-04T00:00:00Z'),
  dueDate: new Date('2027-02-03T00:00:00Z'),
  currency: 'ARS',
  exchangeRate: 1,
  netAmount: 105000,
  notTaxedAmount: 0,
  exemptAmount: 0,
  taxAmount: 22050,
  total: 130200,
  supplierName: 'GENEBRE ARGENTINA SA',
  items: [
    { description: 'VALVULA ESFERA 1/2', quantity: 10, unitPrice: 10000, subtotal: 100000, taxRate: 21, product: { sku: '2025 04', name: 'VALVULA ESFERA 1/2' } },
    { description: 'Flete', quantity: 1, unitPrice: 5000, subtotal: 5000, taxRate: 21, colppyAccount: 'Fletes y Transporte ' },
  ],
  taxes: [{ rate: 21, taxAmount: 22050 }],
  perceptions: [
    { perceptionType: 'IIBB', jurisdiction: 'Buenos Aires', amount: 2100 },
    { perceptionType: 'IIBB', jurisdiction: 'CABA', amount: 1050 },
  ],
  ...extra,
})

describe('compra para el motor', () => {
  it('factura con artículo, gasto, IVA declarado y percepciones por jurisdicción', () => {
    const a = armarCompraMotor(compra(), 'P-30626535697')
    expect(a.operacion.id).toBe('ERP-FC-pi1')
    expect(a.operacion.kind).toBe('purchase')
    const d = a.operacion.data as Fila
    expect(d).toMatchObject({ party: 'P-30626535697', date: '2027-01-04', due: '2027-02-03', currency: 'ARS', rate: '1', reference: 'A00031-00293139', description: 'FC A00031-00293139 · GENEBRE ARGENTINA SA' })
    expect(d.lines).toEqual([
      { article: '2025 04', name: 'VALVULA ESFERA 1/2', vat: '21', quantity: 10000, price: 1000000, net: 10000000 },
      { account: '521127', name: 'Flete', vat: '21', quantity: 1000, price: 500000, net: 500000 },
    ])
    expect(d.taxes).toEqual([{ vat: '21', amount: 2205000 }])
    expect(d.extras.map((x: Fila) => x.kind)).toEqual(['PERC_IIBB', 'PERC_IIBB'])
    expect(d.extras.reduce((s: number, x: Fila) => s + x.amount, 0)).toBe(315000)
    expect(a.total).toBe(13020000)
    expect(a.avisos).toEqual([])
  })

  it('en dólares: moneda y tipo de cambio como texto', () => {
    const d = armarCompraMotor(compra({ currency: 'USD', exchangeRate: '1485.500000', perceptions: [], total: 127050 }), 'P-1').operacion.data as Fila
    expect(d).toMatchObject({ currency: 'USD', rate: '1485.5' })
  })

  it('centavos de redondeo de la cabecera se reparten en los renglones y el total cierra', () => {
    // 3 × 33,33 = 99,99 pero la factura dice neto 100,00
    const a = armarCompraMotor(
      compra({ items: [{ description: 'ART', quantity: 3, unitPrice: 33.33, subtotal: 99.99, taxRate: 21, product: { sku: 'A1' } }], netAmount: 100, taxAmount: 21, total: 121, taxes: [{ rate: 21, taxAmount: 21 }], perceptions: [] }),
      'P-1'
    )
    expect((a.operacion.data as Fila).lines[0].net).toBe(10000)
    expect(a.total).toBe(12100)
  })

  it('manda los datos fiscales para el Libro IVA Digital (tipo, punto de venta y número)', () => {
    expect((armarCompraMotor(compra(), 'P-1').operacion.data as Fila).fiscal).toEqual({ docType: 1, pointOfSale: 31, number: '293139' })
    expect((armarCompraMotor(compra({ notTaxedAmount: 1000, total: 131200 }), 'P-1').operacion.data as Fila).fiscal).toEqual({ docType: 1, pointOfSale: 31, number: '293139', operation: 'N' })
    expect(fiscalCompra('A00032-00020956', 'NC', false)).toEqual({ docType: 3, pointOfSale: 32, number: '20956' })
    expect(fiscalCompra('B0004-00000012', 'ND', false)).toEqual({ docType: 7, pointOfSale: 4, number: '12' })
    expect(fiscalCompra('C00002-00008109', 'FC', false)).toEqual({ docType: 11, pointOfSale: 2, number: '8109' })
    // Sin letra o con formato raro no se inventa: la compra se registra y el Libro IVA lo avisa
    expect(fiscalCompra('25040-57708200', 'FC', false)).toBeNull()
    expect(fiscalCompra('FACTURA 12', 'FC', false)).toBeNull()
  })

  it('no gravado solo en la cabecera va como concepto NO_GRAVADO', () => {
    const a = armarCompraMotor(compra({ notTaxedAmount: 1000, total: 131200 }), 'P-1')
    expect((a.operacion.data as Fila).extras).toContainEqual({ kind: 'NO_GRAVADO', amount: 100000 })
    expect(a.total).toBe(13120000)
  })

  it('frena un renglón sin artículo ni cuenta, una alícuota rara y un total que no cierra', () => {
    expect(() => armarCompraMotor(compra({ items: [{ description: 'Suelto', quantity: 1, unitPrice: 105000, subtotal: 105000, taxRate: 21 }] }), 'P-1')).toThrow(/no está vinculado a un artículo/)
    expect(() => armarCompraMotor(compra({ items: [{ description: 'X', quantity: 1, unitPrice: 105000, subtotal: 105000, taxRate: 5, product: { sku: 'A' } }] }), 'P-1')).toThrow(/alícuota de IVA no admitida/)
    expect(() => armarCompraMotor(compra({ total: 150000 }), 'P-1')).toThrow(CompraMotorError)
    expect(() => armarCompraMotor(compra({ taxes: [{ rate: 21, taxAmount: 30000 }], taxAmount: 30000, total: 138150 }), 'P-1')).toThrow(/no coincide con el de los renglones/)
  })

  it('nota de crédito con factura de origen en el motor: purchaseCredit sobre ese documento', () => {
    const nc = compra({ id: 'nc1', invoiceType: 'NC', invoiceNumber: 'A00032-00020956', description: 'Nota de crédito por devolución - Ref: A00031-00293139', items: [compra().items[0]], netAmount: 100000, taxAmount: 21000, total: 121000, taxes: [{ rate: 21, taxAmount: 21000 }], perceptions: [] })
    const a = armarCompraMotor(nc, 'P-30626535697', { documentoOrigen: 'ERP-FC-pi1', conDevolucion: true })
    expect(a.operacion).toMatchObject({ id: 'ERP-FC-nc1', kind: 'purchaseCredit' })
    expect(a.operacion.data).toMatchObject({ document: 'ERP-FC-pi1', date: '2027-01-04', reference: 'A00032-00020956', restock: true, taxes: [{ vat: '21', amount: 2100000 }] })
    expect((a.operacion.data as Fila).party).toBeUndefined()
  })

  it('nota de crédito sin factura de origen: solo con renglones de cuenta', () => {
    const base = { id: 'nc2', invoiceType: 'NC', invoiceNumber: 'A00032-00020957', netAmount: 5000, taxAmount: 1050, total: 6050, taxes: [{ rate: 21, taxAmount: 1050 }], perceptions: [] }
    expect(() => armarCompraMotor(compra({ ...base, items: [{ ...compra().items[0], quantity: 0.5, subtotal: 5000 }] }), 'P-1')).toThrow(/factura de origen no está en el sistema contable/)
    const a = armarCompraMotor(compra({ ...base, items: [compra().items[1]] }), 'P-30626535697')
    expect(a.operacion.data).toMatchObject({ party: 'P-30626535697', currency: 'ARS', restock: false, lines: [{ account: '521127' }] })
  })

  it('nota de débito: purchase con debit y sin artículos', () => {
    const base = { invoiceType: 'ND', netAmount: 5000, taxAmount: 1050, total: 6050, taxes: [{ rate: 21, taxAmount: 1050 }], perceptions: [] }
    expect((armarCompraMotor(compra({ ...base, items: [compra().items[1]] }), 'P-1').operacion.data as Fila).debit).toBe(true)
    expect(() => armarCompraMotor(compra({ ...base, items: [{ ...compra().items[0], quantity: 0.5, subtotal: 5000 }] }), 'P-1')).toThrow(/no mueve stock/)
  })
})

describe('enviar una compra al motor', () => {
  const fila = (extra: Fila = {}) => ({ ...compra(), supplierId: 'prov1', supplier: db.proveedores[0], colppyInvoiceId: null, colppySyncedAt: null, requiresReview: false, reviewReason: null, ...extra })
  beforeEach(() => motor.motorPendientes.mockResolvedValue({ ...pendientesProveedor, balance: 13020000 }))

  it('asegura el proveedor, registra y guarda el id del motor y la fecha en los campos existentes', async () => {
    db.compras.push(fila())
    motor.motorStage.mockResolvedValue({ estado: 'OK', id: 'ERP-FC-pi1', duplicada: false, numero: null, avisos: null })
    const r = await enviarCompraAlMotor('pi1', { email: 'santiago@val-ar.com.ar' })
    expect(motor.motorAsegurarTercero).toHaveBeenCalledWith({ id: 'P-30626535697', kind: 'SUPPLIER', name: 'GENEBRE ARGENTINA SA', tax_id: '30-62653569-7' }, 'santiago@val-ar.com.ar')
    expect(motor.motorStage.mock.calls[0][0]).toMatchObject({ id: 'ERP-FC-pi1', kind: 'purchase' })
    expect(r).toMatchObject({ success: true, colppyInvoiceId: 'ERP-FC-pi1', iibbIncluido: true, iibbTotal: '3150.00', iibbJurisdicciones: 2 })
    expect(r.message).toMatch(/registrada en el sistema contable/)
    expect(db.compras[0].colppyInvoiceId).toBe('ERP-FC-pi1')
    expect(db.compras[0].colppySyncedAt).toBeInstanceOf(Date)
    expect(db.proveedores[0].balance).toBe(130200)
  })

  it('no reenvía una ya enviada, ni una que requiere revisión', async () => {
    db.compras.push(fila({ colppyInvoiceId: 'ERP-FC-pi1' }))
    await expect(enviarCompraAlMotor('pi1', {})).rejects.toThrow(/ya está registrada/)
    db.compras[0] = fila({ requiresReview: true })
    await expect(enviarCompraAlMotor('pi1', {})).rejects.toMatchObject({ status: 409 })
    expect(motor.motorStage).not.toHaveBeenCalled()
  })

  it('rechazo → error claro y la factura queda sin marcar; incierto → se puede reenviar', async () => {
    db.compras.push(fila())
    motor.motorStage.mockResolvedValueOnce({ estado: 'RECHAZADO', error: 'Ya existe la factura A00031-00293139 de este proveedor' })
    await expect(enviarCompraAlMotor('pi1', {})).rejects.toThrow(/Ya existe la factura/)
    expect(db.compras[0].colppyInvoiceId).toBeNull()
    motor.motorStage.mockResolvedValueOnce({ estado: 'INCIERTO', error: 'timeout' })
    await expect(enviarCompraAlMotor('pi1', {})).rejects.toMatchObject({ status: 502 })
    expect(db.compras[0].colppyInvoiceId).toBeNull()
  })

  it('si el motor ya la tenía (corte de red), la marca como enviada', async () => {
    db.compras.push(fila())
    motor.motorStage.mockResolvedValue({ estado: 'INCIERTO', error: 'timeout' })
    motor.motorOperacion.mockResolvedValue({ id: 'ERP-FC-pi1', kind: 'purchase', status: 'CONFIRMED', date: '2027-01-04', party: 'P-30626535697' })
    const r = await enviarCompraAlMotor('pi1', {})
    expect(r.success).toBe(true)
    expect(db.compras[0].colppyInvoiceId).toBe('ERP-FC-pi1')
  })
})
