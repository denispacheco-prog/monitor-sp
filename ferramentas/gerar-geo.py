"""Gera os GeoJSON estáticos do mapa a partir do OpenStreetMap (Overpass).

    python ferramentas/gerar-geo.py          (tudo)
    python ferramentas/gerar-geo.py --vias   (só as ruas e avenidas do lugares.json)
    python ferramentas/gerar-geo.py --linha 6   (só uma linha; as outras ficam como estão)

Saída em dados/: linhas.geojson (metrô, monotrilho e trens), estacoes.geojson,
distritos.geojson (os 96 distritos do município) e lugares.json (o dicionário
de nomes que o mapa procura nas notícias). Só precisa rodar de novo quando uma
linha ou estação nova abrir. Dados © colaboradores do OpenStreetMap (ODbL).
"""
import json
import re
import math
import os
import sys
import time
import urllib.parse
import urllib.request

SERVIDORES = [
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass-api.de/api/interpreter",
]
RAIZ = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SAIDA = os.path.join(RAIZ, "dados")

# Uma relação (um sentido) por trecho; cores oficiais do Metrô e da CPTM.
LINHAS = {
    "1":  {"nome": "Azul",      "cor": "#171796", "rel": [2144052]},
    "2":  {"nome": "Verde",     "cor": "#007a5e", "rel": [3619669]},
    "3":  {"nome": "Vermelha",  "cor": "#ed2e38", "rel": [419274]},
    "4":  {"nome": "Amarela",   "cor": "#fcc540", "rel": [419281]},
    "5":  {"nome": "Lilás",     "cor": "#76509b", "rel": [419266]},
    "6":  {"nome": "Laranja",   "cor": "#f96815", "rel": [21066133]},  # só o trecho aberto; repetir quando abrir estação
    "7":  {"nome": "Rubi",      "cor": "#a8034f", "rel": [2557150]},
    "8":  {"nome": "Diamante",  "cor": "#97a098", "rel": [419297, 2108731]},
    "9":  {"nome": "Esmeralda", "cor": "#01a9a7", "rel": [2183694]},
    "10": {"nome": "Turquesa",  "cor": "#049fc3", "rel": [420129]},
    "11": {"nome": "Coral",     "cor": "#f68368", "rel": [2875657]},
    "12": {"nome": "Safira",    "cor": "#133c8d", "rel": [2877631]},
    "13": {"nome": "Jade",      "cor": "#00b352", "rel": [14093037]},
    "15": {"nome": "Prata",     "cor": "#8f8f8c", "rel": [5887353]},
    "17": {"nome": "Ouro",      "cor": "#d58405", "rel": [20402218]},
}


def overpass(consulta, arquivo_local=None):
    if arquivo_local:
        with open(arquivo_local, encoding="utf8") as f:
            return json.load(f)
    corpo = urllib.parse.urlencode({"data": consulta}).encode()
    for tentativa in range(6):
        for url in SERVIDORES:
            try:
                req = urllib.request.Request(url, data=corpo, headers={"User-Agent": "monitor-sp-geo"})
                with urllib.request.urlopen(req, timeout=300) as r:
                    texto = r.read().decode("utf8")
                if texto.lstrip().startswith("{") and '"remark"' not in texto[:2000]:
                    return json.loads(texto)
            except Exception as e:  # servidor ocupado: tenta o próximo
                print(f"  {url}: {e}", file=sys.stderr)
        time.sleep(20 * (tentativa + 1))
    sys.exit("Overpass indisponível; tente mais tarde.")


def simplificar(pts, tol):
    """Douglas-Peucker em graus; suficiente para a escala de uma cidade."""
    if len(pts) < 3:
        return pts
    def dist(p, a, b):
        (x, y), (x1, y1), (x2, y2) = p, a, b
        dx, dy = x2 - x1, y2 - y1
        if dx == 0 and dy == 0:
            return math.hypot(x - x1, y - y1)
        t = max(0, min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)))
        return math.hypot(x - (x1 + t * dx), y - (y1 + t * dy))
    manter = [False] * len(pts)
    manter[0] = manter[-1] = True
    pilha = [(0, len(pts) - 1)]
    while pilha:
        i, j = pilha.pop()
        dmax, k = 0, None
        for m in range(i + 1, j):
            d = dist(pts[m], pts[i], pts[j])
            if d > dmax:
                dmax, k = d, m
        if k is not None and dmax > tol:
            manter[k] = True
            pilha += [(i, k), (k, j)]
    return [p for p, ok in zip(pts, manter) if ok]


