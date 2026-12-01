'use client'

import DatosArcaCard from '@/components/clientes/DatosArcaCard'
import { useState, useEffect, useCallback, useMemo } from 'react'
import { flushSync } from 'react-dom'
import { useSearchParams, useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  LineChart,
  Line,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  ReferenceArea,
  ReferenceLine,
  Legend,
} from 'recharts'
import {
  Loader2,
  Search,
  ShieldCheck,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  ChevronUp,
  ChevronDown,
  ChevronsUpDown,
  History,
  Eye,
  RefreshCw,
  Printer,
} from 'lucide-react'
import { toast } from 'sonner'
import { useTipoCambioUsd } from '@/hooks/useTipoCambioUsd'

// ─── Tipos ───────────────────────────────────────────────────────────────────

interface Entidad {
  entidad: number
  entidadNombre?: string
  situacion: number
  fechaSituacion?: string
  diasAtrasoPago?: number
  monto?: number
  refinanciaciones?: boolean
  recategorizacionObligacion?: boolean
  situacionJuridica?: boolean
  procesoJudicial?: boolean
}

interface HistorialPeriodo {
  periodo: string
  entidades: Array<{ entidad: number; situacion: number; monto?: number; entidadNombre?: string }>
}

interface ChequeEntidad {
  entidad?: number
  entidadNombre?: string
  numeroCheque?: string
  fechaRechazo?: string
  monto?: number
  moneda?: string
  pagado?: boolean
  fechaPago?: string | null
}

interface Causal {
  causal?: number
  descripcionCausal?: string
  entidades?: ChequeEntidad[]
  cantidadCheques?: number
}

interface BcraResult {
  cuit: string
  denominacion: string
  denominacionOrigen?: 'erp' // el BCRA no informó razón social: nombre del cliente del ERP
  deudas: {
    status: number
    results?: {
      denominacion?: string
      periodoInformacion?: string
      entidades?: Entidad[]
    }
  } | null
  historicas: {
    status: number
    results?: {
      denominacion?: string
      periodos?: HistorialPeriodo[]
    }
  } | null
  cheques: {
    status: number
    results?: {
      denominacion?: string
      causales?: Causal[]
    }
  } | null
  resumen: {
    situacionPeor: number
    montoTotalDeuda: number
    cantidadEntidades: number
    cantidadChequesRechazados: number
    semaforo: 'verde' | 'amarillo' | 'rojo'
  }
}

interface SearchHistoryItem {
  id: string
  cuit: string
  customerName: string
  semaforo: string
  searchDate: string
  user: { id: string; name: string }
}

type SortField = 'fechaRechazo' | 'monto' | 'entidad' | 'estado'
type SortDir = 'asc' | 'desc'

// ─── Helpers ─────────────────────────────────────────────────────────────────

const MESES = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic']

function formatPeriodo(p: string): string {
  // El BCRA devuelve "YYYYMM" (ej: "202512"), no "YYYY-MM"
  const clean = p.replace('-', '')
  const year = clean.substring(0, 4)
  const month = clean.substring(4, 6)
  return `${MESES[parseInt(month) - 1]} ${year.slice(2)}`
}

function formatCuit(raw: string): string {
  const c = raw.replace(/\D/g, '')
  if (c.length !== 11) return raw
  return `${c.slice(0, 2)}-${c.slice(2, 10)}-${c.slice(10)}`
}

function formatMonto(n: number): string {
  return n.toLocaleString('es-AR', { minimumFractionDigits: 0, maximumFractionDigits: 0 })
}

// Los montos de deudas del BCRA vienen en MILES de pesos (los de cheques ya
// vienen en pesos). Se muestran multiplicados x1000 para que los vendedores
// lean valores reales, con equivalente aproximado en USD al TC vigente del ERP.
const milesAPesos = (miles: number) => miles * 1000

function formatUsd(pesos: number, tc: number): string {
  return (pesos / tc).toLocaleString('es-AR', { maximumFractionDigits: 0 })
}

