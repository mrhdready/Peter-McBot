# UI-Konzept: Neuaufbau der Weboberfläche

Stand: 11.12.2026. Ergebnis einer Konzeptrunde; Umsetzung schrittweise nach dem Plan unten.

## Ausgangslage

Die Oberfläche (`src/ui/`: `app.js`, `index.html`, `style.css`, `viewer.js`) ist mit jeder Funktion gewachsen. Die Seitenleiste hat 15 Bereiche (Navigation, Orte, Bot, Umgebungssuche, Spieler, Inventar, Farm, Holzfäller, Züchter, Koch, Collector, Chat, Skin, Hilfe, Server-Pin).

Probleme:

- **Zu viele Bereiche:** Zwischen Berufen und Navigation muss man weit scrollen.
- **Handy:** Karte und Seitenleiste konkurrieren, die Bedienung ist mühsam.

Ziel ist ein schlüssiges Gesamtkonzept, das sich professionell anfühlt. Die Bedienung darf sich deutlich ändern, Funktionen fallen nicht weg.

## Nutzung

- **Handy:** Status und Inventar prüfen, schnell Position und Job wechseln.
- **Laptop:** Inventar verwalten, steuern, alles andere.
- Die Seite ist oft auf mehreren Geräten gleichzeitig offen (Beobachtung). Alle Geräte dürfen steuern.

## Bedienkonzept

### Grundgerüst

- **Statusleiste (immer sichtbar):** Verbindung, Leben, Hunger, aktiver Job, **Stopp**.
- **Handy:** feste Tab-Leiste unten (DaisyUI `dock`) mit fünf Zielen, jedes eine Vollbildansicht:
  **Status · Karte · Jobs · Inventar · Mehr**
- **Laptop:** Karte in der Mitte, rechts eine Seitenleiste mit denselben Tabs als Reiter (immer nur einer offen). Ab 1400px steht der Chat dauerhaft links.

### Tabs

| Tab | Inhalt |
|---|---|
| Status | Vitalwerte (Leben, Hunger, Luft, Rüstung, Level), Inventar-Slots belegt/frei, Verbindung, aktiver Job |
| Karte | Kartenansicht (Karte/Navigation/3D), Ziel setzen, Orte, Suchtreffer |
| Jobs | Karte „Aktiver Job“ (Status, Pause bis …, Bericht, Aus); darunter Liste aller Berufe (eine Zeile je Beruf mit Kurzinfo und Start). Ein Tippen auf die Zeile öffnet die Einstellungen des Berufs (Liste → Detail, für alle Berufe gleich) |
| Inventar | Raster wie im Spiel: Hotbar, Hauptinventar, Mengen, Haltbarkeitsbalken, Item-Icons; Holen, Weglegen und Abwerfen wie bisher |
| Mehr | Chat, Spieler, Umgebungssuche, Skin, Server-Pin, Hilfe |

### Karte

- **Bedienung:** Ein Finger oder die Maus verschiebt, zwei Finger (Pinch), Mausrad oder Knöpfe zoomen. Antippen einer leeren Stelle wählt sie als Ziel. Antippen eines Pins zeigt seine Infos.
- **Ziel-Panel:** Unten auf dem Handy, im Tab „Karte“ auf dem Laptop. Es zeigt Koordinaten, Entfernung und Vorschau sowie die Knöpfe „Los“ und „Als Ort speichern“. Bei Orten heißt der Knopf „Hierhin gehen“. Langes Drücken gibt es nicht.
- **Knöpfe schweben auf der Karte:** Rechts Zoom +/− und „Bot folgen“. Oben links ein Ebenen-Menü mit 2D/3D, Karte/Navigation, Weltorte ein/aus, Dimension und Legende. Unten links eine Zeile mit dem Feld unter dem Zeiger (nur Laptop) und dem Ladestatus.
- **3D-Viewer:** Er ist ein Modus der Karte (Umschalter im Ebenen-Menü) und wird erst geladen, wenn man ihn wählt.
- **Nur Archiv-Modus:** `main.ts` erzeugt Kartenarchiv, Navigationswissen, Orte und Skin-Speicher immer. Die neue UI fragt `GET /api/features` (`{archive, nav, places, skin}`) und zeigt einen Hinweis, wenn etwas fehlt. Den Legacy-Pfad `/api/map` unterstützt sie nicht.
- **Messseite `/?measure=1`:** Sie bleibt bei der alten UI. Beim Umschalten (Schritt 8) wird entschieden, ob sie über eine Mess-Schnittstelle wiederkommt oder entfällt.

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
- PWA-Manifest mit Icon für den Startbildschirm, kein Service-Worker.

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

