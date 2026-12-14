# Gehirn: LLM- und Utility-AI-Anbindung (Plan und Regelwerk)

Stand: 13.12.2026 (Codeabgleich). M1 (Scheduler) und M2 (Ereignisbus) sind umgesetzt. M3–M9 bleiben geplant; die LLM-Anbindung und die Rollen-/Regelprüfung existieren noch nicht. Die Detailentwürfe und datierten Abnahmen dokumentieren die Entwicklung, keine neue Test- oder Live-Abnahme.

## Ziel

Der Bot bekommt langfristig ein eigenes „Gehirn“. Zuerst als **Gesprächspartner**, der freie Sprache im Chat versteht und auf seine vorhandenen Fähigkeiten abbildet, später als **selbstständiger Bewohner** mit eigenen Zielen (Farm pflegen, Vorräte anlegen, schlafen, erkunden).

Vorab werden nur Umbauten gemacht, die schon ohne LLM nützen (M1–M6). Spekulativer LLM-Code entsteht erst in M7 ff.

## Grundentscheidungen

- **Hybrid in Schichten.** Das LLM steuert nie direkt Bewegung oder Pakete. Es setzt Ziele und Gewichte und wählt Aktionen aus einem festen Katalog. Reflexe und die Utility-Bewertung laufen deterministisch im 20-Hz-Tick des Bots.
- **Getrennter Prozess.** Der Bot ist der Körper, das Gehirn ein austauschbarer Client. Es spricht über eine feste Schnittstelle (HTTP, darüber MCP) mit dem Bot.
- **Anbieterneutral.** Das Gehirn kapselt das LLM hinter einer Schnittstelle. Die erste Anbindung ist ein Cloud-Modell, ein lokales Modell (z. B. Ollama) bleibt möglich.
- **Der Bot setzt die Regeln durch.** Der Prompt erklärt die Regeln nur. Was das Regelwerk verbietet, lehnt der Bot unabhängig vom Gehirn ab.
- **Gedächtnis im Gehirn.** Gesprächsverlauf, Wissen über Spieler und Absprachen liegen im Gehirn-Prozess. Der Bot hält nur Welt- und Regelwissen (Karte, Navigationswissen, Orte, Rollen, Regeln).

## Historische Ausgangslage vor M1/M2 (03.12.2026)

- Es gibt keine gemeinsame Job-Abstraktion. `Farmer` (Farm und Holzfäller), `Collector`, `Cook`, `Breeder`, `AutoSleeper` und `InventoryActions` haben je eigene Token zum Abbrechen, eigenes Pausieren und eigenes Warten.
- Gegenseitiger Ausschluss läuft über Einzelfälle: Jeder Start schaltet die anderen Jobs ab (`activate` in `bot.ts`). Chat-Befehle pausieren pauschal 60 s (`PAUSE_MS`, im Züchter eigene Konstante). Dazu kommen `busy()` und `suspendForSleep`.
- Jobs liefern keine strukturierten Ergebnisse, nur Freitext über `onReport`.
- Wahrnehmung gibt es nur als Snapshot (SSE, GET). Es gibt keine typisierten Ereignisse. Entities stehen nicht im Snapshot.
- Überleben: Lebenspunkte, Tageszeit und Wetter sind bekannt. Hunger, Schaden und Gefahrenerkennung fehlen. Nach dem Tod hält der Bot an (`halt('dead')`).
- Die lesende Welt-API (`/api/world/pois|resources|reach`, siehe `MAP_IDEE.md`) ist bereits für ein späteres LLM gedacht.

## Schichtenmodell

```
Gehirn-Prozess (brain/)      LLM, Gedächtnis, Ziele, Kostenbudget
        │  MCP (Adapter) ── HTTP: /api/actions, /api/events, /api/world/*
Bot-Prozess
  Aktionskatalog             Schema, Mindestrolle, Handler
  Regelprüfung               Rollen, Limits, Verbote → reason 'forbidden'
  Job-Scheduler              Prioritäten, Verdrängen, Fortsetzen, JobResult
  Utility-Reflexe            essen, fliehen, Respawn (ab M6)
  Jobs                       Farm, Holz, Sammeln, Kochen, Zucht, Schlaf, Kisten
  Navigation / Welt / Protokoll
  Ereignisbus                → Ringpuffer → /api/events?since=N
```

### Job-Scheduler

