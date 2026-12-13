# Veröffentlichungsumfang und Lizenzstatus

Das Repository enthält Quellcode, Tests, Paketpatches, Konfigurationsbeispiele und allgemeine Dokumentation. Ausgefüllte Konfigurationen, Identitätsdaten, Laufzeitberichte, installierte Abhängigkeiten und Kompilate sind nicht für den Quellcode-Export bestimmt. Ein Git-Checkout enthält Git-Metadaten; ein Export ausschließlich versionierter Dateien enthält sie nicht. Technische Versions- und Testangaben bleiben erhalten; sie beschreiben den geprüften Umfang und keine allgemeine Produktionsgarantie.

## Lokale Konfiguration

Nur `.env.example` und `config/*.env.example` werden versioniert. Die ausgefüllten `.env` und `config/smoke.env` bleiben durch Ignore-Regeln ausgeschlossen. Dasselbe gilt für Logs und Identitätsdaten. Ignore-Regeln schützen keinen ungefilterten ZIP-Upload.

Für einen Quellcode-Export ausschließlich die versionierten Dateien verwenden. Ein vorbereitetes Quellcode-Archiv enthält keine ausgefüllten Konfigurationen und keine Git-Metadaten. Vor einem Commit `git status --short` und den vorgesehenen Diff prüfen. Keine Verbindung oder Bereitstellung wird durch diese Kopie automatisch gestartet.

## Testfixtures

`test/fixtures/` enthält unter anderem erfasste Subchunks für Protokoll 2225 und 2259, die Bedrock-1.26.70-Palette und bereinigte Schlafmetadaten. Die Subchunks enthalten Blockdaten und Versionsmetadaten, keine Identitätstoken oder absoluten X/Z-Koordinaten. Neue Aufnahmen müssen gezielt geprüft werden; vollständige Netzwerkprotokolle und Laufzeitberichte gehören nicht ins Repository.

## Lizenz

Eine Projektlizenz wurde noch nicht festgelegt. Es wurde keine Lizenz stellvertretend ausgewählt. Die direkten Abhängigkeiten bedrock-protocol, prismarine-chunk und prismarine-registry deklarieren MIT; ihre Hinweise bei Weitergabe erhalten. Daraus folgt keine automatische Lizenz für den eigenen Quellcode. Vor einer Freigabe zur Nachnutzung die gewünschte Projektlizenz ergänzen. Eine vollständige Lizenzprüfung transitiver Pakete und Containerbestandteile steht aus.

`private: true` im Paketmanifest verhindert versehentliche npm-Veröffentlichungen. Es ist kein Zugriffsschutz für ein Git-Repository. Das Webinterface besitzt keine Anmeldung oder eigene TLS-Terminierung und bleibt für ein vertrauenswürdiges Netz vorgesehen.

## Historische Prüfung der ursprünglichen Kopie

Bei der ursprünglichen Bereinigung bestanden TypeScript-Build und 61 Tests. Diese Zahl ist historisch und beschreibt nicht die heutige Testsuite. Die damalige Fassung enthielt Kartenpersistenz, Pixelraster-Optimierung, Messmodus, schlanken Healthcheck, hellen historischen Nebel und Übersicht bis 448 × 448 Blöcke. Die Prüfung verwendete die bereits installierten, versionsgleichen und gepatchten Abhängigkeiten; eine zusätzliche Neuinstallation aus dem Netz wurde nicht durchgeführt. Persönliche Adressen, lokale Dateipfade, bekannte Betreiber-Pins und interne Auftragskennungen wurden im vorgesehenen Quellcode-Umfang nicht gefunden. Die ausgefüllten Konfigurationen sind von Git und dem Quellcode-Archiv ausgeschlossen. Die Ursprungsversion und der laufende Bot wurden dafür nicht geändert oder neu bereitgestellt. Es wurde nichts auf einen Git-Server hochgeladen.
