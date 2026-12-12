// ============================================================
// MAPA AO VIVO — MapLibre + OpenFreeMap
// Camadas: radar de chuva (RainViewer), linhas de metrô/trem com status
// (widget do Metrô e API da CPTM, via PROXY do index.html), aviões e helicópteros
// (adsb.lol, via PROXY), notícias de SP do reader com lugar, distritos e prédios 3D.
// Traçados, distritos e lugares: dados/*, gerados por ferramentas/gerar-geo.py.
// ============================================================
window.MapaSP = (() => {
  const ESTILOS = {
    escuro: 'https://tiles.openfreemap.org/styles/dark',
    claro:  'https://tiles.openfreemap.org/styles/positron',
  };
  const CENTRO = [-46.6333, -23.5505];
  const URL_METRO = 'https://www.metro.sp.gov.br/wp-content/themes/metrosp/direto-metro.php';
  const URL_CPTM  = 'https://api.cptm.sp.gov.br/AppCPTM/v1/Linhas/ObterStatus';
  const URL_RADAR = 'https://api.rainviewer.com/public/weather-maps.json';
  // O RainViewer só serve o radar até o zoom 7; o MapLibre amplia esse nível na escala da cidade.
  const RADAR_ZOOM_MAX = 7;
  // ADS-B aberto num raio de 40 milhas náuticas (~75 km) do centro
  const URL_AVIOES = 'https://api.adsb.lol/v2/point/-23.55/-46.63/40';
  const AVIOES_MS = 20000;
  // Tipos de helicóptero comuns em SP (para quando a categoria A7 não vem no sinal)
  const TIPOS_HELI = /^(R22|R44|R66|AS50|AS55|AS65|AS32|EC20|EC30|EC35|EC45|EC55|EC75|H125|H130|H135|H145|H155|H160|H175|A109|A119|A139|A169|AW09|B06|B206|B407|B412|B429|B505|S76|S92|MI8)$/;
  const URL_READER = 'https://denispacheco-prog.github.io/reader/reader.json';
  const NOTICIAS_HORAS = 72;
  const CHAVE_CAMADAS = 'monitor-sp-mapa-camadas';
  const CHAVE_PAINEL  = 'monitor-sp-mapa-painel';

  const ST = {
    normal:    { icone: '✓', rotulo: 'Operação normal' },
    atencao:   { icone: '▲', rotulo: 'Atenção' },
    grave:     { icone: '✕', rotulo: 'Paralisada' },
    encerrada: { icone: '☾', rotulo: 'Operação encerrada' },
    sem:       { icone: '–', rotulo: 'Sem dados ao vivo' },
  };

  let map = null;
  let geo = null;                 // { linhas, estacoes, distritos, rotulos }
  let status = {};                // linha -> { nivel, texto, descricao, operador, atualizado }
  let fontes = { radar: null, metro: null, cptm: null, avioes: null, noticias: null };
  let quadros = [], quadroAtual = 0, tocando = true, timerRadar = null;
  let hoverDistrito = null, linhaFocada = null, popup = null, rafAnim = null;
  let avioes = new Map();         // hex -> aeronave (com rastro e hora da posição)
  let timerAvioes = null;
  let lugares = null, rxLugares = null;
  let noticiasPorLugar = new Map(), noticiasPorLinha = new Map();
  let camadas = { radar: true, linhas: true, avioes: true, noticias: true, distritos: true, predios: true };
  try { Object.assign(camadas, JSON.parse(localStorage.getItem(CHAVE_CAMADAS) || '{}')); } catch (e) {}

  const $ = id => document.getElementById(id);
  const escuro = () => document.body.classList.contains('dark-theme');
  const css = nome => getComputedStyle(document.body).getPropertyValue(nome).trim();
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const hhmm = d => d ? d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : '--:--';
  const corClara = hex => { const n = parseInt(hex.slice(1), 16); return ((n >> 16) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000 > 165; };
  const relativo = d => {
    const min = Math.round((Date.now() - d) / 60000);
    if (min < 60) return `há ${Math.max(min, 1)} min`;
    if (min < 1440) return `há ${Math.round(min / 60)} h`;
    return min < 2880 ? 'ontem' : `há ${Math.round(min / 1440)} dias`;
  };
  const chip = (num, cor) => `<span class="linha-num${corClara(cor) ? ' clara' : ''}" style="background:${cor}">${num}</span>`;

  // ---------------------------------------------------------- status
  function classificar(txt) {
    const t = (txt || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
    if (!t) return 'sem';
    if (/paralisad|interromp|suspens|inoperante/.test(t)) return 'grave';
    if (/encerrad/.test(t)) return 'encerrada';
    if (/normal/.test(t)) return 'normal';
    return 'atencao'; // velocidade reduzida, operação parcial, diferenciada...
  }

  async function viaProxy(url) {
    const r = await fetch(`${PROXY}?feed=${encodeURIComponent(url)}`);
    if (!r.ok) throw new Error('proxy ' + r.status);
    return r.text();
  }

  async function carregarStatusMetro() {
    const html = await viaProxy(URL_METRO);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const itens = doc.querySelectorAll('li.linha');
    if (!itens.length) throw new Error('widget do Metrô sem linhas');
    itens.forEach(li => {
      const num = li.querySelector('.linha-numero')?.textContent.trim();
      const sit = (li.querySelector('.linha-situacao')?.getAttribute('title') || li.querySelector('.linha-situacao')?.textContent || '').trim();
      // "[ViaQuatro] Operação Normal (atualizado em 12/12/2026 18:18)"
      const info = li.querySelector('.linha-info')?.getAttribute('title') || '';
      const m = info.match(/^\[([^\]]*)\]\s*([\s\S]*?)\s*\(atualizado em ([^)]*)\)\s*$/);
      if (!num) return;
      const descricao = m ? m[2] : '';
      status[num] = {
        nivel: classificar(sit),
        texto: sit,
        descricao: descricao && descricao.toLowerCase() !== sit.toLowerCase() && !/^situa[çc][ãa]o normal$/i.test(descricao) ? descricao : '',
        // em alertas o colchete traz a situação, não a operadora
        operador: m && m[1].toLowerCase() !== sit.toLowerCase() ? m[1] : '',
        atualizado: m ? m[3].replace(/:\d\d$/, '').replace(/^(\d\d\/\d\d)\/\d{4}/, '$1') : '',
      };
    });
    fontes.metro = new Date();
  }

  async function carregarStatusCPTM() {
    const lista = JSON.parse(await viaProxy(URL_CPTM));
    lista.forEach(l => {
      const num = String(l.linhaId);
      const d = l.dataGeracao ? new Date(l.dataGeracao) : null;
      status[num] = {
        nivel: classificar(l.status),
        texto: l.status,
        descricao: l.descricao || '',
        operador: 'CPTM',
        atualizado: d ? `${d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} ${hhmm(d)}` : '',
      };
    });
    fontes.cptm = new Date();
  }

  async function atualizarStatus() {
    const r = await Promise.allSettled([carregarStatusMetro(), carregarStatusCPTM()]);
    if (r[0].status === 'rejected') fontes.metro = fontes.metro || false;
    if (r[1].status === 'rejected') fontes.cptm = fontes.cptm || false;
    renderizarPainelLinhas();
    aplicarStatusNoMapa();
    renderizarFontes();
  }

  const statusDe = num => status[num] || { nivel: 'sem', texto: ST.sem.rotulo, descricao: '', operador: '', atualizado: '' };

  // ---------------------------------------------------------- painel de linhas
  function renderizarPainelLinhas() {
    if (!geo) return;
    const cont = { normal: 0, alerta: 0, grave: 0, neutro: 0 };
    const html = geo.linhas.features.map(f => {
      const { linha, nome, cor } = f.properties;
      const s = statusDe(linha);
      if (s.nivel === 'normal') cont.normal++;
      else if (s.nivel === 'atencao') cont.alerta++;
      else if (s.nivel === 'grave') cont.grave++;
      else cont.neutro++;
      const alerta = s.nivel === 'atencao' || s.nivel === 'grave';
      return `<button class="linha-item${alerta ? ' alerta' : ''}${linhaFocada === linha ? ' focada' : ''}" data-linha="${linha}" title="${esc(s.descricao || s.texto)}">
        ${chip(linha, cor)}
        <span class="linha-txt"><span class="linha-nome">${esc(nome)}</span><span class="linha-sit">${esc(s.texto)}${s.descricao ? ' · ' + esc(s.descricao) : ''}</span></span>
        <span class="linha-dir">${(noticiasPorLinha.get(linha) || []).length ? `<span class="linha-news" title="${noticiasPorLinha.get(linha).length} notícia(s) recente(s) — clique para ver">${noticiasPorLinha.get(linha).length}</span>` : ''}<span class="st-icone st-${s.nivel}" aria-label="${ST[s.nivel].rotulo}">${ST[s.nivel].icone}</span></span>
      </button>`;
    }).join('');
    $('mapa-linhas-lista').innerHTML = html;
    const partes = [];
    if (cont.grave) partes.push(`<span class="r-grave">✕ ${cont.grave}</span>`);
    if (cont.alerta) partes.push(`<span class="r-alerta">▲ ${cont.alerta}</span>`);
    partes.push(`<span class="r-ok" title="Operação normal">✓ ${cont.normal}</span>`);
    if (cont.neutro) partes.push(`<span class="r-sem" title="Encerradas ou sem dados ao vivo">– ${cont.neutro}</span>`);
    $('mapa-resumo').innerHTML = partes.join('');
  }

  // ---------------------------------------------------------- radar
  async function atualizarRadar() {
    try {
      const r = await fetch(URL_RADAR);
      if (!r.ok) throw new Error('radar ' + r.status);
      const d = await r.json();
      const novos = (d.radar?.past || []).map(q => ({ tempo: new Date(q.time * 1000), url: `${d.host}${q.path}/512/{z}/{x}/{y}/2/1_1.png` }));
      if (!novos.length) throw new Error('radar sem quadros');
      const ultimoAntes = quadros.length ? quadros[quadros.length - 1].url : null;
      quadros = novos;
      fontes.radar = quadros[quadros.length - 1].tempo;
      if (map && map.isStyleLoaded() && ultimoAntes !== quadros[quadros.length - 1].url) montarCamadasRadar();
      const sl = $('radar-slider');
      sl.max = quadros.length - 1;
      if (ultimoAntes !== quadros[quadros.length - 1].url) mostrarQuadro(quadros.length - 1);
    } catch (e) {
      fontes.radar = fontes.radar || false;
    }
    renderizarFontes();
  }

  function montarCamadasRadar() {
    if (!map || !geo) return;
    // remove quadros antigos
    map.getStyle().layers.filter(l => l.id.startsWith('radar-')).forEach(l => map.removeLayer(l.id));
    Object.keys(map.getStyle().sources).filter(s => s.startsWith('radar-')).forEach(s => map.removeSource(s));
    const antes = map.getLayer('distritos-linha') ? 'distritos-linha' : undefined;
    quadros.forEach((q, i) => {
      map.addSource(`radar-${i}`, { type: 'raster', tiles: [q.url], tileSize: 512, maxzoom: RADAR_ZOOM_MAX, attribution: '<a href="https://www.rainviewer.com/" target="_blank">RainViewer</a>' });
      map.addLayer({
        id: `radar-${i}`, type: 'raster', source: `radar-${i}`,
        layout: { visibility: camadas.radar ? 'visible' : 'none' },
        paint: { 'raster-opacity': 0, 'raster-fade-duration': 0, 'raster-resampling': 'linear' },
      }, antes);
    });
    mostrarQuadro(Math.min(quadroAtual, quadros.length - 1));
  }

  function mostrarQuadro(i) {
    if (!quadros.length) return;
    quadroAtual = i;
    if (map) quadros.forEach((_, j) => {
      if (map.getLayer(`radar-${j}`)) map.setPaintProperty(`radar-${j}`, 'raster-opacity', j === i ? (escuro() ? 0.72 : 0.62) : 0);
    });
    const q = quadros[i];
    const min = Math.round((Date.now() - q.tempo) / 60000);
    $('radar-slider').value = i;
    $('radar-hora').innerHTML = `${hhmm(q.tempo)}<small>${i === quadros.length - 1 ? 'mais recente' : `há ${min} min`}</small>`;
  }

  function tocarRadar(sim) {
    tocando = sim;
    $('radar-play').textContent = sim ? '❚❚' : '▶';
    $('radar-play').title = sim ? 'Pausar animação' : 'Animar últimas 2 horas';
    clearInterval(timerRadar);
    if (!sim) return;
    timerRadar = setInterval(() => {
      if (document.hidden || !camadas.radar || !quadros.length) return;
      // pausa um pouco no quadro mais recente antes de recomeçar
      if (quadroAtual === quadros.length - 1 && !tocarRadar.espera) { tocarRadar.espera = 3; }
      if (tocarRadar.espera) { tocarRadar.espera--; if (tocarRadar.espera) return; }
      mostrarQuadro((quadroAtual + 1) % quadros.length);
    }, 600);
  }

  // ---------------------------------------------------------- camadas do mapa
  function primeiraCamadaDeRotulo() {
    const layers = map.getStyle().layers;
    const i = layers.findIndex(l => l.id === 'railway_dashline');
    const l = layers.slice(i + 1).find(l => l.type === 'symbol');
    return l ? l.id : undefined;
  }

  function montarCamadas() {
    if (!geo) return;
    const rotulos = primeiraCamadaDeRotulo();
    const muted = css('--text-muted'), texto = css('--text-main'), fundo = css('--bg-card'), accent = css('--accent');

    // prédios 3D (fonte vetorial do próprio estilo)
    map.addLayer({
      id: 'predios-3d', type: 'fill-extrusion', source: 'openmaptiles', 'source-layer': 'building', minzoom: 13,
      layout: { visibility: camadas.predios ? 'visible' : 'none' },
      paint: {
        'fill-extrusion-color': escuro() ? '#26303c' : '#dfe3e8',
        'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 8],
        'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
        'fill-extrusion-opacity': ['interpolate', ['linear'], ['zoom'], 13, 0, 14.5, escuro() ? 0.85 : 0.75],
      },
    }, rotulos);

    // distritos
    map.addSource('distritos', { type: 'geojson', data: geo.distritos, promoteId: 'nome' });
    map.addSource('distritos-rotulos', { type: 'geojson', data: geo.rotulos });
    const vis = camadas.distritos ? 'visible' : 'none';
    map.addLayer({ id: 'distritos-fill', type: 'fill', source: 'distritos', layout: { visibility: vis },
      paint: { 'fill-color': accent, 'fill-opacity': ['case', ['boolean', ['feature-state', 'hover'], false], 0.10, 0] } }, rotulos);
    map.addLayer({ id: 'distritos-linha', type: 'line', source: 'distritos', layout: { visibility: vis, 'line-join': 'round' },
      paint: { 'line-color': muted, 'line-opacity': escuro() ? 0.35 : 0.45, 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 0.5, 13, 1.2], 'line-dasharray': [3, 2] } }, rotulos);
    map.addLayer({ id: 'distritos-rotulo', type: 'symbol', source: 'distritos-rotulos', minzoom: 11.3, layout: {
        visibility: vis, 'text-field': ['upcase', ['get', 'nome']], 'text-font': ['Noto Sans Regular'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 11.3, 9, 14, 11], 'text-letter-spacing': 0.12, 'text-max-width': 8 },
      paint: { 'text-color': muted, 'text-halo-color': fundo, 'text-halo-width': 1.2, 'text-opacity': 0.85 } });

    // linhas: brilho + traço + destaque de alerta
    map.addSource('linhas', { type: 'geojson', data: geo.linhas, promoteId: 'linha' });
    const visL = camadas.linhas ? 'visible' : 'none';
    const largura = (a, b) => ['interpolate', ['linear'], ['zoom'], 9, a, 15, b];
    map.addLayer({ id: 'linhas-brilho', type: 'line', source: 'linhas', layout: { visibility: visL, 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': ['get', 'cor'], 'line-width': largura(6, 18), 'line-blur': largura(4, 12), 'line-opacity': escuro() ? 0.45 : 0.22 } });
    map.addLayer({ id: 'linhas-alerta', type: 'line', source: 'linhas', layout: { visibility: visL, 'line-cap': 'round', 'line-join': 'round' },
      filter: ['in', ['get', 'linha'], ['literal', []]],
      paint: { 'line-color': css('--st-atencao'), 'line-width': largura(7, 16), 'line-blur': 2, 'line-opacity': 0.6 } });
    map.addLayer({ id: 'linhas-traco', type: 'line', source: 'linhas', layout: { visibility: visL, 'line-cap': 'round', 'line-join': 'round' },
      // "zoom" só pode estar no topo da expressão: o destaque da linha focada vai dentro de cada parada
      paint: { 'line-color': ['get', 'cor'], 'line-width': ['interpolate', ['linear'], ['zoom'],
        9, ['case', ['boolean', ['feature-state', 'foco'], false], 4.5, 2.6],
        15, ['case', ['boolean', ['feature-state', 'foco'], false], 10, 6]] } });
    // Movimento: pulsos de luz correm pelas linhas em operação normal; nas com atenção,
    // devagar. Paralisada, encerrada ou sem dados: parada. (É um sinal de "operando",
    // não a posição real dos trens.)
    const fluxo = id => map.addLayer({ id, type: 'line', source: 'linhas', filter: ['in', ['get', 'linha'], ['literal', []]],
      layout: { visibility: visL, 'line-cap': 'butt', 'line-join': 'round' },
      paint: { 'line-color': escuro() ? 'rgba(255,255,255,0.85)' : 'rgba(255,255,255,0.95)', 'line-width': largura(1.4, 3), 'line-dasharray': TRACOS[0] } });
    fluxo('linhas-fluxo');
    fluxo('linhas-fluxo-lento');

    // selo "!" no meio das linhas com problema (por cima das estações)
    map.addSource('linhas-avisos', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });

    // estações
    map.addSource('estacoes', { type: 'geojson', data: geo.estacoes });
    map.addLayer({ id: 'estacoes', type: 'circle', source: 'estacoes', minzoom: 10, layout: { visibility: visL },
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, ['case', ['get', 'baldeacao'], 3, 1.6], 15, ['case', ['get', 'baldeacao'], 8, 5]],
        'circle-color': fundo,
        'circle-stroke-color': ['case', ['get', 'baldeacao'], texto, ['get', 'cor']],
        'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 10, 1, 15, 2.5],
      } });
    map.addLayer({ id: 'estacoes-rotulo', type: 'symbol', source: 'estacoes', minzoom: 12.5, layout: {
        visibility: visL, 'text-field': ['get', 'nome'], 'text-font': ['Noto Sans Regular'], 'text-size': 11,
        'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-max-width': 9, 'text-optional': true },
      paint: { 'text-color': texto, 'text-halo-color': fundo, 'text-halo-width': 1.5 } });

    map.addLayer({ id: 'linhas-aviso-pulso', type: 'circle', source: 'linhas-avisos', layout: { visibility: visL },
      paint: { 'circle-radius': 10, 'circle-color': 'transparent', 'circle-stroke-color': ['get', 'cor'], 'circle-stroke-width': 2, 'circle-stroke-opacity': 0 } });
    map.addLayer({ id: 'linhas-aviso', type: 'circle', source: 'linhas-avisos', layout: { visibility: visL },
      paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 9, 8, 14, 11], 'circle-color': ['get', 'cor'], 'circle-stroke-color': fundo, 'circle-stroke-width': 2 } });
    map.addLayer({ id: 'linhas-aviso-num', type: 'symbol', source: 'linhas-avisos', layout: {
        visibility: visL, 'text-field': ['get', 'linha'], 'text-font': ['Noto Sans Regular'], 'text-size': ['interpolate', ['linear'], ['zoom'], 9, 10, 14, 12],
        'text-allow-overlap': true, 'text-ignore-placement': true },
      paint: { 'text-color': escuro() ? '#151b23' : '#ffffff' } });

    // notícias com lugar
    const visN = camadas.noticias ? 'visible' : 'none';
    map.addSource('noticias', { type: 'geojson', data: geojsonNoticias() });
    map.addLayer({ id: 'noticias-pulso', type: 'circle', source: 'noticias', filter: ['<', ['get', 'idadeMin'], 180], layout: { visibility: visN },
      paint: { 'circle-radius': ['get', 'raio'], 'circle-color': 'transparent', 'circle-stroke-color': accent, 'circle-stroke-width': 1.5, 'circle-stroke-opacity': 0 } });
    map.addLayer({ id: 'noticias', type: 'circle', source: 'noticias', layout: { visibility: visN },
      paint: { 'circle-radius': ['get', 'raio'], 'circle-color': accent, 'circle-stroke-color': fundo, 'circle-stroke-width': 2,
        'circle-opacity': ['interpolate', ['linear'], ['get', 'idadeMin'], 0, 1, NOTICIAS_HORAS * 60, 0.45] } });
    map.addLayer({ id: 'noticias-num', type: 'symbol', source: 'noticias', filter: ['>', ['get', 'n'], 1], layout: {
        visibility: visN, 'text-field': ['to-string', ['get', 'n']], 'text-font': ['Noto Sans Regular'], 'text-size': 10,
        'text-allow-overlap': true, 'text-ignore-placement': true },
      paint: { 'text-color': '#ffffff' } });

    // aviões e helicópteros
    adicionarIcones();
    const visA = camadas.avioes ? 'visible' : 'none';
    map.addSource('avioes', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addSource('avioes-rastro', { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, lineMetrics: true });
    const corAviao = css('--text-main'), corHeli = css('--sec-ameixa');
    const rastro = (id, heli, cor) => map.addLayer({ id, type: 'line', source: 'avioes-rastro', filter: ['==', ['get', 'heli'], heli],
      layout: { visibility: visA, 'line-cap': 'round' },
      paint: { 'line-width': 1.6, 'line-gradient': ['interpolate', ['linear'], ['line-progress'], 0, 'rgba(0,0,0,0)', 1, cor], 'line-opacity': 0.55 } });
    rastro('avioes-rastro', false, corAviao);
    rastro('helis-rastro', true, corHeli);
    map.addLayer({ id: 'avioes', type: 'symbol', source: 'avioes', layout: {
        visibility: visA,
        'icon-image': ['case', ['get', 'heli'], 'icone-heli', 'icone-aviao'],
        'icon-size': ['interpolate', ['linear'], ['zoom'], 8, ['case', ['get', 'heli'], 0.5, 0.42], 14, ['case', ['get', 'heli'], 0.85, 0.75]],
        'icon-rotate': ['get', 'rumo'], 'icon-rotation-alignment': 'map',
        'icon-allow-overlap': true, 'icon-ignore-placement': true,
        'text-field': ['get', 'rotulo'], 'text-font': ['Noto Sans Regular'], 'text-size': 10,
        'text-offset': [0, 1.6], 'text-anchor': 'top', 'text-optional': true },
      paint: {
        'icon-color': ['case', ['get', 'emergencia'], css('--st-grave'), ['get', 'heli'], corHeli, corAviao],
        'icon-halo-color': fundo, 'icon-halo-width': 1.2,
        'icon-opacity': ['case', ['get', 'solo'], 0.45, 1],
        'text-color': muted, 'text-halo-color': fundo, 'text-halo-width': 1.2,
        'text-opacity': ['step', ['zoom'], 0, 11, 1] } });

    montarCamadasRadar();
    aplicarStatusNoMapa();
    if (linhaFocada) map.setFeatureState({ source: 'linhas', id: linhaFocada }, { foco: true });
  }

  // Ícones desenhados no canvas como SDF: a cor vem do estilo (tema claro/escuro)
  function adicionarIcones() {
    const desenhar = (nome, fn) => {
      if (map.hasImage(nome)) return;
      const c = document.createElement('canvas'); c.width = c.height = 64;
      const g = c.getContext('2d'); g.fillStyle = g.strokeStyle = '#fff';
      fn(g);
      map.addImage(nome, g.getImageData(0, 0, 64, 64), { sdf: true, pixelRatio: 2 });
    };
    desenhar('icone-aviao', g => {
      const p = [[32,3],[35.5,9],[35.5,23],[59,36],[59,41.5],[35.5,35],[34.5,50],[43,56],[43,60.5],[32,57.5],[21,60.5],[21,56],[29.5,50],[28.5,35],[5,41.5],[5,36],[28.5,23],[28.5,9]];
      g.beginPath(); p.forEach(([x, y], i) => i ? g.lineTo(x, y) : g.moveTo(x, y)); g.closePath(); g.fill();
    });
    desenhar('icone-heli', g => {
      g.beginPath(); g.ellipse(32, 30, 8, 12, 0, 0, Math.PI * 2); g.fill();
      g.fillRect(30.5, 38, 3, 22); g.fillRect(25, 56, 14, 3);
      g.lineWidth = 3; g.lineCap = 'round';
      g.beginPath(); g.moveTo(10, 8); g.lineTo(54, 52); g.moveTo(54, 8); g.lineTo(10, 52); g.stroke();
    });
  }

  function aplicarStatusNoMapa() {
    if (!map || !map.getLayer('linhas-alerta')) return;
    const alertas = Object.entries(status).filter(([, s]) => s.nivel === 'atencao' || s.nivel === 'grave');
    map.setFilter('linhas-alerta', ['in', ['get', 'linha'], ['literal', alertas.map(([n]) => n)]]);
    const corPorLinha = ['match', ['get', 'linha']];
    alertas.forEach(([n, s]) => corPorLinha.push(n, css(s.nivel === 'grave' ? '--st-grave' : '--st-atencao')));
    corPorLinha.push(css('--st-atencao'));
    map.setPaintProperty('linhas-alerta', 'line-color', alertas.length ? corPorLinha : css('--st-atencao'));
    haAlertas = alertas.length > 0;

    const nivel = n => statusDe(n).nivel;
    const todas = geo.linhas.features.map(f => f.properties.linha);
    linhasNormais = todas.filter(n => nivel(n) === 'normal');
    linhasLentas = todas.filter(n => nivel(n) === 'atencao');
    map.setFilter('linhas-fluxo', ['in', ['get', 'linha'], ['literal', linhasNormais]]);
    map.setFilter('linhas-fluxo-lento', ['in', ['get', 'linha'], ['literal', linhasLentas]]);
    // encerrada (de madrugada) e sem dados ficam mais apagadas
    const apagadas = todas.filter(n => ['encerrada', 'sem'].includes(nivel(n)));
    map.setPaintProperty('linhas-traco', 'line-opacity', ['case', ['in', ['get', 'linha'], ['literal', apagadas]], 0.55, 1]);
    map.setPaintProperty('linhas-brilho', 'line-opacity', ['case', ['in', ['get', 'linha'], ['literal', apagadas]], 0.08, escuro() ? 0.45 : 0.22]);
    map.getSource('linhas-avisos')?.setData({ type: 'FeatureCollection', features: alertas.map(([n, s]) => ({
      type: 'Feature', geometry: { type: 'Point', coordinates: meioDaLinha(n) },
      properties: { linha: n, cor: css(s.nivel === 'grave' ? '--st-grave' : '--st-atencao') } })) });
  }

  // ponto do meio do trecho mais longo da linha, para o selo de aviso
  function meioDaLinha(num) {
    const f = geo.linhas.features.find(x => x.properties.linha === num);
    const partes = f.geometry.coordinates;
    const maior = partes.reduce((a, b) => (b.length > a.length ? b : a), partes[0]);
    return maior[Math.floor(maior.length / 2)];
  }

  // Passos do traço que "anda": um pulso de luz (D) e um vão (V), deslocados meio
  // passo de cada vez (a técnica do exemplo de linha animada do MapLibre, com vão maior)
  const TRACOS = (() => {
    const D = 2.5, V = 9, passos = [];
    for (let s = 0; s < D + V; s += 0.5)
      passos.push(s <= V ? [0, s, D, V - s] : [s - V, V, D - (s - V), 0]);
    return passos;
  })();
  let linhasNormais = [], linhasLentas = [], passoRapido = -1, passoLento = -1;

  // Um laço só para tudo que se mexe: halo das linhas com alerta, anel das
  // notícias recentes e a posição estimada dos aviões entre uma leitura e outra.
  let haAlertas = false, ultimoQuadroAnim = 0;
  function animar(t) {
    rafAnim = requestAnimationFrame(animar);
    if (t - ultimoQuadroAnim < 80 || document.hidden || !map) return;
    ultimoQuadroAnim = t;
    if (haAlertas && map.getLayer('linhas-alerta'))
      map.setPaintProperty('linhas-alerta', 'line-opacity', 0.25 + 0.55 * (0.5 + 0.5 * Math.sin(t / 380)));
    if (camadas.noticias && map.getLayer('noticias-pulso')) {
      const f = (t % 2400) / 2400;
      map.setPaintProperty('noticias-pulso', 'circle-radius', ['+', ['get', 'raio'], 4 + f * 16]);
      map.setPaintProperty('noticias-pulso', 'circle-stroke-opacity', 0.7 * (1 - f));
    }
    if (camadas.avioes && avioes.size && map.getSource('avioes')) desenharAvioes();
    if (camadas.linhas && map.getLayer('linhas-fluxo')) {
      const r = Math.floor(t / 55) % TRACOS.length, l = Math.floor(t / 220) % TRACOS.length;
      if (linhasNormais.length && r !== passoRapido) { passoRapido = r; map.setPaintProperty('linhas-fluxo', 'line-dasharray', TRACOS[r]); }
      if (linhasLentas.length && l !== passoLento) { passoLento = l; map.setPaintProperty('linhas-fluxo-lento', 'line-dasharray', TRACOS[l]); }
      if (haAlertas && map.getLayer('linhas-aviso-pulso')) {
        const f = (t % 1800) / 1800;
        map.setPaintProperty('linhas-aviso-pulso', 'circle-radius', 10 + f * 14);
        map.setPaintProperty('linhas-aviso-pulso', 'circle-stroke-opacity', 0.8 * (1 - f));
      }
    }
  }

  function aplicarCamadas(mudou) {
    const grupos = {
      radar: () => quadros.map((_, i) => `radar-${i}`),
      avioes: () => ['avioes', 'avioes-rastro', 'helis-rastro'],
      noticias: () => ['noticias', 'noticias-pulso', 'noticias-num'],
      linhas: () => ['linhas-brilho', 'linhas-alerta', 'linhas-traco', 'linhas-fluxo', 'linhas-fluxo-lento', 'estacoes', 'estacoes-rotulo', 'linhas-aviso', 'linhas-aviso-pulso', 'linhas-aviso-num'],
      distritos: () => ['distritos-fill', 'distritos-linha', 'distritos-rotulo'],
      predios: () => ['predios-3d'],
    };
    Object.entries(grupos).forEach(([k, ids]) => ids().forEach(id => {
      if (map?.getLayer(id)) map.setLayoutProperty(id, 'visibility', camadas[k] ? 'visible' : 'none');
    }));
    document.querySelectorAll('.camada-btn').forEach(b => b.classList.toggle('ativo', !!camadas[b.dataset.camada]));
    $('mapa-radar').classList.toggle('oculto', !camadas.radar);
    // ligar os prédios leva a câmera para perto e inclinada, senão não há o que ver
    if (mudou === 'predios' && camadas.predios && map) map.easeTo({ pitch: 55, zoom: Math.max(map.getZoom(), 14.6), duration: 1200 });
    if (mudou === 'avioes' && camadas.avioes) atualizarAvioes();
    if (mudou === 'noticias' && camadas.noticias) atualizarNoticias();
    try { localStorage.setItem(CHAVE_CAMADAS, JSON.stringify(camadas)); } catch (e) {}
  }

  // ---------------------------------------------------------- interação
  function focarLinha(num, abrirPopup = true) {
    const f = geo.linhas.features.find(x => x.properties.linha === num);
    if (!f) return;
    if (linhaFocada && map.getSource('linhas')) map.setFeatureState({ source: 'linhas', id: linhaFocada }, { foco: false });
    linhaFocada = num;
    map.setFeatureState({ source: 'linhas', id: num }, { foco: true });
    const b = new maplibregl.LngLatBounds();
    f.geometry.coordinates.flat().forEach(c => b.extend(c));
    map.fitBounds(b, { padding: { top: 60, bottom: 90, left: window.innerWidth > 680 ? 280 : 30, right: 40 }, maxZoom: 13.5, duration: 900 });
    renderizarPainelLinhas();
    if (abrirPopup) {
      const meio = f.geometry.coordinates[Math.floor(f.geometry.coordinates.length / 2)];
      abrirPopupLinha(num, meio[Math.floor(meio.length / 2)]);
    }
  }

  function htmlStatusLinha(num) {
    const f = geo.linhas.features.find(x => x.properties.linha === num);
    const s = statusDe(num);
    return `<div class="pop-sub">${esc(s.operador || 'Linha')}</div>
      <div class="pop-titulo">${chip(num, f.properties.cor)} ${esc(f.properties.nome)}</div>
      <div class="pop-corpo"><span class="st-${s.nivel}">${ST[s.nivel].icone}</span> <strong>${esc(s.texto)}</strong>${s.descricao ? `<br>${esc(s.descricao)}` : ''}</div>
      ${s.atualizado ? `<div class="pop-atual">Atualizado ${esc(s.atualizado)}</div>` : ''}
      ${s.nivel === 'sem' ? '<div class="pop-atual">Esta operadora não publica status aberto. <a href="https://www.diretodostrens.com.br/" target="_blank" rel="noopener">Direto dos Trens ↗</a></div>' : ''}
      ${(noticiasPorLinha.get(num) || []).length ? `<div class="pop-sub" style="margin-top:10px">Na imprensa</div>${htmlListaNoticias(noticiasPorLinha.get(num).slice(0, 3))}` : ''}`;
  }

  // ---------------------------------------------------------- minha localização
  function distanciaM([lon1, lat1], [lon2, lat2]) {
    const r = Math.PI / 180, dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
    return 12742000 * Math.asin(Math.sqrt(h));
  }
  function dentroDoAnel([x, y], anel) {
    let dentro = false;
    for (let i = 0, j = anel.length - 1; i < anel.length; j = i++) {
      const [xi, yi] = anel[i], [xj, yj] = anel[j];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) dentro = !dentro;
    }
    return dentro;
  }
  function abrirPopupLocal(ponto, precisao) {
    const distrito = geo.distritos.features.find(f => f.geometry.coordinates.some(poli => dentroDoAnel(ponto, poli[0])));
    const perto = geo.estacoes.features
      .map(f => ({ f, d: distanciaM(ponto, f.geometry.coordinates) }))
      .sort((a, b) => a.d - b.d).slice(0, 2);
    const fmt = d => d < 1000 ? `${Math.round(d / 10) * 10} m` : `${(d / 1000).toFixed(1).replace('.', ',')} km`;
    const pe = d => Math.max(1, Math.round(d * 1.3 / 80)); // ruas não são retas: +30%, a 80 m/min
    const estacoes = perto.map(({ f, d }) => `<div style="flex-wrap:wrap">
        <strong>${esc(f.properties.nome)}</strong> <span style="color:var(--text-muted)">${fmt(d)}${d < 5000 ? ` · ~${pe(d)} min a pé` : ''}</span>
        <span style="flex-basis:100%;display:flex;gap:6px;align-items:center">${f.properties.linhas.split(',').map(n => {
          const l = geo.linhas.features.find(x => x.properties.linha === n), st = statusDe(n);
          return `${chip(n, l.properties.cor)}<span class="st-${st.nivel}" title="${esc(st.texto)}">${ST[st.nivel].icone}</span>`;
        }).join('')}</span></div>`).join('');
    abrirPopup(ponto, `<div class="pop-sub">Você está aqui${precisao ? ` · ±${Math.round(precisao)} m` : ''}</div>
      <div class="pop-titulo">${distrito ? esc(distrito.properties.nome) : 'Fora do município de SP'}</div>
      <div class="pop-sub" style="margin-top:8px">Estações mais próximas</div>
      <div class="pop-linhas">${estacoes}</div>`);
  }

  function abrirPopup(lngLat, html) {
    popup?.remove();
    popup = new maplibregl.Popup({ offset: 10, maxWidth: '300px' }).setLngLat(lngLat).setHTML(html).addTo(map);
    return popup;
  }
  const abrirPopupLinha = (num, lngLat) => abrirPopup(lngLat, htmlStatusLinha(num));

  async function abrirPopupDistrito(f, lngLat) {
    const nome = f.properties.nome;
    const [lon, lat] = JSON.parse(f.properties.centro);
    const p = abrirPopup(lngLat, `<div class="pop-sub">Distrito</div><div class="pop-titulo">${esc(nome)}</div><div class="pop-atual">Buscando o tempo agora…</div>`);
    try {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,apparent_temperature,precipitation,relative_humidity_2m,wind_speed_10m,weather_code&timezone=America%2FSao_Paulo`;
      const c = (await (await fetch(url)).json()).current;
      if (!p.isOpen()) return;
      const desc = typeof codeToDesc === 'function' ? codeToDesc(c.weather_code) : '';
      const emoji = typeof codeToEmoji === 'function' ? codeToEmoji(c.weather_code) : '';
      p.setHTML(`<div class="pop-sub">Distrito</div><div class="pop-titulo">${esc(nome)}</div>
        <div class="pop-corpo"><span class="pop-temp">${emoji} ${Math.round(c.temperature_2m)}°</span> ${esc(desc)}</div>
        <dl class="pop-tempo">
          <dt>Sensação</dt><dd>${Math.round(c.apparent_temperature)}°</dd>
          <dt>Chuva agora</dt><dd>${c.precipitation.toFixed(1)} mm</dd>
          <dt>Umidade</dt><dd>${c.relative_humidity_2m}%</dd>
          <dt>Vento</dt><dd>${Math.round(c.wind_speed_10m)} km/h</dd>
        </dl><div class="pop-atual">Open-Meteo · ${hhmm(new Date())}</div>`);
    } catch (e) {
      if (p.isOpen()) p.setHTML(`<div class="pop-sub">Distrito</div><div class="pop-titulo">${esc(nome)}</div><div class="pop-atual">Tempo indisponível agora.</div>`);
    }
  }

  function configurarInteracao() {
    map.on('mousemove', 'distritos-fill', e => {
      const id = e.features[0]?.id;
      if (id === hoverDistrito) return;
      if (hoverDistrito != null) map.setFeatureState({ source: 'distritos', id: hoverDistrito }, { hover: false });
      hoverDistrito = id;
      if (id != null) map.setFeatureState({ source: 'distritos', id }, { hover: true });
    });
    map.on('mouseleave', 'distritos-fill', () => {
      if (hoverDistrito != null && map.getSource('distritos')) map.setFeatureState({ source: 'distritos', id: hoverDistrito }, { hover: false });
      hoverDistrito = null;
    });
    ['linhas-traco', 'estacoes', 'avioes', 'noticias', 'linhas-aviso'].forEach(l => {
      map.on('mouseenter', l, () => { map.getCanvas().style.cursor = 'pointer'; });
      map.on('mouseleave', l, () => { map.getCanvas().style.cursor = ''; });
    });
    map.on('mousemove', e => {
      const { lat, lng } = e.lngLat;
      $('mapa-coord').textContent = `LAT ${lat.toFixed(4)} · LON ${lng.toFixed(4)}`;
    });

    // um clique: avião > notícia > estação > linha > distrito
    map.on('click', e => {
      const caixa = [[e.point.x - 8, e.point.y - 8], [e.point.x + 8, e.point.y + 8]];
      const camadasClicaveis = ['avioes', 'linhas-aviso', 'noticias', 'estacoes', 'linhas-traco', 'distritos-fill'].filter(l => map.getLayer(l) && map.getLayoutProperty(l, 'visibility') !== 'none');
      const fs = map.queryRenderedFeatures(caixa, { layers: camadasClicaveis });
      const avi = fs.find(f => f.layer.id === 'avioes');
      const noti = fs.find(f => f.layer.id === 'noticias');
      const est = fs.find(f => f.layer.id === 'estacoes');
      if (avi) return abrirPopupAviao(avi.properties.hex);
      const aviso = fs.find(f => f.layer.id === 'linhas-aviso');
      if (aviso) return abrirPopupLinha(aviso.properties.linha, aviso.geometry.coordinates);
      if (noti) return abrirPopupNoticias(noti.properties.lugar);
      const lin = fs.find(f => f.layer.id === 'linhas-traco');
      const dis = fs.find(f => f.layer.id === 'distritos-fill');
      if (est) {
        const nums = est.properties.linhas.split(',');
        abrirPopup(est.geometry.coordinates, `<div class="pop-sub">Estação</div><div class="pop-titulo">${esc(est.properties.nome)}</div>
          <div class="pop-linhas">${nums.map(n => {
            const f = geo.linhas.features.find(x => x.properties.linha === n); const s = statusDe(n);
            return `<div>${chip(n, f.properties.cor)} ${esc(f.properties.nome)} <span class="st-${s.nivel}" title="${esc(s.texto)}">${ST[s.nivel].icone}</span></div>`;
          }).join('')}</div>`);
      } else if (lin) {
        abrirPopupLinha(lin.properties.linha, e.lngLat);
      } else if (dis) {
        abrirPopupDistrito(dis, e.lngLat);
      } else {
        popup?.remove();
      }
    });
  }

  function configurarControles() {
    $('mapa-linhas-lista').addEventListener('click', e => {
      const b = e.target.closest('.linha-item');
      if (b) focarLinha(b.dataset.linha);
    });
    const painel = $('mapa-linhas');
    let recolhido = window.innerWidth <= 680;
    try { const v = localStorage.getItem(CHAVE_PAINEL); if (v !== null) recolhido = v === '1'; } catch (e) {}
    painel.classList.toggle('recolhido', recolhido);
    $('mapa-linhas-topo').addEventListener('click', () => {
      const r = painel.classList.toggle('recolhido');
      try { localStorage.setItem(CHAVE_PAINEL, r ? '1' : '0'); } catch (e) {}
    });
    document.querySelectorAll('.camada-btn').forEach(b => b.addEventListener('click', () => {
      camadas[b.dataset.camada] = !camadas[b.dataset.camada];
      aplicarCamadas(b.dataset.camada);
    }));
    $('radar-play').addEventListener('click', () => tocarRadar(!tocando));
    $('radar-slider').addEventListener('input', e => { tocarRadar(false); mostrarQuadro(+e.target.value); });
  }

  function renderizarFontes() {
    const item = (nome, quando) => `<span class="fonte-item ${quando ? 'ok' : quando === false ? 'erro' : ''}">${nome} ${quando ? hhmm(quando) : quando === false ? 'falhou' : '…'}</span>`;
    const nHeli = [...avioes.values()].filter(a => a.heli).length;
    const nAvioes = avioes.size ? ` ${avioes.size}${nHeli ? ` (${nHeli} HELI)` : ''}` : '';
    const nNot = [...noticiasPorLugar.values()].reduce((s, l) => s + l.length, 0);
    $('mapa-fontes').innerHTML = item('RADAR', fontes.radar) + item('METRÔ', fontes.metro) + item('CPTM', fontes.cptm)
      + (camadas.avioes ? item('AVIÕES' + nAvioes, fontes.avioes) : '')
      + (camadas.noticias ? item(`NOTÍCIAS ${nNot}`, fontes.noticias) : '');
  }

  // ---------------------------------------------------------- aviões e helicópteros
  const mapaVisivel = () => !$('col-mapa')?.classList.contains('col-oculta');

  async function atualizarAvioes() {
    if (!map || !camadas.avioes || document.hidden || !mapaVisivel()) return;
    try {
      // o parâmetro t evita a cópia guardada pelo proxy
      const d = JSON.parse(await viaProxy(`${URL_AVIOES}?t=${Date.now()}`));
      const agora = Date.now(), vistos = new Set();
      for (const a of d.ac || []) {
        if (a.lat == null || a.lon == null || (a.seen_pos ?? 0) > 60) continue;
        vistos.add(a.hex);
        const ant = avioes.get(a.hex);
        const pos = [a.lon, a.lat];
        const rastro = ant ? ant.rastro : [];
        if (!rastro.length || distanciaM(rastro[rastro.length - 1], pos) > 40) rastro.push(pos);
        if (rastro.length > 40) rastro.shift();
        avioes.set(a.hex, {
          hex: a.hex, pos, rastro,
          tPos: agora - (a.seen_pos || 0) * 1000,
          voo: (a.flight || '').trim(), reg: a.r || '', tipo: a.t || '', desc: a.desc || '',
          heli: a.category === 'A7' || TIPOS_HELI.test(a.t || ''),
          solo: a.alt_baro === 'ground',
          alt: typeof a.alt_baro === 'number' ? a.alt_baro : null,
          vs: a.baro_rate ?? a.geom_rate ?? null,
          gs: a.gs ?? 0, rumo: a.track ?? a.true_heading ?? 0,
          squawk: a.squawk || '', emergencia: ['7500', '7600', '7700'].includes(a.squawk) || (a.emergency && a.emergency !== 'none'),
        });
      }
      for (const hex of avioes.keys()) if (!vistos.has(hex)) avioes.delete(hex);
      fontes.avioes = new Date();
      desenharAvioes();
    } catch (e) {
      fontes.avioes = fontes.avioes || false;
      // falha passageira do proxy ou da fonte: tenta de novo logo, e some com quem ficou velho
      if (!atualizarAvioes.repetindo) {
        atualizarAvioes.repetindo = true;
        setTimeout(() => { atualizarAvioes.repetindo = false; atualizarAvioes(); }, 5000);
      }
      for (const [hex, a] of avioes) if (Date.now() - a.tPos > 180000) avioes.delete(hex);
      if (map.getSource('avioes')) desenharAvioes();
    }
    renderizarFontes();
  }

  // posição estimada agora: anda a partir da última leitura com velocidade e rumo (até 60 s)
  function posicaoEstimada(a, agora) {
    if (a.solo || !a.gs) return a.pos;
    const s = Math.min((agora - a.tPos) / 1000, 60);
    const m = a.gs * 0.514444 * s, r = a.rumo * Math.PI / 180;
    const [lon, lat] = a.pos;
    return [lon + m * Math.sin(r) / (111320 * Math.cos(lat * Math.PI / 180)), lat + m * Math.cos(r) / 111320];
  }

  function desenharAvioes() {
    const agora = Date.now(), pts = [], rastros = [];
    for (const a of avioes.values()) {
      const p = posicaoEstimada(a, agora);
      pts.push({ type: 'Feature', geometry: { type: 'Point', coordinates: p }, properties: {
        hex: a.hex, heli: a.heli, solo: a.solo, emergencia: !!a.emergencia, rumo: a.rumo,
        rotulo: a.voo || a.reg } });
      if (a.rastro.length > 1) rastros.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: [...a.rastro, p] }, properties: { heli: a.heli } });
    }
    map.getSource('avioes')?.setData({ type: 'FeatureCollection', features: pts });
    // o rastro só muda de verdade a cada leitura; redesenhar a 12 qps é barato com poucas dezenas
    map.getSource('avioes-rastro')?.setData({ type: 'FeatureCollection', features: rastros });
  }

  function abrirPopupAviao(hex) {
    const a = avioes.get(hex);
    if (!a) return;
    const m = a.alt != null ? Math.round(a.alt * 0.3048 / 10) * 10 : null;
    const sobe = a.vs != null && Math.abs(a.vs) > 200 ? (a.vs > 0 ? ' ↑' : ' ↓') : '';
    abrirPopup(posicaoEstimada(a, Date.now()), `<div class="pop-sub">${a.heli ? 'Helicóptero' : 'Aeronave'}${a.tipo ? ' · ' + esc(a.tipo) : ''}</div>
      <div class="pop-titulo">${esc(a.voo || a.reg || a.hex.toUpperCase())}</div>
      ${a.desc ? `<div class="pop-atual" style="margin-top:0">${esc(a.desc)}</div>` : ''}
      ${a.emergencia ? `<div class="pop-corpo st-grave"><strong>✕ Emergência declarada (squawk ${esc(a.squawk)})</strong></div>` : ''}
      <dl class="pop-tempo">
        <dt>Altitude</dt><dd>${a.solo ? 'no solo' : m != null ? `${m.toLocaleString('pt-BR')} m${sobe}` : '—'}</dd>
        <dt>Velocidade</dt><dd>${Math.round(a.gs * 1.852)} km/h</dd>
        <dt>Rumo</dt><dd>${Math.round(a.rumo)}°</dd>
        ${a.reg ? `<dt>Matrícula</dt><dd>${esc(a.reg)}</dd>` : ''}
      </dl>
      <div class="pop-atual">ADS-B · adsb.lol · <a href="https://globe.adsb.lol/?icao=${encodeURIComponent(a.hex)}" target="_blank" rel="noopener">rota completa ↗</a></div>`);
  }

  // ---------------------------------------------------------- notícias do reader
  function prepararLugares(lista) {
    lugares = new Map(lista.map(([nome, lon, lat, tipo]) => [nome, { nome, pos: [lon, lat], tipo }]));
    const nomes = lista.map(l => l[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    // nome inteiro, e não quando faz parte do nome de uma rua, rio ou shopping
    // ("Avenida Francisco Morato", "rio Pinheiros", "Shopping Iguatemi")
    rxLugares = new RegExp(`(?<![\\p{L}\\p{N}])(?<!(?:Avenida|Av\\.|Rua|R\\.|Rodovia|Estrada|Marginal|marginal|Rio|rio|Córrego|Shopping|shopping|Viaduto|Ponte|Túnel|Colégio|Hospital) )(${nomes})(?![\\p{L}\\p{N}])`, 'gu');
  }
  const ESPECIFICIDADE = { ponto: 0, via: 1, estacao: 2, bairro: 3, distrito: 4 };
  const RX_LINHA = /Linha\s+(\d{1,2})\s*[-–]\s*(Azul|Verde|Vermelha|Amarela|Lilás|Rubi|Diamante|Esmeralda|Turquesa|Coral|Safira|Jade|Prata|Ouro)/gi;
  // fontes de fora de SP (Diário do Transporte cobre o país) só entram se citarem SP
  const RX_CONTEXTO_SP = /São Paulo|SPTrans|Metrô|CPTM|capital paulista|paulistan/i;

  function lugarDaNoticia(item) {
    const achar = txt => [...(txt || '').matchAll(rxLugares)].map(m => lugares.get(m[1])).filter(Boolean);
    let achados = achar(item.title);
    if (!achados.length) achados = achar(item.summary);
    if (!achados.length) return null;
    return achados.sort((a, b) => ESPECIFICIDADE[a.tipo] - ESPECIFICIDADE[b.tipo])[0];
  }

  async function atualizarNoticias() {
    if (!lugares || !camadas.noticias) return;
    try {
      const d = await (await fetch(URL_READER)).json();
      const limite = Date.now() - NOTICIAS_HORAS * 3600000;
      const porLugar = new Map(), porLinha = new Map();
      for (const i of d.items || []) {
        const ehSP = i.category === 'São Paulo' || i.source === 'Câmara Municipal de São Paulo';
        const data = new Date(i.date);
        if (!ehSP || !(data >= limite)) continue;
        const texto = `${i.title} ${i.summary || ''}`;
        if (!/São Paulo|Mural/.test(i.source) && !RX_CONTEXTO_SP.test(texto)) continue;
        const item = { titulo: i.title, link: i.link, fonte: i.source, data };
        const lugar = lugarDaNoticia(i);
        if (lugar) {
          if (!porLugar.has(lugar.nome)) porLugar.set(lugar.nome, []);
          porLugar.get(lugar.nome).push(item);
        }
        for (const m of texto.matchAll(RX_LINHA)) {
          const n = String(+m[1]);
          if (!porLinha.has(n)) porLinha.set(n, []);
          if (!porLinha.get(n).some(x => x.link === item.link)) porLinha.get(n).push(item);
        }
      }
      for (const l of [...porLugar.values(), ...porLinha.values()]) l.sort((a, b) => b.data - a.data);
      noticiasPorLugar = porLugar;
      noticiasPorLinha = porLinha;
      fontes.noticias = new Date(d.generatedAt || Date.now());
      map?.getSource('noticias')?.setData(geojsonNoticias());
      renderizarPainelLinhas();
    } catch (e) {
      fontes.noticias = fontes.noticias || false;
    }
    renderizarFontes();
  }

  function geojsonNoticias() {
    const agora = Date.now();
    return { type: 'FeatureCollection', features: [...noticiasPorLugar].map(([nome, itens]) => ({
      type: 'Feature', geometry: { type: 'Point', coordinates: lugares.get(nome).pos },
      properties: { lugar: nome, n: itens.length, raio: Math.min(5 + itens.length * 1.5, 12),
        idadeMin: Math.round((agora - itens[0].data) / 60000) } })) };
  }

  const htmlListaNoticias = itens => `<div class="pop-noticias">${itens.map(n => `
    <a href="${esc(n.link)}" target="_blank" rel="noopener"><span>${esc(n.titulo)}</span><small>${esc(n.fonte)} · ${relativo(n.data)}</small></a>`).join('')}</div>`;

  function abrirPopupNoticias(nome) {
    const itens = noticiasPorLugar.get(nome) || [], l = lugares.get(nome);
    if (!l) return;
    abrirPopup(l.pos, `<div class="pop-sub">Notícias · últimas ${NOTICIAS_HORAS} h</div>
      <div class="pop-titulo">${esc(nome)}</div>${htmlListaNoticias(itens.slice(0, 8))}`);
  }

  // ---------------------------------------------------------- ciclo de vida
  async function carregarGeo() {
    const [linhas, estacoes, distritos, lug] = await Promise.all(
      ['linhas.geojson', 'estacoes.geojson', 'distritos.geojson', 'lugares.json'].map(n => fetch(`dados/${n}`).then(r => r.json())));
    prepararLugares(lug);
    const rotulos = { type: 'FeatureCollection', features: distritos.features.map(f => ({
      type: 'Feature', properties: { nome: f.properties.nome }, geometry: { type: 'Point', coordinates: f.properties.centro } })) };
    // queryRenderedFeatures devolve arrays das propriedades como texto; guardamos já como texto
    distritos.features.forEach(f => { f.properties.centro = JSON.stringify(f.properties.centro); });
    geo = { linhas, estacoes, distritos, rotulos };
  }

  let iniciado = false;
  async function iniciar() {
    if (iniciado || !window.maplibregl) return;
    iniciado = true;
    configurarControles();
    renderizarFontes();
    tocarRadar(true);
    map = new maplibregl.Map({
      container: 'mapa',
      style: escuro() ? ESTILOS.escuro : ESTILOS.claro,
      center: CENTRO, zoom: window.innerWidth <= 680 ? 9.6 : 10.4, pitch: 0,
      maxBounds: [[-48.2, -24.6], [-45.2, -22.6]], minZoom: 8,
      attributionControl: { compact: true },
      hash: 'mapa', // #mapa=zoom/lat/lon/rumo/inclinação: dá para compartilhar uma vista
      cooperativeGestures: window.matchMedia('(hover: none)').matches,
    });
    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
    const gps = new maplibregl.GeolocateControl({
      positionOptions: { enableHighAccuracy: true, timeout: 15000 },
      trackUserLocation: true, showAccuracyCircle: true,
      fitBoundsOptions: { maxZoom: 15.5 },
    });
    map.addControl(gps, 'top-right');
    let avisarLocal = true;
    gps.on('trackuserlocationstart', () => { avisarLocal = true; });
    gps.on('geolocate', pos => {
      if (!avisarLocal || !geo) return;
      avisarLocal = false;
      abrirPopupLocal([pos.coords.longitude, pos.coords.latitude], pos.coords.accuracy);
    });
    gps.on('error', () => showToast('Não foi possível obter sua localização'));
    map.on('style.load', () => { if (geo) montarCamadas(); });
    configurarInteracao();
    try {
      await carregarGeo();
    } catch (e) {
      $('mapa-linhas-lista').innerHTML = '<div class="estado">Não foi possível carregar o mapa.</div>';
      return;
    }
    if (map.isStyleLoaded()) montarCamadas();
    renderizarPainelLinhas();
    aplicarCamadas();
    atualizar();
    atualizarAvioes();
    timerAvioes = setInterval(atualizarAvioes, AVIOES_MS);
    rafAnim = requestAnimationFrame(animar);
    new ResizeObserver(() => map.resize()).observe($('mapa'));
  }

  // chamado pelo refresh geral do painel (a cada 5 min)
  function atualizar() {
    if (!iniciado || !geo) return;
    atualizarRadar();
    atualizarStatus();
    atualizarNoticias();
  }

  function tema() {
    if (!map) return;
    popup?.remove();
    hoverDistrito = null;
    // diff:false força um style.load completo, que remonta as camadas próprias
    map.setStyle(escuro() ? ESTILOS.escuro : ESTILOS.claro, { diff: false });
  }

  return { iniciar, atualizar, tema, get mapa() { return map; } };
})();
