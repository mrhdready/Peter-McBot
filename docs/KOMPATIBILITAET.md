# Kompatibilität und Paketpatches

Aktuelle Kombination: Bedrock Dedicated Server 1.26.70.3, Netzwerkprotokoll 2259, Datenversion 1.26.70. Am 09.12.2026 wurden Login, Spawn und zehn Sekunden Betrieb der vollständigen App live geprüft: alle 49 Chunks und 1.176 Subchunks waren vollständig geladen, ohne fehlgeschlagene Subchunks; anschließend funktionierte das kontrollierte Trennen. Ein separater Login-Probe empfing 121 Chunk-Ankündigungen und erfasste einen gehashten Subchunk für die Regressionstests.

Die zuvor geprüfte Kombination 1.26.65 / Protokoll 2225 / Datenversion 1.26.60 bleibt explizit auswählbar. HTTP-NetherNet lehnt Protokollnummern ab, die nicht zur konfigurierten Datenversion passen; weitere Releases oder Add-ons sind nicht allgemein abgenommen.

## Festgelegte Pakete

| Paket | Version |
| --- | --- |
| bedrock-protocol | 3.61.0 |
| minecraft-data | 3.119.0 |
| prismarine-chunk | 1.41.0 |
| prismarine-registry | 1.12.0 |
| prismarine-viewer | 1.33.0 |

`pnpm-workspace.yaml` bindet versionierte Patches ein. Zusammen mit dem Lockfile erhalten:

- `bedrock-protocol`: HTTP-NetherNet-Signalisierung, vollständige ICE-Angebote, signierte Offline-Identität, geprüfte Serverantwort und Abbruchbehandlung.
- `minecraft-data`: eigenständige Datenversion 1.26.70 mit Protokoll 2259, aktualisierten Paketformaten und neuen Paket-IDs. Die Palette umfasst 1.507 Blocktypen und 25.047 Zustände, einschließlich 28 neuer Blocktypen sowie der geänderten Gerüste und Repeater. Neue Zustände bekommen die erfassten Kollisionsboxen; Item-IDs und neue Item-Metadaten sind angepasst. Die Datenversion 1.26.60 bleibt unverändert.
- `prismarine-chunk`: Bedrock-1.26-Loader und gehashte Runtime-ID-Auflösung auch für einheitliche Subchunks.
- `prismarine-viewer`: bestehende projektspezifische Anpassungen des 3D-Viewers.

