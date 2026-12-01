/**
 * GET /api/riesgo/[cuit] - Datos de ARCA para el análisis crediticio: estado
 * del CUIT, empleador sí/no, forma jurídica, fecha de constitución, actividad
 * (padrón, src/lib/arca/padron.ts) y si figura en la base de facturas
 * apócrifas (src/lib/riesgo/apoc.ts). Complementa a /api/bcra/[cuit].
 *
 * Cada fuente falla por separado: si ARCA no responde igual se informa
 * apócrifas, y al revés.
 */
import { NextRequest, NextResponse } from 'next/server'
import { auth } from '@/auth'
import { logger } from '@/lib/logger'
import { isArcaConfigured } from '@/lib/arca/config'
import { consultarPersona, PadronError } from '@/lib/arca/padron'
import { consultarApoc } from '@/lib/riesgo/apoc'

export async function GET(_request: NextRequest, { params }: { params: Promise<{ cuit: string }> }) {
  const session = await auth()
  if (!session) {
    return NextResponse.json({ error: 'No autenticado' }, { status: 401 })
  }

  const cuit = (await params).cuit.replace(/\D/g, '')
  if (cuit.length !== 11) {
    return NextResponse.json({ error: 'CUIT inválido' }, { status: 400 })
  }

  const [arca, apoc] = await Promise.all([
    (async () => {
      if (!isArcaConfigured()) return { error: 'Consulta a ARCA no configurada en este servidor' }
      try {
        const p = await consultarPersona(cuit)
        return {
          razonSocial: p.razonSocial,
          tipoPersona: p.tipoPersona,
          activo: p.activo,
          condicionIva: p.condicionIva,
          empleador: p.empleador,
          formaJuridica: p.formaJuridica,
          fechaContratoSocial: p.fechaContratoSocial,
          mesCierre: p.mesCierre,
          actividadPrincipal: p.actividadPrincipal,
          provincia: p.domicilio.provincia,
          localidad: p.domicilio.localidad,
          observaciones: p.observaciones,
        }
      } catch (e) {
        if (!(e instanceof PadronError)) logger.error(`[Riesgo] Error consultando ARCA para ${cuit}`, e)
        return { error: e instanceof Error ? e.message : 'Error al consultar ARCA' }
      }
    })(),
    consultarApoc(cuit).catch((e) => {
      logger.error(`[Riesgo] Error consultando la base de apócrifas para ${cuit}`, e)
      return { error: 'No se pudo consultar la base de apócrifas' }
    }),
  ])

  return NextResponse.json({ cuit, arca, apoc })
}