def arred(pts):
    return [[round(x, 5), round(y, 5)] for x, y in pts]


def unir_aneis(segmentos):
    """Junta os trechos de contorno (ways) em anéis fechados."""
    restantes = [list(s) for s in segmentos if len(s) > 1]
    aneis = []
    while restantes:
        anel = restantes.pop(0)
        mudou = True
        while anel[0] != anel[-1] and mudou:
            mudou = False
            for i, s in enumerate(restantes):
                if s[0] == anel[-1]:
                    anel += s[1:]
                elif s[-1] == anel[-1]:
                    anel += s[::-1][1:]
                elif s[-1] == anel[0]:
                    anel = s[:-1] + anel
                elif s[0] == anel[0]:
                    anel = s[::-1][:-1] + anel
                else:
                    continue
                restantes.pop(i)
                mudou = True
                break
        if anel[0] == anel[-1] and len(anel) >= 4:
            aneis.append(anel)
    return aneis


def area_centroide(anel):
    a = cx = cy = 0
    for (x1, y1), (x2, y2) in zip(anel, anel[1:]):
        f = x1 * y2 - x2 * y1
        a += f
        cx += (x1 + x2) * f
        cy += (y1 + y2) * f
    if a == 0:
        return 0, anel[0]
    return abs(a / 2), [cx / (3 * a), cy / (3 * a)]


# Estações vizinhas com o mesmo nome, mas ainda sem ligação: ficam em pontos separados.
# A Água Branca da Linha 6 só terá transferência para a Linha 7 no fim de 2027.
SEM_LIGACAO = {("6", "água branca")}


def gerar_linhas(local=None, so=None):
    alvo = {so: LINHAS[so]} if so else LINHAS
    ids = ",".join(str(r) for l in alvo.values() for r in l["rel"])
    dados = overpass(f"[out:json][timeout:180];relation(id:{ids});out geom;", local)
    por_rel = {e["id"]: e for e in dados["elements"]}
    linhas, estacoes = [], {}
    for num, info in alvo.items():
        trechos = []
        for rid in info["rel"]:
            rel = por_rel[rid]
            for m in rel["members"]:
                if m["type"] == "way" and m.get("role", "") == "" and "geometry" in m:
                    pts = [(g["lon"], g["lat"]) for g in m["geometry"]]
                    trechos.append(arred(simplificar(pts, 0.00003)))
        linhas.append({
            "type": "Feature",
            "properties": {"linha": num, "nome": info["nome"], "cor": info["cor"]},
            "geometry": {"type": "MultiLineString", "coordinates": trechos},
        })
    # paradas: precisa das tags dos nós, que o "out geom" da relação não traz
    nos = overpass(f"[out:json][timeout:180];relation(id:{ids});node(r:\"stop\");out;"
                   f"relation(id:{ids});node(r:\"stop_entry_only\");out;relation(id:{ids});node(r:\"stop_exit_only\");out;")
    nos_por_id = {e["id"]: e for e in nos["elements"]}
    for num, info in alvo.items():
        for rid in info["rel"]:
            for m in por_rel[rid]["members"]:
                if m["type"] != "node" or not m.get("role", "").startswith("stop"):
                    continue
                no = nos_por_id.get(m["ref"])
                if not no:
                    continue
                nome = no.get("tags", {}).get("name", "").strip()
                for prefixo in ("Estação ", "Terminal "):
                    if nome.startswith(prefixo):
                        nome = nome[len(prefixo):]
                if not nome:
                    continue
                chave = re.sub(r"\s*[-–]\s*", "-", nome.lower())
                if (num, chave) in SEM_LIGACAO:
                    chave += " " + num
                est = estacoes.setdefault(chave, {"nome": nome, "linhas": [], "pts": []})
                if num not in est["linhas"]:
                    est["linhas"].append(num)
                est["pts"].append((no["lon"], no["lat"]))
    feats = []
    for est in estacoes.values():
        x = sum(p[0] for p in est["pts"]) / len(est["pts"])
        y = sum(p[1] for p in est["pts"]) / len(est["pts"])
        ordem = sorted(est["linhas"], key=int)
        feats.append({
            "type": "Feature",
            "properties": {"nome": est["nome"], "linhas": ",".join(ordem),
                           "cor": LINHAS[ordem[0]]["cor"], "baldeacao": len(ordem) > 1},
            "geometry": {"type": "Point", "coordinates": [round(x, 5), round(y, 5)]},
        })
    if so:
        linhas, feats = juntar_linha(so, linhas, feats)
    salvar("linhas.geojson", linhas)
    salvar("estacoes.geojson", feats)


