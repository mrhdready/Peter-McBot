# UI-Konzept: Neuaufbau der Weboberfläche

Stand: 14.12.2026 (WebUI-Sperre ergänzt; erfolgreicher Live-Test vom Nutzer bestätigt). Die Migration ist abgeschlossen: Preact-UI unter `/`, Build-Ausgabe `dist/web-ui/`, `/neu` leitet auf `/` um. Der Schrittplan dokumentiert die Umsetzung; offene Live-/Docker-Prüfungen werden dadurch nicht als bestanden gewertet.

## Historische Ausgangslage vor dem Neuaufbau

Die damalige Oberfläche (`src/ui/`: `app.js`, `index.html`, `style.css`, `viewer.js`) ist mit jeder Funktion gewachsen. Ihre Seitenleiste hatte 15 Bereiche (Navigation, Orte, Bot, Umgebungssuche, Spieler, Inventar, Farm, Holzfäller, Züchter, Koch, Collector, Chat, Skin, Hilfe, Server-Pin).

Probleme:

- **Zu viele Bereiche:** Zwischen Berufen und Navigation muss man weit scrollen.
- **Handy:** Karte und Seitenleiste konkurrieren, die Bedienung ist mühsam.

Ziel ist ein schlüssiges Gesamtkonzept, das sich professionell anfühlt. Die Bedienung wurde neu aufgebaut. Messmodus und die alten Endpunkte `/api/map-performance` und `/api/map` sind entfallen.

## Nutzung

- **Handy:** Status und Inventar prüfen, schnell Position und Job wechseln.
- **Laptop:** Inventar verwalten, steuern, alles andere.
- Die Seite ist oft auf mehreren Geräten gleichzeitig offen (Beobachtung). Ohne aktivierte WebUI-Sperre dürfen alle Geräte steuern; bei aktiver Sperre benötigt jede Seite eine eigene PIN-Freigabe.

## Bedienkonzept

### Grundgerüst

- **Statusleiste (in der freigegebenen UI immer sichtbar):** Verbindung, Leben, Hunger, aktiver Job, **Stopp**.
- **Handy:** feste Tab-Leiste unten (DaisyUI `dock`) mit fünf Zielen, jedes eine Vollbildansicht:
  **Status · Karte · Jobs · Inventar · Mehr**
- **Laptop:** Karte in der Mitte, rechts eine Seitenleiste mit denselben Tabs als Reiter (immer nur einer offen). Das Desktop-Layout gilt ab Tailwinds `lg`-Grenze (1024 CSS-Pixel). Chat bleibt im Tab „Mehr“; eine zusätzliche linke Chatspalte ist nicht umgesetzt.

### Tabs

| Tab | Inhalt |
|---|---|
| Status | Vitalwerte (Leben, Hunger, Luft, Rüstung, Level), Inventar-Slots belegt/frei, Verbindung, aktiver Job |
| Karte | Kartenansicht (Karte/Navigation/3D), Ziel setzen, Orte, Suchtreffer |
| Jobs | Karte „Aktiver Job“ (Status, Pause bis …, Bericht, Aus); darunter Liste aller Berufe (eine Zeile je Beruf mit Kurzinfo und Start). Ein Tippen auf die Zeile öffnet die Einstellungen des Berufs (Liste → Detail, für alle Berufe gleich) |
| Inventar | Raster wie im Spiel: Hotbar, Hauptinventar, Mengen, Haltbarkeitsbalken, Item-Icons; Holen, Weglegen und Abwerfen wie bisher |
| Mehr | WebUI-Sperre, Chat, Spieler, Skin, Hilfe, Version; Umgebungssuche liegt unter „Karte“, Server-Pin unter „Status“ → „Verbindung“ |

### Karte

