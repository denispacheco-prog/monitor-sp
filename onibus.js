// ============================================================
// ÔNIBUS — previsão de chegada nos seus pontos e ônibus ao vivo no mapa
// Posição e previsão: API Olho Vivo da SPTrans, por uma ponte no Apps Script que
// guarda a chave (ferramentas/sptrans-proxy.gs). Trajetos e paradas: dados/onibus/*,
// gerados do GTFS por ferramentas/gerar-onibus.py.
// Os pontos escolhidos ficam só no aparelho (localStorage). Para levar a outro
// aparelho, o link usa a parte depois do "#", que o navegador não envia ao servidor.
// ============================================================
window.OnibusSP = (() => {
  const PONTE = 'https://script.google.com/macros/s/AKfycbwjnldb3iIMCURVx3Ntcduat6ZVfkJvPiNahIfFovYM5GSYDHSaBC1R73XQ1_4pr9d8/exec';
  const CHAVE = 'monitor-sp-onibus', CHAVE_CODIGOS = 'monitor-sp-onibus-codigos';
  // De quanto em quanto tempo consultar, em ms. O Apps Script gratuito aceita 20 mil buscas
  // por dia: o ponto do período vem primeiro, e tudo fica 3x mais lento após 10 min sem uso.
  const RITMO = { pontoDoPeriodo: 40000, outroPonto: 180000, posicoes: 120000 }, OCIOSO_APOS = 600000;
  const CORES = ['#d6409f', '#5f8f00', '#b86414', '#5b6ee1', '#0d8f8f', '#a8524a'];
  const CAMADAS = ['onibus-rotas', 'onibus-pontos', 'onibus-pontos-rotulo', 'onibus', 'onibus-icone', 'onibus-rotulo'];
  const DIAS = ['segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado', 'domingo'];
  const PERIODOS = { m: '☀ Manhã', t: '☾ Tarde', '': 'Sempre' };

  let ctx = null, map = null;
  let cfg = { pontos: [] };          // [{ cp, nome, end, pos, per, linhas: [[linha, sentido]] }]
  let chegadas = new Map();          // "cp|linha" -> [{ hora, min, prefixo, acessivel, destino }]
  let veiculos = new Map();          // prefixo -> { linha, sl, destino, de, para, t0, visto, acessivel }
  let fonte = null, erro = '', ultimoUso = Date.now(), ultimas = {}, buscando = false;
  let editando = false, escolha = null; // escolha: { etapa: 'linha' | 'ponto', linha, dados, filtro }
  let indice = null;

  const el = () => document.getElementById('onibus-painel');
  const guardar = () => { try { localStorage.setItem(CHAVE, JSON.stringify(cfg)); } catch (e) {} };
  const semAcento = t => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const linhasUsadas = () => [...new Set(cfg.pontos.flatMap(p => p.linhas.map(l => l[0])))];
  const corDe = linha => CORES[Math.max(0, linhasUsadas().indexOf(linha)) % CORES.length];
  const chip = linha => `<span class="onibus-num" style="background:${corDe(linha)}">${ctx.esc(linha)}</span>`;

  // ---------------------------------------------------------- dados
  const arquivos = new Map();
  const dadosDe = linha => {
    if (!arquivos.has(linha)) {
      arquivos.set(linha, fetch(`dados/onibus/${encodeURIComponent(linha)}.json`).then(r => { if (!r.ok) throw new Error(linha); return r.json(); })
        .catch(e => { arquivos.delete(linha); throw e; }));
    }
    return arquivos.get(linha);
  };
  function tracado(s) {
    const pts = [];
    for (let i = 0, x = 0, y = 0; i < s.t.length; i += 2) { x += s.t[i]; y += s.t[i + 1]; pts.push([x / 1e5, y / 1e5]); }
    return pts;
  }
  async function consultar(consulta, params) {
    const r = await fetch(`${PONTE}?${new URLSearchParams({ consulta, ...params })}`);
    if (!r.ok) throw new Error('ponte ' + r.status);
    const d = await r.json();
    if (d?.erro) throw new Error(d.erro);
    if (d?.hr) acertarRelogio(d.hr);
    return d;
  }
  let codigos = {};
  try { codigos = JSON.parse(localStorage.getItem(CHAVE_CODIGOS) || '{}'); } catch (e) {}
  // códigos internos da linha na API: { 1: cl, 2: cl }
  async function codigosDe(linha) {
    if (codigos[linha]) return codigos[linha];
    const [letreiro, tipo] = linha.split('-');
    const achados = {};
    for (const l of await consultar('Linha/Buscar', { termosBusca: letreiro }))
      if (l.lt === letreiro && String(l.tl) === tipo) achados[l.sl] = l.cl;
    if (!Object.keys(achados).length) throw new Error(`linha ${linha} não encontrada`);
    codigos[linha] = achados;
    try { localStorage.setItem(CHAVE_CODIGOS, JSON.stringify(codigos)); } catch (e) {}
    return achados;
  }
  // linha circular tem um sentido só no GTFS e dois códigos na API: consulta os dois
  async function codigosDoSentido(linha, sl) {
    const [d, c] = await Promise.all([dadosDe(linha), codigosDe(linha)]);
    return d.s.length === 1 ? Object.values(c) : [c[sl]].filter(Boolean);
  }

  // O relógio do aparelho pode estar errado: os minutos contam pela hora que a SPTrans manda.
  // Ela vem sem segundos e pode ter ficado uns 20 s no cache da ponte, por isso a folga.
  const DIA = 86400000, FOLGA = 80000;
  let desvio = 0; // ms a somar ao relógio do aparelho
  const agoraSP = () => Date.now() + desvio;
  const horaSP = ms => (ms - 3 * 3600000) % DIA; // ms desde a meia-noite de São Paulo (UTC-3)
  const emMs = hhmm => { const [h, m] = hhmm.split(':').map(Number); return (h * 60 + m) * 60000; };
  const voltaDoDia = d => d < -DIA / 2 ? d + DIA : d > DIA / 2 ? d - DIA : d;
  function acertarRelogio(hr) {
    const minimo = voltaDoDia(emMs(hr) - horaSP(Date.now()));
    if (Number.isFinite(minimo)) desvio = Math.min(Math.max(desvio, minimo), minimo + FOLGA);
  }
  function minutosAte(hhmm) {
    const agora = Math.floor(horaSP(agoraSP()) / 60000) * 60000;
    return Math.max(0, voltaDoDia(emMs(hhmm) - agora) / 60000);
  }

  async function buscarPrevisoes(p, rodando) {
    await Promise.all(p.linhas.filter(([l]) => rodando.has(l)).map(async ([linha, sl]) => {
      const lista = [], d = await dadosDe(linha), agora = Date.now();
      for (const r of await Promise.all((await codigosDoSentido(linha, sl)).map(cl => consultar('Previsao', { codigoParada: p.cp, codigoLinha: cl }))))
        for (const l of r.p?.l || [])
          for (const v of l.vs || []) {
            const prefixo = String(v.p);
            if (lista.some(x => x.prefixo === prefixo)) continue;
            lista.push({ hora: v.t, prefixo, acessivel: v.a, destino: l.sl === 1 ? l.lt0 : l.lt1 });
            // a previsão já traz a posição de quem está vindo
            if (v.px) anotarVeiculo(prefixo, linha, d.s.length > 1 ? sl : 0, d.s.length > 1 ? d.s.find(s => s.sl === sl)?.dest || '' : d.nome, v, agora);
          }
      chegadas.set(`${p.cp}|${linha}`, lista.sort((a, b) => minutosAte(a.hora) - minutosAte(b.hora)));
    }));
  }
  // sl 0: linha circular, em que o sentido não separa quem passa no ponto de quem não passa
  function anotarVeiculo(prefixo, linha, sl, destino, v, agora) {
    const antes = veiculos.get(prefixo);
    veiculos.set(prefixo, { linha, sl, destino, acessivel: v.a, visto: new Date(v.ta).getTime(), de: antes ? posicaoAgora(antes, agora) : [v.px, v.py], para: [v.px, v.py], t0: agora });
  }

  async function buscarPosicoes(rodando) {
    const vistos = new Set(), agora = Date.now();
    await Promise.all([...rodando].map(async linha => {
      const [d, c] = await Promise.all([dadosDe(linha), codigosDe(linha)]);
      await Promise.all(Object.entries(c).map(async ([sl, cl]) => {
        const destino = d.s.length > 1 ? d.s.find(s => s.sl === +sl)?.dest || '' : d.nome;
        for (const v of (await consultar('Posicao/Linha', { codigoLinha: cl })).vs || []) {
          if (agoraSP() - new Date(v.ta) > 600000) continue; // sinal de mais de 10 min atrás
          vistos.add(String(v.p));
          anotarVeiculo(String(v.p), linha, d.s.length > 1 ? +sl : 0, destino, v, agora);
        }
      }));
    }));
    for (const p of veiculos.keys()) if (!vistos.has(p)) veiculos.delete(p);
  }

  async function atualizar(forcar) {
    if (!ctx || buscando || document.hidden || !ctx.visivel() || !cfg.pontos.length) return;
    const fator = Date.now() - ultimoUso > OCIOSO_APOS ? 3 : 1;
    const vence = (id, ritmo) => {
      if (!forcar && Date.now() - (ultimas[id] || 0) < ritmo * fator) return false;
      ultimas[id] = Date.now();
      return true;
    };
    const pontos = cfg.pontos.filter(p => vence(p.cp, p.per === periodoAgora() || !p.per ? RITMO.pontoDoPeriodo : RITMO.outroPonto));
    const posicoes = ctx.ligada() && vence('posicoes', RITMO.posicoes);
    if (!pontos.length && !posicoes) return;
    buscando = true;
    // linha fora do horário não gasta consulta, e o que sobrou dela sai da tela
    const rodando = new Set();
    for (const l of linhasUsadas()) { const d = await dadosDe(l).catch(() => null); if (!d || circula(d)) rodando.add(l); }
    for (const p of cfg.pontos) for (const [l] of p.linhas) if (!rodando.has(l)) chegadas.delete(`${p.cp}|${l}`);
    for (const [p, v] of veiculos) if (!rodando.has(v.linha)) veiculos.delete(p);
    const tarefas = pontos.map(p => buscarPrevisoes(p, rodando));
    if (posicoes) tarefas.push(buscarPosicoes(rodando));
    const falha = (await Promise.allSettled(tarefas)).find(x => x.status === 'rejected');
    erro = falha ? falha.reason.message : '';
    fonte = falha ? fonte || false : new Date(agoraSP());
    buscando = false;
    if (!escolha) renderizar();
    desenhar(Date.now());
    ctx.fontes();
    if (!enquadrado) enquadrar();
  }

  // No celular, o mapa abre no seu ponto da hora com os dois próximos ônibus à vista
  let enquadrado = false;
  function enquadrar() {
    enquadrado = true;
    const p = cfg.pontos.find(x => x.per === periodoAgora()) || cfg.pontos[0];
    if (!p || !ctx.enquadrarSozinho()) return;
    const vem = p.linhas.flatMap(([l]) => chegadas.get(`${p.cp}|${l}`) || []).sort((a, b) => minutosAte(a.hora) - minutosAte(b.hora))
      .map(c => veiculos.get(c.prefixo)).filter(Boolean).slice(0, 2);
    if (!vem.length) return;
    const b = new maplibregl.LngLatBounds(p.pos, p.pos);
    vem.forEach(v => b.extend(v.para));
    map.fitBounds(b, { padding: ctx.margens(), maxZoom: 14.5, duration: 900 });
  }

  // ---------------------------------------------------------- sentido e distância
  // os sentidos que interessam agora: os dos pontos deste período ou, se a linha não está neles, os de todos
  function sentidosDe(linha) {
    const de = ps => ps.flatMap(p => p.linhas.filter(l => l[0] === linha).map(l => l[1]));
    const agora = de(cfg.pontos.filter(p => !p.per || p.per === periodoAgora()));
    return new Set(agora.length ? agora : de(cfg.pontos));
  }
  const noSentido = (v, sentidos) => !v.sl || sentidos.has(v.sl);

  // Trechos do trajeto a até `raio` km de um lugar: [{ km: distância desde o início, fora }]
  function noTrajeto(s, [x, y], raio) {
    const achados = [], pts = s.pts ||= tracado(s), kx = 111.3 * Math.cos(y * Math.PI / 180), ky = 110.9;
    let km = 0, perto = null;
    for (let i = 1; i < pts.length; i++) {
      const ax = (pts[i - 1][0] - x) * kx, ay = (pts[i - 1][1] - y) * ky, dx = (pts[i][0] - x) * kx - ax, dy = (pts[i][1] - y) * ky - ay;
      const n = Math.hypot(dx, dy), f = n ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (n * n))) : 0;
      const fora = Math.hypot(ax + f * dx, ay + f * dy);
      if (fora > raio) perto = null;
      else if (!perto) achados.push(perto = { km: km + f * n, fora });
      else if (fora < perto.fora) { perto.km = km + f * n; perto.fora = fora; }
      km += n;
    }
    return achados;
  }
  // Distância pelo trajeto até o ônibus mais próximo que ainda vai passar no ponto. Onde o trajeto
  // passa duas vezes pelo mesmo lugar não dá para saber em qual das voltas ele está: fica de fora.
  function distanciaDoProximo(d, s, p) {
    if (d.s.length === 1) return null;
    const paradas = noTrajeto(s, p.pos, 0.08);
    if (paradas.length !== 1) return null;
    const faltam = [...veiculos.values()].filter(v => v.linha === d.l && v.sl === s.sl).map(v => noTrajeto(s, v.para, 0.1))
      .filter(x => x.length === 1).map(x => paradas[0].km - x[0].km).filter(km => km > 0.05);
    return faltam.length ? Math.min(...faltam) : null;
  }
  const emKm = km => km < 0.95 ? `${Math.round(km * 10) * 100} m` : `${km.toLocaleString('pt-BR', { maximumFractionDigits: 1 })} km`;

  // ---------------------------------------------------------- tabela de horários
  // As viagens depois da meia-noite são do dia anterior: o dia de operação vira às 3h.
  const VIRADA = 3;
  const horaHoje = () => { const a = new Date(), h = a.getHours(); return { h, dia: (a.getDay() + 6 - (h < VIRADA ? 1 : 0)) % 7 }; };
  const tabelaCompleta = s => s.freq.filter(Boolean).length >= 6; // em algumas linhas o GTFS traz só umas poucas horas
  // a linha roda agora, com uma hora de folga para cada lado? Sem tabela confiável, vale o dia
  function circula(d) {
    const { h, dia } = horaHoje();
    const roda = (s, x, deDia) => s.dias[deDia % 7] === '1' && (!tabelaCompleta(s) || s.freq[x % 24] > 0);
    return d.s.some(s => roda(s, h, dia) || roda(s, h + 1, h === VIRADA - 1 ? dia + 1 : dia) || roda(s, h + 23, h === VIRADA ? dia + 6 : dia));
  }

  // ---------------------------------------------------------- painel
  // o que o GTFS prevê para a linha agora, para quando não há ônibus a caminho
  function horario(d, sl, p) {
    const s = d.s.find(x => x.sl === sl) || d.s[0];
    // a rua vale mais que a tabela, e a SPTrans deixa alguns ônibus sem previsão
    const falta = distanciaDoProximo(d, s, p);
    if (falta !== null) return `a ${emKm(falta)}, sem previsão`;
    const daLinha = [...veiculos.values()].filter(v => v.linha === d.l), naRua = daLinha.filter(v => noSentido(v, new Set([sl]))).length;
    if (naRua) return `nenhum chegando · ${naRua} na rua`;
    if (daLinha.length) return 'nenhum neste sentido agora';
    if (!tabelaCompleta(s)) return 'nenhum chegando agora';
    const { h, dia: hoje } = horaHoje();
    const doDia = s.freq.map((f, x) => f && x >= VIRADA ? x : 0).filter(Boolean);
    if (s.dias[hoje] === '1' && s.freq[h]) return `previsto a cada ${s.freq[h]} min neste horário`;
    const volta = h >= VIRADA && doDia.find(x => x > h);
    if (s.dias[hoje] === '1' && volta) return `volta a circular por volta das ${volta}h`;
    for (let i = 1; i <= 7; i++) {
      const dia = (hoje + i) % 7;
      if (s.dias[dia] === '1') return `${s.dias[hoje] === '1' ? 'encerrada por hoje' : 'sem viagens hoje'} · volta ${i > 1 ? DIAS[dia] : h < VIRADA ? 'hoje' : 'amanhã'} às ${doDia[0]}h`;
    }
    return '';
  }

  // "Nome da parada · Rua Tal, 100", sem repetir quando o nome já é o endereço
  const enderecoDe = ref => ref.split(/\s*Ref\.:/)[0].trim();
  const nomeDe = p => p.end ? `${p.nome} · ${p.end}` : p.nome;
  // na linha circular, só a API sabe para que lado o ônibus está indo
  const titulo = t => t.toLowerCase().replace(/(^|[\s./(-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase()).replace(/\b(Ii|Iii)\b/g, m => m.toUpperCase()).replace(/ D([aeo]s?) /g, ' d$1 ');
  const destinoDe = (d, sl, c) => d && d.s.length > 1 ? d.s.find(s => s.sl === sl)?.dest || '' : c ? titulo(c.destino) : d?.nome || '';
  const periodoAgora = () => new Date().getHours() < 12 ? 'm' : 't';
  const emOrdem = () => [...cfg.pontos].sort((a, b) => (b.per === periodoAgora()) - (a.per === periodoAgora()));

  async function renderizar() {
    const alvo = el();
    if (!alvo || !ctx) return;
    if (escolha) return renderizarEscolha();
    if (!cfg.pontos.length) {
      alvo.innerHTML = `<div class="onibus-vazio"><strong>Seu ônibus, no seu ponto</strong>
        <p>Escolha uma linha e o ponto onde você espera. A previsão de chegada aparece aqui.</p>
        <button class="onibus-botao cheio" data-acao="adicionar">Escolher linha</button></div>`;
      return;
    }
    const dados = new Map(await Promise.all(linhasUsadas().map(async l => [l, await dadosDe(l).catch(() => null)])));
    if (escolha) return;
    alvo.innerHTML = emOrdem().map(p => {
      const linhas = p.linhas.map(([linha, sl]) => {
        const cs = (chegadas.get(`${p.cp}|${linha}`) || []).map(c => ({ ...c, min: minutosAte(c.hora) }));
        return { linha, sl, cs };
      }).sort((a, b) => (a.cs[0]?.min ?? 999) - (b.cs[0]?.min ?? 999));
      return `<section class="onibus-ponto${p.per === periodoAgora() ? ' agora' : ''}">
        <div class="onibus-topo"><button class="onibus-nome" data-acao="ver" data-cp="${p.cp}" title="Ver no mapa">${ctx.esc(nomeDe(p))}</button>
          ${editando ? `<button class="onibus-per" data-acao="periodo" data-cp="${p.cp}" title="Quando este ponto fica em primeiro">${PERIODOS[p.per]}</button>` : ''}</div>
        ${linhas.map(({ linha, sl, cs }) => {
          const d = dados.get(linha);
          const destino = destinoDe(d, sl, cs[0]);
          const quando = cs.length ? (cs[0].min < 1 ? '<strong>chegando</strong>' : `<strong>${cs[0].min}</strong> min`) : '<span class="onibus-sem">—</span>';
          const sub = cs.length > 1 ? `depois ${cs.slice(1, 3).map(c => c.min).join(' e ')} min` : cs.length ? `às ${cs[0].hora}` : fonte === null ? 'buscando…' : erro ? 'sem resposta da SPTrans' : d ? horario(d, sl, p) : '';
          return `<div class="onibus-linha">${chip(linha)}<span class="linha-txt"><span class="linha-nome">${ctx.esc(destino)}</span><span class="linha-sit">${ctx.esc(sub)}</span></span>
            ${editando ? `<button class="onibus-x" data-acao="remover" data-cp="${p.cp}" data-linha="${ctx.esc(linha)}" aria-label="Remover ${ctx.esc(linha)}">✕</button>` : `<span class="onibus-min">${quando}</span>`}</div>`;
        }).join('')}</section>`;
    }).join('') + `<div class="onibus-acoes"><button class="onibus-botao" data-acao="adicionar">+ Linha</button>
      <button class="onibus-botao" data-acao="editar">${editando ? 'Pronto' : 'Editar'}</button>
      ${editando ? '<button class="onibus-botao" data-acao="copiar" title="Link com seus pontos, para abrir em outro aparelho">Copiar link</button>' : `<span class="onibus-hora">${fonte ? ctx.hhmm(fonte) : ''}</span>`}</div>`;
  }

  async function renderizarEscolha() {
    const alvo = el();
    if (escolha.etapa === 'linha') {
      alvo.innerHTML = `<div class="onibus-busca"><button class="onibus-voltar" data-acao="cancelar" aria-label="Voltar">←</button>
        <input type="search" id="onibus-filtro" placeholder="Número ou nome da linha" autocomplete="off" aria-label="Número ou nome da linha"></div><div id="onibus-lista"></div>`;
    } else {
      alvo.innerHTML = `<div class="onibus-busca"><button class="onibus-voltar" data-acao="adicionar" aria-label="Voltar">←</button>
        <input type="search" id="onibus-filtro" placeholder="Rua ou nome do ponto" autocomplete="off" aria-label="Rua ou nome do ponto"></div>
        <p class="onibus-dica"><strong>${ctx.esc(escolha.linha)}</strong> · toque no ponto na lista ou no mapa</p><div id="onibus-lista"></div>`;
    }
    document.getElementById('onibus-filtro').addEventListener('input', e => { escolha.filtro = e.target.value; listarEscolha(); });
    if (window.matchMedia('(hover: hover)').matches) document.getElementById('onibus-filtro').focus();
    listarEscolha();
  }

  async function listarEscolha() {
    const palavras = semAcento(escolha.filtro).split(/\s+/).filter(Boolean);
    const combina = t => { const s = semAcento(t); return palavras.every(p => s.includes(p)); };
    if (escolha.etapa === 'linha') {
      const lista = document.getElementById('onibus-lista');
      try { indice ??= await fetch('dados/onibus/indice.json').then(r => r.json()); } catch (e) { lista.innerHTML = '<div class="estado">Não foi possível carregar as linhas.</div>'; return; }
      if (!escolha || escolha.etapa !== 'linha') return;
      const achadas = palavras.length ? indice.filter(([n, nome]) => combina(`${n} ${nome}`)).slice(0, 30) : [];
      document.getElementById('onibus-lista').innerHTML = achadas.map(([n, nome]) => `<button class="linha-item onibus-opcao" data-acao="linha" data-linha="${ctx.esc(n)}">
        <span class="onibus-num" style="background:var(--text-muted)">${ctx.esc(n)}</span><span class="linha-txt"><span class="linha-sit">${ctx.esc(nome)}</span></span></button>`).join('')
        || `<div class="estado">${palavras.length ? 'Nenhuma linha encontrada.' : 'Por exemplo: 875A ou Lapa'}</div>`;
      return;
    }
    const meus = new Set(cfg.pontos.map(p => p.cp)), d = escolha.dados;
    const temNela = (cp, sl) => cfg.pontos.some(p => p.cp === cp && p.linhas.some(l => l[0] === escolha.linha && l[1] === sl));
    document.getElementById('onibus-lista').innerHTML = d.s.map(s => {
      const ps = s.p.filter(p => combina(`${p[1]} ${p[2]}`)).sort((a, b) => meus.has(b[0]) - meus.has(a[0]));
      return ps.length ? `<div class="onibus-sentido">${d.s.length === 1 ? 'Circular' : 'Para ' + ctx.esc(s.dest)}</div>` + ps.map(p => `
        <button class="linha-item onibus-opcao" data-acao="ponto" data-cp="${p[0]}" data-sl="${s.sl}" ${temNela(p[0], s.sl) ? 'disabled' : ''}>
          <span class="onibus-marca">${temNela(p[0], s.sl) ? '✓' : meus.has(p[0]) ? '★' : '○'}</span><span class="linha-txt"><span class="linha-nome">${ctx.esc(p[1])}</span><span class="linha-sit">${ctx.esc(p[2])}</span></span></button>`).join('') : '';
    }).join('') || '<div class="estado">Nenhum ponto com esse nome nesta linha.</div>';
  }

  async function escolherLinha(linha) {
    try {
      escolha = { etapa: 'ponto', linha, dados: await dadosDe(linha), filtro: '' };
    } catch (e) { return ctx.aviso('Não foi possível carregar a linha'); }
    renderizarEscolha();
    desenharEscolha();
    const b = new maplibregl.LngLatBounds();
    escolha.dados.s.forEach(s => tracado(s).forEach(p => b.extend(p)));
    map.fitBounds(b, { padding: ctx.margens(), duration: 900 });
  }
  function adicionarPonto(cp, sl) {
    const p = escolha.dados.s.find(s => s.sl === sl).p.find(x => x[0] === cp);
    let ponto = cfg.pontos.find(x => x.cp === cp);
    if (!ponto) {
      // o primeiro ponto vira o da manhã e o segundo, o da tarde; dá para trocar em "Editar"
      const per = !cfg.pontos.some(x => x.per === 'm') ? 'm' : !cfg.pontos.some(x => x.per === 't') ? 't' : '';
      cfg.pontos.push(ponto = { cp, nome: p[1], end: enderecoDe(p[2]), pos: [p[3], p[4]], per, linhas: [] });
    }
    if (!ponto.linhas.some(l => l[0] === escolha.linha && l[1] === sl)) ponto.linhas.push([escolha.linha, sl]);
    guardar();
    ctx.aviso(`${escolha.linha} em ${p[1]}: adicionado`);
    listarEscolha();          // fica na lista: a mesma linha costuma ter o ponto da volta
    desenharEscolha(); desenharFixos();
    atualizar(true);
  }

  function acao(b) {
    const { acao: a, cp, linha, sl } = b.dataset, ponto = cfg.pontos.find(p => p.cp === +cp);
    if (a === 'adicionar') { escolha = { etapa: 'linha', filtro: '' }; desenharEscolha(); renderizarEscolha(); }
    else if (a === 'cancelar') { escolha = null; desenharEscolha(); renderizar(); }
    else if (a === 'linha') escolherLinha(linha);
    else if (a === 'ponto') adicionarPonto(+cp, +sl);
    else if (a === 'editar') { editando = !editando; renderizar(); }
    else if (a === 'periodo') { ponto.per = { m: 't', t: '', '': 'm' }[ponto.per]; guardar(); renderizar(); }
    else if (a === 'remover') {
      ponto.linhas = ponto.linhas.filter(l => l[0] !== linha);
      cfg.pontos = cfg.pontos.filter(p => p.linhas.length);
      const usadas = linhasUsadas();
      for (const [p, v] of veiculos) if (!usadas.includes(v.linha)) veiculos.delete(p);
      if (!cfg.pontos.length) editando = false;
      guardar(); renderizar(); desenharFixos(); desenhar(Date.now());
    }
    else if (a === 'ver') { map.flyTo({ center: ponto.pos, zoom: Math.max(map.getZoom(), 14.5), duration: 1200 }); }
    else if (a === 'copiar') {
      const url = `${location.origin}${location.pathname}#onibus=${exportar()}`;
      navigator.clipboard.writeText(url).then(() => ctx.aviso('Link copiado. Ele mostra seus pontos: não publique'), () => window.prompt('Copie o link:', url));
    }
  }

  // ---------------------------------------------------------- link entre aparelhos
  // #onibus=m<código do ponto>:<linha>.<sentido>+<linha>.<sentido>;t<código>:...  (m = manhã, t = tarde)
  const exportar = () => cfg.pontos.map(p => `${p.per}${p.cp}:${p.linhas.map(l => l.join('.')).join('+')}`).join(';');
  async function importar() {
    const m = /[#&]onibus=([^&]*)/.exec(location.hash);
    if (!m) return false;
    history.replaceState(null, '', location.pathname + location.search + location.hash.replace(m[0], m[0][0]).replace(/[#&]$/, ''));
    const pontos = [];
    for (const parte of decodeURIComponent(m[1]).split(';')) {
      const x = /^([mt]?)(\d+):(.+)$/.exec(parte);
      if (!x) continue;
      const linhas = x[3].split('+').map(l => l.split('.')).filter(l => /^[0-9A-Z]+-\d+$/.test(l[0])).map(l => [l[0], +l[1] || 1]);
      for (const l of linhas) {
        const p = await dadosDe(l[0]).then(d => d.s.find(s => s.sl === l[1])?.p.find(q => q[0] === +x[2]), () => null);
        if (!p) continue;
        let ponto = pontos.find(q => q.cp === p[0]);
        if (!ponto) pontos.push(ponto = { cp: p[0], nome: p[1], end: enderecoDe(p[2]), pos: [p[3], p[4]], per: x[1], linhas: [] });
        ponto.linhas.push(l);
      }
    }
    if (!pontos.length) return false;
    cfg = { pontos }; guardar();
    return true;
  }

  // ---------------------------------------------------------- mapa
  const colecao = features => ({ type: 'FeatureCollection', features });
  const ponto = (coordinates, properties) => ({ type: 'Feature', geometry: { type: 'Point', coordinates }, properties });

  function montar() {
    if (!ctx) return;
    map = ctx.mapa();
    const vis = ctx.ligada() ? 'visible' : 'none', fundo = ctx.css('--bg-card'), texto = ctx.css('--text-main');
    for (const id of ['onibus-rotas', 'onibus-escolha', 'onibus-pontos', 'onibus']) map.addSource(id, { type: 'geojson', data: colecao([]) });
    const largura = ['interpolate', ['linear'], ['zoom'], 10, 1.5, 15, 4];
    map.addLayer({ id: 'onibus-rotas', type: 'line', source: 'onibus-rotas', layout: { visibility: vis, 'line-join': 'round' },
      paint: { 'line-color': ['get', 'cor'], 'line-width': largura, 'line-opacity': 0.6, 'line-dasharray': [2, 1.2] } }, map.getLayer('linhas-brilho') ? 'linhas-brilho' : undefined);
    map.addLayer({ id: 'onibus-escolha-linha', type: 'line', source: 'onibus-escolha', filter: ['==', ['geometry-type'], 'LineString'], layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': ctx.css('--accent'), 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 3, 15, 6], 'line-opacity': 0.8 } });
    map.addLayer({ id: 'onibus-escolha-pontos', type: 'circle', source: 'onibus-escolha', filter: ['==', ['geometry-type'], 'Point'],
      paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 3, 15, 8], 'circle-color': fundo, 'circle-stroke-color': ctx.css('--accent'), 'circle-stroke-width': 2 } });
    map.addLayer({ id: 'onibus-pontos', type: 'circle', source: 'onibus-pontos', layout: { visibility: vis },
      paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 5, 15, 9], 'circle-color': texto, 'circle-stroke-color': fundo, 'circle-stroke-width': 3 } });
    map.addLayer({ id: 'onibus-pontos-rotulo', type: 'symbol', source: 'onibus-pontos', minzoom: 11.5, layout: { visibility: vis,
        'text-field': ['get', 'nome'], 'text-font': ['Noto Sans Regular'], 'text-size': 11.5, 'text-offset': [0, 1.2], 'text-anchor': 'top', 'text-max-width': 12 },
      paint: { 'text-color': texto, 'text-halo-color': fundo, 'text-halo-width': 1.6 } });
    // os que vão passar no seu ponto ficam maiores e com o tempo ao lado
    map.addLayer({ id: 'onibus', type: 'circle', source: 'onibus', layout: { visibility: vis, 'circle-sort-key': ['get', 'ordem'] },
      paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, ['case', ['get', 'vem'], 8, 4], 14, ['case', ['get', 'vem'], 12, 9]],
        'circle-color': ['get', 'cor'], 'circle-stroke-color': fundo, 'circle-stroke-width': 1.5, 'circle-opacity': ['case', ['get', 'vem'], 1, ['get', 'contrario'], 0.3, 0.75], 'circle-stroke-opacity': ['case', ['get', 'contrario'], 0.4, 1] } });
    map.addLayer({ id: 'onibus-icone', type: 'symbol', source: 'onibus', layout: { visibility: vis, 'icon-image': 'icone-onibus', 'icon-allow-overlap': true, 'icon-ignore-placement': true,
        'icon-size': ['interpolate', ['linear'], ['zoom'], 10, ['case', ['get', 'vem'], 0.32, 0.01], 14, ['case', ['get', 'vem'], 0.5, 0.36]] }, paint: { 'icon-color': '#ffffff', 'icon-opacity': ['case', ['get', 'contrario'], 0.5, 1] } });
    map.addLayer({ id: 'onibus-rotulo', type: 'symbol', source: 'onibus', layout: { visibility: vis,
        'text-field': ['step', ['zoom'], ['case', ['get', 'vem'], ['get', 'rotulo'], ''], 12.5, ['get', 'rotulo']], 'text-font': ['Noto Sans Regular'], 'text-size': 11,
        'text-anchor': 'left', 'text-offset': [1.3, 0], 'text-optional': true },
      paint: { 'text-opacity': ['case', ['get', 'contrario'], 0.45, 1], 'text-color': texto, 'text-halo-color': fundo, 'text-halo-width': 1.6 } });
    desenharFixos(); desenharEscolha(); desenhar(Date.now());
  }

  async function desenharFixos() {
    if (!map?.getSource('onibus-pontos')) return;
    map.getSource('onibus-pontos').setData(colecao(cfg.pontos.map(p => ponto(p.pos, { cp: p.cp, nome: p.nome }))));
    const rotas = await Promise.all(linhasUsadas().map(l => dadosDe(l).then(d => d.s.map(s => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: tracado(s) }, properties: { cor: corDe(l) } })), () => [])));
    map.getSource('onibus-rotas')?.setData(colecao(rotas.flat()));
  }
  function desenharEscolha() {
    const d = escolha?.etapa === 'ponto' ? escolha.dados : null;
    map?.getSource('onibus-escolha')?.setData(colecao(!d ? [] : [
      ...d.s.map(s => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: tracado(s) }, properties: {} })),
      ...d.s.flatMap(s => s.p.map(p => ponto([p[3], p[4]], { cp: p[0], sl: s.sl })))]));
  }
  // entre uma leitura e outra o ônibus desliza até a posição nova
  const DESLIZA = 8000;
  function posicaoAgora(v, agora) {
    const f = Math.min(1, (agora - v.t0) / DESLIZA);
    return [v.de[0] + (v.para[0] - v.de[0]) * f, v.de[1] + (v.para[1] - v.de[1]) * f];
  }
  function desenhar(agora) {
    const fonteMapa = map?.getSource('onibus');
    if (!fonteMapa) return;
    const vindo = new Map();
    const primeiro = emOrdem()[0];
    for (const [k, lista] of chegadas) for (const c of lista) {
      const cp = +k.split('|')[0], min = minutosAte(c.hora);
      if (!vindo.has(c.prefixo) || cp === primeiro?.cp) vindo.set(c.prefixo, min);
    }
    const sentidos = new Map(linhasUsadas().map(l => [l, sentidosDe(l)]));
    fonteMapa.setData(colecao([...veiculos].map(([prefixo, v]) => {
      const min = vindo.get(prefixo), vem = min !== undefined;
      return ponto(posicaoAgora(v, agora), { prefixo, cor: corDe(v.linha), vem, contrario: !vem && !noSentido(v, sentidos.get(v.linha) || new Set()), ordem: vem ? 1 : 0, rotulo: vem ? `${v.linha} · ${min < 1 ? 'chegando' : min + ' min'}` : v.linha });
    })));
  }
  function animar(agora) {
    if (veiculos.size && [...veiculos.values()].some(v => agora - v.t0 < DESLIZA + 200)) desenhar(agora);
  }

  // devolve true se o clique era de ônibus ou ponto
  function clique(e) {
    const caixa = [[e.point.x - 9, e.point.y - 9], [e.point.x + 9, e.point.y + 9]];
    const achar = id => map.getLayer(id) && map.queryRenderedFeatures(caixa, { layers: [id] })[0];
    if (escolha?.etapa === 'ponto') {
      const f = achar('onibus-escolha-pontos');
      if (f) { adicionarPonto(f.properties.cp, f.properties.sl); return true; }
      return false;
    }
    if (!ctx.ligada()) return false;
    const b = achar('onibus');
    if (b) {
      const v = veiculos.get(b.properties.prefixo);
      if (!v) return false;
      const passa = cfg.pontos.flatMap(p => p.linhas.map(([l]) => ({ p, c: (chegadas.get(`${p.cp}|${l}`) || []).find(c => c.prefixo === b.properties.prefixo) }))).filter(x => x.c);
      const seg = Math.round((agoraSP() - v.visto) / 1000);
      ctx.popup(posicaoAgora(v, Date.now()), `<div class="pop-sub">Ônibus ${ctx.esc(b.properties.prefixo)}</div>
        <div class="pop-titulo">${chip(v.linha)}</div><div class="pop-corpo">${ctx.esc(v.destino)}</div>
        ${passa.length ? `<dl class="pop-tempo">${passa.map(x => `<dt>${ctx.esc(x.p.nome)}</dt><dd>${x.c.hora}</dd>`).join('')}</dl>` : ''}
        <div class="pop-atual">${v.acessivel ? 'Acessível · ' : ''}visto há ${seg < 90 ? `${Math.max(seg, 1)} s` : `${Math.round(seg / 60)} min`} · SPTrans</div>`);
      return true;
    }
    const p = achar('onibus-pontos'), meu = p && cfg.pontos.find(x => x.cp === p.properties.cp);
    if (!meu) return false;
    ctx.popup(meu.pos, `<div class="pop-sub">Seu ponto</div><div class="pop-titulo">${ctx.esc(meu.nome)}</div>${meu.end ? `<div class="pop-corpo">${ctx.esc(meu.end)}</div>` : ''}
      <div class="pop-linhas">${meu.linhas.map(([l]) => { const cs = chegadas.get(`${meu.cp}|${l}`) || []; return `<div>${chip(l)} ${cs.length ? cs.slice(0, 3).map(c => c.hora).join(' · ') : 'sem previsão agora'}</div>`; }).join('')}</div>`);
    return true;
  }

  async function iniciar(contexto) {
    ctx = contexto; map = ctx.mapa();
    try { const g = JSON.parse(localStorage.getItem(CHAVE) || 'null'); if (Array.isArray(g?.pontos)) cfg = g; } catch (e) {}
    el().addEventListener('click', e => { const b = e.target.closest('[data-acao]'); if (b) acao(b); });
    ['pointerdown', 'keydown'].forEach(t => document.addEventListener(t, () => { ultimoUso = Date.now(); }, { passive: true }));
    const voltou = () => { if (!document.hidden) { ultimoUso = Date.now(); atualizar(); } };
    document.addEventListener('visibilitychange', voltou);
    if (await importar()) ctx.aviso('Seus pontos de ônibus foram configurados neste aparelho');
    window.addEventListener('hashchange', async () => { if (await importar()) { renderizar(); desenharFixos(); atualizar(true); } });
    renderizar(); desenharFixos();
    atualizar(true);
    setInterval(() => atualizar(), 5000);
    setInterval(() => { if (!escolha && !editando && cfg.pontos.length && !document.hidden) renderizar(); }, 20000); // os minutos andam entre as buscas
  }

  return { iniciar, montar, animar, clique, atualizar, consultar, CAMADAS, get fonte() { return fonte; }, get total() { return veiculos.size; }, get temPontos() { return cfg.pontos.length > 0; } };
})();
