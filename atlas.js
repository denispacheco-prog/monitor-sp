// ============================================================
// ATLAS — a cidade em dados que não são de tempo real, por baixo do mapa ao vivo.
// Um tema colorido por vez.
// Só no navegador do computador: no celular o Monitor é clima, ônibus e alertas.
// Cada arquivo só é baixado quando o tema é ligado pela primeira vez.
// Dados: dados/atlas-*.json, gerados por ferramentas/gerar-atlas.py (GeoSampa).
// ============================================================
window.AtlasSP = (() => {
  // [a partir de quantos habitantes por hectare, cor no tema claro, cor no escuro]
  const DENSIDADE = [
    [0,   '#f1e4ef', '#33283a'],
    [50,  '#dfc3da', '#4d3654'],
    [100, '#c89bc0', '#6d4672'],
    [200, '#ab71a1', '#935f94'],
    [400, '#844b7b', '#bf88bb'],
    [800, '#562650', '#ecc9e6'],
  ];
  // [grupo do IPVS, nome, claro, escuro]
  const VULNERAVEL = [
    [1, 'Baixíssima',  '#f3ead2', '#2f2a1e'],
    [2, 'Muito baixa', '#e6d3a3', '#4a3f27'],
    [3, 'Baixa',       '#d5b573', '#6b572f'],
    [4, 'Média',       '#bd9148', '#927338'],
    [5, 'Alta',        '#94652a', '#c79d4c'],
    [6, 'Muito alta',  '#5e3a14', '#f3d48a'],
  ];
  // [a partir de quantos graus de diferença para a média da cidade, rótulo, claro, escuro]
  const CALOR = [
    [-99, '< −4', '#7fa69b', '#3c6a60'],
    [-4,  '−4',     '#c3d6cd', '#2c423d'],
    [0,   '0',      '#f7e3cd', '#43302a'],
    [3,   '+3',     '#f0b58d', '#7a4431'],
    [5,   '+5',     '#dd7350', '#bd5a3c'],
    [7,   '+7',     '#a92f2c', '#ff9468'],
  ];
  // cores surdas e vizinhas bem diferentes; não são as das linhas do metrô
  const BACIAS = {
    'Rio Tietê': '#5b9a94', 'Rio Pinheiros': '#6d86b8', 'Rio Tamanduateí': '#c0914a', 'Rio Juqueri': '#8f9f4f',
    'Guarapiranga': '#9673ab', 'Billings': '#b9705f', 'Rio Cabuçu de Cima': '#c07ea0', 'Rio Capivari/Rio Branco': '#5f9a68',
  };
  const VERDE = { claro: { parque: '#3d8a52', praca: '#8fbf4d' }, escuro: { parque: '#3f9a5c', praca: '#a9c95a' } };
  // risco de 1 a 4: terra (deslizamento) e água (enchente)
  const RISCO = {
    t: { claro: ['#ecc79d', '#d99a5b', '#b9622a', '#7c330c'], escuro: ['#5d3d22', '#96592a', '#d08344', '#ffc48c'] },
    a: { claro: ['#cfc4ea', '#a592d6', '#7455b8', '#432180'], escuro: ['#3d3363', '#6350a0', '#9480d8', '#d3c6ff'] },
  };
  const GRAUS_RISCO = ['Em monitoramento', 'R1, baixo', 'R2, médio', 'R3, alto', 'R4, muito alto'];
  // dados: de quando é a informação; pode depender do que veio no arquivo
  const GEOSAMPA = ['GeoSampa, Prefeitura de São Paulo', 'https://geosampa.prefeitura.sp.gov.br'];
  const TEMAS = {
    verde: { nome: 'Parques e áreas verdes', arquivo: 'atlas-verde.json', camadas: ['atlas-verde', 'atlas-verde-borda', 'atlas-verde-nome'],
      dados: () => 'Cadastro da Prefeitura, só o que já existe', fonte: GEOSAMPA },
    populacao: { nome: 'População e densidade', arquivo: 'atlas-populacao.json', camadas: ['atlas-densidade'],
      dados: () => 'Censo 2022, por setor censitário', fonte: ['IBGE, via GeoSampa', GEOSAMPA[1]] },
    vulneravel: { nome: 'Vulnerabilidade social', arquivo: 'atlas-populacao.json', camadas: ['atlas-vulneravel'],
      dados: () => 'Índice Paulista de Vulnerabilidade Social 2022', fonte: ['Seade, via GeoSampa', GEOSAMPA[1]] },
    calor: { nome: 'Ilhas de calor', arquivo: 'atlas-calor.json', camadas: ['atlas-calor'],
      dados: d => `${d.passagens} passagens de satélite, de outubro a março, ${d.de}–${d.ate}, por volta das 10h`, fonte: ['Landsat 8 e 9, USGS', 'https://www.usgs.gov/landsat-missions'] },
    bacias: { nome: 'Bacias hidrográficas', arquivo: 'atlas-bacias.json', camadas: ['atlas-bacias', 'atlas-bacias-borda', 'atlas-bacias-nome', 'atlas-bacias-principal'],
      dados: d => `Atualizados em ${mes(d.atualizado)}`, fonte: GEOSAMPA },
    risco: { nome: 'Áreas de risco', arquivo: 'atlas-risco.json', camadas: ['atlas-risco', 'atlas-risco-borda'],
      dados: d => `Atualizados em ${mes(d.atualizado)}, com vistorias de ${d.de} a ${d.ate}`, fonte: GEOSAMPA },
  };
  const MESES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
  const mes = t => t ? `${MESES[t.slice(5, 7) - 1]}/${t.slice(0, 4)}` : '—';   // '2026-08' -> 'ago/2026'

  const $ = id => document.getElementById(id);
  const num = n => n.toLocaleString('pt-BR');
  const dados = {};               // arquivo -> conteúdo pronto para o mapa
  const info = {};                // arquivo -> datas que vieram nele
  let app = null, tema = '', falhou = false;

  // ---------------------------------------------------------- dados
  // [x, y, dx, dy, ...] em passos da grade -> anel de coordenadas
  function anel(n, passo) {
    let x = n[0], y = n[1];
    const pts = [[x * passo, y * passo]];
    for (let i = 2; i < n.length; i += 2) pts.push([(x += n[i]) * passo, (y += n[i + 1]) * passo]);
    pts.push(pts[0]);
    return pts;
  }
  const poligono = (aneis, passo, properties) => ({ type: 'Feature', properties, geometry: { type: 'Polygon', coordinates: aneis.map(a => anel(a, passo)) } });
  const colecao = features => ({ type: 'FeatureCollection', features });

  const PREPARAR = {
    'atlas-verde.json': d => {
      const fs = [], nomes = [];
      d.parques.forEach(([nome, tipo, area, ano, pols]) => {
        pols.forEach(p => fs.push(poligono(p, d.passo, { nome, tipo, area, ano, parque: true })));
        const maior = pols.reduce((a, b) => (b[0].length > a[0].length ? b : a), pols[0]);
        if (maior) nomes.push({ type: 'Feature', properties: { nome, area }, geometry: { type: 'Point', coordinates: meio(anel(maior[0], d.passo)) } });
      });
      d.pracas.forEach(([nome, area, pols]) => pols.forEach(p => fs.push(poligono(p, d.passo, { nome, tipo: 'Praça', area, ano: '', parque: false }))));
      return { areas: colecao(fs), nomes: colecao(nomes) };
    },
    'atlas-populacao.json': d => ({ distritos: d.distritos, setores: colecao(d.setores.map(([hab, ...aneis], i) => poligono(aneis, d.passo, { hab, ipvs: +(d.ipvs?.[i] || 0) }))) }),
  };
  PREPARAR['atlas-bacias.json'] = d => {
    const fs = [], nomes = [], grupos = {};
    d.bacias.forEach(([nome, principal, km2, direto, pols]) => {
      pols.forEach(p => fs.push(poligono(p, d.passo, { nome, principal, km2, direto })));
      const [x, y] = meio(anel(pols[0][0], d.passo)), g = (grupos[principal] ||= [0, 0, 0]);
      g[0] += x * km2; g[1] += y * km2; g[2] += km2;
      if (!direto) nomes.push({ type: 'Feature', properties: { nome, km2 }, geometry: { type: 'Point', coordinates: [x, y] } });
    });
    const principais = Object.entries(grupos).map(([nome, [x, y, s]]) => ({ type: 'Feature', properties: { nome, principal: true, km2: s }, geometry: { type: 'Point', coordinates: [x / s, y / s] } }));
    return { areas: colecao(fs), nomes: colecao([...nomes, ...principais]) };
  };
  PREPARAR['atlas-risco.json'] = d => colecao(d.areas.flatMap(([tipo, grau, nome, oque, moradias, vistoria, pols]) =>
    pols.map(p => poligono(p, d.passo, { tipo, grau, nome, oque, moradias, vistoria }))));
  // o calor vem como imagem: cada ponto é (diferença em °C) * 8 + 128, e 0 é fora da cidade
  PREPARAR['atlas-calor.json'] = async d => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + d.png;
    await img.decode();
    const cv = document.createElement('canvas');
    cv.width = img.width; cv.height = img.height;
    const g = cv.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0);
    const px = g.getImageData(0, 0, cv.width, cv.height).data, graus = new Float32Array(cv.width * cv.height);
    for (let i = 0; i < graus.length; i++) graus[i] = px[i * 4] ? (px[i * 4] - 128) / 8 : NaN;
    return { ...d, png: null, graus, larg: cv.width, alt: cv.height };
  };
  function pintarCalor(d) {
    const cv = document.createElement('canvas'), i = escuro() ? 3 : 2;
    cv.width = d.larg; cv.height = d.alt;
    const g = cv.getContext('2d'), im = g.createImageData(d.larg, d.alt);
    const cores = CALOR.map(f => [1, 3, 5].map(k => parseInt(f[i].slice(k, k + 2), 16)));
    d.graus.forEach((v, n) => {
      if (Number.isNaN(v)) return;
      let k = CALOR.length - 1;
      while (v < CALOR[k][0]) k--;
      im.data.set([...cores[k], 255], n * 4);
    });
    g.putImageData(im, 0, 0);
    return cv.toDataURL();
  }
  function calorEm({ lng, lat }) {
    const d = dados['atlas-calor.json'], [o, s, l, n] = d.limites;
    const x = Math.floor((lng - o) / (l - o) * d.larg), y = Math.floor((n - lat) / (n - s) * d.alt);
    return x < 0 || y < 0 || x >= d.larg || y >= d.alt ? NaN : d.graus[y * d.larg + x];
  }
  function meio(pts) {
    const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
    return [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
  }
  async function carregar(arquivo) {
    if (dados[arquivo]) return dados[arquivo];
    const r = await fetch('dados/' + arquivo);
    if (!r.ok) throw new Error(arquivo + ' ' + r.status);
    const d = await r.json();
    info[arquivo] = { ...d, setores: null, areas: null, parques: null, pracas: null, bacias: null, png: null };
    return (dados[arquivo] = await PREPARAR[arquivo](d));
  }

  // ---------------------------------------------------------- mapa
  // O tema entra por baixo das ruas e de tudo o que é ao vivo.
  const debaixoDasRuas = () => app.mapa().getStyle().layers.find(l => l['source-layer'] === 'transportation')?.id;
  const escuro = () => document.body.classList.contains('dark-theme');

  function montar() {
    const map = app?.mapa();
    if (!map || !map.getLayer('distritos-fill')) return;
    const ruas = debaixoDasRuas() || 'distritos-fill', texto = app.css('--text-main'), fundo = app.css('--bg-card');

    const verde = dados['atlas-verde.json'];
    if (verde && !map.getSource('atlas-verde')) {
      const cor = VERDE[escuro() ? 'escuro' : 'claro'], pintura = ['case', ['get', 'parque'], cor.parque, cor.praca];
      map.addSource('atlas-verde', { type: 'geojson', data: verde.areas });
      map.addSource('atlas-verde-nomes', { type: 'geojson', data: verde.nomes });
      map.addLayer({ id: 'atlas-verde', type: 'fill', source: 'atlas-verde', paint: { 'fill-color': pintura, 'fill-opacity': escuro() ? 0.5 : 0.55 } }, ruas);
      map.addLayer({ id: 'atlas-verde-borda', type: 'line', source: 'atlas-verde', filter: ['get', 'parque'], paint: { 'line-color': cor.parque, 'line-width': 1 } }, ruas);
      map.addLayer({ id: 'atlas-verde-nome', type: 'symbol', source: 'atlas-verde-nomes', minzoom: 10.5,
        // os parques grandes ganham nome primeiro; os pequenos, só de perto
        filter: ['>=', ['get', 'area'], ['step', ['zoom'], 1000000, 11.5, 250000, 12.5, 60000, 13.5, 0]],
        layout: { 'text-field': ['get', 'nome'], 'text-font': ['Noto Sans Regular'], 'text-size': 11, 'text-max-width': 9, 'symbol-sort-key': ['-', ['get', 'area']] },
        paint: { 'text-color': escuro() ? '#9fdcb0' : '#23623a', 'text-halo-color': fundo, 'text-halo-width': 1.4 } }, 'linhas-brilho');
    }
    const pop = dados['atlas-populacao.json'];
    if (pop && !map.getSource('atlas-densidade')) {
      const i = escuro() ? 2 : 1, faixas = DENSIDADE.slice(1).flatMap(f => [f[0], f[i]]);
      map.addSource('atlas-densidade', { type: 'geojson', data: pop.setores, tolerance: 0.2 });
      map.addLayer({ id: 'atlas-densidade', type: 'fill', source: 'atlas-densidade',
        paint: { 'fill-color': ['step', ['get', 'hab'], DENSIDADE[0][i], ...faixas], 'fill-opacity': 0.78, 'fill-antialias': false } }, ruas);
      const v = escuro() ? 3 : 2;
      map.addLayer({ id: 'atlas-vulneravel', type: 'fill', source: 'atlas-densidade', filter: ['>', ['get', 'ipvs'], 0],
        paint: { 'fill-color': ['match', ['get', 'ipvs'], ...VULNERAVEL.slice(1).flatMap(f => [f[0], f[v]]), VULNERAVEL[0][v]], 'fill-opacity': 0.78, 'fill-antialias': false } }, ruas);
    }
    const calor = dados['atlas-calor.json'];
    if (calor && !map.getSource('atlas-calor')) {
      const [o, s, l, n] = calor.limites;
      map.addSource('atlas-calor', { type: 'image', url: pintarCalor(calor), coordinates: [[o, n], [l, n], [l, s], [o, s]] });
      map.addLayer({ id: 'atlas-calor', type: 'raster', source: 'atlas-calor', paint: { 'raster-opacity': 0.75, 'raster-fade-duration': 0 } }, ruas);
    }
    const risco = dados['atlas-risco.json'];
    if (risco && !map.getSource('atlas-risco')) {
      const tom = escuro() ? 'escuro' : 'claro', porGrau = t => ['match', ['get', 'grau'], ...[2, 3, 4].flatMap(g => [g, RISCO[t][tom][g - 1]]), RISCO[t][tom][0]];
      const cor = ['match', ['get', 'tipo'], 'a', porGrau('a'), porGrau('t')];
      map.addSource('atlas-risco', { type: 'geojson', data: risco });
      // são áreas pequenas: ficam por cima das ruas, e de longe a borda grossa as mantém visíveis
      map.addLayer({ id: 'atlas-risco', type: 'fill', source: 'atlas-risco', paint: { 'fill-color': cor, 'fill-opacity': 0.7 } }, 'distritos-fill');
      map.addLayer({ id: 'atlas-risco-borda', type: 'line', source: 'atlas-risco', layout: { 'line-join': 'round' },
        paint: { 'line-color': cor, 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 2, 11, 3.5, 13, 1.5] } }, 'distritos-fill');
    }
    const bac = dados['atlas-bacias.json'];
    if (bac && !map.getSource('atlas-bacias')) {
      const cor = ['match', ['get', 'principal'], ...Object.entries(BACIAS).flat(), '#888888'];
      const letra = { 'text-color': texto, 'text-halo-color': fundo, 'text-halo-width': 1.5 };
      map.addSource('atlas-bacias', { type: 'geojson', data: bac.areas });
      map.addSource('atlas-bacias-nomes', { type: 'geojson', data: bac.nomes });
      map.addLayer({ id: 'atlas-bacias', type: 'fill', source: 'atlas-bacias', paint: { 'fill-color': cor, 'fill-opacity': escuro() ? 0.38 : 0.42 } }, ruas);
      map.addLayer({ id: 'atlas-bacias-borda', type: 'line', source: 'atlas-bacias', paint: { 'line-color': fundo, 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 0.6, 14, 2] } }, ruas);
      map.addLayer({ id: 'atlas-bacias-nome', type: 'symbol', source: 'atlas-bacias-nomes', minzoom: 11.2, filter: ['!', ['has', 'principal']],
        layout: { 'text-field': ['get', 'nome'], 'text-font': ['Noto Sans Regular'], 'text-size': 11, 'text-max-width': 9, 'symbol-sort-key': ['-', ['get', 'km2']] }, paint: letra }, 'linhas-brilho');
      map.addLayer({ id: 'atlas-bacias-principal', type: 'symbol', source: 'atlas-bacias-nomes', maxzoom: 11.2, filter: ['has', 'principal'],
        layout: { 'text-field': ['get', 'nome'], 'text-font': ['Noto Sans Bold'], 'text-size': 13, 'text-max-width': 9 }, paint: letra }, 'linhas-brilho');
    }
    mostrar();
  }
  function mostrar() {
    const map = app.mapa();
    for (const [k, t] of Object.entries(TEMAS)) for (const id of t.camadas) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', k === tema ? 'visible' : 'none');
  }

  // ---------------------------------------------------------- balões
  const area = m2 => m2 >= 1e6 ? `${(m2 / 1e6).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} km²` : m2 >= 1e4 ? `${num(Math.round(m2 / 1e4))} ha` : `${num(m2)} m²`;
  const graus = v => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} °C`;
  function achar(e, camada, folga = 0) {
    const map = app.mapa();
    if (!map?.getLayer(camada) || map.getLayoutProperty(camada, 'visibility') === 'none') return null;
    const { x, y } = e.point;
    const em = f => map.queryRenderedFeatures([[x - f, y - f], [x + f, y + f]], { layers: [camada] })[0] || null;
    return em(0) || (folga ? em(folga) : null);
  }
  // com um tema ligado, clicar na cidade fala do tema, e não do tempo agora
  function cliqueTema(e, distrito) {
    if (!app || !tema) return false;
    const esc = app.esc;
    if (tema === 'verde') {
      const f = achar(e, 'atlas-verde');
      if (!f) return false;
      const p = f.properties;
      app.popup(e.lngLat, `<div class="pop-sub">${esc(p.tipo)}</div><div class="pop-titulo">${esc(p.nome || 'Praça sem nome no cadastro')}</div>
        <dl class="pop-tempo"><dt>Área</dt><dd>${p.area ? area(p.area) : '—'}</dd>${p.ano ? `<dt>Desde</dt><dd>${esc(p.ano)}</dd>` : ''}</dl>`);
      return true;
    }
    if (tema === 'risco') {
      const f = achar(e, 'atlas-risco', 4);
      if (!f) return false;
      const p = f.properties;
      app.popup(e.lngLat, `<div class="pop-sub">Área de risco</div><div class="pop-titulo">${esc(p.nome)}</div>
        <dl class="pop-tempo"><dt>Risco de</dt><dd>${esc(p.oque.toLowerCase())}</dd><dt>Grau</dt><dd>${GRAUS_RISCO[p.grau]}</dd>
          <dt>Moradias</dt><dd>${p.moradias ? num(p.moradias) : '—'}</dd><dt>Vistoria</dt><dd>${mes(p.vistoria)}</dd></dl>`);
      return true;
    }
    if (tema === 'bacias') {
      const f = achar(e, 'atlas-bacias');
      if (!f) return false;
      const p = f.properties;
      app.popup(e.lngLat, `<div class="pop-sub">${p.direto ? 'Escoa direto, sem córrego próprio' : 'Bacia hidrográfica'}</div><div class="pop-titulo">${esc(p.nome)}</div>
        <dl class="pop-tempo"><dt>Corre para</dt><dd>${esc(p.principal)}</dd><dt>Área</dt><dd>${p.km2.toLocaleString('pt-BR')} km²</dd></dl>`);
      return true;
    }
    const porDistrito = dados[TEMAS[tema].arquivo]?.distritos, d = distrito && porDistrito?.[distrito];
    if (d == null) return false;
    // a colocação do distrito entre os 96, do maior para o menor valor
    const posicao = valor => Object.values(porDistrito).filter(x => valor(x) > valor(d)).length + 1;
    const linhas = {
      populacao: () => {
        const setor = achar(e, 'atlas-densidade');
        return [['Moradores', num(d[0])], ['Posição', `${posicao(x => x[0])}º de 96`], ['Domicílios', num(d[1])], ['Densidade', `${num(Math.round(d[0] / d[2]))} hab/ha`],
          ['Neste ponto', setor ? `${num(setor.properties.hab)} hab/ha` : 'sem moradores']];
      },
      vulneravel: () => {
        const setor = achar(e, 'atlas-vulneravel'), parte = x => (x[3] || 0) / x[0];
        return [['Neste ponto', setor ? VULNERAVEL[setor.properties.ipvs - 1][1] : 'sem classificação'], ['Alta ou muito alta', `${num(Math.round(parte(d) * 100))}% dos moradores`],
          ['Posição', `${posicao(parte)}º de 96`]];
      },
      calor: () => {
        const aqui = calorEm(e.lngLat);
        return [['Neste ponto', Number.isNaN(aqui) ? 'sem medida' : graus(aqui)], ['Distrito, sem represas', graus(d)], ['Posição', `${posicao(x => x)}º mais quente`]];
      },
    }[tema]();
    const sub = { populacao: 'Distrito · Censo 2022', vulneravel: 'Distrito · Vulnerabilidade 2022', calor: 'Distrito · calor da superfície' }[tema];
    app.popup(e.lngLat, `<div class="pop-sub">${sub}</div><div class="pop-titulo">${esc(distrito)}</div>
      <dl class="pop-tempo">${linhas.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`);
    return true;
  }

  // ---------------------------------------------------------- painel
  function painel() {
    const t = TEMAS[tema], i = escuro() ? 2 : 1, cor = VERDE[escuro() ? 'escuro' : 'claro'];
    const escala = itens => `<div class="atlas-escala">${itens.map(([c, nome]) => `<span><i style="background:${c}"></i>${nome}</span>`).join('')}</div>`;
    const chave = itens => `<div class="atlas-chave">${itens.map(([c, nome]) => `<span><i style="background:${c}"></i>${nome}</span>`).join('')}</div>`;
    const legenda = {
      verde: () => chave([[cor.parque, 'Parque ou reserva'], [cor.praca, 'Praça']]),
      populacao: () => escala(DENSIDADE.map((f, k) => [f[i], f[0] + (k === DENSIDADE.length - 1 ? '+' : '')])) + '<p>Habitantes por hectare (um quarteirão tem cerca de 1).</p>',
      vulneravel: () => chave(VULNERAVEL.map(f => [f[i + 1], f[1]])) + '<p>Junta renda e condições das famílias em cada setor censitário.</p>',
      calor: () => escala(CALOR.map(f => [f[i + 1], f[1]])) + '<p>Quantos °C o chão e os telhados ficam acima ou abaixo da média da cidade, que inclui as matas. É a temperatura da superfície, não a do ar.</p>',
      bacias: () => chave(Object.entries(BACIAS).map(([nome, c]) => [c, nome.replace('/', ' / ')])) + '<p>Para qual rio ou represa vai a água da chuva.</p>',
      risco: () => {
        const tom = escuro() ? 'escuro' : 'claro', linha = (t, nome) => `<span>${nome}</span>${RISCO[t][tom].map(c => `<i style="background:${c}"></i>`).join('')}`;
        return `<div class="atlas-risco"><span></span><b>R1</b><b>R2</b><b>R3</b><b>R4</b>${linha('t', 'Deslizamento e erosão')}${linha('a', 'Enchente e alagamento')}</div>`
          + '<p>Do risco baixo (R1) ao muito alto (R4), na avaliação da Prefeitura.</p>';
      },
    };
    // o mesmo rodapé em todos os temas: de quando são os dados, de onde vêm e quando foram baixados
    const origem = () => {
      const d = info[t.arquivo];
      return d ? `<dl class="atlas-origem"><dt>Dados</dt><dd>${t.dados(d)}</dd><dt>Fonte</dt><dd><a href="${t.fonte[1]}" target="_blank" rel="noopener">${t.fonte[0]} ↗</a></dd>
        ${d.baixado ? `<dt>Baixado</dt><dd>${mes(d.baixado)}</dd>` : ''}</dl>` : '';
    };
    $('atlas-atual').textContent = t ? t.nome : '';
    $('atlas-legenda').innerHTML = falhou ? '<p>Não foi possível carregar esta camada. Tente de novo.</p>'
      : !t ? ''
      : legenda[tema]() + origem();
    document.querySelectorAll('[name="atlas-tema"]').forEach(r => { r.checked = r.value === tema; });
  }
  async function ligar(arquivo) {
    falhou = false;
    const corpo = $('atlas-corpo');
    corpo.setAttribute('aria-busy', 'true');
    try { await carregar(arquivo); montar(); } catch (e) { falhou = true; }
    corpo.removeAttribute('aria-busy');
    painel();
  }
  function iniciar(opcoes) {
    app = opcoes;
    $('atlas-temas').innerHTML = [['', 'Nenhum'], ...Object.entries(TEMAS).map(([k, t]) => [k, t.nome])]
      .map(([k, nome]) => `<label><input type="radio" name="atlas-tema" value="${k}"${k === tema ? ' checked' : ''}>${nome}</label>`).join('');
    $('atlas-abrir').addEventListener('click', () => {
      const abrir = $('atlas-corpo').hidden;
      $('atlas-corpo').hidden = !abrir;
      $('atlas-abrir').setAttribute('aria-expanded', abrir);
    });
    $('atlas-temas').addEventListener('change', e => {
      app.fecharPopup();
      escolher(e.target.value);
    });
    painel();
  }
  function escolher(qual) {
    tema = qual;
    mostrar();
    app.mudouTema();
    if (tema) return ligar(TEMAS[tema].arquivo);
    falhou = false;
    painel();
  }

  return { iniciar, montar: () => { montar(); if (app) painel(); }, cliqueTema, escolher, get tema() { return tema; } };
})();
