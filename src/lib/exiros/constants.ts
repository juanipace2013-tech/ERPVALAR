// Estados y veredictos de las licitaciones de Exiros. Strings planos (no enum
// de Prisma) para que el agente pueda evolucionar sin migración.

export const EXIROS_ESTADOS = [
  'NUEVA',
  'EN_PROCESO',
  'COTIZADA',
  'DECLINAR_PENDIENTE',
  'DECLINADA',
  'DECLINE_ERROR',
  'IGNORADA',
  'VENCIDA',
] as const

export type ExirosEstado = (typeof EXIROS_ESTADOS)[number]

export const EXIROS_VEREDICTOS = ['COTIZAR', 'REVISAR', 'DECLINAR'] as const

export type ExirosVeredicto = (typeof EXIROS_VEREDICTOS)[number]

// Transiciones permitidas desde la UI (PATCH /api/exiros/licitaciones/[numero]).
// DECLINADA es terminal y DECLINE_ERROR solo admite reintentar: las setea el agente.
// VENCIDA no se persiste: se computa al vuelo comparando `cierre` con now().
export const UI_TRANSICIONES: Record<string, ExirosEstado[]> = {
  NUEVA: ['EN_PROCESO', 'COTIZADA', 'IGNORADA', 'DECLINAR_PENDIENTE'],
  EN_PROCESO: ['NUEVA', 'COTIZADA', 'IGNORADA', 'DECLINAR_PENDIENTE'],
  COTIZADA: ['NUEVA'],
  IGNORADA: ['NUEVA'],
  DECLINAR_PENDIENTE: ['NUEVA'], // "Cancelar" antes de que el agente lo tome
  DECLINE_ERROR: ['DECLINAR_PENDIENTE'], // "Reintentar" un decline que falló
}

// Plataformas de origen de las licitaciones. El agente externo detecta y
// pushea de todas; el flujo de decline automático solo existe para EXIROS.
// ARIBA_PAMPA quedó de la primera versión (cuando Ariba era solo Pampa);
// hoy la cuenta de Ariba recibe de múltiples compradores (Pampa, Minera
// EXAR, Central Puerto, YPF LUZ, CocaCola Andina, Telecom) — la columna
// Empresa los distingue. Para filtrar/mostrar, ambas valen como "Ariba"
// (matchear con startsWith('ARIBA')).
// COMPRAR = COMPR.AR (compras del Estado nacional): la carga el cron
// /api/cron/comprar-sync del propio ERP leyendo el buscador público, sin agente.
export const EXIROS_PLATAFORMAS = ['EXIROS', 'ARIBA', 'ARIBA_PAMPA', 'COMPRAR'] as const

export type ExirosPlataforma = (typeof EXIROS_PLATAFORMAS)[number]

export const PLATAFORMA_LABELS: Record<string, string> = {
  EXIROS: 'Exiros',
  ARIBA: 'Ariba',
  ARIBA_PAMPA: 'Ariba',
  COMPRAR: 'COMPR.AR',
}

// Opciones del filtro de plataforma en la UI (ARIBA agrupa ARIBA_PAMPA)
export const PLATAFORMA_FILTRO_OPCIONES = [
  { value: 'EXIROS', label: 'Exiros' },
  { value: 'ARIBA', label: 'Ariba' },
  { value: 'COMPRAR', label: 'COMPR.AR' },
] as const

// Home del portal de proveedores de Exiros. El deep-link al evento requiere
// sesión activa en el Bidding Point; si da error hay que entrar primero acá.
export const EXIROS_PORTAL_URL = 'https://suppliersworkplace.exiros.com/EPR/Portal'

export function deepLinkExiros(idInterno: number | null | undefined): string | null {
  if (!idInterno) return null
  return `https://biddingpoint.exiros.com/BNE/supplier/Auction/Details/${idInterno}`
}
