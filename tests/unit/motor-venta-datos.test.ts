import { describe, it, expect } from 'vitest'
import {
  documentoDeApertura,
  fichaClienteMotor,
  idClienteMotor,
  ncDevuelveMercaderia,
  numeroSinLetra,
  operacionFacturaMotor,
  operacionNcPorImporteMotor,
  operacionNcSobreFacturaMotor,
  textoSinStock,
  type FacturaParaMotor,
} from '@/lib/motor/venta-datos'

/**
 * Traducción de una venta del ERP a la operación del motor contable.
 * Unidades del motor: centavos, milésimas, centésimas de punto. Datos ficticios.
 */
const cliente = { id: 'cus1', name: 'Cliente', businessName: 'CLIENTE SA', cuit: '30-71056503-8' }
const base = (extra: Partial<FacturaParaMotor> = {}): FacturaParaMotor => ({
  id: 'inv1',
  invoiceNumber: 'A-0007-00000123',
  transactionType: 'SALE',
  currency: 'USD',
  exchangeRate: '1450.500000',
  subtotal: '300.00',
  taxAmount: '63.00',
  total: '363.00',
  issueDate: new Date('2027-01-05T02:30:00Z'), // 4/1 23:30 en Argentina
  dueDate: new Date('2027-02-03T15:00:00Z'),
  cae: '77011234567890',
  caeExpiration: new Date('2027-01-14T03:00:00Z'),
  pointOfSale: 7,
  cbteTipo: 1,
  cbteNumero: 123,
  docTipo: 80,
  docNro: '30710565038',
  customer: cliente,
  items: [{ sku: '2025 04', description: '2025 04 Válvula esférica 1/2"', quantity: '2', unitPrice: '150.00', discount: '0', taxRate: '21', subtotal: '300.00' }],
  ...extra,
})
const sinMapa = new Map<number, string>()