function formatCompacto(pesos: number): string {
  return new Intl.NumberFormat('es-AR', {
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(pesos)
}

const SITUACION_LABEL: Record<number, string> = {
  0: 'Sin deuda informada',
  1: 'Normal',
  2: 'Con seguimiento',
  3: 'Con problemas',
  4: 'Alto riesgo',
  5: 'Irrecuperable',
}

const SITUACION_BADGE: Record<number, string> = {
  0: 'bg-green-100 text-green-800',
  1: 'bg-green-100 text-green-800',
  2: 'bg-cyan-100 text-cyan-800',
  3: 'bg-yellow-100 text-yellow-800',
  4: 'bg-orange-100 text-orange-800',
  5: 'bg-red-100 text-red-800',
}

// ─── Colores para entidades en gráfico de deuda ──────────────────────────────

const ENTITY_COLORS = [
  '#3b82f6', '#ef4444', '#22c55e', '#f59e0b', '#8b5cf6',
  '#ec4899', '#14b8a6', '#f97316', '#6366f1', '#84cc16',
  '#06b6d4', '#e11d48', '#10b981', '#d946ef', '#0ea5e9',
  '#a855f7', '#64748b', '#059669', '#dc2626', '#7c3aed',
]

// ─── Semáforo ─────────────────────────────────────────────────────────────────

function SemaforoIcon({ semaforo }: { semaforo: 'verde' | 'amarillo' | 'rojo' }) {
  if (semaforo === 'verde') return <CheckCircle2 className="h-8 w-8 text-green-500" />
  if (semaforo === 'amarillo') return <AlertTriangle className="h-8 w-8 text-yellow-500" />
  return <XCircle className="h-8 w-8 text-red-500" />
}

function semaforoLabel(s: 'verde' | 'amarillo' | 'rojo'): string {
  if (s === 'verde') return 'SITUACIÓN NORMAL'
  if (s === 'amarillo') return 'CON OBSERVACIONES'
  return 'SITUACIÓN IRREGULAR'
}

function semaforoColor(s: 'verde' | 'amarillo' | 'rojo'): string {
  if (s === 'verde') return 'border-green-300 bg-green-50'
  if (s === 'amarillo') return 'border-yellow-300 bg-yellow-50'
  return 'border-red-300 bg-red-50'
}

function semaforoBadgeColor(s: string): string {
  if (s === 'verde') return 'bg-green-100 text-green-800'
  if (s === 'amarillo') return 'bg-yellow-100 text-yellow-800'
  return 'bg-red-100 text-red-800'
}

// ─── Sort icon ────────────────────────────────────────────────────────────────

function SortIcon({ field, current, dir }: { field: SortField; current: SortField; dir: SortDir }) {
  if (field !== current) return <ChevronsUpDown className="h-3 w-3 ml-1 text-gray-400 inline print:hidden" />
  return dir === 'asc'
    ? <ChevronUp className="h-3 w-3 ml-1 text-blue-600 inline print:hidden" />
    : <ChevronDown className="h-3 w-3 ml-1 text-blue-600 inline print:hidden" />
}

// ─── Página principal ─────────────────────────────────────────────────────────

export default function AnalisisCrediticioPage() {
  const searchParams = useSearchParams()
  const router = useRouter()
  const [cuitInput, setCuitInput] = useState(searchParams.get('cuit') || '')
  const [loading, setLoading] = useState(false)
  const [result, setResult] = useState<BcraResult | null>(null)
  const [error, setError] = useState('')
  const tcUsd = useTipoCambioUsd()

  // ─── Estado historial ────────────────────────────────────────────────────────
  const [history, setHistory] = useState<SearchHistoryItem[]>([])
  const [loadingHistory, setLoadingHistory] = useState(false)
  const [histCuitFilter, setHistCuitFilter] = useState('')
  const [histDateFrom, setHistDateFrom] = useState('')
  const [histDateTo, setHistDateTo] = useState('')

  // ─── Estado filtros y ordenamiento ───────────────────────────────────────────
  const [filtroEntidad, setFiltroEntidad] = useState('todas')
  const [filtroCausal, setFiltroCausal] = useState('todas')
  const [filtroEstado, setFiltroEstado] = useState('todos')
  const [filtroFechaDesde, setFiltroFechaDesde] = useState('')
  const [filtroFechaHasta, setFiltroFechaHasta] = useState('')
  const [sortField, setSortField] = useState<SortField>('fechaRechazo')
  const [sortDir, setSortDir] = useState<SortDir>('desc')

  // Al imprimir los gráficos van con ancho fijo y sin animación: el
  // ResponsiveContainer no se re-mide a tiempo para la hoja A4.
  const [printing, setPrinting] = useState(false)

  useEffect(() => {
    const antes = () => flushSync(() => setPrinting(true))
    const despues = () => setPrinting(false)
    window.addEventListener('beforeprint', antes)
    window.addEventListener('afterprint', despues)
    return () => {
      window.removeEventListener('beforeprint', antes)
      window.removeEventListener('afterprint', despues)
    }
  }, [])

  const resetFiltros = useCallback(() => {
    setFiltroEntidad('todas')
    setFiltroCausal('todas')
    setFiltroEstado('todos')
    setFiltroFechaDesde('')
    setFiltroFechaHasta('')
    setSortField('fechaRechazo')
    setSortDir('desc')
  }, [])

  // ─── Fetch historial ─────────────────────────────────────────────────────────

  const fetchHistory = useCallback(async () => {
    try {
      setLoadingHistory(true)
      const params = new URLSearchParams()
      if (histCuitFilter.trim()) params.append('q', histCuitFilter.trim())
      if (histDateFrom) params.append('dateFrom', histDateFrom)
      if (histDateTo) params.append('dateTo', histDateTo)
      params.append('limit', '50')

      const res = await fetch(`/api/bcra/historial?${params.toString()}`)
      if (res.ok) {
        const data = await res.json()
        setHistory(data)
      }
    } catch (e) {
      console.error('Error fetching history:', e)
    } finally {
      setLoadingHistory(false)
    }
  }, [histCuitFilter, histDateFrom, histDateTo])

  useEffect(() => {
    fetchHistory()
  }, [fetchHistory])

  // ─── Cargar resultado desde historial ─────────────────────────────────────────

  const loadFromHistory = async (id: string) => {
    try {
      setLoading(true)
      setError('')
      setResult(null)
      resetFiltros()

      const res = await fetch(`/api/bcra/historial/${id}`)
      if (!res.ok) throw new Error('Error al cargar resultado')

      const data = await res.json()
      const bcraResult: BcraResult = data.result
      setResult(bcraResult)
      setCuitInput(data.cuit)
      router.replace(`/analisis-crediticio?cuit=${data.cuit}`, { scroll: false })
    } catch (e) {
      toast.error('Error al cargar consulta del historial')
    } finally {
      setLoading(false)
    }
  }

  const buscar = useCallback(
    async (cuit: string, forceRefresh = false) => {
      const clean = cuit.replace(/\D/g, '')
      if (clean.length !== 11) {
        setError('Ingrese un CUIT válido de 11 dígitos (ej: 30-71187675-4)')
        return
      }
      setLoading(true)
      setError('')
      setResult(null)
      resetFiltros()
      try {
        const url = `/api/bcra/${clean}${forceRefresh ? '?refresh=true' : ''}`
        const res = await fetch(url)
        if (!res.ok) {
          const err = await res.json()
          throw new Error(err.error || 'Error al consultar BCRA')
        }
        const data: BcraResult = await res.json()
        setResult(data)
        router.replace(`/analisis-crediticio?cuit=${clean}`, { scroll: false })
        // Guardar en sessionStorage para indicador en cotizaciones
        const key = `bcra_${clean}`
        sessionStorage.setItem(
          key,
          JSON.stringify({ semaforo: data.resumen.semaforo, ts: Date.now() })
        )
        // Refrescar historial
        fetchHistory()
        if (forceRefresh) toast.success('Datos actualizados desde BCRA')
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Error al consultar BCRA')
        toast.error('Error al consultar BCRA')
      } finally {
        setLoading(false)
      }
    },
    [router, resetFiltros, fetchHistory]
  )

  // Auto-buscar si viene con ?cuit= en la URL
  useEffect(() => {
    const cuit = searchParams.get('cuit')
    if (cuit) {
      setCuitInput(cuit)
      buscar(cuit)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ─── Chart data (situación línea) ──────────────────────────────────────────

  const chartData = useMemo(() => {
    const periodos = result?.historicas?.results?.periodos ?? []
    return periodos
      .sort((a, b) => a.periodo.localeCompare(b.periodo))
      .slice(-24)
      .map((p) => ({
        mes: formatPeriodo(p.periodo),
        periodo: p.periodo,
        // 0 = el BCRA no informa deuda ese mes (no es lo mismo que situación 1)
        situacion:
          p.entidades.length > 0
            ? Math.max(...p.entidades.map((e) => Number(e.situacion) || 0))
            : 0,
      }))
  }, [result])

  // ─── Chart data (deuda por entidad - stacked bar) ──────────────────────────

  const { debtChartData, debtEntityNames } = useMemo(() => {
    const periodos = result?.historicas?.results?.periodos ?? []
    if (periodos.length === 0) return { debtChartData: [], debtEntityNames: [] as string[] }

    // Collect all unique entity names
    const entitySet = new Set<string>()
    const sorted = [...periodos].sort((a, b) => a.periodo.localeCompare(b.periodo)).slice(-24)

    for (const p of sorted) {
      for (const e of p.entidades) {
        const name = e.entidadNombre || `Entidad ${e.entidad}`
        entitySet.add(name)
      }
    }
    const entityNames = [...entitySet].sort()

    const data = sorted.map((p) => {
      const row: Record<string, string | number> = { mes: formatPeriodo(p.periodo) }
      for (const name of entityNames) {
        row[name] = 0
      }
      for (const e of p.entidades) {
        const name = e.entidadNombre || `Entidad ${e.entidad}`
        row[name] = milesAPesos(e.monto ?? 0)
      }
      return row
    })

    return { debtChartData: data, debtEntityNames: entityNames }
  }, [result])

  // ─── Entidades deuda actual ───────────────────────────────────────────────────

  const entidades: Entidad[] = result?.deudas?.results?.entidades ?? []

  // ─── Todos los cheques (lista plana) ─────────────────────────────────────────

  const allCheques: Array<ChequeEntidad & { descripcionCausal?: string }> = useMemo(() => {
    const causales = result?.cheques?.results?.causales ?? []
    const list: Array<ChequeEntidad & { descripcionCausal?: string }> = []
    for (const c of causales) {
      for (const ch of c.entidades ?? []) {
        list.push({ ...ch, descripcionCausal: c.descripcionCausal })
      }
    }
    return list
  }, [result])

  // ─── Opciones dinámicas para filtros ─────────────────────────────────────────

  const entidadesUnicas = useMemo(
    () =>
      [...new Set(allCheques.map((c) => c.entidadNombre || `Entidad ${c.entidad}`))].sort(),
    [allCheques]
  )

  const causalesUnicas = useMemo(
    () => [...new Set(allCheques.map((c) => c.descripcionCausal).filter(Boolean))].sort() as string[],
    [allCheques]
  )

  // ─── Cheques filtrados y ordenados ───────────────────────────────────────────

  const chequesFiltrados = useMemo(() => {
    let lista = [...allCheques]

    if (filtroEntidad !== 'todas')
      lista = lista.filter(
        (c) => (c.entidadNombre || `Entidad ${c.entidad}`) === filtroEntidad
      )
    if (filtroCausal !== 'todas')
      lista = lista.filter((c) => c.descripcionCausal === filtroCausal)
    if (filtroEstado === 'pagado') lista = lista.filter((c) => c.pagado)
    if (filtroEstado === 'impago') lista = lista.filter((c) => !c.pagado)
    if (filtroFechaDesde)
      lista = lista.filter((c) => c.fechaRechazo && c.fechaRechazo >= filtroFechaDesde)
    if (filtroFechaHasta)
      lista = lista.filter((c) => c.fechaRechazo && c.fechaRechazo <= filtroFechaHasta)

    lista.sort((a, b) => {
      let cmp = 0
      switch (sortField) {
        case 'fechaRechazo':
          cmp = (a.fechaRechazo ?? '').localeCompare(b.fechaRechazo ?? '')
          break
        case 'monto':
          cmp = (a.monto ?? 0) - (b.monto ?? 0)
          break
        case 'entidad':
          cmp = (a.entidadNombre || `Entidad ${a.entidad}`).localeCompare(
            b.entidadNombre || `Entidad ${b.entidad}`
          )
          break
        case 'estado':
          cmp = Number(a.pagado ?? false) - Number(b.pagado ?? false)
          break
      }
      return sortDir === 'asc' ? cmp : -cmp
    })

    return lista
  }, [allCheques, filtroEntidad, filtroCausal, filtroEstado, filtroFechaDesde, filtroFechaHasta, sortField, sortDir])

  // ─── Resumen cheques por causal ───────────────────────────────────────────────

  const resumenCheques = useMemo(() => {
    const porCausal: Record<string, { cantidad: number; monto: number; pagados: number; montoPagado: number }> = {}
    for (const ch of allCheques) {
      const causal = ch.descripcionCausal ?? 'OTRAS'
      if (!porCausal[causal]) porCausal[causal] = { cantidad: 0, monto: 0, pagados: 0, montoPagado: 0 }
      porCausal[causal].cantidad++
      porCausal[causal].monto += ch.monto ?? 0
      if (ch.pagado) {
        porCausal[causal].pagados++
        porCausal[causal].montoPagado += ch.monto ?? 0
      }
    }
    const totalCantidad = allCheques.length
    const totalMonto = allCheques.reduce((s, c) => s + (c.monto ?? 0), 0)
    const totalPagados = allCheques.filter((c) => c.pagado).length
    const totalMontoPagado = allCheques.filter((c) => c.pagado).reduce((s, c) => s + (c.monto ?? 0), 0)
    return { porCausal, totalCantidad, totalMonto, totalPagados, totalMontoPagado }
  }, [allCheques])

  // ─── Imprimir informe para el cliente ─────────────────────────────────────────

  const imprimir = () => {
    if (!result) return
    // El informe lleva todos los cheques, no solo los filtrados en pantalla
    flushSync(() => {
      resetFiltros()
      setPrinting(true)
    })
    // El título del documento es el nombre sugerido del PDF
    const tituloOriginal = document.title
    document.title = `Informe BCRA - ${result.denominacion || 'Sin denominación'} - ${formatCuit(result.cuit)}`
    window.print()
    document.title = tituloOriginal
  }

  const fechaEmision = new Date().toLocaleString('es-AR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })

  // ─── Handler de ordenamiento ──────────────────────────────────────────────────

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))
    } else {
      setSortField(field)
      setSortDir(field === 'fechaRechazo' ? 'desc' : 'asc')
    }
  }

  // ─── Render ───────────────────────────────────────────────────────────────────

  return (
    <div className="container mx-auto px-6 py-8 space-y-6 print:max-w-none print:p-0 print:space-y-4 print:[print-color-adjust:exact]">
      <style>{`@media print { @page { size: A4; margin: 12mm; } }`}</style>

      {/* Encabezado del informe impreso */}
      {result && (
        <div className="hidden print:flex items-end justify-between border-b-2 border-blue-600 pb-3">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/logo-valarg.png" alt="Val Arg" className="h-10 w-auto" />
          <div className="text-right">
            <p className="text-lg font-bold text-gray-900">Informe de Situación Crediticia</p>
            <p className="text-xs text-gray-600">
              Central de Deudores del Sistema Financiero – BCRA · Emitido el {fechaEmision}
            </p>
          </div>
        </div>
      )}

      {/* Header */}
      <div className="flex items-center gap-3 print:hidden">
        <ShieldCheck className="h-8 w-8 text-blue-600" />
        <div>
          <h1 className="text-3xl font-bold text-gray-900">Análisis Crediticio BCRA</h1>
          <p className="text-gray-600 text-sm mt-0.5">
            Consulta la Central de Deudores del Banco Central de la República Argentina
          </p>
        </div>
      </div>

      {/* Buscador */}
      <Card className="print:hidden">
        <CardContent className="pt-6">
          <div className="flex gap-3 max-w-lg">
            <Input
              placeholder="CUIT: XX-XXXXXXXX-X"
              value={cuitInput}
              onChange={(e) => setCuitInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && buscar(cuitInput)}
              className="font-mono"
            />
            <Button
              onClick={() => buscar(cuitInput)}
              disabled={loading}
              className="bg-blue-600 hover:bg-blue-700 whitespace-nowrap"
            >
              {loading ? (
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              ) : (
                <Search className="h-4 w-4 mr-2" />
              )}
              Consultar
            </Button>
          </div>
          {error && (
            <div className="flex items-center gap-2 mt-2">
              <p className="text-red-600 text-sm">{error}</p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => buscar(cuitInput)}
                disabled={loading}
              >
                <RefreshCw className="h-3 w-3 mr-1" />
                Reintentar
              </Button>
            </div>
          )}
          <p className="text-xs text-gray-400 mt-2">
            Los resultados se almacenan en caché por 1 hora. Usá &quot;Actualizar datos&quot; para forzar reconsulta.
          </p>
        </CardContent>
      </Card>

      {/* Loading */}
      {loading && (
        <div className="flex justify-center py-12">
          <div className="text-center">
            <Loader2 className="h-10 w-10 animate-spin text-blue-600 mx-auto" />
            <p className="text-gray-500 mt-3">Consultando Central de Deudores BCRA...</p>
          </div>
        </div>
      )}

      {/* ─── Historial de búsquedas (cuando no hay resultado mostrado) ──────── */}
      {!result && !loading && (
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between">
              <CardTitle className="flex items-center gap-2">
                <History className="h-5 w-5 text-blue-600" />
                Últimas Consultas
              </CardTitle>
              <span className="text-sm text-gray-500">{history.length} consultas</span>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            {/* Filtros historial */}
            <div className="flex flex-wrap gap-3 items-end border rounded-lg p-3 bg-gray-50">
              <div>
                <label className="text-xs text-gray-500 mb-1 block">CUIT o nombre</label>
                <Input
                  placeholder="CUIT o nombre del cliente"
                  value={histCuitFilter}
                  onChange={(e) => setHistCuitFilter(e.target.value)}
                  className="h-8 text-sm w-56"
                />
              </div>
              <div>
                <label className="text-xs text-gray-500 mb-1 block">Desde</label>
                <Input
                  type="date"
                  value={histDateFrom}
                  onChange={(e) => setHistDateFrom(e.target.value)}
                  className="h-8 text-sm w-36"
                />
              </div>
              <div>
                <label className="text-xs text-gray-500 mb-1 block">Hasta</label>
                <Input
                  type="date"
                  value={histDateTo}
                  onChange={(e) => setHistDateTo(e.target.value)}
                  className="h-8 text-sm w-36"
                />
              </div>
              <Button
                variant="outline"
                size="sm"
                className="h-8"
                onClick={() => {
                  setHistCuitFilter('')
                  setHistDateFrom('')
                  setHistDateTo('')
                }}
              >
                Limpiar
              </Button>
            </div>

            {/* Tabla historial */}
            {loadingHistory ? (
              <div className="flex justify-center py-8">
                <Loader2 className="h-6 w-6 animate-spin text-blue-600" />
              </div>
            ) : history.length === 0 ? (
              <div className="text-center py-8 text-gray-500">
                <History className="h-10 w-10 text-gray-300 mx-auto mb-2" />
                <p>No hay consultas registradas</p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Fecha</TableHead>
                      <TableHead>CUIT</TableHead>
                      <TableHead>Denominación</TableHead>
                      <TableHead>Semáforo</TableHead>
                      <TableHead>Usuario</TableHead>
                      <TableHead className="text-right">Acciones</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {history.map((item) => (
                      <TableRow key={item.id} className="hover:bg-blue-50/30">
                        <TableCell className="whitespace-nowrap text-sm">
                          {new Date(item.searchDate).toLocaleDateString('es-AR', {
                            day: '2-digit',
                            month: '2-digit',
                            year: 'numeric',
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </TableCell>
                        <TableCell className="font-mono text-sm">
                          {formatCuit(item.cuit)}
                        </TableCell>
                        <TableCell className="font-medium">{item.customerName || '—'}</TableCell>
                        <TableCell>
                          <Badge className={semaforoBadgeColor(item.semaforo)}>
                            {item.semaforo === 'verde'
                              ? 'Normal'
                              : item.semaforo === 'amarillo'
                              ? 'Observaciones'
                              : 'Irregular'}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-sm text-gray-600">
                          {item.user.name}
                        </TableCell>
                        <TableCell className="text-right">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => loadFromHistory(item.id)}
                          >
                            <Eye className="h-4 w-4 mr-1" /> Ver
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Resultados */}
      {result && !loading && (
        <>
          <div className="flex items-center justify-between print:hidden">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setResult(null)
                setCuitInput('')
                router.replace('/analisis-crediticio', { scroll: false })
                fetchHistory()
              }}
              className="text-gray-600"
            >
              <History className="h-4 w-4 mr-1" /> Volver al historial
            </Button>
            <Button
              size="sm"
              onClick={imprimir}
              className="bg-blue-600 hover:bg-blue-700"
            >
              <Printer className="h-4 w-4 mr-1" /> Imprimir / PDF
            </Button>
          </div>

          {/* Card principal - Semáforo */}
          <Card className={`border-2 print:shadow-none print:break-inside-avoid ${semaforoColor(result.resumen.semaforo)}`}>
            <CardContent className="pt-6">
              <div className="flex items-start justify-between">
                <div className="flex items-center gap-4">
                  <SemaforoIcon semaforo={result.resumen.semaforo} />
                  <div>
                    <p
                      className={`text-lg font-bold ${
                        result.resumen.semaforo === 'verde'
                          ? 'text-green-700'
                          : result.resumen.semaforo === 'amarillo'
                          ? 'text-yellow-700'
                          : 'text-red-700'
                      }`}
                    >
                      {semaforoLabel(result.resumen.semaforo)}
                    </p>
                    <p className="text-xl font-semibold text-gray-900 mt-0.5">
                      {result.denominacion || '—'}
                    </p>
                    {result.denominacionOrigen === 'erp' && (
                      <p className="text-xs text-gray-500">
                        Nombre según el ERP: el BCRA no informa razón social para este CUIT
                      </p>
                    )}
                    <p className="text-sm text-gray-500 font-mono">{formatCuit(result.cuit)}</p>
                  </div>
                </div>
                <div className="text-right space-y-1">
                  <div>
                    <p className="text-xs text-gray-500">Deuda total</p>
                    <p className="text-lg font-bold text-gray-800">
                      ${formatMonto(milesAPesos(result.resumen.montoTotalDeuda))}
                    </p>
                    {tcUsd && (
                      <>
                        <p className="text-sm font-semibold text-blue-700">
                          ≈ USD {formatUsd(milesAPesos(result.resumen.montoTotalDeuda), tcUsd)}
                        </p>
                        <p className="text-[10px] text-gray-400">TC ${formatMonto(tcUsd)}</p>
                      </>
                    )}
                  </div>
                  <div>
                    <p className="text-xs text-gray-500">Entidades</p>
                    <p className="font-semibold">{result.resumen.cantidadEntidades}</p>
                  </div>
                  <div>
                    <p className="text-xs text-gray-500">Cheques rechazados</p>
                    <p
                      className={`font-semibold ${
                        result.resumen.cantidadChequesRechazados > 0
                          ? 'text-red-600'
                          : 'text-green-600'
                      }`}
                    >
                      {result.resumen.cantidadChequesRechazados}
                    </p>
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-between mt-3">
                {result.deudas?.results?.periodoInformacion ? (
                  <p className="text-xs text-gray-400">
                    Período de información: {formatPeriodo(result.deudas.results.periodoInformacion)}
                  </p>
                ) : <span />}
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-xs text-blue-600 hover:text-blue-800 h-7 px-2 print:hidden"
                  onClick={() => buscar(result.cuit, true)}
                  disabled={loading}
                >
                  <RefreshCw className={`h-3.5 w-3.5 mr-1 ${loading ? 'animate-spin' : ''}`} />
                  Actualizar datos
                </Button>
              </div>
            </CardContent>
          </Card>

          <DatosArcaCard cuit={result.cuit} className="print:shadow-none print:break-inside-avoid" />

          {/* Tabla deudas por entidad */}
          {entidades.length > 0 ? (
            <Card className="print:shadow-none print:break-inside-avoid">
              <CardHeader>
                <CardTitle>Deudas por Entidad</CardTitle>
              </CardHeader>
              <CardContent>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Entidad</TableHead>
                      <TableHead>Situación</TableHead>
                      <TableHead className="text-right">Monto ($)</TableHead>
                      <TableHead className="text-right">≈ USD</TableHead>
                      <TableHead className="text-right">Días atraso</TableHead>
                      <TableHead>Observaciones</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {entidades.map((e, i) => {
                      const obs = []
                      if (e.refinanciaciones) obs.push('Refinanciado')
                      if (e.recategorizacionObligacion) obs.push('Recategorizado')
                      if (e.situacionJuridica) obs.push('Sit. Jurídica')
                      if (e.procesoJudicial) obs.push('Proceso Judicial')
                      return (
                        <TableRow key={i}>
                          <TableCell>
                            <p className="font-medium">{e.entidadNombre || `Entidad ${e.entidad}`}</p>
                          </TableCell>
                          <TableCell>
                            <Badge className={SITUACION_BADGE[e.situacion] || SITUACION_BADGE[1]}>
                              {e.situacion} – {SITUACION_LABEL[e.situacion] || 'Desconocida'}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-right font-mono">
                            {e.monto != null ? formatMonto(milesAPesos(e.monto)) : '—'}
                          </TableCell>
                          <TableCell className="text-right font-mono text-blue-700">
                            {e.monto != null && tcUsd
                              ? formatUsd(milesAPesos(e.monto), tcUsd)
                              : '—'}
                          </TableCell>
                          <TableCell className="text-right">
                            {e.diasAtrasoPago != null ? (
                              <span className={e.diasAtrasoPago > 0 ? 'text-red-600 font-semibold' : ''}>
                                {e.diasAtrasoPago}
                              </span>
                            ) : (
                              '—'
                            )}
                          </TableCell>
                          <TableCell className="text-sm text-gray-500">
                            {obs.length > 0 ? obs.join(', ') : '—'}
                          </TableCell>
                        </TableRow>
                      )
                    })}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          ) : (
            <Card className="print:shadow-none print:break-inside-avoid">
              <CardContent className="py-8 text-center text-gray-500">
                <CheckCircle2 className="h-10 w-10 text-green-400 mx-auto mb-3" />
                Sin deudas registradas en la Central de Deudores
              </CardContent>
            </Card>
          )}

          {/* Gráfico historial 24 meses - situación */}
          {chartData.length > 0 && (
            <Card className="print:shadow-none print:break-inside-avoid">
              <CardHeader>
                <CardTitle>Evolución Histórica (últimos 24 meses)</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="h-64">
                  <ResponsiveContainer width={printing ? 640 : '100%'} height="100%">
                    <LineChart data={chartData} margin={{ top: 8, right: 16, left: 0, bottom: 8 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f0" />
                      <ReferenceArea y1={-0.5} y2={0.5} fill="#f3f4f6" fillOpacity={0.8} />
                      <ReferenceArea y1={0.5} y2={1.5} fill="#dcfce7" fillOpacity={0.6} />
                      <ReferenceArea y1={1.5} y2={3.5} fill="#fef9c3" fillOpacity={0.5} />
                      <ReferenceArea y1={3.5} y2={5.5} fill="#fee2e2" fillOpacity={0.5} />
                      <XAxis dataKey="mes" tick={{ fontSize: 10 }} interval="preserveStartEnd" />
                      <YAxis
                        domain={[-0.5, 5.5]}
                        ticks={[0, 1, 2, 3, 4, 5]}
                        tickFormatter={(v) => SITUACION_LABEL[v] ?? String(v)}
                        tick={{ fontSize: 10 }}
                        width={110}
                      />
                      <Tooltip
                        formatter={((value: number) => [
                          `${value} – ${SITUACION_LABEL[value] ?? ''}`,
                          'Situación',
                        ]) as never}
                        labelFormatter={(label) => `Período: ${label}`}
                      />
                      <ReferenceLine y={1} stroke="#22c55e" strokeDasharray="4 2" strokeWidth={1} />
                      <ReferenceLine y={3} stroke="#eab308" strokeDasharray="4 2" strokeWidth={1} />
                      <Line
                        type="monotone"
                        dataKey="situacion"
                        stroke="#2563eb"
                        strokeWidth={2.5}
                        dot={{ r: 3, fill: '#2563eb' }}
                        activeDot={{ r: 5 }}
                        connectNulls
                        isAnimationActive={!printing}
                      />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
                <div className="flex gap-4 justify-center mt-3 text-xs text-gray-500">
                  <span className="flex items-center gap-1">
                    <span className="inline-block w-3 h-3 rounded-sm bg-gray-200" /> Sin deuda informada (0)
                  </span>
                  <span className="flex items-center gap-1">
                    <span className="inline-block w-3 h-3 rounded-sm bg-green-200" /> Normal (1)
                  </span>
                  <span className="flex items-center gap-1">
                    <span className="inline-block w-3 h-3 rounded-sm bg-yellow-200" /> Seguimiento / Problemas (2-3)
                  </span>
                  <span className="flex items-center gap-1">
                    <span className="inline-block w-3 h-3 rounded-sm bg-red-200" /> Alto riesgo / Irrecup. (4-5)
                  </span>
                </div>
              </CardContent>
            </Card>
          )}

          {/* ─── Gráfico deuda por entidad (stacked bar) ──────────────────────── */}
          {debtChartData.length > 0 && debtEntityNames.length > 0 && (
            <Card className="bg-gray-900 border-gray-700 print:bg-white print:border-gray-300 print:shadow-none print:break-inside-avoid">
              <CardHeader>
                <CardTitle className="text-white print:text-gray-900">
                  Evolución de Deuda por Entidad (últimos 24 meses)
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div className="h-80">
                  <ResponsiveContainer width={printing ? 640 : '100%'} height="100%">
                    <BarChart data={debtChartData} margin={{ top: 8, right: 16, left: 0, bottom: 8 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#374151" />
                      <XAxis
                        dataKey="mes"
                        tick={{ fontSize: 10, fill: '#9ca3af' }}
                        interval="preserveStartEnd"
                      />
                      <YAxis
                        tick={{ fontSize: 10, fill: '#9ca3af' }}
                        tickFormatter={(v) => `$${formatCompacto(v)}`}
                      />
                      <Tooltip
                        contentStyle={{
                          backgroundColor: '#1f2937',
                          border: '1px solid #374151',
                          borderRadius: '8px',
                          color: '#f3f4f6',
                        }}
                        formatter={(value: number | undefined, name: string | undefined) => [
                          `$${formatMonto(value ?? 0)}`,
                          name ?? '',
                        ]}
                        labelFormatter={(label) => `Período: ${label}`}
                      />
                      <Legend
                        wrapperStyle={{ color: printing ? '#374151' : '#d1d5db', fontSize: '11px' }}
                      />
                      {debtEntityNames.map((name, idx) => (
                        <Bar
                          key={name}
                          dataKey={name}
                          stackId="debt"
                          fill={ENTITY_COLORS[idx % ENTITY_COLORS.length]}
                          isAnimationActive={!printing}
                        />
                      ))}
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </CardContent>
            </Card>
          )}

          {/* Cheques rechazados */}
          <Card className="print:shadow-none">
            <CardHeader>
              <CardTitle>Cheques Rechazados</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              {allCheques.length > 0 ? (
                <>
                  {/* ── Resumen por causal ───────────────────────────────── */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 print:grid-cols-3 print:break-inside-avoid">
                    {/* Tarjeta por cada causal */}
                    {Object.entries(resumenCheques.porCausal).map(([causal, datos]) => (
                      <div key={causal} className="border rounded-lg p-3 bg-red-50 border-red-200">
                        <p className="text-xs font-semibold text-red-700 uppercase truncate">{causal}</p>
                        <div className="mt-1 space-y-0.5">
                          <p className="text-sm text-gray-700">
                            Cantidad: <span className="font-semibold">{datos.cantidad}</span>
                          </p>
                          <p className="text-sm text-gray-700">
                            Monto: <span className="font-semibold">${formatMonto(datos.monto)}</span>
                          </p>
                          <p className="text-xs text-green-700 mt-1">
                            Pagados: {datos.pagados} de {datos.cantidad}
                            {datos.cantidad > 0 && (
                              <> ({((datos.pagados / datos.cantidad) * 100).toFixed(1)}%)</>
                            )}
                          </p>
                          <p className="text-xs text-green-700">
                            Monto abonado: ${formatMonto(datos.montoPagado)} de ${formatMonto(datos.monto)}
                            {datos.monto > 0 && (
                              <> ({((datos.montoPagado / datos.monto) * 100).toFixed(1)}%)</>
                            )}
                          </p>
                        </div>
                      </div>
                    ))}

                    {/* Tarjeta total */}
                    <div className="border rounded-lg p-3 bg-gray-50 border-gray-300">
                      <p className="text-xs font-semibold text-gray-700 uppercase">TOTAL</p>
                      <div className="mt-1 space-y-0.5">
                        <p className="text-sm text-gray-700">
                          Cantidad: <span className="font-semibold">{resumenCheques.totalCantidad}</span>
                        </p>
                        <p className="text-sm text-gray-700">
                          Monto: <span className="font-semibold">${formatMonto(resumenCheques.totalMonto)}</span>
                        </p>
                        <p className="text-xs text-green-700 mt-1">
                          Pagados: {resumenCheques.totalPagados} de {resumenCheques.totalCantidad}
                          {resumenCheques.totalCantidad > 0 && (
                            <> ({((resumenCheques.totalPagados / resumenCheques.totalCantidad) * 100).toFixed(1)}%)</>
                          )}
                        </p>
                        <p className="text-xs text-green-700">
                          Monto abonado: ${formatMonto(resumenCheques.totalMontoPagado)} de ${formatMonto(resumenCheques.totalMonto)}
                          {resumenCheques.totalMonto > 0 && (
                            <> ({((resumenCheques.totalMontoPagado / resumenCheques.totalMonto) * 100).toFixed(1)}%)</>
                          )}
                        </p>
                      </div>
                    </div>
                  </div>

                  {/* ── Filtros ──────────────────────────────────────────── */}
                  <div className="flex flex-wrap gap-3 items-end border rounded-lg p-3 bg-gray-50 print:hidden">
                    {/* Entidad */}
                    <div className="min-w-[160px]">
                      <label className="text-xs text-gray-500 mb-1 block">Entidad</label>
                      <Select value={filtroEntidad} onValueChange={setFiltroEntidad}>
                        <SelectTrigger className="h-8 text-sm">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="todas">Todas</SelectItem>
                          {entidadesUnicas.map((e) => (
                            <SelectItem key={e} value={e}>{e}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>

                    {/* Causal */}
                    <div className="min-w-[160px]">
                      <label className="text-xs text-gray-500 mb-1 block">Causal</label>
                      <Select value={filtroCausal} onValueChange={setFiltroCausal}>
                        <SelectTrigger className="h-8 text-sm">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="todas">Todas</SelectItem>
                          {causalesUnicas.map((c) => (
                            <SelectItem key={c} value={c}>{c}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>

                    {/* Estado */}
                    <div className="min-w-[130px]">
                      <label className="text-xs text-gray-500 mb-1 block">Estado</label>
                      <Select value={filtroEstado} onValueChange={setFiltroEstado}>
                        <SelectTrigger className="h-8 text-sm">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="todos">Todos</SelectItem>
                          <SelectItem value="pagado">Pagado</SelectItem>
                          <SelectItem value="impago">Impago</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>

                    {/* Fecha desde */}
                    <div>
                      <label className="text-xs text-gray-500 mb-1 block">Desde</label>
                      <Input
                        type="date"
                        value={filtroFechaDesde}
                        onChange={(e) => setFiltroFechaDesde(e.target.value)}
                        className="h-8 text-sm w-36"
                      />
                    </div>

                    {/* Fecha hasta */}
                    <div>
                      <label className="text-xs text-gray-500 mb-1 block">Hasta</label>
                      <Input
                        type="date"
                        value={filtroFechaHasta}
                        onChange={(e) => setFiltroFechaHasta(e.target.value)}
                        className="h-8 text-sm w-36"
                      />
                    </div>

                    {/* Limpiar filtros */}
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 self-end"
                      onClick={resetFiltros}
                    >
                      Limpiar
                    </Button>

                    {/* Contador */}
                    <span className="text-xs text-gray-500 self-end pb-1 ml-auto">
                      {chequesFiltrados.length} de {allCheques.length} cheques
                    </span>
                  </div>

                  {/* ── Tabla ─────────────────────────────────────────────── */}
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead
                            className="cursor-pointer select-none whitespace-nowrap hover:bg-gray-50"
                            onClick={() => handleSort('fechaRechazo')}
                          >
                            Fecha Rechazo
                            <SortIcon field="fechaRechazo" current={sortField} dir={sortDir} />
                          </TableHead>
                          <TableHead
                            className="cursor-pointer select-none hover:bg-gray-50"
                            onClick={() => handleSort('entidad')}
                          >
                            Entidad
                            <SortIcon field="entidad" current={sortField} dir={sortDir} />
                          </TableHead>
                          <TableHead>N Cheque</TableHead>
                          <TableHead
                            className="text-right cursor-pointer select-none hover:bg-gray-50"
                            onClick={() => handleSort('monto')}
                          >
                            Monto
                            <SortIcon field="monto" current={sortField} dir={sortDir} />
                          </TableHead>
                          <TableHead>Causal</TableHead>
                          <TableHead
                            className="cursor-pointer select-none hover:bg-gray-50"
                            onClick={() => handleSort('estado')}
                          >
                            Estado
                            <SortIcon field="estado" current={sortField} dir={sortDir} />
                          </TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {chequesFiltrados.length === 0 ? (
                          <TableRow>
                            <TableCell colSpan={6} className="text-center py-6 text-gray-400">
                              Sin resultados para los filtros aplicados
                            </TableCell>
                          </TableRow>
                        ) : (
                          chequesFiltrados.map((ch, i) => (
                            <TableRow key={i}>
                              <TableCell className="whitespace-nowrap">
                                {ch.fechaRechazo
                                  ? new Date(ch.fechaRechazo).toLocaleDateString('es-AR')
                                  : '—'}
                              </TableCell>
                              <TableCell className="text-sm">
                                {ch.entidadNombre || `Entidad ${ch.entidad}` || '—'}
                              </TableCell>
                              <TableCell className="font-mono">{ch.numeroCheque || '—'}</TableCell>
                              <TableCell className="text-right font-mono">
                                {ch.monto != null
                                  ? `${ch.moneda || 'ARS'} ${formatMonto(ch.monto)}`
                                  : '—'}
                              </TableCell>
                              <TableCell>
                                <Badge className="bg-red-100 text-red-800 text-xs whitespace-nowrap">
                                  {ch.descripcionCausal || '—'}
                                </Badge>
                              </TableCell>
                              <TableCell>
                                {ch.pagado ? (
                                  <Badge className="bg-green-100 text-green-800 text-xs">Pagado</Badge>
                                ) : (
                                  <Badge className="bg-red-100 text-red-800 text-xs">Impago</Badge>
                                )}
                              </TableCell>
                            </TableRow>
                          ))
                        )}
                      </TableBody>
                    </Table>
                  </div>
                </>
              ) : (
                <div className="text-center py-6 text-gray-500">
                  <CheckCircle2 className="h-8 w-8 text-green-400 mx-auto mb-2" />
                  <p>Sin cheques rechazados</p>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Pie del informe impreso */}
          <div className="hidden print:block border-t pt-3 text-[10px] leading-snug text-gray-500">
            <p>
              Fuente: Central de Deudores del Sistema Financiero del Banco Central de la República
              Argentina (BCRA), información de acceso público
              {result.deudas?.results?.periodoInformacion &&
                `, período ${formatPeriodo(result.deudas.results.periodoInformacion)}`}
              . Los montos de deuda que el BCRA publica en miles de pesos se expresan aquí en pesos.
              {tcUsd ? ` Equivalente en USD de referencia al tipo de cambio $${formatMonto(tcUsd)}.` : ''}
            </p>
            <p className="mt-1">Val Arg S.R.L. · Informe emitido el {fechaEmision}</p>
          </div>
        </>
      )}
    </div>
  )
}