def juntar_linha(num, linhas, feats):
    """Põe a linha recém-baixada no lugar da antiga, sem mexer nas outras."""
    ler = lambda nome: json.load(open(os.path.join(SAIDA, nome), encoding="utf8"))["features"]
    linhas += [f for f in ler("linhas.geojson") if f["properties"]["linha"] != num]
    linhas.sort(key=lambda f: int(f["properties"]["linha"]))
    outras = [f for f in ler("estacoes.geojson") if f["properties"]["linhas"] != num]
    nomes = {f["properties"]["nome"].lower() for f in outras}
    for f in feats:
        nome = f["properties"]["nome"].lower()
        if nome in nomes and (num, nome) not in SEM_LIGACAO:
            sys.exit(f"{nome} já existe em outra linha: rode sem --linha para juntar as duas.")
    return linhas, outras + feats


def gerar_distritos(local=None):
    dados = overpass('[out:json][timeout:240];area["boundary"="administrative"]["admin_level"="8"]["name"="São Paulo"]->.sp;'
                     'relation["boundary"="administrative"]["admin_level"="9"](area.sp);out geom;', local)
    feats = []
    for rel in dados["elements"]:
        segs = [[(round(g["lon"], 6), round(g["lat"], 6)) for g in m["geometry"]]
                for m in rel["members"] if m["type"] == "way" and m.get("role") == "outer" and "geometry" in m]
        aneis = unir_aneis(segs)
        if not aneis:
            print("  sem contorno:", rel["tags"].get("name"), file=sys.stderr)
            continue
        polis, maior = [], (0, None)
        for anel in aneis:
            area, c = area_centroide(anel)
            if area > maior[0]:
                maior = (area, c)
            s = arred(simplificar(anel, 0.00015))
            if len(s) >= 4:
                polis.append([s])
        feats.append({
            "type": "Feature",
            "properties": {"nome": rel["tags"].get("name"),
                           "centro": [round(maior[1][0], 5), round(maior[1][1], 5)]},
            "geometry": {"type": "MultiPolygon", "coordinates": polis},
        })
    feats.sort(key=lambda f: f["properties"]["nome"])
    salvar("distritos.geojson", feats)


