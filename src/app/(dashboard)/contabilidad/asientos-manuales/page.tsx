'use client'

/**
 * Asientos manuales en la contabilidad propia (lo que en Colppy era "Nuevo
 * asiento a diario"): pago de SICORE, IVA, IIBB, sueldos, gastos bancarios.
 * Carga, listado, detalle y anulación (contraasiento). Solo con el motor prendido.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Ban, Eye, Loader2, Plus, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { getLocalDateString } from '@/lib/utils'
import type { AsientoMotorDetalle, AsientoMotorResumen, CuentaMotor } from '@/lib/motor/asientos'

interface Renglon {
  cuenta: string
  comentario: string
  debe: string
  haber: string
}

const VACIO: Renglon = { cuenta: '', comentario: '', debe: '', haber: '' }
const imp = (n: number) => n.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const pesos = (centavos: number) => `$ ${imp(centavos / 100)}`
const fechaAr = (iso: string) => iso.split('-').reverse().join('/')
const etiqueta = (c: CuentaMotor) => `${c.code} · ${c.name}`
const nuevaClave = () => crypto.randomUUID()

/** "1.233.741,60" → 1233741.6 (NaN si no es un número). Sin coma, un punto seguido de 3 dígitos es de miles. */
function aNumero(s: string): number {
  let t = s.replace(/[\s$]/g, '')
  if (t === '') return NaN
  if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.')
  else if (/^\d{1,3}(\.\d{3})+$/.test(t)) t = t.replace(/\./g, '')
  return /^\d+(\.\d+)?$/.test(t) ? Number(t) : NaN
}
const valor = (s: string) => (Number.isFinite(aNumero(s)) ? aNumero(s) : 0)
const acomodar = (s: string) => (Number.isFinite(aNumero(s)) && aNumero(s) > 0 ? imp(aNumero(s)) : s.trim() === '0' ? '' : s)

type Leido = { cuentas: CuentaMotor[]; asientos: AsientoMotorResumen[] } | { error: string }

async function pedirAsientos(): Promise<Leido> {
  try {
    const r = await fetch('/api/motor/asientos')
    const d = await r.json()
    return r.ok ? d : { error: d.error || 'No se pudieron leer los asientos' }
  } catch {
    return { error: 'No se pudieron leer los asientos' }
  }
}

