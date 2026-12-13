"""Gera dados/enel-regioes.json e dados/alagamentos.json para o mapa ao vivo.

    python ferramentas/gerar-ocorrencias.py <pasta-de-trabalho>

A pasta guarda o que é baixado, para poder interromper e continuar:
  enel.geojson      polígonos dos bairros e distritos, da própria Enel
  cge/AAAA-MM-DD.html  dois anos de alagamentos do CGE, um dia por arquivo
  ruas/x_y.pbf      ruas de SP com nome (OpenStreetMap, pelo OpenFreeMap)

enel-regioes.json: { código da região: [lon, lat] }
alagamentos.json:
  pontos    { "rua|referência" como o CGE escreve, sem acento: [lon, lat, dias com alagamento] }
  cronicos  [ [lon, lat, dias, última data, "RUA|REFERÊNCIA"] ], juntando o que fica a até 150 m
"""
import datetime
import difflib
import gzip
import html
import json
import math
import os
import re
import sys
import time
import unicodedata
import urllib.parse
import urllib.request
from collections import defaultdict

RAIZ = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "dados")
DIAS = 730
Z = 14


def baixar(url, dados=None, espera=150):
    req = urllib.request.Request(url, data=dados, headers={"User-Agent": "geo-script/1.0"})
    return urllib.request.urlopen(req, timeout=espera).read()


# ---------------------------------------------------------------- Enel
def gerar_enel(pasta):
    arq = os.path.join(pasta, "enel.geojson")
    if not os.path.exists(arq):
        open(arq, "wb").write(baixar("https://www.enel.com.br/content/dam/enel-br/pt-saopaulo/falta_de_energia_map_bairros.geojson"))
    saida = {}
    for f in json.load(open(arq, encoding="utf8"))["features"]:
        g = f["geometry"]
        polis = g["coordinates"] if g["type"] == "MultiPolygon" else [g["coordinates"]]
        anel = max((p[0] for p in polis), key=lambda a: abs(centroide(a)[2]))
        lon, lat, _ = centroide(anel)
        saida[str(f["properties"]["CD_LOCALIDADE"])] = [round(lon, 5), round(lat, 5)]
    salvar("enel-regioes.json", saida)
    print("regiões da Enel:", len(saida))


def centroide(anel):
    a = x = y = 0
    ox, oy = anel[0][:2]
    for p, q in zip(anel, anel[1:]):
        x0, y0, x1, y1 = p[0] - ox, p[1] - oy, q[0] - ox, q[1] - oy
        c = x0 * y1 - x1 * y0
        a, x, y = a + c, x + (x0 + x1) * c, y + (y0 + y1) * c
    return (ox + x / (3 * a), oy + y / (3 * a), a / 2) if a else (ox, oy, 0)


# ---------------------------------------------------------------- CGE
def baixar_cge(pasta):
    os.makedirs(os.path.join(pasta, "cge"), exist_ok=True)
    hoje = datetime.date.today()
    for i in range(1, DIAS + 1):
        d = hoje - datetime.timedelta(days=i)
        arq = os.path.join(pasta, "cge", f"{d}.html")
        if os.path.exists(arq):
            continue
        url = f"https://www.cgesp.org/v3/alagamentos.jsp?dataBusca={d:%d%%2F%m%%2F%Y}&enviaBusca=Buscar"
        try:
            open(arq, "wb").write(baixar(url, espera=30))
        except OSError as e:
            print("CGE", d, e)
        time.sleep(0.4)


def ler_cge(pasta):
    """[(dia, rua, referência)]"""
    saida = []
    pdir = os.path.join(pasta, "cge")
    for nome in sorted(os.listdir(pdir)):
        t = open(os.path.join(pdir, nome), encoding="utf8", errors="replace").read()
        for m in re.finditer(r'col-local">.*?<br/>(.*?)</li>.*?Refer[^:]*:(.*?)</li>', t, re.S):
            rua, ref = (re.sub(r"\s+", " ", html.unescape(x)).strip() for x in m.groups())
            if rua:
                saida.append((nome[:10], rua, ref))
    return saida