- **Bedienung:** Ein Finger oder die Maus verschiebt, zwei Finger (Pinch), Mausrad oder Knöpfe zoomen. Antippen einer leeren Stelle wählt sie als Ziel. Antippen eines Pins zeigt seine Infos.
- **Ziel-Panel:** Unten auf dem Handy, im Tab „Karte“ auf dem Laptop. Es zeigt Koordinaten, Entfernung und Vorschau sowie die Knöpfe „Los“ und „Als Ort speichern“. Bei Orten heißt der Knopf „Hierhin gehen“. Langes Drücken gibt es nicht.
- **Knöpfe schweben auf der Karte:** Rechts Zoom +/− und „Bot folgen“. Oben links ein Ebenen-Menü mit 2D/3D, Karte/Navigation, Weltorte ein/aus, Dimension und Legende. Unten links eine Zeile mit dem Feld unter dem Zeiger (nur Laptop) und dem Ladestatus.
- **3D-Viewer:** Er ist ein Modus der Karte (Umschalter im Ebenen-Menü) und wird erst geladen, wenn man ihn wählt. Ziel, Vorschau, Route, Orte und Suchmarkierungen werden mit 2D geteilt. Rechtsklick oder langes Drücken öffnet ein Kontextmenü; „Ziel auswählen“ berechnet die Vorschau, erst „Los“ startet die Navigation. Ziele behalten ihre Standhöhe. Erkannte Funktionsblöcke sind auch an Seitenflächen auswählbar und bekommen beim Zeigen einen gelben Rahmen, der während des geöffneten Menüs erhalten bleibt. Lager öffnen dasselbe Bedienpanel wie in 2D. Bedienung und Grenzen: [viewer.md](viewer.md).
- **Nur Archiv-Modus:** `main.ts` erzeugt Kartenarchiv, Navigationswissen, Orte und Skin-Speicher immer. Die neue UI fragt `GET /api/features` (`{archive, nav, places, skin}`) und zeigt einen Hinweis, wenn etwas fehlt. Den Legacy-Pfad `/api/map` unterstützt sie nicht.
- **Messseite `/?measure=1`:** Entfallen, ebenso `GET /api/map-performance`; keine Messoberfläche in der aktuellen UI.

### WebUI-Sperre

- Unter „Mehr → WebUI-Sperre“ aktiviert eine zweimal eingegebene sechsstellige PIN den Schutz global. Offene Seiten werden über den Live-Kanal gesperrt; zusätzlich erfolgt alle zwei Sekunden eine Statusprüfung. Die Sperre übersteht Server-Neustarts.
- Gesperrt zeigt die Seite ausschließlich eine 2D-Oberflächenkarte der Bot-Dimension mit exakt zentriertem Bot und festem Standardzoom (112 Blöcke entlang der kürzeren Seite, längere Seite höchstens 448). Spieler, Orte, Lager, Routen, Suchtreffer, Tooltips und Kartensteuerung fehlen. Ohne Verbindung oder gültige Position verschwinden Karte und Bot; die Seitenfläche ist transparent.
- „Entsperren“ gibt nur die aktuelle Seite bis zum Neuladen frei. Neue Tabs und andere Geräte benötigen die PIN erneut. „Sperre deaktivieren“ verlangt erneut die aktuelle PIN und setzt PIN und Sperre für alle Geräte zurück. Laufende Bot-Aufgaben und Minecraft-Chat bleiben unverändert.
- Der Server schützt private HTTP-APIs, SSE und den 3D-Socket. Die PIN liegt als gesalzener Hash in `data/web-lock.json`; Freigabetokens bleiben im Arbeitsspeicher. Fehlversuche, Speicherfehler und manueller Reset sind in der [README](../README.md) beschrieben.
- Prüfstand vom 14.12.2026: automatisierte Tests und Browserprüfung mit simuliertem Bot bestanden; erfolgreicher Live-Test vom Nutzer bestätigt. Einzelne Sicherheits- und Fehlerfälle sind dadurch nicht zusätzlich als live geprüft ausgewiesen.

### Inventar-Icons

