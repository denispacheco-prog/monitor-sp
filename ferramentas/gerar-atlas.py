"""Gera os dados do Atlas (camadas que não são de tempo real) a partir do GeoSampa.

    python ferramentas/gerar-atlas.py             (baixa e gera tudo)
    python ferramentas/gerar-atlas.py --pasta X   (reaproveita os arquivos já baixados em X)

Saída em dados/:
  atlas-verde.json      parques, unidades de conservação e praças
  atlas-populacao.json  densidade e vulnerabilidade social (IPVS) por setor censitário e
                        totais por distrito (Censo 2022)
  atlas-bacias.json     bacias hidrográficas
  atlas-risco.json      áreas de risco: deslizamento e erosão, enchente e alagamento
  risco-chuva.json      só as áreas de risco alto e muito alto, em poucos pontos, para o aviso de
                        chuva forte (é o único deste programa que o celular também baixa)
  atlas-calor.json      calor da superfície, medido pelos satélites Landsat 8 e 9

Fontes: GeoSampa, Prefeitura de São Paulo (WFS aberto), e as cenas do Landsat (USGS), do
Planetary Computer, que é aberto e sem chave. Rode uma ou duas vezes por ano.

Cada arquivo leva "baixado" (ano-mês), e o painel do Atlas mostra essa data.

Contornos: cada anel é uma lista só de números, [x, y, dx, dy, dx, dy, ...], em passos
de uma grade fixa. Arredondar todos na mesma grade mantém os vizinhos encostados.
"""
import argparse
import array
import base64
import datetime
import json
import math
import os
import re
import statistics
import struct
import tempfile
import urllib.parse
import urllib.request
import zlib
from concurrent.futures import ThreadPoolExecutor

RAIZ = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SAIDA = os.path.join(RAIZ, "dados")
WFS = "http://wfs.geosampa.prefeitura.sp.gov.br/geoserver/geoportal/wfs"
AGENTE = {"User-Agent": "monitor-sp-geo"}
POPULACAO_OFICIAL = 11451999  # Censo 2022; confere se nenhum setor ficou para trás
PASSO_SETOR, PASSO_VERDE, PASSO_BACIA = 1e-4, 2e-5, 1e-4  # graus: cerca de 10 m, 2 m e 10 m


def baixar(pasta, nome, camada, **filtros):
    arq = os.path.join(pasta, nome + ".json")
    if not os.path.exists(arq):
        q = {"service": "WFS", "version": "2.0.0", "request": "GetFeature", "typeName": "geoportal:" + camada,
             "outputFormat": "application/json", "srsName": "EPSG:4326", **filtros}
        with urllib.request.urlopen(urllib.request.Request(WFS + "?" + urllib.parse.urlencode(q), headers=AGENTE), timeout=180) as r:
            dados = r.read()
        json.loads(dados)  # um erro do servidor vem em XML
        with open(arq, "wb") as f:
            f.write(dados)
    with open(arq, encoding="utf8") as f:
        return json.load(f)["features"]


def quando(pasta, nome):
    """Ano e mês em que o arquivo foi baixado."""
    return datetime.date.fromtimestamp(os.path.getmtime(os.path.join(pasta, nome))).isoformat()[:7]


def baixar_setores(pasta):
    campos = "cd_original_setor_censitario,qt_populacao,qt_domicilio,qt_habitante_hectare,qt_area_hectare,ge_poligono"
    parte = lambda i: baixar(pasta, f"setores{i}", "densidade_demografica", propertyName=campos,
                             count=5000, startIndex=i * 5000, sortBy="cd_identificador")
    with ThreadPoolExecutor(3) as fila:
        return [f for p in fila.map(parte, range(6)) for f in p]


def baixar_vulnerabilidade(pasta):
    """Código do setor -> grupo do IPVS 2022 (1 baixíssima ... 6 muito alta; 0 sem classificação)."""
    parte = lambda i: baixar(pasta, f"ipvs{i}", "densidade_demografica", count=5000, startIndex=i * 5000, sortBy="cd_identificador",
                             propertyName="cd_original_setor_censitario,cd_indice_vulnerabilidade_social,an_vulnerabilidade_social,qt_populacao")
    with ThreadPoolExecutor(3) as fila:
        return {f["properties"]["cd_original_setor_censitario"]: int(f["properties"]["cd_indice_vulnerabilidade_social"] or 0)
                for p in fila.map(parte, range(6)) for f in p}


