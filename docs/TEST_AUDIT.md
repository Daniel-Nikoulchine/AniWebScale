# Testprüfung vom 20. Oktober 2026

Die Suite enthält sinnvolle Verhaltens-, Protokoll- und Pixelprüfungen. Die Prüfung
hat aber auch Scheintests, unvollständige Erfolgsprüfungen und einen echten
Vollbildfehler gefunden. Die unten aufgeführten Stellen wurden korrigiert.

## Umfang

Alle 103 bestehenden Vitest-Dateien wurden anhand ihrer Testkörper und Assertions geprüft.
Auffällige Fälle wurden mit dem aufgerufenen Anwendungscode abgeglichen. Zusätzlich
wurden die Chromium-Spezifikation, Firefox-Prüfskripte, Native-Tests, Python-Tests,
Shader-Golden-Prüfung und Benchmarks auf ihre Prüfziele und Fehlerausgänge geprüft.
Das ist keine vollständige Mutationsanalyse aller einzelnen Tests.

Negativtests bleiben sinnvoll, wenn sie eine konkrete unerlaubte Aktion verhindern
und die Suite auch den erlaubten Fall abdeckt. Aufrufzahlen sind bei Ressourcen,
Warteschlangen und konkurrierenden Initialisierungen relevant. Reine Aufrufzahlen
belegen dagegen keinen erfolgreichen Sitzungsstart und keine korrekte Rendererwahl.
Abgleiche zwischen C++ und TypeScript sowie zwischen generierten Dateien bleiben
erhalten, weil sie getrennte Verbraucher desselben Vertrags vergleichen.

## Korrigierte Befunde

