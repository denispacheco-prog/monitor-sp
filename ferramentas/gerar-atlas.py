"""Gera os dados do Atlas (camadas que não são de tempo real) a partir do GeoSampa.

    python ferramentas/gerar-atlas.py             (baixa e gera tudo)
    python ferramentas/gerar-atlas.py --pasta X   (reaproveita os arquivos já baixados em X)

Saída em dados/:
  atlas-verde.json      parques, unidades de conservação e praças
  atlas-populacao.json  densidade por setor censitário e totais por distrito (Censo 2022)
  atlas-pontos.json     pontos turísticos, museus, subprefeituras e outros prédios públicos

Fonte: GeoSampa, Prefeitura de São Paulo (WFS aberto). Os prédios públicos que o
GeoSampa não traz vêm do OpenStreetMap (ODbL). Rode uma ou duas vezes por ano.

Contornos: cada anel é uma lista só de números, [x, y, dx, dy, dx, dy, ...], em passos
de uma grade fixa. Arredondar todos na mesma grade mantém os vizinhos encostados.
"""
import argparse
import json
import math
import os
import re
import tempfile
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

RAIZ = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SAIDA = os.path.join(RAIZ, "dados")
WFS = "http://wfs.geosampa.prefeitura.sp.gov.br/geoserver/geoportal/wfs"
AGENTE = {"User-Agent": "monitor-sp-geo"}
POPULACAO_OFICIAL = 11451999  # Censo 2022; confere se nenhum setor ficou para trás
PASSO_SETOR, PASSO_VERDE = 1e-4, 2e-5  # graus: cerca de 10 m e de 2 m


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


def baixar_setores(pasta):
    campos = "cd_original_setor_censitario,qt_populacao,qt_domicilio,qt_habitante_hectare,qt_area_hectare,ge_poligono"
    parte = lambda i: baixar(pasta, f"setores{i}", "densidade_demografica", propertyName=campos,
                             count=5000, startIndex=i * 5000, sortBy="cd_identificador")
    with ThreadPoolExecutor(3) as fila:
        return [f for p in fila.map(parte, range(6)) for f in p]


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
    salvar("atlas-verde.json", {"passo": PASSO_VERDE, "parques": saida, "pracas": pracas})


def gerar_populacao(pasta):
    distritos = {int(f["properties"]["cd_distrito_municipal"]): f["properties"]["nm_distrito_municipal"]
                 for f in baixar(pasta, "distritos", "distrito_municipal", propertyName="cd_distrito_municipal,nm_distrito_municipal")}
    with open(os.path.join(SAIDA, "distritos.geojson"), encoding="utf8") as f:
        do_mapa = {chave(d["properties"]["nome"]): d["properties"]["nome"] for d in json.load(f)["features"]}
    setores, soma, vistos = [], {}, set()
    for f in baixar_setores(pasta):
        p = f["properties"]
        cod = p["cd_original_setor_censitario"]
        if cod in vistos:
            continue
        vistos.add(cod)
        pop = int(p["qt_populacao"] or 0)
        d = soma.setdefault(int(cod[7:9]), [0, 0, 0.0])  # o código do setor traz o distrito
        d[0] += pop
        d[1] += int(p["qt_domicilio"] or 0)
        d[2] += float(p["qt_area_hectare"] or 0)
        if pop:
            for pol in poligonos(f["geometry"], PASSO_SETOR):
                setores.append([round(float(p["qt_habitante_hectare"] or 0)), *pol])
    total = sum(d[0] for d in soma.values())
    assert total == POPULACAO_OFICIAL, f"população somou {total}, e o Censo diz {POPULACAO_OFICIAL}"
    por_distrito = {do_mapa[chave(distritos[k])]: [v[0], v[1], round(v[2])] for k, v in soma.items()}
    assert len(por_distrito) == 96
    print("setores:", len(setores), "| habitantes:", total)
    salvar("atlas-populacao.json", {"passo": PASSO_SETOR, "distritos": por_distrito, "setores": setores})


def chave(t):
    import unicodedata
    t = unicodedata.normalize("NFD", t.lower())
    return re.sub(r"[^a-z]", "", t)


# prédios que o GeoSampa não traz: nome no mapa, busca no OpenStreetMap, descrição
PREDIOS = [
    ("Câmara Municipal de São Paulo", "Câmara Municipal de São Paulo, Viaduto Jacareí", "Poder Legislativo do município"),
    ("Assembleia Legislativa (Alesp)", "Assembleia Legislativa do Estado de São Paulo", "Poder Legislativo do estado"),
    ("Tribunal de Contas do Município", "Tribunal de Contas do Município de São Paulo", "Fiscaliza as contas da Prefeitura"),
    ("Tribunal de Contas do Estado", "Tribunal de Contas do Estado de São Paulo, Avenida Rangel Pestana", "Fiscaliza as contas do estado"),
    ("Ministério Público de São Paulo", "Ministério Público do Estado de São Paulo, Rua Riachuelo", "Sede do Ministério Público estadual"),
    ("Tribunal Regional Eleitoral", "Tribunal Regional Eleitoral de São Paulo, Rua Francisca Miquelina", "Justiça Eleitoral no estado"),
    ("Tribunal Regional Federal da 3ª Região", "Tribunal Regional Federal, Avenida Paulista, São Paulo", "Justiça Federal"),
]
PUBLICOS_NO_TURISMO = {"Edifício Matarazzo - Prefeitura de São Paulo": "Sede da Prefeitura", "Palácio dos Bandeirantes": "Sede do governo do estado",
                       "Palácio da Justiça": "Sede do Tribunal de Justiça", "Edifício Martinelli": None}