# ---------------------------------------------------------------- contornos
def compactar(anel, passo):
    pts = []
    for x, y, *_ in anel:
        p = (round(x / passo), round(y / passo))
        if not pts or p != pts[-1]:
            pts.append(p)
    if len(pts) > 1 and pts[0] == pts[-1]:
        pts.pop()
    mudou = True
    while mudou and len(pts) > 3:  # tira os pontos no meio de uma reta
        mudou, novo = False, []
        for i, p in enumerate(pts):
            a, b = pts[i - 1], pts[(i + 1) % len(pts)]
            if (p[0] - a[0]) * (b[1] - p[1]) == (p[1] - a[1]) * (b[0] - p[0]):
                mudou = True
                novo += pts[i + 1:]
                break
            novo.append(p)
        pts = novo
    if len(pts) < 3:
        return None
    saida = [*pts[0]]
    for a, b in zip(pts, pts[1:]):
        saida += [b[0] - a[0], b[1] - a[1]]
    return saida


def poligonos(geom, passo):
    """Lista de polígonos; cada um é [contorno, buraco, buraco...]."""
    partes = geom["coordinates"] if geom["type"] == "MultiPolygon" else [geom["coordinates"]]
    saida = []
    for p in partes:
        fora = compactar(p[0], passo)
        if fora:
            saida.append([fora] + [b for b in (compactar(r, passo) for r in p[1:]) if b])
    return saida


# ---------------------------------------------------------------- textos
MINUSCULAS = {"de", "da", "do", "das", "dos", "e", "a", "o"}


def limpar(t):
    return re.sub(r"\s+", " ", str(t or "").replace("\xa0", " ")).strip()


def titulo(t):
    t = limpar(t)
    if t != t.upper():
        return t
    return " ".join(p.lower() if i and p.lower() in MINUSCULAS else p[:1] + p[1:].lower() for i, p in enumerate(t.split(" ")))


# ---------------------------------------------------------------- camadas
def gerar_verde(pasta):
    parques = baixar(pasta, "parques", "GEOSAMPA_cadparcs_parque_unidade_conservacao")
    nomes = {f["properties"]["cd_cadparc"]: limpar(f["properties"]["nm_parque"])
             for f in baixar(pasta, "parques-pde", "pde_parque_municipal", propertyName="cd_cadparc,nm_parque")}
    tipos = {"Parque de Conservacao": "Parque de conservação", "Parque Estadual - UC": "Parque estadual",
             "RPPN": "Reserva particular", "Refugio de Vida Silvestre": "Refúgio de vida silvestre"}
    saida = []
    for f in parques:
        p = f["properties"]
        if re.match(r"Proposto|Implantacao", p["tx_situacao"] or ""):
            continue  # só o que já existe
        nome = nomes.get(p["cd_pde_2022"]) or titulo(p["nm_area"])
        ano = re.search(r"(1[89]|20)\d\d", str(p["tx_data_inauguracao"] or ""))
        saida.append([nome, tipos.get(p["tx_tipo_categoria"], limpar(p["tx_tipo_categoria"])), round(float(p["qt_area_metro"] or 0)),
                      ano.group(0) if ano else "", poligonos(f["geometry"], PASSO_VERDE)])
    pracas = []
    for f in baixar(pasta, "pracas", "GEOSAMPA_v_praca_largo"):
        p, g = f["properties"], poligonos(f["geometry"], PASSO_VERDE)
        if g:
            # sem o tipo por extenso no cadastro: PC é praça, LG é largo
            tipo = {"PC": "Praça", "LG": "Largo"}.get(p["categoria"], "")
            nome = titulo(" ".join(limpar(p[k]) for k in ("titulo", "preposicao", "nome") if limpar(p[k])))
            pracas.append([limpar(f"{tipo} {nome}") if nome else "", round(float(p["area_metro"] or 0)), g])
    saida.sort(key=lambda x: -x[2])
    print("parques:", len(saida), "| praças:", len(pracas))
    salvar("atlas-verde.json", {"baixado": quando(pasta, "parques.json"), "passo": PASSO_VERDE, "parques": saida, "pracas": pracas})


