// ============================================================
// ATLAS — a cidade em dados que não são de tempo real, por baixo do mapa ao vivo.
// Um tema colorido por vez; os pontos de interesse podem ficar por cima dele.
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
  const TEMAS = {
    verde: { nome: 'Parques e áreas verdes', arquivo: 'atlas-verde.json', camadas: ['atlas-verde', 'atlas-verde-borda', 'atlas-verde-nome'],
      fonte: 'Parques, reservas e praças que já existem. GeoSampa, Prefeitura de São Paulo.' },
    populacao: { nome: 'População e densidade', arquivo: 'atlas-populacao.json', camadas: ['atlas-densidade'],
      fonte: 'Por setor censitário. Censo 2022, IBGE, via GeoSampa.' },
    vulneravel: { nome: 'Vulnerabilidade social', arquivo: 'atlas-populacao.json', camadas: ['atlas-vulneravel'],
      fonte: 'Índice Paulista de Vulnerabilidade Social 2022, Seade, via GeoSampa. Junta renda e condições das famílias em cada setor censitário.' },
    calor: { nome: 'Ilhas de calor', arquivo: 'atlas-calor.json', camadas: ['atlas-calor'], fonte: '' },
    bacias: { nome: 'Bacias hidrográficas', arquivo: 'atlas-bacias.json', camadas: ['atlas-bacias', 'atlas-bacias-borda', 'atlas-bacias-nome', 'atlas-bacias-principal'],
      fonte: 'Para qual rio ou represa vai a água da chuva. GeoSampa, Prefeitura de São Paulo.' },
  };
  const PONTOS = { t: { nome: 'Turismo e cultura', cor: '--sec-ocre' }, p: { nome: 'Prédios públicos', cor: '--sec-petroleo' } };

  const $ = id => document.getElementById(id);
  const num = n => n.toLocaleString('pt-BR');
  const dados = {};               // arquivo -> conteúdo pronto para o mapa
  let app = null, tema = '', pontos = { t: false, p: false }, falhou = false, ouvindo = false;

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
    'atlas-pontos.json': d => colecao(d.map(([grupo, nome, lon, lat, tipo, texto, endereco, site]) => ({ type: 'Feature',
      properties: { grupo, nome, tipo, texto, endereco, site }, geometry: { type: 'Point', coordinates: [lon, lat] } }))),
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
    TEMAS.calor.fonte = `Mediana de ${d.passagens} passagens dos satélites Landsat 8 e 9 (USGS), de outubro a março, por volta das 10h, ${d.de}–${d.ate}.`;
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
    return (dados[arquivo] = await PREPARAR[arquivo](await r.json()));
  }

  // ---------------------------------------------------------- mapa
  // O tema entra por baixo das ruas; os pontos, por baixo de tudo o que é ao vivo.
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
    const pts = dados['atlas-pontos.json'];
    if (pts && !map.getSource('atlas-pontos')) {
      icone(map);
      map.addSource('atlas-pontos', { type: 'geojson', data: pts });
      const antes = 'linhas-brilho', cor = ['match', ['get', 'grupo'], 'p', app.css(PONTOS.p.cor), app.css(PONTOS.t.cor)];
      map.addLayer({ id: 'atlas-pontos', type: 'symbol', source: 'atlas-pontos', layout: {
          'icon-image': ['match', ['get', 'grupo'], 'p', 'atlas-quadrado', 'atlas-losango'], 'icon-size': ['interpolate', ['linear'], ['zoom'], 10, 0.2, 12, 0.32, 14, 0.55],
          'icon-allow-overlap': true, 'text-field': ['step', ['zoom'], '', 13, ['get', 'nome']], 'text-font': ['Noto Sans Regular'], 'text-size': 11,
          'text-anchor': 'top', 'text-offset': [0, 0.8], 'text-max-width': 9, 'text-optional': true },
        paint: { 'icon-color': cor, 'icon-halo-color': fundo, 'icon-halo-width': 1.5, 'text-color': texto, 'text-halo-color': fundo, 'text-halo-width': 1.5 } }, antes);
      // o ouvinte sobrevive à troca de tema claro/escuro: basta ligar uma vez
      if (!ouvindo) { map.on('mouseenter', 'atlas-pontos', mao); map.on('mouseleave', 'atlas-pontos', semMao); ouvindo = true; }
    }
    mostrar();
  }
  const mao = () => { app.mapa().getCanvas().style.cursor = 'pointer'; };
  const semMao = () => { app.mapa().getCanvas().style.cursor = ''; };

  // formas próprias, para não confundir com os círculos das notícias e das estações
  function icone(map) {
    const desenho = (nome, f) => {
      if (map.hasImage(nome)) return;
      const t = 48, cv = document.createElement('canvas');
      cv.width = cv.height = t;
      const g = cv.getContext('2d');
      g.fillStyle = '#000';
      f(g);
      map.addImage(nome, g.getImageData(0, 0, t, t), { sdf: true });
    };
    desenho('atlas-losango', g => { g.translate(24, 24); g.rotate(Math.PI / 4); g.beginPath(); g.roundRect(-12, -12, 24, 24, 4); g.fill(); });
    desenho('atlas-quadrado', g => { g.beginPath(); g.roundRect(12, 12, 24, 24, 4); g.fill(); });
  }

  function mostrar() {
    const map = app.mapa();
    for (const [k, t] of Object.entries(TEMAS)) for (const id of t.camadas) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', k === tema ? 'visible' : 'none');
    if (map.getLayer('atlas-pontos')) {
      map.setLayoutProperty('atlas-pontos', 'visibility', pontos.t || pontos.p ? 'visible' : 'none');
      map.setFilter('atlas-pontos', ['in', ['get', 'grupo'], ['literal', Object.keys(pontos).filter(k => pontos[k])]]);
    }
  }

  // ---------------------------------------------------------- balões
  const area = m2 => m2 >= 1e6 ? `${(m2 / 1e6).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} km²` : m2 >= 1e4 ? `${num(Math.round(m2 / 1e4))} ha` : `${num(m2)} m²`;
  const graus = v => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} °C`;
  function achar(e, camada, folga = 0) {
    const map = app.mapa();
    if (!map?.getLayer(camada) || map.getLayoutProperty(camada, 'visibility') === 'none') return null;
    const { x, y } = e.point;
    return map.queryRenderedFeatures([[x - folga, y - folga], [x + folga, y + folga]], { layers: [camada] })[0] || null;
  }
  function cliquePonto(e) {
    const f = app && achar(e, 'atlas-pontos', 8);
    if (!f) return false;
    const p = f.properties, esc = app.esc;
    app.popup(f.geometry.coordinates, `<div class="pop-sub">${esc(p.tipo)}</div><div class="pop-titulo">${esc(p.nome)}</div>
      ${p.texto ? `<div class="pop-corpo">${esc(p.texto)}</div>` : ''}
      ${p.endereco ? `<div class="pop-atual">${esc(p.endereco)}</div>` : ''}
      ${/^https?:/.test(p.site) ? `<div class="pop-atual"><a href="${esc(p.site)}" target="_blank" rel="noopener">Site ↗</a></div>` : ''}`);
    return true;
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
      vulneravel: () => chave(VULNERAVEL.map(f => [f[i + 1], f[1]])),
      calor: () => escala(CALOR.map(f => [f[i + 1], f[1]])) + '<p>Quantos °C o chão e os telhados ficam acima ou abaixo da média da cidade, que inclui as matas. É a temperatura da superfície, não a do ar.</p>',
      bacias: () => chave(Object.entries(BACIAS).map(([nome, c]) => [c, nome.replace('/', ' / ')])),
    };
    $('atlas-atual').textContent = t ? t.nome : pontos.t || pontos.p ? 'Pontos de interesse' : '';
    $('atlas-legenda').innerHTML = falhou ? '<p>Não foi possível carregar esta camada. Tente de novo.</p>'
      : !t ? ''
      : legenda[tema]()
        + `<p>${t.fonte}</p>`;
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
    $('atlas-pontos').innerHTML = Object.entries(PONTOS)
      .map(([k, p]) => `<label><input type="checkbox" value="${k}"><i class="atlas-marca ${k}" style="background:var(${p.cor})"></i>${p.nome}</label>`).join('');
    $('atlas-abrir').addEventListener('click', () => {
      const abrir = $('atlas-corpo').hidden;
      $('atlas-corpo').hidden = !abrir;
      $('atlas-abrir').setAttribute('aria-expanded', abrir);
    });
    $('atlas-temas').addEventListener('change', e => {
      tema = e.target.value;
      app.fecharPopup();
      mostrar();
      if (tema) ligar(TEMAS[tema].arquivo); else { falhou = false; painel(); }
    });
    $('atlas-pontos').addEventListener('change', e => {
      pontos[e.target.value] = e.target.checked;
      if (e.target.checked) ligar('atlas-pontos.json'); else { mostrar(); painel(); }
    });
    painel();
  }

  return { iniciar, montar: () => { montar(); if (app) painel(); }, cliquePonto, cliqueTema };
})();
