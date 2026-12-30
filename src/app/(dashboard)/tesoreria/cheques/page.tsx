'use client'

/**
 * Cartera de cheques de clientes (e-cheqs y cheques físicos): qué hay para
 * endosar o depositar, qué vence y qué ya salió. Los datos son del motor
 * contable. Desde acá se depositan; el endoso se hace en la orden de pago.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Landmark, Loader2, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { getLocalDateString } from '@/lib/utils'
import type { ChequeCartera } from '@/lib/motor/cheques'
import { DIAS_AVISO_CHEQUE, DIAS_PLAZO_CHEQUE, plazoCheque } from '@/lib/motor/plazo-cheque'

const imp = (n: number) => `$ ${n.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const fechaAr = (iso: string) => iso.split('-').reverse().join('/')
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100

const ESTADOS: Record<ChequeCartera['estado'], { label: string; className: string }> = {
  EN_CARTERA: { label: 'En cartera', className: 'bg-blue-100 text-blue-800 border border-blue-300' },
  ENDOSADO: { label: 'Endosado', className: 'bg-purple-100 text-purple-800 border border-purple-300' },
  DEPOSITADO: { label: 'Depositado', className: 'bg-green-100 text-green-800 border border-green-300' },
  ANULADO: { label: 'Anulado', className: 'bg-gray-100 text-gray-600 border border-gray-300' },
}

function Tarjeta({ titulo, valor, nota, alerta }: { titulo: string; valor: string; nota: string; alerta?: boolean }) {
  return (
    <Card>
      <CardContent className="space-y-1 py-4">
        <div className="text-xs font-medium uppercase text-muted-foreground">{titulo}</div>
        <div className={`text-lg font-semibold ${alerta ? 'text-red-700' : ''}`}>{valor}</div>
        <div className="text-xs text-muted-foreground">{nota}</div>
      </CardContent>
    </Card>
  )
}

export default function CarteraChequesPage() {
  const hoy = getLocalDateString()
  const [cheques, setCheques] = useState<ChequeCartera[]>([])
  const [cuentas, setCuentas] = useState<string[]>([])
  const [cargando, setCargando] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [estado, setEstado] = useState<'EN_CARTERA' | 'TODOS'>('EN_CARTERA')
  const [tipo, setTipo] = useState<'TODOS' | 'ECHEQ' | 'FISICO'>('TODOS')
  const [orden, setOrden] = useState<'CERCA' | 'LEJOS' | 'IMPORTE'>('CERCA')
  const [elegidos, setElegidos] = useState<Set<string>>(new Set())
  const [cuenta, setCuenta] = useState('')
  const [fecha, setFecha] = useState(hoy)
  const [referencia, setReferencia] = useState('')
  const [confirmando, setConfirmando] = useState(false)
  const [enviando, setEnviando] = useState(false)
  // Misma clave mientras no cambie lo que se deposita: reintentar no duplica
  const clave = useRef<{ firma: string; uuid: string } | null>(null)

  const cargar = useCallback(async () => {
    setCargando(true)
    try {
      const r = await fetch('/api/tesoreria/cartera')
      const d = await r.json().catch(() => null)
      if (!r.ok) {
        setError(d?.error || `No se pudo leer la cartera (HTTP ${r.status})`)
        return
      }
      setError(null)
      setCheques(Array.isArray(d?.cheques) ? d.cheques : [])
      const cs: string[] = Array.isArray(d?.cuentas) ? d.cuentas : []
      setCuentas(cs)
      setCuenta((c) => c || cs.find((x) => /galicia/i.test(x)) || cs[0] || '')
      setElegidos(new Set())
    } catch {
      setError('No se pudo conectar con el servidor')
    } finally {
      setCargando(false)
    }
  }, [])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- carga inicial
    void cargar()
  }, [cargar])

  const enCartera = useMemo(() => cheques.filter((c) => c.estado === 'EN_CARTERA'), [cheques])
  // Hasta 30 días después de la fecha de pago se pueden depositar o endosar
  const fueraDePlazo = enCartera.filter((c) => plazoCheque(c.vencimiento, hoy).estado === 'VENCIDO')
  const porVencer = enCartera.filter((c) => plazoCheque(c.vencimiento, hoy).estado === 'POR_VENCER')
  const urgentes = [...fueraDePlazo, ...porVencer]
  const suma = (cs: ChequeCartera[]) => r2(cs.reduce((a, c) => a + c.importe, 0))
  const visibles = useMemo(
    () =>
      cheques
        .filter((c) => (estado === 'TODOS' || c.estado === 'EN_CARTERA') && (tipo === 'TODOS' || c.tipo === tipo))
        .sort(
          (a, b) =>
            Number(b.estado === 'EN_CARTERA') - Number(a.estado === 'EN_CARTERA') ||
            (orden === 'IMPORTE' ? b.importe - a.importe : orden === 'LEJOS' ? b.vencimiento.localeCompare(a.vencimiento) : a.vencimiento.localeCompare(b.vencimiento))
        ),
    [cheques, estado, tipo, orden]
  )
  const marcados = enCartera.filter((c) => elegidos.has(c.id))
  const totalMarcado = suma(marcados)

  const tildar = (id: string, v: boolean) =>
    setElegidos((s) => {
      const n = new Set(s)
      if (v) n.add(id)
      else n.delete(id)
      return n
    })

  async function depositar() {
    const pedido = { cuenta, fecha, cheques: marcados.map((c) => c.id), referencia: referencia.trim() }
    const firma = JSON.stringify(pedido)
    if (clave.current?.firma !== firma) clave.current = { firma, uuid: crypto.randomUUID() }
    setEnviando(true)
    try {
      const r = await fetch('/api/tesoreria/cartera/depositar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...pedido, idempotencyKey: clave.current.uuid }),
      })
      const d = await r.json().catch(() => null)
      if (!r.ok) {
        toast.error(d?.error || `No se pudo depositar (HTTP ${r.status})`)
        return
      }
      toast.success(`${marcados.length === 1 ? 'Cheque depositado' : `${marcados.length} cheques depositados`} en ${cuenta}: ${imp(totalMarcado)}`)
      clave.current = null
      setReferencia('')
      setConfirmando(false)
      await cargar()
    } catch {
      toast.error('No se pudo conectar con el servidor. Volvé a tocar "Depositar": no se duplica.')
    } finally {
      setEnviando(false)
    }
  }

  return (
    <div className="space-y-6 p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-3xl font-bold text-gray-900">Cheques en cartera</h1>
          <p className="text-muted-foreground">
            E-cheqs y cheques físicos recibidos de clientes. Desde acá se depositan; para endosar uno a un proveedor, elegilo como medio en la orden de pago.
          </p>
        </div>
        <Button variant="outline" onClick={() => void cargar()} disabled={cargando}>
          {cargando ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />}
          Actualizar
        </Button>
      </div>

      {error ? (
        <Card>
          <CardContent className="py-6 text-sm text-red-700">{error}</CardContent>
        </Card>
      ) : (
        <>
          <div className="grid gap-4 md:grid-cols-4">
            <Tarjeta titulo="En cartera" valor={imp(suma(enCartera))} nota={`${enCartera.length} ${enCartera.length === 1 ? 'cheque' : 'cheques'}`} />
            <Tarjeta
              titulo="E-cheqs"
              valor={imp(suma(enCartera.filter((c) => c.tipo === 'ECHEQ')))}
              nota={`${enCartera.filter((c) => c.tipo === 'ECHEQ').length} en cartera`}
            />
            <Tarjeta
              titulo="Cheques físicos"
              valor={imp(suma(enCartera.filter((c) => c.tipo === 'FISICO')))}
              nota={`${enCartera.filter((c) => c.tipo === 'FISICO').length} en cartera`}
            />
            <Tarjeta
              titulo="Plazo por vencer"
              valor={imp(suma(urgentes))}
              nota={
                urgentes.length
                  ? `${porVencer.length} con ${DIAS_AVISO_CHEQUE} días o menos para endosar o depositar${fueraDePlazo.length ? ` · ${fueraDePlazo.length} fuera de plazo` : ''}`
                  : `Ninguno cerca del límite de ${DIAS_PLAZO_CHEQUE} días`
              }
              alerta={urgentes.length > 0}
            />
          </div>

          <Card>
            <CardContent className="space-y-4 py-4">
              <div className="flex flex-wrap items-end gap-3">
                <div className="space-y-1">
                  <Label className="text-xs">Mostrar</Label>
                  <Select value={estado} onValueChange={(v) => setEstado(v as typeof estado)}>
                    <SelectTrigger className="w-44" aria-label="Estado">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="EN_CARTERA">Solo en cartera</SelectItem>
                      <SelectItem value="TODOS">Todos (con historial)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Tipo</Label>
                  <Select value={tipo} onValueChange={(v) => setTipo(v as typeof tipo)}>
                    <SelectTrigger className="w-44" aria-label="Tipo de cheque">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="TODOS">E-cheqs y físicos</SelectItem>
                      <SelectItem value="ECHEQ">Solo e-cheqs</SelectItem>
                      <SelectItem value="FISICO">Solo físicos</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Ordenar por</Label>
                  <Select value={orden} onValueChange={(v) => setOrden(v as typeof orden)}>
                    <SelectTrigger className="w-56" aria-label="Orden">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="CERCA">Vencimiento: más cercano primero</SelectItem>
                      <SelectItem value="LEJOS">Vencimiento: más lejano primero</SelectItem>
                      <SelectItem value="IMPORTE">Importe: mayor primero</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="ml-auto flex flex-wrap items-end gap-3 rounded-md border bg-muted/40 p-3">
                  <div className="space-y-1">
                    <Label className="text-xs">Depositar en</Label>
                    <Select value={cuenta} onValueChange={setCuenta}>
                      <SelectTrigger className="w-52" aria-label="Banco del depósito">
                        <SelectValue placeholder="Banco" />
                      </SelectTrigger>
                      <SelectContent>
                        {cuentas.map((c) => (
                          <SelectItem key={c} value={c}>
                            {c}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs" htmlFor="fecha-deposito">
                      Fecha de acreditación
                    </Label>
                    <Input id="fecha-deposito" type="date" value={fecha} max={hoy} onChange={(e) => setFecha(e.target.value)} className="w-40" />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs" htmlFor="nro-deposito">
                      N° de depósito (opcional)
                    </Label>
                    <Input id="nro-deposito" value={referencia} maxLength={40} onChange={(e) => setReferencia(e.target.value)} className="w-40" />
                  </div>
                  <Button disabled={!marcados.length || !cuenta || !fecha} onClick={() => setConfirmando(true)}>
                    <Landmark className="mr-2 h-4 w-4" />
                    Depositar {marcados.length ? `${marcados.length} · ${imp(totalMarcado)}` : ''}
                  </Button>
                </div>
              </div>

              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-10" />
                    <TableHead>Tipo</TableHead>
                    <TableHead>Número</TableHead>
                    <TableHead>Banco</TableHead>
                    <TableHead>Recibido de</TableHead>
                    <TableHead>Fecha de pago</TableHead>
                    <TableHead>Endosar o depositar hasta</TableHead>
                    <TableHead className="text-right">Importe</TableHead>
                    <TableHead>Estado</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visibles.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={9} className="py-8 text-center text-muted-foreground">
                        {cargando ? 'Leyendo la cartera…' : 'No hay cheques para mostrar.'}
                      </TableCell>
                    </TableRow>
                  )}
                  {visibles.map((c) => {
                    const plazo = c.estado === 'EN_CARTERA' ? plazoCheque(c.vencimiento, hoy) : null
                    return (
                      <TableRow key={c.id} className={elegidos.has(c.id) ? 'bg-green-50' : ''}>
                        <TableCell>
                          {c.estado === 'EN_CARTERA' && <Checkbox checked={elegidos.has(c.id)} onCheckedChange={(v) => tildar(c.id, v === true)} aria-label={`Elegir cheque ${c.numero}`} />}
                        </TableCell>
                        <TableCell>
                          <Badge variant="outline" className={c.tipo === 'FISICO' ? 'border-amber-400 bg-amber-50 text-amber-800' : 'border-sky-400 bg-sky-50 text-sky-800'}>
                            {c.tipo === 'FISICO' ? 'Físico' : 'E-cheq'}
                          </Badge>
                        </TableCell>
                        <TableCell className="font-mono">{c.numero}</TableCell>
                        <TableCell className="max-w-[170px] truncate" title={c.banco}>
                          {c.banco}
                        </TableCell>
                        <TableCell className="max-w-[230px] truncate" title={c.cliente ?? ''}>
                          {c.cliente ?? '—'}
                        </TableCell>
                        <TableCell>{fechaAr(c.vencimiento)}</TableCell>
                        <TableCell>
                          {plazo && (
                            <span className={plazo.estado === 'VENCIDO' ? 'font-semibold text-red-700' : plazo.estado === 'POR_VENCER' ? 'font-semibold text-amber-700' : ''}>
                              {fechaAr(plazo.limite)}
                              <span className="ml-2 text-xs font-normal text-muted-foreground">
                                {plazo.estado === 'VENCIDO' ? 'fuera de plazo' : plazo.diasRestantes === 0 ? 'vence hoy' : `quedan ${plazo.diasRestantes} días`}
                              </span>
                            </span>
                          )}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-right font-mono">{imp(c.importe)}</TableCell>
                        <TableCell>
                          <span className={`rounded px-2 py-0.5 text-xs ${ESTADOS[c.estado].className}`}>{ESTADOS[c.estado].label}</span>
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </>
      )}

      <AlertDialog open={confirmando} onOpenChange={(v) => !enviando && setConfirmando(v)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>¿Depositar en {cuenta}?</AlertDialogTitle>
            <AlertDialogDescription>
              {marcados.length === 1 ? '1 cheque' : `${marcados.length} cheques`} por {imp(totalMarcado)}, con fecha {fechaAr(fecha)}. Salen de la cartera y entran al banco en la contabilidad.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button variant="outline" disabled={enviando} onClick={() => setConfirmando(false)}>
              Cancelar
            </Button>
            <Button disabled={enviando} onClick={() => void depositar()}>
              {enviando && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Depositar
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