def buscar_predio(pasta, nome, busca):
    arq = os.path.join(pasta, "osm-" + chave(nome) + ".json")
    if not os.path.exists(arq):
        url = "https://nominatim.openstreetmap.org/search?" + urllib.parse.urlencode(
            {"q": busca, "format": "json", "limit": 1, "viewbox": "-46.85,-23.35,-46.35,-24.0", "bounded": 1})
        with urllib.request.urlopen(urllib.request.Request(url, headers=AGENTE), timeout=60) as r, open(arq, "wb") as f:
            f.write(r.read())
        time.sleep(1.2)  # regra de uso do Nominatim: no máximo uma busca por segundo
    with open(arq, encoding="utf8") as f:
        achado = json.load(f)
    if not achado:
        print("  não achei:", nome)
        return None
    return [round(float(achado[0]["lon"]), 5), round(float(achado[0]["lat"]), 5)], achado[0]["display_name"]


REPETIDOS = {"Pinacoteca de São Paulo (Pinacoteca da Luz)"}  # está como Pina Luz
COMUNS = {"museu", "museus", "paulo", "cidade", "universidade", "parque", "casa", "arte", "estado", "instituto", "centro", "historico", "cultural", "memorial", "colecao"}


def proprias(nome):
    """As palavras que distinguem um lugar: sem elas, dois nomes só se parecem."""
    return {chave(p) for p in nome.split() if len(chave(p)) > 3} - COMUNS


def metros(a, b):
    return math.hypot((a[0] - b[0]) * 101900, (a[1] - b[1]) * 111320)


def gerar_pontos(pasta):
    """[grupo, nome, lon, lat, tipo, texto, endereço, site]; grupo: t turismo e cultura, p prédio público."""
    pontos = []
    for f in baixar(pasta, "turismo", "turismo"):
        p, (x, y) = f["properties"], f["geometry"]["coordinates"]
        nome = limpar(p["nm_atrativo_turistico"])
        site = limpar(p["tx_website"])
        texto = limpar(p["tx_atrativo_turistico"])
        if len(texto) > 230:  # só o começo, até o fim de uma frase ou palavra
            corte = texto[:230]
            fim = corte.rfind(". ")
            texto = corte[:fim + 1] if fim > 90 else corte[:corte.rfind(" ")] + "…"
        publico = PUBLICOS_NO_TURISMO.get(nome)
        tipo = limpar(p["tx_subcategoria_ponto_turistico"]).split(",")[0].capitalize()
        pontos.append(["p" if publico else "t", "Prefeitura de São Paulo" if "Prefeitura" in nome and publico else nome, round(x, 5), round(y, 5),
                       publico or tipo, texto, limpar(p["nm_endereco"]), site if site.startswith("http") else ""])
    for f in baixar(pasta, "museus", "equipamento_cultura_museus"):
        p, g = f["properties"], f["geometry"]
        nome, lugar = titulo(p["nm_equipamento"]), g["coordinates"]
        # o mesmo museu costuma estar nas duas listas, com nomes diferentes
        if nome in REPETIDOS or any(metros(lugar, q[2:4]) < 70 or (metros(lugar, q[2:4]) < 500 and proprias(nome) & proprias(q[1])) for q in pontos):
            continue
        pontos.append(["t", nome, round(lugar[0], 5), round(lugar[1], 5), "Museu", "", titulo(p["tx_endereco_equipamento"]), ""])
    for f in baixar(pasta, "subprefeituras", "sede_subprefeitura"):
        p, (x, y) = f["properties"], f["geometry"]["coordinates"]
        nome = titulo(p["nm_equipamento"].split("/")[0]).replace("M'boi", "M'Boi")
        fone = limpar(p["tx_numero_telefone"])
        pontos.append(["p", "Subprefeitura " + nome, round(x, 5), round(y, 5), "Subprefeitura",
                       limpar(p["tx_horario_funcionamento"]) + (f" · (11) {fone}" if fone else ""), titulo(p["tx_endereco_equipamento"]), ""])
    for nome, busca, descricao in PREDIOS:
        achado = buscar_predio(pasta, nome, busca)
        if achado:
            print("  ", nome, "->", achado[1][:110])
            pontos.append(["p", nome, *achado[0], descricao, "", "", ""])
    print("pontos:", len(pontos))
    salvar("atlas-pontos.json", pontos)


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
    gerar_pontos(pasta)