# ---------------------------------------------------------------- ruas
def baixar_ruas(pasta):
    """Blocos vetoriais de zoom 14 do OpenFreeMap, a mesma fonte do mapa."""
    os.makedirs(os.path.join(pasta, "ruas"), exist_ok=True)
    modelo = json.loads(baixar("https://tiles.openfreemap.org/planet"))["tiles"][0]
    n = 2 ** Z
    x = lambda lon: int((lon + 180) / 360 * n)
    y = lambda lat: int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)
    for i in range(x(-46.83), x(-46.36) + 1):
        for j in range(y(-23.38), y(-23.83) + 1):
            arq = os.path.join(pasta, "ruas", f"{i}_{j}.pbf")
            if os.path.exists(arq):
                continue
            for _ in range(3):
                try:
                    dados = baixar(modelo.format(z=Z, x=i, y=j), espera=30)
                    open(arq, "wb").write(gzip.decompress(dados) if dados[:2] == b"\x1f\x8b" else dados)
                    break
                except OSError as e:
                    print("ruas", i, j, e)
                    time.sleep(3)
            time.sleep(0.05)


def campos(b):
    """Campos de uma mensagem protobuf: (número, valor)."""
    i = 0

    def varint():
        nonlocal i
        v = d = 0
        while True:
            c = b[i]
            i += 1
            v |= (c & 127) << d
            if c < 128:
                return v
            d += 7

    while i < len(b):
        k = varint()
        if k & 7 == 0:
            yield k >> 3, varint()
        elif k & 7 == 2:
            t = varint()
            yield k >> 3, b[i:i + t]
            i += t
        else:
            t = 8 if k & 7 == 1 else 4
            yield k >> 3, b[i:i + t]
            i += t


def varints(b):
    v = d = 0
    for c in b:
        v |= (c & 127) << d
        d += 7
        if c < 128:
            yield v
            v = d = 0


def ler_ruas(arq):
    """(nome, [(lon, lat)]) da camada transportation_name de um bloco."""
    tx, ty = map(int, os.path.basename(arq)[:-4].split("_"))
    n = 2 ** Z
    for num, camada in campos(open(arq, "rb").read()):
        if num != 3:
            continue
        partes = list(campos(camada))
        if dict(partes)[1] != b"transportation_name":
            continue
        chaves = [v.decode() for k, v in partes if k == 3]
        valores = [dict(campos(v)).get(1) for k, v in partes if k == 4]
        extensao = dict(partes).get(5, 4096)
        for k, feicao in partes:
            if k != 2:
                continue
            f = dict(campos(feicao))
            tags = list(varints(f.get(2, b"")))
            nome = next((valores[v] for c, v in zip(tags[::2], tags[1::2]) if chaves[c] == "name"), None)
            if not nome:
                continue
            g, x, y, pts = iter(varints(f.get(4, b""))), 0, 0, []
            for comando in g:
                for _ in range(comando >> 3 if comando & 7 != 7 else 0):
                    dx, dy = next(g), next(g)
                    x, y = x + ((dx >> 1) ^ -(dx & 1)), y + ((dy >> 1) ^ -(dy & 1))
                    lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (ty + y / extensao) / n))))
                    pts.append(((tx + x / extensao) / n * 360 - 180, lat))
            yield nome.decode(), pts


def limpar(t):
    t = unicodedata.normalize("NFD", t).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]+", " ", t).strip()


