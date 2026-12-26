#!/usr/bin/env python3
"""Gera dados/zonas.json: as cinco zonas de São Paulo, a partir de dados/distritos.geojson.

Uso: python ferramentas/gerar-zonas.py   (não consulta a internet; rode depois do gerar-geo.py)

A divisão segue as regiões da Prefeitura, que agrupam as subprefeituras (Norte 1 e 2, Leste 1
e 2 e Sul 1 e 2 viram uma só). Por isso Vila Mariana e Ipiranga são Sul, Mooca é Leste e
Pinheiros é Oeste. Não é a mesma coisa que as cores dos ônibus ou das placas de rua.
Os 96 distritos foram conferidos em 26/12/2026 com a tabela "Regiões, Subprefeituras e Distritos
Municipais" (2023), da Prefeitura (SMUL/Geoinfo).

Cada distrito foi simplificado sozinho, então as bordas vizinhas não têm os mesmos pontos.
Para achar o limite entre zonas, olhamos o que existe dos dois lados de cada trecho.
"""
import json
import math
import os

DADOS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "dados")
LADO_M = 60        # a que distância da borda olhar
FALHA_M = 400      # interrupções menores que isto são emendadas; pedaços soltos menores, descartados

ZONAS = {
    "Centro": "Bela Vista, Bom Retiro, Cambuci, Consolação, Liberdade, República, Santa Cecília, Sé",
    "Zona Norte": "Anhanguera, Brasilândia, Cachoeirinha, Casa Verde, Freguesia do Ó, Jaçanã, Jaraguá, Limão, "
                  "Mandaqui, Perus, Pirituba, Santana, São Domingos, Tremembé, Tucuruvi, Vila Guilherme, "
                  "Vila Maria, Vila Medeiros",
    "Zona Oeste": "Alto de Pinheiros, Barra Funda, Butantã, Itaim Bibi, Jaguara, Jaguaré, Jardim Paulista, Lapa, "
                  "Morumbi, Perdizes, Pinheiros, Raposo Tavares, Rio Pequeno, Vila Leopoldina, Vila Sônia",
    "Zona Sul": "Campo Belo, Campo Grande, Campo Limpo, Capão Redondo, Cidade Ademar, Cidade Dutra, Cursino, "
                "Grajaú, Ipiranga, Jabaquara, Jardim São Luís, Jardim Ângela, Marsilac, Moema, Parelheiros, "
                "Pedreira, Sacomã, Santo Amaro, Saúde, Socorro, Vila Andrade, Vila Mariana",
    "Zona Leste": "Aricanduva, Artur Alvim, Belém, Brás, Cangaíba, Carrão, Cidade Líder, Cidade Tiradentes, "
                  "Ermelino Matarazzo, Guaianases, Iguatemi, Itaim Paulista, Itaquera, Jardim Helena, "
                  "José Bonifácio, Lajeado, Mooca, Pari, Parque do Carmo, Penha, Ponte Rasa, Sapopemba, "
                  "São Lucas, São Mateus, São Miguel, São Rafael, Tatuapé, Vila Curuçá, Vila Formosa, "
                  "Vila Jacuí, Vila Matilde, Vila Prudente, Água Rasa",
}
# Lugar do nome, escolhido à mão: longe das linhas e dos avisos, quando dá
ROTULOS = {"Centro": [-46.6420, -23.5400], "Zona Norte": [-46.6700, -23.4720], "Zona Oeste": [-46.7450, -23.5720],
           "Zona Sul": [-46.7000, -23.6900], "Zona Leste": [-46.4800, -23.5650]}

KX, KY = 111320 * math.cos(math.radians(23.6)), 110574


def dentro(x, y, anel):
    r = False
    for (x1, y1), (x2, y2) in zip(anel, anel[1:]):
        if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / (y2 - y1) + x1:
            r = not r
    return r


def metros(a, b):
    return math.hypot((a[0] - b[0]) * KX, (a[1] - b[1]) * KY)