Die Wire-Layouts stammen aus den [Mojang-Schemas zum Tag v1.26.70](https://github.com/Mojang/bedrock-protocol-docs/tree/v1.26.70/json). Palette, Itemdaten und erfasste Kollisionsboxen stammen aus [CloudburstMC/Data, Revision 9a8789872e1d6137a301b190b453cb3b358eff6d](https://github.com/CloudburstMC/Data/tree/9a8789872e1d6137a301b190b453cb3b358eff6d). Deren Apache-2.0-Lizenz liegt im Patch als `lib/bedrock-1.26.70-LICENSE`. Die Fixture `test/fixtures/bedrock-1.26.70-palette.json` hält Quellrevision und SHA-256-Prüfsummen fest. Ein Test vergleicht alle Runtime-Hashes in Palettenreihenfolge; dabei berücksichtigt er den reservierten `unknown`-Wert `0xfffffffe`.

Der Patch ergänzt die neue Version innerhalb von `minecraft-data`, sodass Protokollbibliothek, Registry, Chunk-Worker und Viewer dieselben Daten nutzen. Paketversionen bleiben festgelegt; `pnpm install --frozen-lockfile` wendet den Patch auch in einem frischen Build an. Die Version kann auf eine reguläre Upstream-Veröffentlichung umgestellt werden, sobald deren Protokoll- und Blockdaten dieselben Prüfungen bestehen.

Der geprüfte NetherNet-Pfad verwendet reines JavaScript; Installationsskripte bleiben deaktiviert. Legacy-RakNet und Xbox-/Online-Authentifizierung sind nicht Bestandteil der Live-Abnahme.

## Docker und Serververtrauen

Wenn der Server eine Docker-private ICE-Adresse nennt, kann `BEDROCK_ICE_HOST` nur die Kandidatenadresse ersetzen. Port und geprüfte DTLS-Fingerprints bleiben erhalten. Der angekündigte UDP-Port muss erreichbar sein. Beispielwerte stehen ausschließlich in den Konfigurationsvorlagen; eigene Adressen gehören in die ignorierten Dateien.

Ein geprüfter Betreiber-Schlüssel wird unter `data/server-key.sha256` gepinnt. Beim Erstkontakt und bei geändertem Schlüssel pausiert die Verbindung, bis die Web-Oberfläche den bisherigen und neuen SHA-256-Fingerabdruck zur Bestätigung anzeigt. Im Tab „Status“ zeigt die Karte „Verbindung“ die Entscheidung. „Neuen Pin übernehmen“ speichert genau den angezeigten Pin und verbindet erneut; „Abbrechen“ beendet den Versuch ohne Änderung der Pin-Datei. Das gilt auch bei automatischer Wiederverbindung. Den Fingerabdruck unabhängig prüfen; die Anzeige allein bestätigt die Serveridentität nicht. Die Oberfläche bleibt ohne Anmeldung und gehört in ein vertrauenswürdiges Netzwerk. Direkte Transport-/Smoke-Skripte benötigen einen bereits geprüften Pin. `BOT_NAME` bestimmt die stabile Offline-Spieleridentität und damit die gespeicherte Spielerposition.

## Prüfungsumfang

Automatisierte Tests prüfen tatsächliche Paketserialisierung, einen bereinigten erfassten Subchunk, Registry-Kollisionen, Vorschau-Isolation, Navigation, Chunkwechsel und Websteuerung. Der Container-Smoke-Test prüft zusätzlich echte Verbindung, Spawn, HTTP/SSE, Karte, Suche, Wiederverbindung und Vorschau ohne Bewegung.

Für 1.26.70 prüfen zusätzliche Tests unabhängig codierte Wire-Beispiele, tatsächlich erfasste NetworkSettings, die neue Palette, neue beziehungsweise geänderte gehashte Blockzustände und den erfassten Server-Subchunk. `scripts/check-compatibility.cjs` decodiert je 4.096 Blöcke aus den Server-Fixtures für 2225 und 2259. Eigene Login-Prüfung: `PROBE_SECONDS=5 node --env-file=.env scripts/probe-server.cjs`. `CAPTURE_CHUNKS=1` schreibt eine versionsspezifische Fixture und überschreibt die alte Abnahme nicht.

Der neue Live-Test prüfte Verbindung und Chunk-Decodierung, keine vollständigen Farm-, Bau-, Inventar- oder Bewegungsabläufe nach dem Update. Neue Blocktypen können im vorhandenen Java-basierten 3D-Viewer als Ersatzmodell erscheinen. Mojang Managed Chat mit Online-Signaturen und neue virtuelle Container sind keine neuen Bot-Bedienfunktionen; ihre Pakete werden decodiert.

Die Entwicklung wurde am echten Server mit Ein-Block-Aufstieg und -Abstieg sowie Hin-/Rückwegen über Chunkgrenzen geprüft. Treppen und Halbstufen sind über kontrollierte Kollisionsdaten und echte Registry-Zustände getestet; ein gebauter Live-Parcours wurde nicht verwendet. Langfristiges Pflanzenwachstum ist nicht abschließend nachgewiesen. Die mitgelieferte Testfixture enthält Versionsmetadaten und Blockdaten, keine Identitätstoken oder absoluten X/Z-Koordinaten.

Lokale Prüfung: `pnpm check:compatibility`. Das Ergebnis wird in der ignorierten Datei `compatibility-result.json` gespeichert. Verbindungstests sind getrennt davon bewusst mit der eigenen Konfiguration auszuführen.
