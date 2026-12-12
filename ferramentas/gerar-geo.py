"""Gera os GeoJSON estáticos do mapa a partir do OpenStreetMap (Overpass).

    python ferramentas/gerar-geo.py

Saída em dados/: linhas.geojson (metrô, monotrilho e trens), estacoes.geojson
e distritos.geojson (os 96 distritos do município). Só precisa rodar de novo
quando uma linha ou estação nova abrir. Dados © colaboradores do OpenStreetMap (ODbL).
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


def gerar_linhas(local=None):
    ids = ",".join(str(r) for l in LINHAS.values() for r in l["rel"])
    dados = overpass(f"[out:json][timeout:180];relation(id:{ids});out geom;", local)
    por_rel = {e["id"]: e for e in dados["elements"]}
    linhas, estacoes = [], {}
    for num, info in LINHAS.items():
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
    for num, info in LINHAS.items():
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
    salvar("linhas.geojson", linhas)
    salvar("estacoes.geojson", feats)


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


def salvar(nome, feats):
    os.makedirs(SAIDA, exist_ok=True)
    caminho = os.path.join(SAIDA, nome)
    with open(caminho, "w", encoding="utf8") as f:
        json.dump({"type": "FeatureCollection", "features": feats}, f, ensure_ascii=False, separators=(",", ":"))
    print(f"{nome}: {len(feats)} feições, {os.path.getsize(caminho) // 1024} KB")


if __name__ == "__main__":
    # Opcional: JSONs do Overpass já baixados (linhas, distritos), para não consultar de novo
    gerar_linhas(sys.argv[1] if len(sys.argv) > 1 else None)
    gerar_distritos(sys.argv[2] if len(sys.argv) > 2 else None)