Aktuell implementiert `ModeJob` die gemeinsame Schnittstelle für die sechs Berufsmodi; Ergebnisse kommen über `onEnded(result)` zum Scheduler und als `job_ended` auf den Bus. Endliche Aufträge werden über `beginCommand`/`finishCommand` mit Token verwaltet. Es gibt keine allgemeine `start → Promise<JobResult>`-Schnittstelle. Priorität im Code: `command > sleep > routine`; Reflex- und Zielstufe sind noch unbelegt. Aufträge pausieren Berufe während ihrer Laufzeit und für `HOLD_MS = 30000` nach Ende. Eine UI-Navigation beendet den Beruf.

Der ursprüngliche Entwurf sah Folgendes vor (Abweichungen siehe oben):

- Gemeinsame Schnittstelle `Job`: `start(params) → Promise<JobResult>`, `cancel(reason)`, optional `suspend()`/`resume()`, `status()`.
- Genau ein „Körper-Job“ läuft. Feste Prioritäten: **Reflex** (Gefahr, Essen, Respawn) > **direkter Spielerbefehl** > **Gehirn-Ziel** > **Routine** (Farm-Dauerbetrieb, Schlafautomatik).
- Höhere Priorität verdrängt. Kann der verdrängte Job pausieren, setzt er danach fort. Sonst endet er mit `preempted`.
- Die bestehenden Klassen bekommen eine dünne Hülle und werden nicht neu geschrieben.
- Chat-Befehle verdrängen die Routine, die danach von selbst fortsetzt (ersetzt das 60-s-Fenster). UI-Navigation schaltet Routinen weiterhin ab, **Stop** beendet wie heute alles.

### Ergebnis

Die tatsächlichen Typen `JobResult`, `JobStatus` und `JobReason` stehen in `src/jobs.ts`. Das folgende Schema zeigt das Zielbild; Beispielcodes wie `no_seed`, `chest_full` und `forbidden` gehören noch nicht zur aktuellen `JobReason`-Union.

```ts
type JobResult = {
  status: 'done' | 'failed' | 'cancelled' | 'preempted';
  reason?: string;   // Maschinencode, z. B. 'no_seed', 'chest_full', 'unreachable', 'forbidden'
  message: string;   // Deutsch, für Chat und UI
  data?: object;     // z. B. { harvested: 12, deposited: 8 }
};
```

Chat-Texte werden aus dem Ergebnis abgeleitet, nicht in den Jobs gebaut.

### Ereignisse

- Implementiert ist der typisierte `EventBus` in `src/events.ts`; die vollständigen Typen stehen in der M2-Tabelle unten. `damage`, `respawned` und `hostile_near` sind weiterhin geplant.
- Ringpuffer (ca. 500 Ereignisse, nur im Speicher) mit fortlaufender Nummer, `GET /api/events?since=N`. Polling mit Cursor funktioniert auch für LLM-Clients ohne Push.
- `ChatCommands` abonniert den Bus; die früheren Properties `onNavigationEnd` und `onChat` sind entfernt. Der SSE-Snapshot liegt unter `/api/stream`, der Ereigniscursor unter `/api/events`.

### Aktionskatalog

- Jede Fähigkeit steht einmal im Katalog: Name, Beschreibung, Parameter als handgeschriebenes JSON-Schema (keine neue Abhängigkeit), Mindestrolle, Handler, der einen Job startet.
- `chat-commands.ts` wird zum Parser auf Katalog-Aufrufe. Die Web-Endpunkte rufen denselben Katalog auf. `GET /api/actions` liefert die Schemas, der MCP-Adapter erzeugt daraus seine Tools.

### Utility-Schicht

Zielbild: Considerations mit Antwortkurven, Gewichte in einer Konfiguration. Das LLM darf später nur freigegebene Gewichte innerhalb fester Bereiche verstellen. Für die ersten Reflexe (M6) reicht eine einfache Bewertung. Die Details werden in M6 entschieden.

## Meilensteine

