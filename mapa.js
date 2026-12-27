// ============================================================
// MAPA AO VIVO — MapLibre + OpenFreeMap
// Camadas: radar de chuva (RainViewer, desenhado por mapa-chuva.js), linhas de
// metrô/trem com status (widget do Metrô e API da CPTM, via PROXY do index.html),
// falta de energia (Enel) e alagamentos (CGE), também via PROXY, aviões e helicópteros
// (adsb.fi e, de reserva, adsb.lol, via PROXY), notícias de SP do reader com lugar, distritos.
// Ônibus (SPTrans) em onibus.js; menu das camadas em vivo.js; dados que não são ao vivo em atlas.js.
// Traçados, distritos e lugares: dados/*, gerados por ferramentas/gerar-geo.py (zonas: gerar-zonas.py).
// Regiões da Enel e pontos de alagamento: ferramentas/gerar-ocorrencias.py.
// ============================================================
window.MapaSP = (() => {
  const ESTILOS = {
    escuro: 'https://tiles.openfreemap.org/styles/dark',
    claro:  'https://tiles.openfreemap.org/styles/positron',
  };
  const CENTRO = [-46.6333, -23.5505];
  const URL_METRO = 'https://www.metro.sp.gov.br/wp-content/themes/metrosp/direto-metro.php';
  const URL_CPTM  = 'https://api.cptm.sp.gov.br/AppCPTM/v1/Linhas/ObterStatus';
  // O site da Trivia Trens reúne a situação publicada por todas as operadoras. Daqui só usamos as
  // linhas concedidas: Metrô e CPTM continuam vindo da fonte própria.
  const URL_TRIVIA = 'https://www.triviatrens.com.br/helper/';
  const CONCEDIDAS = { 6: 'Linha Uni', 7: 'TIC Trens', 8: 'ViaMobilidade', 9: 'ViaMobilidade', 11: 'Trivia Trens', 12: 'Trivia Trens', 13: 'Trivia Trens' };
  const URL_ENEL = 'https://www.enel.com.br/pt-saopaulo/Informativos/mapa-falta-de-luz.html';
  const URL_CGE = 'https://www.cgesp.org/v3/alagamentos.jsp';
  const ENERGIA_MIN = 20;         // clientes sem luz para a região aparecer no mapa
  const ENERGIA_ICONE = 200;      // a partir daqui, o ícone do raio; abaixo, um pontinho
  const CRONICO_MIN = 4;          // dias com alagamento em dois anos para o ponto ser "recorrente"
  // ADS-B aberto num raio de 40 milhas náuticas (~75 km) do centro
  // (o adsb.lol passou a responder vazio ao proxy em dezembro de 2026: ficou de reserva)
  const FONTES_AVIOES = [
    { nome: 'adsb.fi',  url: 'https://opendata.adsb.fi/api/v2/lat/-23.55/lon/-46.63/dist/40', rota: 'https://globe.adsb.fi/?icao=' },
    { nome: 'adsb.lol', url: 'https://api.adsb.lol/v2/point/-23.55/-46.63/40', rota: 'https://globe.adsb.lol/?icao=' },
  ];
  const AVIOES_MS = 60000;        // entre uma leitura e outra, a posição é estimada
  // Tipos de helicóptero comuns em SP (para quando a categoria A7 não vem no sinal)
  const TIPOS_HELI = /^(R22|R44|R66|AS50|AS55|AS65|AS32|EC20|EC30|EC35|EC45|EC55|EC75|H125|H130|H135|H145|H155|H160|H175|A109|A119|A139|A169|AW09|B06|B206|B407|B412|B429|B505|S76|S92|MI8)$/;
  const URL_READER = 'https://denispacheco-prog.github.io/reader/reader.json';
  const NOTICIAS_HORAS = 72;
  const CHUVA_FORTE = 40;         // dBZ da faixa "forte" do radar: abaixo disso não há aviso de risco
  const TROCA_ZONAS = 11.3;       // zoom em que os nomes das zonas dão lugar aos dos distritos
  const OCORRENCIAS_HORAS = 24;   // incêndio, desabamento etc. na aba Atenção
  const NOTICIAS_OCULTA_MS = 900000; // com a camada desligada, o reader (600 KB) só serve às ocorrências
  // no celular o painel é outro (mapa.css): abas embaixo e só as camadas de mobilidade ligadas de início
  const celular = window.matchMedia('(max-width: 680px)');
  const CHAVE_CAMADAS = celular.matches ? 'monitor-sp-mapa-camadas-celular' : 'monitor-sp-mapa-camadas';
  const CHAVE_PAINEL  = 'monitor-sp-mapa-painel', CHAVE_ABA = 'monitor-sp-mapa-aba';

  const ST = {
    normal:    { icone: '✓', rotulo: 'Operação normal' },
    atencao:   { icone: '▲', rotulo: 'Atenção' },
    grave:     { icone: '✕', rotulo: 'Paralisada' },
    encerrada: { icone: '☾', rotulo: 'Operação encerrada' },
    sem:       { icone: '–', rotulo: 'Sem dados ao vivo' },
  };

  let map = null;
  let geo = null;                 // { linhas, estacoes, distritos, rotulos, zonas }
  let status = {};                // linha -> { nivel, texto, descricao, operador, atualizado }
  let fontes = { radar: null, metro: null, cptm: null, concessoes: null, energia: null, alagamentos: null, avioes: null, noticias: null };
  let posRadar = 0, tocando = true, esperaRadar = 0, quadroNaTela = -1; // posRadar tem fração: anda entre os quadros
  let hoverDistrito = null, linhaFocada = null, popup = null, rafAnim = null;
  let avioes = new Map();         // hex -> aeronave (com rastro e hora da posição)
  let timerAvioes = null, fonteAvioes = FONTES_AVIOES[0];
  let lugares = null, rxLugares = null;
  let energia = { total: 0, hora: '', regioes: [] };  // regiões da Enel com clientes sem luz
  let alagamentos = [];           // pontos do CGE de hoje
  let regioesEnel = {}, pontosCGE = { ate: '', pontos: {}, cronicos: [] };
  let riscoAlto = [];             // áreas de risco alto e muito alto: { distrito, tipo, grau, pontos }
  let abaAtiva = 'linhas';
  let noticiasPorLugar = new Map(), noticiasPorLinha = new Map(), ocorrencias = [], lidoReader = 0;
  let camadas = { radar: true, linhas: true, energia: true, alagamentos: true, onibus: true, transito: true, avioes: true, noticias: true, distritos: true };
  if (celular.matches) Object.assign(camadas, { avioes: false, noticias: false, distritos: false });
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
    if (/normal|transitoria/.test(t)) return 'normal'; // "operação transitória" é a rotina da Linha 17 (o Fox faz igual)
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

  async function carregarStatusConcessoes() {
    // duas consultas: as linhas da própria Trivia (11 a 13) e as das outras operadoras
    const r = await Promise.allSettled(['owner-line-statuses', 'line-statuses'].map(async u => JSON.parse(await viaProxy(`${URL_TRIVIA}${u}?t=${janela5min()}`))));
    const vistas = new Set();
    for (const { value } of r) for (const g of [value?.data ?? []].flat()) for (const l of g.listItem || []) {
      if (!CONCEDIDAS[l.code] || !l.status) continue;
      const d = new Date(g.dateUpdate), descricao = (l.description || '').trim();
      vistas.add(l.code);
      status[l.code] = {
        nivel: classificar(l.status),
        texto: l.status.replace(/([a-zà-ú])([A-Z])/g, '$1 $2'), // vem "MaioresIntervalos"
        descricao: descricao.toLowerCase() === l.status.toLowerCase() ? '' : descricao,
        operador: CONCEDIDAS[l.code], lido: Date.now(),
        atualizado: isNaN(d) ? '' : `${d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} ${hhmm(d)}`,
      };
    }
    // sem resposta há mais de 30 min, a linha volta para "sem dados" em vez de mostrar coisa velha
    for (const n in CONCEDIDAS) if (!vistas.has(n) && Date.now() - (status[n]?.lido || 0) > 1800000) delete status[n];
    if (!vistas.size) throw new Error('sem status das concessionárias');
    fontes.concessoes = new Date();
  }

  // cada fonte aparece assim que chega: uma lenta não segura as outras
  async function atualizarStatus() {
    await Promise.all([['metro', carregarStatusMetro], ['cptm', carregarStatusCPTM], ['concessoes', carregarStatusConcessoes]].map(async ([fonte, carregar]) => {
      try { await carregar(); } catch (e) { fontes[fonte] = fontes[fonte] || false; }
      renderizarPainelLinhas();
      renderizarAtencao();
      aplicarStatusNoMapa();
      renderizarFontes();
    }));
  }

  // Linha 6: em operação assistida, fica fechada a maior parte do tempo. Quando o status diz só
  // "encerrada", ou não vem, mostramos o horário divulgado pela Linha Uni.
  const LINHA6 = { volta: '2027-01-04', de: 10, ate: 15 };
  function programacaoLinha6(agora = new Date()) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short' })
      .formatToParts(agora).map(x => [x.type, x.value]));
    const pausa = `${p.year}-${p.month}-${p.day}` < LINHA6.volta;
    const aberta = !pausa && !/Sat|Sun/.test(p.weekday) && +p.hour >= LINHA6.de && +p.hour < LINHA6.ate;
    const horario = 'seg. a sex., 10h às 15h, grátis';
    return { nivel: aberta ? 'sem' : 'encerrada', programada: true, operador: 'Linha Uni', atualizado: '',
      texto: pausa ? 'Fechada até 3/1' : 'Operação assistida', descricao: pausa ? `obras e testes; volta em 4/1 (${horario})` : horario };
  }
  function statusLinha6() {
    const s = status[6];
    if (s && s.nivel !== 'encerrada') return s;
    return { ...programacaoLinha6(), ...(s ? { nivel: 'encerrada', atualizado: s.atualizado } : {}) };
  }
  const statusDe = num => (num === '6' ? statusLinha6() : status[num]) || { nivel: 'sem', texto: ST.sem.rotulo, descricao: '', operador: '', atualizado: '' };

  // ---------------------------------------------------------- painel de linhas
  function renderizarPainelLinhas() {
    if (!geo) return;
    const cont = { normal: 0, alerta: 0, grave: 0, neutro: 0 };
    const itens = geo.linhas.features.map(f => {
      const { linha, nome, cor } = f.properties;
      const s = statusDe(linha);
      if (s.nivel === 'normal') cont.normal++;
      else if (s.nivel === 'atencao') cont.alerta++;
      else if (s.nivel === 'grave') cont.grave++;
      else cont.neutro++;
      const alerta = s.nivel === 'atencao' || s.nivel === 'grave';
      const html = `<button class="linha-item${alerta ? ' alerta' : ''}${linhaFocada === linha ? ' focada' : ''}" data-linha="${linha}" title="${esc(s.descricao || s.texto)}">
        ${chip(linha, cor)}
        <span class="linha-txt"><span class="linha-nome">${esc(nome)}</span><span class="linha-sit">${esc(s.texto)}${s.descricao ? ' · ' + esc(s.descricao) : ''}</span></span>
        <span class="linha-dir">${(noticiasPorLinha.get(linha) || []).length ? `<span class="linha-news" title="${noticiasPorLinha.get(linha).length} notícia(s) recente(s) — clique para ver">${noticiasPorLinha.get(linha).length}</span>` : ''}<span class="st-icone st-${s.nivel}" aria-label="${ST[s.nivel].rotulo}">${ST[s.nivel].icone}</span></span>
      </button>${celular.matches && linhaFocada === linha ? `<div class="linha-detalhe">${htmlDetalheLinha(linha)}</div>` : ''}`;
      return { nivel: s.nivel, html };
    });
    // as linhas com problema vêm primeiro e as outras ficam compactas, em duas colunas
    const juntar = nivel => itens.filter(i => i.nivel === nivel).map(i => i.html).join('');
    const grupo = (rotulo, nivel) => {
      const html = juntar(nivel);
      return html && `<div class="atencao-grupo">${rotulo}</div><div class="linhas-compactas">${html}</div>`;
    };
    $('mapa-linhas-lista').innerHTML = juntar('grave') + juntar('atencao') + grupo('Operação normal', 'normal') + grupo('Operação encerrada', 'encerrada') + grupo('Sem dados ao vivo', 'sem');
    const partes = [];
    if (cont.grave) partes.push(`<span class="r-grave">✕ ${cont.grave}</span>`);
    if (cont.alerta) partes.push(`<span class="r-alerta">▲ ${cont.alerta}</span>`);
    partes.push(`<span class="r-ok" title="Operação normal">✓ ${cont.normal}</span>`);
    if (cont.neutro) partes.push(`<span class="r-sem" title="Encerradas ou sem dados ao vivo">– ${cont.neutro}</span>`);
    $('mapa-resumo').innerHTML = partes.join('');
  }

  // ---------------------------------------------------------- radar
  const chuvaSP = window.ChuvaSP;
  const haChuva = () => chuvaSP.quadros.some(q => q.chove);

  async function atualizarRadar() {
    try {
      const estavaNoFim = quadroNaTela < 0 || posRadar >= chuvaSP.quadros.length - 1;
      const mudou = await chuvaSP.carregar();
      const ultimo = chuvaSP.quadros.length - 1;
      fontes.radar = chuvaSP.quadros[ultimo].tempo;
      $('radar-slider').max = ultimo;
      if (mudou) { quadroNaTela = -1; mostrarQuadro(estavaNoFim ? ultimo : Math.min(posRadar, ultimo)); esperaRadar = 0; }
    } catch (e) {
      fontes.radar = fontes.radar || false;
    }
    descreverChuva();
    renderizarAtencao();
    renderizarFontes();
  }

  function montarCamadaRadar() {
    if (!map || !geo || map.getLayer('radar-chuva')) return;
    try {
      map.addLayer(chuvaSP.camada({ id: 'radar-chuva', posicao: () => posRadar, escuro }), map.getLayer('distritos-linha') ? 'distritos-linha' : undefined);
      map.setLayoutProperty('radar-chuva', 'visibility', camadas.radar ? 'visible' : 'none');
    } catch (e) { console.warn('radar indisponível neste navegador:', e.message); }
    $('radar-legenda').innerHTML = chuvaSP.FAIXAS.map(f => {
      const [r, g, b] = f[escuro() ? 2 : 3];
      return `<span><i style="background:rgb(${r},${g},${b})"></i>${f[1]}</span>`;
    }).join('');
  }

  function mostrarQuadro(pos) {
    const qs = chuvaSP.quadros;
    if (!qs.length) return;
    posRadar = pos;
    $('radar-slider').value = pos;
    map?.triggerRepaint();
    const i = Math.round(pos);
    if (i === quadroNaTela) return;
    quadroNaTela = i;
    const min = Math.round((Date.now() - qs[i].tempo) / 60000);
    $('radar-hora').innerHTML = `${hhmm(qs[i].tempo)}<small>${chuvaSP.teste ? 'TESTE' : i === qs.length - 1 ? 'mais recente' : `há ${min} min`}</small>`;
  }

  function tocarRadar(sim) {
    tocando = sim;
    $('radar-play').textContent = sim ? '❚❚' : '▶';
    $('radar-play').title = sim ? 'Pausar animação' : 'Animar últimas 2 horas';
    if (sim) esperaRadar = 5000; // recomeça já
  }

  // chamado a cada quadro da animação; dt em ms
  function andarRadar(dt) {
    if (!camadas.radar || !haChuva()) return;
    const ultimo = chuvaSP.quadros.length - 1;
    if (!tocando) return map.triggerRepaint();           // parado no tempo, mas as gotas continuam
    if (posRadar >= ultimo) {
      esperaRadar += dt;                                 // demora mais no quadro mais recente
      if (esperaRadar > 5000) { esperaRadar = 0; return mostrarQuadro(0); }
      return map.triggerRepaint();
    }
    mostrarQuadro(Math.min(ultimo, posRadar + dt / 650));
  }

  // uma frase com o que o radar diz sobre a cidade agora
  function descreverChuva() {
    const el = $('radar-frase');
    if (!geo) return;
    if (!chuvaSP.quadros.length) { el.textContent = 'Radar indisponível agora'; return; }
    geo.distritos.features.forEach(f => {
      f.celulas ??= chuvaSP.celulasDe(f.geometry.coordinates, dentroDoAnel);
      f.dbz = chuvaSP.dbzEm(f.celulas);
    });
    const hora = `${hhmm(chuvaSP.quadros[chuvaSP.quadros.length - 1].tempo)} · `; // a frase é do quadro mais recente, não do que está tocando
    const molhados = geo.distritos.features.filter(f => f.dbz >= chuvaSP.CHOVE).sort((a, b) => b.dbz - a.dbz);
    if (molhados.length) {
      const pior = molhados[0].properties.nome, forca = chuvaSP.faixaDe(molhados[0].dbz)[1];
      el.innerHTML = molhados.length === 1
        ? `${hora}<strong>Chovendo em ${esc(pior)}</strong> (${forca})`
        : `${hora}<strong>Chovendo em ${molhados.length} distritos</strong> · mais forte em ${esc(pior)} (${forca})`;
      return;
    }
    const perto = chuvaSP.maisProxima(CENTRO[0], CENTRO[1]);
    el.innerHTML = perto
      ? `${hora}<strong>Sem chuva na cidade</strong> · a mais próxima está a ${Math.round(perto.km)} km do centro, a ${perto.rumo}`
      : `${hora}<strong>Sem chuva</strong> num raio de 100 km do centro`;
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
    opacidades = {};
    const rotulos = primeiraCamadaDeRotulo();
    const muted = css('--text-muted'), texto = css('--text-main'), fundo = css('--bg-card'), accent = css('--accent');

    // Zonas e distritos se revezam para não somar informação: de longe, o nome e o limite das
    // zonas, com os distritos quase apagados; de perto, os distritos.
    map.addSource('distritos', { type: 'geojson', data: geo.distritos, promoteId: 'nome' });
    map.addSource('distritos-rotulos', { type: 'geojson', data: geo.rotulos });
    const vis = camadas.distritos ? 'visible' : 'none';
    map.addLayer({ id: 'distritos-fill', type: 'fill', source: 'distritos', layout: { visibility: vis },
      paint: { 'fill-color': accent, 'fill-opacity': ['case', ['boolean', ['feature-state', 'hover'], false], 0.10, 0] } }, rotulos);
    map.addLayer({ id: 'distritos-linha', type: 'line', source: 'distritos', layout: { visibility: vis, 'line-join': 'round' },
      paint: { 'line-color': muted, 'line-opacity': ['interpolate', ['linear'], ['zoom'], 10.3, 0.15, TROCA_ZONAS, escuro() ? 0.35 : 0.45], 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 0.5, 13, 1.2], 'line-dasharray': [3, 2] } }, rotulos);
    map.addSource('zonas', { type: 'geojson', data: geo.zonas.limites });
    map.addSource('zonas-nomes', { type: 'geojson', data: geo.zonas.nomes });
    // faixa larga e clara com um fio no meio, numa cor só delas: em cinza, o limite se confunde com as ruas
    const corZona = css('--sec-ameixa'), noLimite = ['==', ['get', 'tipo'], 'zona'];
    const zona = (id, paint) => map.addLayer({ id, type: 'line', source: 'zonas', layout: { visibility: vis, 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': corZona, ...paint } }, rotulos);
    zona('zonas-faixa', { 'line-opacity': ['case', noLimite, 0.2, 0.1], 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 3, 13, 9] });
    zona('zonas-linha', { 'line-opacity': ['case', noLimite, 0.75, 0.4], 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 0.8, 13, 1.6] });
    map.addLayer({ id: 'distritos-rotulo', type: 'symbol', source: 'distritos-rotulos', minzoom: TROCA_ZONAS, layout: {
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

    // Nome das zonas: por cima das linhas, senão o do Centro some, e por baixo de estações, avisos e
    // notícias. De muito longe não cabe: fica só o limite.
    map.addLayer({ id: 'zonas-nome', type: 'symbol', source: 'zonas-nomes', minzoom: 9.6, maxzoom: TROCA_ZONAS, layout: {
        visibility: vis, 'text-field': ['upcase', ['get', 'nome']], 'text-font': ['Noto Sans Bold'], 'text-allow-overlap': true,
        'text-size': ['interpolate', ['linear'], ['zoom'], 9.6, 10, 11, 14], 'text-letter-spacing': 0.16, 'text-max-width': 12 },
      paint: { 'text-color': corZona, 'text-halo-color': fundo, 'text-halo-width': 1.8,
        'text-opacity': ['interpolate', ['linear'], ['zoom'], TROCA_ZONAS - 0.3, 1, TROCA_ZONAS, 0] } });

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

    adicionarIcones();

    // energia: o disco cresce com o número de clientes sem luz (área proporcional)
    const visE = camadas.energia ? 'visible' : 'none', ambar = '#ffc233', apagado = '#1f2530', pouca = ['<', ['get', 'n'], ENERGIA_ICONE];
    map.addSource('energia', { type: 'geojson', data: geojsonEnergia() });
    map.addLayer({ id: 'energia', type: 'circle', source: 'energia', layout: { visibility: visE, 'circle-sort-key': ['-', ['get', 'n']] },
      // abaixo de ENERGIA_ICONE é só um pontinho; acima, o disco com o raio
      paint: { 'circle-radius': ['case', pouca, 3, ['interpolate', ['linear'], ['sqrt', ['get', 'n']], 14, 8, 70, 15, 220, 30]],
        'circle-color': ['case', pouca, '#e0a100', apagado], 'circle-opacity': 0.9, 'circle-translate': [0, -16],
        'circle-stroke-color': ['case', pouca, fundo, ambar], 'circle-stroke-width': ['case', pouca, 1, ['get', 'longa'], 2.5, 1.2], 'circle-stroke-opacity': 1 } });
    map.addLayer({ id: 'energia-icone', type: 'symbol', source: 'energia', filter: ['!', pouca], layout: {
        visibility: visE, 'icon-image': 'icone-raio', 'icon-size': ['interpolate', ['linear'], ['sqrt', ['get', 'n']], 14, 0.38, 70, 0.75, 220, 1.5],
        'icon-allow-overlap': true, 'icon-ignore-placement': true },
      paint: { 'icon-color': ambar, 'icon-translate': [0, -16] } });
    map.addLayer({ id: 'energia-rotulo', type: 'symbol', source: 'energia', filter: ['>=', ['get', 'n'], 1000], layout: {
        visibility: visE, 'text-field': ['concat', ['get', 'curto'], ' sem luz'], 'text-font': ['Noto Sans Regular'], 'text-size': 10.5,
        'text-anchor': 'left', 'text-offset': ['interpolate', ['linear'], ['get', 'n'], 1000, ['literal', [1.2, -1.5]], 5000, ['literal', [1.8, -1.5]], 48000, ['literal', [3.2, -1.5]]], 'text-optional': true },
      paint: { 'text-color': texto, 'text-halo-color': fundo, 'text-halo-width': 1.5 } });

    // alagamentos: pontos que costumam alagar (discretos, de perto) e os de hoje
    const visAl = camadas.alagamentos ? 'visible' : 'none';
    map.addSource('alagamentos-cronicos', { type: 'geojson', data: geojsonCronicos() });
    map.addLayer({ id: 'alagamentos-cronicos', type: 'circle', source: 'alagamentos-cronicos', minzoom: 11, layout: { visibility: visAl },
      paint: { 'circle-radius': ['interpolate', ['linear'], ['get', 'vezes'], CRONICO_MIN, 3, 20, 7], 'circle-color': css('--chuva'), 'circle-opacity': 0.25,
        'circle-stroke-color': css('--chuva'), 'circle-stroke-width': 1.2, 'circle-stroke-opacity': 0.9 } });
    map.addSource('alagamentos', { type: 'geojson', data: geojsonAlagamentos() });
    map.addLayer({ id: 'alagamentos-pulso', type: 'circle', source: 'alagamentos', filter: ['get', 'ativo'], layout: { visibility: visAl },
      paint: { 'circle-radius': 11, 'circle-color': 'transparent', 'circle-stroke-color': ['get', 'cor'], 'circle-stroke-width': 2, 'circle-stroke-opacity': 0 } });
    map.addLayer({ id: 'alagamentos', type: 'circle', source: 'alagamentos', layout: { visibility: visAl, 'circle-sort-key': ['case', ['get', 'ativo'], 1, 0] },
      paint: { 'circle-radius': ['case', ['get', 'ativo'], 11, 8], 'circle-color': ['get', 'cor'], 'circle-opacity': ['case', ['get', 'ativo'], 1, 0.75], 'circle-stroke-color': fundo, 'circle-stroke-width': 2 } });
    map.addLayer({ id: 'alagamentos-icone', type: 'symbol', source: 'alagamentos', layout: {
        visibility: visAl, 'icon-image': 'icone-ondas', 'icon-size': ['case', ['get', 'ativo'], 0.5, 0.36], 'icon-allow-overlap': true, 'icon-ignore-placement': true },
      paint: { 'icon-color': escuro() ? '#151b23' : '#ffffff' } });

    // notícias com lugar
    const visN = camadas.noticias ? 'visible' : 'none', corNoticia = css('--noticia');
    map.addSource('noticias', { type: 'geojson', data: geojsonNoticias() });
    map.addLayer({ id: 'noticias-pulso', type: 'circle', source: 'noticias', filter: ['<', ['get', 'idadeMin'], 180], layout: { visibility: visN },
      paint: { 'circle-radius': 9, 'circle-color': 'transparent', 'circle-stroke-color': corNoticia, 'circle-stroke-width': 1.5, 'circle-stroke-opacity': 0 } });
    // um quadradinho neutro: a forma separa a notícia dos círculos do mapa, e a cor, da chuva
    map.addLayer({ id: 'noticias', type: 'symbol', source: 'noticias', layout: { visibility: visN,
        'icon-image': ['case', ['>', ['get', 'n'], 1], 'icone-noticias', 'icone-noticia'], 'icon-size': ['/', ['get', 'raio'], 12],
        'icon-allow-overlap': true, 'icon-ignore-placement': true },
      paint: { 'icon-color': corNoticia, 'icon-opacity': ['interpolate', ['linear'], ['get', 'idadeMin'], 0, 1, NOTICIAS_HORAS * 60, 0.45] } });
    map.addLayer({ id: 'noticias-num', type: 'symbol', source: 'noticias', filter: ['>', ['get', 'n'], 1], layout: {
        visibility: visN, 'text-field': ['to-string', ['get', 'n']], 'text-font': ['Noto Sans Regular'], 'text-size': 10,
        'text-allow-overlap': true, 'text-ignore-placement': true },
      paint: { 'text-color': fundo } });

    OnibusSP.montar();
    TransitoSP.montar();
    AtlasSP.montar();

    // aviões e helicópteros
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

    montarCamadaRadar();
    aplicarStatusNoMapa();
    if (linhaFocada) map.setFeatureState({ source: 'linhas', id: linhaFocada }, { foco: true });
  }

  // Com um tema do Atlas ligado, o tempo real fica mais leve para o tema aparecer. Chuva,
  // alagamentos e avisos de linha continuam fortes.
  const ACALMAVEIS = [['linhas-brilho', 'line-opacity'], ['linhas-traco', 'line-opacity'], ['linhas-fluxo', 'line-opacity'], ['transito', 'line-opacity'],
    ['energia', 'circle-opacity'], ['energia', 'circle-stroke-opacity'], ['energia-icone', 'icon-opacity'], ['noticias', 'icon-opacity'], ['avioes', 'icon-opacity']];
  let opacidades = {};            // valores originais, para multiplicar sempre a partir deles
  function acalmar() {
    if (!map) return;
    // as bacias também escrevem nomes grandes de longe: os das zonas saem para não disputar
    if (map.getLayer('zonas-nome')) map.setFilter('zonas-nome', AtlasSP.tema === 'bacias' ? ['==', ['get', 'nome'], ''] : null);
    ACALMAVEIS.forEach(([id, prop]) => {
      if (!map.getLayer(id)) return;
      const v = (opacidades[id + prop] ??= map.getPaintProperty(id, prop) ?? 1);
      map.setPaintProperty(id, prop, AtlasSP.tema ? ['*', 0.6, v] : v);
    });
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
    desenhar('icone-raio', g => {
      g.beginPath(); [[38,4],[14,36],[29,36],[25,60],[50,26],[34,26]].forEach(([x, y], i) => i ? g.lineTo(x, y) : g.moveTo(x, y)); g.closePath(); g.fill();
    });
    desenhar('icone-noticias', g => { g.beginPath(); g.roundRect(8, 8, 48, 48, 12); g.fill(); });
    desenhar('icone-noticia', g => {
      g.beginPath(); g.roundRect(8, 8, 48, 48, 12); g.fill();
      g.globalCompositeOperation = 'destination-out';
      g.fillRect(18, 19, 28, 5); g.fillRect(18, 30, 28, 5); g.fillRect(18, 41, 17, 5);
      g.globalCompositeOperation = 'source-over';
    });
    desenhar('icone-onibus', g => {
      g.beginPath(); g.roundRect(12, 8, 40, 42, 7); g.fill();
      g.fillRect(16, 48, 8, 9); g.fillRect(40, 48, 8, 9);
      g.globalCompositeOperation = 'destination-out';
      g.fillRect(17, 16, 30, 16);
      g.beginPath(); g.arc(20, 41, 3.2, 0, 7); g.arc(44, 41, 3.2, 0, 7); g.fill();
      g.globalCompositeOperation = 'source-over';
    });
    desenhar('icone-ondas', g => {
      g.lineWidth = 7; g.lineCap = 'round';
      [18, 33, 48].forEach(y => { g.beginPath(); g.moveTo(8, y); g.bezierCurveTo(18, y - 12, 24, y - 12, 32, y); g.bezierCurveTo(40, y + 12, 46, y + 12, 56, y); g.stroke(); });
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
    delete opacidades['linhas-tracoline-opacity'];
    delete opacidades['linhas-brilholine-opacity'];
    acalmar();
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
  let haAlertas = false, ultimoQuadroAnim = 0, ultimoRadar = 0;
  function animar(t) {
    rafAnim = requestAnimationFrame(animar);
    if (document.hidden || !map) return;
    if (t - ultimoRadar >= 33) { andarRadar(Math.min(t - ultimoRadar, 200)); ultimoRadar = t; }
    if (t - ultimoQuadroAnim < 80) return;
    ultimoQuadroAnim = t;
    if (haAlertas && map.getLayer('linhas-alerta'))
      map.setPaintProperty('linhas-alerta', 'line-opacity', 0.25 + 0.55 * (0.5 + 0.5 * Math.sin(t / 380)));
    if (camadas.noticias && map.getLayer('noticias-pulso')) {
      const f = (t % 2400) / 2400;
      // raio fixo, sem ['get', ...]: com um valor por notícia, o MapLibre refaz todas elas a cada passo, e o clique falha
      map.setPaintProperty('noticias-pulso', 'circle-radius', 9 + f * 16);
      map.setPaintProperty('noticias-pulso', 'circle-stroke-opacity', 0.7 * (1 - f));
    }
    if (camadas.alagamentos && alagamentos.some(a => a.ativo) && map.getLayer('alagamentos-pulso')) {
      const f = (t % 1800) / 1800;
      map.setPaintProperty('alagamentos-pulso', 'circle-radius', 11 + f * 14);
      map.setPaintProperty('alagamentos-pulso', 'circle-stroke-opacity', 0.8 * (1 - f));
    }
    if (camadas.onibus) OnibusSP.animar(Date.now());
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
      radar: () => ['radar-chuva'],
      onibus: () => OnibusSP.CAMADAS,
      transito: () => TransitoSP.CAMADAS,
      energia: () => ['energia', 'energia-icone', 'energia-rotulo'],
      alagamentos: () => ['alagamentos-cronicos', 'alagamentos-pulso', 'alagamentos', 'alagamentos-icone'],
      avioes: () => ['avioes', 'avioes-rastro', 'helis-rastro'],
      noticias: () => ['noticias', 'noticias-pulso', 'noticias-num'],
      linhas: () => ['linhas-brilho', 'linhas-alerta', 'linhas-traco', 'linhas-fluxo', 'linhas-fluxo-lento', 'estacoes', 'estacoes-rotulo', 'linhas-aviso', 'linhas-aviso-pulso', 'linhas-aviso-num'],
      distritos: () => ['distritos-fill', 'distritos-linha', 'distritos-rotulo', 'zonas-faixa', 'zonas-linha', 'zonas-nome'],
    };
    Object.entries(grupos).forEach(([k, ids]) => ids().forEach(id => {
      if (map?.getLayer(id)) map.setLayoutProperty(id, 'visibility', camadas[k] ? 'visible' : 'none');
    }));
    document.querySelectorAll('.camada-btn').forEach(b => b.classList.toggle('ativo', !!camadas[b.dataset.camada]));
    $('mapa-radar').classList.toggle('oculto', !camadas.radar);
    if (mudou === 'avioes' && camadas.avioes) atualizarAvioes();
    if (mudou === 'noticias' && camadas.noticias) atualizarNoticias();
    if (mudou === 'onibus' && camadas.onibus) OnibusSP.atualizar(true);
    if (mudou === 'transito' && camadas.transito) TransitoSP.atualizar(true);
    if (mudou === 'energia' && camadas.energia) atualizarEnergia();
    if (mudou === 'alagamentos' && camadas.alagamentos) atualizarAlagamentos();
    if (mudou) { renderizarAtencao(); renderizarFontes(); }
    try { localStorage.setItem(CHAVE_CAMADAS, JSON.stringify(camadas)); } catch (e) {}
  }

  // ---------------------------------------------------------- interação
  function focarLinha(num, abrirPopup = true) {
    const f = geo.linhas.features.find(x => x.properties.linha === num);
    if (!f) return;
    if (linhaFocada && map.getSource('linhas')) map.setFeatureState({ source: 'linhas', id: linhaFocada }, { foco: false });
    // no celular o balão não cabe no mapa: a linha se abre na própria lista, e um novo toque fecha
    if (celular.matches) {
      popup?.remove();
      if (linhaFocada === num && abaAtiva === 'linhas') { linhaFocada = null; return renderizarPainelLinhas(); }
      abrirAba('linhas');
      map.resize();
      abrirPopup = false;
    }
    linhaFocada = num;
    map.setFeatureState({ source: 'linhas', id: num }, { foco: true });
    const b = new maplibregl.LngLatBounds();
    f.geometry.coordinates.flat().forEach(c => b.extend(c));
    map.fitBounds(b, { padding: celular.matches ? 30 : { top: 60, bottom: 90, left: 330, right: 40 }, maxZoom: 13.5, duration: 900 });
    renderizarPainelLinhas();
    if (celular.matches) $('mapa-linhas-lista').querySelector('.linha-detalhe')?.scrollIntoView({ block: 'nearest' });
    if (abrirPopup) {
      const meio = f.geometry.coordinates[Math.floor(f.geometry.coordinates.length / 2)];
      abrirPopupLinha(num, meio[Math.floor(meio.length / 2)]);
    }
  }

  function htmlStatusLinha(num) {
    const f = geo.linhas.features.find(x => x.properties.linha === num);
    return `<div class="pop-sub">${esc(statusDe(num).operador || 'Linha')}</div>
      <div class="pop-titulo">${chip(num, f.properties.cor)} ${esc(f.properties.nome)}</div>
      ${htmlDetalheLinha(num)}`;
  }
  function htmlDetalheLinha(num) {
    const s = statusDe(num);
    return `<div class="pop-corpo"><span class="st-${s.nivel}">${ST[s.nivel].icone}</span> <strong>${esc(s.texto)}</strong>${s.descricao ? `<br>${esc(s.descricao)}` : ''}</div>
      ${s.atualizado ? `<div class="pop-atual">Atualizado ${esc(s.atualizado)}</div>` : ''}
      ${s.programada ? '<div class="pop-atual">Horário divulgado pela Linha Uni. Pode não abrir em feriados.</div>' : s.nivel === 'sem' && [fontes.metro, fontes.cptm, fontes.concessoes].includes(null) ? '<div class="pop-atual">Lendo o status…</div>' : s.nivel === 'sem' ? '<div class="pop-atual">Não foi possível ler o status agora. <a href="https://www.diretodostrens.com.br/" target="_blank" rel="noopener">Direto dos Trens ↗</a></div>' : ''}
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
    const distrito = distritoDe(ponto), chuva = chuvaSP.maisProxima(...ponto);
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
      <div class="pop-linhas">${estacoes}</div>
      ${chuvaSP.quadros.length ? `<div class="pop-sub" style="margin-top:10px">Chuva no radar</div><div class="pop-corpo" style="margin-top:2px">${!chuva ? 'Nada num raio de 100 km' : chuva.km < 1 ? '<strong>Em cima de você</strong>' : `<strong>A ${Math.round(chuva.km)} km</strong>, a ${chuva.rumo}`}</div>` : ''}`);
  }

  function abrirPopup(lngLat, html) {
    popup?.remove();
    popup = new maplibregl.Popup({ offset: 10, maxWidth: '300px' }).setLngLat(lngLat).setHTML(html).addTo(map);
    return popup;
  }
  const abrirPopupLinha = (num, lngLat) => abrirPopup(lngLat, htmlStatusLinha(num));

  async function abrirPopupDistrito(nome, lngLat) {
    const f = geo.distritos.features.find(x => x.properties.nome === nome);
    const [lon, lat] = JSON.parse(f.properties.centro);
    const ene = energia.regioes.find(r => r.distrito === nome), alag = alagamentos.filter(a => a.distrito === nome && a.ativo);
    const chuva = f.dbz >= chuvaSP.CHOVE ? chuvaSP.faixaDe(f.dbz)[1] : 'sem chuva';
    const topo = `<div class="pop-sub">Distrito · ${geo.zonas.distritos[nome]}</div><div class="pop-titulo">${esc(nome)}</div>`;
    const cidade = `<dl class="pop-tempo">
        <dt>Radar</dt><dd>${chuvaSP.quadros.length ? chuva : '—'}</dd>
        <dt>Sem luz</dt><dd>${fontes.energia ? (ene ? `${ene.n.toLocaleString('pt-BR')} cliente${ene.n > 1 ? 's' : ''}` : 'nenhum registro') : '—'}</dd>
        <dt>Alagamentos</dt><dd>${fontes.alagamentos ? (alag.length ? `${alag.length} ativo${alag.length > 1 ? 's' : ''}` : 'nenhum ativo') : '—'}</dd>
      </dl>`;
    const p = abrirPopup(lngLat, `${topo}<div class="pop-atual">Buscando o tempo agora…</div>${cidade}`);
    try {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,weather_code&timezone=America%2FSao_Paulo`;
      const c = (await (await fetch(url)).json()).current;
      if (!p.isOpen()) return;
      const desc = typeof codeToDesc === 'function' ? codeToDesc(c.weather_code) : '';
      const emoji = typeof codeToEmoji === 'function' ? codeToEmoji(c.weather_code) : '';
      p.setHTML(`${topo}
        <div class="pop-corpo"><span class="pop-temp">${emoji} ${Math.round(c.temperature_2m)}°</span> ${esc(desc)}</div>
        <div class="pop-atual" style="margin-top:2px">Sensação ${Math.round(c.apparent_temperature)}° · umidade ${c.relative_humidity_2m}% · vento ${Math.round(c.wind_speed_10m)} km/h</div>
        ${cidade}<div class="pop-atual">Open-Meteo · RainViewer · Enel · CGE · ${hhmm(new Date())}</div>`);
    } catch (e) {
      if (p.isOpen()) p.setHTML(`${topo}<div class="pop-atual">Tempo indisponível agora.</div>${cidade}`);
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
    ['linhas-traco', 'transito', 'estacoes', 'avioes', 'noticias', 'linhas-aviso', 'energia', 'alagamentos', 'alagamentos-cronicos', 'onibus', 'onibus-pontos', 'onibus-escolha-pontos'].forEach(l => {
      map.on('mouseenter', l, () => { map.getCanvas().style.cursor = 'pointer'; });
      map.on('mouseleave', l, () => { map.getCanvas().style.cursor = ''; });
    });

    // um clique: ônibus e seus pontos > avião > alagamento > aviso de linha > notícia > energia > estação > linha > trânsito > ponto recorrente > tema do atlas > distrito
    map.on('click', e => {
      if (OnibusSP.clique(e)) return;
      const caixa = [[e.point.x - 8, e.point.y - 8], [e.point.x + 8, e.point.y + 8]];
      const camadasClicaveis = ['avioes', 'alagamentos', 'linhas-aviso', 'noticias', 'energia', 'estacoes', 'linhas-traco', 'alagamentos-cronicos', 'distritos-fill'].filter(l => map.getLayer(l) && map.getLayoutProperty(l, 'visibility') !== 'none');
      const fs = map.queryRenderedFeatures(caixa, { layers: camadasClicaveis });
      const avi = fs.find(f => f.layer.id === 'avioes');
      const noti = fs.find(f => f.layer.id === 'noticias');
      const est = fs.find(f => f.layer.id === 'estacoes');
      if (avi) return abrirPopupAviao(avi.properties.hex);
      const alag = fs.find(f => f.layer.id === 'alagamentos');
      if (alag) return abrirPopupAlagamento(alagamentos[alag.properties.i]);
      const aviso = fs.find(f => f.layer.id === 'linhas-aviso');
      if (aviso) return abrirPopupLinha(aviso.properties.linha, aviso.geometry.coordinates);
      if (noti) return abrirPopupNoticias(noti.properties.lugar);
      const ene = fs.find(f => f.layer.id === 'energia');
      if (ene) return abrirPopupEnergia(energia.regioes.find(r => r.id === ene.properties.id));
      const cron = fs.find(f => f.layer.id === 'alagamentos-cronicos');
      const lin = fs.find(f => f.layer.id === 'linhas-traco');
      const dis = fs.find(f => f.layer.id === 'distritos-fill');
      if (est) {
        const nums = est.properties.linhas.split(',');
        abrirPopup(est.geometry.coordinates, `<div class="pop-sub">Estação</div><div class="pop-titulo">${esc(est.properties.nome)}</div>
          <div class="pop-linhas">${nums.map(n => {
            const f = geo.linhas.features.find(x => x.properties.linha === n); const s = statusDe(n);
            return `<div>${chip(n, f.properties.cor)} ${esc(f.properties.nome)} <span class="st-${s.nivel}" title="${esc(s.texto)}">${ST[s.nivel].icone}</span></div>`;
          }).join('')}</div>`);
      } else if (lin && !(map.queryRenderedFeatures([[e.point.x - 3, e.point.y - 3], [e.point.x + 3, e.point.y + 3]], { layers: ['linhas-traco'] }).length === 0 && TransitoSP.clique(e))) {
        abrirPopupLinha(lin.properties.linha, e.lngLat);
      } else if (TransitoSP.clique(e)) {
        return;
      } else if (cron) {
        abrirPopupCronico(cron.properties, cron.geometry.coordinates);
      } else if (AtlasSP.cliqueTema(e, distritoDe([e.lngLat.lng, e.lngLat.lat])?.properties.nome)) {
        return;
      } else if (dis) {
        abrirPopupDistrito(dis.properties.nome, e.lngLat);
      } else {
        popup?.remove();
      }
    });
  }

  const abas = () => [...document.querySelectorAll('.mapa-aba')];
  function mostrarAba() {
    if (!abas().some(b => b.dataset.aba === abaAtiva && (celular.matches || !b.classList.contains('so-celular')))) abaAtiva = 'linhas';
    const recolhido = $('mapa-linhas').classList.contains('recolhido');
    abas().forEach(b => {
      const ativa = b.dataset.aba === abaAtiva, corpo = $(`aba-${b.dataset.aba}`);
      b.classList.toggle('ativa', ativa && !(celular.matches && recolhido));
      b.setAttribute('aria-expanded', String(ativa && !recolhido));
      if (corpo) corpo.hidden = !ativa;
    });
    document.body.dataset.aba = recolhido ? '' : abaAtiva;
    if (!celular.matches) try { localStorage.setItem(CHAVE_PAINEL, recolhido ? '1' : '0'); localStorage.setItem(CHAVE_ABA, abaAtiva); } catch (e) {}
  }
  function abrirAba(aba) {
    abaAtiva = aba;
    $('mapa-linhas').classList.remove('recolhido');
    mostrarAba();
  }

  function configurarControles() {
    $('mapa-linhas-lista').addEventListener('click', e => {
      const b = e.target.closest('.linha-item');
      if (b) focarLinha(b.dataset.linha);
    });
    $('mapa-atencao-lista').addEventListener('click', e => {
      const b = e.target.closest('[data-distrito]'), l = e.target.closest('[data-linha]');
      const o = e.target.closest('[data-ocorrencia]');
      if (l) return focarLinha(l.dataset.linha);
      if (o) {
        const { pos, tipo } = lugares.get(o.dataset.ocorrencia);
        if (celular.matches) { abrirAba('mapa'); map.resize(); } // o painel cobriria o balão
        map.flyTo({ center: pos, zoom: Math.max(map.getZoom(), tipo === 'via-longa' ? 12 : 14), duration: 1200 });
        return abrirPopupNoticias(o.dataset.ocorrencia);
      }
      if (!b) return;
      const f = geo.distritos.features.find(x => x.properties.nome === b.dataset.distrito);
      const centro = JSON.parse(f.properties.centro);
      // no computador, o aviso de chuva mostra também as áreas de risco do Atlas
      if (b.dataset.risco && !celular.matches && AtlasSP.tema !== 'risco') AtlasSP.escolher('risco');
      map.flyTo({ center: centro, zoom: Math.max(map.getZoom(), 12.6), duration: 1200 });
      abrirPopupDistrito(b.dataset.distrito, centro);
    });
    try {
      abaAtiva = localStorage.getItem(CHAVE_ABA) || abaAtiva;
      // o celular abre sempre no que interessa na rua: os ônibus, se houver pontos salvos
      if (celular.matches) abaAtiva = JSON.parse(localStorage.getItem('monitor-sp-onibus') || '{}').pontos?.length || /onibus=/.test(location.hash) ? 'onibus' : 'linhas';
      else if (localStorage.getItem(CHAVE_PAINEL) === '1') $('mapa-linhas').classList.add('recolhido');
    } catch (e) {}
    abas().forEach(b => b.addEventListener('click', () => {
      if (b.dataset.aba !== abaAtiva) return abrirAba(b.dataset.aba);
      $('mapa-linhas').classList.toggle('recolhido'); // a aba aberta, clicada de novo, recolhe o painel
      mostrarAba();
    }));
    celular.addEventListener('change', () => { mostrarAba(); renderizarPainelLinhas(); renderizarFontes(); });
    mostrarAba();
    const trocar = k => { camadas[k] = !camadas[k]; aplicarCamadas(k); };
    document.querySelectorAll('.camada-btn').forEach(b => b.addEventListener('click', () => trocar(b.dataset.camada)));
    VivoSP.iniciar({ hhmm, trocar });
    $('radar-play').addEventListener('click', () => tocarRadar(!tocando));
    $('radar-slider').addEventListener('input', e => { tocarRadar(false); mostrarQuadro(+e.target.value); });
  }

  function renderizarFontes() {
    const item = (nome, quando) => `<span class="fonte-item ${quando ? 'ok' : quando === false ? 'erro' : ''}">${nome} ${quando ? hhmm(quando) : quando === false ? 'falhou' : '…'}</span>`;
    const nHeli = [...avioes.values()].filter(a => a.heli).length;
    const nAvioes = avioes.size ? ` ${avioes.size}${nHeli ? ` (${nHeli} HELI)` : ''}` : '';
    const nNot = [...noticiasPorLugar.values()].reduce((s, l) => s + l.length, 0);
    $('mapa-fontes').innerHTML = item('RADAR', fontes.radar) + item('METRÔ', fontes.metro) + item('CPTM', fontes.cptm) + item('CONCESSÕES', fontes.concessoes)
      + (camadas.energia ? item('ENEL', fontes.energia) : '')
      + (camadas.alagamentos ? item(`CGE ${alagamentos.filter(a => a.ativo).length}`, fontes.alagamentos) : '')
      + (camadas.onibus && OnibusSP.temPontos ? item(`ÔNIBUS ${OnibusSP.total}`, OnibusSP.fonte) : '')
      + (camadas.transito && !celular.matches ? item('TRÂNSITO', TransitoSP.fonte) : '')
      + (camadas.avioes ? item('AVIÕES' + nAvioes, fontes.avioes) : '')
      + (camadas.noticias ? item(`NOTÍCIAS ${nNot}`, fontes.noticias) : '');
    if (!celular.matches) VivoSP.atualizar(camadas, {
      radar: [['radar', fontes.radar]], linhas: [['Metrô', fontes.metro], ['CPTM', fontes.cptm], ['concessões', fontes.concessoes]],
      onibus: OnibusSP.temPontos ? [['ônibus', OnibusSP.fonte]] : [['ônibus', null, 'sem pontos salvos']],
      transito: [['trânsito', TransitoSP.fonte]], energia: [['Enel', fontes.energia]],
      alagamentos: [['CGE', fontes.alagamentos, fontes.alagamentos ? alagamentos.filter(a => a.ativo).length : null]],
      avioes: [['aviões', fontes.avioes, avioes.size || null]], noticias: [['notícias', fontes.noticias, nNot || null]],
    });
  }

  // ---------------------------------------------------------- falta de energia (Enel)
  const milhar = n => n.toLocaleString('pt-BR');
  const semAcento = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  const FAIXAS_ENEL = [['semLuz1h', '1 h'], ['semLuz3h', '3 h'], ['semLuz6h', '6 h'], ['semLuz12h', '12 h'], ['semLuz24h', '24 h'], ['semLuz48h', '48 h']];
  const janela5min = () => Math.floor(Date.now() / 300000); // renova a cópia do proxy a cada 5 min

  async function atualizarEnergia() {
    if (!camadas.energia) return;
    try {
      // a página oficial traz os números num campo oculto, em JSON
      const doc = new DOMParser().parseFromString(await viaProxy(`${URL_ENEL}?t=${janela5min()}`), 'text/html');
      const d = JSON.parse(doc.getElementById('faltaEnergiaTableData').getAttribute('value'));
      const distritos = new Map(geo.distritos.features.map(f => [semAcento(f.properties.nome), f.properties.nome]));
      const regioes = d.Regioes.map(r => {
        const faixas = FAIXAS_ENEL.map(([k, nome]) => [nome, r[k] || 0]).filter(f => f[1]);
        return { id: r.idRegiao, nome: r.nomeRegiao, municipio: r.municipio, pos: regioesEnel[r.idRegiao], faixas,
          n: faixas.reduce((s, f) => s + f[1], 0), longa: (r.semLuz12h || 0) + (r.semLuz24h || 0) + (r.semLuz48h || 0),
          distrito: r.idMunicipio === '3550308' ? distritos.get(semAcento(r.nomeRegiao)) : null };
      }).filter(r => r.n && r.pos);
      const sp = d.MapaClientes.find(m => m.IdMunicipio === 3550308);
      const m = /^(\d\d)\/(\d\d)\/(\d{4}) (\d\d):(\d\d)/.exec(d.Operacao.DataDaAtualizacao);
      energia = { total: sp?.ClientesSemLuz ?? 0, regioes, hora: m ? `${m[4]}:${m[5]}` : '' };
      fontes.energia = m ? new Date(+m[3], m[2] - 1, +m[1], +m[4], +m[5]) : new Date();
      map?.getSource('energia')?.setData(geojsonEnergia());
    } catch (e) {
      fontes.energia = fontes.energia || false;
    }
    renderizarAtencao();
    renderizarFontes();
  }
  const geojsonEnergia = () => ({ type: 'FeatureCollection', features: energia.regioes.filter(r => r.n >= ENERGIA_MIN).map(r => ({
    type: 'Feature', geometry: { type: 'Point', coordinates: r.pos },
    properties: { id: r.id, n: r.n, longa: r.longa >= 50, curto: r.n >= 1000 ? `${(r.n / 1000).toFixed(r.n < 10000 ? 1 : 0).replace('.', ',')} mil` : String(r.n) } })) });

  function abrirPopupEnergia(r) {
    if (!r) return;
    abrirPopup(r.pos, `<div class="pop-sub">Falta de energia${r.distrito ? '' : ' · ' + esc(r.municipio)}</div>
      <div class="pop-titulo">${esc(r.nome)}</div>
      <div class="pop-corpo"><span class="pop-temp">${milhar(r.n)}</span> clientes sem luz</div>
      <div class="pop-sub" style="margin-top:8px">Por tempo sem luz</div>
      <dl class="pop-tempo" style="margin-top:4px">${r.faixas.map(([nome, n]) => `<dt>${nome}</dt><dd>${milhar(n)}</dd>`).join('')}</dl>
      <div class="pop-atual">Faixas como a Enel publica · atualizado ${esc(energia.hora)} · <a href="${URL_ENEL}" target="_blank" rel="noopener">mapa da Enel ↗</a></div>`);
  }

  // ---------------------------------------------------------- alagamentos (CGE)
  const CHAVE_GEOCODE = 'monitor-sp-alag-lugares';
  let achados = {};
  try { achados = JSON.parse(localStorage.getItem(CHAVE_GEOCODE) || '{}'); } catch (e) {}
  const chaveCGE = t => semAcento(t).replace(/[^a-z0-9]+/g, ' ').trim();

  async function atualizarAlagamentos() {
    if (!camadas.alagamentos) return;
    try {
      const dia = new URLSearchParams(location.search).get('alagamentos'); // teste: ?alagamentos=09/12/2026
      const url = dia ? `${URL_CGE}?dataBusca=${encodeURIComponent(dia)}&enviaBusca=Buscar` : `${URL_CGE}?t=${janela5min()}`;
      const doc = new DOMParser().parseFromString(await viaProxy(url), 'text/html');
      if (!doc.querySelector('.col-alagamentos')) throw new Error('página do CGE mudou');
      const partes = li => [...(li?.childNodes || [])].filter(n => n.nodeType === 3).map(n => n.textContent.trim());
      const lista = [];
      doc.querySelectorAll('.tb-pontos-de-alagamentos').forEach(tb => {
        const bairro = tb.querySelector('.bairro')?.textContent.trim() || '';
        tb.querySelectorAll('.ponto-de-alagamento').forEach(p => {
          const tipo = p.querySelector('li')?.className || '';
          const [horas = '', local] = partes(p.querySelector('.col-local'));
          const [sentido = '', ref = ''] = partes(p.querySelector('.arial-descr-alag:not(.col-local)'));
          if (!local) return;
          lista.push({ bairro, local, ref: ref.replace(/^Referência:\s*/i, ''), sentido: sentido.replace(/^Sentido:\s*/i, ''),
            horas: horas.replace(/^De\s+/i, '').replace(/\s+a$/, '').replace(/\s+a\s+/, ' às '), ativo: /^ativo/.test(tipo), passa: !/intransitavel/.test(tipo) });
        });
      });
      for (const a of lista) {
        Object.assign(a, await localizarAlagamento(a));
        if (a.pos) a.distrito = distritoDe(a.pos)?.properties.nome;
      }
      alagamentos = lista;
      fontes.alagamentos = new Date();
      map?.getSource('alagamentos')?.setData(geojsonAlagamentos());
    } catch (e) {
      fontes.alagamentos = fontes.alagamentos || false;
    }
    renderizarAtencao();
    renderizarFontes();
  }

  const distritoDe = ponto => geo.distritos.features.find(f => f.geometry.coordinates.some(poli => dentroDoAnel(ponto, poli[0])));

  // Cruzamento já visto nos últimos anos > busca no OpenStreetMap > centro do bairro
  async function localizarAlagamento(a) {
    const rua = chaveCGE(a.local), conhecido = pontosCGE.pontos[`${rua}|${chaveCGE(a.ref)}`];
    if (conhecido) return { pos: conhecido.slice(0, 2), vezes: conhecido[2] };
    if (achados[rua]) return { pos: achados[rua], aprox: 'na via' };
    try {
      const nome = a.local.replace(/^AV\b/, 'Avenida').replace(/^R\b/, 'Rua').replace(/^PCA?\b/, 'Praça').replace(/\bPROF\b/, 'Professor').replace(/\bDR\b/, 'Doutor');
      const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=br&bounded=1&viewbox=-46.83,-23.35,-46.36,-24.01&q=${encodeURIComponent(nome)}`);
      const [x] = await r.json();
      await new Promise(ok => setTimeout(ok, 1100)); // limite de uso: 1 busca por segundo
      if (x) {
        achados[rua] = [+x.lon, +x.lat];
        try { localStorage.setItem(CHAVE_GEOCODE, JSON.stringify(achados)); } catch (e) {}
        return { pos: achados[rua], aprox: 'na via' };
      }
    } catch (e) { /* segue para o bairro */ }
    for (const nome of a.bairro.split('/')) {
      const f = geo.distritos.features.find(x => semAcento(x.properties.nome) === semAcento(nome));
      if (f) return { pos: JSON.parse(f.properties.centro), aprox: 'no bairro' };
    }
    return { pos: null };
  }

  const corAlagamento = a => css(!a.ativo ? '--st-neutro' : a.passa ? '--st-atencao' : '--st-grave');
  const geojsonAlagamentos = () => ({ type: 'FeatureCollection', features: alagamentos.map((a, i) => ({ a, i })).filter(x => x.a.pos).map(({ a, i }) => ({
    type: 'Feature', geometry: { type: 'Point', coordinates: a.pos }, properties: { i, ativo: a.ativo, cor: corAlagamento(a) } })) });
  const geojsonCronicos = () => ({ type: 'FeatureCollection', features: pontosCGE.cronicos.filter(p => p[2] >= CRONICO_MIN).map(p => ({
    type: 'Feature', geometry: { type: 'Point', coordinates: [p[0], p[1]] }, properties: { vezes: p[2], ultima: p[3], nome: p[4] } })) });

  // "AV PROF FRANCISCO MORATO" -> "Av Prof Francisco Morato"
  const titulo = t => String(t).toLowerCase().split(/(\s+|[/-])/).map((w, i) => i && /^(de|da|do|das|dos|e)$/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)).join('');

  function abrirPopupAlagamento(a) {
    if (!a) return;
    const n = a.ativo ? (a.passa ? 'atencao' : 'grave') : 'encerrada';
    abrirPopup(a.pos, `<div class="pop-sub">Alagamento · ${esc(a.bairro)}</div>
      <div class="pop-titulo">${esc(titulo(a.local))}</div>
      <div class="pop-corpo"><strong class="st-${n}">${a.ativo ? (a.passa ? '▲ Ativo, dá para passar' : '✕ Ativo, intransitável') : 'Já escoou'}</strong></div>
      <dl class="pop-tempo"><dt>Horário</dt><dd>${a.ativo ? 'desde ' : ''}${esc(a.horas)}</dd>
        ${a.ref ? `<dt>Referência</dt><dd>${esc(titulo(a.ref))}</dd>` : ''}
        ${a.sentido ? `<dt>Sentido</dt><dd>${esc(titulo(a.sentido))}</dd>` : ''}
        ${a.vezes > 1 ? `<dt>Histórico</dt><dd>${a.vezes} vezes em 2 anos</dd>` : ''}</dl>
      <div class="pop-atual">${a.aprox ? `Posição aproximada (${a.aprox}) · ` : ''}CGE · <a href="${URL_CGE}" target="_blank" rel="noopener">lista oficial ↗</a></div>`);
  }
  function abrirPopupCronico(p, pos) {
    const [local, ref] = p.nome.split('|');
    abrirPopup(pos, `<div class="pop-sub">Ponto que costuma alagar</div>
      <div class="pop-titulo">${esc(titulo(local))}</div>${ref ? `<div class="pop-corpo">Referência: ${esc(titulo(ref))}</div>` : ''}
      <dl class="pop-tempo"><dt>Em 2 anos</dt><dd>${p.vezes} vezes</dd><dt>Última</dt><dd>${p.ultima.split('-').reverse().join('/')}</dd></dl>
      <div class="pop-atual">Histórico do CGE até ${pontosCGE.ate.split('-').reverse().join('/')}</div>`);
  }

  // ---------------------------------------------------------- atenção agora
  // Junta as fontes por distrito. Os pontos só servem para ordenar: 4 ou mais é grave.
  function calcularAtencao() {
    const itens = [];
    for (const f of geo.distritos.features) {
      const nome = f.properties.nome, motivos = [];
      let pts = 0;
      const ene = energia.regioes.find(r => r.distrito === nome);
      if (camadas.energia && ene && ene.n >= 200) { pts += ene.n >= 10000 ? 4 : ene.n >= 3000 ? 3 : ene.n >= 1000 ? 2 : 1; motivos.push(`${milhar(ene.n)} sem luz`); }
      const ativos = camadas.alagamentos ? alagamentos.filter(a => a.ativo && a.distrito === nome) : [];
      if (ativos.length) { pts += ativos.some(a => !a.passa) ? 4 : 2; motivos.push(`${ativos.length} alagamento${ativos.length > 1 ? 's' : ''}`); }
      if (camadas.radar && f.dbz >= 33) { pts += f.dbz >= 47 ? 3 : f.dbz >= 40 ? 2 : 1; motivos.push(`chuva ${chuvaSP.faixaDe(f.dbz)[1]}`); }
      if (pts) itens.push({ nome, pts, motivos, peso: ene?.n || 0 });
    }
    return itens.sort((a, b) => b.pts - a.pts || b.peso - a.peso);
  }

  // Chuva forte no radar em cima de áreas de risco alto (R3) ou muito alto (R4), por distrito.
  // Vale mesmo com a camada do radar desligada.
  function chuvaEmRisco() {
    const qs = chuvaSP.quadros;
    if (!qs.length || (!chuvaSP.teste && Date.now() - qs[qs.length - 1].tempo > 2400000)) return []; // radar velho não avisa
    const por = new Map();
    riscoAlto.forEach(a => {
      const dbz = Math.max(...a.pontos.map(p => chuvaSP.dbzNoPonto(...p)));
      if (dbz < CHUVA_FORTE) return;
      const d = por.get(a.distrito) || { nome: a.distrito, dbz: 0, n: 0, maximas: 0, tipos: new Set() };
      d.dbz = Math.max(d.dbz, dbz); d.n++; d.maximas += a.grau === 4; d.tipos.add(a.tipo);
      por.set(a.distrito, d);
    });
    return [...por.values()].sort((a, b) => b.dbz - a.dbz || b.maximas - a.maximas || b.n - a.n);
  }
  function htmlChuvaEmRisco(lista) {
    if (!lista.length) return '';
    const itens = lista.slice(0, 5).map(d => {
      const tipos = [d.tipos.has('t') && 'deslizamento', d.tipos.has('a') && 'enchente'].filter(Boolean).join(' e ');
      return `<button class="linha-item atencao-item" data-distrito="${esc(d.nome)}" data-risco="1" title="Ver em ${esc(d.nome)}">
        <span class="atencao-barra n-grave"></span><span class="linha-txt"><span class="linha-nome">${esc(d.nome)}</span>
        <span class="linha-sit">Chuva ${chuvaSP.faixaDe(d.dbz)[1]} · ${d.n} área${d.n > 1 ? 's' : ''}${d.maximas ? `, ${d.maximas} de risco muito alto` : ''} · ${tipos}</span></span></button>`;
    });
    const resto = lista.length - itens.length;
    return `<div class="aviso-risco"><div class="aviso-titulo">Chuva forte sobre áreas de risco alto</div>${itens.join('')}
      ${resto > 0 ? `<p>e mais ${resto} distrito${resto > 1 ? 's' : ''}</p>` : ''}
      <p>O Monitor cruza o radar dos últimos 20 min com o cadastro da Prefeitura. Não é um alerta da Defesa Civil. Em emergência, <a href="tel:199">ligue 199</a>.</p></div>`;
  }

  function renderizarAtencao() {
    if (!geo) return;
    const itens = calcularAtencao(), risco = chuvaEmRisco();
    const linhas = geo.linhas.features.map(f => f.properties).filter(l => ['atencao', 'grave'].includes(statusDe(l.linha).nivel));
    const total = itens.length + linhas.length + ocorrencias.length + risco.length, selo = $('mapa-atencao-selo');
    // o selo conta só o que é grave; o resto fica na lista, sem chamar atenção na aba
    const graves = itens.filter(i => i.pts >= 4).length + linhas.filter(l => statusDe(l.linha).nivel === 'grave').length
      + ocorrencias.filter(o => o.nivel === 'grave').length + (risco.length ? 1 : 0);
    selo.hidden = !graves;
    selo.textContent = graves;
    selo.className = 'aba-selo grave';
    selo.title = graves === 1 ? '1 situação grave' : `${graves} situações graves`;
    const ativos = alagamentos.filter(a => a.ativo).length;
    const num = (v, rotulo) => `<div><strong>${v}</strong><span>${rotulo}</span></div>`;
    const html = [htmlChuvaEmRisco(risco), `<div class="atencao-numeros">${num(camadas.energia && fontes.energia ? milhar(energia.total) : '—', 'clientes sem luz')}${num(camadas.alagamentos && fontes.alagamentos ? ativos : '—', ativos === 1 ? 'alagamento ativo' : 'alagamentos ativos')}</div>`];
    linhas.forEach(l => {
      const s = statusDe(l.linha);
      html.push(`<button class="linha-item alerta" data-linha="${l.linha}" title="${esc(s.descricao || s.texto)}">${chip(l.linha, l.cor)}
        <span class="linha-txt"><span class="linha-nome">${esc(l.nome)}</span><span class="linha-sit">${esc(s.texto)}</span></span><span class="st-icone st-${s.nivel}">${ST[s.nivel].icone}</span></button>`);
    });
    if (ocorrencias.length) html.push(`<div class="atencao-grupo">Ocorrências na imprensa · ${OCORRENCIAS_HORAS} h</div>`);
    ocorrencias.slice(0, 8).forEach(o => {
      const miolo = `<span class="atencao-barra n-${o.nivel}"></span><span class="linha-txt"><span class="linha-nome">${esc(o.destaque.titulo)}</span>
        <span class="linha-sit">${esc([o.lugar || 'sem local no mapa', o.n > 1 ? `${o.n} notícias` : o.destaque.fonte, relativo(o.data)].join(' · '))}</span></span>`;
      html.push(o.lugar ? `<button class="linha-item atencao-item" data-ocorrencia="${esc(o.lugar)}" title="Ver no mapa">${miolo}</button>`
        : `<a class="linha-item atencao-item" href="${esc(o.destaque.link)}" target="_blank" rel="noopener" title="Abrir a notícia">${miolo}</a>`);
    });
    if (ocorrencias.length && itens.length) html.push('<div class="atencao-grupo">Distritos</div>');
    itens.slice(0, 14).forEach(i => {
      const n = i.pts >= 4 ? 'grave' : i.pts >= 2 ? 'atencao' : 'leve';
      html.push(`<button class="linha-item atencao-item" data-distrito="${esc(i.nome)}" title="Ir para ${esc(i.nome)}">
        <span class="atencao-barra n-${n}"></span><span class="linha-txt"><span class="linha-nome">${esc(i.nome)}</span><span class="linha-sit">${esc(i.motivos.join(' · '))}</span></span></button>`);
    });
    if (itens.length > 14) html.push(`<div class="mapa-linhas-nota" style="border:0">e mais ${itens.length - 14} distritos</div>`);
    if (!total) html.push('<div class="estado">Nada fora do normal nas fontes ligadas.</div>');
    $('mapa-atencao-lista').innerHTML = html.join('');
  }

  // ---------------------------------------------------------- aviões e helicópteros
  const mapaVisivel = () => !(celular.matches && document.body.dataset.aba === 'mais');

  async function lerAvioes() {
    // a adsb.fi aceita uma leitura por segundo: se outra aba chegou junto, vale esperar e tentar de novo
    for (const f of [...FONTES_AVIOES, null, FONTES_AVIOES[0]]) {
      if (!f) { await new Promise(r => setTimeout(r, 2000 + Math.random() * 3000)); continue; }
      try {
        // o parâmetro t evita a cópia guardada pelo proxy
        const d = JSON.parse(await viaProxy(`${f.url}?t=${Date.now()}`)), lista = d.ac || d.aircraft;
        if (Array.isArray(lista)) { fonteAvioes = f; return lista; }
      } catch (e) { /* tenta a próxima fonte */ }
    }
    throw new Error('sem fonte de aviões');
  }

  async function atualizarAvioes() {
    if (!map || !camadas.avioes || document.hidden || !mapaVisivel()) return;
    try {
      const lista = await lerAvioes();
      const agora = Date.now(), vistos = new Set();
      for (const a of lista) {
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
    const s = Math.min((agora - a.tPos) / 1000, 90);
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
      <div class="pop-atual">ADS-B · ${fonteAvioes.nome} · <a href="${fonteAvioes.rota}${encodeURIComponent(a.hex)}" target="_blank" rel="noopener">rota completa ↗</a></div>`);
  }

  // ---------------------------------------------------------- notícias do reader
  function prepararLugares(lista) {
    // o 5º campo é o nome principal de um apelido ("25 de Março" -> "Rua 25 de Março")
    lugares = new Map(lista.map(([nome, lon, lat, tipo]) => [nome, { nome, pos: [lon, lat], tipo }]));
    lista.forEach(([nome, , , , alvo]) => { if (lugares.has(alvo)) lugares.set(nome, lugares.get(alvo)); });
    const nomes = lista.map(l => l[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    // nome inteiro, e não quando faz parte do nome de uma rua, rio ou shopping
    // ("Avenida Francisco Morato", "rio Pinheiros", "Shopping Iguatemi")
    rxLugares = new RegExp(`(?<![\\p{L}\\p{N}])(?<!(?:Avenida|Av\\.|Rua|R\\.|Rodovia|Estrada|Marginal|marginal|Rio|rio|Córrego|Shopping|shopping|Viaduto|Ponte|Túnel|Colégio|Hospital) )(${nomes})(?![\\p{L}\\p{N}])`, 'gu');
  }
  const ESPECIFICIDADE = { ponto: 0, via: 1, estacao: 2, bairro: 3, distrito: 4, 'via-longa': 5 };
  const RX_LINHA = /Linha\s+(\d{1,2})\s*[-–]\s*(Azul|Verde|Vermelha|Amarela|Lilás|Laranja|Rubi|Diamante|Esmeralda|Turquesa|Coral|Safira|Jade|Prata|Ouro)/gi;
  // fontes de fora de SP (Diário do Transporte cobre o país) só entram se citarem SP
  const RX_CONTEXTO_SP = /São Paulo|SPTrans|Metrô|CPTM|capital paulista|paulistan/i;

  // jornais nacionais: só o que é da capital. "Governo de São Paulo", "litoral de SP" etc. não contam.
  const RX_NACIONAIS = /Cotidiano|^Agência Brasil$/;
  const RX_NAO_CAPITAL = /(?:Universidade(?: Federal| Estadual)? de|governo(?: do estado)? de|governador(?:a)? de|estado de|interior(?: do estado)? de|litoral(?: norte| sul)? de|Grande) (?:São Paulo|SP)/giu;
  const RX_CAPITAL = /São Paulo|capital paulista|paulistan|(?<![\p{L}])SP(?![\p{L}])/u;
  const daCapital = txt => RX_CAPITAL.test(txt.replace(RX_NAO_CAPITAL, ''));

  // a Folha escreve "rua Augusta" e outros, "Av. Paulista"; o dicionário tem "Rua Augusta" e "Avenida Paulista"
  // "na 25 de março", com minúscula, é a rua; "em 25 de março" é a data
  const padronizar = txt => (txt || '')
    .replace(/(?<![\p{L}])(rua|avenida|av\.|[nd]a) (25 de m|23 de m)(arço|aio)(?!\p{L})/giu, (_, a, b, c) => `${a} ${b.slice(0, -1)}M${c}`)
    .replace(/(?<![\p{L}])(?:av\.|avenida) (?=(?:d[aeo]s? )?[\p{Lu}\d])/giu, 'Avenida ')
    .replace(/(?<![\p{L}])(?:rua|praça|largo|ladeira|marginal|estrada|viaduto|ponte|túnel|rodovia|parque) (?=(?:d[aeo]s? )?[\p{Lu}\d])/gu, m => m[0].toUpperCase() + m.slice(1));

  function lugarDaNoticia(item) {
    const achar = txt => [...padronizar(txt).matchAll(rxLugares)].map(m => lugares.get(m[1])).filter(Boolean);
    let achados = achar(item.title);
    if (!achados.length) achados = achar(item.summary);
    if (!achados.length) return null;
    return achados.sort((a, b) => ESPECIFICIDADE[a.tipo] - ESPECIFICIDADE[b.tipo])[0];
  }

  // ocorrência: só pelo título, para não pegar matéria que cita um incêndio de passagem
  const RX_OCORRENCIA = /inc[êe]ndi(?:o|a|ou|ado|ada)s?(?!\p{L})|(?:pega|pegam|pegou|pegaram|pegando) fogo|em chamas|fogo (?:atinge|atingiu|destr[óu]i|destruiu|consome)|desab(?:a|am|ou|aram|ar|amento|amentos)(?!\p{L})|soterra|explos(?:ão|ões) (?:em|no|na|de (?:gás|bueiro|botijão))|vazamento de gás|interdi(?:ta|tam|tou|tado|tada|tados|tadas|ção|ções)(?!\p{L})|queda de (?:avião|helicóptero|árvore|muro|marquise)/iu;
  const RX_EXPLICA = /relembre|entenda|histórico|saiba|veja (?:como|o que)|por que|\?/i;
  const palavras = txt => new Set(semAcento(txt).split(/[^a-z0-9]+/).filter(p => p.length > 3));

  // Junta as notícias do mesmo lugar numa ocorrência; sem lugar, junta títulos parecidos.
  function agruparOcorrencias(itens) {
    const grupos = [];
    for (const i of itens.sort((a, b) => b.data - a.data)) {
      const ps = palavras(i.titulo);
      let g = grupos.find(x => i.lugar ? x.lugar === i.lugar
        : !x.lugar && [...ps].filter(p => x.palavras.has(p)).length >= Math.min(ps.size, x.palavras.size) * 0.5);
      if (!g) grupos.push(g = { lugar: i.lugar, palavras: ps, itens: [] });
      g.itens.push(i);
    }
    return grupos.map(g => {
      const nFontes = new Set(g.itens.map(i => i.fonte)).size;
      return { lugar: g.lugar, n: g.itens.length, nFontes, data: g.itens[0].data,
        destaque: g.itens.find(i => !RX_EXPLICA.test(i.titulo)) || g.itens[0],
        // repercussão como medida de tamanho: várias matérias, em mais de um jornal
        nivel: g.itens.length >= 5 && nFontes >= 2 ? 'grave' : 'atencao' };
    }).sort((a, b) => (b.nivel === 'grave') - (a.nivel === 'grave') || b.data - a.data);
  }

  async function atualizarNoticias() {
    if (!lugares || (!camadas.noticias && Date.now() - lidoReader < NOTICIAS_OCULTA_MS)) return;
    try {
      const d = await (await fetch(URL_READER)).json();
      lidoReader = Date.now();
      const limiteOc = Date.now() - OCORRENCIAS_HORAS * 3600000, ocs = [];
      const limite = Date.now() - NOTICIAS_HORAS * 3600000;
      const porLugar = new Map(), porLinha = new Map();
      for (const i of d.items || []) {
        const ehSP = i.category === 'São Paulo' || i.source === 'Câmara Municipal de São Paulo';
        const data = new Date(i.date), nacional = RX_NACIONAIS.test(i.source);
        if (!(ehSP || nacional) || !(data >= limite)) continue;
        const texto = `${i.title} ${i.summary || ''}`;
        if (nacional ? !daCapital(texto) : !/São Paulo|Mural/.test(i.source) && !RX_CONTEXTO_SP.test(texto)) continue;
        const item = { titulo: i.title, link: i.link, fonte: i.source, data };
        const lugar = lugarDaNoticia(i);
        if (lugar) {
          if (!porLugar.has(lugar.nome)) porLugar.set(lugar.nome, []);
          porLugar.get(lugar.nome).push(item);
        }
        if (data >= limiteOc && RX_OCORRENCIA.test(i.title) && i.source !== 'Câmara Municipal de São Paulo'
          && (lugar || daCapital(texto))) ocs.push({ ...item, lugar: lugar?.nome || '' });
        for (const m of texto.matchAll(RX_LINHA)) {
          const n = String(+m[1]);
          if (!porLinha.has(n)) porLinha.set(n, []);
          if (!porLinha.get(n).some(x => x.link === item.link)) porLinha.get(n).push(item);
        }
      }
      for (const l of [...porLugar.values(), ...porLinha.values()]) l.sort((a, b) => b.data - a.data);
      noticiasPorLugar = porLugar;
      noticiasPorLinha = porLinha;
      ocorrencias = agruparOcorrencias(ocs);
      fontes.noticias = new Date(d.generatedAt || Date.now());
      map?.getSource('noticias')?.setData(geojsonNoticias());
      renderizarPainelLinhas();
      renderizarAtencao();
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
    abrirPopup(l.pos, `<div class="pop-sub">Notícias · últimas ${NOTICIAS_HORAS} h${l.tipo === 'via-longa' ? ' · ponto aproximado' : ''}</div>
      <div class="pop-titulo">${esc(nome)}</div>${htmlListaNoticias(itens.slice(0, 8))}`);
  }

  // ---------------------------------------------------------- ciclo de vida
  async function carregarGeo() {
    const [linhas, estacoes, distritos, lug, enel, cge, zonas] = await Promise.all(
      ['linhas.geojson', 'estacoes.geojson', 'distritos.geojson', 'lugares.json', 'enel-regioes.json', 'alagamentos.json', 'zonas.json'].map(n => fetch(`dados/${n}`).then(r => r.json())));
    prepararLugares(lug);
    regioesEnel = enel;
    pontosCGE = cge;
    const rotulos = { type: 'FeatureCollection', features: distritos.features.map(f => ({
      type: 'Feature', properties: { nome: f.properties.nome }, geometry: { type: 'Point', coordinates: f.properties.centro } })) };
    // queryRenderedFeatures devolve arrays das propriedades como texto; guardamos já como texto
    distritos.features.forEach(f => { f.properties.centro = JSON.stringify(f.properties.centro); });
    geo = { linhas, estacoes, distritos, rotulos, zonas };
  }

  let iniciado = false;
  async function iniciar() {
    if (iniciado || !window.maplibregl) return;
    iniciado = true;
    configurarControles();
    renderizarFontes();
    tocarRadar(true);
    const vistaDoLink = /mapa=/.test(location.hash); // o MapLibre passa a escrever aí assim que abre
    map = new maplibregl.Map({
      container: 'mapa',
      style: escuro() ? ESTILOS.escuro : ESTILOS.claro,
      center: CENTRO, zoom: celular.matches ? 9.8 : 10.4,
      maxBounds: [[-48.2, -24.6], [-45.2, -22.6]], minZoom: 8,
      attributionControl: { compact: true, customAttribution: '<a href="https://www.rainviewer.com/" target="_blank">RainViewer</a>' },
      hash: 'mapa', // #mapa=zoom/lat/lon/rumo/inclinação: dá para compartilhar uma vista
      // no tablet a página rola, então mover o mapa pede dois dedos; no celular ela não rola
      cooperativeGestures: !celular.matches && window.matchMedia('(hover: none)').matches,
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
    // o estilo pode chegar antes dos dados; isStyleLoaded() não serve para saber, porque volta a
    // false enquanto os blocos do mapa carregam
    let estiloPronto = false;
    map.on('style.load', () => { estiloPronto = true; if (geo) montarCamadas(); });
    // no celular, o crédito aparece aberto e se recolhe no botão (i)
    if (celular.matches) setTimeout(() => document.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show'), 6000);
    configurarInteracao();
    try {
      await carregarGeo();
    } catch (e) {
      $('mapa-linhas-lista').innerHTML = '<div class="estado">Não foi possível carregar o mapa.</div>';
      return;
    }
    OnibusSP.iniciar({ esc, css, hhmm, mapa: () => map, popup: abrirPopup, fontes: renderizarFontes, aviso: showToast,
      ligada: () => camadas.onibus, visivel: mapaVisivel,
      enquadrarSozinho: () => celular.matches && !vistaDoLink,
      margens: () => celular.matches ? { top: 40, bottom: 30, left: 40, right: 110 } : { top: 70, bottom: 120, left: 330, right: 60 } });
    TransitoSP.iniciar({ esc, hhmm, mapa: () => map, popup: abrirPopup, fontes: renderizarFontes, consultar: OnibusSP.consultar, montou: acalmar,
      ligada: () => camadas.transito && !celular.matches, visivel: mapaVisivel });
    AtlasSP.iniciar({ esc, css, mapa: () => map, popup: abrirPopup, fecharPopup: () => popup?.remove(), mudouTema: acalmar });
    // áreas de risco alto, em versão leve, para o aviso de chuva (gerar-atlas.py); também no celular
    fetch('dados/risco-chuva.json').then(r => r.json()).then(d => {
      riscoAlto = d.areas.map(([i, tipo, grau, ...n]) => ({ distrito: d.distritos[i], tipo, grau,
        pontos: n.flatMap((v, k) => k % 2 ? [] : [[v / 1000, n[k + 1] / 1000]]) }));
      renderizarAtencao();
    }).catch(() => {});
    if (estiloPronto) montarCamadas();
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
    atualizarEnergia();
    atualizarAlagamentos();
    atualizarNoticias();
  }

  function tema() {
    if (!map) return;
    popup?.remove();
    hoverDistrito = null;
    // diff:false força um style.load completo, que remonta as camadas próprias
    map.setStyle(escuro() ? ESTILOS.escuro : ESTILOS.claro, { diff: false });
  }

  return { iniciar, atualizar, tema, abrirAba, get mapa() { return map; } };
})();