- `ui/` (neu): `index.html`, `src/**/*.tsx`, `vite.config.mts`, `tsconfig.json` (strict). Snapshot- und API-Typen stehen vorerst handgeschrieben in `ui/src/api.ts` (nur die Felder, die die UI liest). Ein direkter `import type` aus `src/` würde das Backend mit DOM- und Bundler-Einstellungen typprüfen; ob sich das sauber lösen lässt (etwa über `.d.ts` aus dem Backend-Build), ist offen.
- Build: `pnpm build` = bump → `tsc` → `vite build` → `build-viewer`. Die Ausgabe liegt in `dist/ui-neu/`, nach dem Umschalten in `dist/ui/`.
- `web.ts` liefert die Vite-Ausgabe statisch aus: gehashte Assets mit `Cache-Control: immutable`, `index.html` mit `no-cache`. Die Platzhalter-Ersetzung (`<!-- ui:style -->`/`<!-- ui:script -->`) bleibt nur für die alte UI.
- Entwicklung: `pnpm dev:ui` startet den Vite-Dev-Server mit Hot-Reload und Proxy für `/api` und SSE zum laufenden Bot. Der Proxy schreibt den `Origin`-Header um, damit die Origin-Prüfung POSTs nicht ablehnt.
- Karten-Canvas (Kacheln, Relief, Navigationsraster, Pins, Hit-Test, Zoom, Ziehen) und `viewer.js` werden fast unverändert in je eine Komponente eingebettet. Die Komponente stellt den Canvas bereit und reicht Daten und Klicks durch. Der Viewer wird lazy geladen.

### API

Die Web-UI ist der einzige Konsument der API. Erweiterungen sind erlaubt, möglichst additiv. Geplant:

- `GET /api/inventory` bekommt `slots` (36 Einträge, `null` oder `{name, count, damage?, maxDamage?}`) und `selected` (gewählter Hotbar-Slot). `items` bleibt.
- Haltbarkeit: `Damage` aus dem Item-NBT (wird heute nicht dekodiert), die maximale Haltbarkeit aus minecraft-data.

### Tests

- UI: Vitest mit happy-dom unter `ui/**/*.test.tsx`. Sie verwenden die `vite.config.mts` mit und testen echte Klicks und Eingaben.
- Backend: `node --test test/*.test.cjs` wie bisher. `pnpm test` startet beide Runner.
- Vitest- und Vite-Major werden immer gemeinsam angehoben.
- Die alten UI-Tests (Inline-Script gegen nachgebautes DOM) werden zusammen mit der alten UI gelöscht.

### Docker und CI

- Arcane (dev) und GitHub Actions (main) bauen beide über das `Dockerfile`.
- Das Dockerfile bekommt ein zusätzliches `COPY` für `ui/` (mit `vite.config.mts`) sowie nach `pnpm build` ein `pnpm prune --prod`, damit keine Entwicklungsabhängigkeiten im Laufzeit-Image landen.
- Test-Build auf der Debian-VM unverändert: `pnpm install --frozen-lockfile && pnpm test`.

## Migration

Die neue UI entsteht parallel unter `/neu`, die alte bleibt erreichbar, bis alle Funktionen da sind. Beim Umschalten wandert die neue UI auf `/` und die alte wird gelöscht.

## Schrittplan

Jeder Schritt ist für sich unter `/neu` nutzbar.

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