# O CGE abrevia tipo e título ("AV PROF FRANCISCO MORATO"); a comparação ignora os dois
IGNORAR = set("""av avenida r rua al alameda pca pc praca estr estrada est rod rodovia vd viaduto viad pte ponte tn tunel lg largo tv tr travessa via marg marginal
 prof professor professora profa dr doutor dra doutora eng engenheiro engo pres presidente mal marechal gal gen general cel coronel cap capitao
 ten tte tenente sen senador dep deputado gov governador pref prefeito ver vereador pe padre d dom dna dona com comendador cde conde condessa brig brigadeiro
 alm almirante cons conselheiro min ministro des desembargador emb embaixador visc visconde barao br maj major sgto sargento sg cdor fr frei ir irma
 sto santo sta santa s sao ns nsa n nossa sra senhora jorn jornalista arq arquiteto exp expedicionario sd soldado eld reverendo rev mons monsenhor dq duque
 pde marq marques nsra vel velho elevado trv pto ascb desc central expressa local pista sentido altura numero num km
 de da do das dos e a o em no na dr""".split())


def chave_rua(nome):
    fichas = limpar(nome).split()
    uteis = tuple(f for f in fichas if f not in IGNORAR)
    return uteis or tuple(fichas)


def carregar_ruas(pasta):
    ruas = defaultdict(list)
    pdir = os.path.join(pasta, "ruas")
    for arq in os.listdir(pdir):
        for nome, pts in ler_ruas(os.path.join(pdir, arq)):
            # pontos a cada ~40 m: o traçado simplificado tem trechos retos longos
            cheio = []
            for p, q in zip(pts, pts[1:]):
                passos = max(1, int(dist(p, q) / 40))
                cheio += [(p[0] + (q[0] - p[0]) * i / passos, p[1] + (q[1] - p[1]) * i / passos) for i in range(passos)]
            ruas[chave_rua(nome)].append(cheio + pts[-1:])
    return ruas


def dist(a, b):
    return math.hypot((a[0] - b[0]) * 102000, (a[1] - b[1]) * 111000)


def parecidas(ruas, nome):
    """Traçados das ruas com esse nome, ou com um nome que o contém, está contido nele ou
    difere por grafia. Sobra candidato errado, mas só vale o que cruzar a outra rua."""
    k = chave_rua(nome)
    if k in ruas:
        return ruas[k]
    a = set(k)
    if not any(len(f) >= 4 and not f.isdigit() for f in a):
        return []
    achadas = [o for o in ruas if (c := a & set(o)) and (c == a or c == set(o)) and max(map(len, c)) >= 5]
    if not achadas:
        por_texto = {" ".join(o): o for o in ruas}
        achadas = [por_texto[x] for x in difflib.get_close_matches(" ".join(k), por_texto, 3, 0.84)]
    return [pts for o in achadas for pts in ruas[o]]


def cruzamento(ruas, rua, ref):
    """Ponto onde a rua encontra a referência, ou None."""
    if chave_rua(rua) == chave_rua(ref):
        return None
    a, b = parecidas(ruas, rua), parecidas(ruas, ref)
    if not a or not b:
        return None
    grade = defaultdict(list)  # vértices da referência em células de ~200 m
    for pts in b:
        for p in pts:
            grade[int(p[0] * 500), int(p[1] * 500)].append(p)
    melhor = None
    for pts in a:
        for p in pts:
            cx, cy = int(p[0] * 500), int(p[1] * 500)
            for i in (-1, 0, 1):
                for j in (-1, 0, 1):
                    for q in grade.get((cx + i, cy + j), ()):
                        d = dist(p, q)
                        if d < 200 and (melhor is None or d < melhor[0]):
                            melhor = (d, ((p[0] + q[0]) / 2, (p[1] + q[1]) / 2))
    return melhor and melhor[1]