| Stelle | Befund | Änderung |
|---|---|---|
| `aniworld-webgpu.test.ts` | Verglich nur die Geometrie der selbst erzeugten Attrappe mit dem selbst gesetzten Fenster. | Ruft die echte Vollbilderkennung auf und prüft große sowie kleine Videos. |
| `pixels-wasm.test.ts` | Vier Tests kehrten bei fehlender WASM-Datei ohne Assertion zurück und galten als bestanden. | Fehlendes Artefakt meldet vier übersprungene Tests. Der Speicherwachstumstest vergleicht vollständige Pixelpuffer. |
| `renderer-idle-wait.test.ts` | Die Warte- und Timeout-Tests akzeptierten auch sofortige Auflösung. | Prüft mit kontrollierter Zeit, dass das Promise zunächst offen bleibt und erst nach Freigabe beziehungsweise Frist aufgelöst wird. |
| `realesrgan-runner-broker.test.ts` | Mehrere Fallback-Tests akzeptierten jedes beliebige Objekt. Die Runner-Attrappe erfüllte den Ergebnisvertrag nicht. | Prüft die ausgewählte Instanz, Wiederanlauf und ein gültiges RGBA-Ergebnis. Alle Client-Fabriken sind im Test kontrolliert. |
| `native-session.test.ts` | Der angebliche erfolgreiche Start endete tatsächlich mit `unavailable`. Geprüft wurden nur Verbindungsaufrufe. | Die Attrappe antwortet mit der angefragten Sitzungs-ID. Geprüft werden `started`, aktive gespeicherte Sitzung und Host-Startnachricht. Die separat getestete Fähigkeitsprüfung ist hier isoliert. |
| `native-bridge.test.ts` | Der Handshake-Test belegte keine Durchsetzung ausgehandelter Fähigkeiten. | Prüft nach dem echten Nachrichten-Handshake erlaubte Konfiguration sowie Ablehnung von Modus, Qualität und Frame Generation. Trennen verwirft die Fähigkeiten. |
| `runtime-messages.test.ts` | Mehrere Rundläufe verwendeten das Builder-Ergebnis gleichzeitig als Erwartung und konnten gültige, aber falsche Nutzdaten übersehen. | Zusätzliche unabhängige Erwartungen prüfen Nachrichtentypen und konkrete Nutzdaten. |
| `fetch-sandbox-test.mjs` | Fehler und Timeout führten nicht zuverlässig zu einem fehlgeschlagenen Prozess; der Echo-Inhalt wurde nicht verglichen. | Vergleicht alle 1.228.800 Bytes und verlangt die erfolgreiche Abschlussmeldung. Fehler ergeben einen Exitcode ungleich null. |
| `native-client-sandbox-test.mjs` | Beendete die Prüfung schon beim ersten Fortschritt und las das nicht existierende `result.length`. | Wartet auf Erfolg oder Fehler und verlangt ein vollständiges 1920×1080-RGBA-Ergebnis. |
| `render-stats.test.ts` | Die Bindungsprüfung wiederholte nur die Zahl `3`. | Vergleicht die TypeScript-Bindung mit der tatsächlichen WGSL-Deklaration. |
| `realesrgan-error-codes.test.ts` | Zwei Tests wiederholten ausschließlich Konstantenlisten. | Prüfen jetzt die tatsächliche Reaktion des Runner-Guards auf permanente und vorübergehende Fehler. |
| `realesrgan-browser-setup.test.ts` | Ein Test verlangte lediglich ein definiertes Factory-Objekt. | Erzeugt eine Sitzung ohne Browser-Globals und prüft Modellpfad, Threadzahl und konkrete Formbindung. |
| `firefox-store-lint-gate.test.ts` | Ein redundanter Existenztest behauptete Ausführbarkeit, prüfte aber nur `stat`. Die CLI-Prüfung verlangte keine Erfolgsmeldung. | Existenztest entfernt; der echte CLI-Lauf muss `RESULT: PASS` melden und erfolgreich enden. |
| `realesrgan-stillframe.test.ts` | Mehrere benannte Byte-Offsets wurden überhaupt nicht geprüft. Eine Determinismusprüfung verwendete zweimal dasselbe Objekt. | Jeder parametrisierte Offset hat eine Assertion. Determinismus wird auch mit einer unabhängigen Pufferkopie geprüft. |
| `backend-selection.test.ts` | Eine vermeintliche Kombination aus Modi und Backends wiederholte dieselben Backend-Eingaben. | Prüft die Aktivierungsregel getrennt und ohne wirkungslose Backend-Wiederholungen. |
| `render-stats-tap.test.ts`, `video-population.test.ts` | Teilweise nur Listenlänge oder Nicht-Absturz geprüft. | Prüfen die konkret erhaltenen Daten beziehungsweise die erhaltene Zuordnung. |
| `realesrgan-e2e-knobs.test.ts`, `webpack-chunk-pins.test.ts` | Redundante Konstanten-/Importprüfungen ohne zusätzliches Verhalten. | Entfernt; Rundläufe und Abgleiche zwischen Verbrauchern bleiben erhalten. |
| `fullscreen-layout-manager-enter.test.ts` | Null-Eingabe prüfte nur Nicht-Absturz; der globale Layoutbesitzer blieb zwischen Tests erhalten. | Prüft anschließenden erfolgreichen Eintritt und setzt den Besitzer nach jedem Test zurück. Die neue Datei `fullscreen-layout-manager-document.test.ts` sichert HTML-/Body-Vollbild ab. |
| Firefox-Selbsttest | Fehlende WebGPU-Ausgabe wurde als bestandener Test gemeldet, obwohl nur die Sichtbarkeit des Originalvideos geprüft wurde. | Meldet die Ausgabe ausdrücklich als `SKIP` und prüft den Fallback separat. Der strenge Modus lehnt übersprungene Fähigkeiten ab. |
| `native/tests/protocol_fuzz_tests.cpp` | Der NUL-Byte-Fall wurde als C-String in einen leeren String umgewandelt und wiederholte nur die Leer-Eingabe. | Die Fixture enthält jetzt ausdrücklich ein NUL-Byte. Der vollständige Windows-Fuzzer wurde hier nicht ausgeführt. |
| Chromium-E2E und CI | Die strenge CI verlangte Grafikfähigkeit, startete Chrome aber ohne das von den Tests verlangte `E2E_HEADED=1`. Ein Zyklentest verwendete diese Voraussetzung nicht. | CI setzt beide Flags; der Zyklentest verwendet dieselbe Voraussetzung. Produktionszweige laufen zusätzlich mit `npm run test:prod` in CI. |
| `fullscreen-layout-manager.ts` | Der unveränderte Browser-Test fand, dass HTML-Vollbild die gesamte Seite statt des kompakten Players als Layoutwurzel verwendete. | HTML und Body verwenden wieder die Playerauswahl. Ein eigener Player-Vollbildcontainer bleibt erhalten, damit benachbarte Bedienelemente sichtbar bleiben. |

