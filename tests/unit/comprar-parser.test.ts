import { describe, expect, it } from 'vitest'
import {
  parseCantidad,
  parseFechaAr,
  parseFormFields,
  parseListado,
  parsePaginas,
  parseRenglones,
} from '@/lib/comprar/parser'
import { esRenglonDeRubro, nombreItem } from '@/lib/comprar/filtro'

const LISTADO = `
<form><input type="hidden" name="__VIEWSTATE" value="abc&amp;1" />
<input name="ctl00$CPH1$txtNumeroProceso" type="text" />
<input type="submit" name="btnX" value="no va" />
<select name="ctl00$CPH1$ddlRubro"><option value="-2">Seleccionar</option><option selected="selected" value="79982">SANITARIOS</option></select>
<select name="ctl00$CPH1$ddlTipoProceso"><option value="-2">Seleccionar</option><option value="1">LP</option></select>
<table><tr><th>Número</th></tr>
<tr>
 <td><a id="ctl00_CPH1_GridListaPliegos_ctl04_lnkNumeroProceso" class="btn btn-link" href="javascript:__doPostBack(&#39;ctl00$CPH1$GridListaPliegos$ctl04$lnkNumeroProceso&#39;,&#39;&#39;)">40/21-0174-LPU26</a></td>
 <td><p>EX-2026-101409295-   -APN-VBAVR#FAA</p></td><td>Adquisici&#243;n de FERRETERIA 4° TRIM.</td>
 <td><p>Licitación Pública</p></td><td><p>18/12/2026 08:00 Hrs.</p></td><td><p>Publicado</p></td>
 <td><p>40/021 - UOC RYD</p></td><td><p>381 - Estado Mayor General de La Fuerza Aérea</p></td>
</tr>
<tr><td colspan="8"><a href="javascript:__doPostBack(&#39;ctl00$CPH1$GridListaPliegos&#39;,&#39;Page$2&#39;)">2</a>
<a href="javascript:__doPostBack(&#39;ctl00$CPH1$GridListaPliegos&#39;,&#39;Page$3&#39;)">3</a></td></tr>
</table></form>`

const DETALLE = `<table>
<tr><td>6</td><td>2.9.3</td><td>2.9.3-1203.6</td><td>
 <span id="x_ctl07_lblDescripcion">LINTERNA; TIPO: RECARGABLE, F</span>
 <u><span id="x_ctl07_lblVerMasDescripcion" title="LINTERNA; TIPO: RECARGABLE, FUNCION: ZOOM"><br/>Ver más</span></u>
</td><td><span id="x_ctl07_lblCantidad">6,00 UNIDAD</span></td><td><a>ver</a></td></tr>
<tr><td>441</td><td>2.9.6</td><td>2.9.6-100.1</td><td>
 <span id="x_ctl442_lblDescripcion">VALVULAS ESCLUSAS; MATERIAL: HIERRO, DIAMETRO: 90 mm</span><u></u>
</td><td><span id="x_ctl442_lblCantidad">1.250,50 METRO</span></td><td></td></tr>
</table>`

describe('COMPR.AR parser', () => {
  it('extrae los campos del formulario para el postback', () => {
    const f = parseFormFields(LISTADO)
    expect(f.__VIEWSTATE).toBe('abc&1')
    expect(f['ctl00$CPH1$txtNumeroProceso']).toBe('')
    expect(f['ctl00$CPH1$ddlRubro']).toBe('79982')
    expect(f['ctl00$CPH1$ddlTipoProceso']).toBe('-2')
    expect(f.btnX).toBeUndefined()
  })

  it('lee las filas del listado', () => {
    const [p, ...resto] = parseListado(LISTADO)
    expect(resto).toHaveLength(0)
    expect(p.numero).toBe('40/21-0174-LPU26')
    expect(p.titulo).toBe('Adquisición de FERRETERIA 4° TRIM.')
    expect(p.organismo).toBe('Estado Mayor General de La Fuerza Aérea')
    expect(p.uoc).toBe('40/021 - UOC RYD')
    expect(p.apertura?.toISOString()).toBe('2026-12-18T11:00:00.000Z')
    expect(p.postbackTarget).toBe('ctl00$CPH1$GridListaPliegos$ctl04$lnkNumeroProceso')
  })

  it('lee el paginado', () => {
    expect(parsePaginas(LISTADO)).toEqual({ target: 'ctl00$CPH1$GridListaPliegos', paginas: [2, 3] })
    expect(parsePaginas('<table></table>')).toBeNull()
  })

  it('lee los renglones, con la descripción completa del "Ver más"', () => {
    const r = parseRenglones(DETALLE)
    expect(r).toHaveLength(2)
    expect(r[0]).toMatchObject({ nro: 6, codigo: '2.9.3-1203.6', descripcion: 'LINTERNA; TIPO: RECARGABLE, FUNCION: ZOOM', cantidad: 6, unidad: 'UNIDAD' })
    expect(r[1]).toMatchObject({ nro: 441, cantidad: 1250.5, unidad: 'METRO' })
  })

  it('parsea fechas y cantidades', () => {
    expect(parseFechaAr('sin fecha')).toBeNull()
    expect(parseFechaAr('09/12/2026')?.toISOString()).toBe('2026-12-09T03:00:00.000Z')
    expect(parseCantidad('112,00 UNIDAD')).toEqual({ cantidad: 112, unidad: 'UNIDAD' })
  })
})

describe('COMPR.AR filtro de rubro', () => {
  it('mira solo el nombre del ítem', () => {
    expect(nombreItem('VALVULAS ESCLUSAS; MATERIAL: HIERRO')).toBe('VALVULAS ESCLUSAS')
    expect(esRenglonDeRubro('VALVULAS ESCLUSAS; MATERIAL: HIERRO, DIAMETRO: 90 mm')).toBe(true)
    expect(esRenglonDeRubro('Válvula esférica; material: bronce')).toBe(true)
    expect(esRenglonDeRubro('MANOMETRO; RANGO: 0-10 Bar')).toBe(true)
    expect(esRenglonDeRubro('LLAVE DE PASO; DIAMETRO: 1/2')).toBe(true)
    expect(esRenglonDeRubro('BARBIJOS; TIPO: COPA N95 SIN VALVULA')).toBe(false)
    expect(esRenglonDeRubro('MANIJAS; FORMA: ESFERICA')).toBe(false)
    expect(esRenglonDeRubro('LLAVE TERMOMAGNETICA; AMPERAJE: 20 A')).toBe(false)
    expect(esRenglonDeRubro('TERMOMETRO CLINICO; TIPO: DIGITAL')).toBe(false)
    expect(esRenglonDeRubro('TERMOMETROS MEDICINALES; TIPO: DIGITAL')).toBe(false)
    expect(esRenglonDeRubro('VALVULAS QUIRURGICAS; TIPO: DE ASPIRACION')).toBe(false)
  })
})
