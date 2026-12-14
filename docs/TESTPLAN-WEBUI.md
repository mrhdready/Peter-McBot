# Testplan: Aktuelle Weboberfläche

Stand: 14.12.2026, anhand von `ui/` und `src/web.ts` aktualisiert. Dieser Plan beschreibt manuelle Prüfungen; ausdrücklich vermerkte Live-Rückmeldungen bestätigen einzelne Abläufe, keine vollständige Abnahme. Er ersetzt den Testplan der früheren Inline-Oberfläche unter `src/ui/`.

`pnpm test` baut Backend, Preact-UI und 3D-Viewer und führt danach `node:test` sowie Vitest mit happy-dom aus. Die UI-Tests prüfen Komponenten, Signals, Kartenlogik und Eingaben; sie ersetzen keine visuelle Prüfung oder WebGL-Abnahme im Browser.

Ergebnis je Fall eintragen: ✅ ok · ❌ Fehler mit Beobachtung · ➖ nicht geprüft. Verbindung, Navigation und Jobs verwenden einen echten Minecraft-Spieler; Farm, Holzfäller, Züchter, Schäfer und Inventaraufträge verändern die Welt oder Bestände.

## 0. Vorbereitung und Layout

| # | Schritt | Erwartung | Ergebnis |
|---|---|---|---|
| 0.1 | Node.js 24 und pnpm 11.25.0 verwenden; `pnpm install --frozen-lockfile`, `pnpm test` | Build und beide Testrunner erfolgreich; UI in `dist/web-ui/`, 3D-Bundle in `dist/ui/viewer/` | |
| 0.2 | App starten, `/` und `/neu` aufrufen | `/` liefert Preact-UI; `/neu` leitet auf `/` um; keine JS-/CSP-Fehler | |
| 0.3 | Optional Docker-Image bauen und starten | Container und Healthcheck starten; UI- und Viewer-Dateien werden gefunden | |
| 0.4 | Desktop ab 1024 CSS-Pixel Breite | Karte bleibt sichtbar, rechte Seitenleiste zeigt die Reiter Status, Karte, Jobs, Inventar, Mehr | |
| 0.5 | Handy unter 1024 CSS-Pixel, z. B. 375 × 812 | Ein Bereich je Tab, feste Tab-Leiste unten; Inhalte bleiben erreichbar, keine überdeckten Aktionen | |
| 0.6 | Helles/dunkles Systemfarbschema, Seite neu laden | Passendes DaisyUI-Theme; gewählter Tab bleibt pro Browser erhalten | |

## 1. Status, Verbindung und Stopp

| # | Schritt | Erwartung | Ergebnis |
|---|---|---|---|
| 1.1 | Getrennten Bot öffnen | Kein automatischer Minecraft-Login; „Status“ → „Verbindung“ bietet „Verbinden“ | |
| 1.2 | Verbinden | Status aktualisiert sich; Vitalwerte, Weltposition, Uhrzeit und Licht erscheinen, sofern bekannt; Chunks und Herzschlag unter „Technik“ | |
| 1.3 | „Trennen“, erst abbrechen, dann bestätigen | Dialog; Abbruch erhält Verbindung, Bestätigung trennt | |
| 1.4 | Falls eine Pin-Challenge vorliegt | „Status“ → „Verbindung“ zeigt bisherige/neue Pins; „Neuen Pin übernehmen“ oder „Abbrechen“ entscheidet genau diese Challenge | |
| 1.5 | Laufenden Auftrag mit „Stopp“ in der Statusleiste beenden | Keine Rückfrage; Auftrag und Beruf enden, Schlaf bleibt gesperrt bis zu neuer manueller Arbeit oder erneutem Einschalten | |
| 1.6 | Webverbindung unterbrechen und wiederherstellen | Verbindungszustand des SSE-Streams sichtbar; automatische Wiederaufnahme ohne Seitenreload | |

## 2. Karte, Ziel und Navigation

