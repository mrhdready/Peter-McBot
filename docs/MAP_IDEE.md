# Weltwissen und Langstrecken-Navigation (Spezifikation)

Stand: 03.12.2026. Ergebnis einer Design-Befragung; ersetzt die ursprüngliche Ideennotiz.

## Ziel

Der Bot soll die Welt auch außerhalb der geladenen Chunks kennen. Kurzfristig ermöglicht das Langstrecken-Navigation, langfristig dient es einem LLM, das Jobs bewertet und entscheidet, wo sie sinnvoll umgesetzt werden. Die WebUI zeigt das Wissen zur visuellen Kontrolle. Automatisch erkannte Orte sollen schnell wiedergefunden werden.

Dafür wird die bisherige Regel „historische Kartendaten dienen nur der Anzeige“ gelockert:

- Historisches Wissen liefert nur **Zwischenziele** (Grobplanung).
- Jeder ausgeführte Abschnitt (Laufen, Kollision, Umplanen) verwendet weiterhin **ausschließlich den Live-Cache**.
- Live schlägt Historie: Widersprechen Live-Daten dem gespeicherten Wissen, wird das Wissen korrigiert.

## Abgrenzung

Nicht Teil dieser Umsetzung: die LLM-Anbindung selbst, Dimensionswechsel über Portale, Truheninhalte, Tiere.

## Befunde zur Ausgangslage

- Die Kartenkacheln speichern bereits Blockname, Höhe und Bestätigung pro Spalte (`SurfaceCell`). Eine eigene Höhenkarte für die Anzeige ist überflüssig.
- Diese Höhe ist der **oberste Nicht-Luft-Block** (Baumkronen, Dächer, Nether-Decke) und damit für Navigation ungeeignet.
- Ziele außerhalb der geladenen Chunks werden bisher abgelehnt (`navigation.ts`).

## Datenschichten

Alle Daten liegen in eigenen Dateien neben den Kacheln: `data/maps/<server+welt>/<dimension>/nav/<chunkX>,<chunkZ>.json`. Kacheln, ihre Fingerabdrücke, ETags und Merge-Regeln bleiben unverändert.

### 1. Trasse (alle Dimensionen)

Ein dünner 3D-Graph aus Positionen, auf denen der Bot tatsächlich gestanden hat.

- **Knoten:** Blockspalte x/z und Fußhöhe y (1/16-Genauigkeit), auf deren Blockmitte der Bot live stehen kann.
- **Kanten:** Schritte zwischen zwei nacheinander besuchten Knoten mit horizontalem Abstand ≤ 1 (auch diagonal) und |Δy| ≤ 1. Weiter entfernte Sprünge (Teleport, Korrektur, Lücke) erzeugen keine Kante.
- Mehrere Ebenen (Brücke über Straße, Stockwerke, Höhlen) sind verschiedene Knoten mit gleichem x/z.
- Aufzeichnung bei **jeder** Bewegung am Boden, unabhängig vom Auslöser (UI, Chat, Farm, Jobs). Schwimmen wird nicht aufgezeichnet.
- Speicherung: Jeder Knoten liegt in der Datei seines Chunks, mit Verweisen `[dx, dy, dz]` auf seine Nachbarn. Kanten werden in beiden Endpunkten gespeichert, sodass Chunk-Grenzen keine Sonderfälle sind. Der Planer nutzt eine Kante nur, wenn beide Endpunkte existieren.
- **Ungültig werden:** Ist ein Knoten im Live-Cache bekannt und nicht mehr stehbar, werden Knoten und Verweise gelöscht. Unbekannte Daten löschen nichts.

### 2. Raster (Overworld und End)

Pro Blockspalte die höchste **stehbare** Fläche mit Flags.

