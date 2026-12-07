/**
 * Filtro barato (sin IA) de renglones de COMPR.AR por rubro de VAL ARG.
 *
 * Los procesos del Estado suelen ser compras de ferretería de cientos de
 * renglones con una o ninguna válvula. Solo los renglones que pasan este
 * filtro se guardan y se mandan a clasificar con IA.
 *
 * La descripción de un renglón es "NOMBRE DEL ÍTEM; ATRIBUTO: VALOR, ...".
 * Se mira solo el NOMBRE (antes del ';') para no caer en cosas como
 * "BARBIJOS; TIPO: COPA N95 SIN VALVULA".
 */

const PALABRAS: RegExp[] = [
  /\bVALVULAS?\b/,
  /\bELECTROVALVULAS?\b/,
  /\bMANOMETROS?\b/,
  /\bMANOVACUOMETROS?\b/,
  /\bVACUOMETROS?\b/,
  /\bTERMOMETROS?\b/,
  /\bPRESOSTATOS?\b/,
  /\bLLAVES? (DE PASO|ESFERICAS?|ESCLUSAS?|EXCLUSAS?|GLOBO|MARIPOSA)\b/,
  /\bACTUADOR(ES)?\b/,
  /\bAPAREJOS?\b/,
  /\bPOLIPASTOS?\b/,
  /\bTRAMPAS? (DE|P\/) ?VAPOR\b/,
  /\bFILTROS? (Y|TIPO Y)\b/,
  /\bJUNTAS? DE (EXPANSION|DESARME)\b/,
]

// Nombres que matchean las palabras de arriba pero nunca son nuestros.
const EXCLUIR: RegExp[] = [
  /\b(MEDICINAL(ES)?|QUIRURGIC[AO]S?|BIOMEDIC[AO]S?|HEMOSTATIC[AO]S?)\b/,
  /\bTERMOMETROS? (CLINICO|DIGITAL CLINICO|INFRARROJO|DE MAXIMA|P\/HELADERA)/,
  /\bVALVULAS? (CARDIACA|DE MOTOR|P\/MOTOR|P\/NEUMATICO|DE NEUMATICO|P\/CAMARA)/,
]

function normalizar(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
}

/** Nombre del ítem: lo que va antes del primer ';' de la descripción. */
export function nombreItem(descripcion: string): string {
  const i = descripcion.indexOf(';')
  return (i >= 0 ? descripcion.slice(0, i) : descripcion).trim()
}

export function esRenglonDeRubro(descripcion: string): boolean {
  const nombre = normalizar(nombreItem(descripcion))
  if (EXCLUIR.some((re) => re.test(nombre))) return false
  return PALABRAS.some((re) => re.test(nombre))
}
