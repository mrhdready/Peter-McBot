# MC Bot

Minecraft-Bedrock-Bot mit Websteuerung für einen vorhandenen Server. TypeScript und Node.js 24, ein Prozess mit getrennten Modulen für Bot, Weltmodell und HTTP/SSE.

## Funktionen

- AFK-Verbindung über HTTP-NetherNet; manuelles Verbinden und Trennen, Login-Timeout und begrenzte Wiederverbindung. Keine automatische Verbindung beim Prozessstart.
- Zentraler Welt-State und 20-Hz-Herzschlag; Chunkdecodierung im Worker. Bekannte und unbekannte Weltdaten bleiben unterscheidbar.
- Weboberfläche mit der Karte im Zentrum und einer Seitenleiste (Ziel & Navigation, Orte, Bot, Umgebungssuche, Spieler, Inventar, Farm, Holzfäller, Züchter, Koch, Collector, Skin, Hilfe; alle außer Ziel & Navigation einklappbar). Die Spielerliste zeigt alle Spieler auf dem Server, Spieler in Reichweite mit Entfernung. Zielwahl und Start ohne Scrollen; auf schmalen Bildschirmen bleibt eine Navigationsleiste unten fixiert. Manuelle Prüfschritte: [docs/TESTPLAN-WEBUI.md](docs/TESTPLAN-WEBUI.md).
- Inventarsteuerung: „Weglegen“ und „Abwerfen“ je Itemzeile, „Holen“ mit Item-ID-Vorschlägen aus der Server-Registry. Vorgabe ist 1 Stück; „Alles“ betrifft nur die gewählte Item-ID. Weglegen und Holen suchen automatisch nahe Kisten und laufen sie nötigenfalls an. Abwerfen erfolgt am Standort in Blickrichtung. Fortschritt, Fehler und bestätigte Mengen erscheinen im Inventarbereich, auch bei Teilerfolgen. Jeweils ein Inventarauftrag aus UI oder Chat; Stopp bricht ab, bereits bewegte Items bleiben bewegt. Funktioniert auch mit `CHAT_COMMANDS=off`.
- Umgebungssuche mit Tabs für Blöcke und live gemeldete Item-Drops (Name, Anzahl, Entfernung, Filter und 📦-Kartenmarker). Blocksuche mit Registry-Autovervollständigung, X/Y/Z-Koordinaten, anklickbaren Kartenmarkern und Zielübernahme aus der Trefferliste.
- Persistente Draufsicht mit Botposition, leichtem historischem Nebel und Übersicht bis 448 × 448 Blöcke. X/Z-Zielauswahl per Klick oder Tastatur, Wegvorschau ohne Bewegung und laufende Restweg-Anzeige.
- Alternativ wählbare Live-3D-Ansicht mit `prismarine-viewer`: freie Kamera mit Maus/WASD/Q/E oder Bot-Sicht. Nutzt `CHUNK_RADIUS`, Java-Texturen und sichtbare Platzhalter für nicht zuordenbare Bedrock-Zustände. Mit `MINECRAFT_EULA=true` (Zustimmung zur [Minecraft-EULA](https://www.minecraft.net/eula)) lädt der Bot einmalig die Java-1.21.11-Client-Jar nach `data/viewer-assets/` und baut daraus Texturen für neuere Blöcke, Truhen, Betten und Shulkerkisten; ohne bleiben die mitgelieferten 1.21.4-Texturen. Lädt erst bei Auswahl; benötigt WebGL im Browser. Bedienung und Grenzen: [Live-3D](docs/viewer.md).
- Navigation mit normalem Gehtempo auf geraden, ebenen Abschnitten ohne Kante (Kurven auf sicherem Boden mit verringertem Tempo) und vorsichtigem Tempo an Kanten, über Vollblöcke, Halbstufen und richtungsabhängige Treppen. Sprünge auf einen Block Höhe und Abstiege bis einen Block. Erst der Start-Button startet die gezielte Fortbewegung; Überwasserhalten und sichere Landung laufen unabhängig davon.
- Schwimmen: Navigation und Vorschau nutzen stehendes Wasser zwischen geladenen Inseln und erlauben Wasserziele. Landwege werden bevorzugt. Der Bot bleibt aufrecht, taucht bei versehentlichem Untertauchen automatisch auf und hält sich auch nach Stopp oder einem Routenfehler über Wasser, solange er verbunden ist und bekannte, freie Wasserflächen vorliegen. Strömungen, Wasserfälle, Blasensäulen, wassergefüllte Blöcke und geplante Tauchwege sind ausgeschlossen. Blockierte Rettungswege werden als Fehler gemeldet.
- Türen und Zauntore: Geschlossene Holz- und Kupfertüren sowie Zauntore gelten bei der Wegplanung als begehbar (mit Umweg-Zuschlag von 3 Blöcken). Der Bot hält davor an, klickt sie einmal an und wartet bis zu 2 s auf die Öffnung durch den Server; bleibt sie zu, plant er für diese Navigation ohne sie neu. Türen, die er selbst geöffnet hat, schließt er nach dem Durchgehen wieder, außer ein anderer Spieler steht innerhalb von 2 Blöcken. Eisentüren und Falltüren bleiben Wände. Die Vorschau zeigt Wege durch Türen, öffnet aber nichts. `OPEN_DOORS=off` behandelt geschlossene Türen wieder als Wand.
- Eigener Skin per Upload (PNG 64×64 oder 64×32, Classic oder Slim), gespeichert in `data/skin.json`. Er wird beim Verbinden gesendet und gilt daher erst nach dem nächsten Verbinden; die Oberfläche bietet dafür „Jetzt neu verbinden“.
- Chatbefehle: Eine Chat- oder Flüsternachricht, die mit dem Bot-Namen beginnt (optional mit `@` davor und `,`/`:` danach, Groß-/Kleinschreibung egal), ist ein Befehl. `Name hallo` grüßt den Absender, `Name go <Wegpunkt>` läuft zu einem gespeicherten Ort der aktuellen Dimension (exakter Name, sonst eindeutiger Anfang), `Name come` läuft bis etwa zwei Blöcke an den sichtbaren Absender heran, `Name find <Block>` nennt den nächsten Fundort vom Absender aus (`minecraft:` wird ergänzt), `Name inventory` (kurz `inv`) nennt die Gegenstände im Inventar des Bots (Summen je Item, höchstens 8), `Name give <Item> [Anzahl]` läuft wie `come` zum Absender und wirft ihm das Item zu (Kurz- oder Vollname, sonst eindeutiger Anfang; ohne Anzahl alles davon; steht der Absender danach mehr als 4 Blöcke entfernt, behält der Bot die Sachen), `Name put <Item> [Anzahl]` legt das Item in die nächste Kiste (ohne Anzahl alles davon; `Name put all` legt das ganze Inventar ab), `Name get <Item> [Anzahl]` holt es aus Kisten (der Name wird gegen den Kisteninhalt aufgelöst, ohne Anzahl alles davon), `Name stop` hält an und beendet auch einen Kistengang. Als Kiste zählen Truhe, Redstone-Truhe und alle Kupfertruhen (keine Endertruhe, Fässer oder Shulker-Kisten); gesucht wird vom Bot aus, entfernte Kisten läuft er an. Ist eine Kiste voll (bzw. fehlt das Item), meldet er das und versucht die nächste, höchstens 5 Kisten; am Ende nennt er, was der Server bestätigt hat, und bleibt an der letzten Kiste stehen. Ziele müssen im geladenen Radius (`CHUNK_RADIUS` × 16 Blöcke) liegen. Antworten gehen in den öffentlichen Chat, ein Spieler kann höchstens alle 2 s einen Befehl geben. Ankunft, Fehlschlag oder Abbruch einer per Chat gestarteten Navigation meldet der Bot im Chat. `CHAT_COMMANDS=off` schaltet die Auswertung ab; jeder Spieler auf dem Server kann sonst Befehle geben.
- Farm: UI-FlipSwitches wählen fünf Erntegruppen: Feldfrüchte (Weizen, Karotten, Kartoffeln, Rote Bete), Blockfrüchte (Melonen/Kürbisse), Zuckerrohr, Kakao und Süßbeeren. Standardmäßig sind nur Feldfrüchte aktiv. Die Auswahl wird pro Server/Welt unter `data/farms/` gespeichert, bleibt nach Neustarts erhalten und gilt für alle Browser sowie `Name farming on|once|off [Wegpunkt]`. Der Farm-Mode selbst startet nach einem Prozessneustart ausgeschaltet. Änderungen gelten ab dem nächsten Ernteziel; begonnene Ernten werden samt Nachpflanzen abgeschlossen. Zuckerrohr behält den untersten Block; Melonen/Kürbisse werden nur neben einem ausgewachsenen passenden Stängel abgebaut. Reifer Kakao wird auf derselben Dschungelholzseite nachgepflanzt, vollständig reife Süßbeeren werden am erhaltenen Strauch gepflückt. Der Bot nutzt sichere Standplätze vor den Pflanzen, berücksichtigt bei Kakao die Reichweite vom Boden und überspringt unerreichbare Schoten. Es werden keine neuen Beete, Aufstiegshilfen oder Wege gebaut. Der horizontale Suchradius bleibt `min(24, CHUNK_RADIUS × 16 − 16)` um den festen Anker, ohne Höhenbegrenzung innerhalb geladener Chunks. Nach Ernte, Nachpflanzen und Kistenbesuchen kehrt der Bot auch bei leeren Runden zum Anker samt Höhe zurück; erst dann beginnt die Wartezeit von 30 Sekunden. Bei blockiertem Rückweg bleibt der Status sichtbar und der Bot versucht es nach 30 Sekunden erneut. Stop und manuelle UI-Navigation brechen den Farm-Mode ab; bewegende Chatbefehle pausieren ihn für 60 Sekunden. Neue gespeicherte Bot-Positionen enthalten die Standhöhe; bei älteren Orten ohne Höhe bestimmt die erste Ankunft die Rückkehrebene. Erträge nutzen die Kistenablage; 64 Kakaobohnen bleiben als Pflanzvorrat erhalten. Zum Ernten von Blockfrüchten/Kakao und zum Beerenpflücken wird eine leere Hand verwendet; dafür muss ein Hotbar-Slot frei sein. Die neuen Abläufe sind automatisiert mit simulierten Serverantworten geprüft; ein Live-BDS-Test steht aus.
- Holzfäller: Erntet Bambus und, wenn eingeschaltet, Birken (siehe unten). Bei Bambus ab zwei Blöcken Höhe baut er mit leerer Hand ausschließlich den zweiten Block ab und erhält die Basis. Im horizontalen Radius von 24 Blöcken um die Startposition oder einen gespeicherten Ort sammelt er Bambus ein und lagert ihn wie der Farmer in Kisten ein, einschließlich mitgebrachter Bestände. Ohne freien Inventar- und Kistenplatz pausiert er, ohne Items wegzuwerfen. Nach jeder Runde kehrt er zum Anker zurück und wartet 30 Sekunden. Die Schalter Bambus und Birke werden pro Server/Welt gespeichert; nach Programmneustart bleibt der Job aus. Reconnect in dieselbe Serverwelt und Dimension setzt ihn fort. Andere Jobs, UI-Navigation und Stopp beenden ihn; Schlaf und Chat-Aufträge pausieren ihn. Bretter werden nicht hergestellt. Die Auswahl liegt unter `data/lumberjacks/`. Automatisierte Tests simulieren Abbau und Kaskaden-Drops; ein Live-BDS-Test steht aus.
- Holzfäller, Birken (Schalter „Birke“, standardmäßig aus): Nach dem Bambus fällt er natürliche Birken im Radius, die nächste zuerst. Als natürlich gilt ein Stamm auf Erde/Gras mit aufrechten Stämmen und mindestens einem nicht von Spielern gesetzten Laubblock; Blockhäuser bleiben stehen. Er erfasst alle Stämme seitlich, nach oben und diagonal nach oben (höchstens 64, 6 Blöcke vom Stamm) und baut sie von unten mit der Hand ab (Reichweite 4,5 Blöcke, Laub auf der Sichtlinie zuerst). Was vom Boden nicht erreichbar ist, holt er von einem Erdturm in der Stammspalte (ohne feste Höhengrenze bis zum obersten Stamm, begrenzt durch die mitgeführte Erde; springen und Erde unter die Füße setzen), den er danach von oben wieder abbaut. Ein Baum wird nur begonnen, wenn genug Erde da ist (sonst einmal aus einer Kiste holen, sonst Meldung) und mindestens 4 Slots frei sind. Hat er einen Setzling im Inventar, pflanzt er ihn sofort auf die Stammbasis. Danach wartet er bis zu 120 Sekunden auf den Laubzerfall (nur auf Laub ohne Stamm eines Nachbarbaums in der Nähe), sammelt dabei Birkenstämme, Setzlinge, Stöcke und Erde auf seiner Höhe ein (aufgegebene Drops alle 30 Sekunden erneut) und pflanzt, sobald er einen Setzling aufgehoben hat; am Ende sammelt er den Rest. Fehlt noch ein Setzling, holt er ihn aus einer Kiste; fehlt er ganz, merkt er sich die Stelle. Er behält 16 Setzlinge und 32 Erde und lagert Stämme, Stöcke und überzählige Setzlinge ein. Steht er auf dem Erdturm, warten Chat- und UI-Ziele, bis er unten ist; Schlaf wartet höchstens 5 Sekunden. Der Turm wird unter `data/lumberjacks/*.pillar.json` gespeichert und nach Abbruch, Trennung oder Neustart in der nächsten Runde abgeräumt (nur wo noch Erde steht). Abbau, Turmbau und Abstieg sind mit `scripts/smoke-pillar.cjs` live geprüft; `SMOKE_MODE=feature` führt eine echte Runde aus.
- Züchter: Zunächst Kühe, bedienbar über den Kuh-Schalter und den Mindestbestand direkt daneben (Standard 4, mindestens 2). Den Bot ins Gehege stellen, „Aktuelles Gehege übernehmen“ wählen und den angezeigten Grundriss bestätigen. Echte Kollisionen prüfen Zäune, Stallwände und geschlossene Türen/Tore gemeinsam; offene Grenzen, fehlende Daten, Wasser, tiefe Absätze und überschrittene Prüflimits pausieren den Beruf. Prüfradius wie beim Farmen, maximal 20000 Suchpunkte und 8 Blöcke Höhenunterschied. Erhöhte Absprungflächen innerhalb von vier Blöcken zur Grenze werden vorsorglich als unsicher behandelt; die Erkennung ersetzt keine vollständige Tierphysik. Eine veränderte Gehegeform erfordert eine neue Vorschau und Bestätigung; benachbarte Gehege werden nicht automatisch übernommen. Der Bot öffnet während der Zucht keine Türen/Tore und beschränkt Laufwege auf das bestätigte Gehege. Er versorgt zunächst nahe, aktuell zuchtbereite Kuhpaare und wartet auf deren Nachwuchs. Anschließend reduziert er den erwachsenen Überschuss. Ist Zucht gerade nicht möglich, etwa wegen fehlendem Weizen oder noch nicht zuchtbereiten Tieren, wird vorhandener erwachsener Überschuss trotzdem reduziert – auch direkt nach dem Einschalten oder Neustart ohne vorherige Geburt. Kälber zählen mit und wachsen ohne Zusatzfütterung auf. Alle Erwachsenen dürfen ersetzt werden, solange der ungeschützte Gesamtbestand erhalten bleibt; vor jedem Schlag wird neu geprüft. Benannte und angebundene Erwachsene dürfen züchten, zählen aber nicht zum Mindestbestand und werden nie getötet. Kühe mit noch unbekannten Zustandsdaten werden nicht als Bestand oder Zuchttiere verwendet. Weizen kommt aus dem Inventar oder erreichbaren Truhen im Gehege; Rindfleisch, gebratenes Rindfleisch und Leder werden gesammelt und dort abgelegt. Beim Einsammeln sendet der Bot weiterhin Spieler-Eingaben, folgt bewegten Drops und versucht unbestätigte Aufnahmen bis zu dreimal pro Durchgang. Ist die Drop-Spalte nicht erreichbar, versucht er einen anderen sicheren Standplatz in Aufnahmereichweite innerhalb des Geheges. Verbleibende Drops bleiben im Tracking und werden im nächsten Durchgang erneut versucht; das Log meldet sie als `[breeder] pickup-unconfirmed`. Ohne Weizen pausiert nur die Zucht; Bestandsprüfung, Schlachtung erwachsener Überschusstiere und Dropsammlung laufen weiter. Eine erfolgreiche Geburt ist keine Voraussetzung für die Bestandsreduktion. Auch später ausgewachsene Kälber werden bei Überschuss berücksichtigt. Bei fehlendem Platz für Drops pausiert die Schlachtung. Ein vorhandenes Schwert wird bevorzugt, andernfalls wird mit leerer Hand geschlachtet. Gehegeanker und Mindestzahl werden pro Server/Welt unter `data/breeders/` gespeichert; Prozessneustart und Verbindungsabbruch lassen den Beruf ausgeschaltet. Schlaf und manuelle Chat-/Inventaraufträge pausieren laufende Aktionen; nach der Pause gelten erneut die aktuellen Gehege-, Schutz- und Bestandsprüfungen. UI-Navigation und Stopp beenden den Beruf. Automatisierte Tests prüfen Generationenwechsel, Schutz, Pakete, Inventarwechsel, Truhenfilter, Abbruch und den zeitversetzten Bestandsabbau nach dem Aufbrauchen von 16 Weizen bei sechs angeleinten Eltern. Füttern, Nachwuchs, Aufwachsen und Schlachtung wurden live erprobt. Die verbesserte Dropsammlung ist mit verzögerter Aufnahme, bewegten Drops, unerreichbaren Standplätzen, Abbruch, ausbleibender Bestätigung und den negativen Koordinaten aus einem Live-Log automatisiert geprüft. Die Standplatzsuche für Drops, Kühe und Truhen wird in positiven, negativen und gemischten Koordinatenbereichen geprüft; sie muss nach der Korrektur erneut live geprüft werden.
- Collector: `Name collect` sammelt alle Drops, `Name collect <Item>` nur exakt dieses Item (`minecraft:` optional), `Name collect off` beendet den Job. Auch in der UI mit Ankerwahl (Bot-Position oder Wegpunkt) und Itemfilter. Horizontaler Radius wie beim Farmen: `min(24, CHUNK_RADIUS × 16 − 16)` Blöcke; keine Höhengrenze, nur sichere bekannte Wege. Nach der Runde kehrt er zum Anker zurück und wartet auf neue Drops. Eine Sammelbilanz nennt die aufgenommenen Mengen je Item im Chat und im UI-Status; leere Runden bleiben stumm. Unerreichbare oder erfolglos angelaufene Drops werden nach 30 Sekunden erneut versucht. Bei vollem Inventar wartet er am Anker auf freien Platz, ohne einzulagern. Farmer, Holzfäller, Collector, Koch und Züchter schließen sich aus. Manuelle Chat-Aufträge pausieren für 60 Sekunden; UI-Navigation und Stopp beenden den Job. Reconnect setzt fort, Prozessneustart startet ausgeschaltet. Die Suche kennt ausschließlich vom Server gemeldete Drops; Sammeln beim Vorbeigehen kann auch andere Items aufnehmen.
- Koch: `Name cook on [Wegpunkt]` startet, `Name cook off` beendet, `Name cook` zeigt den Status; `koch` ist ein Alias. Auch in der UI mit Ankerwahl. Der Koch nutzt ein vorhandenes brennendes Lagerfeuer oder Seelenlagerfeuer im horizontalen Radius `min(24, CHUNK_RADIUS × 16 − 16)`. Er verarbeitet Rind-, Schweine-, Hühner-, Hammel- und Kaninchenfleisch, Kabeljau, Lachs, Kartoffeln und Seetang aus allen Inventarslots ohne Rohkostreserve. Ein Feuer gleichzeitig, maximal vier Lebensmittel; belegte Plätze bleiben erhalten. Nur fertige Lebensmittel in unmittelbarer Nähe dieses Feuers werden gezielt eingesammelt, auch fremde. Dabei folgt er gemeldeten Item-Bewegungen, wählt bei Drops über dem Feuer die sichere Seite mit dem kürzesten Abstand zum Item und versucht die Aufnahme höchstens dreimal. Zusammengeführte Item-Stapel werden über Bedrocks Merge-Ereignisse aktualisiert; leere Stapel verschwinden aus dem Tracking. Die Koch-Bilanz verwendet vorrangig Mengen aus bestätigten Welt-zu-Inventar-Transaktionen, ohne Pickup-Animationen doppelt zu zählen. Bei weiter ausbleibender Aufnahme protokolliert `[cook] pickup-unconfirmed` Item, Inventarmenge und Bot-/Serverposition zur Diagnose. Sind keine garbaren Zutaten mehr vorhanden, das Feuer leer und keine fertigen Lebensmittel mehr zu sehen, endet der Beruf mit Bilanz. Fehlendes erreichbares Feuer, volles Inventar, unbekannte Belegung nach 10 Sekunden, unbestätigtes Auflegen oder ausbleibender Garfortschritt führen zum Abbruch mit Meldung; bereits aufgelegtes Essen bleibt liegen. Farmer, Holzfäller, Collector, Koch und Züchter schließen sich aus. Manuelle Chat-/Inventaraufträge pausieren für 60 Sekunden, Schlaf pausiert, UI-Navigation und Stopp beenden; Reconnect setzt am betreuten Feuer fort, Prozessneustart startet ausgeschaltet. Die Belegung stammt aus Bedrocks `Item1`–`Item4` in Subchunks und laufenden Block-Entity-Updates. Automatisierte Tests simulieren den Kochablauf und prüfen den echten Chunk-Decoder mit synthetischer Lagerfeuer-NBT; ein Live-BDS-Kochtest steht aus. Eigene Add-on-Rezepte werden nicht erkannt.
- Fehlende Chunkspalten werden nachgeladen; neue Weltdaten, Chunkwechsel und Ankunft aktualisieren die Karte.

Geprüft gegen Bedrock **1.26.65 / Protokoll 2225**, mit Datenversion **1.26.60** und den enthaltenen Paketpatches. Kein Server- oder Welt-Downgrade erforderlich. Das ist keine allgemeine Versions- oder Add-on-Garantie.

## Konfiguration

Versioniert werden nur die Beispiele. Ausgefüllte Dateien sind durch `.gitignore` und `.dockerignore` ausgeschlossen:

| Beispiel | Lokale Datei | Zweck |
| --- | --- | --- |
| `.env.example` | `.env` | GHCR-Image, Minecraft-Verbindung, Bot und lokale Weboberfläche/Compose |
| `config/smoke.env.example` | `config/smoke.env` | Webadresse und Dauer bewusst gestarteter Smoke-Tests |

```sh
cp .env.example .env
cp config/smoke.env.example config/smoke.env
```

Anschließend die lokalen Dateien bearbeiten. `192.0.2.10` ist eine neutrale Dokumentationsadresse und muss ersetzt werden. `BEDROCK_VERSION` bezeichnet die Daten-/Protokollversion, nicht die Patchversion des Servers. `BEDROCK_ICE_HOST` bleibt leer, sofern keine Docker-private ICE-Adresse umgeschrieben werden muss; andernfalls die tatsächlich erreichbare Server-IP setzen.

In einer lokal vorbereiteten Kopie können diese Dateien bereits ausgefüllt vorliegen. Sie gehören weder in einen Commit noch in einen ungefilterten Ordner-Upload. Für eine zweite gleichzeitig gestartete Instanz einen anderen `BOT_NAME` wählen: Der Name bestimmt die stabile Offline-Spieleridentität.

## Lokal starten

Voraussetzungen: Node.js 24 und pnpm 11.25.0.

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm build
node --env-file=.env dist/main.js
```

Die Weboberfläche bindet standardmäßig an `127.0.0.1:3000`. `.env` wird nur mit `--env-file` geladen; `pnpm start` verwendet die vorhandene Prozessumgebung.

Neben der Überschrift steht die Version aus `src/ui/version.txt`, zum Beispiel `@0.1.0`. Die ersten drei Stellen werden manuell gepflegt. Jedes `pnpm build` (auch über `pnpm test`) zählt in einem Git-Checkout die vierte Stelle hoch (`0.4.1` → `0.4.1.1` …) und kopiert die Datei nach `dist/ui/version.txt`; der Docker-Build übernimmt die committete Nummer. Die Anzeige aktualisiert sich nach Build und Neustart.

## Docker

Die Compose-Datei verwendet das veröffentlichte GHCR-Image. In `.env` zuerst die vollständige Adresse des eigenen Pakets setzen, beispielsweise:

```dotenv
BOT_IMAGE=ghcr.io/dein-account/dein-repo:latest
```

Alternativ einen veröffentlichten Commit-Tag `sha-<vollständiger-commit-sha>` verwenden. Account- und Repositoryname müssen zur GitHub Action passen und kleingeschrieben sein. Der erste erfolgreiche `main`-Build muss das Image bereits veröffentlicht haben. Bei einem privaten GHCR-Paket zuerst `docker login ghcr.io` ausführen.

```sh
docker compose config --quiet
docker compose pull
docker compose up -d
```

Image-Adresse, Minecraft-Verbindung, Botname, Chunkradius und Host-Portfreigabe werden weiterhin aus der `.env` neben `compose.yaml` interpoliert. `BOT_IMAGE` ist erforderlich; es gibt keinen fest eingebauten Repositorynamen und keinen lokalen Compose-Build. Für Updates erneut `docker compose pull` und `docker compose up -d` ausführen. Docker und Compose genügen dafür; Node.js und pnpm werden nur für lokale Quellcode-Entwicklung benötigt.

Compose startet nur den Bot und erhält dessen Server-Key-Pin in einem Volume. `WEB_BIND` und `WEB_PORT` steuern die Host-Freigabe; der Listener im Container bleibt absichtlich auf `0.0.0.0:3000`. Die Standardveröffentlichung bleibt auf Loopback begrenzt. Die vorhandene Minecraft-Welt wird nicht verändert. Für den Offline-Login muss der eigene Server entsprechend konfiguriert sein.

## Persistente Karte und Performance

Alle geladenen Oberflächen werden auch ohne Dashboard unter `data/maps/` gespeichert. Die Zuordnung erfolgt nach Serveradresse, `MAP_WORLD_ID` und Dimension. **Beim Weltreset oder Ersetzen der Welt `MAP_WORLD_ID` ändern**, damit alte und neue Oberflächen getrennt bleiben. Docker erhält die Daten im vorhandenen Volume. Speicherung erfolgt ungefähr alle fünf Sekunden und beim regulären Beenden; bei Absturz kann das letzte Intervall verloren gehen. Es gibt keine automatische Löschung.

Historische Flächen erhalten einen leichten hellen Nebel mit 16 % Deckkraft. Die Karte startet mit 112 × 112 Blöcken und lässt sich bis 448 × 448 Blöcke erweitern. Ziehen verschiebt, Mausrad und +/− zoomen, „Zum Bot“ aktiviert die Verfolgung. Unbekannte Daten bleiben unbekannt; Navigation, Vorschau und Blocksuche verwenden ausschließlich aktuelle Weltdaten.

Pixelpuffer, gecachte Blockfarben, getrennte Gelände-/Overlay-Ebenen und gebündelte Mausereignisse vermeiden unnötige Zeichenarbeit. Kachelfingerabdrücke und `If-None-Match` verhindern unveränderte Übertragungen. Vollständig unbekannte Kacheln werden ohne separaten Datenabruf übersprungen. Der Container-Healthcheck verwendet `node:http` bei unverändertem Prüftakt.

`/?measure=1` öffnet den zuschaltbaren Messmodus; die Messschleife startet erst per Schaltfläche. Details: [Karte](docs/KARTE.md), [Performancewerte und Grenzen](docs/KARTENPERFORMANCE.md).

## GitHub Actions und GHCR

`.github/workflows/docker-build.yml` verwendet das vorhandene Dockerfile auf einem GitHub-gehosteten Ubuntu-24.04-Runner:

- **Push auf `main`:** Image bauen und anschließend in GHCR veröffentlichen.
- **Pull Request:** ausschließlich den Dockerbuild prüfen, ohne Registry-Login und ohne Schreibrechte für Pakete.
- **Andere Pushes:** ausschließlich den Build prüfen.
- **Manueller Start über Actions:** ausschließlich den Build prüfen; auch bei ausgewähltem `main` wird dabei nichts veröffentlicht.

Der Publish-Job verwendet das automatisch bereitgestellte `GITHUB_TOKEN` mit `contents: read` und `packages: write`. Zusätzliche Registry-Secrets oder ausgefüllte Serverkonfigurationen sind nicht nötig. Der Paketname wird aus dem Repositorynamen abgeleitet und kleingeschrieben:

- `ghcr.io/<owner>/<repo>:latest`
- `ghcr.io/<owner>/<repo>:sha-<vollständiger-commit-sha>`

Beispiel nach erfolgreichem `main`-Lauf, mit eigenem Account- und Repositorynamen:

```sh
docker pull ghcr.io/dein-account/dein-repo:latest
```

Neue GHCR-Pakete sind standardmäßig privat. Für anonymen Download unter **Packages → Paket → Package settings → Change visibility → Public** die Paketsichtbarkeit anpassen; andernfalls ist ein Registry-Login nötig. Ein bereits vorhandenes Paket muss diesem Repository Schreibzugriff für Actions gewähren. Maßgeblich ist die [GitHub-Dokumentation zur Container Registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry).

Das Image enthält nur den Build aus dem Repository; lokale `.env`-Dateien und ausgefüllte `config/*.env` bleiben ausgeschlossen. Es wird kein Deployment gestartet und kein Minecraft-Server verbunden. Der Build kompiliert TypeScript; die vollständige Testsuite läuft separat mit `pnpm test`. Das Runner-Image baut hier `linux/amd64`; ein ARM-Image ist nicht enthalten.

Nach Commit und Push des Repositories wird der Workflow wirksam. Ein tatsächlicher GitHub-/GHCR-Lauf wurde lokal nicht ausgeführt.

## Prüfungen

`pnpm test` baut TypeScript und führt `node:test`-Tests aus. Sie decken Transport, Weltmodell, Vorschau, Bewegung und Websteuerung ab. Die bereinigte Kopie wurde mit TypeScript-Build und 61 bestandenen Tests geprüft, einschließlich der Deployment-Konfiguration.

```sh
pnpm check:compatibility
node --env-file=.env --env-file=config/smoke.env scripts/probe-server.cjs
node --env-file=.env --env-file=config/smoke.env scripts/smoke-server.cjs
```

Der Kompatibilitätscheck ohne Serverumgebung arbeitet lokal und schreibt einen ignorierten Bericht. Probe und Smoke-Test verbinden sich mit dem konfigurierten echten Server. Bewegungs-Smoke-Tests bewegen einen echten Spieler; `scripts/smoke-speed.cjs` läuft eine gerade, ebene Strecke von 4–8 Blöcken hin und zurück und schreibt Tempo und Serverkorrekturen nach `data/speed-smoke-result.json`. `scripts/smoke-door.cjs` läuft mit `DOOR_TARGET=x,z` durch eine geschlossene Tür hin und zurück (`data/door-smoke-result.json`; Öffnen und Schließen stehen als `[nav]`-Zeilen im Bot-Log). `scripts/smoke-inventory.cjs` meldet sich als eigene Bot-Instanz an (den regulären Bot vorher stoppen, gleicher Name), protokolliert das gemeldete Inventar und wirft genau ein Item 2 Blöcke nach Süden ab: `SMOKE_GIVE=<Item>` oder das erste vorhandene (`data/inventory-smoke-result.json` mit den rohen Inventar- und `item_stack_response`-Paketen). Mit `SMOKE_WATCH=<Sekunden>` wirft es nichts ab und zeichnet stattdessen die Pakete auf, während ein Spieler dem Bot Items zuwirft. `scripts/smoke-chest.cjs` (ebenfalls eigene Bot-Instanz) sucht die nächste Kiste, läuft hin, öffnet sie, legt ein Item hinein und holt es zurück, mit allen Container-Paketen in `data/chest-smoke-result.json`; mit `SMOKE_MODE=commands` laufen stattdessen die Chatbefehle `put <Item> 1` und `get <Item> 1` (`SMOKE_ITEM`, sonst das erste Item; Antworten gehen in den öffentlichen Chat). `scripts/smoke-climb.cjs` (eigene Bot-Instanz) misst Klettern an `SMOKE_LADDER="x y z"` (ein Block der Leiter; gemessen wird ab dem untersten) und optional `SMOKE_VINE="x y z"` (Ranke an einer Wand); der Bot muss höchstens 12 Blöcke vom untersten Block entfernt auf dessen Ebene starten: Springen halten, Rutschen ohne Eingabe, Hochdrücken bis zum Ausstieg oben und Abstieg von oben; jede Serverkorrektur und die per Reconnect bestätigten Endpositionen stehen in `data/climb-smoke-result.json`. `TERRAIN_TEST_PLAYER` nur für eine überprüfte, separate Testspieler-Instanz setzen.

## Grenzen und Sicherheit

Keine Anmeldung oder eigene TLS-Terminierung: Websteuerung und Offline-Minecraft-Verbindung gehören ins vertrauenswürdige Netz. Veröffentlichter Quellcode bedeutet keine Freigabe für öffentlichen Internetbetrieb. Signaturen, Server-Key-Pinning und DTLS-Prüfungen bleiben aktiv; einen geänderten Betreiber-Schlüssel unabhängig verifizieren.

Unbekannte oder gefährliche Flächen sind nicht begehbar. Keine Lückensprünge, Zwei-Block-Sprünge, allgemeines Klettern oder Schwimmen. Statuseffekte, Rückstoß, spezielle Bewegungsblöcke und Entitätskollisionen sind nicht allgemein simuliert. Stopp beendet Vortrieb; eine laufende Sprung-/Fallbewegung endet bei der Landung. Nach Tod ist eine manuelle Wiederanmeldung nötig. Dauerbetrieb und Pflanzenwachstum müssen am eigenen Server geprüft werden.

## Weitere Dokumentation

- [Uhrzeit, lokale Lichtschätzung und Schlafautomatik](docs/SCHLAFAUTOMATIK.md)
- [Smoke-Test für nahe und entfernte Schlafsignale](docs/SCHLAF-SMOKE.md)
- [Architektur und Schnittstellen](docs/ARCHITEKTUR.md)
- [Persistente Karte, Nebel und Übersicht](docs/KARTE.md)
- [Kartenperformance und Messmodus](docs/KARTENPERFORMANCE.md)
- [Kompatibilität und Paketpatches](docs/KOMPATIBILITAET.md)
- [Veröffentlichungsumfang und Lizenzstatus](docs/VEROEFFENTLICHUNG.md)
- [Contributor Guide](AGENTS.md)

Eine Projektlizenz wurde noch nicht festgelegt. Die MIT-Lizenzen direkter Abhängigkeiten legen keine Lizenz für dieses Projekt fest.