# Nomes que também são palavras comuns, outras cidades ou rodovias: geram
# alfinetes errados nas notícias. Ficam de fora do dicionário de lugares.
AMBIGUOS = {
    "Liberdade", "Saúde", "República", "Paraíso", "Socorro", "Limão", "Sé", "Luz",
    "Belém", "José Bonifácio", "Santana", "Anhanguera", "Raposo Tavares",
    "Campo Grande", "Centro", "Vila Nova", "Penha", "Lapa", "Glória", "Consolação",
    "Bandeirantes", "Imigrantes", "Ipiranga", "Pari", "Carrão", "Morumbi - Claro",
    "Jardim América", "Jardim Europa", "Vila Maria", "Cidade Jardim", "Campos Elísios",
    "São Paulo", "Iguatemi", "Brasil",
    "Tatuapé - Mooca", "Água Branca", "Barra Funda - Palmeiras",
    "João Paulo I", "Santa Marina", "SESC Pompeia", "SESC-Pompeia",
}
# Apelidos que a imprensa usa -> nome no dicionário
APELIDOS = {
    "Cracolândia": "Bairro da Luz", "Minhocão": "Elevado Presidente João Goulart",
    "Congonhas": "Aeroporto de Congonhas", "Ibirapuera": "Parque Ibirapuera",
    "Faria Lima": "Avenida Brigadeiro Faria Lima", "Berrini": "Avenida Engenheiro Luís Carlos Berrini",
    "Praça da Sé": "Praça da Sé", "Catedral da Sé": "Praça da Sé", "Estação da Luz": "Bairro da Luz",
    "Avenida Paulista": "Avenida Paulista",
    "Pacaembu": "Estádio do Pacaembu", "Interlagos": "Autódromo de Interlagos",
}

# Ruas e avenidas que aparecem no noticiário: nome usado pela imprensa -> nomes no
# OpenStreetMap, que às vezes são outros ("Rua Vinte e Cinco de Março").
# Sem a Avenida Tiradentes: a de Guarulhos também é notícia e cairia no Bom Retiro.
VIAS = {
    "Rua 25 de Março": ["Rua Vinte e Cinco de Março"],
    "Avenida 23 de Maio": ["Avenida Vinte e Três de Maio", "Avenida 23 de Maio"],
    "Avenida 9 de Julho": ["Avenida Nove de Julho"],
    "Radial Leste": ["Avenida Alcântara Machado"],
    "Avenida Anhaia Mello": ["Avenida Professor Luiz Ignácio Anhaia Mello"],
    "Avenida Francisco Morato": ["Avenida Professor Francisco Morato"],
    "Avenida Teotônio Vilela": ["Avenida Senador Teotônio Vilela"],
    "Avenida Roberto Marinho": ["Avenida Jornalista Roberto Marinho"],
    **{nome: [nome] for nome in (
        "Ladeira Porto Geral", "Rua da Consolação", "Rua José Paulino", "Rua Santa Ifigênia",
        "Rua Teodoro Sampaio", "Rua Cardeal Arcoverde", "Rua Haddock Lobo", "Rua Barão de Itapetininga",
        "Praça da República", "Largo da Concórdia", "Largo do Arouche",
        "Avenida do Estado", "Avenida Cruzeiro do Sul", "Avenida Brigadeiro Luís Antônio",
        "Avenida Sapopemba", "Avenida Aricanduva", "Avenida Jacu-Pêssego", "Avenida Interlagos",
        "Avenida Inajar de Souza", "Avenida dos Bandeirantes", "Avenida Giovanni Gronchi",
        "Avenida Washington Luís", "Avenida Corifeu de Azevedo Marques", "Avenida Doutor Arnaldo",
        "Avenida Sumaré", "Avenida Pacaembu", "Avenida Guarapiranga",
        "Avenida Ragueb Chohfi", "Avenida Marechal Tito", "Avenida das Nações Unidas",
        "Avenida Salim Farah Maluf", "Avenida Celso Garcia", "Avenida Rangel Pestana",
        "Avenida Ibirapuera", "Estrada do M'Boi Mirim", "Estrada de Itapecerica")},
}
# Longas demais para um alfinete exato: o mapa avisa que o ponto é aproximado.
VIAS_LONGAS = {
    "Marginal Pinheiros": ["Marginal Pinheiros (Local)", "Marginal Pinheiros (Expressa)"],
    "Marginal Tietê": ["Marginal Tietê (Local)", "Marginal Tietê (Central)", "Marginal Tietê (Expressa)"],
}
APELIDOS_VIAS = {
    "25 de Março": "Rua 25 de Março", "23 de Maio": "Avenida 23 de Maio", "Avenida Nove de Julho": "Avenida 9 de Julho",
    "Avenida Radial Leste": "Radial Leste", "Avenida Alcântara Machado": "Radial Leste",
    "Avenida Professor Francisco Morato": "Avenida Francisco Morato",
    "Avenida Senador Teotônio Vilela": "Avenida Teotônio Vilela",
    "Avenida Jornalista Roberto Marinho": "Avenida Roberto Marinho",
    "Avenida Faria Lima": "Avenida Brigadeiro Faria Lima", "Avenida Berrini": "Avenida Engenheiro Luís Carlos Berrini",
}


