# Testplan: Neugestaltete Weboberfläche

> Historisch: Dieser Plan gilt für die alte Oberfläche aus `src/ui/` (`index.html`, `app.js`, `style.css`), die im Dezember 2026 durch die Oberfläche aus `ui/` ersetzt wurde (siehe `UI_KONZEPT.md`).

Manuelle Prüfung der neuen Oberfläche (`src/ui/`). Die automatisierten Tests (`pnpm test`) decken IDs, Inline-Script, Verbindungs-Umschalter und Zielwahl aus der Trefferliste ab. Dieser Plan prüft Layout und Bedienung im echten Browser.

Ergebnis je Fall eintragen: ✅ ok · ❌ Fehler (mit Beobachtung) · ➖ nicht geprüft.

## 0. Vorbereitung

| # | Schritt | Erwartung | Ergebnis |
|---|---|---|---|
| 0.1 | `pnpm install --frozen-lockfile` und `pnpm test` | Build und alle Tests grün; `dist/ui/` enthält `index.html`, `app.js`, `style.css` | |
| 0.2 | Docker-Image bauen und starten | Container startet, Healthcheck grün, `/` liefert die neue Seite (kein 500, kein `ENOENT` für `dist/ui`) | |
| 0.3 | Browser-Konsole öffnen | Keine JS-Fehler und keine CSP-Verletzungen beim Laden | |

## 1. Ohne Verbindung (Archivkarte)

| # | Schritt | Erwartung | Ergebnis |
|---|---|---|---|
| 1.1 | Seite laden, Bot getrennt | Kopfleiste: Badge „Getrennt“, Button „Verbinden“ | |
| 1.2 | Karte betrachten | Historische Karte sichtbar (vernebelt), Steuerung oben rechts, Legende unten links | |
| 1.3 | Ziehen, Mausrad, +/−, „Zum Bot“, Dimension wechseln | Verhalten wie bisher; Overlay-Buttons bleiben bedienbar | |
| 1.4 | Maus über die Karte | Zeile unter der Karte zeigt Block, Koordinaten, ggf. „Historische Beobachtung“ | |
| 1.5 | „Suchen“ in der Blocksuche | Button deaktiviert, solange keine Registry geladen ist | |

## 2. Verbinden

| # | Schritt | Erwartung | Ergebnis |
|---|---|---|---|
| 2.1 | „Verbinden“ klicken | Badge wechselt über „Verbindet …“ zu „Verbunden“ (grün), Button zeigt „Trennen“ | |
| 2.2 | Panel „Bot“ | Position, Dimension, Chunks, Herzschlag aktualisieren sich | |
| 2.3 | „Trennen“ klicken | Badge „Getrennt“, Button „Verbinden“ | |

## 3. Wegpunkt setzen und anfahren (Desktop, ≥ 900 px)

Kernfall der Neugestaltung: **kein Scrollen der Seite** zwischen Zielwahl und Start.

| # | Schritt | Erwartung | Ergebnis |
|---|---|---|---|
| 3.1 | Fenster ca. 1400 × 850 | Karte links, Seitenleiste rechts, Seite selbst scrollt nicht | |
| 3.2 | Auf die Karte klicken | X/Z im Panel „Ziel & Navigation“ gesetzt, 📌 auf der Karte, dünne gestrichelte dunkle Vorschau erscheint; Bot bewegt sich **nicht** | |
| 3.3 | „Navigation starten“ (sichtbar ohne Scrollen) | Bot läuft los, Status „Unterwegs …“, durchgezogener dunkler Restweg mit abgerundeten Ecken | |
| 3.4 | „Stopp“ | Bot hält an, Status „Gestoppt“ | |
| 3.5 | X/Z manuell eintippen | Vorschau aktualisiert sich, 📌 springt mit | |
| 3.6 | Mehrfach zoomen | Linie und Pins behalten ihre Bildschirmgröße; Pinspitze sitzt auf der Zielzelle | |

## 3a. Orte, Verlauf und Pins

| # | Schritt | Erwartung | Ergebnis |
|---|---|---|---|
| 3a.1 | Name eingeben, Symbol wählen, „Ziel speichern“ | Ort erscheint in „Orte“ und als 📍 auf der Karte | |
| 3a.2 | „Bot-Position speichern“ ohne Namen | Hinweis „Zuerst einen Namen eingeben“, nichts gespeichert | |
| 3a.3 | Maus auf 📍, 📌 und 🤖 | Overlay mit Symbol/Name, X/Z, Entfernung bzw. Status; verschwindet beim Wegbewegen | |
| 3a.4 | 📍 anklicken | Ort wird Ziel, Vorschau erscheint, keine Bewegung | |
| 3a.5 | Karte über einem Pin ziehen und zoomen | Karte verschiebt/zoomt wie gewohnt, Pins wandern mit | |
| 3a.6 | „Löschen“, dann „Wirklich löschen?“ | Erst der zweite Klick löscht; ohne zweiten Klick setzt sich der Button nach ca. 4 s zurück | |
| 3a.7 | Navigation starten | Ziel erscheint oben unter „Zuletzt angesteuert“; gleiches Ziel erneut rückt nach oben statt doppelt | |
| 3a.8 | Zweiter Browser offen | Neuer/gelöschter Ort erscheint dort ohne Neuladen | |
| 3a.9 | Prozess neu starten | Orte und Verlauf bleiben erhalten | |
| 3a.10 | Mit Tab zu einem 📍 | Fokusrahmen und Overlay; Enter übernimmt das Ziel | |

