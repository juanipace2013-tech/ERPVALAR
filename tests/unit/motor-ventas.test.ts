import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/**
 * Registro de las ventas en el motor contable propio (src/lib/motor/ventas.ts).
 *
 *  - APAGADO (default, sin MOTOR_CONTABLE): no se toca la base ni sale una sola
 *    llamada. Estos tests FIJAN ese comportamiento.
 *  - PRENDIDO: después del CAE se registra en el motor; el estado queda en la
 *    factura (MOTOR_OK / MOTOR_PENDIENTE / MOTOR_ERROR) y nunca se lanza.
 *
 * El motor es falso (fetch simulado que anota cada llamada) y Prisma, en memoria.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- filas falsas, sin tipar a propósito
type Fila = Record<string, any>

const tablas = vi.hoisted(() => ({ invoices: new Map<string, Record<string, unknown>>(), llamadasDb: 0 }))

vi.mock('@/lib/prisma', () => {
  const completa = (i: Fila | undefined) => {
    if (!i) return null
    const rel = i.relatedInvoiceId ? (tablas.invoices.get(i.relatedInvoiceId) as Fila | undefined) : undefined
    return { ...i, relatedInvoice: rel ? { id: rel.id, invoiceNumber: rel.invoiceNumber, issueDate: rel.issueDate, transactionType: rel.transactionType } : null, user: { email: 'vendedor@val-ar.com.ar' } }
  }
  const cumple = (i: Fila, w: Fila): boolean =>
    Object.entries(w).every(([k, c]) => {
      if (k === 'OR') return (c as Fila[]).some((x) => cumple(i, x))
      const v = i[k]
      if (c !== null && typeof c === 'object' && !(c instanceof Date)) {
        if ('in' in c) return (c.in as unknown[]).includes(v)
        if ('not' in c) return v !== c.not
        if ('gte' in c) return v instanceof Date && v.getTime() >= (c.gte as Date).getTime()
        return true
      }
      return v === c
    })
  return {
    prisma: {
      invoiceItem: {
        findMany: vi.fn(async ({ where }: Fila) => ((tablas.invoices.get(where.invoiceId) as Fila | undefined)?.items ?? []) as Fila[]),
      },
      invoice: {
        findUnique: vi.fn(async ({ where }: Fila) => { tablas.llamadasDb++; return completa(tablas.invoices.get(where.id) as Fila | undefined) }),
        findMany: vi.fn(async ({ where }: Fila) => {
          tablas.llamadasDb++
          return [...tablas.invoices.values()].filter((i) => cumple(i as Fila, where)).sort((a, b) => (a as Fila).issueDate - (b as Fila).issueDate).map((i) => ({ id: (i as Fila).id }))
        }),
        update: vi.fn(async ({ where, data }: Fila) => { tablas.llamadasDb++; Object.assign(tablas.invoices.get(where.id) as Fila, data); return tablas.invoices.get(where.id) }),
      },
      product: { findMany: vi.fn(async () => { tablas.llamadasDb++; return [] }) },
    },
  }
})
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { registrarVentaEnMotor, registrarVentaEnMotorBg, registrarPendientesMotor, reintentoVaAlMotor } from '@/lib/motor/ventas'

// ── Motor falso ─────────────────────────────────────────────────────────────
interface Motor {
  caido: boolean
  /** Respuesta forzada de /api/stage por kind (status + cuerpo) */
  stage: Record<string, { status: number; body: Fila } | undefined>
  ops: Map<string, Fila>
  articulos: Set<string>
  pendientes: Fila
  llamadas: Array<{ metodo: string; ruta: string; body?: Fila; actor?: string }>
}
let motor: Motor
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function fetchMotor(input: unknown, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input))
  const body = init?.body ? (JSON.parse(String(init.body)) as Fila) : undefined
  motor.llamadas.push({ metodo: init?.method ?? 'GET', ruta: url.pathname + url.search, body, actor: (init?.headers as Fila)?.['X-Actor'] })
  if (motor.caido) return Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:4317'))
  const p = url.pathname
  if (p === '/api/party') return Promise.resolve(json(200, { ok: true, id: body!.id }))
  if (p === '/api/stock') return Promise.resolve(motor.articulos.has(url.searchParams.get('code')!) ? json(200, { code: url.searchParams.get('code') }) : json(404, { error: 'Artículo inexistente' }))
  if (p === '/api/article') { motor.articulos.add(body!.code); return Promise.resolve(json(200, { code: body!.code })) }
  if (p === '/api/operation') { const op = motor.ops.get(url.searchParams.get('id')!); return Promise.resolve(op ? json(200, op) : json(404, { error: 'Operación inexistente' })) }
  if (p === '/api/pending') return Promise.resolve(json(200, motor.pendientes))
  if (p === '/api/stage') {
    const forzada = motor.stage[body!.kind]
    if (forzada) return Promise.resolve(json(forzada.status, forzada.body))
    motor.ops.set(body!.id, { id: body!.id, kind: body!.kind, status: 'CONFIRMED' })
    return Promise.resolve(json(200, { id: body!.id, duplicate: false }))
  }
  return Promise.resolve(json(404, { error: 'Ruta no disponible' }))
}
const stages = () => motor.llamadas.filter((l) => l.ruta === '/api/stage').map((l) => l.body!)

