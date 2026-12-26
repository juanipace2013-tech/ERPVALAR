import { describe, it, expect } from 'vitest'
import { armarReciboMotor, ReciboMotorError, type PedidoReciboMotor } from '@/lib/motor/cobro'
import { idTerceroMotor, motorHabilitado } from '@/lib/motor/cliente'

const CLAVE = '0b0e4c1e-7a57-4c3b-9d55-0d6f0c2a9b11'

// Mismo caso que el recibo real 0001-00013070 de ROLIDAR (19/11/2026): FAV USD 263,22 a 1.575,
// retención IIBB Buenos Aires + Ganancias, transferencia a Galicia
const rolidar: PedidoReciboMotor = {
  idempotencyKey: CLAVE,
  cliente: 'C-30626535697',
  fecha: '2027-01-04',
  aplicaciones: [{ documento: 'ERP-A-0007-00000397', numero: '0007-00000397', moneda: 'USD', pendienteOriginal: 26322, importe: 263.22, tcCobro: 1575 }],
  retenciones: [
    { tipo: 'IIBB', jurisdiccion: 'Buenos Aires', certificado: '2018006759', importe: 1370.5 },
    { tipo: 'Ganancias', certificado: '2018003831', importe: 6852.51 },
  ],
  medios: [{ medio: 'Transferencia', banco: 'GALICIA-ARS', importe: 406348.49 }],
}

describe('recibo para el motor contable', () => {
  it('factura en dólares + retenciones + transferencia: en centavos y cerrando al centavo', () => {
    const a = armarReciboMotor(rolidar)
    expect(a.operacion).toEqual({
      id: `ERP-RC-${CLAVE}`,
      kind: 'receipt',
      data: {
        party: 'C-30626535697',
        date: '2027-01-04',
        applications: [{ document: 'ERP-A-0007-00000397', amount: 26322, rate: '1575' }],
        retentions: [
          { kind: 'RET_IIBB', jurisdiction: 'Buenos Aires', certificate: '2018006759', amount: 137050 },
          { kind: 'RET_GCIAS', certificate: '2018003831', amount: 685251 },
        ],
        media: [{ kind: 'TRANSFERENCIA', bank: 'GALICIA-ARS', amount: 40634849 }],
      },
    })
    expect(a).toMatchObject({ aplicadoPesos: 41457150, retenciones: 822301, totalACobrar: 40634849, totalCobrado: 40634849 })
  })

  it('factura en pesos con e-cheq: entra a la cartera de cheques de terceros', () => {
    const a = armarReciboMotor({
      idempotencyKey: CLAVE,
      cliente: 'C-30710365667',
      fecha: '2027-01-04',
      aplicaciones: [{ documento: 'D1', numero: '0007-00000500', moneda: 'ARS', pendienteOriginal: 6578300, importe: 65783 }],
      medios: [{ medio: 'Echeqs', banco: 'SANTANDER RIO', numero: '00002751', fechaPago: '2027-01-20', importe: 65783 }],
      descripcion: ' cobro enero ',
    })
    expect(a.operacion.data).toEqual({
      party: 'C-30710365667',
      date: '2027-01-04',
      applications: [{ document: 'D1', amount: 6578300 }],
      retentions: [],
      media: [{ kind: 'CHEQUE_TERCERO', number: '00002751', bank: 'SANTANDER RIO', due: '2027-01-20', amount: 6578300 }],
      description: 'cobro enero',
    })
  })

  it('el mismo pedido arma siempre el mismo texto (el motor compara al reintentar)', () => {
    expect(JSON.stringify(armarReciboMotor(rolidar).operacion)).toBe(JSON.stringify(armarReciboMotor({ ...rolidar }).operacion))
  })

  it('cobro parcial en dólares al T/C del día', () => {
    const a = armarReciboMotor({ ...rolidar, retenciones: [], aplicaciones: [{ ...rolidar.aplicaciones[0], importe: 100, tcCobro: 1580.5 }], medios: [{ medio: 'Transferencia', banco: 'GALICIA-ARS', importe: 158050 }] })
    expect(a.operacion.data.applications).toEqual([{ document: 'ERP-A-0007-00000397', amount: 10000, rate: '1580.5' }])
    expect(a.totalACobrar).toBe(15805000)
  })

  it('rechaza: medios que no cierran, más que el saldo, dólares sin T/C, IIBB sin jurisdicción, retenciones que cubren todo', () => {
    const err = (p: Partial<PedidoReciboMotor>) => {
      try {
        armarReciboMotor({ ...rolidar, ...p })
      } catch (e) {
        return (e as ReciboMotorError).errores.join(' | ')
      }
      return ''
    }
    expect(err({ medios: [{ medio: 'Transferencia', banco: 'GALICIA-ARS', importe: 406348.5 }] })).toContain('total a cobrar es 406348.49')
    expect(err({ aplicaciones: [{ ...rolidar.aplicaciones[0], importe: 300 }] })).toContain('más que el saldo')
    expect(err({ aplicaciones: [{ ...rolidar.aplicaciones[0], tcCobro: undefined }] })).toContain('falta el tipo de cambio')
    expect(err({ retenciones: [{ tipo: 'IIBB', certificado: '1', importe: 10 }] })).toContain('jurisdicción')
    expect(err({ retenciones: [{ tipo: 'Ganancias', certificado: '1', importe: 414571.5 }] })).toContain('no pueden cubrir todo')
    expect(err({ medios: [] })).toContain('Falta el medio de cobro')
  })
})

describe('cliente del motor', () => {
  it('id de tercero por CUIT, con o sin guiones', () => {
    expect(idTerceroMotor('CLIENTE', '30-62653569-7')).toBe('C-30626535697')
    expect(idTerceroMotor('PROVEEDOR', '30626535697')).toBe('P-30626535697')
    expect(() => idTerceroMotor('CLIENTE', '123')).toThrow(/CUIT inválido/)
  })
  it('apagado por defecto', () => {
    const antes = process.env.MOTOR_CONTABLE
    delete process.env.MOTOR_CONTABLE
    expect(motorHabilitado()).toBe(false)
    process.env.MOTOR_CONTABLE = '1'
    expect(motorHabilitado()).toBe(true)
    if (antes === undefined) delete process.env.MOTOR_CONTABLE
    else process.env.MOTOR_CONTABLE = antes
  })
})
