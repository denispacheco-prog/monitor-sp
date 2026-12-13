// Ponte entre o Monitor SP e a API Olho Vivo da SPTrans (Google Apps Script).
// A chave fica em Configurações do projeto > Propriedades do script > SPTRANS_TOKEN.
// Nunca escreva a chave neste arquivo: o repositório é público.
const API = 'https://api.olhovivo.sptrans.com.br/v2.1';
// Só estas consultas são aceitas: [parâmetros, segundos guardados em cache]
const CONSULTAS = {
  'Linha/Buscar': [['termosBusca'], 21600],
  'Parada/BuscarParadasPorLinha': [['codigoLinha'], 21600],
  'Posicao/Linha': [['codigoLinha'], 15],
  'Previsao': [['codigoParada', 'codigoLinha'], 15],
};

function doGet(e) {
  const p = (e && e.parameter) || {};
  const consulta = CONSULTAS[p.consulta];
  if (!consulta) return responder({ erro: 'consulta desconhecida' });
  if (consulta[0].some(n => !/^[\p{L}\d .-]{1,40}$/u.test(p[n] || ''))) return responder({ erro: 'parâmetro inválido' });
  const caminho = '/' + p.consulta + '?' + consulta[0].map(n => n + '=' + encodeURIComponent(p[n])).join('&');
  const cache = CacheService.getScriptCache();
  const guardado = cache.get(caminho);
  if (guardado) return responder(JSON.parse(guardado));
  try {
    const dados = buscar(caminho);
    const texto = JSON.stringify(dados);
    if (texto.length < 90000) cache.put(caminho, texto, consulta[1]);
    return responder(dados);
  } catch (erro) {
    return responder({ erro: erro.message });
  }
}

function buscar(caminho) {
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    const r = UrlFetchApp.fetch(API + caminho, { headers: { Cookie: entrar(tentativa > 0) }, muteHttpExceptions: true });
    if (r.getResponseCode() === 200) return JSON.parse(r.getContentText());
    if (r.getResponseCode() !== 401) throw new Error('SPTrans respondeu ' + r.getResponseCode());
  }
  throw new Error('SPTrans recusou o acesso');
}

// Entra com a chave e guarda a sessão por 10 minutos
function entrar(denovo) {
  const cache = CacheService.getScriptCache();
  const sessao = !denovo && cache.get('sessao');
  if (sessao) return sessao;
  const chave = PropertiesService.getScriptProperties().getProperty('SPTRANS_TOKEN');
  if (!chave) throw new Error('falta a propriedade SPTRANS_TOKEN');
  const r = UrlFetchApp.fetch(API + '/Login/Autenticar?token=' + encodeURIComponent(chave.trim()), { method: 'post', payload: '', muteHttpExceptions: true });
  const resposta = r.getContentText().trim();
  if (resposta === 'false') throw new Error('a SPTrans não reconhece esta chave (' + chave.trim().length + ' caracteres)');
  if (resposta !== 'true') throw new Error('login da SPTrans falhou: HTTP ' + r.getResponseCode() + ' ' + resposta.slice(0, 120));
  const cookie = [].concat(r.getAllHeaders()['Set-Cookie'] || []).map(c => c.split(';')[0]).join('; ');
  cache.put('sessao', cookie, 600);
  return cookie;
}

function responder(dados) {
  return ContentService.createTextOutput(JSON.stringify(dados)).setMimeType(ContentService.MimeType.JSON);
}