| # | Schritt | Erwartung | Ergebnis |
|---|---|---|---|
| 2.1 | Bot getrennt, vorhandenes Archiv | Historische Flächen mit hellem Nebel; unbekannte Flächen bleiben unbekannt | |
| 2.2 | Ziehen, Mausrad, +/−, Pinch und 🎯 | Ausschnitt/Zoom reagieren; Ziehen wählt kein Ziel; 🎯 aktiviert Botverfolgung; längere Ausschnittseite höchstens 448 Blöcke | |
| 2.3 | „Ebenen“ öffnen | Karte/Navigation/3D wählbar; Weltorte und Legende schaltbar, soweit verfügbar | |
| 2.4 | In verbundener Dimension Ziel anklicken oder Koordinaten eingeben und „Übernehmen“ | 📌 und Vorschau; keine Bewegung durch Zielwahl oder Vorschau | |
| 2.5 | „Los“ bzw. „Hierhin gehen“ | Erst jetzt beginnt Navigation; Restweg und Status aktualisieren sich | |
| 2.6 | Auf Handy Ziel wählen und 📍 „Ziel und Orte“ öffnen | Zielkarte bzw. ausklappbarer Bereich erreichbar; Start ohne Wechsel zu einer langen Seite möglich | |
| 2.7 | Andere Dimension anzeigen | Archiv sichtbar, dort keine Zielwahl für den Bot | |
| 2.8 | Karte fokussieren: Pfeile, Umschalt+Pfeile, Enter/Leertaste | Zellinfo, Verschieben bzw. Zielübernahme; keine Bewegung ohne Start | |
| 2.9 | Pin überfahren; auf Touch zweimal antippen | Infos sichtbar; erneutes Antippen übernimmt wählbaren Ort/Treffer als Ziel | |

Dekorative Kartenpins sind nicht per Tab fokussierbar. Gespeicherte Orte und Suchtreffer über ihre Buttons in den Listen mit Tab und Enter wählen.

## 3. Orte und Umgebungssuche

| # | Schritt | Erwartung | Ergebnis |
|---|---|---|---|
| 3.1 | Ziel „Als Ort speichern“; Name und Symbol eingeben | Ort erscheint in Liste und Karte; Speichern startet keine Navigation | |
| 3.2 | „Bot-Position speichern“ | Formular speichert Position mit Standhöhe; leerer Name wird abgewiesen | |
| 3.3 | Ort löschen, erst abbrechen, dann bestätigen | Modal; erst Bestätigung löscht, keine zeitgesteuerte Doppelklick-Bestätigung | |
| 3.4 | Zweiter Browser, anschließend Prozessneustart | Änderungen werden übernommen; Orte und Navigationsverlauf bleiben erhalten | |
| 3.5 | Blocksuche unter „Karte“ → „Umgebungssuche“ | Registry-Vorschläge, Limit bis 100, Treffer mit X/Y/Z; Liste und ⛏️-Marker übernehmen Ziel ohne Bewegung | |
| 3.6 | Laufende/abgeschlossene Suche zurücksetzen | Suche abgebrochen, Treffer und Marker entfernt; kein verspätetes Ergebnis | |
| 3.7 | „Items“ wählen, Filter ohne/mit `minecraft:` vergleichen | Live-Drops mit Name, Menge und Entfernung; Liste und 📦 folgen Bewegung/Verschwinden | |
| 3.8 | „Weltorte“ ausschalten und Seite neu laden | Automatische Orte ausgeblendet; Browser merkt sich Wahl | |

## 4. Jobs und Schlaf

