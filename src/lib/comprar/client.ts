/**
 * Cliente HTTP del buscador público de COMPR.AR. No usa login: todo lo que se
 * lee acá es la vista "ciudadano" del portal.
 *
 * Particularidades del sitio:
 *  - ASP.NET WebForms: buscar, paginar y abrir un proceso son POST con el
 *    __VIEWSTATE de la página anterior.
 *  - Necesita cookies (sesión + balanceador) y sigue redirects.
 *  - Declara charset=utf-8 pero manda los acentos en Latin-1.
 */

import {
  parseFormFields,
  parseListado,
  parsePaginas,
  parseRenglones,
  type ComprarProcesoListado,
  type ComprarRenglon,
} from './parser'

const BASE = 'https://comprar.gob.ar'
const BUSCADOR = `${BASE}/BuscarAvanzado.aspx`
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'
const TIMEOUT_MS = 90_000
const MAX_PAGINAS = 60

const ESTADO_PUBLICADO = '6'

export interface Pagina {
  url: string
  html: string
}

export type ComprarProcesoEnPagina = ComprarProcesoListado & { pagina: Pagina }

function decodificar(buf: ArrayBuffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    return new TextDecoder('windows-1252').decode(buf)
  }
}

export class ComprarSession {
  private cookies = new Map<string, string>()

  private async request(url: string, body?: URLSearchParams): Promise<Pagina> {
    let actual = url
    let metodo: 'GET' | 'POST' = body ? 'POST' : 'GET'
    let cuerpo: URLSearchParams | undefined = body
    for (let salto = 0; salto < 8; salto++) {
      const headers: Record<string, string> = { 'User-Agent': USER_AGENT, 'Accept-Language': 'es-AR,es;q=0.9' }
      if (this.cookies.size) {
        headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ')
      }
      if (cuerpo) headers['Content-Type'] = 'application/x-www-form-urlencoded'
      const res = await fetch(actual, {
        method: metodo,
        headers,
        body: cuerpo,
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      for (const sc of res.headers.getSetCookie()) {
        const par = sc.split(';', 1)[0]
        const i = par.indexOf('=')
        if (i > 0) this.cookies.set(par.slice(0, i).trim(), par.slice(i + 1).trim())
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location')
        if (!loc) throw new Error(`COMPR.AR: redirect ${res.status} sin Location`)
        actual = new URL(loc, actual).toString()
        metodo = 'GET'
        cuerpo = undefined
        continue
      }
      if (!res.ok) throw new Error(`COMPR.AR: HTTP ${res.status} en ${new URL(actual).pathname}`)
      return { url: actual, html: decodificar(await res.arrayBuffer()) }
    }
    throw new Error('COMPR.AR: demasiados redirects')
  }

  private postback(pagina: Pagina, target: string, argumento = '', extra: Record<string, string> = {}) {
    const fields = { ...parseFormFields(pagina.html), ...extra, __EVENTTARGET: target, __EVENTARGUMENT: argumento }
    return this.request(pagina.url, new URLSearchParams(fields))
  }

  /**
   * Recorre los procesos en estado Publicado de un rubro (id del combo "Rubro"
   * del buscador), página por página.
   *
   * OJO: el portal guarda en la sesión la búsqueda y la página actual, así que
   * `detalle()` de un proceso solo funciona mientras su página es la última
   * que se pidió. Por eso esto es un generador: hay que abrir los detalles de
   * cada tanda ANTES de pedir la siguiente.
   */
  async *paginasPublicados(rubroId: string): AsyncGenerator<ComprarProcesoEnPagina[]> {
    const inicio = await this.request(BUSCADOR)
    let pagina = await this.postback(inicio, 'ctl00$CPH1$btnListarPliegoAvanzado', '', {
      'ctl00$CPH1$ddlEstadoProceso': ESTADO_PUBLICADO,
      'ctl00$CPH1$ddlRubro': rubroId,
    })
    const vistos = new Set<string>()
    for (let n = 1; n <= MAX_PAGINAS; n++) {
      const tanda = parseListado(pagina.html)
        .filter((p) => !vistos.has(p.numero))
        .map((p) => ({ ...p, pagina }))
      if (tanda.length === 0) break
      for (const p of tanda) vistos.add(p.numero)
      yield tanda
      const pag = parsePaginas(pagina.html)
      if (!pag || !pag.paginas.includes(n + 1)) break
      pagina = await this.postback(pagina, pag.target, 'Page$' + (n + 1))
    }
  }

  /**
   * Abre la vista pública del pliego y devuelve sus renglones y la URL directa.
   * Solo válido para procesos de la tanda actual de `paginasPublicados`.
   */
  async detalle(proc: ComprarProcesoEnPagina): Promise<{ url: string; renglones: ComprarRenglon[] }> {
    const det = await this.postback(proc.pagina, proc.postbackTarget)
    if (!det.html.includes(proc.numero)) {
      throw new Error('COMPR.AR: el detalle devuelto no corresponde a ' + proc.numero)
    }
    return { url: det.url, renglones: parseRenglones(det.html) }
  }

  /** GET suelto con las cookies de la sesión (para verificar links directos). */
  get(url: string): Promise<Pagina> {
    return this.request(url)
  }
}
