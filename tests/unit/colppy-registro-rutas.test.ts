import { describe, it, expect, vi, beforeEach, beforeAll, afterAll, afterEach } from 'vitest'

/**
 * Interruptor COLPPY_REGISTRO en las rutas: facturar desde el tablero
 * (/api/facturacion/generate-invoice) y desde la cotización
 * (/api/quotes/[id]/send-to-colppy), el buscador de clientes
 * (/api/colppy/clientes) y el alta de cliente (/api/clientes).
 *
 * Prendido (default) se FIJA el comportamiento de siempre; apagado, ninguna
 * ruta llama a Colppy. sendQuoteToColppy y el hook de ARCA son los reales:
 * Colppy es un fetch falso y ARCA un emitirComprobante falso. Prisma falso.
 */

process.env.TZ = 'America/Argentina/Buenos_Aires'

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- filas falsas de Prisma, sin tipar a propósito
type Fila = Record<string, any>

const estado = vi.hoisted(() => ({
  quote: null as Record<string, unknown> | null,
  clientes: [] as Record<string, unknown>[],
}))

const db = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type F = Record<string, any>
  const prisma: F = {
    quote: { findUnique: vi.fn(async () => estado.quote), update: vi.fn(async () => ({})) },
    quoteStatusHistory: { create: vi.fn(async () => ({})) },
    invoice: { create: vi.fn(async ({ data }: F) => ({ id: 'INV1', ...data })) },
    cotizacionFactura: { create: vi.fn(async () => ({})) },
    product: { findMany: vi.fn(async () => []) },
    activity: { create: vi.fn(async () => ({})) },
    customer: {
      update: vi.fn(async () => ({})),
      create: vi.fn(async ({ data }: F) => ({ id: 'CUSNEW', ...data })),
      findFirst: vi.fn(async ({ where }: F) => {
        const ids = (where.OR ?? []).flatMap((w: F) => [w.id, w.colppyId]).filter(Boolean)
        return estado.clientes.find((c) => ids.includes(c.id) || ids.includes(c.colppyId)) ?? null
      }),
      // (la búsqueda de clientes del exterior del buscador de Colppy no trae nada)
      findMany: vi.fn(async ({ where }: F = {}) => (where?.taxCondition === 'CLIENTE_EXTERIOR' ? [] : estado.clientes)),
      count: vi.fn(async () => estado.clientes.length),
    },
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => []),
  }
  prisma.$transaction = vi.fn(async (fn: (tx: F) => Promise<unknown>) => fn(prisma))
  return prisma
})

const arca = vi.hoisted(() => ({ emitirComprobante: vi.fn() }))
const stock = vi.hoisted(() => ({ syncStockForSkusFireAndForget: vi.fn() }))

vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock('@/auth', () => ({ auth: vi.fn(async () => ({ user: { id: 'U1', name: 'Test', email: 'test@example.com', role: 'ADMIN' } })) }))
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn() }))
vi.mock('@/lib/arca/config', () => ({
  isArcaConfigured: () => true,
  getArcaConfig: () => ({ cuit: '30715373579', env: 'homo', puntoVenta: 7, fceMontoMinimo: 1e12, cbu: null }),
}))
vi.mock('@/lib/arca/emitir', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/arca/emitir')>()),
  emitirComprobante: arca.emitirComprobante,
}))
vi.mock('@/lib/colppy-inventory', () => stock)
vi.mock('@/lib/comisiones/liquidacion', () => ({ sincronizarComisionesDeQuote: vi.fn(async () => undefined), MARCA_NC_SIN_PENDIENTE: '[x]' }))
vi.mock('@/lib/sharepoint/facturas-emitidas', () => ({ archivarFacturaEnSharePointBg: vi.fn() }))
vi.mock('@/lib/email/borrador-factura', () => ({ armarBorradorFacturaBg: vi.fn() }))

