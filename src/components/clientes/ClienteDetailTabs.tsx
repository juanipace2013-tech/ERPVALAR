'use client'

import { useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  User,
  Wallet,
  FileText,
  BarChart3,
  ShieldCheck,
  AlertCircle,
} from 'lucide-react'
import TabDatosGenerales from './TabDatosGenerales'
import TabCuentaCorriente from './TabCuentaCorriente'
import TabFacturasAdeudadas from './TabFacturasAdeudadas'
import TabComercial from './TabComercial'
import TabAnalisisBCRA from './TabAnalisisBCRA'
import { esClienteExterior } from '@/lib/cliente-exterior'
import { useMotorContable } from '@/hooks/useMotorContable'

interface ColppyCustomer {
  id: string
  /** Id del cliente en el ERP (para cargarle cobros) */
  erpId?: string
  colppyId: string
  name: string
  businessName: string
  cuit: string
  taxCondition: string
  taxConditionDisplay: string
  address: string
  city: string
  province: string
  postalCode: string
  phone: string
  mobile: string
  email: string
  saldo: number
  priceMultiplier: number
  paymentTerms: string
  paymentTermsDays: number
  defaultTransportName: string
  defaultTransportAddress: string
  defaultTransportSchedule: string
  exchangeRateType?: string | null
  /** Cliente del exterior: país e ID fiscal (RUT, RUC...) tal como se cargó */
  country?: string
  taxIdExterior?: string | null
}

interface Props {
  colppyCustomer: ColppyCustomer
  cuit: string
  onCustomerUpdate?: (updated: Partial<ColppyCustomer>) => void
}

export default function ClienteDetailTabs({ colppyCustomer, cuit, onCustomerUpdate }: Props) {
  // ?tab=facturas abre directo en esa pestaña (desde Cobros)
  const tabPedida = useSearchParams().get('tab') || ''
  const tabInicial = ['general', 'facturas', 'cc', 'comercial', 'bcra'].includes(tabPedida) ? tabPedida : 'general'
  const [activeTab, setActiveTab] = useState(tabInicial)
  // Track which tabs have been activated (lazy loading)
  const [activatedTabs, setActivatedTabs] = useState<Set<string>>(new Set(['general', tabInicial]))

  const handleTabChange = (value: string) => {
    setActiveTab(value)
    setActivatedTabs((prev) => new Set([...prev, value]))
  }

  const colppyId = colppyCustomer.colppyId || ''
  // Cliente del exterior: sin análisis BCRA (no tiene CUIT argentino)
  const exterior = esClienteExterior(colppyCustomer)
  // Motor contable propio: la cuenta sale del motor por CUIT, no hace falta el vínculo con Colppy
  const motor = useMotorContable()
  const hasColppy = !!colppyId || (motor && (!!colppyCustomer.erpId || cuit.replace(/\D/g, '').length === 11))

  return (
    <Tabs value={activeTab} onValueChange={handleTabChange} className="w-full">
      <TabsList className={`grid w-full ${exterior ? 'grid-cols-4' : 'grid-cols-5'} h-auto`}>
        <TabsTrigger value="general" className="flex items-center gap-1.5 text-xs py-2">
          <User className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Datos Generales</span>
          <span className="sm:hidden">General</span>
        </TabsTrigger>
        <TabsTrigger value="facturas" className="flex items-center gap-1.5 text-xs py-2">
          <FileText className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Facturas Adeudadas</span>
          <span className="sm:hidden">Adeudadas</span>
        </TabsTrigger>
        <TabsTrigger value="cc" className="flex items-center gap-1.5 text-xs py-2">
          <Wallet className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Cuenta Corriente</span>
          <span className="sm:hidden">CC</span>
        </TabsTrigger>
        <TabsTrigger value="comercial" className="flex items-center gap-1.5 text-xs py-2">
          <BarChart3 className="h-3.5 w-3.5" />
          Comercial
        </TabsTrigger>
        {!exterior && (
          <TabsTrigger value="bcra" className="flex items-center gap-1.5 text-xs py-2">
            <ShieldCheck className="h-3.5 w-3.5" />
            BCRA
          </TabsTrigger>
        )}
      </TabsList>

      <div className="mt-4">
        <TabsContent value="general" className="mt-0">
          <TabDatosGenerales customer={colppyCustomer} cuit={cuit} onCustomerUpdate={onCustomerUpdate} />
        </TabsContent>

        <TabsContent value="facturas" className="mt-0">
          {activatedTabs.has('facturas') && (
            hasColppy ? (
              <TabFacturasAdeudadas colppyId={colppyId} customerId={colppyCustomer.erpId} cuit={cuit} nombre={colppyCustomer.businessName || colppyCustomer.name} />
            ) : (
              <div className="flex flex-col items-center justify-center py-12 text-gray-500">
                <AlertCircle className="h-8 w-8 mb-2 text-gray-400" />
                <p className="font-medium">Cliente no vinculado a Colppy</p>
                <p className="text-sm mt-1">Las facturas adeudadas se cargan desde Colppy. Este cliente aún no fue sincronizado.</p>
              </div>
            )
          )}
        </TabsContent>

        <TabsContent value="cc" className="mt-0">
          {activatedTabs.has('cc') && (
            hasColppy ? (
              <TabCuentaCorriente colppyId={colppyId} customerId={colppyCustomer.erpId} cuit={cuit} saldoInicial={colppyCustomer.saldo} />
            ) : (
              <div className="flex flex-col items-center justify-center py-12 text-gray-500">
                <AlertCircle className="h-8 w-8 mb-2 text-gray-400" />
                <p className="font-medium">Cliente no vinculado a Colppy</p>
                <p className="text-sm mt-1">La cuenta corriente se carga desde Colppy. Este cliente aún no fue sincronizado.</p>
              </div>
            )
          )}
        </TabsContent>

        <TabsContent value="comercial" className="mt-0">
          {activatedTabs.has('comercial') && (
            <TabComercial cuit={cuit} />
          )}
        </TabsContent>

        <TabsContent value="bcra" className="mt-0">
          {activatedTabs.has('bcra') && (
            <TabAnalisisBCRA cuit={cuit} />
          )}
        </TabsContent>
      </div>
    </Tabs>
  )
}