| # | Inhalt | Abnahme |
|---|---|---|
| **M1** | **Job-Scheduler + `JobResult`** (umgesetzt 03.12.2026). Hülle um die bestehenden Jobs, Prioritätsstufen, Verdrängen und Fortsetzen. Ersetzt `activate`, `PAUSE_MS`, `busy()`, `suspendForSleep`. | Bestehende Tests grün; neue Tests für Verdrängen und Fortsetzen; die Farm setzt nach `come` von selbst fort |
| **M2** | **Ereignisbus + `/api/events?since=`** (umgesetzt 04.12.2026, Tests grün, live geprüft; siehe Detailplan) | Tests für Ringpuffer und Cursor; `job_ended` mit `reason` |
| **M3** | **Aktionskatalog.** Chat und Web laufen über den Katalog, `GET /api/actions` liefert die Schemas. | Chat-Befehle verhalten sich wie bisher; Katalogtest |
| **M4** | **Rollen und Regeln** in `data/rules.json`, geprüft beim Aufruf über den Katalog | Gast wird bei `give` abgelehnt (`forbidden`); Test |
| **M5** | **Überlebenswahrnehmung:** Sättigung, Schadensereignisse, feindliche Mobs in der Nähe, automatischer Respawn weiterhin geplant; Hunger und weitere Vitalwerte sind bereits im Snapshot und als `vitals_changed` vorhanden | Tests mit Fixtures; Smoke-Test |
| **M6** | **Erste Utility-Reflexe:** essen bei Hunger, vor Feinden fliehen | Smoke-Test |
| **M7** | **MCP-Adapter** unter `brain/`: Tools aus `/api/actions`, `events_since`, Welt-API | Claude Code steuert den Bot über MCP |
| **M8** | **Gehirn v1, Gesprächspartner:** freier Chat → Katalog-Aufrufe | Live-Test |
| **M9** | **Gehirn v2, Bewohner:** eigene Ziele, Gewichte für die Utility-Schicht, Gedächtnis, Zonenregeln | offen |

M1–M6 nützen auch ohne LLM. M1 kommt zuerst, weil `job_ended` (M2) und die Katalog-Handler (M3) auf dem Scheduler aufbauen.

## M1 – Detailplan

Historischer Entwurf vom 03.12.2026, am selben Tag umgesetzt (Zusammenfassung: [M1-Sitzung](sessions/2026-12-03-m1-job-scheduler.md)). Die damalige Abnahme dokumentiert grüne Tests und die Fortsetzung der Farm 30 s nach `come`.

Aktuelle Abweichungen vom Entwurf unten:

- Modi implementieren `ModeJob` und melden das Ende über `onEnded(result)`. Seit M2 reichen die Scheduler-Hooks `started`/`ended` es als Ereignis weiter; `jobs.onEnded` gibt es nicht mehr.
- Der Snapshot ist `jobs: {active, command, suspended, holdUntil}`.
- `AutoSleeper` bleibt eine eigene, mit dem Scheduler verdrahtete Klasse. Sichere Punkte werden über `jobs.settling()` geprüft (höchstens 5 s); Inventaranfragen werden vor dem Schließen abgewickelt.
- Eine zweite Inventaraktion wird abgelehnt, statt die erste zu ersetzen. `find` sucht nur und startet keine Navigation. Navigationsgrenzen heißen `origin.restrict`, nicht `restrictTo`.
- Nach Verbindungsverlust bleiben Farmer, Holzfäller, Collector und Koch aktiv; Züchter und Schäfer schalten sich aus.
- Seit 13.12.2026 ergänzt `shepherd` (Schäfer) die Berufsmodi: eigener `ModeJob`, tokenbasierter Abbruch und strukturierter Abschluss, bei fehlender Schere mit `reason: 'no_shears'`. Beginn, Ende und bestätigte Scherfortschritte nutzen die bestehenden Jobereignisse.
- Die Host-Callbacks `activate` bestehen als dünne Aufrufe von `jobs.activate(id)` fort; die frühere fünffache Abstimmung ist zentralisiert.

Die folgenden Unterabschnitte bewahren den ursprünglichen M1-Plan und sind keine Beschreibung der aktuellen Schnittstellen.

### Historische Ausgangslage im Code

- Die fünf Modi `farm`, `lumberjack` (beide `Farmer`), `collector`, `cook` und `breeder` haben fast dieselbe Schnittstelle: `start`, `off`, `pause`, `suspendForSleep`, `acceptsNavigation`, `navigationEnded`, `status`, `step`, `disconnected`.
- Die Abstimmung steht fünffach kopiert in `bot.ts`:
  - `activate`-Lambdas schalten die anderen Modi ab.
  - if-Ketten prüfen die Origin-Felder `farm`/`lumberjack`/`collect`/`cook`/`breed`/`chest` beim Annehmen, Beenden, Schlaf-Resume, bei `exactY` und beim Verwerfen.
  - Stopp, die Schlaf-Pause (`suspendedRun`) und die `busy`-Gates (`inventoryBusy`, `chestBusy`, `dropWindow`).