import { NextRequest } from 'next/server'
import { POST as generateInvoice } from '@/app/api/facturacion/generate-invoice/route'
import { POST as sendToColppy } from '@/app/api/quotes/[id]/send-to-colppy/route'
import { GET as buscarClientes, POST as refrescarClientes } from '@/app/api/colppy/clientes/route'
import { POST as altaCliente } from '@/app/api/clientes/route'
import { invalidateCustomerCache } from '@/lib/colppy/customer-cache'
import { clienteLocalAFormaBuscador } from '@/lib/clientes/buscador-local'

// ---------------------------------------------------------------------------
// Colppy falso
// ---------------------------------------------------------------------------

const colppy = { llamadas: [] as string[], clientes: [] as Fila[] }

beforeAll(() => {
  process.env.COLPPY_USER = 'test'
  process.env.COLPPY_PASSWORD = 'test'
  process.env.COLPPY_ID_EMPRESA = '1'
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { body: string }) => {
      if (url !== 'https://login.colppy.com/lib/frontera2/service.php') throw new Error(`Red bloqueada en tests: ${url}`)
      const body = JSON.parse(init.body)
      const op = `${body.service.provision}/${body.service.operacion}`
      colppy.llamadas.push(op)
      let resp: unknown
      if (op === 'Usuario/iniciar_sesion') resp = { result: { estado: 0 }, response: { success: true, data: { claveSesion: 'S1' } } }
      else if (op === 'Cliente/listar_cliente') {
        const filtro = body.parameters.filter?.[0]?.value
        const data = filtro ? [{ idCliente: '77', RazonSocial: 'EMPRESA SA', CUIT: filtro, idCondicionPago: '45' }] : body.parameters.start ? [] : colppy.clientes
        resp = { result: { estado: 0 }, response: { success: true, data } }
      } else if (op === 'Inventario/listar_itemsinventario') resp = { response: { data: [{ idItem: '901' }] } }
      else if (op === 'FacturaVenta/alta_facturaventa') resp = { response: { success: true, idfactura: '555' } }
      else throw new Error(`Colppy: operación inesperada ${op}`)
      return new Response(JSON.stringify(resp), { status: 200 })
    })
  )
})
afterAll(() => vi.unstubAllGlobals())

function cotizacion(): Fila {
  return {
    id: 'Q1',
    quoteNumber: 'VAL-2026-9001',
    status: 'ACCEPTED',
    currency: 'ARS',
    exchangeRate: 1,
    bonification: 0,
    pricesIncludeTax: false,
    notes: null,
    purchaseOrderNumber: null,
    colppyDeliveryNoteId: null,
    customerId: 'CUS1',
    salesPersonId: 'U1',
    customer: { id: 'CUS1', name: 'EMPRESA SA', cuit: '30-71111111-1', taxCondition: 'RESPONSABLE_INSCRIPTO', country: 'Argentina', paymentTerms: 30, fceObligado: false, fceTransmision: null },
    items: [
      {
        id: 'QI1',
        itemNumber: 1,
        isAlternative: false,
        productId: 'P1',
        product: { name: 'Válvula esférica 1"', sku: 'VAL-1' },
        description: null,
        manualSku: null,
        clientReference: null,
        quantity: 2,
        cantidadFacturada: 0,
        listPrice: 500,
        brandDiscount: 0,
        customerMultiplier: 1,
        unitPrice: 500,
        deliveryTime: null,
        additionals: [],
        invoiceItems: [],
      },
    ],
  }
}

