# 03.12.2026 – M1: Job-Scheduler und `JobResult`

> Historischer Stand direkt nach M1. Seit M2 meldet der Scheduler Beginn und Ende über `started`/`ended` an den Ereignisbus; `jobs.onEnded` gibt es nicht mehr. Die Modi behalten `onEnded` als internen Ausgang. Aktuelle Typen: `src/jobs.ts`, `src/events.ts`; aktueller Überblick: [GEHIRN.md](../GEHIRN.md).

Umsetzung des Abschnitts „M1 – Detailplan“ aus `docs/GEHIRN.md`.

## Was sich geändert hat

- **Neu: `src/jobs.ts`.** Enthält `JobScheduler`, `jobResult`, die Schnittstelle `ModeJob`, Reason-Codes (`JobReason`) und die Konstanten `HOLD_MS` (30 s) und `SETTLE_MS` (5 s).
- **Ein Modus zur Zeit.** Der Scheduler schaltet beim Start eines Modus die anderen ab (`replaced`). Das ersetzt die `activate`-Lambdas mit ihren Einzelfällen.
- **Befehle.** Chat- und UI-Navigationen ohne `origin.job` sowie alle Inventaraktionen sind Befehle. Ein neuer Befehl ersetzt den laufenden. Jeder Befehl pausiert alle Modi (`suspend('command')`).
- **Haltezeit.** Nach dem Befehl laufen Modi und Schlaf erst nach 30 s weiter. Jeder neue Befehl startet die Haltezeit neu. Das ersetzt `PAUSE_MS` (60 s) und die eigene Konstante im Züchter.
- **Schlaf.** Ein Spielerbefehl weckt den Bot oder bricht die Bettsuche ab (`sleep.interrupt()`, nur einmal pro Schlaf). Die Navigation startet erst nach dem bestätigten Aufwachen. Nach einer Unterbrechung darf der Schlaf ohne die 60-s-Sperre wieder anfangen, sobald die Haltezeit abgelaufen ist.
- **Modi.** `pause()`/`suspendForSleep()` werden zu `suspend(reason)`/`resume(reason)` mit einer Menge von Gründen. `off(reason, code)` meldet das Ende als `JobResult` über `onEnded`.
- **Navigation.** `origin.job: {id, token}` ersetzt die Felder pro Job. `exactY` und `restrict` reisen im Origin mit.
- **Stopp und UI.**
  - Stopp beendet alles und sperrt den Schlaf.
  - Eine UI-Navigation schaltet den Modus ab (`ui_navigation`).
  - Ein Verbindungsabbruch lässt den Befehl scheitern; die Modi bleiben an.
- **Snapshot.** SSE und `/api/status` enthalten `jobs: {active, command, suspended, holdUntil}`. Die Web-Endpunkte bleiben unverändert.

## Abweichung vom Plan

`start` liefert kein `Promise<JobResult>`. Die Modi melden ihr Ende über den Callback `onEnded`, der Scheduler reicht es an `jobs.onEnded(id, result, player)` weiter. Mit M2 wird daraus ein Ereignis.

## Bewusst wie bisher

- Eine zweite Inventaraktion wird abgelehnt, nicht ersetzt.
- `put`/`get` während eines Chat-`go` stoppen die Navigation nicht.
- Der Züchter schaltet sich bei einem Verbindungsabbruch ab.

## Tests

- Neu: `test/jobs.test.cjs`.
- Pausentests auf die Haltezeit umgeschrieben (Farm, Collector, Koch, Züchter, Chat).
- Der Schlaftest prüft jetzt das Aufwachen statt des Wartens.
- `pnpm test` grün (421 Tests). Live geprüft: Die Farm läuft 30 s nach `come` weiter.
