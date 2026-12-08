# Audio test fixtures

The same two sentences, spoken in each supported language, with a short pause
between them:

| File | Language | Text |
| --- | --- | --- |
| `en.ogg` | English | Good morning everyone, today we talk about the new bridge in the city. / The bridge will open next week and it will be free for everyone. |
| `it.ogg` | Italian | Buongiorno a tutti, oggi parliamo del nuovo ponte della città. / Il ponte sarà aperto la prossima settimana e sarà gratuito per tutti. |
| `sq.ogg` | Albanian | Mirëmëngjes të gjithëve, sot flasim për urën e re të qytetit. / Ura do të hapet javën e ardhshme dhe do të jetë falas për të gjithë. |

All three are synthetic voices: English and Italian from macOS `say`
(Samantha, Alice), Albanian from Meta's MMS text-to-speech model
`facebook/mms-tts-sqi` (CC BY-NC 4.0), since macOS has no Albanian voice.
Synthetic Albanian is less clear than a real speaker, so the Albanian checks
are a lower bar than real use.