// ── Datos ───────────────────────────────────────────────────────────────────
const factura = (extra: Fila = {}): Fila => ({
  id: 'inv1', invoiceNumber: 'A-0007-00000123', transactionType: 'SALE', afipStatus: 'APPROVED', emitidaPor: 'ARCA',
  currency: 'USD', exchangeRate: '1450.5', subtotal: '300.00', taxAmount: '63.00', total: '363.00',
  issueDate: new Date('2027-01-04T15:00:00Z'), dueDate: new Date('2027-02-03T15:00:00Z'), createdAt: new Date('2027-01-04T15:00:00Z'),
  cae: '77011234567890', pointOfSale: 7, cbteTipo: 1, cbteNumero: 123, docTipo: 80, docNro: '30710565038',
  colppyId: null, colppySyncStatus: 'NO_APLICA', colppySyncError: null, colppyPayload: null, relatedInvoiceId: null, notes: null,
  customer: { id: 'cus1', name: 'Cliente', businessName: 'CLIENTE SA', cuit: '30-71056503-8' },
  items: [{ sku: '2025 04', product: null, description: '2025 04 Válvula', quantity: '2', unitPrice: '150.00', discount: '0', taxRate: '21', subtotal: '300.00', lineaFactura: null }],
  ...extra,
})
const notaCredito = (extra: Fila = {}): Fila =>
  factura({
    id: 'nc1', invoiceNumber: 'NCA-0007-00000009', transactionType: 'CREDIT_NOTE', cbteTipo: 3, cbteNumero: 9, relatedInvoiceId: 'inv1',
    subtotal: '150.00', taxAmount: '31.50', total: '181.50', issueDate: new Date('2027-01-06T15:00:00Z'),
    notes: 'Nota de crédito POR UNIDADES (devolución: 1 × 2025 04) s/ A-0007-00000123. CAE 1.',
    items: [{ sku: '2025 04', product: null, description: '2025 04 Válvula', quantity: '1', unitPrice: '150.00', discount: '0', taxRate: '21', subtotal: '150.00', lineaFactura: 0 }],
    ...extra,
  })
const guardar = (...fs: Fila[]) => fs.forEach((f) => tablas.invoices.set(f.id, f))
const fila = (id: string) => tablas.invoices.get(id) as Fila

beforeEach(() => {
  tablas.invoices.clear()
  tablas.llamadasDb = 0
  motor = { caido: false, stage: {}, ops: new Map(), articulos: new Set(['2025 04']), pendientes: { party: 'C-30710565038', documents: [], credits: [] }, llamadas: [] }
  vi.stubGlobal('fetch', vi.fn(fetchMotor))
  process.env.MOTOR_SERVICE_KEY = 'clave-de-prueba-0123456789'
  delete process.env.MOTOR_CONTABLE
  delete process.env.MOTOR_FECHA_CORTE
  delete process.env.COLPPY_REGISTRO
})
afterEach(() => {
  vi.unstubAllGlobals()
  delete process.env.MOTOR_CONTABLE
  delete process.env.MOTOR_SERVICE_KEY
  delete process.env.COLPPY_REGISTRO
})