## 4. Blocksuche

| # | Schritt | Erwartung | Ergebnis |
|---|---|---|---|
| 4.1 | Suche mit Limit 100 | Trefferliste scrollt innerhalb des Panels, Tabellenkopf bleibt stehen | |
| 4.2 | In einer Zeile „Ziel“ klicken | X/Z übernommen, Treffer weiß umrandet, Vorschau erscheint, keine Bewegung | |
| 4.3 | ⛏️-Pin auf der Karte überfahren bzw. antippen, dann anklicken | Overlay mit Block-ID, X/Z, Y-Werten und Entfernung; Klick übernimmt das Ziel, Pin wird weiß umrandet; bei mehreren Y-Treffern erscheinen Auswahl-Buttons | |
| 4.4 | Andere Dimension in der Archivkarte, dann „Ziel“ in der Liste | Ziel wird übernommen (Treffer stammen aus der verbundenen Dimension) | |
| 4.5 | „Zurücksetzen“ nach einer Suche und während einer laufenden Suche | Treffer, Pins und Ergebnistext verschwinden, Suche ist abgebrochen; Block-ID, Limit und Ziel bleiben | |

## 5. Mobil (< 900 px, z. B. 375 × 812 oder echtes Handy)

| # | Schritt | Erwartung | Ergebnis |
|---|---|---|---|
| 5.1 | Seite laden | Karte oben, quadratisch, ohne große Leerflächen; Panels darunter | |
| 5.2 | Leiste unten | X, Z, „Navigation starten“, „Stopp“ immer sichtbar, auch beim Scrollen bis zur Trefferliste | |
| 5.3 | Karte antippen, dann Start in der Leiste | Ziel gesetzt, Start ohne Scrollen möglich | |
| 5.3a | 📍 antippen, dann Overlay antippen | Erstes Tippen zeigt nur das Overlay; zweites Tippen übernimmt den Ort als Ziel | |
| 5.4 | Ende der Seite | Hilfe und Trefferliste werden nicht von der Leiste verdeckt | |
| 5.5 | Karte ziehen | Seite scrollt dabei nicht mit | |

## 6. Tastatur und Barrierefreiheit

| # | Schritt | Erwartung | Ergebnis |
|---|---|---|---|
| 6.1 | Mit Tab durch die Seite | Sichtbarer Fokusrahmen; Reihenfolge: Kopfleiste → Karte → Kartensteuerung → Seitenleiste | |
| 6.2 | Karte fokussieren, Pfeiltasten | Zellinfo unter der Karte; Umschalt + Pfeile verschiebt die Karte | |
| 6.3 | Enter / Leertaste auf der Karte | Ziel übernommen | |
| 6.4 | Screenreader (optional) | Statusmeldungen (Vorschau, Navigation, Suche) werden angesagt | |

## 7. Hilfe und Messseite

| # | Schritt | Erwartung | Ergebnis |
|---|---|---|---|
| 7.1 | „Hilfe“ aufklappen | Erklärungen zu Karte, Navigation, Blocksuche | |
| 7.2 | `/?measure=1` öffnen | Panel „Kartenperformance messen“ am Ende der Seitenleiste; Messung läuft durch | |

## 8. Skin

| # | Schritt | Erwartung | Ergebnis |
|---|---|---|---|
| 8.1 | „Skin“ aufklappen, 64×64-PNG und „Slim“ wählen, „Hochladen“ | Vorschau der Textur; Status „Eigener Skin (Slim)“ | |
| 8.2 | Wie 8.1 bei verbundenem Bot | Status „gespeichert – beim nächsten Verbinden aktiv“, Button „Jetzt neu verbinden“ sichtbar | |
| 8.3 | „Jetzt neu verbinden“ | Bot trennt und verbindet; danach Status „aktiv“, Button verschwindet | |
| 8.4 | Mit eigenem Minecraft-Client ansehen | Bot trägt den hochgeladenen Skin mit passenden Armen (abhängig von „Nur vertrauenswürdige Skins“) | |
| 8.5 | 64×32-PNG hochladen | Vorschau zeigt 64×64 mit gespiegeltem linken Arm und Bein | |
| 8.6 | 128×128-PNG oder andere Datei hochladen | Fehlermeldung, gespeicherter Skin bleibt unverändert | |
| 8.7 | „Standard wiederherstellen“ | Vorschau verschwindet; nach dem nächsten Verbinden Standard-Skin | |