def gerar_populacao(pasta):
    distritos = {int(f["properties"]["cd_distrito_municipal"]): f["properties"]["nm_distrito_municipal"]
                 for f in baixar(pasta, "distritos", "distrito_municipal", propertyName="cd_distrito_municipal,nm_distrito_municipal")}
    with open(os.path.join(SAIDA, "distritos.geojson"), encoding="utf8") as f:
        do_mapa = {chave(d["properties"]["nome"]): d["properties"]["nome"] for d in json.load(f)["features"]}
    ipvs, grupos = baixar_vulnerabilidade(pasta), []
    setores, soma, vistos = [], {}, set()
    for f in baixar_setores(pasta):
        p = f["properties"]
        cod = p["cd_original_setor_censitario"]
        if cod in vistos:
            continue
        vistos.add(cod)
        pop = int(p["qt_populacao"] or 0)
        d = soma.setdefault(int(cod[7:9]), [0, 0, 0.0, 0])  # o código do setor traz o distrito
        d[0] += pop
        d[1] += int(p["qt_domicilio"] or 0)
        d[2] += float(p["qt_area_hectare"] or 0)
        grupo = ipvs[cod]
        assert 0 <= grupo <= 6
        if grupo >= 5:
            d[3] += pop
        if pop:
            for pol in poligonos(f["geometry"], PASSO_SETOR):
                setores.append([round(float(p["qt_habitante_hectare"] or 0)), *pol])
                grupos.append(str(grupo))
    total = sum(d[0] for d in soma.values())
    assert total == POPULACAO_OFICIAL, f"população somou {total}, e o Censo diz {POPULACAO_OFICIAL}"
    por_distrito = {do_mapa[chave(distritos[k])]: [v[0], v[1], round(v[2]), v[3]] for k, v in soma.items()}
    assert len(por_distrito) == 96
    print("setores:", len(setores), "| habitantes:", total)
    salvar("atlas-populacao.json", {"baixado": quando(pasta, "setores0.json"), "passo": PASSO_SETOR, "distritos": por_distrito, "ipvs": "".join(grupos), "setores": setores})


def chave(t):
    import unicodedata
    t = unicodedata.normalize("NFD", t.lower())
    return re.sub(r"[^a-z]", "", t)


def gerar_bacias(pasta):
    """[nome, bacia principal, área em km², escoa direto?, polígonos]"""
    bacias, datas = [], []
    for f in baixar(pasta, "bacias", "bacia_hidrografica"):
        p = f["properties"]
        nome = limpar(p["nm_bacia_hidrografica"])
        datas.append(p["dt_atualizacao"][:7])
        curto = re.sub(r"^Área de Contribuição Direta de Escoamento Difuso( Sul)? - ", "", nome)
        bacias.append([re.sub(r"\s*/\s*", " / ", curto), limpar(p["nm_bacia_hidrografica_principal"]), p["qt_area_quilometro"],
                       int(curto != nome), poligonos(f["geometry"], PASSO_BACIA)])
    bacias.sort(key=lambda b: -b[2])
    print("bacias:", len(bacias), "| principais:", len({b[1] for b in bacias}))
    salvar("atlas-bacias.json", {"baixado": quando(pasta, "bacias.json"), "atualizado": max(datas), "passo": PASSO_BACIA, "bacias": bacias})