describe('interruptor apagado (default): nada cambia', () => {
  it('después de emitir no se toca la base ni se llama al motor', async () => {
    guardar(factura())
    registrarVentaEnMotorBg('inv1', 'vendedor@val-ar.com.ar')
    await new Promise((r) => setTimeout(r, 10))
    expect(tablas.llamadasDb).toBe(0)
    expect(motor.llamadas).toEqual([])
    expect(fila('inv1').colppySyncStatus).toBe('NO_APLICA')
  })

  it('el registro directo, el reintento y el cron tampoco hacen nada', async () => {
    guardar(factura({ colppySyncStatus: 'MOTOR_PENDIENTE' }))
    expect((await registrarVentaEnMotor('inv1')).estado).toBe('OMITIDA')
    expect(reintentoVaAlMotor({ colppySyncStatus: 'NO_APLICA', colppyId: null })).toBe(false)
    expect(await registrarPendientesMotor()).toMatchObject({ revisadas: 0, ok: 0 })
    expect(tablas.llamadasDb).toBe(0)
    expect(motor.llamadas).toEqual([])
    expect(fila('inv1').colppySyncStatus).toBe('MOTOR_PENDIENTE')
  })

  it('solo MOTOR_CONTABLE=1 lo prende', async () => {
    guardar(factura())
    for (const v of ['0', 'true', 'si', '']) {
      process.env.MOTOR_CONTABLE = v
      expect((await registrarVentaEnMotor('inv1')).estado).toBe('OMITIDA')
    }
    expect(motor.llamadas).toEqual([])
  })
})