- Chat `go`/`come`/`give`/`put`/`get` pausieren alle Modi für `PAUSE_MS` (60 s). Der Züchter hat dafür eine eigene Konstante.

### Ursprünglich geplantes Modul `src/jobs.ts`

- `Job`-Schnittstelle: `start` liefert `Promise<JobResult>`, dazu `cancel(reason)`, `suspend(reason)`/`resume(reason)`, `interruptible()`, `status()`, `step(send)`, `disconnected()`.
- `JobResult` wie oben. Die `reason`-Codes stehen zentral als String-Union, z. B. `replaced`, `stopped`, `ui_navigation`, `disconnected`, `preempted`, `unreachable`, `no_seed`, `chest_full`.
- `JobScheduler`, vom `BotController` besessen und im Tick gestuft. Stufen von oben nach unten: `reflex` (in M1 leer) > `command` (Aufträge) > `goal` (in M1 leer) > Schlaf > `routine` (Modi).

### Regeln

- **Ein Modus.** Höchstens ein Modus ist angemeldet. Ein neuer Modus beendet den alten mit `cancelled`/`replaced`.
- **Ein Auftrag.** Ein neuer Auftrag ersetzt einen laufenden mit `cancelled`/`replaced`. Dessen Auftraggeber bekommt das im Chat mitgeteilt. Es gibt keine Schlange.
- **Verdrängen an sicheren Punkten.** Der Scheduler verdrängt, sobald der laufende Job `interruptible()` meldet, spätestens nach 5 s hart. Hart heißt: Ein laufender Stack-Request wird abgewartet, dann folgt `container_close`. Das ersetzt `breeder.busy` und `sleep.busy`.
- **Haltezeit.** Nach dem Ende eines Auftrags warten Routine **und** Schlaf 30 s (eine Konstante). Jeder neue Auftrag startet die Haltezeit neu. Danach hat der Schlaf Vorrang vor der Routine. Das ersetzt `PAUSE_MS` und die 60-s-Konstante im Züchter.
- **Wecken.** Ein Spielerbefehl verdrängt den Schlaf: Der Bot steht auf oder bricht die Bettsuche ab. Nach der Haltezeit versucht die Automatik es erneut. Neue Ziele warten also nicht mehr, bis der Bot aufwacht.
- **UI-Navigation** schaltet den Modus ab (`ui_navigation`), wie heute.
- **Stopp** beendet Auftrag und Modus (`stopped`), löscht die Haltezeit und sperrt die Schlafautomatik, wie heute.
- **Verbindungsverlust.** Aufträge enden mit `failed`/`disconnected`. Der Modus bleibt angemeldet und macht nach dem nächsten Spawn weiter.

### Umbau

- **Modi.** Die fünf Klassen setzen `Job` direkt um, ohne Adapter. `pause()` und `suspendForSleep()` werden zu `suspend(reason)`/`resume(reason)`. Die `activate`-Callbacks entfallen. Texte wie „Pausiert (Chat-Befehl)“ oder „Pausiert (Schlafen)“ kommen aus dem Scheduler-Zustand.
- **Navigation.** `origin.job: { id, token }` ersetzt die Felder `farm`/`lumberjack`/`collect`/`cook`/`breed`/`chest`/`give`. Der Scheduler entscheidet anhand von `id`, ob eine Navigation angenommen wird, und leitet ihr Ende an den Job weiter. `exactY` und `restrictTo` kommen als Angaben im Navigationsbefehl mit. Die if-Ketten in `bot.ts` entfallen.
- **Aufträge.** `go`, `come`, `find`-Laufen, `give` (mit `dropItems`), `put`/`get` (`InventoryActions`) und die UI-Navigation werden Jobs der Stufe `command`. `onNavigationEnd` bleibt für die Ankündigung im Chat erhalten, gespeist aus dem `JobResult`.
- **Schlaf.** `AutoSleeper` wird ein Job zwischen `command` und `routine`. Sein `pause`/`resume`-Host und `suspendedRun` entfallen: Verdrängte Modi planen ihren aktuellen Schritt beim Fortsetzen neu.
- **Meldungen.** Endmeldungen (aus, fertig, gescheitert) laufen über `JobResult`, `chat-commands` baut daraus den Text. Zwischenstände (Rundenzusammenfassungen) bleiben `onReport` und werden in M2 zu Ereignissen.
- **Snapshot.** Neues Feld `jobs: { active, suspended[], holdUntil }`. UI und Web-Endpunkte (`/api/farm`, `/api/collector` …) bleiben unverändert. Strukturierte Antworten kommen mit dem Katalog in M3.

