// ============================================================
// TRÂNSITO — velocidade das principais vias, nos dois sentidos, medida pela SPTrans
// com o GPS dos ônibus (consultas KMZ da API Olho Vivo, pela mesma ponte de onibus.js).
// É a velocidade dos ônibus, com as paradas nos pontos: mostra onde a via está presa,
// não a velocidade dos carros. Só no navegador do computador.
// ============================================================
window.TransitoSP = (() => {
  const RITMO = 300000;           // os dois arquivos somam 1,5 MB (cerca de 160 KB na rede)
  const CAMADAS = ['transito'];
  // Vias que aparecem mesmo de longe; as outras, só ao aproximar o mapa.
  const PRINCIPAIS = /^corredor|marginal|paulista|vinte e tr[eê]s de maio|radial leste|faria lima|tiradentes|washington|bandeirantes|berrini|ibirapuera|cruzeiro do sul|aricanduva|anhaia mello|jacu|corifeu|sumar[eé]|pacaembu|celso garcia/i;
  // as faixas são as da própria SPTrans: vermelho, amarelo e verde
  const FAIXAS = { lento: 'lento', medio: 'moderado', livre: 'livre' };
  const faixaDe = v => v < 15 ? 'lento' : v < 20 ? 'medio' : 'livre';
  const CORES = { claro: { lento: '#d0342c', medio: '#e39a1d', livre: '#5fae7b' }, escuro: { lento: '#ff5d52', medio: '#f0b03f', livre: '#3f8f5f' } };

  let ctx = null, dados = null, quando = null, lido = 0, buscando = false;

  // ---------------------------------------------------------- leitura do KML
  const texto = t => { const d = document.createElement('textarea'); d.innerHTML = t; return d.value; };
  const campo = (d, rx) => (d.match(rx)?.[1] || '').trim();
  const metros = (a, b) => Math.hypot((a[0] - b[0]) * 101900, (a[1] - b[1]) * 111320);
  const SE = [-46.6334, -23.5505];

  // O traçado vem quase sempre do centro para fora, seja qual for o sentido. Para cada sentido
  // ficar do seu lado da via, ele é virado para a direção da viagem: o fim de um trecho
  // ("de A até B") é a ponta mais próxima do trecho que começa em B.
  function orientar(trechos, centro) {
    const chave = t => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const [de, ate] = [0, 1].map(k => trechos.map(t => chave(t.trecho.replace(/^de /, '').split(/ até /)[k] || '')));
    let ordem = 0;                // os trechos costumam vir na ordem da viagem (ida) ou ao contrário (volta)
    for (let i = 1; i < trechos.length; i++) ordem += ate[i - 1] === de[i] ? 1 : de[i - 1] === ate[i] ? -1 : 0;
    const passo = (ordem || (centro ? 1 : -1)) > 0 ? 1 : -1;
    const pontas = t => t.linhas.flatMap(l => [l[0], l.at(-1)]);
    const perto = (p, pts) => Math.min(...pts.map(q => metros(p, q)));
    const novas = trechos.map((t, i) => {
      const a = trechos[i - passo], b = trechos[i + passo], ini = t.linhas.map(l => l[0]), fim = t.linhas.map(l => l.at(-1));
      const vizinho = v => v && Math.min(...pontas(t).map(p => perto(p, pontas(v)))) < 400 ? pontas(v) : null;
      const depois = vizinho(b), antes = vizinho(a);
      return t.linhas.map((l, k) => {
        let certo = 0;            // positivo: já está no sentido da viagem
        if (depois) certo += perto(ini[k], depois) - perto(fim[k], depois);
        if (antes) certo += perto(fim[k], antes) - perto(ini[k], antes);
        if (!depois && !antes) certo = (metros(ini[k], SE) - metros(fim[k], SE)) * (centro ? 1 : -1);
        return certo < 0 ? [...l].reverse() : l;
      });
    });
    trechos.forEach((t, i) => { t.linhas = novas[i]; });
  }

  function lerKml(kml) {
    const fs = [];
    for (const [pasta] of kml.matchAll(/<Folder[\s\S]*?<\/Folder>/g)) {
      const via = texto(campo(pasta, /<name[^>]*>([\s\S]*?)<\/name>/)), centro = /BAIRRO\s*-\s*CENTRO\)\s*$/.test(via);
      const trechos = [...pasta.matchAll(/<Placemark[\s\S]*?<\/Placemark>/g)].map(([p]) => {
        const d = texto(campo(p, /<description>([\s\S]*?)<\/description>/)).replace(/<[^>]+>/g, '|').replace(/\|[\s|]*/g, '|');
        const linhas = [...p.matchAll(/<coordinates>([\s\S]*?)<\/coordinates>/g)]
          .map(m => m[1].trim().split(/\s+/).map(c => c.split(',').slice(0, 2).map(Number)).filter(c => c.length === 2 && c[0] && c[1])).filter(l => l.length > 1);
        return { linhas, trecho: campo(d, /Trecho:\|([^|]*)/), nome: campo(d, /Refer[^|]*:\|([^|]*)/), v: parseInt(campo(d, /dia do trecho\|([^|]*)/), 10),
          tempo: campo(d, /do percurso\|([^|]*)/) };
      }).filter(t => t.linhas.length);
      orientar(trechos, centro);
      for (const t of trechos) {
        if (!(t.v > 0)) continue;   // sem ônibus medindo agora
        fs.push({ type: 'Feature', geometry: { type: 'MultiLineString', coordinates: t.linhas },
          properties: { nome: t.nome, trecho: t.trecho, v: t.v, tempo: t.tempo, faixa: faixaDe(t.v), centro, principal: PRINCIPAIS.test(via.trim()) || PRINCIPAIS.test(t.nome) } });
      }
    }
    return fs;
  }

  // "AV. DR. ARNALDO" -> "Avenida Dr. Arnaldo"
  const POR_EXTENSO = { 'av': 'Avenida', 'r': 'Rua', 'al': 'Alameda', 'pç': 'Praça', 'pça': 'Praça', 'pr': 'Praça', 'estr': 'Estrada', 'pte': 'Ponte', 'vd': 'Viaduto', 'viad': 'Viaduto',
    'term': 'Terminal', 'ter': 'Terminal', 'tun': 'Túnel', 'lgo': 'Largo', 'pq': 'Parque', 'rod': 'Rodovia', 'sto': 'Santo', 'sta': 'Santa', 'jd': 'Jardim', 't': 'Terminal' };
  function nome(t, centro) {
    // "(BC)RUA CLÉLIA/(CB)R. GUAICURUS": cada sentido usa uma rua
    if (/\(BC\)/.test(t) && /\(CB\)/.test(t)) t = t.split('/').find(p => p.includes(centro ? '(BC)' : '(CB)')) || t;
    t = t.replace(/\s*\((BC|CB)\)\s*/g, ' ').trim();
    return t.toLowerCase().replace(/\s*\/\s*/g, ' / ').replace(/\.(?=\p{L})/gu, '. ').replace(/(\p{L}+)(\.?)/gu, (m, p, ponto, i) => {
      if (POR_EXTENSO[p] && (ponto || p === 'av' || p === 't' || p === 'pq')) return POR_EXTENSO[p];
      if (/^(i{2,3}|iv|vi{0,3}|ix|xx?i{0,3})$/.test(p)) return p.toUpperCase();
      if (i && /^(de|da|do|das|dos|e|até)$/.test(p) && !ponto) return p;
      return p[0].toUpperCase() + p.slice(1) + ponto;
    }).replace(/\s+/g, ' ').trim();
  }

  // ---------------------------------------------------------- mapa
  function montar() {
    const map = ctx?.mapa();
    if (!map || !dados || !map.getLayer('linhas-brilho')) return;
    if (map.getSource('transito')) return map.getSource('transito').setData(dados);
    const cor = CORES[document.body.classList.contains('dark-theme') ? 'escuro' : 'claro'];
    const por = (l, m, v) => ['match', ['get', 'faixa'], 'lento', l, 'medio', m, v];
    map.addSource('transito', { type: 'geojson', data: dados });
    map.addLayer({ id: 'transito', type: 'line', source: 'transito',
      // de longe, só o que está lento; o resto entra aos poucos, para não disputar com o metrô
      filter: ['any', ['>=', ['zoom'], 12], ['all', ['get', 'principal'], ['any', ['==', ['get', 'faixa'], 'lento'], ['>=', ['zoom'], 11]]]],
      layout: { 'line-cap': 'round', 'line-join': 'round', visibility: ctx.ligada() ? 'visible' : 'none', 'line-sort-key': por(3, 2, 1) },
      paint: { 'line-color': por(cor.lento, cor.medio, cor.livre),
        // o que está livre fica discreto; o que está lento aparece
        'line-opacity': por(0.95, 0.85, 0.55),
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, por(1.5, 1.2, 1), 13, por(3.2, 2.8, 2.2), 16, 5],
        // cada sentido fica do seu lado da via (e aparece ao lado do metrô, na Paulista)
        'line-offset': ['interpolate', ['linear'], ['zoom'], 10, 1.4, 13, 3.8, 16, 7] } }, 'linhas-brilho');
    ctx.montou();
  }

  // ---------------------------------------------------------- busca
  async function atualizar(forcar) {
    if (!ctx || !ctx.ligada() || !ctx.visivel() || document.hidden || buscando) return;
    if (!forcar && Date.now() - lido < RITMO - 10000) return;
    if (forcar && dados && Date.now() - lido < 60000) return;
    buscando = true;
    try {
      const partes = await Promise.all(['KMZ/Corredor', 'KMZ/OutrasVias'].map(c => ctx.consultar(c, {}).then(d => lerKml(d.kml || ''))));
      const features = partes.flat();
      if (!features.length) throw new Error('trânsito vazio');
      dados = { type: 'FeatureCollection', features };
      quando = new Date();
      lido = Date.now();
      montar();
    } catch (e) {
      if (!quando || Date.now() - quando > 3 * RITMO) quando = false;  // uma falha isolada não apaga o que já está no mapa
      if (quando === false && dados) { dados = { type: 'FeatureCollection', features: [] }; montar(); }
    } finally {
      buscando = false;
      ctx.fontes();
    }
  }

  // ---------------------------------------------------------- balão
  function clique(e) {
    const map = ctx?.mapa();
    if (!map?.getLayer('transito') || !ctx.ligada()) return false;
    const { x, y } = e.point;
    let achados = [];
    for (const f of [4, 9]) if (!achados.length) achados = map.queryRenderedFeatures([[x - f, y - f], [x + f, y + f]], { layers: ['transito'] });
    if (!achados.length) return false;
    const p = achados[0].properties;
    // o outro sentido da mesma via costuma estar logo ao lado
    const outro = map.queryRenderedFeatures([[x - 14, y - 14], [x + 14, y + 14]], { layers: ['transito'] }).map(f => f.properties).find(o => o.nome === p.nome && o.centro !== p.centro);
    const linha = o => `<dt>${o.centro ? 'Para o centro' : 'Para o bairro'}</dt><dd><i class="transito-cor" style="background:${CORES[document.body.classList.contains('dark-theme') ? 'escuro' : 'claro'][o.faixa]}"></i>${o.v} km/h, ${FAIXAS[o.faixa]}</dd>`;
    const min = p.tempo.match(/(\d+)h(\d+)/), minutos = min ? +min[1] * 60 + +min[2] : 0;
    ctx.popup(e.lngLat, `<div class="pop-sub">Trânsito · ${ctx.hhmm(quando)}</div><div class="pop-titulo">${ctx.esc(nome(p.nome, p.centro))}</div>
      <dl class="pop-tempo">${linha(p)}${outro ? linha(outro) : ''}${minutos ? `<dt>Este trecho</dt><dd>${minutos} min</dd>` : ''}</dl>
      <div class="pop-atual">${ctx.esc(nome(p.trecho, p.centro))}</div>
      <div class="pop-atual">Velocidade dos ônibus, contando as paradas (SPTrans)</div>`);
    return true;
  }

  function iniciar(contexto) {
    ctx = contexto;
    atualizar(true);
    setInterval(() => atualizar(), 30000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) atualizar(); });
  }

  return { iniciar, montar, atualizar, clique, CAMADAS, get fonte() { return quando; } };
})();
