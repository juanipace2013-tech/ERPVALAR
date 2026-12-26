import { describe, it, expect, vi, beforeEach, beforeAll, afterAll, afterEach } from 'vitest'

/**
 * Interruptor del registro en Colppy (COLPPY_REGISTRO, src/lib/colppy-registro.ts).
 *
 *  - PRENDIDO (default): todo como siempre. Estos tests FIJAN ese
 *    comportamiento: sesión, búsqueda del cliente, idItem y alta en Colppy.
 *  - APAGADO (COLPPY_REGISTRO=0): se emite con los datos del ERP y NO sale ni
 *    una llamada a Colppy; la factura queda NO_APLICA con el detalle guardado.
 *
 * sendQuoteToColppy, el reintento y la NC son los REALES contra un Colppy
 * falso (fetch falso que registra cada llamada). Prisma en memoria.
 */

process.env.TZ = 'America/Argentina/Buenos_Aires'

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- filas falsas de Prisma, sin tipar a propósito
type Fila = Record<string, any>

const tablas = vi.hoisted(() => ({
  invoices: new Map<string, Fila>(),
  facturas: new Map<string, Fila>(),
  customers: new Map<string, Fila>(),
  products: [] as Fila[],
}))

const db = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type F = Record<string, any>
  const cmp = (v: unknown) => (v instanceof Date ? v.getTime() : Number(v))
  function cumple(row: F, where: F): boolean {
    return Object.entries(where).every(([k, c]) => {
      if (k === 'OR') return (c as F[]).some((w) => cumple(row, w))
      const v = row[k]
      if (c !== null && typeof c === 'object' && !(c instanceof Date)) {
        if ('in' in c && !(c.in as unknown[]).includes(v)) return false
        if ('lt' in c && !(cmp(v) < cmp(c.lt))) return false
        return true
      }
      return v === c
    })
  }
  const guardado = (data: F): F =>
    Object.fromEntries(
      Object.entries(data).map(([k, v]) => [k, v !== null && typeof v === 'object' && ['JsonNull', 'DbNull'].includes((v as object).constructor?.name) ? null : v])
    )
  let seq = 0
  const invoice = {
    findUnique: vi.fn(async ({ where }: F) => {
      const i = tablas.invoices.get(where.id)
      if (!i) return null
      return {
        ...i,
        customer: tablas.customers.get(i.customerId),
        facturaDirecta: Array.from(tablas.facturas.values()).find((f) => f.invoiceId === i.id) ?? null,
        relatedInvoices: [],
        items: [],
        cotizacionFactura: null,
        quote: null,
      }
    }),
    create: vi.fn(async ({ data }: F) => {
      const { items: _items, ...resto } = data
      const fila = { id: `NC${++seq}`, ...guardado(resto) }
      tablas.invoices.set(fila.id, fila)
      return fila
    }),
    update: vi.fn(async ({ where, data }: F) => Object.assign(tablas.invoices.get(where.id)!, guardado(data), { updatedAt: new Date() })),
    updateMany: vi.fn(async ({ where, data }: F) => {
      const is = Array.from(tablas.invoices.values()).filter((i) => cumple(i, where))
      for (const i of is) Object.assign(i, guardado(data), { updatedAt: new Date() })
      return { count: is.length }
    }),
  }
  const prisma: F = {
    product: {
      findMany: vi.fn(async ({ where }: F) => tablas.products.filter((p) => (where.sku.in as string[]).includes(p.sku) && p.colppyItemId != null)),
    },
    cotizacionFactura: { updateMany: vi.fn(async () => ({ count: 0 })) },
    mlOrderInvoice: { deleteMany: vi.fn(async () => ({ count: 0 })) },
    customer: { update: vi.fn(async ({ where, data }: F) => Object.assign(tablas.customers.get(where.id)!, data)) },
    facturaDirecta: {
      findUnique: vi.fn(async ({ where }: F) => Array.from(tablas.facturas.values()).find((f) => f.invoiceId === where.invoiceId) ?? null),
    },
    invoice,
  }
  prisma.$transaction = vi.fn(async (fn: (tx: F) => Promise<unknown>) => fn(prisma))
  return prisma
})