## Aussagegrenzen

Die Renderer- und Enhancer-Tests verwenden häufig `Object.create(...prototype)`
und ersetzen interne Methoden. Sie prüfen Ablauf und Zustandswechsel, beweisen
aber keine Shaderausführung oder echte Browser-Ereignisreihenfolge. Dafür bleiben
Browser-E2E und Pixel-/Shader-Golden-Prüfungen erforderlich.

`webpack-chunk-pins.test.ts`, `native-workflow-runner.test.ts` und Teile der
Generatorprüfungen hängen an Quelltextmustern. Sie schützen konkrete Paket- und
Werkzeugverträge, können aber bei einer gleichwertigen Umformatierung anschlagen.
Ein erfolgreicher Paketbau und die Browserläufe liefern die zusätzliche Prüfung
gegen die ausgelieferten Dateien.

Die Geometrie-Fuzztests verwenden feste Seeds. Pixeltests vergleichen teilweise
unabhängige skalare Referenzen und teilweise zwei Produktionspfade miteinander.
Solche Paritätsprüfungen erkennen Unterschiede zwischen Pfaden, aber keinen Fehler,
der in beiden Pfaden identisch vorkommt. Konkrete Byte-Fixtures und die externe
Anime4K-Referenz bleiben deshalb wichtig.

Windows-D3D11-, Named-Pipe-, DRM- und vollständige Shader-Golden-Prüfungen wurden
in dieser Linux-Sitzung nicht ausgeführt. Benchmarks messen Geschwindigkeit und
ersetzen keine Korrektheitsprüfung. Der vollständige Firefox-Erweiterungstest ist
vom separat ausgeführten Firefox-Fetch-/Native-Client-Test zu unterscheiden.

## Verifikation

| Prüfung | Ergebnis |
|---|---|
| `npm test` | 840 Tests in 104 Dateien bestanden. |
| `npm run test:prod` | 840 Tests in 104 Dateien bestanden. |
| Chromium-E2E mit `E2E_HEADED=1` und `ANIME4K_REQUIRE_E2E_CAPABILITIES=1` | Alle 26 Tests bestanden, einschließlich Grafikpräsentation, Vollbild und 20 Start-/Stopp-Zyklen. Unter Linux mit Xvfb ausgeführt. |
| Firefox-Erweiterungs-Selbsttest unter Xvfb | Bestanden mit einer ausdrücklich übersprungenen WebGPU-Ausgabe. Auf diesem Firefox-Runner fehlt ein Adapter; die Sichtbarkeit des Originalvideos wird geprüft. |
| Firefox-Fetch und nativer Client | Reale Browserläufe mit vollständigem Echo beziehungsweise vollständigem RGBA-Ergebnis bestanden. Beschädigte Ergebnisse führten in beiden Skripten zu einem Exitcode ungleich null. |
| `python -m unittest discover -s native/tools/tests` | Alle 17 Tests bestanden. |
| Linux-HTTP-CTest | Ein Test bestanden. |
| `npm run lint`, `tsc --noEmit` | Bestanden. |
| Produktionsbuilds und Bundlegrenzen | Chrome und Firefox gebaut; beide Größenbudgets eingehalten. |
| Strenger Firefox-Modus ohne Adapter | Wie erwartet mit Fehler beendet, statt übersprungene Grafikausgabe als vollständige Abdeckung zu akzeptieren. |
| Gezielte Mutationstests | Datenverlust beim Titel, falsche native Rendererwahl, sofortiges Weiterlaufen, Shader-Bindungsdrift und abgeschaltete Vollbilderkennung lösten jeweils Assertion-Fehler aus. Alle Mutationen wurden zurückgenommen. |
| Fehlende WASM-Datei | Vier Tests ausdrücklich als übersprungen gemeldet. Das Artefakt wurde danach wiederhergestellt. |

Die beiden neuen DOM-Fälle scheiterten vor der Vollbildkorrektur und bestanden
danach. Der vorhandene Chromium-Test blieb inhaltlich unverändert und besteht
mit der Korrektur ebenfalls.