# O cadastro de risco vem em maiúsculas e sem acento. As palavras acentuadas saem dos nomes que
# o site já tem; estas completam o que falta lá.
ACENTUADAS = """São João José Córrego Chácara Sítio Paraná Água Três Vitória União Régia Pêssego Antônio Conceição Brás Babilônia
André Brasilândia Constituição Galvão Rebouças Macedônia Colônia Assunção Camélias Americanópolis Gráficos Índio Rômulo Curuçá
Jaguaré Palácio Dário Germânia Lídia Mandrágoras Iguaçu Saverio Grajaú Tomé Colégio Manacás Maré Flávia Igarapé Mônica Árvore
Letícia Barão Jaçanã Bárbara Imbé Carrão Dorotéia Ribeirão Heliópolis América Constância Mário Efigênia Virgínia Araribá
Régis Cantareira Belém Guarujá Eugênio Evocação Lourenço Fumaça Consórcio Praça Cássia Frazão Júlio Itápolis Bancário Itajaí
Cecília Núcleo Paquetá Saúde Simão Itatiaia Gervásio Bolívar Metalúrgica Canaã Japão Zélia Sumaré Maringá Marília Leão Gás
Canindé Sanitário Itaberaba Aricanduva Maracanã Tietê Quilômetro Jerônimo Tamanduateí Ofélia Previdência Olímpio Sílvia Jóia
Bulhões Luzia Verônia Cândido Ocupação Balneário Fábrica Ipê Pirajuçara Centenário Icaraí Satélite Triângulo Líder Violão
Félix Dragão Favela Ângela Ângelo Amélia Amália Lúcia Tomás Céu Paraíso Paraisópolis Esperança Sebastião Itália Ítalo Ávila
Jacuí Marabá Açor Horizonte Jaraguá Faiçal Etelvina Piscinão Rincão Virgílio Estância Aparecida Senhora Glória Fátima Mauá
Inês Lázaro Inácio Afeganistão Vietnã Esperantinópolis Carombé Macário Grevília Triângulo""".split()
SEM_ACENTO = {"gleba", "flor", "ipanema", "taipas"}  # há grafias antigas nas listas do site
TROCAS = [(r"\xad", ""), (r"\bJD\b\.?", "JARDIM"), (r"\bAV\b\.?", "AVENIDA"), (r"\bN\.?S\.?\b|\bN SRA\b", "NOSSA SENHORA"), (r"\bD[' ]?AGUA\b", "D'ÁGUA"),
          (r"\bA ?\.? ?E ?\.? CARVALHO", "A. E. CARVALHO"), (r"\bESTRADADOPESSEGO\b", "ESTRADA DO PÊSSEGO"), (r"\bNOVAVITORIA\b", "NOVA VITÓRIA"),
          (r"\bTRINGULO\b", "TRIÂNGULO"), (r"\bPRIMEIRO D ABRIL\b", "PRIMEIRO DE ABRIL")]


def acentos():
    contagem = {}
    textos = [p for p in ACENTUADAS for _ in range(3)]
    for nome in ("lugares.json", "distritos.geojson"):
        with open(os.path.join(SAIDA, nome), encoding="utf8") as f:
            textos += re.findall(r"[^\W\d_]+", f.read())
    for p in textos:
        if len(p) > 2:
            c = contagem.setdefault(chave(p), {})
            c[p.lower()] = c.get(p.lower(), 0) + 1
    # só vale a forma acentuada que for a mais comum
    return {k: max(c, key=c.get) for k, c in contagem.items() if max(c, key=c.get) != k and k not in SEM_ACENTO}


def nome_proprio(t, mapa):
    def palavra(m):
        p = m.group(0).lower()
        if re.fullmatch(r"i{1,3}|iv|vi{0,3}|ix|x{1,2}|xv|cptm|sabesp|cdhu|ubs|ceu", p) and m.group(0).isupper():
            return m.group(0)
        if m.start() and p in MINUSCULAS and m.string[m.end():m.end() + 1] != ".":
            return p
        p = mapa.get(p, p)
        return p[:1].upper() + p[1:]
    t = limpar(t)
    for de, para in TROCAS:
        t = re.sub(de, para, t)
    t = re.sub(r"[^\W\d_]+", palavra, t).replace("D'Á", "d'Á")
    return re.sub(r"\s*\(\s*", " (", re.sub(r"\s*/\s*", " / ", t))