Die Icons kommen aus dem Item-Atlas (`/viewer/items.png`/`items.json`), der nur mit `MINECRAFT_EULA=true` und Mojang-Cache existiert. Ohne Cache erscheint ein Kürzel auf einer Farbe, die aus dem Item-Namen abgeleitet ist. Name und Menge stehen im Tooltip bzw. erscheinen auf dem Handy beim Antippen.

### Rückfragen

- **Mit Rückfrage:** Trennen, Item abwerfen, Ort löschen, Skin löschen, Server-Pin bestätigen.
- **Ohne Rückfrage:** Stopp (muss sofort wirken), Navigation, Job an/aus, Holen und Weglegen.

### Optik

- Neutrales Dashboard mit Minecraft-Item- und Block-Icons.
- Hell/dunkel nach Systemeinstellung (DaisyUI-Themes).
- Sprache bleibt Deutsch.
- UI-Einstellungen (Zoom, Tab, POI-Sichtbarkeit) gelten pro Browser (`localStorage`).
- Ein PWA-Manifest und ein Service-Worker sind nicht umgesetzt.

## Technik

### Stack

Alle Pakete werden als Entwicklungsabhängigkeiten exakt gepinnt, weil sie ins Bundle gehen.

| Paket | Zweck |
|---|---|
| `preact`, `@preact/signals` | Komponenten; der SSE-Snapshot schreibt in Signals, nur betroffene Komponenten rendern neu |
| `vite`, `@preact/preset-vite` | Build und Dev-Server |
| `tailwindcss`, `@tailwindcss/vite`, `daisyui` | Styling, Themes, Bausteine (`dock`, `tabs`, `card`, `modal`, `stat`, `badge`) |
| `vitest`, `happy-dom`, `@testing-library/preact` | UI-Tests |

`ignoreScripts: true` bleibt. Native Binaries (esbuild, Rollup, Tailwind `oxide`, lightningcss) kommen über optionale Plattformpakete. esbuild funktioniert so bereits heute.

### Struktur

- `ui/`: `index.html`, `src/**/*.tsx`, `vite.config.mts`, `tsconfig.json` (strict). Snapshot- und API-Typen stehen vorerst handgeschrieben in `ui/src/api.ts` (nur die Felder, die die UI liest). Ein direkter `import type` aus `src/` würde das Backend mit DOM- und Bundler-Einstellungen typprüfen; ob sich das sauber lösen lässt (etwa über `.d.ts` aus dem Backend-Build), ist offen.
- Build: `pnpm build` = `bump-build.cjs` → `tsc` → `tsc -p ui` → `vite build --config ui/vite.config.mts` → `build-viewer.cjs`. Die Weboberfläche liegt in `dist/web-ui/`, der getrennte 3D-Viewer in `dist/ui/viewer/`. Vite bettet die Versionsnummer aus `src/ui/version.txt` ins Bundle ein.
- `web.ts` liefert die Vite-Ausgabe statisch aus: gehashte Assets mit `Cache-Control: immutable`, `index.html` mit `no-cache`. Die frühere Platzhalter-Ersetzung für Inline-Stile und -Skripte ist entfernt.
- Entwicklung: `pnpm dev:ui` startet den Vite-Dev-Server mit Hot-Reload und Proxy für `/api` und SSE zum laufenden Bot. Der Proxy schreibt den `Origin`-Header um, damit die Origin-Prüfung POSTs nicht ablehnt.
- Die Karten-Canvas (Kacheln, Relief, Navigationsraster, Pins, Hit-Test, Zoom, Ziehen) bleibt im `MapController`. `ViewerPane` lädt `viewer.js` bei Bedarf und reicht gemeinsame Markierungen und Auswahl-Callbacks durch; `viewer-map.js` ergänzt 3D-Markierungen, Blockauswahl und Hervorhebung. Zielwahl, Vorschau und Bedienpanels verwenden dieselben UI-Zustände in beiden Ansichten.

### API

Web-UI und Skripte verwenden die HTTP-API; ein Gehirn-Client ist geplant. Die Inventarerweiterung ist umgesetzt:

