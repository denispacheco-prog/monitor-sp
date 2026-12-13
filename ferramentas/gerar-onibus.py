"""Gera dados/onibus/*.json a partir do GTFS público da SPTrans.

    python ferramentas/gerar-onibus.py [gtfs.zip]

indice.json      [ ["702U-10", "Nome da linha"], ... ]
<linha>.json     { l, nome, s: [ { sl, dest, dias, freq, t, p } ] }, um item por sentido
  sl    sentido na API Olho Vivo (1 ou 2)
  dias  "1111100": de segunda a domingo, quando circula
  freq  intervalo previsto em minutos para cada hora do dia (0 = não circula)
  t     traçado: [lon, lat, dlon, dlat, ...] em centésimos de milésimo de grau, em diferenças
  p     paradas: [código na API, nome, referência, lon, lat]
"""
import csv
import io
import json
import math
import os
import re
import shutil
import sys
import urllib.request
import zipfile
from collections import defaultdict

URL = "https://www.sptrans.com.br/umbraco/Surface/PerfilDesenvolvedor/BaixarGTFS"
SAIDA = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "dados", "onibus")
SEMANA = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")


def simplificar(pts, tol=6):
    """Douglas-Peucker em metros, sem recursão."""
    if len(pts) < 3:
        return pts
    fica, pilha = {0, len(pts) - 1}, [(0, len(pts) - 1)]
    xy = [(p[0] * 102000, p[1] * 111000) for p in pts]
    while pilha:
        a, b = pilha.pop()
        (ax, ay), (bx, by) = xy[a], xy[b]
        dx, dy = bx - ax, by - ay
        n2, pior, i_pior = dx * dx + dy * dy, tol, None
        for i in range(a + 1, b):
            px, py = xy[i][0] - ax, xy[i][1] - ay
            u = max(0, min(1, (px * dx + py * dy) / n2)) if n2 else 0
            d = math.hypot(px - u * dx, py - u * dy)
            if d > pior:
                pior, i_pior = d, i
        if i_pior is not None:
            fica.add(i_pior)
            pilha += [(a, i_pior), (i_pior, b)]
    return [pts[i] for i in sorted(fica)]


def romanos(t):
    """O GTFS escreve "Pedro Ii" e "Biomédicas I E Ii"."""
    return re.sub(r"\b(I[iv]{1,2}|V[i]{1,3})\b", lambda m: m[0].upper(), t.strip())


def main():
    if len(sys.argv) > 1:
        dados = open(sys.argv[1], "rb").read()
    else:
        dados = urllib.request.urlopen(urllib.request.Request(URL, headers={"User-Agent": "Mozilla/5.0"}), timeout=300).read()
    z = zipfile.ZipFile(io.BytesIO(dados))
    ler = lambda nome: csv.DictReader(io.TextIOWrapper(z.open(nome), "utf-8-sig"))

    dias = {c["service_id"]: "".join(c[d] for d in SEMANA) for c in ler("calendar.txt")}
    rotas = {r["route_id"]: r["route_long_name"] for r in ler("routes.txt") if r["route_type"] == "3"}
    paradas = {s["stop_id"]: s for s in ler("stops.txt")}
    viagens = [t for t in ler("trips.txt") if t["route_id"] in rotas]
    tracados, ordem, freq = defaultdict(list), defaultdict(list), defaultdict(lambda: [0] * 24)
    usados = {t["shape_id"] for t in viagens}
    for r in ler("shapes.txt"):
        if r["shape_id"] in usados:
            tracados[r["shape_id"]].append((int(r["shape_pt_sequence"]), float(r["shape_pt_lon"]), float(r["shape_pt_lat"])))
    for r in ler("stop_times.txt"):
        ordem[r["trip_id"]].append((int(r["stop_sequence"]), r["stop_id"]))
    for r in ler("frequencies.txt"):
        h = int(r["start_time"][:2])
        if h < 24:
            freq[r["trip_id"]][h] = round(int(r["headway_secs"]) / 60)

    linhas = {}
    for t in viagens:
        linha = linhas.setdefault(t["route_id"], {"l": t["route_id"], "nome": romanos(rotas[t["route_id"]]), "s": []})
        pts = simplificar([(lon, lat) for _, lon, lat in sorted(tracados[t["shape_id"]])])
        difs, ant = [], (0, 0)
        for lon, lat in pts:
            p = (round(lon * 1e5), round(lat * 1e5))
            difs += [p[0] - ant[0], p[1] - ant[1]]
            ant = p
        ps = []
        for _, cod in sorted(ordem[t["trip_id"]]):
            s = paradas[cod]
            ref = s["stop_desc"].strip()
            ps.append([int(cod), romanos(s["stop_name"]), ref, round(float(s["stop_lon"]), 5), round(float(s["stop_lat"]), 5)])
        linha["s"].append({"sl": int(t["direction_id"]) + 1, "dest": romanos(t["trip_headsign"]), "dias": dias[t["service_id"]],
                           "freq": freq[t["trip_id"]], "t": difs, "p": ps})

    shutil.rmtree(SAIDA, ignore_errors=True)
    os.makedirs(SAIDA)
    gravar = lambda nome, d: open(os.path.join(SAIDA, nome + ".json"), "w", encoding="utf8", newline="\n").write(
        json.dumps(d, ensure_ascii=False, separators=(",", ":")))
    for nome, linha in linhas.items():
        linha["s"].sort(key=lambda s: s["sl"])
        gravar(nome, linha)
    gravar("indice", sorted([n, l["nome"]] for n, l in linhas.items()))
    tam = [os.path.getsize(os.path.join(SAIDA, f)) for f in os.listdir(SAIDA)]
    print(len(linhas), "linhas,", sum(tam) // 1024, "KB no total, maior arquivo", max(tam) // 1024, "KB")


if __name__ == "__main__":
    main()