describe('MOTOR_CONTABLE=1: factura', () => {
  beforeEach(() => { process.env.MOTOR_CONTABLE = '1' })

  it('registra la factura en dólares con su ficha y queda MOTOR_OK', async () => {
    guardar(factura())
    const r = await registrarVentaEnMotor('inv1')
    expect(r).toMatchObject({ estado: 'OK', avisos: [] })
    expect(motor.llamadas.find((l) => l.ruta === '/api/party')!.body).toEqual({ id: 'C-30710565038', kind: 'CUSTOMER', name: 'CLIENTE SA', tax_id: '30-71056503-8' })
    expect(stages()).toHaveLength(1)
    expect(stages()[0]).toMatchObject({ id: 'ERP-A-0007-00000123', kind: 'invoice', data: { party: 'C-30710565038', currency: 'USD', rate: '1450.5', reference: 'A-0007-00000123', declared: { net: 30000, tax: 6300 }, fiscal: { cae: '77011234567890' } } })
    expect(motor.llamadas.find((l) => l.ruta === '/api/stage')!.actor).toBe('vendedor@val-ar.com.ar')
    expect(fila('inv1')).toMatchObject({ colppySyncStatus: 'MOTOR_OK', colppySyncError: null, colppyId: null })
  })

  it('venta sin stock: se registra igual y el aviso queda guardado (no es un error)', async () => {
    guardar(factura())
    motor.stage.invoice = { status: 200, body: { id: 'ERP-A-0007-00000123', duplicate: false, context: { sinStock: [{ article: '2025 04', vende: 2000, habia: 0, faltan: 2000 }] } } }
    const r = await registrarVentaEnMotor('inv1')
    expect(r.estado).toBe('OK')
    expect(r.avisos).toEqual(['Sin stock en la contabilidad (queda negativo): 2025 04 (vende 2, había 0)'])
    expect(fila('inv1')).toMatchObject({ colppySyncStatus: 'MOTOR_OK', colppySyncError: 'Sin stock en la contabilidad (queda negativo): 2025 04 (vende 2, había 0)' })
  })

  it('artículo que el motor todavía no tiene: lo da de alta antes de registrar', async () => {
    guardar(factura())
    motor.articulos.clear()
    const r = await registrarVentaEnMotor('inv1')
    expect(r.estado).toBe('OK')
    expect(motor.llamadas.find((l) => l.ruta === '/api/article')!.body).toEqual({ code: '2025 04', name: '2025 04 Válvula', vat: '21' })
    expect(r.avisos).toEqual(['Artículo 2025 04 dado de alta en la contabilidad'])
  })

  it('motor caído: no lanza, la factura queda MOTOR_PENDIENTE para reintentar', async () => {
    guardar(factura())
    motor.caido = true
    const r = await registrarVentaEnMotor('inv1')
    expect(r.estado).toBe('PENDIENTE')
    expect(fila('inv1').colppySyncStatus).toBe('MOTOR_PENDIENTE')
    expect(fila('inv1').colppySyncError).toContain('no responde')
    // …y el reintento (cron) la registra cuando vuelve
    motor.caido = false
    expect(await registrarPendientesMotor()).toMatchObject({ revisadas: 1, ok: 1, pendientes: 0, errores: 0 })
    expect(fila('inv1')).toMatchObject({ colppySyncStatus: 'MOTOR_OK', colppySyncError: null })
  })

  it('el motor responde 500: incierto → MOTOR_PENDIENTE', async () => {
    guardar(factura())
    motor.stage.invoice = { status: 500, body: { error: 'database is locked' } }
    expect((await registrarVentaEnMotor('inv1')).estado).toBe('PENDIENTE')
    expect(fila('inv1').colppySyncStatus).toBe('MOTOR_PENDIENTE')
  })

  it('el motor la rechaza (validación): MOTOR_ERROR con el motivo', async () => {
    guardar(factura())
    motor.stage.invoice = { status: 400, body: { error: 'Período cerrado' } }
    const r = await registrarVentaEnMotor('inv1')
    expect(r).toMatchObject({ estado: 'ERROR', error: 'Período cerrado' })
    expect(fila('inv1')).toMatchObject({ colppySyncStatus: 'MOTOR_ERROR', colppySyncError: 'Período cerrado' })
  })

  it('dato del ERP que no se puede traducir (dólares sin T/C): MOTOR_ERROR sin llamar al alta', async () => {
    guardar(factura({ exchangeRate: null }))
    const r = await registrarVentaEnMotor('inv1')
    expect(r.estado).toBe('ERROR')
    expect(r.error).toContain('tipo de cambio')
    expect(stages()).toEqual([])
    expect(fila('inv1').colppySyncStatus).toBe('MOTOR_ERROR')
  })

  it('reintento de una que el motor ya tiene: no la manda de nuevo', async () => {
    guardar(factura({ colppySyncStatus: 'MOTOR_PENDIENTE', colppySyncError: 'timeout' }))
    motor.ops.set('ERP-A-0007-00000123', { id: 'ERP-A-0007-00000123', kind: 'invoice', status: 'CONFIRMED' })
    const r = await registrarVentaEnMotor('inv1')
    expect(r).toMatchObject({ estado: 'OK', duplicada: true })
    expect(stages()).toEqual([])
    expect(fila('inv1')).toMatchObject({ colppySyncStatus: 'MOTOR_OK', colppySyncError: null })
  })

  it('no pisa el estado de una factura que lleva Colppy (doble registro en un ensayo)', async () => {
    guardar(factura({ colppySyncStatus: 'OK', colppyId: '98765' }))
    expect((await registrarVentaEnMotor('inv1')).estado).toBe('OK')
    expect(stages()).toHaveLength(1)
    expect(fila('inv1')).toMatchObject({ colppySyncStatus: 'OK', colppyId: '98765' })
  })

  it('sin CAE o si no es una venta: no se registra', async () => {
    guardar(factura({ afipStatus: 'PENDING', cae: null }), factura({ id: 'compra', transactionType: 'PURCHASE' }))
    expect((await registrarVentaEnMotor('inv1')).estado).toBe('OMITIDA')
    expect((await registrarVentaEnMotor('compra')).estado).toBe('OMITIDA')
    expect((await registrarVentaEnMotor('no-existe')).estado).toBe('OMITIDA')
    expect(motor.llamadas).toEqual([])
  })

  it('en segundo plano nunca lanza, aunque el motor esté caído', async () => {
    guardar(factura())
    motor.caido = true
    expect(() => registrarVentaEnMotorBg('inv1')).not.toThrow()
    await vi.waitFor(() => expect(fila('inv1').colppySyncStatus).toBe('MOTOR_PENDIENTE'))
  })

  it('el botón de reintento va al motor solo si el estado no es de Colppy', () => {
    expect(reintentoVaAlMotor({ colppySyncStatus: 'MOTOR_PENDIENTE', colppyId: null })).toBe(true)
    expect(reintentoVaAlMotor({ colppySyncStatus: 'NO_APLICA', colppyId: null })).toBe(true)
    expect(reintentoVaAlMotor({ colppySyncStatus: 'PENDIENTE', colppyId: null })).toBe(false)
    expect(reintentoVaAlMotor({ colppySyncStatus: 'MANUAL', colppyId: null })).toBe(false) // Factura E con Colppy prendido
    process.env.COLPPY_REGISTRO = '0'
    expect(reintentoVaAlMotor({ colppySyncStatus: 'MANUAL', colppyId: null })).toBe(true)
  })
})

