// ============================================================
// TEMPO REAL — o menu das camadas ao vivo, irmão do menu do Atlas (atlas.js).
// Cada camada aparece com o símbolo que usa no mapa, a hora do dado e, quando precisa,
// a legenda. Só no navegador do computador: no celular ficam os botões da aba "Mapa".
// ============================================================
window.VivoSP = (() => {
  const CHAVE = 'monitor-sp-mapa-vivo';
  const VELHO_MS = 3600000;       // passado disso, a fonte está parada, mesmo sem dar erro
  const svg = miolo => `<svg viewBox="0 0 20 20" aria-hidden="true">${miolo}</svg>`;
  const SIMBOLOS = {
    radar: svg('<path class="v-chuva" d="M3 12c-1-5 4-9 8-8 5 0 7 5 5 9-2 5-11 5-13-1z"/><path class="v-chuva" d="M7 12c0-3 3-5 5-4s2 5 0 6-5 0-5-2z"/>'),
    linhas: svg('<path d="M2 14H8L13 6H18" fill="none" stroke="#0455a1" stroke-width="3"/><circle class="v-estacao" cx="10.5" cy="10" r="2.6"/>'),
    onibus: svg('<circle class="v-onibus" cx="10" cy="10" r="8"/><path class="v-fundo" fill-rule="evenodd" d="M6 6.5A1.5 1.5 0 0 1 7.5 5h5A1.5 1.5 0 0 1 14 6.5V13h-1v1.5h-1.5V13h-3v1.5H7V13H6zM7.3 7v3h5.4V7z"/>'),
    transito: svg('<path class="v-lento" d="M2 7.5h16"/><path class="v-medio" d="M2 12.5h16"/>'),
    energia: svg('<circle class="v-energia" cx="10" cy="10" r="7.5"/><path class="v-raio" d="M11.5 4.5 6.5 11h3l-1 4.5 5-6.5h-3z"/>'),
    alagamentos: svg('<circle class="v-alaga" cx="10" cy="10" r="8"/><path class="v-ondas" d="M5 8c2-2 3-2 5 0s3 2 5 0M5 12.5c2-2 3-2 5 0s3 2 5 0"/>'),
    avioes: svg('<path class="v-texto" d="M10 1 11.1 3v4.3l7.3 4v1.8l-7.3-2-.3 4.6 2.6 1.9v1.4L10 18l-3.4 1v-1.4l2.6-1.9-.3-4.6-7.3 2v-1.8l7.3-4V3z"/>'),
    noticias: svg('<rect class="v-noticia" x="3" y="3" width="14" height="14" rx="3.5"/><path class="v-tracos" d="M6 7h8M6 10h8M6 13h5"/>'),
    distritos: svg('<path class="v-distrito" d="M4 5l7-2 6 5-2 8-9 1-3-6z"/>'),
  };
  const NOMES = {
    radar: 'Radar de chuva', linhas: 'Metrô e trens', onibus: 'Ônibus', transito: 'Trânsito', energia: 'Falta de luz',
    alagamentos: 'Alagamentos', avioes: 'Aviões', noticias: 'Notícias', distritos: 'Zonas e distritos',
  };
  // o que as cores e os tamanhos querem dizer; radar e metrô já se explicam na tela
  const LEGENDAS = {
    transito: '<div class="atlas-escala"><span><i class="f-lento"></i>até 14</span><span><i class="f-medio"></i>15 a 19</span><span><i class="f-livre"></i>20 ou mais</span></div><p>km/h dos ônibus, com as paradas. De longe, só o que está lento.</p>',
    energia: '<p><i class="v-pontinho"></i>até 199 clientes; raio, 200 ou mais</p>',
    alagamentos: '<p>De perto, mostra os pontos que costumam alagar.</p>',
    distritos: '<p>De longe, as zonas; de perto, os distritos.</p>',
  };

  const $ = id => document.getElementById(id);
  const parada = q => q === false || (q && Date.now() - q > VELHO_MS);
  let app = null;

  function iniciar(opcoes) {
    app = opcoes;
    $('vivo-camadas').innerHTML = Object.entries(NOMES).map(([k, nome]) => `<div class="vivo-item">
      <label><input type="checkbox" value="${k}"><span class="vivo-simbolo">${SIMBOLOS[k]}</span><span>${nome}</span><small id="vivo-${k}"></small></label>
      ${LEGENDAS[k] ? `<div class="vivo-legenda atlas-legenda">${LEGENDAS[k]}</div>` : ''}</div>`).join('');
    $('vivo-camadas').addEventListener('change', e => app.trocar(e.target.value));
    const abrir = sim => {
      $('vivo-corpo').hidden = !sim;
      $('vivo-abrir').setAttribute('aria-expanded', sim);
      try { localStorage.setItem(CHAVE, sim ? '1' : ''); } catch (e) {}
    };
    let aberto = false;
    try { aberto = localStorage.getItem(CHAVE) === '1'; } catch (e) {}
    abrir(aberto);
    // um menu aberto por vez, para sobrar mapa: abrir um recolhe o outro
    $('vivo-abrir').addEventListener('click', () => {
      abrir($('vivo-corpo').hidden);
      if (!$('vivo-corpo').hidden && !$('atlas-corpo').hidden) $('atlas-abrir').click();
    });
    // espera o próprio Atlas abrir ou fechar antes de olhar
    $('atlas-abrir').addEventListener('click', () => setTimeout(() => { if (!$('atlas-corpo').hidden) abrir(false); }));
  }

  // camadas: quais estão ligadas; fontes: camada -> [[nome da fonte, hora, nota]]
  // (hora: Date, false quando falhou, null enquanto carrega)
  function atualizar(camadas, fontes) {
    if (!app) return;
    const todas = Object.keys(NOMES), falhas = [];
    $('vivo-atual').textContent = `${todas.filter(k => camadas[k]).length} de ${todas.length}`;
    document.querySelectorAll('#vivo-camadas input').forEach(c => { c.checked = !!camadas[c.value]; });
    todas.forEach(k => {
      const lista = (camadas[k] && fontes[k]) || [], ruins = lista.filter(f => parada(f[1]));
      falhas.push(...ruins.map(f => f[1] ? `${f[0]} (parou às ${app.hhmm(f[1])})` : f[0]));
      const horas = lista.map(f => f[1]).filter(Boolean), nota = lista.map(f => f[2]).find(x => x != null);
      const el = $('vivo-' + k);
      el.classList.toggle('parada', ruins.length > 0);
      if (ruins.length) el.textContent = 'sem resposta';
      else if (horas.length) el.textContent = (nota != null ? `${nota} · ` : '') + app.hhmm(new Date(Math.min(...horas))); // com duas fontes, a mais antiga
      else el.textContent = nota ?? (lista.length ? '…' : '');
    });
    $('vivo-falhas').hidden = !falhas.length;
    $('vivo-falhas').textContent = falhas.length ? `Sem resposta agora: ${falhas.join(', ')}` : '';
  }

  return { iniciar, atualizar };
})();
