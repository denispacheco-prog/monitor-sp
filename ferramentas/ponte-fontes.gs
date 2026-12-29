// Ponte entre os projetos (Monitor SP, Fox e Monitor USP) e os sites que não deixam o navegador
// ler os dados direto (Google Apps Script). Uso: .../exec?feed=<endereço>
// Publicar: Implantar > Nova implantação > App da Web; executar como "Eu"; acesso "Qualquer pessoa".
// Para mudar o código sem mudar o endereço: Implantar > Gerenciar implantações > editar > Nova versão.
// Só estes endereços são aceitos: [começo do endereço, segundos guardados em cache]
const FONTES = [
  // Monitor SP e Fox
  ['https://www.metro.sp.gov.br/wp-content/themes/metrosp/direto-metro.php', 120],
  ['https://api.cptm.sp.gov.br/AppCPTM/v1/Linhas/ObterStatus', 120],
  ['https://www.triviatrens.com.br/helper/', 120],
  ['https://www.enel.com.br/pt-saopaulo/Informativos/mapa-falta-de-luz.html', 240],
  ['https://www.cgesp.org/v3/alagamentos.jsp', 240],
  ['https://opendata.adsb.fi/api/v2/', 30],
  ['https://api.adsb.lol/v2/', 30],
  // Monitor USP
  ['https://adusp.org.br/feed/', 1800],
  ['https://agencia.fapesp.br/rss', 1800],
  ['https://agenciabrasil.ebc.com.br/rss/', 1800],
  ['https://jornal.usp.br/feed/', 1800],
  ['https://news.google.com/rss/', 1800],
  ['https://www.google.com/alerts/feeds/', 1800],
  ['https://www.reddit.com/r/usp/.rss', 1800],
  ['https://www.sintusp.org.br/feed/', 1800],
];

function doGet(e) {
  const url = String((e && e.parameter && e.parameter.feed) || '');
  const fonte = FONTES.filter(f => url.indexOf(f[0]) === 0)[0];
  if (!fonte) return responder('endereço não permitido');
  const cache = CacheService.getScriptCache(), chave = chaveDe(url);
  const guardado = cache.get(chave);
  if (guardado) return responder(abrir(guardado));
  const r = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  const texto = r.getContentText('UTF-8');
  if (r.getResponseCode() === 200) {
    const pacote = fechar(texto);
    if (pacote.length < 100000) cache.put(chave, pacote, fonte[1]);   // limite do Google por item
  }
  return responder(texto);
}

// O "t=" no fim do endereço só serve para driblar caches: não separa um pedido do outro
function chaveDe(url) {
  return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, url.replace(/[?&]t=\d+$/, '')));
}
function fechar(texto) {
  return Utilities.base64Encode(Utilities.gzip(Utilities.newBlob(texto, 'text/plain')).getBytes());
}
function abrir(pacote) {
  return Utilities.ungzip(Utilities.newBlob(Utilities.base64Decode(pacote), 'application/x-gzip')).getDataAsString('UTF-8');
}
function responder(texto) {
  return ContentService.createTextOutput(texto).setMimeType(ContentService.MimeType.TEXT);
}
