// ============================================================
// MAPA AO VIVO — MapLibre + OpenFreeMap
// Camadas: radar de chuva (RainViewer), linhas de metrô/trem com status
// (widget do Metrô e API da CPTM, via PROXY do index.html), distritos e prédios 3D.
// Traçados e distritos: dados/*.geojson, gerados por ferramentas/gerar-geo.py.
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
  let fontes = { radar: null, metro: null, cptm: null };
  let quadros = [], quadroAtual = 0, tocando = true, timerRadar = null;
  let hoverDistrito = null, linhaFocada = null, popup = null, rafPulso = null;
  let camadas = { radar: true, linhas: true, distritos: true, predios: true };
  try { Object.assign(camadas, JSON.parse(localStorage.getItem(CHAVE_CAMADAS) || '{}')); } catch (e) {}

  const $ = id => document.getElementById(id);
  const escuro = () => document.body.classList.contains('dark-theme');
  const css = nome => getComputedStyle(document.body).getPropertyValue(nome).trim();
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const hhmm = d => d ? d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : '--:--';
  const corClara = hex => { const n = parseInt(hex.slice(1), 16); return ((n >> 16) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000 > 165; };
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
        <span class="st-icone st-${s.nivel}" aria-label="${ST[s.nivel].rotulo}">${ST[s.nivel].icone}</span>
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

    montarCamadasRadar();
    aplicarStatusNoMapa();
    if (linhaFocada) map.setFeatureState({ source: 'linhas', id: linhaFocada }, { foco: true });
  }

  function aplicarStatusNoMapa() {
    if (!map || !map.getLayer('linhas-alerta')) return;
    const alertas = Object.entries(status).filter(([, s]) => s.nivel === 'atencao' || s.nivel === 'grave');
    map.setFilter('linhas-alerta', ['in', ['get', 'linha'], ['literal', alertas.map(([n]) => n)]]);
    const corPorLinha = ['match', ['get', 'linha']];
    alertas.forEach(([n, s]) => corPorLinha.push(n, css(s.nivel === 'grave' ? '--st-grave' : '--st-atencao')));
    corPorLinha.push(css('--st-atencao'));
    map.setPaintProperty('linhas-alerta', 'line-color', alertas.length ? corPorLinha : css('--st-atencao'));
    cancelAnimationFrame(rafPulso);
    if (alertas.length) pulsar();
  }

  // halo das linhas com problema "respira" (só enquanto houver alerta)
  function pulsar() {
    let ultimo = 0;
    const passo = t => {
      rafPulso = requestAnimationFrame(passo);
      if (t - ultimo < 50 || document.hidden || !map.getLayer('linhas-alerta')) return;
      ultimo = t;
      const v = 0.25 + 0.55 * (0.5 + 0.5 * Math.sin(t / 380));
      map.setPaintProperty('linhas-alerta', 'line-opacity', v);
    };
    rafPulso = requestAnimationFrame(passo);
  }

  function aplicarCamadas(mudou) {
    const grupos = {
      radar: () => quadros.map((_, i) => `radar-${i}`),
      linhas: () => ['linhas-brilho', 'linhas-alerta', 'linhas-traco', 'estacoes', 'estacoes-rotulo'],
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
      ${s.nivel === 'sem' ? '<div class="pop-atual">Esta operadora não publica status aberto. <a href="https://www.diretodostrens.com.br/" target="_blank" rel="noopener">Direto dos Trens ↗</a></div>' : ''}`;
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
    ['linhas-traco', 'estacoes'].forEach(l => {
      map.on('mouseenter', l, () => { map.getCanvas().style.cursor = 'pointer'; });
      map.on('mouseleave', l, () => { map.getCanvas().style.cursor = ''; });
    });
    map.on('mousemove', e => {
      const { lat, lng } = e.lngLat;
      $('mapa-coord').textContent = `LAT ${lat.toFixed(4)} · LON ${lng.toFixed(4)}`;
    });

    // um clique: estação > linha > distrito
    map.on('click', e => {
      const caixa = [[e.point.x - 6, e.point.y - 6], [e.point.x + 6, e.point.y + 6]];
      const camadasClicaveis = ['estacoes', 'linhas-traco', 'distritos-fill'].filter(l => map.getLayer(l) && map.getLayoutProperty(l, 'visibility') !== 'none');
      const fs = map.queryRenderedFeatures(caixa, { layers: camadasClicaveis });
      const est = fs.find(f => f.layer.id === 'estacoes');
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
    $('mapa-fontes').innerHTML = item('RADAR', fontes.radar) + item('METRÔ', fontes.metro) + item('CPTM', fontes.cptm);
  }

  // ---------------------------------------------------------- ciclo de vida
  async function carregarGeo() {
    const [linhas, estacoes, distritos] = await Promise.all(
      ['linhas', 'estacoes', 'distritos'].map(n => fetch(`dados/${n}.geojson`).then(r => r.json())));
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
    new ResizeObserver(() => map.resize()).observe($('mapa'));
  }

  // chamado pelo refresh geral do painel (a cada 5 min)
  function atualizar() {
    if (!iniciado || !geo) return;
    atualizarRadar();
    atualizarStatus();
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