1. Unter „Jobs“ jeden der sechs Berufe öffnen: Einstellungen, Ankerwahl, Start/Ende und Status prüfen. Start eines Berufs beendet den vorherigen. UI-Navigation und Stopp beenden den Beruf.
2. Einen Chat- oder Inventarauftrag während eines Berufs ausführen. Beruf bleibt während des Auftrags pausiert und setzt 30 Sekunden nach dessen Ende fort. Ein neuer Auftrag verlängert die Pause bis zu seinem Ende plus 30 Sekunden.
3. Unter „Status“ → „Schlafen“ beide Schalter prüfen, auch mit zweitem Browser und nach Neustart. Zweiter Schalter nur bei aktiver Automatik bedienbar. Schlaf startet nicht während manueller Arbeit oder deren Haltezeit; ein neuer Auftrag unterbricht Schlaf und wartet bei Navigation auf bestätigtes Aufwachen.
4. Farm: Standard nur Feldfrüchte; alle fünf Erntegruppen schalten. Reife/unreife Feldfrüchte, Melonen/Kürbisse mit/ohne reifen Stängel, Zuckerrohr, Kakao und Beeren prüfen. Zuckerrohrbasis und Beerenstrauch bleiben, Kakao wird an derselben Seite nachgepflanzt. Unerreichbare Ziele bleiben erhalten.
5. Farm auf mehreren erreichbaren Höhen: Rückkehr zur Ankerhöhe nach Ernte/Kistenbesuch und auch bei leerer Runde. Blockierter Rückweg bleibt sichtbar und wird nach 30 Sekunden erneut versucht. Gruppenwechsel beendet begonnene Ernte samt Nachpflanzen, bevor die neue Auswahl gilt.
6. Holzfäller: unabhängige Schalter Bambus/Birke/Fichte, Persistenz und sichere Unterbrechung beim Erdturm prüfen. Collector: Bot-Position/Ort und Itemfilter, Rückkehr zum Anker, erneuter Versuch unerreichbarer Drops nach 30 Sekunden; bei vollem Inventar warten, keine automatische Ablage.
7. Züchter: Gehege prüfen und Vorschau bestätigen; Arten und Mindestbestände getrennt einstellen. Schutz benannter/angebundener Tiere, Gehegeänderung und Abbruch prüfen. Koch: vorhandenes brennendes Feuer, Fortschritt, bestätigte Sammelbilanz und Ende nach abgearbeiteten Zutaten prüfen.
8. Schäfer: Start an Bot-Position oder Wegpunkt; erwachsene Schafe mit Wolle scheren, Jungtiere und geschorene Schafe auslassen. Wolle gezielt einsammeln und in Bereichstruhen ablegen. Drops dicht am Zaun oder im geschlossenen Zauntor von einem sicheren Nachbarplatz aufnehmen, ohne das Tor zu öffnen. Ersatzschere aus dem Hauptinventar verwenden; ohne verbleibende Schere mit `no_shears` beenden, auch während einer Auftragspause. Bei Platzmangel zuerst Ablage versuchen, sonst Scheren pausieren; nach freiem Platz fortsetzen.
9. Reconnect: Farmer, Holzfäller, Collector und Koch bleiben aktiv; alte Welt-/Dropdaten verschwinden. Züchter und Schäfer bleiben aus. Prozessneustart startet alle Berufe ausgeschaltet; gespeicherte Einstellungen bleiben.

**Live-Rückmeldung zum Schäfer, 13.12.2026:** Der Nutzer bestätigte zunächst den funktionierenden Grundablauf und meldete nicht aufgenommene Wolle am Zaun. Nach der Korrektur auf sichere Nachbarstandplätze bestätigte er: „Okay, jetzt passt es.“ Damit sind Grundablauf und die gemeldete Zaun-Dropsammlung live bestätigt. Werkzeugwechsel, Scherenverlust, Platzmangel, Truhenwechsel und Abbruchfälle sind automatisiert geprüft; ihre Einzelabnahme im Live-Test wurde nicht berichtet.

## 5. Inventar und Mehr

| # | Schritt | Erwartung | Ergebnis |
|---|---|---|---|
| 5.1 | Inventar öffnen | Hauptinventar und Hotbar als Raster; Mengen, gewählter Slot und Haltbarkeit soweit bekannt | |
| 5.2 | Item wählen, Weglegen/Holen/Abwerfen | Holen und Weglegen ohne Dialog; Abwerfen mit Bestätigung; Fortschritt und bestätigte Mengen sichtbar, Stopp bricht ab | |
| 5.3 | Ohne Mojang-Cache prüfen | Kürzel/Farben statt Item-Icons; übrige Inventarfunktionen nutzbar | |
| 5.4 | „Mehr“ öffnen | WebUI-Sperre, Chat, Spieler, Skin, Hilfe und Version; Chat ist lesend, entfernte Spieler ohne erfundene Position | |
| 5.5 | Skin 64×64 oder 64×32, Classic/Slim hochladen | Vorschau; bei Verbindung Hinweis auf nächsten Login und „Jetzt neu verbinden“; 64×32 wird erweitert | |
| 5.6 | Ungültige Skin-Datei; danach eigenen Skin löschen | Fehler erhält gespeicherten Skin; Löschen fragt nach und wirkt beim nächsten Login | |
| 5.7 | 3D über „Ebenen“ wählen, Frei/Bot-Sicht/Inversion/🎯 prüfen | Lazy geladen; keine Minecraft-Bewegung durch Kamera; Inversion bleibt pro Browser erhalten | |
| 5.8 | 3D verlassen; Browser ohne WebGL | Ressourcen beim Verlassen freigegeben; bei Lade-/Renderfehler Rückfall auf Karte mit Meldung | |
| 5.9 | Zwischen 2D und 3D wechseln; Weltorte und aktive Block-/Drop-Suche prüfen | Ziel, Vorschau und Route bleiben geteilt; Orte und Suchtreffer erscheinen in geladenen Chunks der Bot-Dimension, verdeckte Teile abgeschwächt | |
| 5.10 | In Frei und Bot-Sicht eine Blockoberseite per Rechtsklick wählen; danach „Ziel auswählen“ und „Los“ | Menü und Vorschau bewegen den Bot nicht; erst „Los“ startet. Die angeklickte Standhöhe bleibt erhalten | |
| 5.11 | Gewöhnliche Wand/Decke sowie ein unerreichbares Dach über begehbarem Boden wählen | Wand/Decke zeigt Hinweis; das Dachziel schlägt fehl, ohne auf den Boden darunter auszuweichen | |
| 5.12 | Erkanntes Lager an seiner Seitenfläche und Beschriftung überfahren; Kontextmenü öffnen und bedienen | Gelber Rahmen kennzeichnet den richtigen Block, bleibt im Menü erhalten und wird bei Escape, Schließen, Außenklick oder einer abgeschlossenen Menüaktion freigegeben; näher liegendes Gelände verdeckt ihn | |
| 5.13 | Im 3D-Menü „Lager öffnen“ bzw. „Ort speichern“ wählen; gespeicherten Ort oder Verlauf erneut als Ziel wählen | Gemeinsames Lagerpanel; Öffnen allein startet keinen Zugriff. Gespeicherte Ziele behalten Y, auch bei mehreren Etagen derselben Spalte | |
| 5.14 | Touch: lang drücken, danach mit Bewegung versuchen; Tastatur: Umschalt+F10 oder Menütaste | Stationärer Langdruck öffnet nach 550 ms; Bewegung über acht Pixel bricht ab. Tastatur öffnet an der Canvas-Mitte | |
| 5.15 | Bei offenem Menü Welt-/Sitzungswechsel oder deaktivierte Weltabdeckung auslösen | Veraltetes Menü und Rahmen verschwinden; keine Auswahl oder Navigation aus der alten Sitzung | |