describe('factura de venta para el motor', () => {
  it('factura de anticipo: el renglón va a Anticipo de Clientes (216100), sin artículo ni stock', () => {
    const f = base({
      currency: 'ARS', exchangeRate: '1', subtotal: '100000.00', taxAmount: '21000.00', total: '121000.00',
      items: [{ description: 'Anticipo 30 % OC 4500', quantity: '1', unitPrice: '100000.00', discount: '0', taxRate: '21', subtotal: '100000.00', cuentaContable: 'ANTICIPO_CLIENTES' }],
    })
    const { op, articulos, avisos } = operacionFacturaMotor(f, sinMapa)
    expect((op.data as { lines: unknown[] }).lines).toEqual([{ account: '216100', name: 'Anticipo 30 % OC 4500', vat: '21', quantity: 1000, price: 10000000, discount: 0 }])
    expect(articulos).toEqual([])
    expect(avisos).toEqual([])
  })

  it('factura en dólares con artículos: moneda, T/C, fecha de Argentina, CAE y datos fiscales', () => {
    const { op, articulos, avisos } = operacionFacturaMotor(base(), sinMapa)
    expect(op).toEqual({
      id: 'ERP-A-0007-00000123',
      kind: 'invoice',
      data: {
        party: 'C-30710565038',
        date: '2027-01-04',
        due: '2027-02-03',
        currency: 'USD',
        rate: '1450.5',
        reference: 'A-0007-00000123',
        lines: [{ article: '2025 04', vat: '21', quantity: 2000, price: 15000, discount: 0 }],
        declared: { net: 30000, tax: 6300 },
        description: 'Factura A-0007-00000123 · CLIENTE SA',
        fiscal: { docType: 1, pointOfSale: 7, number: '123', cae: '77011234567890', caeDue: '2027-01-14', receiverDocType: 80, receiverDoc: '30710565038', cuit: '30710565038' },
      },
    })
    expect(articulos).toEqual([{ code: '2025 04', name: '2025 04 Válvula esférica 1/2"', vat: '21' }])
    expect(avisos).toEqual([])
  })

  it('adicionales (bobina, conector) separados por artículo con el SKU guardado en la línea', () => {
    const f = base({
      subtotal: '2265.62', taxAmount: '475.78', total: '2741.40',
      items: [{ sku: '4020 03', description: '4020 03 Electroválvula', quantity: '14', unitPrice: '161.83', discount: '0', taxRate: '21', subtotal: '2265.62' }],
      colppyPayload: { items: [
        { idItem: 0, codigo: '4020 03', Descripcion: '4020 03 Electroválvula', ImporteUnitario: 38.96, Cantidad: 14, porcDesc: 0, subtotal: 545.44 },
        { idItem: 0, codigo: '4808 22', Descripcion: 'Bobina 4808 22', ImporteUnitario: 31.59, Cantidad: 14, porcDesc: 0, subtotal: 442.26 },
        { idItem: 0, codigo: '4801 08', Descripcion: 'Conector 4801 08', ImporteUnitario: 91.28, Cantidad: 14, porcDesc: 0, subtotal: 1277.92 },
      ] },
    })
    const { op } = operacionFacturaMotor(f, sinMapa)
    expect((op.data.lines as Array<{ article: string; quantity: number; price: number }>).map((l) => [l.article, l.quantity, l.price])).toEqual([
      ['4020 03', 14000, 3896], ['4808 22', 14000, 3159], ['4801 08', 14000, 9128],
    ])
  })

  it('factura B con el precio con IVA incluido (Mercado Libre): el precio va neto', () => {
    const f = base({
      invoiceNumber: 'B-0007-00000050', currency: 'ARS', exchangeRate: null, cbteTipo: 6, cbteNumero: 50, docTipo: 99, docNro: '0',
      subtotal: '10000.00', taxAmount: '2100.00', total: '12100.00',
      customer: { id: 'cusCF', name: 'Juan Pérez', cuit: null },
      items: [{ sku: '2014 05', description: 'Válvula', quantity: '1', unitPrice: '12100.00', discount: '0', taxRate: '21', subtotal: '12100.00' }],
    })
    const { op } = operacionFacturaMotor(f, sinMapa)
    expect(op.data).toMatchObject({ party: 'C-ERP-cusCF', currency: 'ARS', rate: '1', lines: [{ article: '2014 05', vat: '21', quantity: 1000, price: 1000000, discount: 0 }], declared: { net: 1000000, tax: 210000 } })
    expect((op.data.fiscal as Record<string, unknown>).cuit).toBeUndefined()
  })

  it('descuento general de la cotización: los precios se llevan a la proporción del neto con CAE', () => {
    const f = base({ subtotal: '270.00', taxAmount: '56.70', total: '326.70' }) // renglones a 300, 10 % de bonificación
    const { op } = operacionFacturaMotor(f, sinMapa)
    expect(op.data.lines).toEqual([{ article: '2025 04', vat: '21', quantity: 2000, price: 13500, discount: 0 }])
    expect(op.data.declared).toEqual({ net: 27000, tax: 5670 })
  })

  it('renglón sin artículo: va a la cuenta de ventas, con aviso', () => {
    const f = base({ items: [{ sku: null, description: 'Flete', quantity: '1', unitPrice: '300.00', discount: '0', taxRate: '21', subtotal: '300.00' }] })
    const { op, avisos, articulos } = operacionFacturaMotor(f, sinMapa)
    expect(op.data.lines).toEqual([{ account: '410100', name: 'Flete', vat: '21', quantity: 1000, price: 30000, discount: 0 }])
    expect(articulos).toEqual([])
    expect(avisos[0]).toContain('sin mover stock')
  })

  it('nota de débito: debit, origen y todo a ventas (no mueve stock)', () => {
    const f = base({ invoiceNumber: 'NDA-0007-00000002', transactionType: 'DEBIT_NOTE', cbteTipo: 2, cbteNumero: 2 })
    const { op, articulos } = operacionFacturaMotor(f, sinMapa, { origenNd: 'ERP-A-0007-00000123' })
    expect(op.data).toMatchObject({ debit: true, origin: 'ERP-A-0007-00000123', lines: [{ account: '410100', vat: '21', quantity: 2000, price: 15000 }] })
    expect(articulos).toEqual([])
  })

  it('Factura E: en dólares, IVA 0 y operación de exportación', () => {
    const f = base({
      invoiceNumber: 'E-0010-00000004', cbteTipo: 19, pointOfSale: 10, cbteNumero: 4, docTipo: null, docNro: '55000002126', taxAmount: '0', total: '300.00',
      customer: { id: 'cusEXT', name: 'Cliente de Chile', cuit: null },
      items: [{ sku: '2025 04', description: 'Válvula', quantity: '2', unitPrice: '150.00', discount: '0', taxRate: '0', subtotal: '300.00' }],
    })
    const { op } = operacionFacturaMotor(f, sinMapa)
    expect(op.data).toMatchObject({ party: 'C-ERP-cusEXT', currency: 'USD', lines: [{ article: '2025 04', vat: '0', quantity: 2000, price: 15000 }], declared: { net: 30000, tax: 0 } })
    expect(op.data.fiscal).toMatchObject({ docType: 19, pointOfSale: 10, number: '4', operation: 'X' })
  })

  it('en dólares sin tipo de cambio o sin CAE: no se arma (queda como error para revisar)', () => {
    expect(() => operacionFacturaMotor(base({ exchangeRate: null }), sinMapa)).toThrow(/tipo de cambio/)
    expect(() => operacionFacturaMotor(base({ cae: null }), sinMapa)).toThrow(/ARCA/)
    expect(() => operacionFacturaMotor(base({ items: [{ ...base().items[0], taxRate: '5' }] }), sinMapa)).toThrow(/Alícuota/)
  })
})