def por_numero(pasta, ruas, rua, ref):
    """Referência que é só um número da rua: endereço no Nominatim, se ficar mesmo nessa rua."""
    m = re.fullmatch(r"(?:(?:altura|alt)\s+(?:do\s+)?)?(?:n|no|num|numero)?\s*(\d{1,5})", limpar(ref))
    tracados = m and parecidas(ruas, rua)
    if not tracados:
        return None
    arq = os.path.join(pasta, "numeros.json")
    memoria = json.load(open(arq, encoding="utf8")) if os.path.exists(arq) else {}
    consulta = f"{limpar(rua)} {m[1]}"
    if consulta not in memoria:
        nome = re.sub(r"^av\b", "avenida", re.sub(r"^r\b", "rua", limpar(rua)))
        url = "https://nominatim.openstreetmap.org/search?" + urllib.parse.urlencode(
            {"format": "json", "limit": 5, "street": f"{m[1]} {nome}", "city": "São Paulo", "country": "Brasil"})
        # só serve resultado de um endereço; a rua inteira não diz onde fica o número
        bons = [x for x in json.loads(baixar(url, espera=30)) if x.get("class") != "highway" and x.get("place_rank", 0) >= 28]
        memoria[consulta] = [float(bons[0]["lon"]), float(bons[0]["lat"])] if bons else None
        json.dump(memoria, open(arq, "w", encoding="utf8"))
        time.sleep(1.1)
    p = memoria[consulta]
    return p if p and min(dist(p, q) for pts in tracados for q in pts) < 120 else None


def gerar_alagamentos(pasta):
    registros = ler_cge(pasta)
    ruas = carregar_ruas(pasta)
    dias, nomes = defaultdict(set), {}
    for dia, rua, ref in registros:
        k = f"{limpar(rua)}|{limpar(ref)}"
        dias[k].add(dia)
        nomes[k] = f"{rua}|{ref}"
    pos = {}
    for k in dias:
        rua, ref = nomes[k].split("|", 1)
        pos[k] = cruzamento(ruas, rua, ref) or por_numero(pasta, ruas, rua, ref)
    achados = {k: p for k, p in pos.items() if p}
    print(f"{len(registros)} alagamentos, {len(dias)} pontos, {len(achados)} localizados "
          f"({sum(len(dias[k]) for k in achados) / max(1, sum(map(len, dias.values()))):.0%} das ocorrências)")

    # junta nomes diferentes do mesmo lugar, a partir dos mais frequentes
    grupos = []
    for k in sorted(achados, key=lambda k: -len(dias[k])):
        g = next((g for g in grupos if dist(g["pos"], achados[k]) < 150), None)
        if g:
            g["dias"] |= dias[k]
            g["chaves"].append(k)
        else:
            grupos.append({"pos": achados[k], "dias": set(dias[k]), "chaves": [k], "nome": nomes[k]})
    r5 = lambda p: [round(p[0], 5), round(p[1], 5)]
    pontos = {k: r5(achados[k]) + [len(g["dias"])] for g in grupos for k in g["chaves"]}
    cronicos = [r5(g["pos"]) + [len(g["dias"]), max(g["dias"]), g["nome"]] for g in grupos if len(g["dias"]) >= 3]
    cronicos.sort(key=lambda c: -c[2])
    datas = sorted(n[:10] for n in os.listdir(os.path.join(pasta, "cge")))
    salvar("alagamentos.json", {"de": datas[0], "ate": datas[-1], "pontos": pontos, "cronicos": cronicos})
    print("recorrentes (3 dias ou mais):", len(cronicos))
    for c in cronicos[:12]:
        print("  ", c)
    faltam = sorted((k for k in dias if k not in achados), key=lambda k: -len(dias[k]))
    print("sem posição:", [(nomes[k], len(dias[k])) for k in faltam[:25]])


def salvar(nome, dados):
    with open(os.path.join(RAIZ, nome), "w", encoding="utf8", newline="\n") as f:
        json.dump(dados, f, ensure_ascii=False, separators=(",", ":"))


if __name__ == "__main__":
    trabalho = sys.argv[1]
    os.makedirs(trabalho, exist_ok=True)
    gerar_enel(trabalho)
    if "--so-enel" not in sys.argv:
        baixar_cge(trabalho)
        baixar_ruas(trabalho)
        gerar_alagamentos(trabalho)
