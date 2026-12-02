## ✨ Höhepunkte

- **Forschungsfilme, die Sie in 3D ansehen können.** Ein abgeschlossener Konversationszweig lässt sich nun in ein vertontes 3D-Szenenvideo verwandeln, und eine neue Fähigkeit zum Erstellen bereitet die Ausstellungsinhalte auf, sodass die Ergebnisse einer Sitzung in der Szene platziert werden können. (#4790, #4802)
- **Forschungsfilme aus dem Browser.** Die lokale Web-App kann Sitzungsfilme erzeugen und exportieren, und ein gekoppelter Browser spielt sie in einem isolierten Viewer ab, der den Inhalt des Films von Ihrer laufenden Sitzung getrennt hält. (#4799, #4800, #4680)
- **Eine Werkbank für alles, was eine Sitzung erzeugt hat.** Ein neuer Tab im Sitzungs-Arbeitsbereich listet die Artefakte dieser Sitzung — Dateien, Abbildungen, Tabellen und Exporte — gruppiert nach der Interaktion, die sie erzeugt hat, mit Raster- oder Listenansicht und einer Aktion zum Herunterladen aller Ergebnisse. (#4801)
- **Schnellaufgaben, die Sie vor der Ausführung sehen können.** Die Forschungs-Schnellaufgaben bringen jetzt Prompt-Vorlagen mit: Zeigen Sie den vollständigen Prompt per Hover an, füllen Sie die Platzhalter aus und passen Sie den Wortlaut an, bevor er gesendet wird. (#4824)
- **Sehen Sie, was Ihre Notebooks tun — und stoppen Sie sie.** Lokale Notebook-Ressourcen sind nach Projekt und Sitzung gruppiert, bieten Steuerelemente zum Öffnen der Sitzung und zum Stoppen, und eine geschlossene Sitzung lässt sich mit einem Klick fortsetzen. (#4752, #4808)
- **Mehr Platz, um gleichzeitig zu arbeiten.** Der integrierte Agent benötigt für dieselbe Arbeit nun etwa halb so viel Speicher — zwei geöffnete Sitzungen sanken unter Windows von rund 212 MiB auf 112 MiB — und jeder weitere delegierte Lauf von etwa 600 MiB auf rund 72 MiB. (#4838)
- **Literaturübersichten, die Sie erkunden können.** Eine Übersicht wird nun von einer Mindmap neben dem Text begleitet: die Themen des Artikels, gruppiert in fünf Forschungskategorien, wobei jedes die belegende Fundstelle und ihren Ort im Aufsatz mitführt, und die gesamte Karte lässt sich als eigenständige SVG exportieren. (#4840)

## ⚠️ Umfang und Sicherheit

- **Das Exportieren eines Forschungsfilms aus dem Browser lädt beim ersten Mal eine Rendering-Komponente nach.** Das Erzeugen eines Films in der lokalen Web-App benötigt eine Headless-Browser-Komponente von rund 100 MB, die beim ersten Export aus dem Internet heruntergeladen und danach auf Ihrem Rechner zwischengespeichert wird. Der Download enthält nicht Ihre Sitzung, benötigt beim ersten Mal aber eine funktionierende Verbindung; planen Sie das ein, bevor Sie in einem eingeschränkten Netzwerk exportieren. (#4799)
- **Die Wiedergabe im gekoppelten Browser läuft in einem isolierten Dokument.** Ein in einem gekoppelten Browser geöffneter Film wird an eine Seite in einer Sandbox übergeben, die keine Netzwerkverbindungen öffnen, keine anderen Frames öffnen, keine Formulare absenden und sich nicht in eine andere Seite einbetten kann. Die Wiedergabe bleibt daher offline, und die Filmdaten werden in dieses Dokument übertragen, statt von einem Host eines Drittanbieters geladen zu werden. (#4800)
- **Das Stoppen von Notebook-Ressourcen beendet noch laufende Arbeit.** Die Stopp-Steuerung beendet die sichtbaren Ressourcen der ausgewählten Sitzung: Sie fordert die Ressourcen zunächst auf, sich selbst freizugeben, wiederholt den Versuch einmal, wenn das Ergebnis unvollständig ist, erzwingt anschließend das Schließen der verbleibenden ursprünglichen Prozessbäume und prüft, dass sie beendet sind. Elemente, die nicht gestoppt werden konnten, werden mit dem Grund gemeldet, statt stillschweigend zu verschwinden. (#4752)
- **In-App-Updates auf macOS bereiten vor der Installation eine geprüfte Kopie vor.** Das Update wird in einem installationsbezogenen Cache wiederhergestellt und geprüft, bevor es die installierte App ersetzt, sodass eine fehlgeschlagene Vorbereitung die installierte App unangetastet lässt. Während der Ausführung wird zusätzlicher freier Speicherplatz benötigt, und die vorbereitete Kopie bleibt zwischengespeichert, bis ein späteres Update sie ersetzt. (#4793)
- **CodeBuddy-Sitzungen laufen nun getrennt voneinander.** Damit eine Werkzeugfreigabe immer die Sitzung erreicht, die danach gefragt hat, erhält jede CodeBuddy-Sitzung eine eigene Laufzeitumgebung, statt eine gemeinsam zu nutzen. Der Preis ist der belegte Arbeitsspeicher: Zwei geöffnete CodeBuddy-Sitzungen belegen unter Windows rund 790 MiB im Speicher. (#4837)

## 🚀 Neue Funktionen

- Ein abgeschlossener Konversationszweig kann als **3D-Szenenvideo** dargestellt werden: Der Agent plant die Szenen, die Ausstellung wird zusammengestellt, und das Ergebnis ist vertont und abspielbar, mit Szenen-Navigationstasten, während ein Vorgang wiedergegeben wird. (#4790, #4765)
- Eine **neue Fähigkeit zum Erstellen** bereitet 3D-Ausstellungsinhalte auf, sodass die Abbildungen und Modelle, die eine Sitzung bereits erzeugt hat, in eine Szene platziert werden können. (#4802)
- 3D-Filme benötigen zuerst eine **filmtaugliche Szene**, sodass die App wartet, bis die Szene tatsächlich dargestellt werden kann, statt einen leeren Film zu erzeugen. (#4815)
- Die **lokale Web-App** kann nun Forschungsfilme erzeugen und exportieren, einschließlich eines eigenständigen Players, der auch allein geteilt werden kann. (#4799)
- Erzeugen und Abspielen von Forschungsfilmen stehen nun auf den **Weboberflächen** zur Verfügung, und ein gekoppelter Browser kann einen Film erzeugen und abspielen, ohne die Sitzungsansicht der Desktop-App zu übernehmen. (#4680, #4800)
- Der Sitzungs-Arbeitsbereich erhält einen **Artefakt-Tab**: alles, was eine Sitzung erzeugt hat, nach Interaktion gruppiert, als Raster oder Liste dargestellt, mit einer einzigen Aktion zum Herunterladen der gesamten Menge. (#4801)
- Die Forschungs-Schnellaufgaben verwenden jetzt **Prompt-Vorlagen** — Zeigen Sie den Prompt per Hover an, füllen Sie die Platzhalter aus und passen Sie den Wortlaut vor dem Senden an. (#4824)
- **Lokale Notebook-Ressourcen** sind in der Ansicht des lokalen Computers nach Projekt und Sitzung gruppiert, behalten ihre Kernel-Details und Sitzungssummen und bieten Steuerelemente zum Öffnen der Sitzung und zum Stoppen, wobei eine bestätigte Stopp-Aktion die sichtbaren Ressourcen einer Sitzung umfasst. (#4752)
- Eine **geschlossene Notebook-Sitzung** kann mit einem einzigen Klick fortgesetzt werden, und eine Speicherverweigerung wird nun an den ursprünglichen Notebook-Aufruf zurückgegeben, sodass Sie und der Agent dieselbe Ausführungshistorie lesen. (#4808, #4752)
- Mit einer verbundenen Lab-Organisation wird die **Punkte-Abrechnung** angezeigt — die Punkteskala, die Wallet der Organisation, das Punktekontingent der Mitglieder und der effektive Punktestand — zusammen mit dem Preisfaktor jedes Modells, und Modelle, die Ihr aktueller Agent nicht bedienen kann, bleiben mit Angabe des Grundes sichtbar. (#4750)
- Die **Magpie**-Modellfähigkeiten werden jetzt aus dem Katalog gelesen statt angenommen, sodass Kontextfenster, maximale Ausgabemenge, Reasoning-Aufwand und Unterstützung für Bildeingaben dem entsprechen, was das Modell tatsächlich bietet. (#4805)
- Der Bildmodell-Katalog enthält **MiniMax H3 Image Highspeed** in den regionalen Katalogen. (#4820)
- Die Literaturübersicht erhält neben ihrem Text eine **Mindmap**: artikelspezifische Themen werden in fünf Forschungskategorien gruppiert, die Auswahl eines Themas zeigt dessen Detail mit dem wörtlichen Zitat und der Fundstelle, und die Karte lässt sich zoomen und als eigenständige SVG exportieren, die die gesamte Übersicht enthält. Der Wechsel zwischen Text und Karte nutzt dieselbe Übersicht weiter und fragt das Modell nichts zusätzlich. (#4840)

## 🔧 Verbesserungen

- Lange Notebook-Ausführungsverläufe werden nach Bedarf geladen, und die Abhängigkeitsanalyse ist schneller, sodass eine ausgelastete Sitzung ohne Warten auf die Darstellung aller Ausführungen geöffnet wird. (#4749)
- Wiederholte Prompt-Präfixe werden auf den unterstützten Claude-Routen zwischengespeichert, was die Eingabekosten beim Fortsetzen einer langen Konversation senkt. (#4810, #4817)
- Der integrierte Agent benötigt für jede laufende Sitzung merklich weniger Speicher, sodass mehr Sitzungen gleichzeitig geöffnet bleiben können. (#4816)
- In-App-Updates auf macOS stellen die neue App wieder her und prüfen sie vor der Installation, sodass eine fehlgeschlagene Vorbereitung die installierte App unangetastet lässt. (#4793)
- Der Update-Ablauf wartet, bis die Vorbereitung des Kaltstarts unter Windows abgeschlossen ist, bevor er meldet, dass das Update bereit ist. (#4809)
- Sitzungen in einem ausgelasteten Projekt starten schneller und erholen sich von vorübergehenden Metadatenfehlern von selbst. (#4798)
- Der Planungs-Prompt pro Interaktion wiederholt keine Hinweise mehr, die der Agent bereits kennt, was jede geplante Ausführung verkürzt. (#4804)
- Delegierte Läufe, die dieselbe Einrichtung ergeben, **teilen sich nun eine Laufzeitumgebung**, sodass jeder weitere Lauf etwa 72 MiB statt rund 600 MiB kostet. Läufe mit einem anderen Spezialisten behalten ihre eigene Laufzeitumgebung, und eine gemeinsam genutzte wird nach einigen Leerlaufminuten wieder geschlossen. (#4838)

## 🐛 Fehlerbehebungen

- Die PDF-Übersetzung schreibt nun in Lesereihenfolge in das Dokument zurück, behält Tabellen, Abbildungen und Codeblöcke an ihrer Stelle, und ein fehlgeschlagener Durchlauf kann erneut versucht werden, ohne das Modell erneut aufzurufen. (#4836)
- Das Suchoverlay wird freigegeben, wenn sein Fenster geschlossen wird, und sitzt unter Windows nun unterhalb der Titelleiste mit ausgerichtetem Suchfeld. (#4835, #4806)
- In-App-Updates unter Windows übergeben die Dateisperren an das Installationsprogramm, sodass ein Update nicht mehr fehlschlägt, während die App eine Datei noch geöffnet hält. (#4741)
- Ein Provenienz-Symbol erklärt sich nun per Hover selbst, wenn die Ausführungsnachweise dahinter unvollständig sind. (#4803)
- Die Quellvorschau und die Windows-Regressionsabdeckung sind wiederhergestellt, nachdem der PDF-Reader neu organisiert wurde. (#4796)
- Zwei CodeBuddy-Sitzungen, die im selben Ordner geöffnet wurden, konnten hängen bleiben: Ein Werkzeugaufruf in der älteren Sitzung wartete auf eine Freigabe, die nie eintraf, und blockierte dadurch die nächste Sitzung. Jede CodeBuddy-Sitzung läuft nun eigenständig, sodass eine Freigabe immer die Sitzung erreicht, die danach gefragt hat, während die andere Sitzung weiterarbeitet. (#4837)
- Delegierte Läufe, die über eine lokale OpenCode-Installation eingerichtet wurden, konnten scheitern, bevor der Prompt das Modell erreichte, weil der delegierte Lauf nach einer Sitzungsaufzeichnung suchte, die er nie hatte. Delegierte Läufe lesen die Aufzeichnungen der übergeordneten Sitzung nicht mehr, sodass der Prompt zugestellt wird und der Lauf antwortet. (#4843)

## 🙏 Danksagungen

- Danke an alle, die Probleme mit Forschungsfilmen, Notebooks und der PDF-Übersetzung in [Discord](https://discord.gg/zxQAYjReRv), auf [X](https://x.com/aipoch_ai) und in den [Discussions](https://github.com/aipoch/open-science/discussions) gemeldet haben.
- Danke an [@BobbyLin7](https://github.com/BobbyLin7) für die sitzungsbezogene Artefakt-Werkbank ([#4801](https://github.com/aipoch/open-science/pull/4801)).
- Danke an [@roxi3906](https://github.com/roxi3906) für den virtualisierten Notebook-Ausführungsverlauf und die schnellere Abhängigkeitsanalyse ([#4749](https://github.com/aipoch/open-science/pull/4749)).
- Danke an [@cyj1116](https://github.com/cyj1116) für die Prompt-Vorlagen der Schnellaufgaben, den Provenienz-Hinweis per Hover und das Windows-Suchoverlay ([#4824](https://github.com/aipoch/open-science/pull/4824), [#4803](https://github.com/aipoch/open-science/pull/4803), [#4806](https://github.com/aipoch/open-science/pull/4806)).
- Danke an [@wen2zhou](https://github.com/wen2zhou) für die Gruppierung der Notebook-Ressourcen, die Stopp-Steuerelemente und den schlankeren Planungs-Prompt pro Interaktion ([#4752](https://github.com/aipoch/open-science/pull/4752), [#4804](https://github.com/aipoch/open-science/pull/4804)).
- Danke an [@liguohhh](https://github.com/liguohhh) für die Synchronisierung der Magpie-Modellfähigkeiten und die OpenCode-Metadatenabrufe ([#4805](https://github.com/aipoch/open-science/pull/4805), [#4798](https://github.com/aipoch/open-science/pull/4798)).
- Danke an [@ShuangChenyue](https://github.com/ShuangChenyue) für die Anzeige der Lab-Punkteabrechnung und das agentenbewusste Modell-Routing ([#4750](https://github.com/aipoch/open-science/pull/4750)).
- Danke an [@guch96](https://github.com/guch96) für das Fortsetzen einer geschlossenen Notebook-Sitzung mit einem Klick ([#4808](https://github.com/aipoch/open-science/pull/4808)).
- Danke an [@justemu](https://github.com/justemu) für das Erzeugen und Abspielen von Forschungsfilmen auf den Weboberflächen ([#4680](https://github.com/aipoch/open-science/pull/4680)).
- Danke an [@kvlshah](https://github.com/kvlshah) für das Prompt-Caching bei Anthropic-Messages-Zielen ([#4810](https://github.com/aipoch/open-science/pull/4810)).
- Danke an [@octo-patch](https://github.com/octo-patch) für das Hinzufügen von MiniMax H3 Image Highspeed zu den regionalen Bildkatalogen ([#4820](https://github.com/aipoch/open-science/pull/4820)).
- Danke an [@aloneangel45](https://github.com/aloneangel45) für die Szenennavigation im Wiedergabe-Player für Vorgänge ([#4765](https://github.com/aipoch/open-science/pull/4765)).
- Danke an [@Windy9796](https://github.com/Windy9796) für das Zurückschreiben der PDF-Übersetzung, das die Lesereihenfolge erhält ([#4836](https://github.com/aipoch/open-science/pull/4836)).
- Danke an [@daanveer-tech](https://github.com/daanveer-tech) für die überarbeitete Dokumentation zur Ersteinrichtung ([#4797](https://github.com/aipoch/open-science/pull/4797)).
- Danke an [@nasus2002](https://github.com/nasus2002) für die belegte Mindmap der Literaturübersicht ([#4840](https://github.com/aipoch/open-science/pull/4840)).
