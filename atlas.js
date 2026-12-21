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
  const VERDE = { claro: { parque: '#3d8a52', praca: '#8fbf4d' }, escuro: { parque: '#3f9a5c', praca: '#a9c95a' } };
  const TEMAS = {
    verde: { nome: 'Parques e áreas verdes', arquivo: 'atlas-verde.json', camadas: ['atlas-verde', 'atlas-verde-borda', 'atlas-verde-nome'],
      fonte: 'Parques, reservas e praças que já existem. GeoSampa, Prefeitura de São Paulo.' },
    populacao: { nome: 'População e densidade', arquivo: 'atlas-populacao.json', camadas: ['atlas-densidade'],
      fonte: 'Por setor censitário. Censo 2022, IBGE, via GeoSampa.' },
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
    'atlas-populacao.json': d => ({ distritos: d.distritos, setores: colecao(d.setores.map(([hab, ...aneis]) => poligono(aneis, d.passo, { hab }))) }),
    'atlas-pontos.json': d => colecao(d.map(([grupo, nome, lon, lat, tipo, texto, endereco, site]) => ({ type: 'Feature',
      properties: { grupo, nome, tipo, texto, endereco, site }, geometry: { type: 'Point', coordinates: [lon, lat] } }))),
  };
  function meio(pts) {
    const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
    return [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
  }
  async function carregar(arquivo) {
    if (dados[arquivo]) return dados[arquivo];
    const r = await fetch('dados/' + arquivo);
    if (!r.ok) throw new Error(arquivo + ' ' + r.status);
    return (dados[arquivo] = PREPARAR[arquivo](await r.json()));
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
    const d = distrito && dados['atlas-populacao.json']?.distritos[distrito];
    if (!d) return false;
    const [pop, dom, ha] = d, setor = achar(e, 'atlas-densidade');
    const total = Object.entries(dados['atlas-populacao.json'].distritos).sort((a, b) => b[1][0] - a[1][0]);
    app.popup(e.lngLat, `<div class="pop-sub">Distrito · Censo 2022</div><div class="pop-titulo">${esc(distrito)}</div>
      <dl class="pop-tempo">
        <dt>Moradores</dt><dd>${num(pop)}</dd>
        <dt>Posição</dt><dd>${total.findIndex(x => x[0] === distrito) + 1}º de 96</dd>
        <dt>Domicílios</dt><dd>${num(dom)}</dd>
        <dt>Densidade</dt><dd>${num(Math.round(pop / ha))} hab/ha</dd>
        <dt>Neste ponto</dt><dd>${setor ? `${num(setor.properties.hab)} hab/ha` : 'sem moradores'}</dd>
      </dl>`);
    return true;
  }

  // ---------------------------------------------------------- painel
  function painel() {
    const t = TEMAS[tema], i = escuro() ? 2 : 1, cor = VERDE[escuro() ? 'escuro' : 'claro'];
    $('atlas-atual').textContent = t ? t.nome : pontos.t || pontos.p ? 'Pontos de interesse' : '';
    $('atlas-legenda').innerHTML = falhou ? '<p>Não foi possível carregar esta camada. Tente de novo.</p>'
      : !t ? ''
      : (tema === 'populacao'
        ? `<div class="atlas-escala">${DENSIDADE.map((f, k) => `<span><i style="background:${f[i]}"></i>${f[0]}${k === DENSIDADE.length - 1 ? '+' : ''}</span>`).join('')}</div><p>Habitantes por hectare (um quarteirão tem cerca de 1).</p>`
        : `<div class="atlas-chave"><span><i style="background:${cor.parque}"></i>Parque ou reserva</span><span><i style="background:${cor.praca}"></i>Praça</span></div>`)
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
