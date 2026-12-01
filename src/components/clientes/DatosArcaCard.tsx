'use client'

import { useEffect, useState } from 'react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { AlertTriangle, Loader2 } from 'lucide-react'

// Datos de ARCA que complementan al BCRA en el análisis crediticio:
// padrón (estado, empleador, forma jurídica, antigüedad) y base de apócrifas.
// Fuente: GET /api/riesgo/[cuit].

interface ArcaDatos {
  razonSocial: string
  tipoPersona: 'FISICA' | 'JURIDICA'
  activo: boolean
  condicionIva: 'RESPONSABLE_INSCRIPTO' | 'MONOTRIBUTO' | 'EXENTO' | null
  empleador: boolean
  formaJuridica: string | null
  fechaContratoSocial: string | null
  mesCierre: number | null
  actividadPrincipal: string | null
  provincia: string
  localidad: string
  observaciones: string[]
}

interface ApocDatos {
  enBase: boolean
  fechaCondicion: string | null
  fechaPublicacion: string | null
  baseActualizada: string | null
}

interface RiesgoResponse {
  cuit: string
  arca: ArcaDatos | { error: string }
  apoc: ApocDatos | { error: string }
}

const CONDICION_IVA: Record<string, string> = {
  RESPONSABLE_INSCRIPTO: 'Responsable inscripto',
  MONOTRIBUTO: 'Monotributo',
  EXENTO: 'Exento',
}

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre']

/** "2011-03-15" → "15/03/2011" */
function fechaAr(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split('-')
  return `${d}/${m}/${y}`
}

function antiguedad(iso: string): string {
  const desde = new Date(`${iso.slice(0, 10)}T00:00:00`)
  const hoy = new Date()
  let anios = hoy.getFullYear() - desde.getFullYear()
  if (hoy.getMonth() < desde.getMonth() || (hoy.getMonth() === desde.getMonth() && hoy.getDate() < desde.getDate())) {
    anios--
  }
  if (anios < 1) return 'menos de 1 año'
  return `${anios} año${anios === 1 ? '' : 's'}`
}

function Dato({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="text-xs text-gray-500">{label}</p>
      <div className="text-sm font-medium text-gray-800">{children}</div>
    </div>
  )
}

export default function DatosArcaCard({ cuit, className = '' }: { cuit: string; className?: string }) {
  const clean = cuit.replace(/\D/g, '')
  // El resultado se guarda junto al CUIT al que corresponde: mientras no
  // coincide con el CUIT actual, se está cargando.
  const [estado, setEstado] = useState<{ cuit: string; data: RiesgoResponse | null; error: string } | null>(null)

  useEffect(() => {
    if (clean.length !== 11) return
    let cancelado = false
    fetch(`/api/riesgo/${clean}`)
      .then(async (res) => {
        const json = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(json.error || 'Error al consultar ARCA')
        if (!cancelado) setEstado({ cuit: clean, data: json, error: '' })
      })
      .catch((e: Error) => {
        if (!cancelado) setEstado({ cuit: clean, data: null, error: e.message || 'Error al consultar ARCA' })
      })
    return () => {
      cancelado = true
    }
  }, [clean])

  if (clean.length !== 11) return null

  const actual = estado?.cuit === clean ? estado : null
  const loading = !actual
  const data = actual?.data ?? null
  const error = actual?.error ?? ''

  const arca = data && !('error' in data.arca) ? data.arca : null
  const arcaError = data && 'error' in data.arca ? data.arca.error : ''
  const apoc = data && !('error' in data.apoc) ? data.apoc : null
  const apocError = data && 'error' in data.apoc ? data.apoc.error : ''

  return (
    <Card className={className}>
      <CardHeader className="pb-3">
        <CardTitle className="text-lg">Datos de ARCA</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {loading && (
          <div className="flex items-center gap-2 text-sm text-gray-500">
            <Loader2 className="h-4 w-4 animate-spin" /> Consultando ARCA...
          </div>
        )}
        {error && <p className="text-sm text-red-600">{error}</p>}

        {apoc?.enBase && (
          <div className="flex items-start gap-2 rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-800">
            <AlertTriangle className="h-5 w-5 shrink-0" />
            <div>
              <p className="font-bold">Figura en la base de facturas apócrifas de ARCA</p>
              <p>
                {apoc.fechaCondicion ? `Condición de apócrifo desde el ${fechaAr(apoc.fechaCondicion)}. ` : ''}
                {apoc.fechaPublicacion ? `Publicado el ${fechaAr(apoc.fechaPublicacion)}.` : ''}
              </p>
            </div>
          </div>
        )}

        {arca && (
          <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
            <Dato label="Estado del CUIT">
              <Badge className={arca.activo ? 'bg-green-100 text-green-800' : 'bg-red-100 text-red-800'}>
                {arca.activo ? 'Activo' : 'Inactivo'}
              </Badge>
            </Dato>
            <Dato label="Empleador">
              <Badge className={arca.empleador ? 'bg-green-100 text-green-800' : 'bg-gray-100 text-gray-700'}>
                {arca.empleador ? 'Sí, tiene empleados' : 'No registra'}
              </Badge>
            </Dato>
            <Dato label="Condición frente al IVA">
              {arca.condicionIva ? CONDICION_IVA[arca.condicionIva] : '—'}
            </Dato>
            <Dato label="Facturas apócrifas">
              {apoc ? (
                <Badge className={apoc.enBase ? 'bg-red-100 text-red-800' : 'bg-green-100 text-green-800'}>
                  {apoc.enBase ? 'Figura en la base' : 'No figura'}
                </Badge>
              ) : (
                <span className="text-gray-500">{apocError || '—'}</span>
              )}
            </Dato>
            <Dato label="Tipo">
              {arca.tipoPersona === 'JURIDICA' ? arca.formaJuridica || 'Persona jurídica' : 'Persona humana'}
            </Dato>
            <Dato label="Constitución">
              {arca.fechaContratoSocial
                ? `${fechaAr(arca.fechaContratoSocial)} (${antiguedad(arca.fechaContratoSocial)})`
                : '—'}
            </Dato>
            <Dato label="Cierre de ejercicio">{arca.mesCierre ? MESES[arca.mesCierre - 1] : '—'}</Dato>
            <Dato label="Domicilio fiscal">
              {[arca.localidad, arca.provincia].filter(Boolean).join(', ') || '—'}
            </Dato>
            <div className="col-span-2 md:col-span-4">
              <Dato label="Actividad principal">{arca.actividadPrincipal || '—'}</Dato>
            </div>
          </div>
        )}

        {arcaError && (
          <p className="text-sm text-gray-500">
            ARCA no devolvió datos: {arcaError}
            {apoc && !apoc.enBase ? ' · No figura en la base de facturas apócrifas.' : ''}
          </p>
        )}

        {arca && arca.observaciones.length > 0 && (
          <div className="rounded-md border border-yellow-300 bg-yellow-50 p-3 text-sm text-yellow-800">
            <p className="font-semibold">Observaciones de ARCA</p>
            <ul className="list-disc pl-5">
              {arca.observaciones.map((o, i) => (
                <li key={i}>{o}</li>
              ))}
            </ul>
          </div>
        )}

        {data && (
          <p className="text-xs text-gray-400">
            Empleador indica si tiene alta como empleador en ARCA; la cantidad de empleados no es un dato público.
            {apoc?.baseActualizada
              ? ` Base de apócrifas actualizada el ${new Date(apoc.baseActualizada).toLocaleDateString('es-AR')}.`
              : ''}
          </p>
        )}
      </CardContent>
    </Card>
  )
}