### Tests und Ablauf

1. Zuerst `src/jobs.ts` mit `test/jobs.test.cjs` gegen Fake-Jobs: Verdrängen, Fortsetzen, Haltezeit, sichere Punkte mit 5-s-Grenze, Ersetzen, Stopp, UI-Navigation, Verbindungsverlust.
2. Danach die Verdrahtung in einem Durchgang: Origin vereinheitlichen, Modi, Aufträge, Schlaf, Snapshot.
3. Die Pause-Tests in `chat-commands`, `collector`, `breeding`, `cooking` und `farming` werden auf die Haltezeit umgeschrieben, der Test „Navigation wartet im Schlaf“ (`bot-sleep.test.cjs`) auf das Wecken. Gelöscht wird nichts.
4. Der User führt `pnpm test` einmal am Ende aus. Ein Smoke-Test ist nicht nötig, weil sich kein Protokoll ändert. Live wird nur geprüft, dass die Farm nach `come` nach 30 s zurückkehrt.
5. Doku: Absatz „Jobs (`jobs.ts`)“ in `CLAUDE.md` (ersetzt die `activate`/`pause`/`suspendForSleep`-Beschreibungen), M1-Status hier, Zusammenfassung unter `docs/sessions/`.

### Abnahme

- Alle Tests grün, einschließlich der neuen `jobs.test.cjs`.
- In `bot.ts` gibt es keine `activate`-Lambdas, keine Origin-if-Ketten und kein `PAUSE_MS` mehr.
- Die Farm setzt 30 s nach `come` von selbst fort.

## M2 – Detailplan

Umgesetzt am 04.12.2026 auf Grundlage der dritten Befragung. Die folgenden Bus- und API-Angaben entsprechen dem aktuellen Code; der Abschnitt „Umbau“ beschreibt die damalige Migration.

### Bus und API

- Das neue Modul `src/events.ts` enthält den `EventBus`. Er gehört dem `BotController` (`bot.events`) und nimmt die Zeit aus dessen injiziertem `now()`.
- Der Bus bietet `emit`, `subscribe(fn) → unsubscribe` und einen Ring mit 500 Einträgen, der nur im Speicher liegt. Dazu kommen `read(since, limit)` und `wait(since, ms)` für den Long-Poll. `seq` zählt über Verbindungsabbrüche hinweg weiter und beginnt nur bei einem Prozessneustart von vorn. Jeder Prozessstart bekommt eine zufällige `bootId`.
- Ein Ereignis ist flach aufgebaut: `{ seq, time, type, …Felder }`. In TypeScript ist es eine diskriminierte Union (`BotEvent`).
- `GET /api/events?since=N&limit=&wait=&bootId=` antwortet mit `{ events, next, dropped, bootId, reset? }`:
  - Ohne `since` kommt der aktuelle Cursor mit `events: []`, `dropped: 0` und `bootId`.
  - `dropped` zählt die Ereignisse, die zwischen `since` und dem ältesten noch gehaltenen fehlen.
  - Eine fremde `bootId` liefert alles ab dem Anfang und `reset: true`.
  - `limit` ist standardmäßig 100, höchstens 500.
  - `wait` (Sekunden, höchstens 25) hält die Antwort offen, bis ein Ereignis kommt. Es warten höchstens 10 Clients gleichzeitig, sonst kommt 429.
- Der bisherige SSE-Snapshot zieht von `/api/events` nach `/api/stream` um, das UI zieht mit. Es gibt kein UI-Panel und kein Token: Wie `/api/chat` ist der Endpunkt nur für ein vertrauenswürdiges Netz gedacht.

### Ereignisse