def dentro(lon, lat, geom):
    """Ponto dentro de um Polygon ou MultiPolygon (regra par-ímpar)."""
    ok = False
    for pol in geom["coordinates"] if geom["type"] == "MultiPolygon" else [geom["coordinates"]]:
        for anel in pol:
            for (x1, y1), (x2, y2) in zip(anel, anel[1:]):
                if (y1 > lat) != (y2 > lat) and lon < (x2 - x1) * (lat - y1) / (y2 - y1) + x1:
                    ok = not ok
    return ok


def gerar_vias():
    """Acrescenta VIAS, VIAS_LONGAS e APELIDOS_VIAS ao lugares.json que já existe."""
    caminho = os.path.join(SAIDA, "lugares.json")
    with open(caminho, encoding="utf8") as f:
        lugares = {l[0]: l for l in json.load(f)}
    with open(os.path.join(SAIDA, "distritos.geojson"), encoding="utf8") as f:
        distritos = [d["geometry"] for d in json.load(f)["features"]]
    nomes = sorted({n for d in (VIAS, VIAS_LONGAS) for osm in d.values() for n in osm})
    trechos = {}
    for i in range(0, len(nomes), 12):  # aos poucos: consulta grande dá 504
        filtros = "".join(f'way["highway"]["name"="{n}"](-24.01,-46.83,-23.35,-46.36);' for n in nomes[i:i + 12])
        for el in overpass(f"[out:json][timeout:60];({filtros});out center tags;")["elements"]:
            c = el["center"]
            if any(dentro(c["lon"], c["lat"], g) for g in distritos):
                trechos.setdefault(el["tags"]["name"], []).append((c["lon"], c["lat"]))
    for tipo, vias in (("via", VIAS), ("via-longa", VIAS_LONGAS)):
        for nome, osm in vias.items():
            pts = [p for n in osm for p in trechos.get(n, [])]
            if not pts:
                print(f"  sem trechos no OpenStreetMap: {nome}", file=sys.stderr)
                continue
            if tipo == "via":  # há ruas com o mesmo nome em outros bairros: fica a que tem mais trechos
                viz = lambda p: [q for q in pts if math.hypot(p[0] - q[0], p[1] - q[1]) < 0.02]
                pts = max((viz(p) for p in pts), key=len)
            mlon, mlat = (sorted(p[k] for p in pts)[len(pts) // 2] for k in (0, 1))
            lon, lat = min(pts, key=lambda p: math.hypot(p[0] - mlon, p[1] - mlat))
            lugares[nome] = [nome, round(lon, 5), round(lat, 5), tipo]
    for apelido, alvo in {**APELIDOS, **APELIDOS_VIAS}.items():
        if alvo in lugares and apelido != alvo:  # o 5º campo junta as notícias dos dois nomes num alfinete só
            lugares[apelido] = [apelido, *lugares[alvo][1:4], alvo]
    salvar_lugares(lugares)


def salvar_lugares(lugares):
    # nomes mais longos primeiro, para a busca preferir "Rua 25 de Março" a "25 de Março"
    lista = sorted(lugares.values(), key=lambda l: (-len(l[0]), l[0]))
    caminho = os.path.join(SAIDA, "lugares.json")
    with open(caminho, "w", encoding="utf8") as f:
        json.dump(lista, f, ensure_ascii=False, separators=(",", ":"))
    print(f"lugares.json: {len(lista)} nomes, {os.path.getsize(caminho) // 1024} KB")


def gerar_lugares(local=None):
    dados = overpass(r"""[out:json][timeout:180];
area["boundary"="administrative"]["admin_level"="8"]["name"="São Paulo"]->.sp;
(
  node["place"~"^(suburb|quarter|neighbourhood)$"](area.sp);
  nwr["leisure"="park"]["name"~"^Parque (Ibirapuera|do Ibirapuera|Villa-Lobos|da Água Branca|do Carmo|da Aclimação|Trianon|da Independência|do Povo|Ecológico do Tietê|Anhanguera|da Cantareira|Burle Marx|da Juventude)"](area.sp);
  way["highway"]["name"~"^(Avenida Paulista|Avenida Brigadeiro Faria Lima|Avenida 23 de Maio|Avenida Ipiranga|Avenida São João|Rua Augusta|Rua Oscar Freire|Avenida Rebouças|Avenida Engenheiro Luís Carlos Berrini|Avenida Santo Amaro|Avenida Radial Leste|Elevado Presidente João Goulart)$"](area.sp);
  nwr["name"~"^(Praça da Sé|Vale do Anhangabaú|Aeroporto de Congonhas|Mercado Municipal de São Paulo|Allianz Parque|Neo Química Arena|Estádio do Morumbi|Estádio do Pacaembu|Theatro Municipal|Ceagesp|Autódromo de Interlagos|Sambódromo do Anhembi|Museu do Ipiranga|Edifício Copan|Pátio do Colégio)$"](area.sp);
);
out center tags;""", local)
    # prioridade quando o mesmo nome aparece em mais de uma fonte
    prioridade = {"ponto": 0, "via": 1, "distrito": 2, "bairro": 3, "estacao": 4}
    lugares, pontos_via = {}, {}

    def por(nome, lon, lat, tipo):
        nome = re.sub(r"\s+–.*$", "", nome.strip())  # "Parque do Carmo – Olavo..." -> "Parque do Carmo"
        if len(nome) < 4 or nome in AMBIGUOS or nome.upper() == nome:
            return
        atual = lugares.get(nome)
        if atual is None or prioridade[tipo] < prioridade[atual[3]]:
            lugares[nome] = [nome, round(lon, 5), round(lat, 5), tipo]

    with open(os.path.join(SAIDA, "distritos.geojson"), encoding="utf8") as f:
        for d in json.load(f)["features"]:
            por(d["properties"]["nome"], *d["properties"]["centro"], "distrito")
    with open(os.path.join(SAIDA, "estacoes.geojson"), encoding="utf8") as f:
        for e in json.load(f)["features"]:
            por(e["properties"]["nome"], *e["geometry"]["coordinates"], "estacao")
    for el in dados["elements"]:
        t = el.get("tags", {})
        nome = t.get("name")
        if not nome:
            continue
        lon, lat = (el["lon"], el["lat"]) if "lon" in el else (el["center"]["lon"], el["center"]["lat"])
        if t.get("place"):
            por(nome, lon, lat, "bairro")
        elif t.get("highway"):
            pontos_via.setdefault(nome, []).append((lon, lat))
        else:
            por(nome, lon, lat, "ponto")
    for nome, pts in pontos_via.items():  # um ponto por via: o trecho do meio
        pts.sort()
        por(nome, *pts[len(pts) // 2], "via")
    salvar_lugares(lugares)
    gerar_vias()


def salvar(nome, feats):
    os.makedirs(SAIDA, exist_ok=True)
    caminho = os.path.join(SAIDA, nome)
    with open(caminho, "w", encoding="utf8") as f:
        json.dump({"type": "FeatureCollection", "features": feats}, f, ensure_ascii=False, separators=(",", ":"))
    print(f"{nome}: {len(feats)} feições, {os.path.getsize(caminho) // 1024} KB")


if __name__ == "__main__":
    if "--vias" in sys.argv:
        sys.exit(gerar_vias())
    if "--linha" in sys.argv:
        sys.exit(gerar_linhas(so=sys.argv[sys.argv.index("--linha") + 1]))
    # Opcional: JSONs do Overpass já baixados (linhas, distritos, lugares), para não consultar de novo
    arg = lambda i: sys.argv[i] if len(sys.argv) > i else None
    gerar_linhas(arg(1))
    gerar_distritos(arg(2))
    gerar_lugares(arg(3))