- Stehbar heißt: `canStandAt` auf der Blockmitte (fester Untergrund, Kopffreiheit), **nicht** auf Laub oder Holzstämmen. Unter Bäumen wird so der Boden gefunden. Dächer werden nicht erkannt; Gebäude deckt die Trasse ab.
- Flags (Bitmaske): `0` bekannt, aber nicht passierbar (z. B. Boden unter einem Stamm), `1` begehbar, `2` Wasser (schwimmbar), `4` gefährlich und gesperrt (oberster relevanter Block ist Lava, Feuer, Magma, Kaktus, Lagerfeuer, Beerenbusch, Wither-Rose oder Pulverschnee). Diese Blöcke haben im Chunk-Worker absichtlich keine Kollisionsform und werden deshalb über den Namen erkannt.
- Andere Blöcke ohne Kollisionsform im Chunk-Worker (z. B. Eis, Seelensand, Schleim, Honig, Spinnennetz) gelten wie in der Live-Navigation als unbekannt; die Spalte bleibt `null`.
- Eine Spalte wird nur vergeben, wenn alles oberhalb der gefundenen Fläche bekannt ist. Unbekannt bleibt `null`.
- Merge: Eine neue, bekannte Live-Beobachtung ersetzt den alten Wert, auch wenn er „schlechter“ ist (Live schlägt Historie). Eine unbekannte Beobachtung ändert nichts.
- Im Nether wird kein Raster gespeichert (Decke), nur die Trasse.

### 3. Aktualität

`observedAt` (ms) pro Chunk-Datei: letzte Live-Beobachtung. Gilt für Raster, später auch Orte und Ressourcen.

### 4. Orte (Phase 4)

Automatisch erkannte Funktionsblöcke mit exakter Position: Truhen, Betten, Werkbank, Öfen, Lagerfeuer und ähnliche. Getrennt von den manuellen Orten in `places.ts`. Verschwindet der Block live, wird der Eintrag entfernt. Türen gehören nicht dazu; sie stecken in den Trassen-Kanten.

### 5. Ressourcen (Phase 4)

Zählwerte pro Chunk für eine feste Liste von Blockgruppen: Farmland/Feldfrüchte, Holzstämme, Bambus, Zuckerrohr, Wasser. Keine Tiere.

## Grobplaner und Langstrecke (Phase 3)

- A* in Blockauflösung auf der Vereinigung aus Trassen-Kanten und Raster-Kanten.
- Raster-Kanten: 4 Hauptrichtungen, |Δy| ≤ 1, Kosten nach den vorhandenen `COST_*` (+`COST_EDGE` neben Abhängen, `COST_SWIM` im Wasser, gefährliche Zellen gesperrt).
- Trassen-Kanten erhalten einen Bonus (Faktor ≈ 0,7), weil sie bewiesen sind. Geschlossene Türen kosten wie live `COST_DOOR`.
- Ausführung als zeitlich aufgeteilter Job im 50-ms-Tick, mit eigenem Knotenlimit (≈ 250 000) und Zeitlimit (≈ 10 s). Die nötigen Dateien lädt ein vorgeschalteter asynchroner Schritt. Eine hierarchische Planung pro Chunk folgt nur, wenn Messungen sie erfordern.
- **Zwischenziel:** der am weitesten entfernte Grobpfad-Punkt in einem vollständig geladenen Chunk, mit 1 Chunk Abstand zum Rand. Kurz vor Erreichen wird bereits das nächste gesetzt, damit der Bot nicht anhält.
- **Scheitern:** Die betroffenen Kanten werden aus dem Wissen entfernt, danach wird ab der aktuellen Position neu grob geplant. Nach 3 Grob-Umplanungen ohne Fortschritt scheitert die Navigation mit Meldung.
- **Auslösen:** Ein normales `navigate`-Ziel außerhalb der geladenen Chunks nutzt automatisch die Grobplanung, statt abgelehnt zu werden. Abgelehnt wird nur, wenn das Ziel unbekannt ist oder kein Grobpfad existiert. Chat `go <place>` profitiert direkt.

## WebUI (Phase 2)

- Die Ansichtsauswahl `#world-view` erhält neben „Karte“ und „3D“ die Option **„Navigation“** (kein zusätzlicher Schalter, der die Karte verdecken würde).
- „Navigation“ verwendet dieselbe Karten-Canvas mit Ziehen, Zoom, Pins und Zielwahl, aber Navigationsfärbung statt Blockfarben: begehbar grün, Wasser blau, gefährlich rot, unbekannt grau. Höhentönung und Relief bleiben, damit das Gelände erkennbar ist. Die Trasse wird als Linie darüber gezeichnet.
- Eigene Endpunkte pro Chunk mit ETag, analog zu den Kacheln.
- Automatisch erkannte Orte erscheinen als eigene Pin-Art (🛏️, 📦, 🔥 …) mit Hover-Overlay auf Karte und Navigation, nicht im 3D-Viewer.