def gerar_risco(pasta):
    """[tipo, grau, nome, o que acontece, moradias, vistoria, polígonos]; tipo: t terra, a água; grau 0 é "em monitoramento"."""
    mapa, areas, datas, fora = acentos(), [], [], 0
    terra = {"ESCORREGAMENTO": "Deslizamento", "SOLAPAMENTO": "Erosão da margem do córrego", "ESCORREGAMENTO/SOLAPAMENTO": "Deslizamento e erosão da margem"}
    for f in baixar(pasta, "risco-terra", "area_risco_geologico"):
        p = f["properties"]
        datas.append(p["dt_atualizacao"][:7])
        grau = limpar(p["tx_grau_de_risco_geologico"]).upper()
        if grau == "AREA ENCERRADA":
            fora += 1
            continue
        areas.append(["t", 0 if "MONITORAMENTO" in grau else int(grau[1]), nome_proprio(p["nm_area_risco"], mapa), terra[p["tx_tipo_processo_geologico"]],
                      int(p["qt_moradia"] or 0), (p["dt_vistoria"] or "")[:7], poligonos(f["geometry"], PASSO_VERDE)])
    for f in baixar(pasta, "risco-agua", "risco_hidrologico"):
        p = f["properties"]
        t = chave(p["tx_tipo_processo"] or "")
        partes = [n for c, n in (("enchente", "enchente"), ("inu", "inundação"), ("alagamento", "alagamento"), ("enxurrada", "enxurrada")) if c in t]
        assert partes, p["tx_tipo_processo"]
        o_que = (", ".join(partes[:-1]) + " e " + partes[-1] if len(partes) > 1 else partes[0]).capitalize()
        areas.append(["a", int(limpar(p["tx_grau_risco_hidrologico"])[1]), nome_proprio(p["nm_area_risco_hidrologico"], mapa), o_que,
                      int(p["qt_moradia"] or 0), (p["dt_vistoria"] or "")[:7], poligonos(f["geometry"], PASSO_VERDE)])
    areas.sort(key=lambda a: a[1])  # o risco mais alto é desenhado por cima
    assert all(0 <= a[1] <= 4 for a in areas)
    vistorias = [a[5] for a in areas if a[5]]
    print("risco:", len(areas), "áreas |", fora, "encerradas fora | sem contorno:", sum(not a[6] for a in areas))
    salvar("atlas-risco.json", {"baixado": quando(pasta, "risco-terra.json"), "atualizado": max(datas), "de": min(vistorias)[:4], "ate": max(vistorias)[:4],
                                "passo": PASSO_VERDE, "areas": areas})


def dentro(x, y, anel):
    r = False
    for (xi, yi), (xj, yj) in zip(anel, anel[-1:] + anel[:-1]):
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
            r = not r
    return r


