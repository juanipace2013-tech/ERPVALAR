'use client'

/**
 * Impuestos del mes: el paquete que se le manda a la contadora para las DDJJ de
 * IVA y de Convenio Multilateral (TXT de SIFERE, TXT del Libro IVA Digital y los
 * Excel con el detalle por jurisdicción). Solo lectura.
 */
import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, Download, FileSpreadsheet, FileText, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { ArchivoImpuestos, ResumenImpuestos, TotalJurisdiccion } from '@/lib/motor/impuestos'

const imp = (centavos: number) => (centavos / 100).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const rojo = (n: number) => (n < 0 ? 'text-red-600' : '')

/** El mes anterior al actual: es el que se declara. */
function mesAnterior(): string {
  const h = new Date()
  const d = new Date(h.getFullYear(), h.getMonth() - 1, 1)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

type Leido = ResumenImpuestos | { error: string }

async function pedir(periodo: string): Promise<Leido> {
  try {
    const r = await fetch(`/api/contabilidad/impuestos?periodo=${periodo}`)
    const d = await r.json()
    return r.ok ? d : { error: d.error || 'No se pudieron leer los impuestos del mes' }
  } catch {
    return { error: 'No se pudieron leer los impuestos del mes' }
  }
}

function Tarjeta({ titulo, valor, nota }: { titulo: string; valor: number; nota?: string }) {
  return (
    <Card>
      <CardContent className="space-y-1 py-4">
        <div className="text-xs font-medium uppercase text-muted-foreground">{titulo}</div>
        <div className={`text-lg font-semibold ${rojo(valor)}`}>$ {imp(valor)}</div>
        {nota && <div className="text-xs text-muted-foreground">{nota}</div>}
      </CardContent>
    </Card>
  )
}

function PorJurisdiccion({ titulo, filas }: { titulo: string; filas: TotalJurisdiccion[] }) {
  const total = filas.reduce((n, f) => n + f.importe, 0)
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-base">{titulo}</CardTitle>
      </CardHeader>
      <CardContent>
        {filas.length === 0 ? (
          <p className="text-sm text-muted-foreground">No hay ninguna en el mes.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Jurisdicción</TableHead>
                <TableHead className="text-right">Comprobantes</TableHead>
                <TableHead className="text-right">Importe</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filas.map((f) => (
                <TableRow key={f.jurisdiccion}>
                  <TableCell className={f.jurisdiccion === 'Sin jurisdicción' ? 'font-medium text-red-600' : ''}>{f.jurisdiccion}</TableCell>
                  <TableCell className="text-right">{f.cantidad}</TableCell>
                  <TableCell className={`text-right ${rojo(f.importe)}`}>{imp(f.importe)}</TableCell>
                </TableRow>
              ))}
              <TableRow className="bg-muted/60 font-semibold">
                <TableCell>Total</TableCell>
                <TableCell className="text-right">{filas.reduce((n, f) => n + f.cantidad, 0)}</TableCell>
                <TableCell className="text-right">{imp(total)}</TableCell>
              </TableRow>
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  )
}

export default function ImpuestosDelMesPage() {
  const [periodo, setPeriodo] = useState(mesAnterior)
  const [datos, setDatos] = useState<Leido | null>(null)
  const [cargando, setCargando] = useState(false)
  const [bajando, setBajando] = useState<string | null>(null)

  const cargar = useCallback(async (p: string) => {
    setCargando(true)
    setDatos(await pedir(p))
    setCargando(false)
  }, [])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void cargar(mesAnterior())
  }, [cargar])

  const bajar = async (a: ArchivoImpuestos, p: string): Promise<boolean> => {
    try {
      const r = await fetch(`/api/contabilidad/impuestos/archivo?periodo=${p}&id=${encodeURIComponent(a.id)}`)
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'No se pudo bajar')
      const url = URL.createObjectURL(await r.blob())
      const link = document.createElement('a')
      link.href = url
      link.download = a.nombre
      link.click()
      URL.revokeObjectURL(url)
      return true
    } catch (e) {
      toast.error(`${a.nombre}: ${(e as Error).message}`)
      return false
    }
  }

  const bajarUno = async (a: ArchivoImpuestos, p: string) => {
    setBajando(a.id)
    await bajar(a, p)
    setBajando(null)
  }

  const bajarTodos = async (archivos: ArchivoImpuestos[], p: string) => {
    setBajando('todos')
    const n = archivos.filter((x) => x.listo).length
    const ok = await bajar({ id: 'todos', nombre: `Impuestos ${p.split('-').reverse().join('-')}.zip`, detalle: '', registros: n, listo: true }, p)
    setBajando(null)
    if (ok) toast.success(`Se bajó un ZIP con ${n} archivos`)
  }

  const error = datos && 'error' in datos ? datos.error : null
  const r = datos && !('error' in datos) ? datos : null

  return (
    <div className="space-y-6 p-6">
      <div>
        <h1 className="text-2xl font-bold">Impuestos del mes</h1>
        <p className="text-sm text-muted-foreground">Los archivos que se le mandan a la contadora para las DDJJ de IVA y de Convenio Multilateral, con el detalle por jurisdicción.</p>
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="periodo">Mes</Label>
          <Input id="periodo" type="month" value={periodo} onChange={(e) => setPeriodo(e.target.value)} className="w-44" />
        </div>
        <Button onClick={() => cargar(periodo)} disabled={cargando || !periodo}>
          {cargando && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Ver
        </Button>
      </div>

      {error && (
        <Card>
          <CardContent className="py-6 text-sm text-muted-foreground">{error}</CardContent>
        </Card>
      )}

      {r && (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Tarjeta titulo="IVA débito (ventas)" valor={r.iva.debito} nota={`${r.ventas.comprobantes} comprobantes · neto $ ${imp(r.ventas.neto)}`} />
            <Tarjeta titulo="IVA crédito (compras)" valor={r.iva.credito} nota={`${r.compras.comprobantes} comprobantes · neto $ ${imp(r.compras.neto)}`} />
            <Tarjeta titulo="Retenciones y percepciones de IVA" valor={r.iva.retenciones + r.iva.percepciones} nota={`Retenciones $ ${imp(r.iva.retenciones)} · percepciones $ ${imp(r.iva.percepciones)}`} />
            <Tarjeta titulo={`Saldo de IVA de ${r.mes}`} valor={r.iva.saldo} nota={r.iva.saldo >= 0 ? 'A pagar, antes de saldos a favor anteriores' : 'A favor'} />
          </div>

          {r.avisos.length > 0 && (
            <Card className="border-amber-300 bg-amber-50">
              <CardHeader className="pb-2">
                <CardTitle className="flex items-center gap-2 text-base text-amber-900">
                  <AlertTriangle className="h-4 w-4" />
                  Hay {r.avisos.length} {r.avisos.length === 1 ? 'dato para corregir' : 'datos para corregir'} antes de mandar los TXT
                </CardTitle>
              </CardHeader>
              <CardContent>
                <ul className="list-disc space-y-1 pl-5 text-sm text-amber-900">
                  {r.avisos.slice(0, 30).map((a, i) => (
                    <li key={i}>{a}</li>
                  ))}
                  {r.avisos.length > 30 && <li>… y {r.avisos.length - 30} más</li>}
                </ul>
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader className="flex flex-row items-center justify-between pb-2">
              <CardTitle className="text-base">Archivos para la contadora</CardTitle>
              <Button variant="outline" size="sm" onClick={() => bajarTodos(r.archivos, r.periodo)} disabled={bajando !== null}>
                {bajando === 'todos' ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Download className="mr-2 h-4 w-4" />}Bajar todos
              </Button>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Archivo</TableHead>
                    <TableHead>Qué es</TableHead>
                    <TableHead className="text-right">Registros</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {r.archivos.map((a) => (
                    <TableRow key={a.id}>
                      <TableCell className="whitespace-nowrap font-mono text-xs">
                        {a.nombre.endsWith('.xlsx') ? <FileSpreadsheet className="mr-2 inline h-4 w-4 text-emerald-700" /> : <FileText className="mr-2 inline h-4 w-4 text-slate-500" />}
                        {a.nombre}
                      </TableCell>
                      <TableCell className="text-sm">{a.detalle}</TableCell>
                      <TableCell className="text-right">{a.listo ? a.registros : '—'}</TableCell>
                      <TableCell className="text-right">
                        {a.listo ? (
                          <Button variant="ghost" size="sm" onClick={() => bajarUno(a, r.periodo)} disabled={bajando !== null}>
                            {bajando === a.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
                          </Button>
                        ) : (
                          <span className="text-xs font-medium text-amber-700">Faltan datos</span>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>

          <div className="grid gap-4 lg:grid-cols-2">
            <PorJurisdiccion titulo="Percepciones de IIBB sufridas (en compras)" filas={r.percepcionesIibb} />
            <PorJurisdiccion titulo="Retenciones de IIBB sufridas (en cobros)" filas={r.retencionesIibb} />
          </div>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">Otras retenciones del mes</CardTitle>
            </CardHeader>
            <CardContent>
              <Table>
                <TableBody>
                  {r.retenciones.map((x) => (
                    <TableRow key={x.titulo}>
                      <TableCell>{x.titulo}</TableCell>
                      <TableCell className="text-right text-muted-foreground">{x.cantidad}</TableCell>
                      <TableCell className="text-right">{imp(x.importe)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  )
}
