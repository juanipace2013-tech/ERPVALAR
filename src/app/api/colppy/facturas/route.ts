/**
 * API Endpoint: GET /api/colppy/facturas
 * Lista facturas de venta de un cliente desde Colppy
 *
 * Campos reales de Colppy (descubiertos vía debug):
 * - idFactura, nroFactura (ya formateado "0003-00013881")
 * - idTipoFactura ("0"=A, etc), idTipoComprobante ("4"=Factura, "5"=ND, "6"=NC)
 * - fechaFactura (YYYY-MM-DD), fechaPago (fecha vencimiento, YYYY-MM-DD)
 * - totalFactura, totalaplicado (monto pagado)
 * - idEstadoFactura ("3"=pendiente, "5"=pagada)
 * - idCondicionPago ("0"=contado, "30"=30 días, etc)
 * - idMoneda ("1"=pesos), valorCambio, rate
 * - netoGravado, totalIVA, cae, fechaFe
 *
 * Saldo = totalFactura - totalaplicado (no existe campo saldo separado)
 *
 *
 * Params: ?idCliente=XXX
 */

import { NextRequest, NextResponse } from 'next/server';
import * as crypto from 'crypto';
import { auth } from '@/auth';
import { logger } from '@/lib/logger'
import { callColppyAPI } from '@/lib/colppy';
import { motorHabilitado } from '@/lib/motor/cliente';
import { facturasClienteMotor, TerceroMotorError } from '@/lib/motor/pantallas';

const COLPPY_USER = process.env.COLPPY_USER || '';
const COLPPY_PASSWORD = process.env.COLPPY_PASSWORD || '';
const COLPPY_ID_EMPRESA = process.env.COLPPY_ID_EMPRESA || '';

function md5(text: string): string {
  return crypto.createHash('md5').update(text).digest('hex');
}

// ============================================================================
// CACHE POR CLIENTE
// ============================================================================

interface ColppyFactura {
  idFactura: string;
  numero: string;
  tipo: string;           // "A", "B", "C", etc.
  tipoComprobante: string; // "4"=Factura, "5"=ND, "6"=NC
  tipoLabel: string;       // "FAV A", "NCV A", "NDV A", "REC"
  fecha: string;           // fechaFactura
  fechaVto: string;        // fechaPago (vencimiento)
  total: number;
  cobrado: number;         // totalaplicado
  saldo: number;           // totalFactura - totalaplicado
  estado: string;          // "Pagada", "Pendiente", "Vencida"
  moneda: string;
  monedaLabel: string;     // "ARS", "USD", etc.
  tipoCambio: number;
  valorME: number;         // Valor en moneda extranjera (total / tipoCambio si USD)
  condicionPago: string;
  descripcion: string;
  cae: string;
  netoGravado: number;
  totalIVA: number;
}

const facturaCache: Map<string, { data: ColppyFactura[]; timestamp: number }> = new Map();
const CACHE_TTL = 2 * 60 * 1000; // 2 minutos

let cachedSession: { claveSesion: string; timestamp: number } | null = null;
const SESSION_TTL = 20 * 60 * 1000;

// ============================================================================
// FUNCIONES COLPPY
// ============================================================================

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

// ============================================================================
// MAPEO DE FACTURAS (campos reales de Colppy)
// ============================================================================

// Mapeo de idTipoFactura a letra
const tipoFacturaMap: Record<string, string> = {
  '0': 'A',
  '1': 'B',
  '2': 'C',
  '3': 'E',
  '4': 'M',
  '5': 'T',
};

// Mapeo de idMoneda
const monedaMap: Record<string, string> = {
  '0': 'USD',
  '1': 'ARS',
  '2': 'EUR',
};

// Mapeo condición de pago
const condicionPagoMap: Record<string, string> = {
  '0': 'Contado',
  '7': 'a 7 Días',
  '15': 'a 15 Días',
  '30': 'a 30 Días',
  '45': 'a 45 Días',
  '60': 'a 60 Días',
  '90': 'a 90 Días',
  '120': 'a 120 Días',
};

// Mapeo tipoComprobante a label legible (como muestra Colppy)
// 4=Factura Venta (FAV), 5=Nota Débito Venta (NDV), 6=Nota Crédito Venta (NCV)
const tipoComprobanteLabel: Record<string, string> = {
  '4': 'FAV', '5': 'NDV', '6': 'NCV', '7': 'REC', '8': 'NCV', '9': 'NDV',
  '10': 'FAV', '11': 'NDV', '12': 'NCV', '13': 'NCV',
};

// Tipos de comprobante que son Notas de Crédito
const TIPOS_NC = new Set(['6', '8', '12', '13']);