## Rückmeldung

Bitte Fälle mit ❌ samt Browser, Fenstergröße und Beobachtung (Screenshot hilft) zurückmelden.


## Collector und Item-Tab

1. Im Tab „Items“ gedroppte Items mit Name, Anzahl, Koordinaten und Entfernung prüfen. Leerer Filter zeigt alle; `wheat` und `minecraft:wheat` zeigen dieselben Drops. Karte zeigt 📦. Bewegung und Verschwinden aktualisieren Liste und Marker ohne erneute Suche.
2. Mit Tastatur zwischen „Blöcke“ und „Items“ wechseln (Pfeile, Home/End). Drop per „Ziel“ oder Kartenmarker wählen: Ziel und Vorschau ändern sich, Bot bleibt stehen.
3. Collector an der Bot-Position und an einem Wegpunkt starten. Alle Drops bzw. nur die gewählte Item-ID im horizontalen Radius verfolgen; auf einem sicheren Hang auch mehr als drei Blöcke Höhenunterschied testen. Andere Etage derselben Spalte darf nicht als Ankunft gelten.
4. Nach der Runde Ankerrückkehr und Warten auf neue Drops prüfen. Unerreichbares Item und fehlgeschlagene Aufnahme: andere Drops weiter verfolgen, nach 30 Sekunden erneut versuchen.
5. Mit vollem Inventar am Anker warten; Slot freimachen und Fortsetzung prüfen. Keine automatische Kistennutzung.
6. Farm starten beendet Collector und umgekehrt. `collect`, `collect wheat`, `collect off`, manuelle Chat-Pause (60 Sekunden), UI-Navigation und Stopp prüfen. Stopp auch direkt nach Start testen: kein verspäteter Navigationsauftrag.
7. Reconnect: Anker und Filter bleiben aktiv, alte Drops verschwinden. Prozessneustart: Collector aus.

Diese Schritte sind manuelle Live-Prüfungen und bewegen bei aktivem Collector einen echten Spieler.


## Farm-Erntegruppen und Rückkehr

Diese Prüfung bewegt einen echten Spieler und verändert die vorbereitete Testfarm.

1. Ohne gespeicherte Farmeinstellungen sind nur Feldfrüchte eingeschaltet. Alle fünf Schalter lassen sich per Maus und Tastatur bedienen. Zweiten Browser öffnen: Änderungen erscheinen dort ebenfalls. Prozess neu starten: Auswahl bleibt, Farm-Mode ist aus.
2. Je eine reife und unreife Feldfrucht, Kakao und Süßbeeren vorbereiten. Zuckerrohr mit einem, zwei und drei Blöcken Höhe sowie Melonen/Kürbisse mit und ohne ausgewachsenen passenden Stängel vorbereiten. Nur aktivierte Gruppen werden geerntet. Zuckerrohrbasis, Stängel, unreife Pflanzen und Blockfrüchte ohne passenden Stängel bleiben stehen. Beeren werden gepflückt, Sträucher nicht abgebaut.
3. Kakao an allen vier Dschungelholzseiten auf unterschiedlichen Höhen anbauen. Der Bot nutzt sichere Standplätze davor und pflanzt an derselben Seite nach. Vom Boden aus unerreichbare Schoten bleiben erhalten. Auch Boden aus Halbstufen oder Farmland prüfen.
4. Während einer Ernte die betroffene Gruppe ausschalten: begonnene Ernte samt Nachpflanzen endet, weitere Ziele bleiben stehen. Bei fehlenden Bohnen Nachschub aus einer erreichbaren Kiste prüfen. 64 Bohnen bleiben bei der Ablage im Inventar; überschüssige neue Erträge werden eingelagert.
5. Anker durch „Bot-Position speichern“ auf einer bestimmten Etage speichern. Suchziele auf mehreren erreichbaren Etagen innerhalb des horizontalen Radius vorbereiten. Nach allen Ernten und Kistenbesuchen kehrt der Bot zur Ankeretage zurück. Auch eine leere Runde endet dort. Ziele außerhalb des horizontalen Radius bleiben stehen.
6. Rückweg während einer Runde sperren: „Anker nicht erreichbar; wartet“ bleibt sichtbar, nach 30 Sekunden folgt ein neuer Versuch. Während der Rückkehr Stop oder eine UI-Navigation auslösen: keine spätere Farm-Navigation darf den manuellen Auftrag überschreiben.