3D-Details und Live-Grenzen: [viewer.md](viewer.md). Der frühere Messmodus `/?measure=1` und `GET /api/map-performance` sind entfernt und gehören nicht zur aktuellen Abnahme.

## 6. WebUI-Sperre

Live-Rückmeldung vom 14.12.2026: Der Nutzer hat die WebUI-Sperre im Live-Betrieb getestet und als gut funktionierend bestätigt. Es liegen keine getrennten Ergebnisse je Fall vor; die folgende Liste bleibt für gezielte Wiederholungen offen. Automatisierte Regressionen stehen in `test/web-lock.test.cjs` und `ui/src/web-lock.test.tsx`; die Skin-Vorschau mit Seitentoken wird in `ui/src/more/more-tab.test.tsx` geprüft.

| # | Schritt | Erwartung | Ergebnis |
|---|---|---|---|
| 6.1 | Unter „Mehr“ eine sechsstellige PIN zweimal eingeben und aktivieren; zweite Seite offen halten | Beide Seiten sperren sich; nur Karte und „Entsperren“ bleiben sichtbar | |
| 6.2 | Karte mit verbundenem Bot prüfen; Maus, Touch und Tastatur versuchen | Bot exakt mittig, fester Zoom, aktuelle Dimension; keine Kartensteuerung, weiteren Markierungen oder Tooltips | |
| 6.3 | Bot-Verbindung trennen bzw. ohne gültige Position prüfen | Alte Kartendaten und Bot verschwinden, Fläche transparent; Entsperrung bleibt erreichbar | |
| 6.4 | Seite per PIN entsperren, dann neu laden und einen weiteren Tab öffnen | Nur die freigegebene Seite ist bedienbar; Reload und neuer Tab sind gesperrt | |
| 6.5 | Fünf falsche PINs eingeben, neu laden und erneut versuchen | Weitere Versuche derselben direkten Client-IP sind für 30 Sekunden gesperrt | |
| 6.6 | Ohne Freigabe private API, SSE und 3D-Verbindung versuchen; Bot-Prozess neu starten | Private Zugriffe abgewiesen; Sperre bleibt nach Neustart aktiv, alte Tokens sind ungültig | |
| 6.7 | Auf freigegebener Seite Sperre mit falscher, danach richtiger PIN deaktivieren | Falsche PIN erhält die Sperre; richtige PIN setzt PIN und Schutz global zurück | |

## Rückmeldung

Fehler mit Fallnummer, Browser, Fenstergröße und konkreter Beobachtung dokumentieren. Neue Test- oder Live-Ergebnisse getrennt von den Erwartungen dieses Plans festhalten.