const arca = vi.hoisted(() => ({ emitirComprobante: vi.fn() }))

vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock('@/lib/arca/config', () => ({
  isArcaConfigured: () => true,
  getArcaConfig: () => ({ cuit: '30715373579', env: 'homo', puntoVenta: 7, fceMontoMinimo: 1e12, cbu: null }),
}))
vi.mock('@/lib/arca/emitir', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/arca/emitir')>()),
  emitirComprobante: arca.emitirComprobante,
}))
vi.mock('@/lib/sharepoint/facturas-emitidas', () => ({ archivarFacturaEnSharePointBg: vi.fn() }))

import { colppyRegistroActivo } from '@/lib/colppy-registro'
import { EmisionExternaError, sendQuoteToColppy, type ColppyInvoicePayload, type EmisionExternaDatos } from '@/lib/colppy'
import { reintentarAltaColppy } from '@/lib/facturacion/emision-arca'
import { NotaCreditoError, emitirNotaCredito, obtenerLineasNcUnidades } from '@/lib/facturacion/nota-credito-arca'
import { colppyHabilitado, registrarFacturaDirectaEnColppy, type PedidoFacturaDirectaGuardado } from '@/lib/facturacion/factura-directa'
import { cotizacionFacturadaWhere, historialWhereSinColppy } from '@/lib/facturacion/historial-filtro'
import { puedeReintentarColppy, etiquetaColppyAsociado } from '@/lib/facturacion/factura-directa-ui'
import { syncStockForSkusFireAndForget } from '@/lib/colppy-inventory'
import { logger } from '@/lib/logger'

// ---------------------------------------------------------------------------
// Colppy falso: registra TODA llamada a la red
// ---------------------------------------------------------------------------

const colppy = { llamadas: [] as Array<{ op: string; params: Fila }> }
const ops = () => colppy.llamadas.map((l) => l.op)

beforeAll(() => {
  process.env.COLPPY_USER = 'test'
  process.env.COLPPY_PASSWORD = 'test'
  process.env.COLPPY_ID_EMPRESA = '1'
  process.env.COLPPY_ALMACEN = 'ALM1'
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { body: string }) => {
      if (url !== 'https://login.colppy.com/lib/frontera2/service.php') throw new Error(`Red bloqueada en tests: ${url}`)
      const body = JSON.parse(init.body)
      const op = `${body.service.provision}/${body.service.operacion}`
      colppy.llamadas.push({ op, params: body.parameters })
      let resp: unknown
      if (op === 'Usuario/iniciar_sesion') resp = { response: { data: { claveSesion: 'S1' } } }
      else if (op === 'Cliente/listar_cliente')
        resp = { response: { data: [{ idCliente: '77', RazonSocial: 'EMPRESA SA', CUIT: body.parameters.filter[0].value, idCondicionPago: '45' }] } }
      else if (op === 'Inventario/listar_itemsinventario') resp = { response: { data: [{ idItem: '901' }] } }
      else if (op === 'FacturaVenta/alta_facturaventa') resp = { response: { success: true, idfactura: '555' } }
      else throw new Error(`Colppy: operación inesperada ${op}`)
      return new Response(JSON.stringify(resp), { status: 200 })
    })
  )
})
afterAll(() => vi.unstubAllGlobals())

const ISSUE = new Date(2026, 11, 28, 15, 30)

function pedido(): PedidoFacturaDirectaGuardado {
  return {
    version: 1,
    customerId: 'CUS1',
    cliente: { name: 'EMPRESA SA', cuit: '30-71111111-1', taxCondition: 'RESPONSABLE_INSCRIPTO', fceObligado: false },
    moneda: 'ARS',
    tipoCambio: null,
    condicionPago: 'a 30 Dias',
    preciosConIva: false,
    documentoReceptorB: null,
    observaciones: null,
    confirmaciones: ['EMISION_IRREVERSIBLE'],
    letra: 'A',
    esFce: false,
    receptor: { docTipo: 80, docNro: '30711111111', condicionIvaId: 1 },
    totales: { neto: 1000, iva: 210, total: 1210, totalArs: 1210 },
    fechaFactura: '2026-12-28',
    fechaVto: '2027-01-27',
    ml: null,
    lineas: [
      { productId: 'P1', sku: 'VAL-1', descripcion: 'Válvula esférica 1"', cantidad: 2, precioUnitario: 400, comentario: null },
      { productId: null, sku: null, descripcion: 'Flete', cantidad: 1, precioUnitario: 200, comentario: null },
    ],
  }
}

