// ============================================================
// CHUVA — radar do RainViewer redesenhado na GPU
// As imagens do RainViewer vêm prontas, com uma névoa bege nos ecos fracos que
// no tema escuro parece mancha de luz. Aqui cada pixel volta a ser intensidade
// (dBZ) e o mapa desenha a própria chuva: faixas nítidas por intensidade,
// deslocamento contínuo entre os quadros de 10 min e gotas caindo onde chove.
// ============================================================
window.ChuvaSP = (() => {
  const URL_API = 'https://api.rainviewer.com/public/weather-maps.json';
  // O RainViewer só serve até o zoom 7 (~550 m por pixel). Dois blocos cobrem o mapa inteiro.
  const Z = 7, X0 = 46, NX = 2, Y0 = 72, T = 512, L = T * NX, A = T, N = 2 ** Z;
  const DBZ_MAX = 75, CHOVE = 20; // abaixo de ~20 dBZ a chuva quase nunca chega ao chão
  // teste em dia seco: ?radar=dx,dy mostra sobre SP o radar de outros blocos do mundo
  const desvio = (new URLSearchParams(location.search).get('radar') || '0,0').split(',').map(Number);
  const teste = desvio.some(Boolean);

  // faixas do mapa e da legenda: [a partir de dBZ, nome, cor no escuro, cor no claro]
  const FAIXAS = [
    [15, 'garoa',       [38, 84, 150, 0.50],  [150, 190, 228, 0.55]],
    [25, 'fraca',       [45, 128, 218, 0.66], [84, 148, 214, 0.66]],
    [33, 'moderada',    [40, 190, 214, 0.76], [32, 96, 180, 0.74]],
    [40, 'forte',       [250, 204, 60, 0.82], [240, 170, 20, 0.80]],
    [47, 'muito forte', [244, 104, 50, 0.88], [222, 74, 28, 0.84]],
    [54, 'extrema',     [226, 48, 118, 0.92], [160, 20, 96, 0.88]],
  ];
  const faixaDe = dbz => [...FAIXAS].reverse().find(f => dbz >= f[0]) || null;

  // ---------- cor do RainViewer (esquema 2, "Universal Blue") -> dBZ ----------
  // pontos da tabela oficial a partir de 15 dBZ; entre eles a cor varia em linha reta
  const PONTOS = [[15, 0x88ddee], [20, 0x00a3e0], [25, 0x0077aa], [30, 0x005588], [34, 0x004768], [35, 0xffee00], [40, 0xffaa00],
    [44, 0xff8100], [45, 0xff4400], [50, 0xc10000], [54, 0x5d0000], [55, 0xffaaff], [64, 0xff4eff], [65, 0xffffff]];
  const TABELA = [];
  for (let i = 0; i < PONTOS.length - 1; i++) {
    const [d0, c0] = PONTOS[i], [d1, c1] = PONTOS[i + 1];
    for (let d = d0; d < d1; d++) {
      const f = (d - d0) / (d1 - d0), mix = s => ((c0 >> s) & 255) * (1 - f) + ((c1 >> s) & 255) * f;
      TABELA.push([d, mix(16), mix(8), mix(0)]);
    }
  }
  const memoria = new Map();
  function dbzDaCor(r, g, b, a) {
    if (a < 250) return a < 100 ? 0 : 10 + (a - 150) / 10; // a "névoa" de -10 a 14 dBZ é a única translúcida
    const k = r << 16 | g << 8 | b;
    let v = memoria.get(k);
    if (v === undefined) {
      let melhor = Infinity;
      for (const [d, cr, cg, cb] of TABELA) {
        const e = (r - cr) ** 2 + (g - cg) ** 2 + (b - cb) ** 2;
        if (e < melhor) { melhor = e; v = d; }
      }
      memoria.set(k, v);
    }
    return v;
  }

  async function baixarQuadro(base) {
    const tela = document.createElement('canvas'); tela.width = L; tela.height = A;
    const g = tela.getContext('2d', { willReadFrequently: true });
    await Promise.all(Array.from({ length: NX }, async (_, i) => {
      const r = await fetch(`${base}/${T}/${Z}/${X0 + i + desvio[0]}/${Y0 + desvio[1]}/2/0_0.png`);
      if (!r.ok) throw new Error('radar ' + r.status);
      const img = await createImageBitmap(await r.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      g.drawImage(img, i * T, 0);
    }));
    const px = g.getImageData(0, 0, L, A).data, dbz = new Uint8Array(L * A);
    for (let i = 0, j = 0; i < dbz.length; i++, j += 4)
      if (px[j + 3]) dbz[i] = Math.max(0, Math.min(255, dbzDaCor(px[j], px[j + 1], px[j + 2], px[j + 3]) * 255 / DBZ_MAX));
    return dbz;
  }

  // Deslocamento do conjunto da chuva entre dois quadros, em pixels: o que melhor
  // encaixa um no outro. Com pouca chuva não há o que medir.
  function deslocamento(a, b) {
    const pts = [];
    for (let y = 100; y < A - 24; y += 3) for (let x = 380; x < L - 24; x += 3) if (a[y * L + x] > 60) pts.push(y * L + x);
    if (pts.length < 60) return [0, 0];
    const passo = Math.max(1, Math.floor(pts.length / 2500));
    const erro = (dx, dy) => { let e = 0; for (let i = 0; i < pts.length; i += passo) e += Math.abs(a[pts[i]] - b[pts[i] + dy * L + dx]); return e; };
    const parado = erro(0, 0);
    let m = [0, 0, parado];
    const tentar = (dx, dy) => { const e = erro(dx, dy); if (e < m[2]) m = [dx, dy, e]; };
    for (let dy = -20; dy <= 20; dy += 4) for (let dx = -20; dx <= 20; dx += 4) tentar(dx, dy);
    const [cx, cy] = m;
    for (let dy = cy - 3; dy <= cy + 3; dy++) for (let dx = cx - 3; dx <= cx + 3; dx++) tentar(dx, dy);
    return m[2] < parado * 0.93 ? [m[0], m[1]] : [0, 0];
  }

  // ---------- quadros ----------
  let quadros = []; // { tempo, chave, dbz, medido, mov (deslocamento até o próximo), chove }
  async function carregar() {
    const r = await fetch(URL_API);
    if (!r.ok) throw new Error('radar ' + r.status);
    const d = await r.json();
    const guardados = new Map(quadros.map(q => [q.chave, q]));
    const lista = await Promise.all((d.radar?.past || []).map(async q => {
      if (guardados.has(q.path)) return guardados.get(q.path);
      try {
        const dbz = await baixarQuadro(d.host + q.path);
        return { tempo: new Date(q.time * 1000), chave: q.path, dbz, medido: null, mov: [0, 0], chove: dbz.some(v => v > CHOVE * 255 / DBZ_MAX) };
      } catch (e) { return null; } // um quadro que falha não derruba os outros
    }));
    const novos = lista.filter(Boolean);
    if (!novos.length) throw new Error('radar sem quadros');
    novos.forEach((q, i) => { if (novos[i + 1] && !q.medido) q.medido = deslocamento(q.dbz, novos[i + 1].dbz); });
    // a medida de um par isolado oscila; a mediana dos vizinhos dá um vento estável
    const mediana = v => v.sort((a, b) => a - b)[v.length >> 1] || 0;
    novos.forEach((q, i) => {
      const perto = novos.slice(Math.max(0, i - 2), i + 3).map(x => x.medido).filter(Boolean);
      q.mov = [0, 1].map(k => mediana(perto.map(m => m[k])));
    });
    const mudou = novos[novos.length - 1].chave !== quadros[quadros.length - 1]?.chave || novos.length !== quadros.length;
    quadros = novos;
    return mudou;
  }

  // ---------- consultas ----------
  const pxDe = (lon, lat) => [((lon + 180) / 360 * N - X0) * T, ((1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * N - Y0) * T];
  const lonLatDe = (x, y) => [(x / T + X0) / N * 360 - 180, Math.atan(Math.sinh(Math.PI * (1 - 2 * (y / T + Y0) / N))) * 180 / Math.PI];
  // células do radar dentro de um conjunto de polígonos
  function celulasDe(poligonos, dentro) {
    const cs = [];
    for (const p of poligonos) {
      const px = p[0].map(([lon, lat]) => pxDe(lon, lat)), xs = px.map(q => q[0]), ys = px.map(q => q[1]);
      for (let y = Math.floor(Math.min(...ys)); y <= Math.max(...ys); y++)
        for (let x = Math.floor(Math.min(...xs)); x <= Math.max(...xs); x++)
          if (x >= 0 && y >= 0 && x < L && y < A && dentro([x + 0.5, y + 0.5], px)) cs.push(y * L + x);
    }
    return cs;
  }
  // dBZ numa lista de células do quadro mais recente; o 2º maior descarta um pixel solto
  function dbzEm(celulas) {
    const q = quadros[quadros.length - 1];
    if (!q || !celulas.length) return 0;
    const v = celulas.map(i => q.dbz[i]).sort((a, b) => b - a);
    return v[Math.min(1, v.length - 1)] * DBZ_MAX / 255;
  }
  // maior dBZ num ponto nos últimos 20 min (3 quadros), para um aviso não piscar entre leituras;
  // um pixel forte sem nenhum vizinho parecido é ruído
  function dbzNoPonto(lon, lat) {
    const [x, y] = pxDe(lon, lat).map(Math.floor), i = y * L + x;
    if (x < 1 || y < 1 || x >= L - 1 || y >= A - 1) return 0;
    return Math.max(0, ...quadros.slice(-3).map(({ dbz: d }) => Math.min(d[i], Math.max(d[i - 1], d[i + 1], d[i - L], d[i + L])))) * DBZ_MAX / 255;
  }
  const ROSA = ['norte', 'nordeste', 'leste', 'sudeste', 'sul', 'sudoeste', 'oeste', 'noroeste'];
  // chuva de verdade (>= 25 dBZ, com vizinhos) mais próxima de um ponto, até maxKm
  function maisProxima(lon, lat, maxKm = 100) {
    const q = quadros[quadros.length - 1];
    if (!q) return null;
    const [cx, cy] = pxDe(lon, lat), kmPx = 40075 * Math.cos(lat * Math.PI / 180) / (N * T), r = Math.ceil(maxKm / kmPx);
    const min = 25 * 255 / DBZ_MAX;
    let m = null;
    for (let y = Math.max(1, Math.floor(cy - r)); y < Math.min(A - 1, cy + r); y++)
      for (let x = Math.max(1, Math.floor(cx - r)); x < Math.min(L - 1, cx + r); x++) {
        const i = y * L + x;
        if (q.dbz[i] < min) continue;
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        if (d > r || (m && d >= m.d)) continue;
        if ((q.dbz[i - 1] >= min) + (q.dbz[i + 1] >= min) + (q.dbz[i - L] >= min) + (q.dbz[i + L] >= min) < 2) continue;
        m = { d, x, y };
      }
    if (!m) return null;
    const graus = (Math.atan2(m.x + 0.5 - cx, cy - m.y - 0.5) * 180 / Math.PI + 360) % 360;
    return { km: m.d * kmPx, rumo: ROSA[Math.round(graus / 45) % 8], pos: lonLatDe(m.x + 0.5, m.y + 0.5) };
  }

  // ---------- desenho ----------
  const VERT = `#version 300 es
    uniform mat4 u_matriz; uniform vec4 u_area; in vec2 a_pos; out vec2 v_uv;
    void main() { v_uv = a_pos; gl_Position = u_matriz * vec4(mix(u_area.xy, u_area.zw, a_pos), 0.0, 1.0); }`;
  const FRAG = `#version 300 es
    precision highp float;
    uniform sampler2D u_a, u_b; uniform float u_f, u_t, u_px, u_gotas, u_escuro, u_opacidade;
    uniform vec2 u_mov; uniform float u_lim[6]; uniform vec4 u_cor[6];
    in vec2 v_uv; out vec4 saida;
    const vec2 TAM = vec2(${L}.0, ${A}.0);
    // interpolação bicúbica (B-spline) em 4 leituras: contornos lisos em qualquer zoom
    float ler(sampler2D t, vec2 uv) {
      vec2 p = uv * TAM - 0.5, f = fract(p); p -= f;
      vec2 f2 = f * f, f3 = f2 * f;
      vec2 w0 = (1.0 - 3.0 * f + 3.0 * f2 - f3) / 6.0, w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
      vec2 w3 = f3 / 6.0, w2 = 1.0 - w0 - w1 - w3, s0 = w0 + w1, s1 = w2 + w3;
      vec2 a = (p - 0.5 + w1 / s0) / TAM, b = (p + 1.5 + w3 / s1) / TAM;
      return s0.y * (s0.x * texture(t, a).r + s1.x * texture(t, vec2(b.x, a.y)).r)
           + s1.y * (s0.x * texture(t, vec2(a.x, b.y)).r + s1.x * texture(t, b).r);
    }
    float acaso(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
    // um plano de gotas: riscos inclinados, cada coluna com ritmo próprio
    float gotas(vec2 p, float larg, float alt, float vel, float densidade) {
      p.x += p.y * 0.18;
      float col = floor(p.x / larg), h = acaso(vec2(col, 7.0));
      float y = p.y / alt + u_t * vel * (0.8 + 0.4 * h) + h * 17.0;
      float viva = step(acaso(vec2(col, floor(y))), densidade), fy = fract(y), x = abs(fract(p.x / larg) - 0.5) * larg;
      return viva * smoothstep(1.0, 0.35, x) * smoothstep(0.0, 0.05, fy) * smoothstep(0.42, 0.05, fy);
    }
    void main() {
      // cada quadro anda na direção da chuva enquanto um dá lugar ao outro
      float d = mix(ler(u_a, v_uv - u_mov * u_f), ler(u_b, v_uv + u_mov * (1.0 - u_f)), u_f) * ${DBZ_MAX}.0;
      float borda = smoothstep(u_lim[0] - 1.5, u_lim[0] + 1.5, d);
      if (borda <= 0.0) { saida = vec4(0.0); return; }
      vec4 c = u_cor[0];
      for (int i = 1; i < 6; i++) c = mix(c, u_cor[i], smoothstep(u_lim[i] - 1.2, u_lim[i] + 1.2, d));
      float alfa = c.a * borda * u_opacidade;
      vec3 cor = c.rgb;
      if (u_gotas > 0.5) {
        vec2 p = gl_FragCoord.xy / u_px;
        float dens = smoothstep(18.0, 50.0, d) * 0.75 + 0.06 * step(18.0, d);
        float g = max(gotas(p, 9.0, 46.0, 2.6, dens), 0.6 * gotas(p + 40.0, 6.0, 30.0, 1.9, dens)) * borda;
        cor = mix(cor, u_escuro > 0.5 ? vec3(0.90, 0.96, 1.0) : vec3(1.0), g * 0.62);
        alfa = max(alfa, g * 0.5 * u_opacidade);
      }
      saida = vec4(cor * alfa, alfa);
    }`;

  // Camada própria do MapLibre. `posicao()` devolve o quadro atual, com fração.
  function camada({ id, posicao, escuro, opacidade = 1 }) {
    let gl, prog, buf, u = {}, texturas = new Map();
    const compilar = (tipo, fonte) => {
      const s = gl.createShader(tipo); gl.shaderSource(s, fonte); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const textura = q => {
      let t = texturas.get(q.chave);
      if (t) return t;
      t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, L, A, 0, gl.RED, gl.UNSIGNED_BYTE, q.dbz);
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]])
        gl.texParameteri(gl.TEXTURE_2D, k, v);
      texturas.set(q.chave, t);
      return t;
    };
    const semMovimento = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    return {
      id, type: 'custom', renderingMode: '2d',
      onAdd(_, contexto) {
        gl = contexto;
        prog = gl.createProgram();
        gl.attachShader(prog, compilar(gl.VERTEX_SHADER, VERT));
        gl.attachShader(prog, compilar(gl.FRAGMENT_SHADER, FRAG));
        gl.linkProgram(prog);
        for (const n of ['u_matriz', 'u_area', 'u_a', 'u_b', 'u_f', 'u_t', 'u_px', 'u_gotas', 'u_escuro', 'u_opacidade', 'u_mov', 'u_lim', 'u_cor']) u[n] = gl.getUniformLocation(prog, n);
        buf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
      },
      onRemove() {
        texturas.forEach(t => gl.deleteTexture(t)); texturas.clear();
        gl.deleteBuffer(buf); gl.deleteProgram(prog);
      },
      render(_, args) {
        if (!quadros.length) return;
        const p = Math.max(0, Math.min(posicao(), quadros.length - 1)), i = Math.floor(p), f = p - i;
        const qa = quadros[i], qb = quadros[Math.min(i + 1, quadros.length - 1)];
        if (!qa.chove && !qb.chove) return;
        const vivas = new Set(quadros.map(q => q.chave));
        for (const [k, t] of texturas) if (!vivas.has(k)) { gl.deleteTexture(t); texturas.delete(k); }
        gl.useProgram(prog);
        gl.activeTexture(gl.TEXTURE1); const tb = textura(qb); gl.bindTexture(gl.TEXTURE_2D, tb);
        gl.activeTexture(gl.TEXTURE0); const ta = textura(qa); gl.bindTexture(gl.TEXTURE_2D, ta);
        gl.uniform1i(u.u_a, 0); gl.uniform1i(u.u_b, 1);
        gl.uniformMatrix4fv(u.u_matriz, false, args.defaultProjectionData.mainMatrix);
        gl.uniform4f(u.u_area, X0 / N, Y0 / N, (X0 + NX) / N, (Y0 + 1) / N);
        const mov = qa.mov;
        gl.uniform2f(u.u_mov, mov[0] / L, mov[1] / A);
        gl.uniform1f(u.u_f, f);
        gl.uniform1f(u.u_t, (performance.now() / 1000) % 600);
        gl.uniform1f(u.u_px, window.devicePixelRatio || 1);
        gl.uniform1f(u.u_gotas, semMovimento ? 0 : 1);
        gl.uniform1f(u.u_escuro, escuro() ? 1 : 0);
        gl.uniform1f(u.u_opacidade, opacidade);
        gl.uniform1fv(u.u_lim, FAIXAS.map(x => x[0]));
        gl.uniform4fv(u.u_cor, FAIXAS.flatMap(x => { const c = x[escuro() ? 2 : 3]; return [c[0] / 255, c[1] / 255, c[2] / 255, c[3]]; }));
        gl.bindVertexArray(null);
        const loc = gl.getAttribLocation(prog, 'a_pos');
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
        gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      },
    };
  }

  return { carregar, camada, celulasDe, dbzEm, dbzNoPonto, maisProxima, faixaDe, FAIXAS, CHOVE, teste, get quadros() { return quadros; } };
})();