describe('MOTOR_CONTABLE=1: nota de crédito', () => {
  beforeEach(() => { process.env.MOTOR_CONTABLE = '1' })
  const enMotor = (id: string, kind = 'invoice') => motor.ops.set(id, { id, kind, status: 'CONFIRMED' })

  it('por unidades sobre una factura del motor: devuelve mercadería y se aplica a la factura', async () => {
    guardar(factura({ colppySyncStatus: 'MOTOR_OK' }), notaCredito())
    enMotor('ERP-A-0007-00000123')
    motor.pendientes = {
      party: 'C-30710565038',
      documents: [{ id: 'ERP-A-0007-00000123', reference: 'A-0007-00000123', kind: 'invoice', date: '2027-01-04', originalPending: 36300 }],
      credits: [{ id: 'ERP-NCA-0007-00000009', kind: 'CREDIT_NOTE', originalUnapplied: 18150 }],
    }
    const r = await registrarVentaEnMotor('nc1')
    expect(r).toMatchObject({ estado: 'OK', avisos: [] })
    expect(stages().map((s) => [s.id, s.kind])).toEqual([['ERP-NCA-0007-00000009', 'invoiceCredit'], ['ERP-NCA-0007-00000009-APL', 'allocateCredit']])
    expect(stages()[0].data).toMatchObject({ document: 'ERP-A-0007-00000123', restock: true, lines: [{ article: '2025 04', quantity: 1000, price: 15000, discount: 0 }] })
    expect(stages()[1].data).toEqual({ credit: 'ERP-NCA-0007-00000009', document: 'ERP-A-0007-00000123', amount: 18150, date: '2027-01-06' })
    expect(fila('nc1').colppySyncStatus).toBe('MOTOR_OK')
  })

  it('NC de una factura de anticipo: revierte Anticipo de Clientes (216100), sin mercadería', async () => {
    const anticipo = { sku: null, product: null, description: 'Anticipo 30 % OC 4500', quantity: '1', unitPrice: '300.00', discount: '0', taxRate: '21', subtotal: '300.00', lineaFactura: null }
    guardar(
      factura({ colppySyncStatus: 'MOTOR_OK', items: [{ ...anticipo, cuentaContable: 'ANTICIPO_CLIENTES' }] }),
      notaCredito({ notes: 'Nota de crédito TOTAL s/ A-0007-00000123. CAE 1.', subtotal: '300.00', taxAmount: '63.00', total: '363.00', items: [{ ...anticipo, lineaFactura: 0 }] })
    )
    enMotor('ERP-A-0007-00000123')
    const r = await registrarVentaEnMotor('nc1')
    expect(r.estado).toBe('OK')
    expect(stages()[0]).toMatchObject({ id: 'ERP-NCA-0007-00000009', kind: 'invoiceCredit' })
    expect(stages()[0].data).toMatchObject({ document: 'ERP-A-0007-00000123', restock: false, lines: [{ account: '216100', name: 'Anticipo 30 % OC 4500', quantity: 1000, price: 30000, discount: 0 }] })
  })

  it('la factura es posterior al corte y todavía no está en el motor: la registra primero', async () => {
    guardar(factura({ colppySyncStatus: 'MOTOR_PENDIENTE' }), notaCredito())
    motor.pendientes.documents = [{ id: 'ERP-A-0007-00000123', reference: 'A-0007-00000123', kind: 'invoice', date: '2027-01-04', originalPending: 36300 }]
    motor.pendientes.credits = [{ id: 'ERP-NCA-0007-00000009', kind: 'CREDIT_NOTE', originalUnapplied: 18150 }]
    expect((await registrarVentaEnMotor('nc1')).estado).toBe('OK')
    expect(stages().map((s) => s.kind)).toEqual(['invoice', 'invoiceCredit', 'allocateCredit'])
    expect(fila('inv1').colppySyncStatus).toBe('MOTOR_OK')
  })

  it('si la factura no se puede registrar, la NC queda pendiente y no se manda', async () => {
    guardar(factura({ colppySyncStatus: 'MOTOR_PENDIENTE' }), notaCredito())
    motor.stage.invoice = { status: 500, body: { error: 'caído' } }
    const r = await registrarVentaEnMotor('nc1')
    expect(r.estado).toBe('PENDIENTE')
    expect(r.error).toContain('Primero hay que registrar la factura A-0007-00000123')
    expect(stages().map((s) => s.kind)).toEqual(['invoice'])
    expect(fila('nc1').colppySyncStatus).toBe('MOTOR_PENDIENTE')
  })

  it('por importe: va a ventas sin origen y después se aplica a la factura', async () => {
    guardar(factura({ colppySyncStatus: 'MOTOR_OK' }), notaCredito({ notes: 'Nota de crédito PARCIAL s/ A-0007-00000123', items: [{ sku: null, product: null, description: 'Ajuste', quantity: '1', unitPrice: '150.00', discount: '0', taxRate: '21', subtotal: '150.00', lineaFactura: null }] }))
    enMotor('ERP-A-0007-00000123')
    motor.pendientes.documents = [{ id: 'ERP-A-0007-00000123', reference: 'A-0007-00000123', kind: 'invoice', date: '2027-01-04', originalPending: 10000 }]
    motor.pendientes.credits = [{ id: 'ERP-NCA-0007-00000009', kind: 'CREDIT_NOTE', originalUnapplied: 18150 }]
    const r = await registrarVentaEnMotor('nc1')
    expect(r.estado).toBe('OK')
    expect(stages()[0].data).toMatchObject({ party: 'C-30710565038', currency: 'USD', restock: false, lines: [{ account: '410100', vat: '21', quantity: 1000, price: 15000 }] })
    expect(stages()[0].data).not.toHaveProperty('document')
    // la factura tenía menos saldo que la NC: se aplica hasta el pendiente y se avisa
    expect(stages()[1].data).toMatchObject({ document: 'ERP-A-0007-00000123', amount: 10000 })
    expect(r.avisos).toEqual(['Parte de la nota de crédito queda a favor del cliente (la factura tenía menos saldo)'])
  })

  it('factura anterior al corte: NC por importe aplicada al saldo de apertura, con aviso de stock', async () => {
    guardar(
      factura({ invoiceNumber: 'A-0007-00000090', issueDate: new Date('2026-12-15T15:00:00Z'), colppySyncStatus: 'OK', colppyId: '555' }),
      notaCredito({ notes: 'Nota de crédito POR UNIDADES (devolución: 1 × 2025 04) s/ A-0007-00000090. CAE 1.' })
    )
    motor.pendientes.documents = [{ id: 'AP-77', reference: 'C-30710565038 FAV A 0007-00000090', kind: 'opening', date: '2026-12-31', originalPending: 36300 }]
    motor.pendientes.credits = [{ id: 'ERP-NCA-0007-00000009', kind: 'CREDIT_NOTE', originalUnapplied: 18150 }]
    const r = await registrarVentaEnMotor('nc1')
    expect(r.estado).toBe('OK')
    expect(stages().map((s) => s.kind)).toEqual(['invoiceCredit', 'allocateCredit'])
    expect(stages()[0].data).not.toHaveProperty('document')
    expect(stages()[1].data).toEqual({ credit: 'ERP-NCA-0007-00000009', document: 'AP-77', amount: 18150, date: '2027-01-06' })
    expect(r.avisos[0]).toContain('anterior al corte')
    expect(fila('nc1').colppySyncStatus).toBe('MOTOR_OK')
    expect(fila('nc1').colppySyncError).toContain('ajustar el stock a mano')
  })

  it('la factura ya estaba cobrada: la NC queda a favor del cliente, con aviso', async () => {
    guardar(factura({ colppySyncStatus: 'MOTOR_OK' }), notaCredito())
    enMotor('ERP-A-0007-00000123')
    motor.pendientes.credits = [{ id: 'ERP-NCA-0007-00000009', kind: 'CREDIT_NOTE', originalUnapplied: 18150 }]
    const r = await registrarVentaEnMotor('nc1')
    expect(r.estado).toBe('OK')
    expect(stages().map((s) => s.kind)).toEqual(['invoiceCredit'])
    expect(r.avisos).toEqual(['La factura A-0007-00000123 ya estaba cobrada: la nota de crédito queda a favor del cliente'])
  })

  it('reintento con la NC ya registrada y aplicada: no manda nada', async () => {
    guardar(factura({ colppySyncStatus: 'MOTOR_OK' }), notaCredito({ colppySyncStatus: 'MOTOR_PENDIENTE' }))
    enMotor('ERP-A-0007-00000123'); enMotor('ERP-NCA-0007-00000009', 'invoiceCredit'); enMotor('ERP-NCA-0007-00000009-APL', 'creditAllocation')
    expect(await registrarVentaEnMotor('nc1')).toMatchObject({ estado: 'OK', duplicada: true })
    expect(stages()).toEqual([])
  })

  it('NC registrada pero la aplicación quedó incierta: MOTOR_PENDIENTE y el reintento solo aplica', async () => {
    guardar(factura({ colppySyncStatus: 'MOTOR_OK' }), notaCredito())
    enMotor('ERP-A-0007-00000123')
    motor.pendientes.documents = [{ id: 'ERP-A-0007-00000123', reference: 'A-0007-00000123', kind: 'invoice', date: '2027-01-04', originalPending: 36300 }]
    motor.pendientes.credits = [{ id: 'ERP-NCA-0007-00000009', kind: 'CREDIT_NOTE', originalUnapplied: 18150 }]
    motor.stage.allocateCredit = { status: 503, body: {} }
    expect((await registrarVentaEnMotor('nc1')).estado).toBe('PENDIENTE')
    expect(fila('nc1').colppySyncStatus).toBe('MOTOR_PENDIENTE')
    motor.stage.allocateCredit = undefined
    motor.llamadas = []
    expect((await registrarVentaEnMotor('nc1')).estado).toBe('OK')
    expect(stages().map((s) => s.kind)).toEqual(['allocateCredit'])
  })
})

