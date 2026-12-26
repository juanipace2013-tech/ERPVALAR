import { logger } from '@/lib/logger'
/**
 * API Endpoint: GET /api/colppy/cuenta-corriente
 * Estado de cuenta corriente de un cliente desde Colppy.
 *
 * ESTRATEGIA: Solo usa facturas (listar_facturasventa).
 * - Facturas (tipoComprobante "4","5") → movimiento DEBE
 * - Notas de crédito (tipoComprobante "6") → movimiento HABER
 * - Cobros (totalaplicado de cada factura) → movimiento HABER
 * El saldo se calcula acumulando debe - haber cronológicamente.
 *
 * NOTA: Colppy NO tiene endpoint de recibos/cobros separado.
 * Los cobros se infieren del campo totalaplicado de cada factura.
 *
 * Params: ?idCliente=XXX
 */

import { auth } from '@/auth';

import { NextRequest, NextResponse } from 'next/server';
import * as crypto from 'crypto';
import { callColppyAPI } from '@/lib/colppy';
import { motorHabilitado } from '@/lib/motor/cliente';
import { cuentaCorrienteClienteMotor, TerceroMotorError } from '@/lib/motor/pantallas';

const COLPPY_USER = process.env.COLPPY_USER || '';
const COLPPY_PASSWORD = process.env.COLPPY_PASSWORD || '';
const COLPPY_ID_EMPRESA = process.env.COLPPY_ID_EMPRESA || '';

function md5(text: string): string {
  return crypto.createHash('md5').update(text).digest('hex');
}

interface CCMovimiento {
  fecha: string;
  tipo: string;
  comprobante: string;
  descripcion: string;
  debe: number;
  haber: number;
  saldo: number;
}

const ccCache: Map<string, { data: { saldo: number; movimientos: CCMovimiento[]; totalFacturas: number; totalPagos: number }; timestamp: number }> = new Map();
const CACHE_TTL = 5 * 60 * 1000;

let cachedSession: { claveSesion: string; timestamp: number } | null = null;
const SESSION_TTL = 20 * 60 * 1000;

// Delegado al wrapper central (maneja 429/Retry-After con reintentos).
// throwOnEstadoError=false: este route chequea result.estado a mano para
// implementar su propio retry de sesión expirada.
async function callColppy(payload: any): Promise<any> {
  return callColppyAPI<any>(payload, 30000, { throwOnEstadoError: false });
}

async function getSession(): Promise<string> {
  if (cachedSession && Date.now() - cachedSession.timestamp < SESSION_TTL) {
    return cachedSession.claveSesion;
  }
  const passwordMD5 = md5(COLPPY_PASSWORD);
  const response = await callColppy({
    auth: { usuario: COLPPY_USER, password: passwordMD5 },
    service: { provision: 'Usuario', operacion: 'iniciar_sesion' },
    parameters: { usuario: COLPPY_USER, password: passwordMD5 },
  });
  if (response.result?.estado !== 0) {
    throw new Error(`Error login Colppy: ${response.result?.mensaje}`);
  }
  cachedSession = {
    claveSesion: response.response.data.claveSesion,
    timestamp: Date.now(),
  };
  return cachedSession.claveSesion;
}

// Mapeos
const tipoFacturaMap: Record<string, string> = {
  '0': 'A', '1': 'B', '2': 'C', '3': 'E',
};

const tipoComprobanteLabel: Record<string, string> = {
  '4': 'FAV', '5': 'NDV', '6': 'NCV', '7': 'REC', '8': 'NCV', '9': 'NDV',
  '10': 'FAV', '11': 'NDV', '12': 'NCV', '13': 'NCV',
};

function parseColppyDate(dateStr: string): Date {
  if (!dateStr) return new Date(0);
  // Colppy usa YYYY-MM-DD para fechaFactura
  return new Date(dateStr);
}