def gerar_risco_chuva():
    """[distrito, tipo, grau, x, y, x, y, ...], em milésimos de grau. O radar tem cerca de 550 m por
    ponto: basta um vértice do contorno em cada quadrado de 0,004 grau."""
    with open(os.path.join(SAIDA, "atlas-risco.json"), encoding="utf8") as f:
        risco = json.load(f)
    with open(os.path.join(SAIDA, "distritos.geojson"), encoding="utf8") as f:
        distritos = [(d["properties"]["nome"], [p[0] for p in d["geometry"]["coordinates"]]) for d in json.load(f)["features"]]
    nomes, areas, fora = [d[0] for d in distritos], [], 0
    for tipo, grau, _, _, _, _, pols in risco["areas"]:
        if grau < 3:
            continue
        pontos, votos = {}, {}
        for pol in pols:
            n, x, y = pol[0], 0, 0
            for i in range(0, len(n), 2):
                x, y = x + n[i], y + n[i + 1]
                lon, lat = x * risco["passo"], y * risco["passo"]
                pontos.setdefault((int(lon // 0.004), int(lat // 0.004)), (lon, lat))
        for lon, lat in pontos.values():
            for i, (_, aneis) in enumerate(distritos):
                if any(dentro(lon, lat, a) for a in aneis):
                    votos[i] = votos.get(i, 0) + 1
        if not votos:  # na divisa do município: vale o distrito mais próximo
            fora += 1
            lon, lat = next(iter(pontos.values()))
            votos = {min(range(len(distritos)), key=lambda i: min((x - lon) ** 2 + (y - lat) ** 2 for a in distritos[i][1] for x, y in a)): 1}
        areas.append([max(votos, key=votos.get), tipo, grau] + [round(v * 1000) for p in pontos.values() for v in p])
    print("risco e chuva:", len(areas), "áreas |", fora, "na divisa")
    salvar("risco-chuva.json", {"distritos": nomes, "areas": areas})


# ---------------------------------------------------------------- calor
# Grade de 0,001 grau (cerca de 100 m, o detalhe real do sensor térmico).
OESTE, SUL, LESTE, NORTE, LARG, ALT = -46.83, -24.01, -46.36, -23.35, 470, 660
PLANETARY = "https://planetarycomputer.microsoft.com/api/"
ANOS_CALOR, NUVENS_CENA, CIDADE_LIMPA = 3, 15, 0.85


def distrito_de_cada_ponto():
    with open(os.path.join(SAIDA, "distritos.geojson"), encoding="utf8") as f:
        distritos = [(d["properties"]["nome"], d["geometry"]) for d in json.load(f)["features"]]
    grade = [-1] * (LARG * ALT)
    for i, (_, g) in enumerate(distritos):
        partes = g["coordinates"] if g["type"] == "MultiPolygon" else [g["coordinates"]]
        for aneis in partes:
            ys = [p[1] for p in aneis[0]]
            for lin in range(max(0, int((NORTE - max(ys)) * 1000) - 1), min(ALT, int((NORTE - min(ys)) * 1000) + 2)):
                lat = NORTE - (lin + 0.5) / 1000
                cortes = sorted(a[0] + (lat - a[1]) * (b[0] - a[0]) / (b[1] - a[1])
                                for anel in aneis for a, b in zip(anel, anel[1:]) if (a[1] > lat) != (b[1] > lat))
                for x0, x1 in zip(cortes[::2], cortes[1::2]):
                    for col in range(max(0, math.ceil((x0 - OESTE) * 1000 - 0.5)), min(LARG, math.ceil((x1 - OESTE) * 1000 - 0.5))):
                        grade[lin * LARG + col] = i
    return [n for n, _ in distritos], grade


def cenas_quentes(pasta):
    """Passagens do Landsat com pouca nuvem, de outubro a março, nos últimos anos."""
    arq = os.path.join(pasta, "cenas.json")
    if not os.path.exists(arq):
        hoje = datetime.date.today()
        corpo = {"collections": ["landsat-c2-l2"], "intersects": {"type": "Point", "coordinates": [-46.63, -23.6]}, "limit": 200,
                 "datetime": f"{hoje.year - ANOS_CALOR}-10-01/{hoje}",
                 "query": {"eo:cloud_cover": {"lt": NUVENS_CENA}, "platform": {"in": ["landsat-8", "landsat-9"]}}}
        pedido = urllib.request.Request(PLANETARY + "stac/v1/search", json.dumps(corpo).encode(), {**AGENTE, "Content-Type": "application/json"})
        with urllib.request.urlopen(pedido, timeout=60) as r, open(arq, "wb") as f:
            f.write(r.read())
    with open(arq, encoding="utf8") as f:
        return sorted(c["id"] for c in json.load(f)["features"] if int(c["properties"]["datetime"][5:7]) in (10, 11, 12, 1, 2, 3))


def baixar_cena(pasta, cena):
    arq = os.path.join(pasta, cena + ".npy")
    if not os.path.exists(arq):
        url = (f"{PLANETARY}data/v1/item/bbox/{OESTE},{SUL},{LESTE},{NORTE}/{LARG}x{ALT}.npy?collection=landsat-c2-l2&item={cena}"
               "&assets=lwir11&assets=qa_pixel&resampling=nearest")
        with urllib.request.urlopen(urllib.request.Request(url, headers=AGENTE), timeout=120) as r:
            dados = r.read()
        with open(arq, "wb") as f:
            f.write(dados)
    with open(arq, "rb") as f:
        dados = f.read()
    n = LARG * ALT
    assert b"'<u2'" in dados[:128] and f"(3, {ALT}, {LARG})".encode() in dados[:128], "formato inesperado: " + cena
    v = array.array("H", dados[-3 * n * 2:])
    return v[:n], v[n:2 * n]  # temperatura e máscara de qualidade


def png_cinza(valores):
    linhas = b"".join(b"\1" + bytes((valores[l * LARG + c] - (valores[l * LARG + c - 1] if c else 0)) & 255 for c in range(LARG)) for l in range(ALT))
    bloco = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))
    return b"\x89PNG\r\n\x1a\n" + bloco(b"IHDR", struct.pack(">IIBBBBB", LARG, ALT, 8, 0, 0, 0, 0)) + bloco(b"IDAT", zlib.compress(linhas, 9)) + bloco(b"IEND", b"")


def gerar_calor(pasta):
    """Diferença entre cada ponto e a média da cidade na mesma passagem; fica a mediana das passagens."""
    nomes, grade = distrito_de_cada_ponto()
    dentro = [i for i, d in enumerate(grade) if d >= 0]
    cenas = cenas_quentes(pasta)
    with ThreadPoolExecutor(3) as fila:
        lidas = list(fila.map(lambda c: baixar_cena(pasta, c), cenas))
    usadas, serie, agua = [], {i: [] for i in dentro}, array.array("H", [0]) * (LARG * ALT)
    for cena, (temp, qa) in zip(cenas, lidas):
        # bits 0 a 4: sem dado, borda de nuvem, cirro, nuvem, sombra de nuvem
        bons = [i for i in dentro if temp[i] and not qa[i] & 31]
        limpo = len(bons) / len(dentro)
        if limpo < CIDADE_LIMPA:
            print(f"   {cena}: só {limpo:.0%} da cidade sem nuvem, fora")
            continue
        media = sum(temp[i] for i in bons) / len(bons)
        print(f"   {cena}: {limpo:.0%} sem nuvem, média {media * 0.00341802 + 149 - 273.15:.1f} °C")
        for i in bons:
            serie[i].append((temp[i] - media) * 0.00341802)
            agua[i] += qa[i] >> 7 & 1
        usadas.append(cena[17:25])
    assert len(usadas) >= 5, "poucas passagens limpas"
    valores, por_distrito, todos = [0] * (LARG * ALT), {}, []
    for i in dentro:
        if serie[i]:
            m = statistics.median(serie[i])
            valores[i] = max(1, min(255, round(m * 8) + 128))
            if agua[i] * 2 < len(serie[i]):  # as represas não entram na média do distrito
                por_distrito.setdefault(nomes[grade[i]], []).append(m)
            todos.append(m)
    assert len(por_distrito) == 96
    todos.sort()
    print("calor:", len(usadas), "passagens | percentis 2/10/25/50/75/90/98:", [round(todos[int(len(todos) * q)], 1) for q in (.02, .1, .25, .5, .75, .9, .98)])
    # cinza do PNG: 0 é fora da cidade; o resto é (diferença em °C) * 8 + 128
    salvar("atlas-calor.json", {"baixado": quando(pasta, "cenas.json"), "limites": [OESTE, SUL, LESTE, NORTE], "passagens": len(usadas), "de": min(usadas)[:4], "ate": max(usadas)[:4],
                                "distritos": {k: round(sum(v) / len(v), 1) for k, v in sorted(por_distrito.items())},
                                "png": base64.b64encode(png_cinza(valores)).decode()})


def salvar(nome, dados):
    arq = os.path.join(SAIDA, nome)
    with open(arq, "w", encoding="utf8", newline="\n") as f:
        json.dump(dados, f, ensure_ascii=False, separators=(",", ":"))
    print(f"{nome}: {os.path.getsize(arq) // 1024} KB")


if __name__ == "__main__":
    args = argparse.ArgumentParser()
    args.add_argument("--pasta", help="onde guardar (e reaproveitar) o que for baixado")
    pasta = args.parse_args().pasta or tempfile.mkdtemp(prefix="atlas-")
    os.makedirs(pasta, exist_ok=True)
    gerar_verde(pasta)
    gerar_populacao(pasta)
    gerar_bacias(pasta)
    gerar_risco(pasta)
    gerar_risco_chuva()
    gerar_calor(pasta)
