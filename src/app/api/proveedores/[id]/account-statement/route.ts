import { auth } from '@/auth';
import { NextRequest, NextResponse } from 'next/server';
import { getSupplierAccountStatement } from '@/lib/payment-accounting';
import { logger } from '@/lib/logger'
import { motorHabilitado } from '@/lib/motor/cliente';
import { extractoProveedorMotor, TerceroMotorError } from '@/lib/motor/pantallas';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await auth();
    if (!session?.user) {
      return NextResponse.json({ error: 'No autorizado' }, { status: 401 });
    }

    const { id } = await params;
    const { searchParams } = new URL(request.url);

    const startDate = searchParams.get('startDate');
    const endDate = searchParams.get('endDate');

    // Motor contable propio (MOTOR_CONTABLE=1): saldo al corte + lo posterior, del motor
    if (motorHabilitado()) {
      try {
        return NextResponse.json(await extractoProveedorMotor(id, startDate, endDate));
      } catch (e) {
        const status = e instanceof TerceroMotorError ? e.status : 502;
        logger.error('[Motor] Error leyendo el extracto del proveedor:', e);
        return NextResponse.json({ error: (e as Error).message || 'Error al leer el motor contable' }, { status });
      }
    }

    const statement = await getSupplierAccountStatement(
      id,
      startDate ? new Date(startDate) : undefined,
      endDate ? new Date(endDate) : undefined
    );

    return NextResponse.json(statement);
  } catch (error: any) {
    logger.error('Error fetching account statement:', error);
    return NextResponse.json(
      { error: error.message || 'Error al cargar estado de cuenta' },
      { status: 500 }
    );
  }
}