- `GET /api/inventory` liefert `slots` (36 Einträge, `null` oder `{name, count, damage?, maxDurability?}`) und `selected` (gewählter Hotbar-Slot). `items` enthält weiterhin die Summen je Item.
- Haltbarkeit: `Damage` wird aus dem Item-NBT gelesen; `maxDurability` kommt aus minecraft-data.

### Tests

- UI: Vitest mit happy-dom unter `ui/**/*.test.ts` und `ui/**/*.test.tsx`. Sie verwenden die `vite.config.mts` mit und testen echte Klicks und Eingaben.
- Backend: `node --test test/*.test.cjs` wie bisher. `pnpm test` startet beide Runner.
- Vite und Vitest sind getrennt gepinnt (`package.json`); bei Updates muss ihre Kompatibilität geprüft werden.
- Die früheren Tests der Inline-Oberfläche sind entfernt; Backend-HTTP-Tests und die Preact-Tests bleiben getrennt.

### Docker und CI

- Arcane (dev) und GitHub Actions (main) bauen beide über das `Dockerfile`.
- Das Dockerfile kopiert `ui/` einschließlich `vite.config.mts` und führt nach `pnpm build` ein `CI=true pnpm prune --prod` aus, damit keine Entwicklungsabhängigkeiten im Laufzeit-Image landen.
- Test-Build auf der Debian-VM unverändert: `pnpm install --frozen-lockfile && pnpm test`.

## Migration

Die parallele Migration unter `/neu` ist abgeschlossen. `/` liefert die neue Vite-Ausgabe; `/neu` leitet auf `/` um. Dateien der früheren Oberfläche unter `src/ui/` werden vom regulären Webserver nicht mehr ausgeliefert; `src/ui/viewer.js` bleibt die Quelle des getrennten 3D-Bundles.

## Schrittplan

Die Schritte wurden während der Migration unter `/neu` aufgebaut; heute gilt ausschließlich `/`.

- [x] 1. Machbarkeitstest: Abhängigkeiten installieren (ohne Install-Scripts), Vite-Build, Docker-Build, leerer Preact-Bildschirm unter `/neu`, `pnpm prune --prod` (Tests und /neu auf der VM bestätigt; Docker-Build mit prune noch offen)
- [x] 2. Grundgerüst: SSE → Signals, Statusleiste mit Stopp, Tab-Leiste (Handy) und Seitenleiste (Laptop)
- [x] 3. Status-Tab: Vitalwerte, Job, Verbindung
- [x] 4a. Karte anzeigen: Kacheln, Karte/Navigation, Dimension, Verschieben, Zoom inkl. Pinch, Bot folgen, Bot- und Spieler-Pins, Legende, Feldinfo
- [x] 4b. Ziel und Navigation: Ziel per Tippen, Vorschau, Los, laufende Route, Orte (Liste, Speichern, Löschen, Verlauf) mit Pins
- [x] 4c. Weitere Pins: Weltorte mit Ein/Aus, Suchtreffer, Drops
- [x] 5. Jobs: Liste → Detail für alle Berufe
- [x] 6. Inventar-Raster mit API-Erweiterung (`slots`, `selected`, Haltbarkeit) und Icons
- [x] 7. „Mehr“: Chat, Spieler, Suche, Skin, Server-Pin, Hilfe; 3D-Viewer als Kartenmodus (lazy). Die Umgebungssuche steckt schon im Tab „Karte“ (4c); die Server-Pin-Entscheidung sitzt in der Karte „Verbindung“ im Status-Tab, wo der Hinweis ohnehin erscheint.
- [x] 8. Umschalten: `/neu` → `/`, alte UI und alte UI-Tests löschen, `CLAUDE.md`, `AGENTS.md` und `docs/` anpassen. Entschieden: Messmodus (`/?measure=1`, `/api/map-performance`) und die alte `/api/map` entfallen; `/neu` leitet auf `/` um; Build-Ausgabe `dist/web-ui/`.