describe('MOTOR_CONTABLE=1: reintento de pendientes (cron)', () => {
  beforeEach(() => { process.env.MOTOR_CONTABLE = '1'; process.env.COLPPY_REGISTRO = '0' })

  it('toma lo pendiente, lo emitido después del corte sin registrar y lo que está en error; no lo demás', async () => {
    guardar(
      factura({ id: 'a', invoiceNumber: 'A-0007-00000201', colppySyncStatus: 'MOTOR_PENDIENTE' }),
      factura({ id: 'b', invoiceNumber: 'A-0007-00000202', colppySyncStatus: 'NO_APLICA' }), // se cortó entre el CAE y el registro
      factura({ id: 'c', invoiceNumber: 'A-0007-00000203', colppySyncStatus: 'MOTOR_ERROR' }),
      factura({ id: 'd', invoiceNumber: 'A-0007-00000204', colppySyncStatus: 'MOTOR_OK' }),
      factura({ id: 'e', invoiceNumber: 'A-0007-00000100', colppySyncStatus: 'NO_APLICA', issueDate: new Date('2026-12-30T15:00:00Z') }), // antes del corte
      factura({ id: 'f', invoiceNumber: 'A-0003-00000300', colppySyncStatus: 'OK', colppyId: '1' }), // de Colppy
      factura({ id: 'g', invoiceNumber: 'E-0010-00000004', colppySyncStatus: 'MANUAL', cbteTipo: 19, taxAmount: '0', total: '300.00', items: [{ ...factura().items[0], taxRate: '0' }] }), // Factura E
    )
    const r = await registrarPendientesMotor()
    expect(r).toMatchObject({ revisadas: 4, ok: 4, pendientes: 0, errores: 0, detalle: [] })
    expect(stages().map((s) => s.id).sort()).toEqual(['ERP-A-0007-00000201', 'ERP-A-0007-00000202', 'ERP-A-0007-00000203', 'ERP-E-0010-00000004'])
    expect(['a', 'b', 'c', 'g'].map((id) => fila(id).colppySyncStatus)).toEqual(['MOTOR_OK', 'MOTOR_OK', 'MOTOR_OK', 'MOTOR_OK'])
    expect(fila('e').colppySyncStatus).toBe('NO_APLICA')
    expect(fila('f').colppySyncStatus).toBe('OK')
  })

  it('con el motor caído informa cuáles siguen pendientes', async () => {
    guardar(factura({ colppySyncStatus: 'MOTOR_PENDIENTE' }))
    motor.caido = true
    const r = await registrarPendientesMotor()
    expect(r).toMatchObject({ revisadas: 1, ok: 0, pendientes: 1 })
    expect(r.detalle[0]).toMatchObject({ numero: 'A-0007-00000123', estado: 'PENDIENTE' })
  })
})