| Typ | Felder | Quelle |
|---|---|---|
| `job_started` | `job`, `player`, `label?` | Modusstart (`player: null`), Auftragsbeginn |
| `job_ended` | `job`, `player`, `label?`, `status`, `reason?`, `message`, `data?` | `JobResult` jedes Modus und Auftrags |
| `job_report` | `job`, `text` | Zwischenstände der Modi (früher `onReport`) |
| `chat` | `kind` (`chat`/`whisper`/`bot`), `name`, `text` | Chat-Log, §-Codes entfernt |
| `spawned` | `dimension`, `position`, `roster` | Spawn; die Roster-Einträge vor dem Spawn erzeugen kein `player_joined` |
| `disconnected` | `reason` | Ende einer gespawnten Verbindung |
| `server_key_approval` | `challenge` | notwendige Entscheidung über einen Betreiber-Pin |
| `server_key_decided` | `id`, `accepted` | Abschluss der Pin-Entscheidung |
| `health_changed` | `health`, `previous` | jede Änderung des gerundeten Werts |
| `vitals_changed` | `vitals` | Statuswerte einschließlich Maxima, Rüstung, Level und Inventarslots; erster Zustand und Änderungen, pro Herzschlag zusammengefasst, einschließlich Reset auf `null` |
| `died` | – | einmal pro Tod (`halt('dead')`); `respawned` kommt mit M5 |
| `player_joined` / `player_left` | `name` | `player_list` |
| `player_seen` / `player_lost` | `name` | Entity-Reichweite (`add_player` bzw. `remove_entity`/Verlassen) |
| `player_near` / `player_far` | `name`, `distance` | näher als 8 bzw. weiter als 12 Blöcke, im Tick geprüft |
| `time_phase` | `phase` (`day`/`night`) | Wechsel; Nacht ist das Schlaffenster 12542–23460 |
| `weather_changed` | `rain`, `thunder` | Wechsel |
| `item_picked` | `name`, `count` | eigene Aufsammel-Aktionen |

- `player` ist bei Modi `null` und bei Aufträgen aus dem Web-UI `'Web-UI'`.
- `label` nennt das Ziel eines Auftrags (Navigation: Ortsname, Inventar: Item).
- Navigationen innerhalb von Modi erzeugen kein Ereignis.
- Den Erstzustand nach dem Spawn (Tageszeit, Wetter, Nähe) meldet der Bus nicht.

### Umbau

- `bot.onChat`, `bot.onNavigationEnd` und `jobs.onEnded` entfallen. Die Modi behalten `onReport`/`onEnded` als interne Ausgänge, die nur der Bot bzw. der Scheduler verdrahtet.
- Der Scheduler meldet Beginn und Ende über seine Hooks `started`/`ended`.
- `ChatCommands` abonniert den Bus:
  - `chat` startet die Befehlsauswertung.
  - `job_report` und die Endmeldungen der Modi gehen in den Chat.
  - Bei `job_ended` einer Chat-Navigation wird die Ankunfts- bzw. Abbruchzeile aus dem Ergebnis und dem `label` gebaut.
- Das Navigationsende einer `give`-Übergabe geht an `InventoryActions`, das den Rückruf aus `beginGive` aufruft.
- `onTrail`, `onSurfaceTile` und `onNavTile` bleiben Properties.

### Abnahme

- Alle Tests sind grün, einschließlich der neuen `test/events.test.cjs`.
- `job_ended` trägt einen `reason`.
- `curl /api/events?since=0&wait=25` zeigt während `come` die Ereignisse `job_started` und `job_ended`.

## Chat-Ablauf mit Gehirn (M8)

1. Der Bot wird wie heute über seinen Namen angesprochen.
2. Der deterministische Parser versucht die Zeile. Ein bekannter Befehl wird sofort ausgeführt, ohne LLM.
3. Nur was der Parser nicht versteht, geht ans Gehirn.
4. Ohne verbundenes Gehirn kommt wie bisher der Hilfetext.

## Rollen und Grenzen (geplant ab M4)