function mapFacturas(data: any[]): ColppyFactura[] {
  return (data || []).map((f: any) => {
    const total = parseFloat(f.totalFactura || '0');
    const aplicado = parseFloat(f.totalaplicado || '0');

    const tipoLetra = tipoFacturaMap[f.idTipoFactura] || 'A';
    const tipoComp = f.idTipoComprobante || '4';
    const compLabel = tipoComprobanteLabel[tipoComp] || 'FAV';
    const esNC = TIPOS_NC.has(tipoComp);

    // Para NC: si fue aplicada (totalaplicado >= totalFactura), saldo = 0
    // Para NC no aplicadas: saldo negativo (reduce la deuda del cliente)
    // Para FAV/NDV: saldo = total - aplicado (positivo)
    let saldo: number;
    if (esNC) {
      saldo = aplicado >= total ? 0 : -(total - aplicado);
    } else {
      saldo = Math.max(0, total - aplicado);
    }

    // Determinar estado basado en datos reales
    // idEstadoFactura: "3"=pendiente, "5"=pagada/cobrada
    let estado = 'Pendiente';
    if (f.idEstadoFactura === '5' || saldo === 0) {
      estado = esNC ? 'Aplicada' : 'Pagada';
    }
    const monedaCode = monedaMap[f.idMoneda] || 'ARS';
    const tipoCambio = parseFloat(f.rate || f.valorCambio || '1');

    // Calcular valor en moneda extranjera
    // Si es USD (idMoneda=0) el rate es el tipo de cambio, el valor ME es total/rate
    // Si es ARS (idMoneda=1) no hay valor ME relevante
    const valorME = monedaCode === 'USD' ? total : (tipoCambio > 1 ? Math.round((total / tipoCambio) * 100) / 100 : 0);

    return {
      idFactura: String(f.idFactura || ''),
      numero: f.nroFactura || '',
      tipo: tipoLetra,
      tipoComprobante: tipoComp,
      tipoLabel: `${compLabel} ${tipoLetra}`,
      fecha: f.fechaFactura || '',
      fechaVto: f.fechaPago || f.fechaFactura || '',
      total,
      cobrado: aplicado,
      saldo,
      estado,
      moneda: monedaCode,
      monedaLabel: monedaCode,
      tipoCambio,
      valorME,
      condicionPago: condicionPagoMap[f.idCondicionPago] || f.idCondicionPago || '',
      descripcion: f.descripcion || '',
      cae: f.cae || '',
      netoGravado: parseFloat(f.netoGravado || '0'),
      totalIVA: parseFloat(f.totalIVA || '0'),
    };
  });
}

// ============================================================================
// ENDPOINT
// ============================================================================

async function fetchFacturasFromColppy(claveSesion: string, passwordMD5: string, idCliente: string): Promise<any> {
  return callColppy({
    auth: { usuario: COLPPY_USER, password: passwordMD5 },
    service: { provision: 'FacturaVenta', operacion: 'listar_facturasventa' },
    parameters: {
      sesion: { usuario: COLPPY_USER, claveSesion },
      idEmpresa: COLPPY_ID_EMPRESA,
      start: 0,
      limit: 1000,
      filter: [
        { field: 'idCliente', op: '=', value: idCliente },
      ],
      order: { field: ['idFactura'], order: 'desc' },
    },
  });
}

export async function GET(request: NextRequest) {
  try {
    const session = await auth()
    if (!session?.user) {
      return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
    }

    const { searchParams } = new URL(request.url);
    const idCliente = searchParams.get('idCliente');

    // Motor contable propio (MOTOR_CONTABLE=1): lo pendiente sale del motor,
    // por CUIT del cliente, con la misma forma de datos. No se llama a Colppy.
    if (motorHabilitado()) {
      try {
        const facturas = await facturasClienteMotor({
          customerId: searchParams.get('customerId'),
          colppyId: idCliente,
          cuit: searchParams.get('cuit'),
        });
        return NextResponse.json({ facturas, total: facturas.length, cached: false, origen: 'motor' });
      } catch (e) {
        const status = e instanceof TerceroMotorError ? e.status : 502;
        logger.error('[Motor] Error leyendo facturas adeudadas:', e);
        return NextResponse.json({ error: (e as Error).message || 'Error al leer el motor contable', facturas: [] }, { status });
      }
    }

    if (!idCliente) {
      return NextResponse.json(
        { error: 'Se requiere idCliente', facturas: [] },
        { status: 400 }
      );
    }

    // Force refresh: borrar caché para este cliente
    const force = searchParams.get('force') === 'true';
    if (force) {
      facturaCache.delete(idCliente);
    }

    // Verificar cache
    const cached = facturaCache.get(idCliente);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
      return NextResponse.json({
        facturas: cached.data,
        total: cached.data.length,
        cached: true,
      });
    }

    logger.info(`[Colppy] Cargando facturas para cliente ${idCliente}...`);
    const claveSesion = await getSession();
    const passwordMD5 = md5(COLPPY_PASSWORD);

    let response = await fetchFacturasFromColppy(claveSesion, passwordMD5, idCliente);

    if (response.result?.estado !== 0 || !response.response?.success) {
      // Reintentar con nueva sesión
      cachedSession = null;
      const newSession = await getSession();
      response = await fetchFacturasFromColppy(newSession, md5(COLPPY_PASSWORD), idCliente);

      if (response.result?.estado !== 0) {
        throw new Error(response.result?.mensaje || 'Error cargando facturas');
      }
    }

    const facturas = mapFacturas(response.response?.data || []);
    facturaCache.set(idCliente, { data: facturas, timestamp: Date.now() });

    logger.info(`[Colppy] ${facturas.length} facturas cargadas para cliente ${idCliente}`);

    return NextResponse.json({ facturas, total: facturas.length, cached: false });
  } catch (error: any) {
    logger.error('Error fetching Colppy facturas:', error);
    return NextResponse.json(
      { error: error.message || 'Error al cargar facturas', facturas: [] },
      { status: 500 }
    );
  }
}