function buildMovimientosFromFacturas(facturasData: any[]): {
  movimientos: CCMovimiento[];
  saldo: number;
  totalFacturas: number;
  totalPagos: number;
} {
  const movimientos: CCMovimiento[] = [];
  let totalFacturas = 0;
  let totalPagos = 0;

  for (const f of facturasData) {
    const tipoComp = f.idTipoComprobante || '4';
    const tipoLetra = tipoFacturaMap[f.idTipoFactura] || 'A';
    const compLabel = tipoComprobanteLabel[tipoComp] || 'FAV';
    const total = parseFloat(f.totalFactura || '0');
    const aplicado = parseFloat(f.totalaplicado || '0');
    const numero = f.nroFactura || '';
    const desc = f.descripcion || '';

    const isNotaCredito = ['6', '8', '12', '13'].includes(tipoComp);
    const isNotaDebito = ['5', '9', '11'].includes(tipoComp);

    if (isNotaCredito) {
      // NC → movimiento HABER (reduce deuda) - Math.abs por si Colppy manda negativo
      movimientos.push({
        fecha: f.fechaFactura || '',
        tipo: `${compLabel} ${tipoLetra}`,
        comprobante: numero,
        descripcion: desc,
        debe: 0,
        haber: Math.abs(total),
        saldo: 0,
      });
    } else if (isNotaDebito) {
      // ND → movimiento DEBE (aumenta deuda) - Math.abs por si Colppy manda negativo
      totalFacturas++;
      movimientos.push({
        fecha: f.fechaFactura || '',
        tipo: `${compLabel} ${tipoLetra}`,
        comprobante: numero,
        descripcion: desc,
        debe: Math.abs(total),
        haber: 0,
        saldo: 0,
      });
    } else {
      // Factura → movimiento DEBE
      totalFacturas++;
      movimientos.push({
        fecha: f.fechaFactura || '',
        tipo: `${compLabel} ${tipoLetra}`,
        comprobante: numero,
        descripcion: desc,
        debe: Math.abs(total),
        haber: 0,
        saldo: 0,
      });

      // Si hay cobro (totalaplicado > 0), agregar movimiento HABER
      if (aplicado > 0) {
        totalPagos++;
        const fechaCobro = f.record_update_ts
          ? f.record_update_ts.split(' ')[0]
          : f.fechaFactura || '';

        movimientos.push({
          fecha: fechaCobro,
          tipo: 'REC',
          comprobante: numero,
          descripcion: `Cobro de ${compLabel} ${tipoLetra} ${numero}`,
          debe: 0,
          haber: Math.abs(aplicado),
          saldo: 0,
        });
      }
    }
  }

  // Ordenar por fecha asc (más antiguo primero) para calcular saldo acumulado
  movimientos.sort((a, b) => {
    const dateA = parseColppyDate(a.fecha);
    const dateB = parseColppyDate(b.fecha);
    if (dateA.getTime() !== dateB.getTime()) return dateA.getTime() - dateB.getTime();
    // Dentro del mismo día: facturas primero, cobros después
    if (a.debe > 0 && b.haber > 0) return -1;
    if (a.haber > 0 && b.debe > 0) return 1;
    return 0;
  });

  let saldoAcumulado = 0;
  for (const mov of movimientos) {
    saldoAcumulado += mov.debe - mov.haber;
    mov.saldo = Math.round(saldoAcumulado * 100) / 100; // Redondear a 2 decimales
  }

  // Invertir para mostrar más recientes primero
  movimientos.reverse();

  return {
    movimientos,
    saldo: Math.round(saldoAcumulado * 100) / 100,
    totalFacturas,
    totalPagos,
  };
}

export async function GET(request: NextRequest) {
  try {
    const session = await auth()
    if (!session?.user) {
      return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
    }

    const { searchParams } = new URL(request.url);
    const idCliente = searchParams.get('idCliente');

    // Motor contable propio (MOTOR_CONTABLE=1): un renglón con el saldo al
    // corte y todo lo posterior (NC resta, ND suma). No se llama a Colppy.
    if (motorHabilitado()) {
      try {
        const cc = await cuentaCorrienteClienteMotor({
          customerId: searchParams.get('customerId'),
          colppyId: idCliente,
          cuit: searchParams.get('cuit'),
        });
        return NextResponse.json({ ...cc, cached: false, origen: 'motor' });
      } catch (e) {
        const status = e instanceof TerceroMotorError ? e.status : 502;
        logger.error('[Motor] Error leyendo cuenta corriente:', e);
        return NextResponse.json({ error: (e as Error).message || 'Error al leer el motor contable', saldo: 0, movimientos: [] }, { status });
      }
    }

    if (!idCliente) {
      return NextResponse.json(
        { error: 'Se requiere idCliente', saldo: 0, movimientos: [] },
        { status: 400 }
      );
    }

    // Verificar cache
    const cached = ccCache.get(idCliente);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
      return NextResponse.json({ ...cached.data, cached: true });
    }

    logger.info(`[Colppy] Cargando cuenta corriente para cliente ${idCliente}...`);
    const claveSesion = await getSession();
    const passwordMD5 = md5(COLPPY_PASSWORD);

    // Solo necesitamos facturas — los cobros se derivan de totalaplicado
    let response = await callColppy({
      auth: { usuario: COLPPY_USER, password: passwordMD5 },
      service: { provision: 'FacturaVenta', operacion: 'listar_facturasventa' },
      parameters: {
        sesion: { usuario: COLPPY_USER, claveSesion },
        idEmpresa: COLPPY_ID_EMPRESA,
        start: 0,
        limit: 1000,
        filter: [{ field: 'idCliente', op: '=', value: idCliente }],
        order: { field: ['idFactura'], order: 'desc' },
      },
    });

    if (response.result?.estado !== 0 || !response.response?.success) {
      // Reintentar con nueva sesión
      cachedSession = null;
      const newSession = await getSession();
      response = await callColppy({
        auth: { usuario: COLPPY_USER, password: md5(COLPPY_PASSWORD) },
        service: { provision: 'FacturaVenta', operacion: 'listar_facturasventa' },
        parameters: {
          sesion: { usuario: COLPPY_USER, claveSesion: newSession },
          idEmpresa: COLPPY_ID_EMPRESA,
          start: 0,
          limit: 1000,
          filter: [{ field: 'idCliente', op: '=', value: idCliente }],
          order: { field: ['idFactura'], order: 'desc' },
        },
      });

      if (response.result?.estado !== 0) {
        throw new Error(response.result?.mensaje || 'Error cargando facturas para cuenta corriente');
      }
    }

    const result = buildMovimientosFromFacturas(response.response?.data || []);

    ccCache.set(idCliente, { data: result, timestamp: Date.now() });
    logger.info(`[Colppy CC] ${result.movimientos.length} movimientos para cliente ${idCliente}, saldo: ${result.saldo}`);

    return NextResponse.json({ ...result, cached: false });
  } catch (error: any) {
    logger.error('Error fetching Colppy cuenta corriente:', error);
    return NextResponse.json(
      { error: error.message || 'Error al cargar cuenta corriente', saldo: 0, movimientos: [] },
      { status: 500 }
    );
  }
}