function invoice(over: Fila = {}): Fila {
  return {
    id: 'INV1',
    invoiceNumber: 'A-0007-00000012',
    invoiceType: 'A',
    transactionType: 'SALE',
    status: 'AUTHORIZED',
    customerId: 'CUS1',
    quoteId: null,
    currency: 'ARS',
    exchangeRate: null,
    subtotal: 1000,
    taxAmount: 210,
    total: 1210,
    balance: 1210,
    issueDate: ISSUE,
    emitidaPor: 'ARCA',
    pointOfSale: 7,
    cbteTipo: 1,
    cbteNumero: 12,
    cae: '76000000000012',
    caeExpiration: new Date(2027, 0, 7),
    docTipo: 80,
    docNro: '30711111111',
    colppyId: null,
    colppySyncStatus: 'PENDIENTE',
    colppySyncError: null,
    colppyPayload: null,
    notes: 'Emitida por el ERP (ARCA). CAE 76000000000012. PENDIENTE de registrar en Colppy.',
    updatedAt: new Date(),
    ...over,
  }
}

/** Hook de emisión falso: "ARCA" autoriza siempre el 0007-00000012 */
function hookArca() {
  const pedidos: EmisionExternaDatos[] = []
  const hook = async (datos: EmisionExternaDatos) => {
    pedidos.push(datos)
    return { puntoVenta: 7, numero: 12, numeroFormateado: '0007-00000012', cbteTipo: 1, cae: '76000000000012', caeVencimiento: new Date(2027, 0, 7) }
  }
  return { hook, pedidos }
}

/** Cotización de EMPRESA SA: un artículo con id de Colppy guardado y otro sin */
const cotizacion = (over: Fila = {}) => ({
  id: 'Q1',
  quoteNumber: 'VAL-2026-9001',
  currency: 'ARS',
  exchangeRate: null,
  bonification: 0,
  pricesIncludeTax: false,
  customer: { name: 'EMPRESA SA', cuit: '30-71111111-1', taxCondition: 'RESPONSABLE_INSCRIPTO', paymentTerms: 30 as number | null },
  items: [
    { productName: 'Válvula esférica 1"', productSku: 'VAL-1', quantity: 2, unitPrice: 400 },
    { productName: 'Manómetro 63mm', productSku: 'MAN-SIN-ID', quantity: 1, unitPrice: 200 },
  ],
  ...over,
})

beforeEach(() => {
  vi.clearAllMocks()
  delete process.env.COLPPY_REGISTRO
  delete process.env.FACTURACION_REGISTRAR_COLPPY
  colppy.llamadas.length = 0
  tablas.invoices.clear()
  tablas.facturas.clear()
  tablas.customers.clear()
  tablas.products = [
    { sku: 'VAL-1', colppyItemId: 4321 },
    { sku: 'MAN-SIN-ID', colppyItemId: null },
  ]
  tablas.customers.set('CUS1', { id: 'CUS1', name: 'EMPRESA SA', cuit: '30-71111111-1', taxCondition: 'RESPONSABLE_INSCRIPTO', colppyId: null })
  tablas.invoices.set('INV1', invoice())
  arca.emitirComprobante.mockResolvedValue({
    ok: true,
    cbteTipo: 3,
    puntoVenta: 7,
    numero: 4,
    numeroFormateado: '0007-00000004',
    cae: '76000000000099',
    caeVencimiento: new Date(2027, 0, 7),
    fecha: ISSUE,
    observaciones: [],
  })
})
afterEach(() => {
  delete process.env.COLPPY_REGISTRO
  delete process.env.FACTURACION_REGISTRAR_COLPPY
})