const json = (url: string, body: unknown) =>
  new NextRequest(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

const facturarTablero = () =>
  generateInvoice(json('http://localhost/api/facturacion/generate-invoice', { quoteId: 'Q1', items: [{ quoteItemId: 'QI1', quantity: 2 }], action: 'factura-cuenta-corriente' }))
const facturarCotizacion = () =>
  sendToColppy(json('http://localhost/api/quotes/Q1/send-to-colppy', { action: 'factura-cuenta-corriente' }), { params: Promise.resolve({ id: 'Q1' }) })

const invoiceCreada = () => db.invoice.create.mock.calls[0][0].data as Fila
const actualizoPaymentTerms = () => db.customer.update.mock.calls.some((c: Fila[]) => 'paymentTerms' in c[0].data)

beforeEach(() => {
  vi.clearAllMocks()
  delete process.env.COLPPY_REGISTRO
  process.env.FACTURACION_EMISOR = 'arca'
  colppy.llamadas.length = 0
  colppy.clientes = [{ idCliente: '77', NombreFantasia: 'EMPRESA', RazonSocial: 'EMPRESA SA', CUIT: '30-71111111-1', idCondicionIva: '1', idCondicionPago: '45', Saldo: '1000' }]
  invalidateCustomerCache()
  estado.quote = cotizacion()
  estado.clientes = [
    {
      id: 'CUS1',
      colppyId: '77',
      name: 'EMPRESA',
      businessName: 'EMPRESA SA',
      cuit: '30-71111111-1',
      taxCondition: 'RESPONSABLE_INSCRIPTO',
      country: 'Argentina',
      taxIdExterior: null,
      address: 'Calle 1',
      city: 'Lanús',
      province: 'Buenos Aires',
      postalCode: '1824',
      phone: null,
      mobile: null,
      email: 'compras@empresa.example',
      balance: 2500.5,
      priceMultiplier: 1.2,
      paymentTerms: 30,
    },
  ]
  arca.emitirComprobante.mockResolvedValue({
    ok: true,
    cbteTipo: 1,
    puntoVenta: 7,
    numero: 12,
    numeroFormateado: '0007-00000012',
    cae: '76000000000012',
    caeVencimiento: new Date(2027, 0, 7),
    fecha: new Date(2026, 11, 28),
    observaciones: [],
  })
})
afterEach(() => {
  delete process.env.COLPPY_REGISTRO
  delete process.env.FACTURACION_EMISOR
})

// ---------------------------------------------------------------------------
// Facturar una cotización
// ---------------------------------------------------------------------------

describe.each([
  ['tablero (/api/facturacion/generate-invoice)', facturarTablero],
  ['cotización (/api/quotes/[id]/send-to-colppy)', facturarCotizacion],
])('facturar desde %s', (_nombre, facturar) => {
  it('PRENDIDO (default): CAE + alta en Colppy, factura OK y condición de pago traída de Colppy', async () => {
    const res = await facturar()
    const r = await res.json()
    expect(res.status).toBe(200)
    expect(r).toMatchObject({ success: true, facturaNumber: '0007-00000012', facturaId: '555', cae: '76000000000012', colppyPendiente: false, colppyRegistro: true })
    expect(r.message).toBe('Factura 0007-00000012 emitida (CAE 76000000000012) y registrada en Colppy')
    // (la sesión de Colppy queda cacheada entre facturas: el login puede no repetirse)
    expect(colppy.llamadas.filter((op) => op !== 'Usuario/iniciar_sesion')).toEqual(['Cliente/listar_cliente', 'Inventario/listar_itemsinventario', 'FacturaVenta/alta_facturaventa'])

    const inv = invoiceCreada()
    expect(inv).toMatchObject({ invoiceNumber: 'A-0007-00000012', status: 'AUTHORIZED', colppyId: '555', colppySyncStatus: 'OK', subtotal: 1000, taxAmount: 210, total: 1210, cae: '76000000000012' })
    expect(inv.colppyPayload).toMatchObject({ idCliente: '77', idCondicionPago: 'a 45 Dias' })
    expect(inv.notes).toMatch(/Registrada en Colppy \(555\)\./)
    // Como siempre: Customer.paymentTerms se pisa con el de Colppy (45)
    expect(db.customer.update).toHaveBeenCalledWith({ where: { id: 'CUS1' }, data: { paymentTerms: 45 } })
    expect(db.quote.update.mock.calls.at(-1)![0].data).toMatchObject({ status: 'CONVERTED', colppyInvoiceId: '555' })
    expect(stock.syncStockForSkusFireAndForget).toHaveBeenCalledTimes(1)
  })

  it('APAGADO: CAE con los datos del ERP, factura completa NO_APLICA y ni una llamada a Colppy', async () => {
    process.env.COLPPY_REGISTRO = '0'
    const res = await facturar()
    const r = await res.json()
    expect(res.status).toBe(200)
    expect(r).toMatchObject({ success: true, facturaNumber: '0007-00000012', cae: '76000000000012', colppyPendiente: false, colppyBorradorFce: false, colppyRegistro: false, invoiceId: 'INV1' })
    expect(r.message).toBe('Factura 0007-00000012 emitida (CAE 76000000000012)')
    expect(colppy.llamadas).toEqual([])
    expect(globalThis.fetch).not.toHaveBeenCalled()

    // A ARCA fue lo mismo que con Colppy prendido, con la condición de pago del ERP
    expect(arca.emitirComprobante).toHaveBeenCalledTimes(1)
    expect(arca.emitirComprobante.mock.calls[0][0]).toMatchObject({ letra: 'A', importes: { netoGravado: 1000, total: 1210 }, receptor: { docNro: '30711111111' } })

    const inv = invoiceCreada()
    expect(inv).toMatchObject({
      invoiceNumber: 'A-0007-00000012',
      status: 'AUTHORIZED',
      afipStatus: 'APPROVED',
      colppyId: null,
      colppySyncStatus: 'NO_APLICA',
      colppySyncError: null,
      subtotal: 1000,
      taxAmount: 210,
      total: 1210,
      cae: '76000000000012',
    })
    // El detalle por renglón se guarda igual (PDF y NC por unidades)
    expect(inv.colppyPayload).toMatchObject({ idCliente: '', idCondicionPago: 'a 30 Dias', totalFactura: 1210 })
    expect(inv.colppyPayload.items).toHaveLength(1)
    expect(inv.colppyPayload.items[0]).toMatchObject({ Descripcion: 'Válvula esférica 1"', Cantidad: 2, ImporteUnitario: 500 })
    expect(inv.notes).not.toMatch(/Colppy/)
    expect(inv.items.create).toHaveLength(1)
    // No se pisa la condición de pago del cliente
    expect(actualizoPaymentTerms()).toBe(false)
    // La cotización queda facturada igual (y aparece en el historial)
    const q = db.quote.update.mock.calls.at(-1)![0].data
    expect(q).toMatchObject({ status: 'CONVERTED' })
    expect(q.colppyInvoiceId).toBeUndefined()
    expect(db.cotizacionFactura.create.mock.calls[0][0].data).toMatchObject({ invoiceId: 'INV1', estado: 'EMITIDA', colppyInvoiceId: null })
  })

  it('APAGADO y ARCA rechaza: 422, nada guardado y nada en Colppy', async () => {
    process.env.COLPPY_REGISTRO = '0'
    arca.emitirComprobante.mockResolvedValue({ ok: false, cbteTipo: 1, puntoVenta: 7, numero: 12, errores: [{ Code: 10015, Msg: 'doc' }], mensaje: '[10015] doc' })
    const res = await facturar()
    expect(res.status).toBe(422)
    expect((await res.json()).error).toMatch(/ARCA rechazó la factura/)
    expect(db.invoice.create).not.toHaveBeenCalled()
    expect(colppy.llamadas).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Buscador de clientes
// ---------------------------------------------------------------------------

const buscar = (qs: string) => buscarClientes(new NextRequest(`http://localhost/api/colppy/clientes?${qs}`))

describe('buscador de clientes (/api/colppy/clientes)', () => {
  it('PRENDIDO (default): busca en la lista de Colppy', async () => {
    const r = await (await buscar('search=empresa&limit=20')).json()
    expect(colppy.llamadas).toContain('Cliente/listar_cliente')
    expect(r.customers).toHaveLength(1)
    expect(r.customers[0]).toMatchObject({ id: '77', colppyId: '77', name: 'EMPRESA', cuit: '30-71111111-1', paymentTermsDays: 45, saldo: 1000 })
    expect(r.origen).toBeUndefined()
  })

  it('APAGADO: busca en la tabla Customer del ERP, misma forma de datos, sin Colppy', async () => {
    process.env.COLPPY_REGISTRO = '0'
    const r = await (await buscar('search=30-71111111-1&limit=20')).json()
    expect(colppy.llamadas).toEqual([])
    expect(r).toMatchObject({ total: 1, origen: 'erp' })
    expect(r.customers[0]).toEqual({
      id: 'CUS1',
      colppyId: '77',
      name: 'EMPRESA',
      businessName: 'EMPRESA SA',
      cuit: '30-71111111-1',
      taxCondition: 'RESPONSABLE_INSCRIPTO',
      taxConditionDisplay: 'Responsable Inscripto',
      address: 'Calle 1',
      city: 'Lanús',
      province: 'Buenos Aires',
      postalCode: '1824',
      phone: '',
      mobile: '',
      email: 'compras@empresa.example',
      saldo: 2500.5,
      priceMultiplier: 1.2,
      paymentTerms: 'a 30 Días',
      paymentTermsDays: 30,
      searchText: '',
    })
    // Nombre, razón social, CUIT (con o sin guiones, vía customerIdsPorCuit) y mail
    const where = db.customer.findMany.mock.calls[0][0].where
    expect(Object.keys(where.AND[0].OR.reduce((a: Fila, o: Fila) => ({ ...a, ...o }), {}))).toEqual(['name', 'businessName', 'cuit', 'taxIdExterior', 'email'])
    expect(db.$queryRaw).toHaveBeenCalledTimes(1)
  })

  it('APAGADO: por id (ficha del cliente) y menos de 2 letras', async () => {
    process.env.COLPPY_REGISTRO = '0'
    expect((await (await buscar('id=77')).json()).customers[0]).toMatchObject({ id: 'CUS1', colppyId: '77' })
    expect((await (await buscar('id=CUS1')).json()).customers).toHaveLength(1)
    expect((await (await buscar('id=999')).json()).customers).toEqual([])
    expect(await (await buscar('search=e')).json()).toMatchObject({ customers: [], total: 1 })
    expect(colppy.llamadas).toEqual([])
  })

  it('APAGADO: "refrescar" no va a Colppy', async () => {
    process.env.COLPPY_REGISTRO = '0'
    expect(await (await refrescarClientes()).json()).toMatchObject({ success: true, total: 1, origen: 'erp' })
    expect(colppy.llamadas).toEqual([])
  })

  it('cliente sin datos opcionales: campos vacíos, Contado y multiplicador 1', () => {
    const c = clienteLocalAFormaBuscador({
      id: 'X',
      colppyId: null,
      name: 'JUAN',
      businessName: null,
      cuit: '20-12345678-6',
      taxCondition: null,
      address: null,
      city: null,
      province: null,
      postalCode: null,
      phone: null,
      mobile: null,
      email: null,
      balance: null,
      priceMultiplier: null,
      paymentTerms: null,
    })
    expect(c).toMatchObject({ colppyId: '', businessName: 'JUAN', taxCondition: '', saldo: 0, priceMultiplier: 1, paymentTerms: 'Contado', paymentTermsDays: 0 })
  })
})

// ---------------------------------------------------------------------------
// Alta de cliente
// ---------------------------------------------------------------------------

describe('alta de cliente (/api/clientes)', () => {
  const alta = () =>
    altaCliente(json('http://localhost/api/clientes', { name: 'PEREZ JUAN', cuit: '20-12345678-6', taxCondition: 'RESPONSABLE_INSCRIPTO', type: 'BUSINESS' }))

  beforeEach(() => {
    estado.clientes = []
  })

  it('PRENDIDO (default): lo busca o da de alta en Colppy y guarda el id', async () => {
    const res = await alta()
    expect(res.status).toBe(201)
    expect((await res.json()).colppy).toMatchObject({ ok: true, idCliente: '77', creado: false })
    expect(colppy.llamadas).toContain('Cliente/listar_cliente')
    expect(db.customer.update).toHaveBeenCalledWith({ where: { id: 'CUSNEW' }, data: { colppyId: '77' } })
  })

  it('APAGADO: el cliente queda solo en el ERP, sin llamar a Colppy', async () => {
    process.env.COLPPY_REGISTRO = '0'
    const res = await alta()
    expect(res.status).toBe(201)
    expect((await res.json()).colppy).toEqual({ ok: false, omitido: 'apagado' })
    expect(db.customer.create).toHaveBeenCalledTimes(1)
    expect(db.customer.update).not.toHaveBeenCalled()
    expect(colppy.llamadas).toEqual([])
  })
})