## Welt-API für ein späteres LLM (Phase 5)

Nur lesend, z. B.:

- `GET /api/world/pois?near=…` – automatisch erkannte Orte
- `GET /api/world/resources?near=…&radius=…` – Ressourcen-Zählwerte mit `observedAt`
- `GET /api/world/reach?to=…` – geschätzte Wegkosten über den Grobplaner

## Umsetzungsphasen

1. Trasse und Raster aufzeichnen und speichern (`nav-archive.ts`, Raster-Berechnung in `world.ts`, Aufzeichnung im Bot-Tick) – umgesetzt
2. Ansicht „Navigation“ in der WebUI mit Endpunkten – umgesetzt (`/api/nav/tile`, Manifest mit `nav=1`)
3. Grobplaner und Langstrecken-Navigation – umgesetzt (`coarse-planner.ts`, Langstreckenmodus im `Navigator`). Abweichungen:
   - Ein gescheiterter Abschnitt sperrt die betroffenen Grobpfad-Knoten nur für diese Navigation. Dauerhaft entfernt werden Trassenknoten weiterhin nur, wenn Live-Daten sie als nicht stehbar zeigen; so löscht z. B. ein Spieler in einer Tür keine Trasse.
   - Am Ende jedes Abschnitts, für den noch kein Folgeabschnitt vorausgeplant werden konnte, bremst der Bot und wartet bis zu 10 s auf Chunks.
   - Die Vorschau (`/api/preview`) plant weiterhin nur innerhalb der geladenen Chunks.
4. Automatische Orte und Ressourcen – umgesetzt (`columnFeatures` in `world.ts`, nur vollständig bekannte Spalten). Festlegungen:
   - Orte liegen je Dimension in einem Index `<dimension>/nav/pois.json` (Chunk → Liste `[art, x, y, z]`), damit Karte und spätere Welt-API sie ohne Laden aller Chunk-Dateien lesen. Arten: `storage`, `bed`, `crafting`, `cooking`, `magic`. Benachbarte Blöcke derselben Art (Bett-Hälften, Doppeltruhen) sind ein Eintrag.
   - Ressourcen stehen als `resources` (Gruppe → Anzahl) in der Chunk-Datei; Wasser zählt auch Wasser in wassergeflutenen Blöcken. Ältere Dateien ohne Feld laden mit `null`.
   - `GET /api/world/pois?dimension=N` (ETag) liefert die Orte schon jetzt für die UI; Filter wie `near` folgen in Phase 5.
5. Lesende Welt-API – umgesetzt. Statt `near=…` nehmen alle Endpunkte `dimension` und Blockkoordinaten `x`/`z`:
   - `GET /api/world/pois?dimension&x&z[&radius][&kind][&limit]`: Orte nach Abstand sortiert, mit `distance` und `total`. Ohne Filter die ganze Liste mit ETag (für die Karte).
   - `GET /api/world/resources?dimension&x&z[&radius]`: Radius standardmäßig 64, höchstens 128 Blöcke. Alle Chunks, die das Quadrat x ± radius, z ± radius berühren. Ausgegeben werden `chunks` (Anzahl im Bereich), `observed` (vollständig beobachtet), `totals`, `perChunk` mit `observedAt` sowie ältester und neuester Zeitpunkt.
   - `GET /api/world/reach?dimension&x&z[&y][&fromX&fromY&fromZ]`: Start ist der Bot, wenn er in dieser Dimension gespawnt ist, sonst muss ein Start angegeben werden. Der Grobplaner läuft in Zeitscheiben, immer nur eine Schätzung gleichzeitig (sonst 429). Antwort: `reachable`, `cost` (Einheiten der `COST_*`), `steps`, `straight` (Luftlinie) oder `reason`.