// ---------------------------------------------------------------------------

describe('colppyRegistroActivo', () => {
  it('sin la variable (default) está PRENDIDO', () => {
    expect(colppyRegistroActivo()).toBe(true)
  })
  it.each(['1', 'true', 'on', '', '  ', 'cualquier-cosa'])('COLPPY_REGISTRO=%j → prendido', (v) => {
    process.env.COLPPY_REGISTRO = v
    expect(colppyRegistroActivo()).toBe(true)
  })
  it.each(['0', 'false', 'FALSE', 'off', 'no', ' 0 '])('COLPPY_REGISTRO=%j → apagado', (v) => {
    process.env.COLPPY_REGISTRO = v
    expect(colppyRegistroActivo()).toBe(false)
  })
  it('la factura directa se apaga con el interruptor general o con el suyo', () => {
    expect(colppyHabilitado()).toBe(true)
    process.env.COLPPY_REGISTRO = '0'
    expect(colppyHabilitado()).toBe(false)
    delete process.env.COLPPY_REGISTRO
    process.env.FACTURACION_REGISTRAR_COLPPY = 'false'
    expect(colppyHabilitado()).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// PRENDIDO (default): nada cambia
// ---------------------------------------------------------------------------

describe('interruptor PRENDIDO (default): el circuito de siempre', () => {
  it('facturar: sesión, cliente y artículo en Colppy, CAE y alta de la factura aprobada', async () => {
    const { hook, pedidos } = hookArca()
    const r = await sendQuoteToColppy({ action: 'factura-cuenta-corriente', emisionExterna: hook }, cotizacion())

    expect(ops()).toEqual(['Usuario/iniciar_sesion', 'Cliente/listar_cliente', 'Inventario/listar_itemsinventario', 'FacturaVenta/alta_facturaventa'])
    expect(r).toMatchObject({ success: true, facturaId: '555', facturaNumber: '0007-00000012', customerPaymentTermsDays: 45 })
    expect(r.colppyOmitido).toBeUndefined()
    // La condición de pago es la del cliente EN COLPPY (45), no la del ERP (30)
    expect(pedidos).toHaveLength(1)
    expect(pedidos[0]).toMatchObject({ tipoFactura: 'A', netoGravado: 1000, totalIVA: 210, totalFactura: 1210, idCondicionPago: 'a 45 Dias' })
    const p = r.colppyInvoicePayload!
    expect(p).toMatchObject({ idCliente: '77', estado: 'Aprobada', nroFactura1: '0007', nroFactura2: '00000012', idCondicionPago: 'a 45 Dias' })
    // idItem: el guardado en el ERP y, para el que no lo tiene, el que devuelve Colppy
    expect(p.items.map((i) => i.idItem)).toEqual([4321, 901])
    // Lo que se mandó a Colppy es ese mismo payload
    const alta = colppy.llamadas.find((l) => l.op === 'FacturaVenta/alta_facturaventa')!
    expect(alta.params).toMatchObject({ idCliente: '77', nroFactura2: '00000012' })
  })

  it('sin emisión propia: borrador en Colppy, como siempre', async () => {
    const r = await sendQuoteToColppy({ action: 'factura-cuenta-corriente' }, cotizacion())
    expect(r).toMatchObject({ success: true, facturaId: '555' })
    expect(ops()).toContain('FacturaVenta/alta_facturaventa')
  })

  it('reintento: reenvía a Colppy el payload guardado', async () => {
    tablas.invoices.set('INV1', invoice({ colppyPayload: { idCliente: '77', items: [] } }))
    const r = await reintentarAltaColppy('INV1')
    expect(r).toMatchObject({ ok: true, colppyId: '555' })
    expect(ops()).toContain('FacturaVenta/alta_facturaventa')
    expect(tablas.invoices.get('INV1')).toMatchObject({ colppyId: '555', colppySyncStatus: 'OK' })
  })

  it('factura directa: se registra en Colppy', async () => {
    tablas.facturas.set('FD1', { id: 'FD1', invoiceId: 'INV1', mlPackId: null, pedido: pedido() })
    const r = await registrarFacturaDirectaEnColppy('INV1')
    expect(r).toMatchObject({ ok: true, estado: 'OK', colppyId: '555' })
    expect(ops()).toContain('FacturaVenta/alta_facturaventa')
  })

  it('NC sobre una factura sin registrar en Colppy y sin detalle: se rechaza (409) antes de ir a ARCA', async () => {
    const e = await emitirNotaCredito('INV1', { userId: 'U1', modo: 'TOTAL' }).catch((x) => x)
    expect(e).toBeInstanceOf(NotaCreditoError)
    expect(e.status).toBe(409)
    expect(arca.emitirComprobante).not.toHaveBeenCalled()
  })

  it('NC con detalle guardado: se emite y se registra en Colppy', async () => {
    const base = await sendQuoteToColppy({ action: 'factura-cuenta-corriente', emisionExterna: hookArca().hook }, cotizacion())
    tablas.invoices.set('INV1', invoice({ colppyId: '555', colppySyncStatus: 'OK', colppyPayload: base.colppyInvoicePayload }))
    colppy.llamadas.length = 0
    const r = await emitirNotaCredito('INV1', { userId: 'U1', modo: 'IMPORTE', netoParcial: 100 })
    expect(r).toMatchObject({ ok: true, colppyPendiente: false, colppyId: '555' })
    expect(ops()).toContain('FacturaVenta/alta_facturaventa')
    expect(tablas.invoices.get(r.invoiceId)).toMatchObject({ colppySyncStatus: 'OK', colppyId: '555' })
  })

  it('historial: cotizaciones con la marca de envío a Colppy', () => {
    expect(cotizacionFacturadaWhere(false)).toEqual({ colppySyncedAt: { not: null } })
  })
})

// ---------------------------------------------------------------------------
// APAGADO: ni una llamada a Colppy
// ---------------------------------------------------------------------------

describe('interruptor APAGADO (COLPPY_REGISTRO=0)', () => {
  beforeEach(() => {
    process.env.COLPPY_REGISTRO = '0'
  })
  afterEach(() => {
    // Ningún flujo abrió sesión ni mandó nada a Colppy
    expect(colppy.llamadas).toEqual([])
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  it('facturar: CAE con los datos del ERP, sin Colppy, y devuelve el detalle por renglón', async () => {
    const { hook, pedidos } = hookArca()
    const r = await sendQuoteToColppy({ action: 'factura-cuenta-corriente', emisionExterna: hook, fechaFactura: ISSUE }, cotizacion())

    expect(r).toMatchObject({ success: true, colppyOmitido: true, facturaNumber: '0007-00000012' })
    expect(r.facturaId).toBeUndefined()
    expect(r.emision).toMatchObject({ cae: '76000000000012', numero: 12 })
    // No hay dato de Colppy: no se pisa Customer.paymentTerms
    expect(r.customerPaymentTermsDays).toBeUndefined()
    // Mismos importes que con Colppy; la condición de pago es la del ERP (30 días)
    expect(pedidos).toHaveLength(1)
    expect(pedidos[0]).toMatchObject({ tipoFactura: 'A', netoGravado: 1000, totalIVA: 210, totalFactura: 1210, idCondicionPago: 'a 30 Dias' })
    expect(pedidos[0].fechaVto.getTime() - pedidos[0].fechaFactura.getTime()).toBe(30 * 24 * 3600 * 1000)

    const p = r.colppyInvoicePayload!
    expect(p).toMatchObject({ idCliente: '', nroFactura1: '0007', nroFactura2: '00000012', netoGravado: 1000, totalIVA: 210, totalFactura: 1210 })
    expect(p.items.map((i) => [i.Descripcion, i.Cantidad, i.ImporteUnitario])).toEqual([
      ['Válvula esférica 1"', 2, 400],
      ['Manómetro 63mm', 1, 200],
    ])
    // No se exige Product.colppyItemId: el que no lo tiene queda en 0 (no se busca en Colppy)
    expect(p.items.map((i) => i.idItem)).toEqual([4321, 0])
  })

  it('mismos importes prendido y apagado (Factura B con precios finales y bonificación)', async () => {
    const coti = cotizacion({ bonification: 3, pricesIncludeTax: true, customer: { name: 'PEREZ JUAN', cuit: '20-12345678-6', taxCondition: 'CONSUMIDOR_FINAL', paymentTerms: 0 } })
    const apagado = hookArca()
    await sendQuoteToColppy({ action: 'factura-contado', condicionPago: 'Contado', emisionExterna: apagado.hook }, coti)
    expect(colppy.llamadas).toEqual([])

    process.env.COLPPY_REGISTRO = '1'
    const prendido = hookArca()
    await sendQuoteToColppy({ action: 'factura-contado', condicionPago: 'Contado', emisionExterna: prendido.hook }, coti)
    const sinFechas = (d: EmisionExternaDatos) => ({ ...d, fechaFactura: null, fechaVto: null })
    expect(sinFechas(apagado.pedidos[0])).toEqual(sinFechas(prendido.pedidos[0]))

    // (para el afterEach: las llamadas de la mitad "prendida" no cuentan)
    colppy.llamadas.length = 0
    vi.mocked(globalThis.fetch).mockClear()
  })

  it('cliente sin condición de pago en el ERP: Contado', async () => {
    const { hook, pedidos } = hookArca()
    const coti = cotizacion()
    coti.customer.paymentTerms = null
    await sendQuoteToColppy({ action: 'factura-cuenta-corriente', emisionExterna: hook }, coti)
    expect(pedidos[0].idCondicionPago).toBe('Contado')
  })

  it('"remito + factura": emite la factura y no hace el remito de Colppy', async () => {
    const r = await sendQuoteToColppy({ action: 'remito-factura', emisionExterna: hookArca().hook }, cotizacion())
    expect(r).toMatchObject({ success: true, colppyOmitido: true })
    expect(r.remitoId).toBeUndefined()
  })

  it('"remito" solo (existe solo en Colppy): error claro, sin emitir nada', async () => {
    const { hook, pedidos } = hookArca()
    const r = await sendQuoteToColppy({ action: 'remito', emisionExterna: hook }, cotizacion())
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/registro en Colppy está apagado/)
    expect(pedidos).toHaveLength(0)
  })

  it('sin emisión propia (borrador para emitir en Colppy): error claro', async () => {
    const r = await sendQuoteToColppy({ action: 'factura-cuenta-corriente' }, cotizacion())
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/FACTURACION_EMISOR=arca/)
  })

  it('si ARCA rechaza, vuelve el error de ARCA (nada emitido)', async () => {
    const r = await sendQuoteToColppy(
      {
        action: 'factura-cuenta-corriente',
        emisionExterna: async () => {
          throw new EmisionExternaError('[10015] documento inválido')
        },
      },
      cotizacion()
    )
    expect(r).toMatchObject({ success: false, errorStage: 'arca', error: '[10015] documento inválido' })
    expect(r.emision).toBeUndefined()
  })

  it('reintento: no va a Colppy y deja la factura como estaba', async () => {
    tablas.invoices.set('INV1', invoice({ colppyPayload: { idCliente: '77', items: [] } }))
    const r = await reintentarAltaColppy('INV1')
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/apagado/)
    expect(tablas.invoices.get('INV1')).toMatchObject({ colppyId: null, colppySyncStatus: 'PENDIENTE', colppySyncError: null })
  })

  it('factura directa: no se registra ni se toma el registro', async () => {
    tablas.facturas.set('FD1', { id: 'FD1', invoiceId: 'INV1', mlPackId: null, pedido: pedido() })
    const r = await registrarFacturaDirectaEnColppy('INV1')
    expect(r).toMatchObject({ ok: false, estado: 'NO_APLICA' })
    expect(tablas.invoices.get('INV1')).toMatchObject({ colppyId: null, colppySyncStatus: 'PENDIENTE' })
  })

  it('NC sobre una factura que quedó sin registrar en Colppy y sin detalle: se emite igual, NO_APLICA', async () => {
    const r = await emitirNotaCredito('INV1', { userId: 'U1', modo: 'TOTAL' })
    expect(r).toMatchObject({ ok: true, esTotal: true, cae: '76000000000099', colppyPendiente: false, colppyId: null })
    expect(arca.emitirComprobante).toHaveBeenCalledTimes(1)
    expect(tablas.invoices.get(r.invoiceId)).toMatchObject({ transactionType: 'CREDIT_NOTE', colppySyncStatus: 'NO_APLICA', colppyPayload: null })
    expect(tablas.invoices.get('INV1')).toMatchObject({ status: 'CANCELLED' })
  })

  it('factura emitida con Colppy apagado: el detalle sirve para la NC por unidades, y la NC guarda el suyo', async () => {
    const base = await sendQuoteToColppy({ action: 'factura-cuenta-corriente', emisionExterna: hookArca().hook }, cotizacion())
    tablas.invoices.set('INV1', invoice({ colppySyncStatus: 'NO_APLICA', colppyPayload: base.colppyInvoicePayload }))

    const lineas = await obtenerLineasNcUnidades('INV1')
    expect(lineas?.lineas.map((l) => [l.descripcion, l.cantidadDisponible])).toEqual([
      ['Válvula esférica 1"', 2],
      ['Manómetro 63mm', 1],
    ])

    const r = await emitirNotaCredito('INV1', { userId: 'U1', modo: 'UNIDADES', unidades: [{ index: 0, cantidad: 1 }] })
    expect(r).toMatchObject({ ok: true, modo: 'UNIDADES', colppyPendiente: false, colppyId: null })
    // 1 válvula de 400 + IVA
    expect(arca.emitirComprobante.mock.calls[0][0].importes).toMatchObject({ netoGravado: 400, total: 484 })
    const nc = tablas.invoices.get(r.invoiceId)!
    expect(nc.colppySyncStatus).toBe('NO_APLICA')
    expect((nc.colppyPayload as ColppyInvoicePayload).items.map((i) => [i.Descripcion, i.Cantidad])).toEqual([['Válvula esférica 1"', 1]])
  })

  it('después de facturar no se va a buscar stock a Colppy', async () => {
    syncStockForSkusFireAndForget(['VAL-1', 'MAN-SIN-ID'], { quoteNumber: 'VAL-2026-9001', action: 'factura-cuenta-corriente' })
    await new Promise((r) => setTimeout(r, 10))
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('[STOCK_SYNC_POST_BILLING]'))
  })

  it('NO_APLICA no es un error en la pantalla: sin "Reintentar" y con etiqueta neutra', () => {
    expect(puedeReintentarColppy({ emitidaPor: 'ARCA', colppyId: null, colppySyncStatus: 'NO_APLICA' })).toBe(false)
    expect(etiquetaColppyAsociado('NO_APLICA')).toBe('No se registra en Colppy')
  })

  it('historial: marca de Colppy O factura vigente en el ERP', () => {
    const facturada = cotizacionFacturadaWhere(true)
    expect(facturada).toEqual({
      OR: [{ colppySyncedAt: { not: null } }, { facturas: { some: { estado: { notIn: ['ANULADA', 'ERROR_GUARDADO', 'NOTA_CREDITO'] } } } }],
    })
    const w = historialWhereSinColppy({ facturada, vendedorId: 'V1', clienteId: null, search: 'tenaris', dateFrom: '2027-01-04', dateTo: null })
    expect(w.AND[0]).toBe(facturada)
    expect(w.AND).toContainEqual({ salesPersonId: 'V1' })
    expect(JSON.stringify(w)).toContain('"purchaseOrderNumber":{"contains":"tenaris"')
    // El rango de fechas mira la fecha de la factura cuando no hay marca de Colppy
    const rango = w.AND[w.AND.length - 1] as { OR: Fila[] }
    expect(rango.OR[0]).toEqual({ colppySyncedAt: { gte: new Date('2027-01-04') } })
    expect(rango.OR[1]).toMatchObject({ colppySyncedAt: null, facturas: { some: { fecha: { gte: new Date('2027-01-04') } } } })
  })
})