export default function AsientosManualesPage() {
  const [cuentas, setCuentas] = useState<CuentaMotor[]>([])
  const [asientos, setAsientos] = useState<AsientoMotorResumen[]>([])
  const [cargando, setCargando] = useState(true)
  const [aviso, setAviso] = useState<string | null>(null)

  const [clave, setClave] = useState(nuevaClave)
  const [fecha, setFecha] = useState(getLocalDateString())
  const [descripcion, setDescripcion] = useState('')
  const [renglones, setRenglones] = useState<Renglon[]>([{ ...VACIO }, { ...VACIO }])
  const [guardando, setGuardando] = useState(false)

  const [detalle, setDetalle] = useState<AsientoMotorDetalle | null>(null)
  const [aAnular, setAAnular] = useState<AsientoMotorResumen | null>(null)
  const [motivo, setMotivo] = useState('')
  const [fechaAnulacion, setFechaAnulacion] = useState(getLocalDateString())
  const [anulando, setAnulando] = useState(false)

  const aplicar = useCallback((r: Leido) => {
    if ('error' in r) setAviso(r.error)
    else {
      setAviso(null)
      setCuentas(r.cuentas)
      setAsientos(r.asientos)
    }
    setCargando(false)
  }, [])
  const leer = useCallback(() => pedirAsientos().then(aplicar), [aplicar])

  useEffect(() => {
    let vivo = true
    pedirAsientos().then((r) => {
      if (vivo) aplicar(r)
    })
    return () => {
      vivo = false
    }
  }, [aplicar])

  const porEtiqueta = useMemo(() => new Map(cuentas.map((c) => [etiqueta(c), c])), [cuentas])
  /** Lo escrito en el campo → la cuenta: la etiqueta entera, o el código solo */
  const cuentaDe = useCallback(
    (texto: string) => porEtiqueta.get(texto.trim()) ?? cuentas.find((c) => c.code === texto.trim().split(/\s/)[0]) ?? null,
    [porEtiqueta, cuentas]
  )

  const totalDebe = useMemo(() => renglones.reduce((a, r) => a + Math.round(valor(r.debe) * 100), 0), [renglones])
  const totalHaber = useMemo(() => renglones.reduce((a, r) => a + Math.round(valor(r.haber) * 100), 0), [renglones])
  const diferencia = totalDebe - totalHaber

  const cambiar = (i: number, cambio: Partial<Renglon>) => setRenglones((rs) => rs.map((r, j) => (j === i ? { ...r, ...cambio } : r)))

  const limpiar = () => {
    setClave(nuevaClave())
    setDescripcion('')
    setRenglones([{ ...VACIO }, { ...VACIO }])
  }

  const cargar = async () => {
    const usados = renglones.filter((r) => r.cuenta.trim() || r.debe.trim() || r.haber.trim())
    for (const [i, r] of usados.entries()) {
      const c = cuentaDe(r.cuenta)
      if (!c) return toast.error(`Renglón ${i + 1}: elegí la cuenta de la lista`)
      if (!c.manual) return toast.error(`${c.code} ${c.name} no admite asientos manuales: ${c.reason}`)
      for (const t of [r.debe, r.haber]) if (t.trim() && !Number.isFinite(aNumero(t))) return toast.error(`Renglón ${i + 1}: "${t}" no es un importe`)
    }
    setGuardando(true)
    try {
      const r = await fetch('/api/motor/asientos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idempotencyKey: clave,
          fecha,
          descripcion,
          lineas: usados.map((x) => ({ cuenta: cuentaDe(x.cuenta)!.code, debe: valor(x.debe), haber: valor(x.haber), comentario: x.comentario })),
        }),
      })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) return toast.error(d.error || 'No se pudo cargar el asiento')
      toast.success(d.duplicado ? 'El asiento ya estaba cargado' : 'Asiento cargado')
      limpiar()
      await leer()
    } catch {
      toast.error('No se pudo confirmar si el asiento quedó cargado. Volvé a tocar "Cargar asiento": no se duplica.')
    } finally {
      setGuardando(false)
    }
  }

  const ver = async (id: string) => {
    const r = await fetch(`/api/motor/asientos/${encodeURIComponent(id)}`)
    const d = await r.json().catch(() => ({}))
    if (!r.ok) return toast.error(d.error || 'No se pudo leer el asiento')
    setDetalle(d)
  }

  const anular = async () => {
    if (!aAnular) return
    setAnulando(true)
    try {
      const r = await fetch(`/api/motor/asientos/${encodeURIComponent(aAnular.id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fecha: fechaAnulacion, motivo }),
      })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) return toast.error(d.error || 'No se pudo anular el asiento')
      toast.success(`Asiento N° ${aAnular.number} anulado`)
      setAAnular(null)
      setMotivo('')
      await leer()
    } finally {
      setAnulando(false)
    }
  }

  if (cargando) {
    return (
      <div className="flex items-center gap-2 py-16 text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Cargando asientos…
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Asientos manuales</h1>
        <p className="text-sm text-muted-foreground">Pago de SICORE, IVA, Ingresos Brutos, sueldos y cargas sociales, gastos bancarios.</p>
      </div>

      {aviso ? (
        <Card>
          <CardContent className="py-8 text-sm text-muted-foreground">{aviso}</CardContent>
        </Card>
      ) : (
        <>
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-lg">Nuevo asiento</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-[180px_1fr]">
                <div className="space-y-1">
                  <Label htmlFor="fecha">Fecha</Label>
                  <Input id="fecha" type="date" value={fecha} onChange={(e) => setFecha(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="descripcion">Descripción</Label>
                  <Input id="descripcion" maxLength={500} placeholder="Ej.: Pago SICORE 1ª quincena 01/2027" value={descripcion} onChange={(e) => setDescripcion(e.target.value)} />
                </div>
              </div>

              <datalist id="cuentas-motor">
                {cuentas.filter((c) => c.manual).map((c) => (
                  <option key={c.code} value={etiqueta(c)} />
                ))}
              </datalist>

              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="min-w-[280px]">Cuenta</TableHead>
                      <TableHead className="min-w-[180px]">Comentario</TableHead>
                      <TableHead className="w-40 text-right">Debe</TableHead>
                      <TableHead className="w-40 text-right">Haber</TableHead>
                      <TableHead className="w-10" />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {renglones.map((r, i) => {
                      const c = r.cuenta.trim() ? cuentaDe(r.cuenta) : null
                      const mal = r.cuenta.trim() !== '' && (!c || !c.manual)
                      return (
                        <TableRow key={i}>
                          <TableCell>
                            <Input
                              className={`h-8 ${mal ? 'border-red-500' : ''}`}
                              list="cuentas-motor"
                              aria-label={`Cuenta del renglón ${i + 1}`}
                              placeholder="Código o nombre de la cuenta"
                              value={r.cuenta}
                              onChange={(e) => cambiar(i, { cuenta: e.target.value })}
                              onBlur={() => c && cambiar(i, { cuenta: etiqueta(c) })}
                            />
                            {c && !c.manual && <p className="mt-1 text-xs text-red-700">No admite asientos manuales: {c.reason}</p>}
                          </TableCell>
                          <TableCell>
                            <Input className="h-8" aria-label={`Comentario del renglón ${i + 1}`} maxLength={500} value={r.comentario} onChange={(e) => cambiar(i, { comentario: e.target.value })} />
                          </TableCell>
                          <TableCell>
                            <Input
                              className="h-8 text-right"
                              inputMode="decimal"
                              aria-label={`Debe del renglón ${i + 1}`}
                              value={r.debe}
                              onChange={(e) => cambiar(i, { debe: e.target.value, ...(e.target.value.trim() ? { haber: '' } : {}) })}
                              onBlur={() => cambiar(i, { debe: acomodar(r.debe) })}
                            />
                          </TableCell>
                          <TableCell>
                            <Input
                              className="h-8 text-right"
                              inputMode="decimal"
                              aria-label={`Haber del renglón ${i + 1}`}
                              value={r.haber}
                              onChange={(e) => cambiar(i, { haber: e.target.value, ...(e.target.value.trim() ? { debe: '' } : {}) })}
                              onBlur={() => cambiar(i, { haber: acomodar(r.haber) })}
                            />
                          </TableCell>
                          <TableCell>
                            <Button variant="ghost" size="icon" className="h-8 w-8" aria-label={`Quitar el renglón ${i + 1}`} disabled={renglones.length <= 2} onClick={() => setRenglones((rs) => rs.filter((_, j) => j !== i))}>
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          </TableCell>
                        </TableRow>
                      )
                    })}
                    <TableRow>
                      <TableCell colSpan={2}>
                        <Button variant="outline" size="sm" onClick={() => setRenglones((rs) => [...rs, { ...VACIO }])}>
                          <Plus className="mr-1 h-4 w-4" /> Agregar renglón
                        </Button>
                      </TableCell>
                      <TableCell className="text-right font-semibold">{pesos(totalDebe)}</TableCell>
                      <TableCell className="text-right font-semibold">{pesos(totalHaber)}</TableCell>
                      <TableCell />
                    </TableRow>
                  </TableBody>
                </Table>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className={`text-sm ${diferencia === 0 ? 'text-muted-foreground' : 'font-medium text-red-700'}`}>
                  {diferencia === 0
                    ? totalDebe > 0
                      ? 'El asiento balancea.'
                      : 'Cargá los importes en el debe y en el haber.'
                    : `Diferencia de ${pesos(Math.abs(diferencia))}: falta en el ${diferencia > 0 ? 'haber' : 'debe'}.`}
                </p>
                <Button onClick={cargar} disabled={guardando || diferencia !== 0 || totalDebe === 0 || !descripcion.trim()}>
                  {guardando && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  Cargar asiento
                </Button>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-lg">Asientos cargados</CardTitle>
            </CardHeader>
            <CardContent>
              {asientos.length === 0 ? (
                <p className="py-6 text-center text-sm text-muted-foreground">Todavía no hay asientos manuales.</p>
              ) : (
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-16">N°</TableHead>
                        <TableHead className="w-28">Fecha</TableHead>
                        <TableHead>Descripción</TableHead>
                        <TableHead className="w-40 text-right">Importe</TableHead>
                        <TableHead className="w-28" />
                        <TableHead className="w-24" />
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {asientos.map((a) => (
                        <TableRow key={a.id} className={a.reversed_by ? 'text-muted-foreground' : ''}>
                          <TableCell>{a.number}</TableCell>
                          <TableCell>{fechaAr(a.date)}</TableCell>
                          <TableCell>{a.description}</TableCell>
                          <TableCell className="text-right">{pesos(a.total)}</TableCell>
                          <TableCell>{a.reversed_by && <Badge variant="secondary">Anulado</Badge>}</TableCell>
                          <TableCell className="text-right">
                            <Button variant="ghost" size="icon" className="h-8 w-8" aria-label={`Ver el asiento ${a.number}`} onClick={() => ver(a.id)}>
                              <Eye className="h-4 w-4" />
                            </Button>
                            {!a.reversed_by && (
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-8 w-8"
                                aria-label={`Anular el asiento ${a.number}`}
                                onClick={() => {
                                  setFechaAnulacion(a.date)
                                  setMotivo('')
                                  setAAnular(a)
                                }}
                              >
                                <Ban className="h-4 w-4" />
                              </Button>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>
        </>
      )}

      <Dialog open={!!detalle} onOpenChange={(o) => !o && setDetalle(null)}>
        <DialogContent className="max-w-2xl">
          {detalle && (
            <>
              <DialogHeader>
                <DialogTitle>
                  Asiento N° {detalle.number} · {fechaAr(detalle.date)}
                </DialogTitle>
              </DialogHeader>
              <p className="text-sm">{detalle.description}</p>
              {detalle.reversed_by && <p className="text-sm text-red-700">Anulado con un contraasiento.</p>}
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Cuenta</TableHead>
                    <TableHead className="text-right">Debe</TableHead>
                    <TableHead className="text-right">Haber</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {detalle.lines.map((l, i) => (
                    <TableRow key={i}>
                      <TableCell>
                        {l.account} · {l.account_name}
                        {l.comment && <span className="block text-xs text-muted-foreground">{l.comment}</span>}
                      </TableCell>
                      <TableCell className="text-right">{l.debit ? pesos(l.debit) : ''}</TableCell>
                      <TableCell className="text-right">{l.credit ? pesos(l.credit) : ''}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={!!aAnular} onOpenChange={(o) => !o && setAAnular(null)}>
        <DialogContent>
          {aAnular && (
            <>
              <DialogHeader>
                <DialogTitle>Anular el asiento N° {aAnular.number}</DialogTitle>
              </DialogHeader>
              <p className="text-sm text-muted-foreground">
                {aAnular.description} · {pesos(aAnular.total)}. El asiento no se borra: se carga un contraasiento que lo deja en cero.
              </p>
              <div className="space-y-1">
                <Label htmlFor="fecha-anulacion">Fecha del contraasiento</Label>
                <Input id="fecha-anulacion" type="date" value={fechaAnulacion} onChange={(e) => setFechaAnulacion(e.target.value)} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="motivo">Motivo</Label>
                <Input id="motivo" maxLength={300} value={motivo} onChange={(e) => setMotivo(e.target.value)} />
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setAAnular(null)}>
                  No anular
                </Button>
                <Button variant="destructive" disabled={anulando || !motivo.trim()} onClick={anular}>
                  {anulando && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  Anular asiento
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