def main():
    with open(os.path.join(DADOS, "distritos.geojson"), encoding="utf8") as f:
        feats = json.load(f)["features"]
    zona_de = {d: z for z, ds in ZONAS.items() for d in ds.split(", ")}
    nomes = {f["properties"]["nome"] for f in feats}
    assert nomes == set(zona_de), f"distritos sem zona ou sobrando: {nomes ^ set(zona_de)}"

    aneis = []   # (zona, anel, caixa)
    for f in feats:
        for poli in f["geometry"]["coordinates"]:
            a = poli[0]
            xs, ys = [p[0] for p in a], [p[1] for p in a]
            aneis.append((zona_de[f["properties"]["nome"]], a, (min(xs), min(ys), max(xs), max(ys))))

    def zona_em(x, y):
        for z, a, (x1, y1, x2, y2) in aneis:
            if x1 <= x <= x2 and y1 <= y <= y2 and dentro(x, y, a):
                return z
        return None

    ordem = list(ZONAS)
    linhas = {"zona": [], "cidade": []}
    for z, anel, _ in aneis:
        tipos = []
        for a, b in zip(anel, anel[1:]):
            m = metros(a, b)
            if not m:
                tipos.append(None)
                continue
            mx, my = (a[0] + b[0]) / 2, (a[1] + b[1]) / 2
            nx, ny = -(b[1] - a[1]) * KY / m * LADO_M / KX, (b[0] - a[0]) * KX / m * LADO_M / KY
            lados = {zona_em(mx + nx, my + ny), zona_em(mx - nx, my - ny)}
            outra = lados - {z}
            if z not in lados or len(outra) != 1:
                tipos.append(None)
            else:
                o = outra.pop()
                # o limite entre duas zonas aparece nos dois lados: desenhamos só o da primeira
                tipos.append("cidade" if o is None else "zona" if ordem.index(z) < ordem.index(o) else None)
        # começa o anel numa troca de tipo, para não partir um trecho ao meio
        n = len(tipos)
        ini = next((i for i in range(n) if tipos[i] != tipos[i - 1]), 0)
        pts = anel[:-1]
        trechos = []   # [tipo, [pontos]]
        for k in range(n):
            i = (ini + k) % n
            a, b = pts[i], pts[(i + 1) % n]
            if trechos and trechos[-1][0] == tipos[i]:
                trechos[-1][1].append(b)
            else:
                trechos.append([tipos[i], [a, b]])
        comp = lambda t: sum(metros(p, q) for p, q in zip(t[1], t[1][1:]))
        i = 1
        while i < len(trechos) - 1:
            ant, eu, prox = trechos[i - 1:i + 2]
            if eu[0] != ant[0] and ant[0] == prox[0] and ant[0] and comp(eu) < FALHA_M:
                trechos[i - 1:i + 2] = [[ant[0], ant[1] + eu[1][1:] + prox[1][1:]]]
            else:
                i += 1
        for t in trechos:
            if t[0] and comp(t) >= FALHA_M:
                linhas[t[0]].append(t[1])

    ponto = lambda z: {"type": "Feature", "properties": {"nome": z}, "geometry": {"type": "Point", "coordinates": ROTULOS[z]}}
    saida = {
        "distritos": zona_de,
        "limites": {"type": "FeatureCollection", "features": [
            {"type": "Feature", "properties": {"tipo": t}, "geometry": {"type": "MultiLineString", "coordinates": ls}}
            for t, ls in linhas.items()]},
        "nomes": {"type": "FeatureCollection", "features": [ponto(z) for z in ZONAS]},
    }
    for z, p in ROTULOS.items():
        assert zona_em(*p) == z, f"nome fora da zona: {z}"
    caminho = os.path.join(DADOS, "zonas.json")
    with open(caminho, "w", encoding="utf8", newline="\n") as f:
        json.dump(saida, f, ensure_ascii=False, separators=(",", ":"))
    print({t: len(ls) for t, ls in linhas.items()}, os.path.getsize(caminho), "bytes")


if __name__ == "__main__":
    main()