describe('nota de crédito para el motor', () => {
  const nc = (extra: Partial<FacturaParaMotor> = {}) =>
    base({
      id: 'nc1', invoiceNumber: 'NCA-0007-00000009', transactionType: 'CREDIT_NOTE', cbteTipo: 3, cbteNumero: 9,
      subtotal: '150.00', taxAmount: '31.50', total: '181.50',
      notes: 'Nota de crédito POR UNIDADES (devolución: 1 × 2025 04) s/ A-0007-00000123. CAE 1.',
      items: [{ sku: '2025 04', description: '2025 04 Válvula', quantity: '1', unitPrice: '150.00', discount: '0', taxRate: '21', subtotal: '150.00', lineaFactura: 0 }],
      ...extra,
    })

  it('por unidades sobre la factura: renglones sin alícuota y con devolución de mercadería', () => {
    const { op } = operacionNcSobreFacturaMotor(nc(), 'ERP-A-0007-00000123', sinMapa)
    expect(op).toMatchObject({
      id: 'ERP-NCA-0007-00000009',
      kind: 'invoiceCredit',
      data: { document: 'ERP-A-0007-00000123', date: '2027-01-04', reference: 'NCA-0007-00000009', rate: '1450.5', restock: true, lines: [{ article: '2025 04', quantity: 1000, price: 15000, discount: 0 }], declared: { net: 15000, tax: 3150 }, fiscal: { docType: 3, number: '9' } },
    })
    expect(op.data).not.toHaveProperty('party')
  })

  it('por importe: un renglón a ventas con la alícuota que cierra el IVA del CAE, sin stock', () => {
    const { op } = operacionNcPorImporteMotor(nc({ notes: 'Nota de crédito PARCIAL s/ A-0007-00000123', items: [{ sku: null, description: 'Ajuste', quantity: '1', unitPrice: '150.00', discount: '0', taxRate: '21', subtotal: '150.00' }] }))
    expect(op.data).toMatchObject({
      party: 'C-30710565038', currency: 'USD', rate: '1450.5', restock: false,
      lines: [{ account: '410100', name: 'Nota de crédito NCA-0007-00000009', vat: '21', quantity: 1000, price: 15000, discount: 0 }],
      declared: { net: 15000, tax: 3150 },
    })
    expect(op.data).not.toHaveProperty('document')
  })

  it('distingue la devolución (total / por unidades) de la NC por importe', () => {
    expect(ncDevuelveMercaderia(nc())).toBe(true)
    expect(ncDevuelveMercaderia(nc({ notes: 'Nota de crédito TOTAL s/ A-0007-00000123' }))).toBe(true)
    expect(ncDevuelveMercaderia(nc({ notes: 'Nota de crédito PARCIAL s/ A-0007-00000123' }))).toBe(false)
    expect(ncDevuelveMercaderia(nc({ notes: null, items: [{ sku: null, description: 'Ajuste', quantity: '1', unitPrice: '1', discount: '0', taxRate: '21', subtotal: '1' }] }))).toBe(false)
  })
})

describe('fichas, apertura y avisos', () => {
  it('cliente con CUIT → C-<CUIT>; sin CUIT → C-ERP-<id del cliente> (estable)', () => {
    expect(idClienteMotor({ id: 'x', cuit: '30-71056503-8' })).toBe('C-30710565038')
    expect(idClienteMotor({ id: 'cmabc123', cuit: '12345678' })).toBe('C-ERP-cmabc123')
    expect(fichaClienteMotor(cliente)).toEqual({ id: 'C-30710565038', kind: 'CUSTOMER', name: 'CLIENTE SA', tax_id: '30-71056503-8' })
    expect(fichaClienteMotor({ id: 'c9', name: 'Juan', cuit: null })).toEqual({ id: 'C-ERP-c9', kind: 'CUSTOMER', name: 'Juan' })
  })

  it('encuentra el saldo de apertura de una factura anterior al corte por su número', () => {
    const docs = [
      { id: 'AP-1', reference: 'C-30710565038 FAV A 0003-00013881', kind: 'opening' },
      { id: 'AP-2', reference: 'C-30710565038 FAV A 0007-00000090', kind: 'opening' },
      { id: 'ERP-A-0007-00000123', reference: 'A-0007-00000123', kind: 'invoice' },
    ]
    expect(numeroSinLetra('NCFCEA-0007-00000012')).toBe('0007-00000012')
    expect(documentoDeApertura(docs, 'A-0007-00000090')).toBe('AP-2')
    expect(documentoDeApertura(docs, 'A-0003-00013881')).toBe('AP-1')
    expect(documentoDeApertura(docs, 'A-0007-00000555')).toBeNull()
    expect(documentoDeApertura([...docs, { id: 'AP-3', reference: 'X FAV B 0007-00000090', kind: 'opening' }], 'A-0007-00000090')).toBeNull()
  })

  it('el aviso de venta sin stock se arma en texto legible', () => {
    expect(textoSinStock({ sinStock: [{ article: '2025 04', vende: 2000, habia: 500, faltan: 1500 }] })).toBe('Sin stock en la contabilidad (queda negativo): 2025 04 (vende 2, había 0,5)')
    expect(textoSinStock(null)).toBeNull()
    expect(textoSinStock({})).toBeNull()
  })
})