- Rollen **owner**, **friend**, **guest** pro Server und Welt in `data/rules.json` (geschlüsselt wie `data/places/`), zunächst nur als Datei. Jede Katalog-Aktion verlangt eine Mindestrolle. Gäste dürfen z. B. `hallo`, `come`, `inventory`, aber nicht `give`, `get`, `farming off`.
- Das Gehirn handelt im Auftrag des Spielers, der es angesprochen hat, und erbt dessen Rolle. Eigene Ziele des Gehirns laufen unter der Rolle **self** mit festen Grenzen.
- **Der Bot begrenzt Aktionen** (in `rules.json`): Aufrufe pro Minute je Auftraggeber, Chat-Zeilen pro Minute, Mengenlimits (z. B. höchstens 64 Items pro `give` an Gäste).
- **Das Gehirn begrenzt Kosten** (in seiner Konfiguration): LLM-Aufrufe pro Minute bzw. Spieler, Token-Tagesbudget.

## Regelwerk (Zielbild ab M4)

Diese Regeln sind noch keine allgemeine technische Zugriffskontrolle. Die aktuelle Oberfläche ist unauthentifiziert; bei eingeschalteten Chatbefehlen können alle Spieler die vorhandenen Befehle auslösen. Jobinterne Schutzprüfungen, etwa im Züchter, gelten bereits.

1. **Gewalt:** Nie Spieler, zahme Tiere oder Dorfbewohner angreifen. Angriffe nur auf Nutztiere im Zuchtjob und, ab M6, zur Selbstverteidigung gegen feindliche Mobs.
2. **Eigentum:** Kisten nur auf Befehl eines Spielers mit passender Rolle oder im eigenen Job (z. B. Farm-Überschuss) öffnen. Kein freies Durchsuchen für Gäste.
3. **Gebiete:** Abbauen und Setzen nur innerhalb von Job-Ankern. Eine freie Bau- oder Abbauaktion gibt es erst, wenn es Zonenregeln gibt.
4. **Chat:** Nur sprechen, wenn angesprochen oder wenn ein selbst ausgeführter Job endet. Zeilenlimit, kein Spam. Keine erfundenen Weltfakten, Antworten nur aus Katalog- und API-Daten.
5. **Rollen:** Kein Spieler kann seine Rolle per Chat ändern. Rollen ändern sich nur über Datei oder UI.
6. **Vorrang:** Der Bot setzt die Regeln durch. Kein Prompt und keine Chatzeile hebt sie auf. Abgelehnte Aktionen liefern `reason: 'forbidden'`.
7. **Daten:** Spieler-Chats gehen nur an das LLM, wenn das Gehirn aktiv ist, und das ist dokumentiert. Gespeichert wird im Gehirn, nicht im Bot.

## Entwicklungsregeln

Verbindlich ab M1, auch in `AGENTS.md` festgehalten:

- Jede neue Fähigkeit steht im Aktionskatalog (ab M3).
- Jede Fähigkeit läuft als Job im Scheduler und liefert ein `JobResult` mit `reason`-Code.
- Jede Fähigkeit meldet ihre relevanten Zustandswechsel als Ereignis (ab M2).
- Keine Fähigkeit umgeht die Regelprüfung (ab M4).
- Bis die jeweilige Grundlage steht, werden neue Fähigkeiten so gebaut, dass sie sich ohne Umbau einhängen lassen (Promise mit strukturiertem Ergebnis, Abbrechen per Token).

## Offene Fragen

- Form der Utility-Bewertung (M6): einfache Schwellen oder Considerations mit Antwortkurven.
- Rollen im UI bearbeiten (nach M4).
- Zonenregeln: Datenmodell und UI (mit der ersten freien Bau-/Abbauaktion, frühestens M9).
- Wahl des ersten LLM-Anbieters und des Kostenbudgets (M8).
- Ob Schadensursachen aus `entity_event` zuverlässig ableitbar sind (Smoke-Test in M5).
- Ein Ereignis `item_lost { name, count, by: 'player'|'despawn' }` für Items, die der Collector gerade ansteuert und die ein anderer aufnimmt oder die verschwinden. In M2 bewusst weggelassen; frühestens in M8, wenn das Gehirn erklären soll, warum ein Sammeljob nichts bringt.

- Seit 14.12.2026 ergänzt `angler` (Angler) die Berufsmodi: `ModeJob` mit stationärem Angeln und automatischen Lagerwegen, tokenbasierter Abbruch, strukturierter Abschluss (`no_rod`, `no_water`, `cast_failed`, `reel_failed`, `navigation_failed`, `storage_error`) und typisierte `fishing_state`-Ereignisse. Chat und Web verwenden dieselbe Jobinstanz. Die spätere Registrierung im Aktionskatalog und die Regelprüfung bleiben M3/M4.
