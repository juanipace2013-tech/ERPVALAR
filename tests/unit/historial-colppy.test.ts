import { describe, expect, it } from 'vitest'
import { armarHistorial, type MovimientoDiario } from '@/lib/historial-colppy/armar'

const mov = (o: Partial<MovimientoDiario>): MovimientoDiario => ({
  idDiario: '1', idTabla: null, idElemento: null, fechaContable: '2025-03-10', idPlanCuenta: '113100',
  DebitoCredito: 'D', Importe: '0', idTablaAplicado: null, idElementoAplicado: null, idTercero: null, ...o,
})

describe('historial de cuentas corrientes de Colppy', () => {
  const clientes = [{ id: '10', razonSocial: 'CLIENTE DE PRUEBA SA', cuit: '30-12345678-9' }]
  const ventas = [
    { idFactura: '100', idTipoComprobante: '4', nroFactura: '0003-00000001', idCliente: '10', valorCambio: '1050.5' },
    { idFactura: '101', idTipoComprobante: '5', nroFactura: '0003-00000002', idCliente: '10' },
  ]

  it('arma factura, cobro aplicado, nota de crédito y anticipo del mismo cliente', () => {
    const diario = [
      mov({ idDiario: '1', idTabla: '19', idElemento: '100', DebitoCredito: 'D', Importe: '1210.00', idTercero: '77' }),
      mov({ idDiario: '2', idTabla: '20', idElemento: '500', DebitoCredito: 'C', Importe: '1000', idTablaAplicado: '19', idElementoAplicado: '100', idTercero: '77', fechaContable: '2025-04-01' }),
      mov({ idDiario: '3', idTabla: '19', idElemento: '101', DebitoCredito: 'C', Importe: '110', idTablaAplicado: '19', idElementoAplicado: '100', idTercero: '77', fechaContable: '2025-04-02' }),
      // Anticipo sin aplicar: el cliente sale del idTercero aprendido arriba
      mov({ idDiario: '4', idTabla: '20', idElemento: '501', DebitoCredito: 'C', Importe: '50', idTablaAplicado: '0', idElementoAplicado: '0', idTercero: '77', fechaContable: '2025-04-03' }),
      // Otra cuenta: no entra
      mov({ idDiario: '5', idPlanCuenta: '410100', DebitoCredito: 'C', Importe: '1000' }),
      // Asiento manual sin tercero: se cuenta aparte
      mov({ idDiario: '6', idTabla: '33', DebitoCredito: 'C', Importe: '5', idTercero: null }),
    ]
    const r = armarHistorial('CLIENTE', diario, ventas, clientes)
    expect(r.filas.map((f) => [f.id, f.tipo, f.comprobante, f.aplicadoA, f.debe, f.haber])).toEqual([
      ['1', 'FACTURA', '0003-00000001', null, 1210, 0],
      ['2', 'COBRO', 'Cobro 500', '0003-00000001', 0, 1000],
      ['3', 'NOTA_CREDITO', '0003-00000002', '0003-00000001', 0, 110],
      ['4', 'COBRO', 'Cobro 501', null, 0, 50],
    ])
    expect(r.filas[0]).toMatchObject({ cuit: '30123456789', razonSocial: 'CLIENTE DE PRUEBA SA', tipoCambio: 1050.5, colppyTerceroId: '10' })
    expect(r.sinTercero).toBe(1)
    expect(r.saldos.get('10')).toBe(50)
  })

  it('en proveedores el saldo es lo que se les debe', () => {
    const compras = [{ idFactura: '900', idTipoComprobante: '1', nroFactura: '0001-00000009', idProveedor: '5' }]
    const diario = [
      mov({ idDiario: '1', idPlanCuenta: '211100', idTabla: '8', idElemento: '900', DebitoCredito: 'C', Importe: '2000', idTercero: '8' }),
      mov({ idDiario: '2', idPlanCuenta: '211100', idTabla: '14', idElemento: '70', DebitoCredito: 'D', Importe: '1500', idTablaAplicado: '8', idElementoAplicado: '900', idTercero: '8' }),
    ]
    const r = armarHistorial('PROVEEDOR', diario, compras, [{ id: '5', razonSocial: 'PROVEEDOR SA', cuit: '30711111118' }])
    expect(r.filas.map((f) => [f.tipo, f.comprobante, f.aplicadoA])).toEqual([['FACTURA', '0001-00000009', null], ['PAGO', 'Pago 70', '0001-00000009']])
    expect(r.saldos.get('5')).toBe(500)
  })
})
