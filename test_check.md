# Замеры тестов и проверок server-debugger

[↑ README проекта](README.md)

## Итог S01 от 25 декабря 2026 года

Итоговая команда `CODEX_VERSION=0.180.0 SD_TEST_CHECK=1 make test-full` вызвала штатный `pnpm verify full`. Настенное время **275,39 с**, коды Make и verify **0**. Прошли 19 из 19 этапов и **436 зарегистрированных тестов и вариантов**, упавших 0. Из них 26 случаев integration в 10 завершённых сценариях Compose. Служебные квитанции сценариев и действия подготовки в число тестов не входят. Оставшиеся ресурсы и ошибки очистки отсутствуют.

Замер сделан после ревью на Linux x86-64, Docker 28.1.1, Node.js 24.24.0 на хосте и в runner, pnpm 10.24.0, Codex 0.180.0, UID:GID 1001:1001. Прогон использовал подготовленные образы, изолированные контейнеры и синтетические данные. Логи и квитанции сохранены в `.local/s01-logs/` и `.local/test-check-vt56Ms/` основного дерева.

- Подготовка `CODEX_VERSION=0.180.0 make prepare-desktop prepare-integration prepare-codex prepare-plugin-qemu` заняла отдельно **191,52 с**, код 0.
- Отдельная сборка `make build` заняла **3,79 с**, код 0. Пакет находится в `.local/server-debugger-build.ZrBvXi/package/` основного дерева. `server-debugger` — исполняемый ELF x86-64, `start` — исполняемая команда запуска. Сборка сохранила каталоги предыдущих запусков.

### Этапы итогового прогона

| Этап | Настенное время, с | Пройдено случаев |
| --- | ---: | ---: |
| `install` | 1,248 | — |
| `build` | 2,355 | — |
| `check` | 19,663 | — |
| `codex` | 2,049 | — |
| `codex-isolation` | 4,359 | 11 |
| `codex-qemu` | 40,410 | 1 |
| `unit` | 19,857 | 338 |
| `contracts` | 2,567 | 22 |
| `ui` | 3,435 | 13 |
| `docs` | 1,141 | 1 |
| `images` | 0,134 | — |
| `integration` | 61,723 | 26 |
| `ssh-parallel` | 13,967 | 2 |
| `lifecycle` | 63,244 | 2 |
| `topology` | 2,791 | 7 |
| `plugin-qemu` | 15,741 | 1 |
| `desktop` | 12,220 | 11 |
| `package:dir` | 2,879 | — |
| `artifact` | 5,198 | 1 |
| Очистка | 0,118 | — |

### Сравнение с историческим снимком

В историческом полном прогоне прошло 15 из 16 этапов. Настенное время **230,026 с**, код 1 из-за сбоя `paths → reopen` внутри integration. Новый полный прогон дольше на **45,364 с** по записанным временам.

| Область | База, с | S01, с | Состав |
| --- | ---: | ---: | --- |
| Vitest unit | 25,253 | 19,857 | 352 → 338 случаев |
| UI | 3,462 | 3,435 | 14 → 13 случаев |
| Интеграция, фаза `test` | 65,057 | 34,868 | 60 → 26 случаев, основной запуск без повторов |
| Electron desktop | 28,900 | 12,220 | 53 → 11 случаев |
| Codex | 39,570 | 46,818 | схема, App Server и QEMU |
| QuickJS в QEMU | 13,770 | 15,741 | гостевой случай, в S01 использует общую сборку |
| Упаковка и запуск артефакта | 6,155 | 8,077 | упаковка и изолированный запуск |

Состав изменился. Живой lifecycle, топология Compose и гостевой QuickJS в историческом замере выполнялись отдельно, теперь входят в full. Два старых прогона parallel сведены к одной проверке изоляции SSH-проектов и очистки после отказа наблюдателя. Историческая область integration (158,890 с) содержит диагностические повторы. Для сравнения основной интеграции использованы только интервалы `test` основного проекта Compose, без подготовки, очистки и повторов. Версии Docker, Node.js хоста, Codex и UID/GID отличаются. Разница общего времени относится к замеренным прогонам с разным охватом и окружением.

### Повторы

- Целевые повторы потребовались после правок SSH-фикстур, проверки формы приватной ошибки и области журнала при открытии новой сессии, ссылки в спецификации и форматирования D01. Проверены `paths sftp sessions`, `ssh-exec pipeline`, повторное открытие, выбор плагина и контракты контроллера.
- Первый вызов `SD_TEST_CHECK=1 make test-full` прерван на `check` после выявления оставшегося форматирования в целевой проверке. Время 19,91 с, код Make 2. Это частичный прогон.
- Первый завершённый полный проход занял 232,21 с. Код Make 2, код `verify` 1. Успешны 16 из 19 этапов, integration завершила 10 сценариев. В `lifecycle` исправлена ссылка на старую переменную D01, в QuickJS устранена повторная печать гостевой квитанции. В Electron восстановлен размер окна, необходимый для действий с боковой панелью, и обработано отсутствие Git при чтении необязательной квитанции Codex. Целевые проверки всех трёх этапов прошли перед итоговым прогоном.
- Отдельная сборка проверялась до и после последних правок контроллера. Каждый вызов сохранил свой пакет. Отдельный тест запуска был повторён через `pnpm exec`, чтобы Playwright был доступен в контейнере. Тест завершился кодом 0.

Ревью выполнил один независимый агент `ctx_5743852f56ce`. Исправлены проверки входов и выходов `make build`, восстановлена проверка отказа наблюдателя в параллельном стенде, усилена сверка аудита и уточнено текущее покрытие в спецификациях.

Контейнерные тесты Electron запускаются с отключённой системной песочницей Chromium. Прогон не использовал реальные серверы или учётную запись Codex.

## Исторический снимок от 25 декабря 2026 года

Снимок от 25 декабря 2026 года, базовый коммит `789874c`. Контроллер Node.js 25.8.1, runner Node.js 24.24.0, pnpm 10.24.0, локальный Docker 29.5.2. Контейнеры выполняют тесты от UID:GID 1000:1000, с синтетическими данными и подготовленными образами.

**Полный проход с диагностикой — 230,026 с.** Выполнено 16 из 16 этапов. Код завершения **1**. Успешных этапов 15. Сбои integration. Docker-ресурсов после очистки 0. Ошибок очистки 0.

`SD_TEST_CHECK=1 node scripts/verify.mjs full` сохраняет наблюдения и после сбоя продолжает независимые этапы desktop и artifact. Дополнительно запущены lifecycle, живой parallel через контейнерную проверку собранных наблюдений, make check-topology, плагин в госте QEMU и повторы интеграции reopen. Исходные JSON, TAP и логи находятся в `.local/test-check-FaL1Wu/` и `.local/test-check-master/`.

Каждый зарегистрированный случай each, подтест Node.js, параметр Playwright и вариант интеграции имеет отдельную строку. Имена раннеров сохраняют фактические параметры. Циклы утверждений внутри одного тела теста входят в длительность этого случая. Вложенные сценарии с собственным замером отмечены отдельными строками. Критичность оценивает последствия регрессии, необходимость — насколько именно эта проверка нужна для её обнаружения. Обе оценки по 10-балльной шкале. Высокие оценки относятся к полномочиям, утечкам, целостности, внешним эффектам и запуску пакета. Повтор одного сценария через другой вход и измерительные строки имеют меньшую необходимость.

В таблицах время указано в миллисекундах. Под каждой таблицей приведены сумма длительностей измеренных тестов и команд и настенное время. Сумма исключает вложенные служебные строки, учитывает повторные запуски и может пересекаться для Node-подтестов и их родителя. Настенное время включает загрузку, подготовку и очистку контейнеров. Параллельные и вложенные интервалы не складываются для получения общего времени. Замеры сделаны на прогретых образах.

## Итоги по областям

| Область | Результатов тестов или вариантов | Сбои тестов | Настенное время, с |
| --- | ---: | ---: | ---: |
| Общая подготовка и завершение | 0 | 0 | 4,232 |
| Типы, линтеры, архитектура и документация | 10 | 0 | 23,989 |
| Модульные тесты Vitest | 352 | 0 | 25,253 |
| Контракты Node.js | 41 | 0 | 5,289 |
| Компонентные тесты UI | 14 | 0 | 3,462 |
| Codex · схема, App Server и QEMU | 13 | 0 | 39,570 |
| Интеграционные сценарии OpenSSH и SFTP | 70 | 3 | 158,890 |
| Проверки самого стенда | 4 | 0 | 88,272 |
| Electron E2E | 53 | 0 | 28,900 |
| QuickJS · гостевая интеграция | 1 | 0 | 13,770 |
| Упаковка и проверка переносимого приложения | 1 | 0 | 6,155 |

## Диагностика прогона

- Интеграция завершилась на этапе `test` с кодом `TEST`. Завершено 10 из 11 сценариев. Вариант `reopen`, фаза `tap`, занял 747 мс вместе с запуском тестового процесса. Предыдущие случаи имеют собственные квитанции.
- Изолированный повтор `reopen` успешен. Общий прогон и повтор использовали разные проекты Compose.
- Lifecycle ждёт окончания окна Docker events. Фаза итоговых проверок, включая оставшееся ожидание, заняла 49,955 с. Именно эта задержка видна даже при быстрых assertions в контейнере.
- В Compose 511 вызовов Docker. Сброс между сценариями занял 2,462 с, готовность и подготовка фикстур 20,550 с, очистка 0,597 с. Вложенные SSH, observe и case учтены внутри фаз.
- Диагностические повторы: `paths → sessions → reopen` воспроизвёл сбой, `paths → reopen` воспроизвёл сбой.
- TAP показывает `ERR_ASSERTION` на первой загрузке `/var/log/nginx/access.log` по SFTP. Фикстура ожидает `ok`, получает `denied`. Условие подтверждено на тестовых файлах. Сценарий `tests/integration/reopen.test.ts:46` в `789874c` · [Проверка ответа](tests/fixtures/initiator.ts#L296).
- При выборе `paths` Compose монтирует отдельный том в `/var/log/nginx` на весь прогон. Контроллер передаёт проверенный идентификатор этого монтирования сценариям `paths` и `pipeline`. Фикстура `reopen` задаёт путь к корню, а переход на другой mount требует проверенного идентификатора. Это объясняет отказ в проекте с дополнительным томом. [Топология](tests/environment/topology.mjs#L77) · [Допуск монтирования](src/host/ssh/resource.ts#L103) · [Фикстура reopen](tests/fixtures/initiator.ts#L175).
- Отдельная пара `sessions → reopen` прошла.
- Самые длинные строки тестов и команд — «sftp.test.ts · only the confirmed destination changes» (13,757 с), «reopen.test.ts · reopen preserves the copied configuration until independent reset» (8,206 с), «reopen.test.ts · reopen preserves the copied configuration until independent reset» (8,164 с), «types:tests» (6,153 с), «paths.test.ts · same name is not the same file» (4,210 с).

## Общая подготовка и завершение

Образы и офлайн-кэш разделяются между прогонами. Установка и сборка в начале дают входные данные для проверок выходных файлов и переносимого пакета. Очистка в конце проверяет отсутствие ресурсов текущего запуска. Критичность 9/10.

Использованы готовые образы и существующий офлайн-кэш. Check-images выполняет три docker image inspect. Каждый этап make check создаёт отдельный временный снимок, один контейнер без сети, устанавливает зависимости в tmpfs из общего кэша и удаляет снимок и контейнер при выходе. Desktop, упаковка и artifact дополнительно запускают Xvfb. Сборки и квитанции сохранены в .local/. Финальная инвентаризация охватывает метки текущего verify и временный образ QEMU.

| Время, мс | Тест или этап | Вариант | Что проверяется или выполняется | Критичность | Необходимость | Результат |
| ---: | --- | --- | --- | ---: | ---: | --- |
| 99,00 | images | весь этап | Сверка закреплённых ID трёх образов, lock-файла и манифеста | 9 | 9 | пройден |
| 862,00 | Подготовка runner | install | Снимок разрешённых файлов, один docker run, установка pnpm из офлайн-кэша, для GUI старт Xvfb | 8 | 8 | пройден |
| 117,00 | Завершение runner | install | Выход из контейнера, удаление tmpfs и снимка Make, для GUI остановка Xvfb | 8 | 8 | пройден |
| 376,67 | install внутри runner | команда | Самостоятельная проверка повторной установки frozen lockfile из офлайн-кэша | 7 | 7 | пройден |
| 1 407,00 | install | весь этап | Самостоятельная проверка повторной установки frozen lockfile из офлайн-кэша | 7 | 7 | пройден |
| 858,00 | Подготовка runner | build | Снимок разрешённых файлов, один docker run, установка pnpm из офлайн-кэша, для GUI старт Xvfb | 8 | 8 | пройден |
| 131,00 | Завершение runner | build | Выход из контейнера, удаление tmpfs и снимка Make, для GUI остановка Xvfb | 8 | 8 | пройден |
| 1 603,23 | build внутри runner | команда | Сборка main, preload, renderer, workers и нативного запуска sandbox плагина | 10 | 10 | пройден |
| 2 625,00 | build | весь этап | Сборка main, preload, renderer, workers и нативного запуска sandbox плагина | 10 | 10 | пройден |
| 101,00 | cleanup | весь этап | Инвентаризация ресурсов verify по ID, удаление принадлежащих прогону временных ресурсов | 9 | 9 | пройден |

**Итого 4,232 с по тестам и командам. Настенное время 4,232 с.**

## Типы, линтеры, архитектура и документация

Статические проверки выполняются до запуска окна. Отдельные конфигурации TypeScript относятся к разным слоям и средам исполнения. Проверка документации проходит отдельно и в Node-контрактах. Критичность 8/10.

| Время, мс | Тест или этап | Вариант | Что проверяется или выполняется | Критичность | Необходимость | Результат |
| ---: | --- | --- | --- | ---: | ---: | --- |
| 826,00 | Подготовка runner | check | Снимок разрешённых файлов, один docker run, установка pnpm из офлайн-кэша, для GUI старт Xvfb | 8 | 8 | пройден |
| 112,00 | Завершение runner | check | Выход из контейнера, удаление tmpfs и снимка Make, для GUI остановка Xvfb | 8 | 8 | пройден |
| 1 192,16 | types:core | check | TypeScript без emit. Ядро, доменные типы и переносимые контракты без DOM и Node. | 9 | 9 | пройден |
| 2 092,30 | types:host | check | TypeScript без emit. Адаптеры хоста на Node.js. | 9 | 9 | пройден |
| 1 907,99 | types:main | check | TypeScript без emit. Главный процесс Electron и композиция зависимостей. | 9 | 9 | пройден |
| 861,13 | types:preload | check | TypeScript без emit. Типы узкого моста IPC и разрешённого API Electron. | 9 | 9 | пройден |
| 1 796,05 | types:renderer | check | TypeScript без emit. React и DOM в окружении renderer. | 9 | 9 | пройден |
| 6 152,74 | types:tests | check | TypeScript без emit. Типы тестов, фикстур и конфигураций запуска. | 9 | 9 | пройден |
| 706,07 | types:plugin | check | TypeScript без emit. Worker и SDK исполнения плагинов. | 9 | 9 | пройден |
| 662,65 | lint | check | Oxlint с проверкой типов, исходники, скрипты и тесты | 7 | 7 | пройден |
| 278,48 | format | check | Oxfmt для исходников, тестов, скриптов и конфигов | 4 | 4 | пройден |
| 1 791,11 | imports | check | Разрешённые импорты, транзитивные зависимости и входы каждого слоя | 9 | 9 | пройден |
| 1 555,51 | build contracts | check | Дочерний Node-процесс с архитектурными контрактами | 9 | 9 | пройден |
| 571,72 | build.test.mjs · build boundaries | check · Node.js | запрещённые зависимости и границы слоёв сборки | 8 | 8 | пройден |
| 439,24 | build.test.mjs · renderer cannot acquire Node globals through a Vite type import | check · Node.js | запрещённые зависимости и границы слоёв сборки | 8 | 8 | пройден |
| 116,42 | build.test.mjs · domain cannot add the DOM library through a reference directive | check · Node.js | запрещённые зависимости и границы слоёв сборки | 8 | 8 | пройден |
| 140,60 | build.test.mjs · a standalone file in an unknown layer cannot import main | check · Node.js | запрещённые зависимости и границы слоёв сборки | 9 | 9 | пройден |
| 910,00 | Подготовка runner | docs | Снимок разрешённых файлов, один docker run, установка pnpm из офлайн-кэша, для GUI старт Xvfb | 8 | 8 | пройден |
| 114,00 | Завершение runner | docs | Выход из контейнера, удаление tmpfs и снимка Make, для GUI остановка Xvfb | 8 | 8 | пройден |
| 171,28 | documentation | docs | Дочерний Node-процесс проверки документации | 6 | 6 | пройден |
| 94,29 | docs.test.mjs · documentation links resolve and form a navigable tree | docs · Node.js | относительные ссылки, якоря и достижимость документов | 6 | 6 | пройден |
| 2 760,00 | Проверка итогового изменения | Oxfmt + docs + verify | Новый runner. Форматирование, ссылки документации и контракты контроллера. | 8 | 8 | пройден |
| 95,04 | docs.test.mjs · documentation links resolve and form a navigable tree | контроль итогового отчёта · повтор | относительные ссылки, якоря и достижимость документов | 6 | 6 | пройден |
| 1 335,40 | verify.test.mjs · no green on missing suite or case | контроль итогового отчёта · повтор | выбор, покрытие и полнота отчёта verify | 9 | 6 | пройден |
| 1,01 | verify.test.mjs · verification routes only the explicit selection before starting work | контроль итогового отчёта · повтор | выбор, покрытие и полнота отчёта verify | 9 | 6 | пройден |
| 0,43 | verify.test.mjs · Playwright selects concrete files and complete test titles | контроль итогового отчёта · повтор | выбор, покрытие и полнота отчёта verify | 9 | 6 | пройден |
| 77,44 | verify.test.mjs · full report measures phases including overlapping work and cleanup | контроль итогового отчёта · повтор | выбор, покрытие и полнота отчёта verify | 9 | 6 | пройден |

**Итого 20,312 с по тестам и командам. Настенное время 23,989 с.**

## Модульные тесты Vitest

Проект unit проверяет поведение ядра и отдельные TypeScript-контракты. Один worker. Сбор регистрирует случаи, включая развёрнутые строки таблиц параметров. Критичность 9/10.

| Время, мс | Тест или этап | Вариант | Что проверяется или выполняется | Критичность | Необходимость | Результат |
| ---: | --- | --- | --- | ---: | ---: | --- |
| 2,18 | codex-schema.test.ts · decodes the pinned LF fixture {"id":0,"result":{"userAgent":"fixture","codexHome":"/fixture","platformFamily":"unix","platformOs":"linux"}} | {"id":0,"result":{"userAgent":"fixture","codexHome":"/fixture","platformFamily":"unix","platformOs":"linux"}} | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,34 | codex-schema.test.ts · decodes the pinned LF fixture {"id":0,"method":"item/tool/call","params":{"threadId":"thread","turnId":"turn","callId":"first","namespace":null,"tool":"describe_tool","arguments":{"name":"😀"}}} | {"id":0,"method":"item/tool/call","params":{"threadId":"thread","turnId":"turn","callId":"first","namespace":null,"tool":"describe_tool","arguments":{"name":"😀"}}} | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,17 | codex-schema.test.ts · decodes the pinned LF fixture {"id":"0","method":"item/tool/call","params":{"threadId":"thread","turnId":"turn","callId":"second","namespace":null,"tool":"describe_tool","arguments":{}}} | {"id":"0","method":"item/tool/call","params":{"threadId":"thread","turnId":"turn","callId":"second","namespace":null,"tool":"describe_tool","arguments":{}}} | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,21 | codex-schema.test.ts · decodes the pinned LF fixture {"method":"item/agentMessage/delta","params":{"threadId":"thread","turnId":"turn","itemId":"item","delta":"😀"}} | {"method":"item/agentMessage/delta","params":{"threadId":"thread","turnId":"turn","itemId":"item","delta":"😀"}} | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,75 | codex-schema.test.ts · rejects JSON scalar | JSON scalar | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,18 | codex-schema.test.ts · rejects JSON array | JSON array | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,18 | codex-schema.test.ts · rejects missing ID on a reply | missing ID on a reply | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,21 | codex-schema.test.ts · rejects ambiguous reply | ambiguous reply | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,32 | codex-schema.test.ts · rejects ambiguous server request | ambiguous server request | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,37 | codex-schema.test.ts · rejects invalid error | invalid error | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,23 | codex-schema.test.ts · rejects invalid method | invalid method | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,27 | codex-schema.test.ts · rejects invalid dynamic tool arguments envelope | invalid dynamic tool arguments envelope | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,37 | codex-schema.test.ts · rejects foreign JSON-RPC envelope | foreign JSON-RPC envelope | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,43 | codex-schema.test.ts · rejects an invalid ID at the wire boundary {"id":null,"result":{}} | an invalid ID at the wire boundary {"id":null,"result":{}} | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,17 | codex-schema.test.ts · rejects an invalid ID at the wire boundary {"id":1e400,"result":{}} | an invalid ID at the wire boundary {"id":1e400,"result":{}} | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,13 | codex-schema.test.ts · rejects an invalid ID at the wire boundary {"id":-9007199254740993,"result":{}} | an invalid ID at the wire boundary {"id":-9007199254740993,"result":{}} | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,10 | codex-schema.test.ts · rejects an invalid ID at the wire boundary {"id":0.00000000000000000000001,"result":{}} | an invalid ID at the wire boundary {"id":0.00000000000000000000001,"result":{}} | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,12 | codex-schema.test.ts · rejects an invalid ID at the wire boundary {"id":1.00000000000000001,"result":{}} | an invalid ID at the wire boundary {"id":1.00000000000000001,"result":{}} | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,15 | codex-schema.test.ts · preserves valid ID types and range {"id":0,"result":null} | {"id":0,"result":null} | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,13 | codex-schema.test.ts · preserves valid ID types and range {"id":"0","result":null} | {"id":"0","result":null} | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,11 | codex-schema.test.ts · preserves valid ID types and range {"id":9007199254740991,"result":null} | {"id":9007199254740991,"result":null} | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,11 | codex-schema.test.ts · preserves valid ID types and range {"id":-9007199254740991,"result":null} | {"id":-9007199254740991,"result":null} | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,40 | codex-schema.test.ts · checks the result schema for config/read | config/read | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,22 | codex-schema.test.ts · checks the result schema for account/read | account/read | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,20 | codex-schema.test.ts · checks the result schema for turn/start | turn/start | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,14 | codex-schema.test.ts · checks the result schema for turn/interrupt | turn/interrupt | формат сообщений закреплённого протокола Codex | 9 | 9 | пройден |
| 3,38 | codex-schema.test.ts · malformed method result rejects a pending request and cannot initialize the transport | в названии, если есть | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 1,14 | codex-schema.test.ts · writes the v0.179.0 request for config/read | config/read | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,68 | codex-schema.test.ts · writes the v0.179.0 request for thread/resume | thread/resume | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 1,41 | codex-schema.test.ts · writes the v0.179.0 request for turn/start | turn/start | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 0,70 | codex-schema.test.ts · writes the v0.179.0 request for turn/interrupt | turn/interrupt | формат сообщений закреплённого протокола Codex | 9 | 9 | пройден |
| 0,84 | codex-schema.test.ts · v0.179.0 sends dynamic tools at thread/start and rejects them at thread/resume | в названии, если есть | формат сообщений закреплённого протокола Codex | 8 | 8 | пройден |
| 8,44 | codex-stdio.test.ts · duplex ids and split UTF8 | в названии, если есть | фреймирование stdio, ошибки и освобождение процесса Codex | 8 | 8 | пройден |
| 0,98 | codex-stdio.test.ts · an unsuccessful initialize blocks account/read and never sends initialized | в названии, если есть | фреймирование stdio, ошибки и освобождение процесса Codex | 8 | 8 | пройден |
| 1,78 | codex-stdio.test.ts · revoking a queued tool response suppresses its write after drain | в названии, если есть | фреймирование stdio, ошибки и освобождение процесса Codex | 8 | 8 | пройден |
| 1,14 | codex-stdio.test.ts · a resolved notification for another thread preserves the pending tool response | в названии, если есть | фреймирование stdio, ошибки и освобождение процесса Codex | 8 | 8 | пройден |
| 2,98 | codex-stdio.test.ts · an open tool call times out with one unsuccessful tool result after ready | в названии, если есть | фреймирование stdio, ошибки и освобождение процесса Codex | 8 | 8 | пройден |
| 0,54 | codex-stdio.test.ts · registers the request before the first byte is written | в названии, если есть | фреймирование stdio, ошибки и освобождение процесса Codex | 8 | 8 | пройден |
| 1,74 | codex-stdio.test.ts · does not send a successful tool response before initialized is written | в названии, если есть | фреймирование stdio, ошибки и освобождение процесса Codex | 8 | 8 | пройден |
| 1,73 | codex-stdio.test.ts · a late tool response cannot satisfy a reused server ID | в названии, если есть | фреймирование stdio, ошибки и освобождение процесса Codex | 8 | 8 | пройден |
| 2,28 | codex-stdio.test.ts · late data and timeout from a closed connection cannot settle a reused ID | в названии, если есть | фреймирование stdio, ошибки и освобождение процесса Codex | 8 | 8 | пройден |
| 0,75 | codex-stdio.test.ts · rejects invalid UTF-8 | invalid UTF-8 | фреймирование stdio, ошибки и освобождение процесса Codex | 8 | 8 | пройден |
| 0,49 | codex-stdio.test.ts · rejects oversize frame | oversize frame | фреймирование stdio, ошибки и освобождение процесса Codex | 8 | 8 | пройден |
| 0,47 | codex-stdio.test.ts · rejects oversize tail without EOF | oversize tail without EOF | фреймирование stdio, ошибки и освобождение процесса Codex | 8 | 8 | пройден |
| 0,45 | codex-stdio.test.ts · rejects unsafe integer ID | unsafe integer ID | фреймирование stdio, ошибки и освобождение процесса Codex | 8 | 8 | пройден |
| 0,41 | codex-stdio.test.ts · rejects fraction rounded into pending ID | fraction rounded into pending ID | фреймирование stdio, ошибки и освобождение процесса Codex | 8 | 8 | пройден |
| 0,48 | codex-stdio.test.ts · rejects LSP header | LSP header | фреймирование stdio, ошибки и освобождение процесса Codex | 8 | 8 | пройден |
| 0,59 | codex-stdio.test.ts · unsupported request gets one error and unsupported notification gets no reply | в названии, если есть | фреймирование stdio, ошибки и освобождение процесса Codex | 8 | 8 | пройден |
| 0,76 | codex-stdio.test.ts · honors stdin backpressure while still reading stdout | в названии, если есть | фреймирование stdio, ошибки и освобождение процесса Codex | 8 | 8 | пройден |
| 1,09 | codex-stdio.test.ts · does not send a request that expired in the stdin queue before drain | в названии, если есть | фреймирование stdio, ошибки и освобождение процесса Codex | 8 | 8 | пройден |
| 0,82 | codex-stdio.test.ts · checks turn commands again before a blocked write drains | в названии, если есть | фреймирование stdio, ошибки и освобождение процесса Codex | 8 | 8 | пройден |
| 0,68 | codex-stdio.test.ts · bounds the outbound queue when stdin remains blocked | в названии, если есть | фреймирование stdio, ошибки и освобождение процесса Codex | 8 | 8 | пройден |
| 0,59 | codex-stdio.test.ts · bounds unanswered server calls | в названии, если есть | фреймирование stdio, ошибки и освобождение процесса Codex | 8 | 8 | пройден |
| 1,93 | codex-stdio.test.ts · a request deadline releases its ID without consuming a subsequent reply | в названии, если есть | фреймирование stdio, ошибки и освобождение процесса Codex | 8 | 8 | пройден |
| 3,15 | codex-stdio.test.ts · a failed write releases the pending request | в названии, если есть | фреймирование stdio, ошибки и освобождение процесса Codex | 9 | 9 | пройден |
| 191,26 | container-command.test.ts · container commands stay pinned to one instance through access and action approvals | в названии, если есть | Доступ к контейнеру и согласие на действие относятся к одному экземпляру контейнера. | 8 | 8 | пройден |
| 0,27 | container-command.test.ts · container adapter requires an explicit exact-ID transport | в названии, если есть | допуск команды контейнера, ревизии и отзыв | 8 | 8 | пройден |
| 0,55 | container-command.test.ts · command builder rejects service-wide, file, socket and arbitrary invocation | в названии, если есть | допуск команды контейнера, ревизии и отзыв | 8 | 8 | пройден |
| 3,79 | container-command.test.ts · metadata failures and invalid names produce no access prompt | в названии, если есть | допуск команды контейнера, ревизии и отзыв | 9 | 9 | пройден |
| 12,45 | container-command.test.ts · deleting nginx-logs revokes only its container access consumer (waiting) | waiting | допуск команды контейнера, ревизии и отзыв | 10 | 10 | пройден |
| 13,81 | container-command.test.ts · deleting nginx-logs revokes only its container access consumer (shared) | shared | допуск команды контейнера, ревизии и отзыв | 10 | 10 | пройден |
| 12,73 | container-command.test.ts · deleting nginx-logs revokes only its container access consumer (inspect) | inspect | допуск команды контейнера, ревизии и отзыв | 10 | 10 | пройден |
| 1 804,98 | development-flow.test.ts · develop, validate, publish and request the new revision from the original chat | в названии, если есть | Чат передаёт работу в студию, результат проходит валидацию, публикуется и доступен тому же диагностическому чату. | 8 | 8 | пройден |
| 1,46 | development.test.ts · development paths address only plugin files | в названии, если есть | изолированное редактирование черновиков | 8 | 8 | пройден |
| 348,19 | development.test.ts · handoff only approved context | в названии, если есть | При передаче в студию виден только контекст, явно одобренный оператором. | 8 | 8 | пройден |
| 1,36 | development.test.ts · revocation during preparation or policy verification prevents the next Codex effect | в названии, если есть | изолированное редактирование черновиков | 8 | 8 | пройден |
| 3,00 | dynamic-tools.test.ts · advertises exactly three flat functions in the pinned thread schema | в названии, если есть | публикация и вызов динамических инструментов Codex | 8 | 8 | пройден |
| 5,35 | dynamic-tools.test.ts · an item completed with failure rejects a late request | в названии, если есть | публикация и вызов динамических инструментов Codex | 9 | 9 | пройден |
| 2,61 | dynamic-tools.test.ts · an old queued result becomes a refusal at stdin drain | в названии, если есть | публикация и вызов динамических инструментов Codex | 9 | 9 | пройден |
| 1,53 | dynamic-tools.test.ts · a completed call returns its status to an identical new RPC without replaying output | в названии, если есть | публикация и вызов динамических инструментов Codex | 8 | 8 | пройден |
| 2,20 | dynamic-tools.test.ts · search and describe use the live catalog in the same turn | в названии, если есть | публикация и вызов динамических инструментов Codex | 8 | 8 | пройден |
| 1,49 | dynamic-tools.test.ts · rejects foreign bindings, mismatched items and malformed arguments | в названии, если есть | публикация и вызов динамических инструментов Codex | 9 | 9 | пройден |
| 2,73 | dynamic-tools.test.ts · a missing item times out once and a late item does not revive the call | в названии, если есть | публикация и вызов динамических инструментов Codex | 8 | 8 | пройден |
| 2,28 | dynamic-tools.test.ts · duplicate requests share the item deadline | в названии, если есть | публикация и вызов динамических инструментов Codex | 8 | 8 | пройден |
| 21,51 | forms.test.ts · binds form fields to the version, call and operator and projects values by class | в названии, если есть | формы решения, валидация и маршрутизация ответа | 8 | 8 | пройден |
| 8,82 | forms.test.ts · expired, revoked and superseded form answers are refused | в названии, если есть | формы решения, валидация и маршрутизация ответа | 10 | 10 | пройден |
| 7,99 | forms.test.ts · a replaced operator binding and a revoked scope discard late input | в названии, если есть | формы решения, валидация и маршрутизация ответа | 10 | 10 | пройден |
| 8,41 | forms.test.ts · rejects markup, URLs, substitutes and oversized payloads before publishing | в названии, если есть | формы решения, валидация и маршрутизация ответа | 8 | 8 | пройден |
| 34,03 | history.test.ts · projects owned text, bounds a repeated cursor and keeps operation records independently | в названии, если есть | восстановление истории и обработка повреждённых данных | 8 | 8 | пройден |
| 3,09 | history.test.ts · rejects temporary, foreign and development metadata before contacting the thread | в названии, если есть | восстановление истории и обработка повреждённых данных | 8 | 8 | пройден |
| 5,31 | ipc.test.ts · agent commands validate the bound document and keep late replies private | в названии, если есть | граница IPC окна, sender, схема и доступ к действиям | 10 | 10 | пройден |
| 1,29 | ipc.test.ts · rejects sparse, extended and oversized arrays in agent replies | в названии, если есть | граница IPC окна, sender, схема и доступ к действиям | 9 | 9 | пройден |
| 1,27 | ipc.test.ts · reject stale document | в названии, если есть | граница IPC окна, sender, схема и доступ к действиям | 9 | 9 | пройден |
| 2,04 | ipc.test.ts · chat commands require the current binding and validate their IPC arguments | в названии, если есть | граница IPC окна, sender, схема и доступ к действиям | 9 | 9 | пройден |
| 0,84 | ipc.test.ts · reject a late confirmation after a same-URL reload | в названии, если есть | граница IPC окна, sender, схема и доступ к действиям | 9 | 9 | пройден |
| 1,25 | ipc.test.ts · withhold a pending snapshot reply after the same URL gets a fresh binding | в названии, если есть | граница IPC окна, sender, схема и доступ к действиям | 9 | 9 | пройден |
| 0,80 | ipc.test.ts · unsubscribe explicitly and revoke subscriptions on navigation and destruction | в названии, если есть | граница IPC окна, sender, схема и доступ к действиям | 10 | 10 | пройден |
| 1,19 | ipc.test.ts · development requests use the confirmed document and drop late replies | в названии, если есть | граница IPC окна, sender, схема и доступ к действиям | 9 | 9 | пройден |
| 0,66 | ipc.test.ts · a studio document cannot publish without the working-copy revision | в названии, если есть | граница IPC окна, sender, схема и доступ к действиям | 9 | 9 | пройден |
| 0,68 | ipc.test.ts · retired database channels and decisions are rejected by the Desktop contract | в названии, если есть | граница IPC окна, sender, схема и доступ к действиям | 9 | 9 | пройден |
| 1 387,91 | plugin-files.test.ts · publishes and runs verified TypeScript in the original chat | в названии, если есть | Проверенная TypeScript-реализация устанавливается, запускается в исходном чате и получает только его контекст. | 8 | 8 | пройден |
| 52,61 | plugin-files.test.ts · reload keeps template grants and discards unanswered decisions on update or removal | в названии, если есть | выдача и отзыв доступа к файлам через SDK плагина | 8 | 8 | пройден |
| 1 042,03 | plugin-runtime.test.ts · host resources and quotas | в названии, если есть | Политика worker изолирует системные ресурсы и применяет квоты к гостевому коду. | 9 | 9 | пройден |
| 768,22 | plugin-runtime.test.ts · enforces exact byte, call and concurrency boundaries | в названии, если есть | Запросы на самой границе объёма, числа вызовов и параллельности допускаются, а превышение отклоняется. | 9 | 9 | пройден |
| 193,33 | plugin-runtime.test.ts · reaps CPU exhaustion before admitting SDK work and preserves another chat | в названии, если есть | При исчерпании CPU worker завершается до допуска дальнейших SDK-операций. соседний чат сохраняется. | 9 | 9 | пройден |
| 1 634,99 | plugin-runtime.test.ts · distinguishes the exact guest allocation boundary from one more byte | в названии, если есть | Лимит гостевой памяти принимается на границе. лишний байт должен дать отказ. | 9 | 9 | пройден |
| 695,76 | plugin-runtime.test.ts · runs real compiled descendants at maxDepth and denies the next before starting it | в названии, если есть | Потомок на разрешённой глубине запускается, следующий запрещается до создания процесса. | 9 | 9 | пройден |
| 146,45 | plugin-runtime.test.ts · keeps the checked invocation bytes while the worker starts | в названии, если есть | До старта worker содержимое зафиксировано. замена исходников не меняет уже проверенный вызов. | 9 | 9 | пройден |
| 1 364,41 | plugin-runtime.test.ts · waiting on the broker does not spend guest computation time and can be stopped | в названии, если есть | Ожидание ответа хоста SDK не расходует гостевой лимит вычисления, прерванный вызов освобождает ресурсы. | 9 | 9 | пройден |
| 70,04 | plugin-runtime.test.ts · kernel denies fixture files, network and subprocesses after worker lockdown | в названии, если есть | ограничения и жизненный цикл исполнения плагина | 9 | 9 | пройден |
| 136,27 | plugin-runtime.test.ts · a missing native policy never admits plugin bytes | в названии, если есть | При отсутствии нативной политики запускатель не получает байты плагина. | 9 | 9 | пройден |
| 118,13 | plugin-runtime.test.ts · admits requests consistently across frame boundaries (false) | false | ограничения и жизненный цикл исполнения плагина | 9 | 9 | пройден |
| 119,17 | plugin-runtime.test.ts · admits requests consistently across frame boundaries (true) | true | ограничения и жизненный цикл исполнения плагина | 9 | 9 | пройден |
| 2 387,76 | plugin-save.test.ts · interruption and conflicts preserve the draft, catalog and external edit | в названии, если есть | Прерванная публикация и конфликт с внешней правкой сохраняют черновик, опубликованный каталог и запись другого автора. | 9 | 9 | пройден |
| 6,36 | approval.test.ts · edit revoke race and duplicate approval | в названии, если есть | решения оператора, ревизии и привязка согласия к операции | 10 | 10 | пройден |
| 1,92 | approval.test.ts · warns on each unknown script and gives no ticket for denial or development | в названии, если есть | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 0,63 | approval.test.ts · rechecks raw edits and rejects an edit denied by the policy | в названии, если есть | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 0,53 | approval.test.ts · rejects stale buttons and tickets after a document change | document | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 0,42 | approval.test.ts · rejects stale buttons and tickets after a route change | route | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 0,34 | approval.test.ts · rejects stale buttons and tickets after a scope change | scope | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 0,44 | approval.test.ts · binds an unused ticket to the reviewed call | call | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 0,36 | approval.test.ts · binds an unused ticket to the reviewed utility version | utility version | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 0,37 | approval.test.ts · binds an unused ticket to the reviewed delivery | delivery | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 0,40 | approval.test.ts · binds an unused ticket to the reviewed effect | effect | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 0,33 | approval.test.ts · binds an unused ticket to the reviewed targets and resources | targets and resources | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 0,29 | approval.test.ts · binds an unused ticket to the reviewed arguments | arguments | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 1,77 | approval.test.ts · handles two synchronous responses from publish (revoke: false) | false | решения оператора, ревизии и привязка согласия к операции | 10 | 10 | пройден |
| 0,40 | approval.test.ts · handles two synchronous responses from publish (revoke: true) | true | решения оператора, ревизии и привязка согласия к операции | 10 | 10 | пройден |
| 0,51 | approval.test.ts · clears pending approvals and timers on deny | deny | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 1,30 | approval.test.ts · clears pending approvals and timers on develop | develop | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 0,39 | approval.test.ts · clears pending approvals and timers on close | close | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 0,28 | approval.test.ts · clears pending approvals and timers on throw | throw | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 0,26 | approval.test.ts · clears pending approvals and timers on undelivered | undelivered | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 1,17 | approval.test.ts · limits pending approvals and invalidates expired buttons and tickets | в названии, если есть | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 0,71 | approval.test.ts · shows changed parameters after an SFTP edit | в названии, если есть | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 0,89 | approval.test.ts · publishes a data-only description of nested action details | в названии, если есть | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 0,71 | approval.test.ts · rebinds a target edit in the same document (approve) | approve | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 0,47 | approval.test.ts · rebinds a target edit in the same document (expire) | expire | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 0,37 | approval.test.ts · rebinds a target edit in the same document (old route changes) | old route changes | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 0,48 | approval.test.ts · admits an automatic read while the only approval slot is occupied | в названии, если есть | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 4,00 | archive.test.ts · export ignores search and replay never executes | в названии, если есть | импорт, воспроизведение и экспорт журнала | 8 | 8 | пройден |
| 149,09 | archive.test.ts · accepts exactly the import byte and line limits | в названии, если есть | Импорт принимает данные на границе лимита байтов и строк. | 8 | 8 | пройден |
| 1,12 | archive.test.ts · validates every record and preserves useful legacy rows without SQL results | в названии, если есть | импорт, воспроизведение и экспорт журнала | 8 | 8 | пройден |
| 39,55 | archive.test.ts · confusable scopes keep separate files | в названии, если есть | импорт, воспроизведение и экспорт журнала | 8 | 8 | пройден |
| 63,40 | audit.test.ts · dispatch order survives reversed completion | в названии, если есть | хронология, восстановление и долговечность записей | 9 | 9 | пройден |
| 54,36 | audit.test.ts · rejecting a send consumes its number and leaves an unknown result distinct from cancellation | в названии, если есть | хронология, восстановление и долговечность записей | 9 | 9 | пройден |
| 16,41 | audit.test.ts · failed intent write stops the executor before dispatch | в названии, если есть | хронология, восстановление и долговечность записей | 9 | 9 | пройден |
| 29,87 | audit.test.ts · finish I/O failure retains the live outcome and leaves a pending intent on disk | в названии, если есть | хронология, восстановление и долговечность записей | 9 | 9 | пройден |
| 58,30 | audit.test.ts · machine IDs preserve file partitions through renaming and recovery from a torn tail | в названии, если есть | хронология, восстановление и долговечность записей | 9 | 9 | пройден |
| 7,73 | audit.test.ts · filesystem paths reject invalid machine IDs | в названии, если есть | хронология, восстановление и долговечность записей | 9 | 9 | пройден |
| 54,60 | audit.test.ts · the journal byte limit covers every session and preserves existing files | в названии, если есть | хронология, восстановление и долговечность записей | 9 | 9 | пройден |
| 36,07 | audit.test.ts · opening a journal with an extra private field fails safely | в названии, если есть | хронология, восстановление и долговечность записей | 10 | 10 | пройден |
| 30,21 | audit.test.ts · opening rejects a duplicate intent line | в названии, если есть | хронология, восстановление и долговечность записей | 9 | 9 | пройден |
| 29,04 | audit.test.ts · opening rejects a duplicate final line | в названии, если есть | хронология, восстановление и долговечность записей | 9 | 9 | пройден |
| 51,72 | audit.test.ts · opening rejects duplicate sequence numbers across journals in one session | в названии, если есть | хронология, восстановление и долговечность записей | 9 | 9 | пройден |
| 30,69 | audit.test.ts · opening rejects a journal after replacing its audit key | в названии, если есть | хронология, восстановление и долговечность записей | 9 | 9 | пройден |
| 11,81 | audit.test.ts · filesystem paths reject a link outside the log tree | в названии, если есть | хронология, восстановление и долговечность записей | 9 | 9 | пройден |
| 25,64 | audit.test.ts · mixed and unclassified fields are hidden before persistence | в названии, если есть | хронология, восстановление и долговечность записей | 9 | 9 | пройден |
| 39,02 | audit.test.ts · unclassified SSH text and SFTP paths stay out of the journal | в названии, если есть | хронология, восстановление и долговечность записей | 9 | 9 | пройден |
| 55,35 | audit.test.ts · public output truncates at the configured UTF-8 byte limit | в названии, если есть | хронология, восстановление и долговечность записей | 9 | 9 | пройден |
| 8,25 | catalog.test.ts · plugin reader is confined to regular manifests within plugins | в названии, если есть | регистрация, версия, видимость и права инструмента | 8 | 8 | пройден |
| 39,41 | catalog.test.ts · catalog is not authority | в названии, если есть | регистрация, версия, видимость и права инструмента | 8 | 8 | пройден |
| 27,27 | catalog.test.ts · ssh-command validates input and warns before running approved text | в названии, если есть | регистрация, версия, видимость и права инструмента | 8 | 8 | пройден |
| 26,23 | catalog.test.ts · hostname enforces the UTF-8 output budget for stdout | в названии, если есть | регистрация, версия, видимость и права инструмента | 8 | 8 | пройден |
| 25,28 | catalog.test.ts · hostname enforces the UTF-8 output budget for stderr | в названии, если есть | регистрация, версия, видимость и права инструмента | 8 | 8 | пройден |
| 26,38 | catalog.test.ts · hostname enforces the UTF-8 output budget for stdout and stderr | в названии, если есть | регистрация, версия, видимость и права инструмента | 8 | 8 | пройден |
| 1,08 | catalog.test.ts · legacy SQL manifests and agent calls cannot enter the execution catalog | в названии, если есть | регистрация, версия, видимость и права инструмента | 8 | 8 | пройден |
| 7,44 | codex-policy.test.ts · projects scoped wire notifications and interrupts the original active turn | в названии, если есть | политика профиля и ограничения диагностического Codex | 9 | 9 | пройден |
| 1,24 | codex-policy.test.ts · refuses a saved thread in the production host before reserving a process | в названии, если есть | политика профиля и ограничения диагностического Codex | 9 | 9 | пройден |
| 0,27 | codex-policy.test.ts · diagnostic policy > forgets ports whose close signal already settled | в названии, если есть | политика профиля и ограничения диагностического Codex | 8 | 8 | пройден |
| 1,92 | codex-policy.test.ts · diagnostic policy > fail before starting unsafe chat | в названии, если есть | политика профиля и ограничения диагностического Codex | 9 | 9 | пройден |
| 1,38 | codex-policy.test.ts · diagnostic policy > binds input to the verified thread and rejects resume and raw RPC | в названии, если есть | политика профиля и ограничения диагностического Codex | 8 | 8 | пройден |
| 1,24 | codex-policy.test.ts · diagnostic policy > does not reopen an interrupted turn when turn/start replies inProgress | в названии, если есть | политика профиля и ограничения диагностического Codex | 9 | 9 | пройден |
| 0,54 | codex-policy.test.ts · diagnostic policy > denies disallowed input without sending any RPC | в названии, если есть | политика профиля и ограничения диагностического Codex | 9 | 9 | пройден |
| 0,63 | codex-policy.test.ts · diagnostic policy > closes a divergent thread before sending input ({"cwd":"/outside"}) | {"cwd":"/outside"} | политика профиля и ограничения диагностического Codex | 8 | 8 | пройден |
| 0,41 | codex-policy.test.ts · diagnostic policy > closes a divergent thread before sending input ({"isolatedDynamicTools":false}) | {"isolatedDynamicTools":false} | политика профиля и ограничения диагностического Codex | 8 | 8 | пройден |
| 0,44 | codex-policy.test.ts · diagnostic policy > closes a divergent thread before sending input ({}) | {} | политика профиля и ограничения диагностического Codex | 8 | 8 | пройден |
| 0,30 | codex-policy.test.ts · diagnostic policy > closes a divergent thread before sending input ({"instructionSources":["/foreign/AGENTS.md"]}) | {"instructionSources":["/foreign/AGENTS.md"]} | политика профиля и ограничения диагностического Codex | 8 | 8 | пройден |
| 1,37 | codex-policy.test.ts · diagnostic policy > closes a divergent thread before sending input ({"runtimeWorkspaceRoots":["/foreign"]}) | {"runtimeWorkspaceRoots":["/foreign"]} | политика профиля и ограничения диагностического Codex | 8 | 8 | пройден |
| 0,24 | codex-policy.test.ts · diagnostic policy > rejects missing mcp_servers before creating a thread | mcp_servers | политика профиля и ограничения диагностического Codex | 8 | 8 | пройден |
| 0,16 | codex-policy.test.ts · diagnostic policy > rejects missing plugins before creating a thread | plugins | политика профиля и ограничения диагностического Codex | 8 | 8 | пройден |
| 0,32 | codex-policy.test.ts · diagnostic policy > preserves AUTH_REQUIRED when cleanup fails and never retries the lease | в названии, если есть | политика профиля и ограничения диагностического Codex | 9 | 9 | пройден |
| 0,47 | codex-policy.test.ts · diagnostic policy > remembers a failed cleanup after the transport dies without retrying it | в названии, если есть | политика профиля и ограничения диагностического Codex | 9 | 9 | пройден |
| 0,35 | codex-policy.test.ts · diagnostic policy > rechecks effective settings after thread creation and revokes input on a change | в названии, если есть | политика профиля и ограничения диагностического Codex | 10 | 10 | пройден |
| 212,51 | compare.test.ts · only the confirmed destination changes | в названии, если есть | сравнение файлов, получатель, подтверждение и защита от устаревшей записи | 8 | 8 | пройден |
| 47,54 | containers.test.ts · container consent is chat local | в названии, если есть | привязка контейнеров к чату и выдача полномочий | 8 | 8 | пройден |
| 18,21 | containers.test.ts · changing the route while consent is pending requires a fresh decision for that server | в названии, если есть | привязка контейнеров к чату и выдача полномочий | 8 | 8 | пройден |
| 0,79 | containers.test.ts · closing a chat waits for initial metadata I/O and release | в названии, если есть | привязка контейнеров к чату и выдача полномочий | 8 | 8 | пройден |
| 44,50 | execute.test.ts · an edit is prepared again and only the newly approved copy starts | в названии, если есть | допуск к выполнению, исход и аудит | 9 | 9 | пройден |
| 8,63 | execute.test.ts · revoking the scope during edit preparation denies before the port returns | в названии, если есть | допуск к выполнению, исход и аудит | 9 | 9 | пройден |
| 8,03 | execute.test.ts · editing to an ungranted server never publishes another approval | в названии, если есть | допуск к выполнению, исход и аудит | 9 | 9 | пройден |
| 7,71 | execute.test.ts · an ungranted server is denied before any action approval | в названии, если есть | допуск к выполнению, исход и аудит | 9 | 9 | пройден |
| 8,09 | execute.test.ts · invalid input rejected by preparation is denied without an audit error | в названии, если есть | допуск к выполнению, исход и аудит | 9 | 9 | пройден |
| 9,57 | execute.test.ts · container access is granted before a separate action approval | в названии, если есть | допуск к выполнению, исход и аудит | 9 | 9 | пройден |
| 26,89 | execute.test.ts · one effect per logical call | в названии, если есть | допуск к выполнению, исход и аудит | 9 | 9 | пройден |
| 7,97 | execute.test.ts · revocation before queued processing prevents lookup and admission | в названии, если есть | допуск к выполнению, исход и аудит | 9 | 9 | пройден |
| 23,57 | execute.test.ts · revocation after a durable intent prevents admission | в названии, если есть | допуск к выполнению, исход и аудит | 9 | 9 | пройден |
| 24,20 | execute.test.ts · the agent receives no table fields in private delivery | в названии, если есть | допуск к выполнению, исход и аудит | 10 | 10 | пройден |
| 25,08 | execute.test.ts · the agent receives no table fields in save delivery | в названии, если есть | допуск к выполнению, исход и аудит | 9 | 9 | пройден |
| 25,98 | execute.test.ts · closed text fields stay out of the agent reply in agent delivery | в названии, если есть | допуск к выполнению, исход и аудит | 9 | 9 | пройден |
| 23,15 | execute.test.ts · closed text fields stay out of the agent reply in private delivery | в названии, если есть | допуск к выполнению, исход и аудит | 10 | 10 | пройден |
| 22,58 | execute.test.ts · closed text fields stay out of the agent reply in save delivery | в названии, если есть | допуск к выполнению, исход и аудит | 9 | 9 | пройден |
| 24,58 | execute.test.ts · agent output reports clipping at 4096 bytes | в названии, если есть | допуск к выполнению, исход и аудит | 9 | 9 | пройден |
| 23,46 | execute.test.ts · agent output reports clipping at 4097 bytes | в названии, если есть | допуск к выполнению, исход и аудит | 9 | 9 | пройден |
| 24,40 | execute.test.ts · an overlapping write waits during execution and is denied after an unknown outcome | в названии, если есть | допуск к выполнению, исход и аудит | 9 | 9 | пройден |
| 31,72 | execute.test.ts · two execution services sharing an audit serialize overlapping writes | в названии, если есть | допуск к выполнению, исход и аудит | 9 | 9 | пройден |
| 37,52 | execute.test.ts · SSH session close waits for final preparation and records the outcome | в названии, если есть | допуск к выполнению, исход и аудит | 9 | 9 | пройден |
| 30,51 | execute.test.ts · SSH session close waits for audit finish and records the outcome | в названии, если есть | допуск к выполнению, исход и аудит | 9 | 9 | пройден |
| 28,84 | execute.test.ts · a lost effect remains unknown and blocks another write after reopening | в названии, если есть | допуск к выполнению, исход и аудит | 9 | 9 | пройден |
| 26,49 | execute.test.ts · after a lost RPC response, a durable outcome is replayed without output | в названии, если есть | допуск к выполнению, исход и аудит | 9 | 9 | пройден |
| 27,25 | execute.test.ts · a synchronous executor rejection never confirms a dispatch | в названии, если есть | допуск к выполнению, исход и аудит | 9 | 9 | пройден |
| 7,57 | execute.test.ts · an audit write failure prevents the executor from starting | в названии, если есть | допуск к выполнению, исход и аудит | 9 | 9 | пройден |
| 68,70 | hostname.test.ts · hostname keeps its reviewed template grant after a description change | в названии, если есть | разрешённый шаблон и выполнение hostname | 8 | 8 | пройден |
| 3,52 | pipeline.test.ts · pipeline tools cannot declare stage arguments the caller cannot supply | в названии, если есть | планирование, фильтры, назначения и политика цепочки операций | 9 | 9 | пройден |
| 1,17 | pipeline.test.ts · the entire pipeline must have compatible known stages | в названии, если есть | планирование, фильтры, назначения и политика цепочки операций | 9 | 9 | пройден |
| 7,04 | pipeline.test.ts · no prefix executes before full approval | в названии, если есть | планирование, фильтры, назначения и политика цепочки операций | 9 | 9 | пройден |
| 1,87 | pipeline.test.ts · private filtering uses a scoped reference and inherits the source expiry | в названии, если есть | планирование, фильтры, назначения и политика цепочки операций | 10 | 10 | пройден |
| 140,97 | plugin-build.test.ts · rejects imports outside the supplied sources and SDK | в названии, если есть | Импорт из внешних файлов или модулей, отсутствующих в комплекте и SDK, отклоняется. | 8 | 8 | пройден |
| 363,69 | plugin-build.test.ts · checks types before emitting the supplied source | в названии, если есть | При ошибке типов выходные артефакты плагина не выпускаются. | 8 | 8 | пройден |
| 0,61 | plugin-build.test.ts · rejects an unsupported import edge in import "fs"; export default () => 42 | import "fs"; export default () => 42 | проверка исходников и сборка QuickJS-плагина | 8 | 8 | пройден |
| 0,35 | plugin-build.test.ts · rejects an unsupported import edge in import "electron"; export default () => 42 | import "electron"; export default () => 42 | проверка исходников и сборка QuickJS-плагина | 8 | 8 | пройден |
| 0,36 | plugin-build.test.ts · rejects an unsupported import edge in import "../outside.ts"; export default () => 42 | import "../outside.ts"; export default () => 42 | проверка исходников и сборка QuickJS-плагина | 8 | 8 | пройден |
| 0,35 | plugin-build.test.ts · rejects an unsupported import edge in import "./missing.ts"; export default () => 42 | import "./missing.ts"; export default () => 42 | проверка исходников и сборка QuickJS-плагина | 8 | 8 | пройден |
| 0,52 | plugin-build.test.ts · rejects an unsupported import edge in export default () => import("node:fs") | export default () => import("node:fs") | проверка исходников и сборка QuickJS-плагина | 8 | 8 | пройден |
| 0,35 | plugin-build.test.ts · rejects an unsupported import edge in export default () => require("fs") | export default () => require("fs") | проверка исходников и сборка QuickJS-плагина | 8 | 8 | пройден |
| 0,62 | plugin-build.test.ts · rejects an unsupported import edge in export { readFile } from "node:fs" | export { readFile } from "node:fs" | проверка исходников и сборка QuickJS-плагина | 8 | 8 | пройден |
| 0,39 | plugin-build.test.ts · rejects an unsupported import edge in /// <reference path="../outside.ts" /> export default () => 42 | /// <reference path="../outside.ts" /> export default () => 42 | проверка исходников и сборка QuickJS-плагина | 8 | 8 | пройден |
| 0,39 | plugin-build.test.ts · rejects an unsupported import edge in import { request } from "@server-debugger/sdk/replacement"; export default request | import { request } from "@server-debugger/sdk/replacement"; export default request | проверка исходников и сборка QuickJS-плагина | 8 | 8 | пройден |
| 113,36 | plugin-build.test.ts · selects relative modules from the snapshot and refuses candidate build config | в названии, если есть | проверка исходников и сборка QuickJS-плагина | 9 | 9 | пройден |
| 47,94 | plugin-build.test.ts · rejected imports and candidate install scripts produce zero executions | в названии, если есть | проверка исходников и сборка QuickJS-плагина | 8 | 8 | пройден |
| 18,97 | plugin-draft.test.ts · draft never executes original command | в названии, если есть | формат черновика и совместимость сохранённых версий | 8 | 8 | пройден |
| 9,06 | plugin-draft.test.ts · only old JSON drafts admit source SELECT 42 | SELECT 42 | формат черновика и совместимость сохранённых версий | 8 | 8 | пройден |
| 7,55 | plugin-draft.test.ts · only old JSON drafts admit source SELECT 42; | SELECT 42; | формат черновика и совместимость сохранённых версий | 8 | 8 | пройден |
| 13,91 | policy.test.ts · template approval is independent | в названии, если есть | политика команд, данных и допуска | 9 | 9 | пройден |
| 0,44 | policy.test.ts · textual Docker commands cannot override a refusal on the target | в названии, если есть | политика команд, данных и допуска | 9 | 9 | пройден |
| 23,26 | refresh.test.ts · never mix revisions | в названии, если есть | обновление рабочих файлов, версий и разрешений | 8 | 8 | пройден |
| 0,45 | refresh.test.ts · retired implementation is released exactly once after its last call | в названии, если есть | обновление рабочих файлов, версий и разрешений | 8 | 8 | пройден |
| 5,30 | refresh.test.ts · temporary isolation failure retries the unchanged candidate with a bounded rate | в названии, если есть | обновление рабочих файлов, версий и разрешений | 9 | 9 | пройден |
| 2,62 | refresh.test.ts · disk manifests cannot claim reserved ID pipeline | pipeline | обновление рабочих файлов, версий и разрешений | 8 | 8 | пройден |
| 2,62 | refresh.test.ts · disk manifests cannot claim reserved ID container-restart | container-restart | обновление рабочих файлов, версий и разрешений | 8 | 8 | пройден |
| 35,33 | resource.test.ts · a filesystem grant without transport proof cannot open a file | в названии, если есть | границы файловых ресурсов, область, пути и метаданные | 9 | 9 | пройден |
| 43,69 | resource.test.ts · a changed parent identity invalidates the approved file read | в названии, если есть | границы файловых ресурсов, область, пути и метаданные | 9 | 9 | пройден |
| 42,23 | resource.test.ts · cat keeps successful output private without an output classifier | в названии, если есть | границы файловых ресурсов, область, пути и метаданные | 10 | 10 | пройден |
| 13,04 | resource.test.ts · cat refuses incomplete directory evidence | incomplete | границы файловых ресурсов, область, пути и метаданные | 9 | 9 | пройден |
| 13,15 | resource.test.ts · cat refuses inconsistent mount directory evidence | inconsistent mount | границы файловых ресурсов, область, пути и метаданные | 9 | 9 | пройден |
| 0,54 | resource.test.ts · a lexical denial takes precedence over missing evidence | в названии, если есть | границы файловых ресурсов, область, пути и метаданные | 9 | 9 | пройден |
| 0,36 | resource.test.ts · create requires a matching container parent and proof of absence | в названии, если есть | границы файловых ресурсов, область, пути и метаданные | 9 | 9 | пройден |
| 6,20 | results.test.ts · a byte-limited preview cannot disclose only secret placeholders | в названии, если есть | публичное представление результата и приватные данные | 10 | 10 | пройден |
| 0,56 | results.test.ts · an operator page is denied if the result expires during the read | в названии, если есть | публичное представление результата и приватные данные | 9 | 9 | пройден |
| 1,84 | results.test.ts · window previews are bounded and can only be consumed by their document | в названии, если есть | публичное представление результата и приватные данные | 8 | 8 | пройден |
| 0,92 | results.test.ts · same headings and hidden selection | в названии, если есть | публичное представление результата и приватные данные | 8 | 8 | пройден |
| 1,25 | results.test.ts · result replies and references preserve disclosure boundaries | в названии, если есть | публичное представление результата и приватные данные | 8 | 8 | пройден |
| 0,77 | results.test.ts · bounds operator and agent output for two rows at the limit | в названии, если есть | публичное представление результата и приватные данные | 8 | 8 | пройден |
| 0,67 | results.test.ts · bounds operator and agent output for three rows over the limit | в названии, если есть | публичное представление результата и приватные данные | 8 | 8 | пройден |
| 0,47 | results.test.ts · bounds operator and agent output for four UTF-8 bytes at the limit | в названии, если есть | публичное представление результата и приватные данные | 8 | 8 | пройден |
| 0,81 | results.test.ts · bounds operator and agent output for five UTF-8 bytes over the limit | в названии, если есть | публичное представление результата и приватные данные | 8 | 8 | пройден |
| 0,23 | results.test.ts · classification preserves the most restrictive source | в названии, если есть | публичное представление результата и приватные данные | 8 | 8 | пройден |
| 0,52 | results.test.ts · release uses the ordered preview snapshot despite later changes | в названии, если есть | публичное представление результата и приватные данные | 8 | 8 | пройден |
| 0,64 | results.test.ts · reclaims the storage budget for table count after expiry and revocation | в названии, если есть | публичное представление результата и приватные данные | 8 | 8 | пройден |
| 0,31 | results.test.ts · reclaims the storage budget for cell count after expiry and revocation | в названии, если есть | публичное представление результата и приватные данные | 8 | 8 | пройден |
| 0,28 | results.test.ts · reclaims the storage budget for UTF-8 bytes of headings and cells after expiry and revocation | в названии, если есть | публичное представление результата и приватные данные | 8 | 8 | пройден |
| 0,30 | results.test.ts · storage rejects a table one UTF-8 byte over budget | в названии, если есть | публичное представление результата и приватные данные | 8 | 8 | пройден |
| 0,23 | results.test.ts · the cell budget also bounds empty rows | в названии, если есть | публичное представление результата и приватные данные | 8 | 8 | пройден |
| 0,13 | results.test.ts · the cell budget also bounds empty columns | в названии, если есть | публичное представление результата и приватные данные | 8 | 8 | пройден |
| 0,48 | results.test.ts · the preview budget is returned on release, expiry and revocation | в названии, если есть | публичное представление результата и приватные данные | 8 | 8 | пройден |
| 0,10 | results.test.ts · leakSites reports only the matching channel | в названии, если есть | публичное представление результата и приватные данные | 8 | 8 | пройден |
| 0,19 | results.test.ts · leakSites finds UTF-8 markers inside a byte view only | в названии, если есть | публичное представление результата и приватные данные | 8 | 8 | пройден |
| 43,23 | sdk.test.ts · nested call cannot grant itself access | в названии, если есть | валидация SDK-вызова, права и потоки результата | 8 | 8 | пройден |
| 24,58 | sdk.test.ts · siblings released together share the last SDK call | в названии, если есть | валидация SDK-вызова, права и потоки результата | 8 | 8 | пройден |
| 25,62 | sdk.test.ts · allows an effect at the depth limit and refuses the next utility | в названии, если есть | валидация SDK-вызова, права и потоки результата | 9 | 9 | пройден |
| 9,58 | sdk.test.ts · SDK results expose only the permitted projection | в названии, если есть | валидация SDK-вызова, права и потоки результата | 8 | 8 | пройден |
| 180,93 | sdk.test.ts · compares through SFTP and copies only the operator-approved diff | в названии, если есть | Сравнение использует SFTP, перенос применяет подтверждённый diff к указанному получателю. | 8 | 8 | пройден |
| 36,70 | sdk.test.ts · routes file reads and a typed pipeline without cross-capability shortcuts | в названии, если есть | валидация SDK-вызова, права и потоки результата | 8 | 8 | пройден |
| 26,44 | sdk.test.ts · revocation at final preparation prevents handoff | в названии, если есть | валидация SDK-вызова, права и потоки результата | 8 | 8 | пройден |
| 60,17 | sdk.test.ts · an edited decision cannot switch the pinned SDK operation | в названии, если есть | валидация SDK-вызова, права и потоки результата | 8 | 8 | пройден |
| 25,62 | sdk.test.ts · compiled completion cannot reuse a reply owned by another invocation | в названии, если есть | валидация SDK-вызова, права и потоки результата | 8 | 8 | пройден |
| 78,22 | sdk.test.ts · SDK compare checks revision after remove when between reads | remove / between | валидация SDK-вызова, права и потоки результата | 8 | 8 | пройден |
| 75,77 | sdk.test.ts · SDK compare checks revision after update when between reads | update / between | валидация SDK-вызова, права и потоки результата | 8 | 8 | пройден |
| 109,89 | sdk.test.ts · SDK compare checks revision after remove when waiting reads | remove / waiting | валидация SDK-вызова, права и потоки результата | 8 | 8 | пройден |
| 108,84 | sdk.test.ts · SDK compare checks revision after update when waiting reads | update / waiting | валидация SDK-вызова, права и потоки результата | 8 | 8 | пройден |
| 233,93 | sdk.test.ts · only the originating SDK recipient sees comparison metadata (equal=false) | false | валидация SDK-вызова, права и потоки результата | 8 | 8 | пройден |
| 228,09 | sdk.test.ts · only the originating SDK recipient sees comparison metadata (equal=true) | true | валидация SDK-вызова, права и потоки результата | 8 | 8 | пройден |
| 35,30 | sdk.test.ts · parallel duplicates for one recipient receive the output and later replay receives status | в названии, если есть | валидация SDK-вызова, права и потоки результата | 8 | 8 | пройден |
| 58,75 | sdk.test.ts · pipeline cannot replace the reviewed list of stages by editing args | в названии, если есть | валидация SDK-вызова, права и потоки результата | 8 | 8 | пройден |
| 5,51 | session.test.ts · A B revoke regrant | в названии, если есть | состояние сессии, чат, права и завершение | 10 | 10 | пройден |
| 0,65 | session.test.ts · session close waits for cleanup registered after chat close and reports its error | в названии, если есть | состояние сессии, чат, права и завершение | 8 | 8 | пройден |
| 1,59 | session.test.ts · container decisions follow the chat, server and container instance | в названии, если есть | состояние сессии, чат, права и завершение | 8 | 8 | пройден |
| 0,87 | session.test.ts · only selected target IDs from the trusted registry can request approval | в названии, если есть | состояние сессии, чат, права и завершение | 8 | 8 | пройден |
| 1,07 | session.test.ts · rejects a container ID that is blank after trimming | blank after trimming | состояние сессии, чат, права и завершение | 8 | 8 | пройден |
| 0,36 | session.test.ts · rejects a container ID that is longer than 256 characters | longer than 256 characters | состояние сессии, чат, права и завершение | 8 | 8 | пройден |
| 0,66 | session.test.ts · revoking a server clears its decisions and settles all pending callers | в названии, если есть | состояние сессии, чат, права и завершение | 8 | 8 | пройден |
| 3,46 | session.test.ts · a container request expires without retaining a decision | в названии, если есть | состояние сессии, чат, права и завершение | 8 | 8 | пройден |
| 4,34 | sftp.test.ts · SFTP reports create with 0 write packets | create / 0 | ограничения доступа, чтение и перенос файлов по SFTP | 9 | 9 | пройден |
| 0,93 | sftp.test.ts · SFTP reports root-create with 0 write packets | root-create / 0 | ограничения доступа, чтение и перенос файлов по SFTP | 9 | 9 | пройден |
| 0,80 | sftp.test.ts · SFTP reports root-write with 1 write packets | root-write / 1 | ограничения доступа, чтение и перенос файлов по SFTP | 9 | 9 | пройден |
| 0,83 | sftp.test.ts · SFTP reports conflict with 1 write packets | conflict / 1 | ограничения доступа, чтение и перенос файлов по SFTP | 9 | 9 | пройден |
| 0,55 | sftp.test.ts · SFTP reports revoke-write with 1 write packets | revoke-write / 1 | ограничения доступа, чтение и перенос файлов по SFTP | 10 | 10 | пройден |
| 3,28 | sftp.test.ts · SFTP reports disconnect-write with 1 write packets | disconnect-write / 1 | ограничения доступа, чтение и перенос файлов по SFTP | 9 | 9 | пройден |
| 0,95 | sftp.test.ts · SFTP reports rename with 1 write packets | rename / 1 | ограничения доступа, чтение и перенос файлов по SFTP | 9 | 9 | пройден |
| 37,19 | sftp.test.ts · SFTP discards bytes after grant-on-open and closes the handle | grant-on-open | ограничения доступа, чтение и перенос файлов по SFTP | 9 | 9 | пройден |
| 26,79 | sftp.test.ts · SFTP discards bytes after peer-root-on-open and closes the handle | peer-root-on-open | ограничения доступа, чтение и перенос файлов по SFTP | 9 | 9 | пройден |
| 28,58 | sftp.test.ts · SFTP discards bytes after root-on-data and closes the handle | root-on-data | ограничения доступа, чтение и перенос файлов по SFTP | 9 | 9 | пройден |
| 27,00 | sftp.test.ts · SFTP discards bytes after root-on-close and closes the handle | root-on-close | ограничения доступа, чтение и перенос файлов по SFTP | 9 | 9 | пройден |
| 27,24 | sftp.test.ts · SFTP discards bytes after empty-on-close and closes the handle | empty-on-close | ограничения доступа, чтение и перенос файлов по SFTP | 9 | 9 | пройден |
| 26,67 | sftp.test.ts · SFTP discards bytes after root-after-read and closes the handle | root-after-read | ограничения доступа, чтение и перенос файлов по SFTP | 9 | 9 | пройден |
| 11,97 | ssh-output.test.ts · startCommand passes with space.log as one tail path on POSIX sh | with space.log | аргументы SSH, границы вывода и код возврата | 8 | 8 | пройден |
| 5,35 | ssh-output.test.ts · startCommand passes single'quote.log as one tail path on POSIX sh | single'quote.log | аргументы SSH, границы вывода и код возврата | 8 | 8 | пройден |
| 5,46 | ssh-output.test.ts · startCommand passes -n.log as one tail path on POSIX sh | -n.log | аргументы SSH, границы вывода и код возврата | 8 | 8 | пройден |
| 5,03 | ssh-output.test.ts · startCommand passes log; printf unexpected as one tail path on POSIX sh | log; printf unexpected | аргументы SSH, границы вывода и код возврата | 8 | 8 | пройден |
| 2,30 | ssh-output.test.ts · startCommand refuses another target before launch | another target | аргументы SSH, границы вывода и код возврата | 9 | 9 | пройден |
| 2,10 | ssh-output.test.ts · startCommand refuses another route before launch | another route | аргументы SSH, границы вывода и код возврата | 9 | 9 | пройден |
| 1,92 | ssh-output.test.ts · startCommand refuses an extra parameter before launch | an extra parameter | аргументы SSH, границы вывода и код возврата | 9 | 9 | пройден |
| 2,34 | ssh-output.test.ts · startCommand refuses a missing argument separator before launch | a missing argument separator | аргументы SSH, границы вывода и код возврата | 9 | 9 | пройден |
| 4,03 | ssh-output.test.ts · startCommand labels both streams for private delivery | private | аргументы SSH, границы вывода и код возврата | 10 | 10 | пройден |
| 2,52 | ssh-output.test.ts · startCommand labels both streams for agent delivery | agent | аргументы SSH, границы вывода и код возврата | 8 | 8 | пройден |
| 3,64 | ssh-output.test.ts · free command classifies streams for agent with classifier=false | agent / false | аргументы SSH, границы вывода и код возврата | 8 | 8 | пройден |
| 2,38 | ssh-output.test.ts · free command classifies streams for agent with classifier=true | agent / true | аргументы SSH, границы вывода и код возврата | 8 | 8 | пройден |
| 2,28 | ssh-output.test.ts · free command classifies streams for private with classifier=true | private / true | аргументы SSH, границы вывода и код возврата | 10 | 10 | пройден |
| 2,78 | ssh-output.test.ts · revocation after exit 7 preserves the result until close | в названии, если есть | аргументы SSH, границы вывода и код возврата | 8 | 8 | пройден |
| 3,11 | ssh-output.test.ts · split UTF-8 stays intact and the two streams drain before publishing exit 7 | в названии, если есть | аргументы SSH, границы вывода и код возврата | 8 | 8 | пройден |
| 2,59 | ssh-output.test.ts · overflow is reported and the combined output stays bounded | в названии, если есть | аргументы SSH, границы вывода и код возврата | 8 | 8 | пройден |
| 20,41 | ssh-output.test.ts · timeout requests process stop and waits for close before releasing diagnostics | в названии, если есть | аргументы SSH, границы вывода и код возврата | 8 | 8 | пройден |
| 36,41 | ssh-output.test.ts · timeout leaves no live local process | в названии, если есть | аргументы SSH, границы вывода и код возврата | 8 | 8 | пройден |
| 3,17 | ssh-output.test.ts · an ENOENT on the local launch port is a proven spawn failure | в названии, если есть | аргументы SSH, границы вывода и код возврата | 9 | 9 | пройден |
| 24,45 | ssh-target.test.ts · wildcard is not enrollment | в названии, если есть | разрешение SSH-настроек и стабильность маршрута | 9 | 9 | пройден |
| 44,35 | ssh-target.test.ts · closing the chat stops SSH and waits for close before releasing its descriptors | в названии, если есть | разрешение SSH-настроек и стабильность маршрута | 9 | 9 | пройден |
| 36,13 | ssh-target.test.ts · ambiguous local diagnostics leave SSH exit 255 unknown | в названии, если есть | разрешение SSH-настроек и стабильность маршрута | 9 | 9 | пройден |
| 2,31 | ssh-target.test.ts · rejects a targets.json with malformed JSON during profile loading | в названии, если есть | разрешение SSH-настроек и стабильность маршрута | 9 | 9 | пройден |
| 2,06 | ssh-target.test.ts · rejects a targets.json with invalid schema during profile loading | в названии, если есть | разрешение SSH-настроек и стабильность маршрута | 9 | 9 | пройден |
| 1,51 | ssh-target.test.ts · rejects a targets.json with duplicate ID during profile loading | в названии, если есть | разрешение SSH-настроек и стабильность маршрута | 9 | 9 | пройден |
| 1,54 | ssh-target.test.ts · rejects a symbolic link at targets.json | в названии, если есть | разрешение SSH-настроек и стабильность маршрута | 9 | 9 | пройден |
| 1,62 | ssh-target.test.ts · rejects a hard link at targets.json | в названии, если есть | разрешение SSH-настроек и стабильность маршрута | 9 | 9 | пройден |
| 11,21 | ssh-target.test.ts · refuses an Include using a file link before ssh -G | в названии, если есть | разрешение SSH-настроек и стабильность маршрута | 9 | 9 | пройден |
| 10,56 | ssh-target.test.ts · refuses an Include using a directory link before ssh -G | в названии, если есть | разрешение SSH-настроек и стабильность маршрута | 9 | 9 | пройден |
| 12,58 | ssh-target.test.ts · refuses an Include using a absolute path before ssh -G | в названии, если есть | разрешение SSH-настроек и стабильность маршрута | 9 | 9 | пройден |
| 13,17 | ssh-target.test.ts · refuses an Include using a parent path before ssh -G | в названии, если есть | разрешение SSH-настроек и стабильность маршрута | 9 | 9 | пройден |
| 39,20 | ssh-target.test.ts · a port change after the approval prompt invalidates consent | в названии, если есть | разрешение SSH-настроек и стабильность маршрута | 9 | 9 | пройден |
| 10,86 | ssh-target.test.ts · rejects an executable directive in a nested Include before ssh -G | в названии, если есть | разрешение SSH-настроек и стабильность маршрута | 9 | 9 | пройден |
| 15,50 | ssh-target.test.ts · free-form SSH does not offer an override for a denied container ID | в названии, если есть | разрешение SSH-настроек и стабильность маршрута | 9 | 9 | пройден |
| 13,59 | template-grants.test.ts · a private registry restores only the approved template | в названии, если есть | хранение, область действия и отзыв разрешений шаблонов | 10 | 10 | пройден |
| 2,59 | template-grants.test.ts · rejects a registry backed by symlink | symlink | хранение, область действия и отзыв разрешений шаблонов | 10 | 10 | пройден |
| 1,01 | template-grants.test.ts · rejects a registry backed by plugins | plugins | хранение, область действия и отзыв разрешений шаблонов | 8 | 8 | пройден |
| 1,03 | template-grants.test.ts · rejects a registry backed by permissive directory | permissive directory | хранение, область действия и отзыв разрешений шаблонов | 8 | 8 | пройден |
| 1,24 | template-grants.test.ts · rejects a registry backed by damaged file | damaged file | хранение, область действия и отзыв разрешений шаблонов | 8 | 8 | пройден |
| 1,22 | template-grants.test.ts · rejects a registry backed by duplicate version | duplicate version | хранение, область действия и отзыв разрешений шаблонов | 8 | 8 | пройден |
| 1,16 | template-grants.test.ts · rejects a registry backed by duplicate keys | duplicate keys | хранение, область действия и отзыв разрешений шаблонов | 8 | 8 | пройден |
| 141,01 | tool-races.test.ts · one operation for two waiting RPCs | в названии, если есть | Два ожидающих RPC получают итог одной операции без повторного побочного эффекта. | 9 | 9 | пройден |
| 126,05 | tool-races.test.ts · after consent on the journal barrier, second recipient remains: false | false | гонки вызова, отзыва, подготовки и публикации результата | 9 | 9 | пройден |
| 123,39 | tool-races.test.ts · after consent on the journal barrier, second recipient remains: true | true | гонки вызова, отзыва, подготовки и публикации результата | 9 | 9 | пройден |
| 8,67 | tool-races.test.ts · withdrawal before the item cancels the wait even if the item arrives later | в названии, если есть | гонки вызова, отзыва, подготовки и публикации результата | 9 | 9 | пройден |
| 176,56 | tool-races.test.ts · execution keeps the revised target when switching chats, withdrawn after start: false | false | гонки вызова, отзыва, подготовки и публикации результата | 9 | 9 | пройден |
| 174,79 | tool-races.test.ts · execution keeps the revised target when switching chats, withdrawn after start: true | true | гонки вызова, отзыва, подготовки и публикации результата | 9 | 9 | пройден |
| 70,64 | tool-races.test.ts · development handoff holds RPC authority until transfer (withdrawn: false) | false | гонки вызова, отзыва, подготовки и публикации результата | 9 | 9 | пройден |
| 66,30 | tool-races.test.ts · development handoff holds RPC authority until transfer (withdrawn: true) | true | гонки вызова, отзыва, подготовки и публикации результата | 9 | 9 | пройден |
| 107,57 | turns.test.ts · reconciles events preceding turn start and reconnect | в названии, если есть | очередь ходов, отмена и привязка к чату | 8 | 8 | пройден |
| 53,33 | turns.test.ts · detaches failed recovery before awaiting cleanup | в названии, если есть | очередь ходов, отмена и привязка к чату | 9 | 9 | пройден |
| 51,60 | turns.test.ts · disconnects after 129 early events of length 1 exceed the buffer | 129 / 1 | очередь ходов, отмена и привязка к чату | 8 | 8 | пройден |
| 50,24 | turns.test.ts · disconnects after 33 early events of length 32768 exceed the buffer | 33 / 32768 | очередь ходов, отмена и привязка к чату | 8 | 8 | пройден |
| 1,30 | turns.test.ts · keeps the old projection when saved resume is unsupported | в названии, если есть | очередь ходов, отмена и привязка к чату | 8 | 8 | пройден |
| 0,65 | turns.test.ts · waits for a pending connection to be released when its chat closes | в названии, если есть | очередь ходов, отмена и привязка к чату | 8 | 8 | пройден |
| 0,70 | turns.test.ts · does not start a diagnostic turn without selected servers or after revocation during open | в названии, если есть | очередь ходов, отмена и привязка к чату | 8 | 8 | пройден |
| 0,70 | turns.test.ts · opens a fresh diagnostic context on the next explicit send after a server change | в названии, если есть | очередь ходов, отмена и привязка к чату | 8 | 8 | пройден |
| 815,00 | Подготовка runner | unit | Снимок разрешённых файлов, один docker run, установка pnpm из офлайн-кэша, для GUI старт Xvfb | 8 | 8 | пройден |
| 110,00 | Завершение runner | unit | Выход из контейнера, удаление tmpfs и снимка Make, для GUI остановка Xvfb | 8 | 8 | пройден |
| 1 344,26 | Сбор тестов | unit | Регистрация и проверка списка по исходным файлам | 8 | 6 | пройден |
| 4 399,75 | Расходы Vitest вне случаев | unit | Запуск CLI и worker, загрузка и трансформация модулей, переключение файлов и вывод JSON | 6 | 6 | пройден |
| 22 953,42 | Vitest wall | unit | Процесс целиком, включая worker, загрузку, хуки и запись JSON | 6 | 6 | пройден |

**Итого 18,554 с по тестам и командам. Настенное время 25,253 с.**

## Контракты Node.js

Проверяют границы импортов и сборки, выходные файлы, выбор тестов и машиночитаемые контракты контроллера. В полном прогоне работают в образе topology с Compose без Docker-сокета. Критичность 9/10.

| Время, мс | Тест или этап | Вариант | Что проверяется или выполняется | Критичность | Необходимость | Результат |
| ---: | --- | --- | --- | ---: | ---: | --- |
| 667,05 | build.test.mjs · build boundaries | Node-контракт | запрещённые зависимости и границы слоёв сборки | 8 | 8 | пройден |
| 497,05 | build.test.mjs · renderer cannot acquire Node globals through a Vite type import | Node-контракт | запрещённые зависимости и границы слоёв сборки | 8 | 8 | пройден |
| 122,28 | build.test.mjs · domain cannot add the DOM library through a reference directive | Node-контракт | запрещённые зависимости и границы слоёв сборки | 8 | 8 | пройден |
| 144,54 | build.test.mjs · a standalone file in an unknown layer cannot import main | Node-контракт | запрещённые зависимости и границы слоёв сборки | 9 | 9 | пройден |
| 20,55 | control.test.mjs · fail closed and preserve both failures | Node-контракт | допуск Docker, расчёт топологии, восстановление и отказ стенда | 9 | 9 | пройден |
| 2,46 | control.test.mjs · integration CLI checks selection and reports missing cases | Node-контракт | допуск Docker, расчёт топологии, восстановление и отказ стенда | 9 | 9 | пройден |
| 4,36 | control.test.mjs · one project covers the registry and restores between ordered scenarios | Node-контракт | допуск Docker, расчёт топологии, восстановление и отказ стенда | 9 | 9 | пройден |
| 1,66 | control.test.mjs · reject a resolver image that differs from the prepared ID | Node-контракт | допуск Docker, расчёт топологии, восстановление и отказ стенда | 9 | 9 | пройден |
| 15,67 | control.test.mjs · shared runtime keeps Docker container identities and reuses observation channels | Node-контракт | допуск Docker, расчёт топологии, восстановление и отказ стенда | 9 | 9 | пройден |
| 53,99 | control.test.mjs · observer rejects unexpected file types and parents while preserving binary reads | Node-контракт | допуск Docker, расчёт топологии, восстановление и отказ стенда | 9 | 9 | пройден |
| 50,32 | control.test.mjs · readiness accepts a signal, expires and stops on cancellation | Node-контракт | допуск Docker, расчёт топологии, восстановление и отказ стенда | 9 | 9 | пройден |
| 101,26 | docs.test.mjs · documentation links resolve and form a navigable tree | Node-контракт | относительные ссылки, якоря и достижимость документов | 6 | 6 | пройден |
| 2 144,38 | engine-controller.test.mjs · Docker timeout and abort stop a CLI ignoring SIGTERM | Node-контракт | локальный Docker, ID образа и проверка входов | 8 | 8 | пройден |
| 1,73 | lifecycle.test.mjs · source edits are visible with the prepared images, but a changed lockfile is rejected | Node-контракт | контракт квитанций успеха, ошибок и очистки прогона | 9 | 9 | пройден |
| 0,76 | lifecycle.test.mjs · lifecycle keeps concurrent runs independent and cleans successful and negative runs | Node-контракт | контракт квитанций успеха, ошибок и очистки прогона | 9 | 9 | пройден |
| 2,76 | lifecycle.test.mjs · lifecycle rejects damaged reports | Node-контракт | контракт квитанций успеха, ошибок и очистки прогона | 9 | 9 | пройден |
| 4,42 | outputs.test.mjs · main build contains its CommonJS entry | Node-контракт | фактические выходные файлы Vite и внешние зависимости | 8 | 8 | пройден |
| 6,16 | outputs.test.mjs · preload build contains one CommonJS chunk with only electron external | Node-контракт | фактические выходные файлы Vite и внешние зависимости | 8 | 8 | пройден |
| 103,58 | outputs.test.mjs · renderer HTML loads local chunks without Node or Electron dependencies | Node-контракт | фактические выходные файлы Vite и внешние зависимости | 8 | 8 | пройден |
| 2,54 | parallel.test.mjs · parallel acceptance reports require completion and cleanup | Node-контракт | контракт завершения и изоляции параллельных проектов | 8 | 8 | пройден |
| 4,37 | ssh-ready.test.mjs · test-prod | Node-контракт | подготовка SSH, доверие и квитанции изоляции | 8 | 8 | пройден |
| 1,01 | ssh-ready.test.mjs · test-prod, test-stage | Node-контракт | подготовка SSH, доверие и квитанции изоляции | 8 | 8 | пройден |
| 7,33 | ssh-ready.test.mjs · trust before first login | Node-контракт | подготовка SSH, доверие и квитанции изоляции | 8 | 8 | пройден |
| 750,24 | topology.test.mjs · no host reachability | Node-контракт | Compose, изоляция сети, томов и разрешённых входов | 9 | 9 | пройден |
| 138,13 | topology.test.mjs · paths mounts the server-1 log volume at exactly two paths on server-1 | Node-контракт | Compose, изоляция сети, томов и разрешённых входов | 9 | 9 | пройден |
| 8,96 | topology.test.mjs · workspace mounts expose only allowlisted regular files for reading | Node-контракт | Compose, изоляция сети, томов и разрешённых входов | 9 | 9 | пройден |
| 1,46 | topology.test.mjs · workspace mounts reject plugins/nested/.env before returning a list | Node-контракт | Compose, изоляция сети, томов и разрешённых входов | 9 | 9 | пройден |
| 1,20 | topology.test.mjs · workspace mounts reject src/nested/.env before returning a list | Node-контракт | Compose, изоляция сети, томов и разрешённых входов | 9 | 9 | пройден |
| 120,70 | topology.test.mjs · sessions uses only SSH services | Node-контракт | Compose, изоляция сети, томов и разрешённых входов | 9 | 9 | пройден |
| 121,40 | topology.test.mjs · reopen uses only SSH services | Node-контракт | Compose, изоляция сети, томов и разрешённых входов | 9 | 9 | пройден |
| 1 524,41 | verify.test.mjs · no green on missing suite or case | Node-контракт | выбор, покрытие и полнота отчёта verify | 9 | 9 | пройден |
| 1,07 | verify.test.mjs · verification routes only the explicit selection before starting work | Node-контракт | выбор, покрытие и полнота отчёта verify | 9 | 9 | пройден |
| 0,41 | verify.test.mjs · Playwright selects concrete files and complete test titles | Node-контракт | выбор, покрытие и полнота отчёта verify | 9 | 9 | пройден |
| 86,93 | verify.test.mjs · full report measures phases including overlapping work and cleanup | Node-контракт | выбор, покрытие и полнота отчёта verify | 9 | 9 | пройден |
| 952,00 | Подготовка runner | contracts | Снимок разрешённых файлов, один docker run, установка pnpm из офлайн-кэша, для GUI старт Xvfb | 8 | 8 | пройден |
| 132,00 | Завершение runner | contracts | Выход из контейнера, удаление tmpfs и снимка Make, для GUI остановка Xvfb | 8 | 8 | пройден |
| 619,68 | topology.test.mjs · no host reachability | make check-topology · повтор | Compose, изоляция сети, томов и разрешённых входов | 9 | 6 | пройден |
| 116,02 | topology.test.mjs · paths mounts the server-1 log volume at exactly two paths on server-1 | make check-topology · повтор | Compose, изоляция сети, томов и разрешённых входов | 9 | 6 | пройден |
| 7,50 | topology.test.mjs · workspace mounts expose only allowlisted regular files for reading | make check-topology · повтор | Compose, изоляция сети, томов и разрешённых входов | 9 | 6 | пройден |
| 1,44 | topology.test.mjs · workspace mounts reject plugins/nested/.env before returning a list | make check-topology · повтор | Compose, изоляция сети, томов и разрешённых входов | 9 | 6 | пройден |
| 1,14 | topology.test.mjs · workspace mounts reject src/nested/.env before returning a list | make check-topology · повтор | Compose, изоляция сети, томов и разрешённых входов | 9 | 6 | пройден |
| 104,05 | topology.test.mjs · sessions uses only SSH services | make check-topology · повтор | Compose, изоляция сети, томов и разрешённых входов | 9 | 6 | пройден |
| 95,45 | topology.test.mjs · reopen uses only SSH services | make check-topology · повтор | Compose, изоляция сети, томов и разрешённых входов | 9 | 6 | пройден |
| 1 940,00 | Отдельный runner topology | make check-topology | Снимок, запуск offline, установка, контракты Compose, удаление контейнера и tmpfs | 8 | 8 | пройден |

**Итого 7,660 с по тестам и командам. Настенное время 5,289 с.**

## Компонентные тесты UI

Vitest запускает React в jsdom. Тесты проверяют состояние компонентов, фокус, ввод и ответы IPC через заглушки. Исполняются в полном прогоне и при целевой проверке UI. Критичность 8/10.

| Время, мс | Тест или этап | Вариант | Что проверяется или выполняется | Критичность | Необходимость | Результат |
| ---: | --- | --- | --- | ---: | ---: | --- |
| 65,56 | approval.test.tsx · three different decisions | в названии, если есть | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 7,96 | approval.test.tsx · a rejected reply allows correction or cancellation while the form lives | в названии, если есть | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 62,24 | chat.test.tsx · draft and late replies stay with A | в названии, если есть | переключение чатов, серверов и черновиков | 8 | 8 | пройден |
| 27,40 | chat.test.tsx · Enter sends once and a rejected send preserves the text | в названии, если есть | переключение чатов, серверов и черновиков | 8 | 8 | пройден |
| 47,66 | chat.test.tsx · rereads after invalidation, ignores stale snapshots and drops closed drafts | в названии, если есть | переключение чатов, серверов и черновиков | 9 | 9 | пройден |
| 10,13 | chat.test.tsx · retries reading without a session mutation and preserves the draft | в названии, если есть | переключение чатов, серверов и черновиков | 8 | 8 | пройден |
| 13,40 | chat.test.tsx · a late create response does not replace a manual selection | в названии, если есть | переключение чатов, серверов и черновиков | 8 | 8 | пройден |
| 9,42 | chat.test.tsx · a disconnected historical turn does not indicate waiting | в названии, если есть | переключение чатов, серверов и черновиков | 8 | 8 | пройден |
| 50,40 | compare.test.tsx · the visible arrow is the write destination | в названии, если есть | сравнение файлов, получатель, подтверждение и защита от устаревшей записи | 8 | 8 | пройден |
| 105,48 | console.test.tsx · console filters the display and replays text without applying operations | в названии, если есть | история и состояние консоли | 8 | 8 | пройден |
| 95,28 | plugins.test.tsx · draft survives navigation without executing | в названии, если есть | интерфейс каталога, черновиков и плагинов | 8 | 8 | пройден |
| 87,98 | shell.test.tsx · keyboard shell and modal focus | в названии, если есть | навигация и работа оболочки IDE | 8 | 8 | пройден |
| 5,69 | shell.test.tsx · closing a dialog can restore focus when its opener was removed | в названии, если есть | навигация и работа оболочки IDE | 8 | 8 | пройден |
| 20,44 | shell.test.tsx · chat selection uses identity when titles are identical | в названии, если есть | навигация и работа оболочки IDE | 8 | 8 | пройден |
| 835,00 | Подготовка runner | ui | Снимок разрешённых файлов, один docker run, установка pnpm из офлайн-кэша, для GUI старт Xvfb | 8 | 8 | пройден |
| 118,00 | Завершение runner | ui | Выход из контейнера, удаление tmpfs и снимка Make, для GUI остановка Xvfb | 8 | 8 | пройден |
| 1 241,76 | Сбор тестов | ui | Регистрация и проверка списка по исходным файлам | 8 | 6 | пройден |
| 1 241,64 | Vitest wall | ui | Процесс целиком, включая worker, загрузку, хуки и запись JSON | 6 | 6 | пройден |

**Итого 0,609 с по тестам и командам. Настенное время 3,462 с.**

## Codex · схема, App Server и QEMU

Probe-образ проверяет закреплённую схему CLI. Vitest проверяет запуск App Server и ошибки, в том числе с синтетическим провайдером. QEMU проверяет границы гостя отдельно для приложения, потомка и режима разработки. Критичность 10/10.

Генерация схемы использует временный каталог. Vitest создаёт отдельные профили App Server и закрывает процессы по окончании кейсов. QEMU создаёт дочерний образ, запускает один контейнер без сети, компилирует гостевой сценарий, собирает initramfs, загружает Linux и завершает гостя через poweroff. Docker удаляет контейнер при выходе, затем контроллер убирает временный образ.

| Время, мс | Тест или этап | Вариант | Что проверяется или выполняется | Критичность | Необходимость | Результат |
| ---: | --- | --- | --- | ---: | ---: | --- |
| 169,14 | codex-isolation.test.ts · real App Server verifies the clean configuration and requires login | в названии, если есть | изоляция, запуск, учётная запись, профиль и завершение App Server | 9 | 9 | пройден |
| 208,39 | codex-isolation.test.ts · opt-in local App Server uses the supplied profile and requires ChatGPT login | в названии, если есть | изоляция, запуск, учётная запись, профиль и завершение App Server | 9 | 9 | пройден |
| 164,01 | codex-isolation.test.ts · local diagnosis opens a tools-only thread with a configured MCP and hooks | в названии, если есть | изоляция, запуск, учётная запись, профиль и завершение App Server | 9 | 9 | пройден |
| 194,52 | codex-isolation.test.ts · releases the profile when App Server exits between RPCs | в названии, если есть | изоляция, запуск, учётная запись, профиль и завершение App Server | 9 | 9 | пройден |
| 152,48 | codex-isolation.test.ts · a corrupt frame between RPCs closes the still-running App Server | в названии, если есть | изоляция, запуск, учётная запись, профиль и завершение App Server | 9 | 9 | пройден |
| 226,53 | codex-isolation.test.ts · adapter checks the real thread before the first synthetic provider payload | в названии, если есть | изоляция, запуск, учётная запись, профиль и завершение App Server | 9 | 9 | пройден |
| 2,39 | codex-isolation.test.ts · rejects unavailable launchers before starting App Server | в названии, если есть | изоляция, запуск, учётная запись, профиль и завершение App Server | 9 | 9 | пройден |
| 8,61 | codex-isolation.test.ts · tracks a failed profile removal during prepare without masking ISOLATION_UNVERIFIED | prepare / ISOLATION_UNVERIFIED | изоляция, запуск, учётная запись, профиль и завершение App Server | 9 | 9 | пройден |
| 3,19 | codex-isolation.test.ts · tracks a failed profile removal during start without masking ISOLATION_UNVERIFIED | start / ISOLATION_UNVERIFIED | изоляция, запуск, учётная запись, профиль и завершение App Server | 9 | 9 | пройден |
| 48,75 | codex-isolation.test.ts · tracks a failed profile removal during initialize without masking POLICY_UNVERIFIED | initialize / POLICY_UNVERIFIED | изоляция, запуск, учётная запись, профиль и завершение App Server | 9 | 9 | пройден |
| 6,52 | codex-isolation.test.ts · uses the production factory and checks the real preflight argv | в названии, если есть | изоляция, запуск, учётная запись, профиль и завершение App Server | 9 | 9 | пройден |
| 811,00 | Подготовка runner | codex-isolation | Снимок разрешённых файлов, один docker run, установка pnpm из офлайн-кэша, для GUI старт Xvfb | 8 | 8 | пройден |
| 105,00 | Завершение runner | codex-isolation | Выход из контейнера, удаление tmpfs и снимка Make, для GUI остановка Xvfb | 8 | 8 | пройден |
| 733,44 | Сбор тестов | codex-isolation | Регистрация и проверка списка по исходным файлам | 8 | 6 | пройден |
| 1 830,54 | Vitest wall | codex-isolation | Процесс целиком, включая worker, загрузку, хуки и запись JSON | 6 | 6 | пройден |
| 822,00 | Подготовка runner | codex | Снимок разрешённых файлов, один docker run, установка pnpm из офлайн-кэша, для GUI старт Xvfb | 8 | 8 | пройден |
| 138,00 | Завершение runner | codex | Выход из контейнера, удаление tmpfs и снимка Make, для GUI остановка Xvfb | 8 | 8 | пройден |
| 875,95 | codex-contract.mjs · Контракт версии и сгенерированных типов | CLI v0.179.0 | Генерация схемы, компиляция примеров RPC, запрет dynamicTools в thread/resume | 9 | 9 | пройден |
| 34 206,00 | T30_GUEST_RESULT=0 | QEMU | Снимок исходников, дочерний образ, офлайн-установка, загрузка гостя, проверки и удаление временного образа | 10 | 10 | пройден |
| 13,85 | Docker QEMU | image | Проверка наличия или удаление дочернего образа | 8 | 8 | пройден |
| 299,84 | Docker QEMU | build | Сборка дочернего образа со снимком проекта | 8 | 8 | пройден |
| 2 610,53 | Гостевая фаза | production account gate and guest preparation | Создание синтетического профиля и сервера, штатная фабрика требует авторизацию | 10 | 10 | пройден |
| 1 224,52 | Гостевая фаза | App Server boundary | Файловая и сетевая границы реального App Server | 10 | 10 | пройден |
| 835,31 | Гостевая фаза | descendant boundary | Проверка ограничений дочернего процесса App Server | 10 | 10 | пройден |
| 3 897,42 | Гостевая фаза | synthetic provider route and diagnostic shutdown | Только контрольное соединение достигает провайдера, диагностический процесс закрывается | 10 | 10 | пройден |
| 1 441,00 | Гостевая фаза | development boundary | Файлы соседних черновиков и личные профили недоступны агенту разработки | 10 | 10 | пройден |
| 10,53 | Гостевая фаза | guest cleanup | Закрытие портов и удаление временного каталога гостя | 8 | 8 | пройден |
| 33 776,62 | Docker QEMU | run | Один контейнер с компиляцией, подготовкой initramfs, загрузкой гостя и завершением | 8 | 8 | пройден |
| 16,84 | Docker QEMU | image | Проверка наличия или удаление дочернего образа | 8 | 8 | пройден |

**Итого 12,069 с по тестам и командам. Настенное время 39,570 с.**

## Интеграционные сценарии OpenSSH и SFTP

Запускаются через integration.mjs в одном проекте Compose. Тесты связывают политики IDE с реальными эффектами и независимым наблюдением на сервере. Критичность 10/10.

Один Compose-проект поднимает runner и до двух SSH-серверов во внутренней сети с отдельными томами. Между сценариями контроллер закрывает наблюдателей, восстанавливает фикстуры и проверяет начальное состояние. При сохранении топологии ключи и слушатели SSH могут переиспользоваться. Смена числа узлов, проверка доверия и завершение reopen требуют повторной подготовки. Варианты доверия, SFTP и pipeline сбрасывают нужные фикстуры внутри сценария. Строки case включают Compose exec, отдельные случаи используют время Node.js. При очистке выполняются Compose down с томами, проверка отсутствия ресурсов по метке проекта и удаление снимка.

| Время, мс | Тест или этап | Вариант | Что проверяется или выполняется | Критичность | Необходимость | Результат |
| ---: | --- | --- | --- | ---: | ---: | --- |
| 7,02 | environment.test.ts · runner has isolated writable directories and read-only workspace inputs | environment | UID/GID, доступные временные каталоги и запрет записи в workspace | 9 | 9 | пройден |
| 444,45 | ssh-ready.test.ts · runner separates marked SSH actions from readiness probes | ready-one | Различие пробы готовности и помеченного выполнения. один сервер | 10 | 10 | пройден |
| 464,74 | ssh-ready.test.ts · runner separates marked SSH actions from readiness probes | ready-two | Различие пробы готовности и помеченного выполнения. два сервера | 10 | 10 | пройден |
| 308,39 | ssh-trust.test.ts · hostname honors the enrolled server and leaves trust files unchanged | ssh-trust / trusted | Доверенный запуск или отказ до запуска, соответствие аудита, known_hosts и authorized_keys. Ключ хоста совпадает, сервер исполняет hostname один раз. | 10 | 10 | пройден |
| 172,84 | ssh-trust.test.ts · hostname honors the enrolled server and leaves trust files unchanged | ssh-trust / missing | Доверенный запуск или отказ до запуска, соответствие аудита, known_hosts и authorized_keys. Нет записи known_hosts, запусков нет. | 10 | 10 | пройден |
| 173,63 | ssh-trust.test.ts · hostname honors the enrolled server and leaves trust files unchanged | ssh-trust / replaced | Доверенный запуск или отказ до запуска, соответствие аудита, known_hosts и authorized_keys. Подменён ключ сервера, запусков нет. | 10 | 10 | пройден |
| 244,27 | ssh-trust.test.ts · hostname honors the enrolled server and leaves trust files unchanged | ssh-trust / bad-client | Доверенный запуск или отказ до запуска, соответствие аудита, known_hosts и authorized_keys. Сервер отклоняет клиентскую аутентификацию, запусков нет. | 10 | 10 | пройден |
| 44,43 | ssh-exec.test.ts · drop after durable append on the substituted transport | ssh-exec / streams | SSH транспорт, код выхода и классификация результата относительно записи на сервере. Раздельный вывод, код выхода и правила согласия для набора SSH. | 10 | 10 | пройден |
| 13,92 | ssh-exec.test.ts · a remote SSH-looking stderr and exit 255 leave the write unknown | ssh-exec / streams | SSH транспорт, код выхода и классификация результата относительно записи на сервере. Раздельный вывод, код выхода и правила согласия для набора SSH. | 10 | 10 | пройден |
| 11,24 | ssh-exec.test.ts · a started command times out with TIMEOUT and replays only unknown | ssh-exec / streams | SSH транспорт, код выхода и классификация результата относительно записи на сервере. Раздельный вывод, код выхода и правила согласия для набора SSH. | 10 | 10 | пройден |
| 11,85 | ssh-exec.test.ts · editing hostname to whoami executes and records only the approved revision | ssh-exec / streams | SSH транспорт, код выхода и классификация результата относительно записи на сервере. Раздельный вывод, код выхода и правила согласия для набора SSH. | 10 | 10 | пройден |
| 4,03 | ssh-exec.test.ts · denial starts nothing | ssh-exec / streams | SSH транспорт, код выхода и классификация результата относительно записи на сервере. Раздельный вывод, код выхода и правила согласия для набора SSH. | 10 | 10 | пройден |
| 11,67 | ssh-exec.test.ts · a new call of the same script warns again and runs only if allowed | ssh-exec / streams | SSH транспорт, код выхода и классификация результата относительно записи на сервере. Раздельный вывод, код выхода и правила согласия для набора SSH. | 10 | 10 | пройден |
| 35,65 | ssh-exec.test.ts · a started program can return an OS permission error | ssh-exec / streams | SSH транспорт, код выхода и классификация результата относительно записи на сервере. Раздельный вывод, код выхода и правила согласия для набора SSH. | 10 | 10 | пройден |
| 10,63 | ssh-exec.test.ts · approval leaves unclassified command input and both streams private | ssh-exec / streams | SSH транспорт, код выхода и классификация результата относительно записи на сервере. Раздельный вывод, код выхода и правила согласия для набора SSH. | 10 | 10 | пройден |
| 11,26 | ssh-exec.test.ts · an absent local executable yields zero launches and zero audit entries | ssh-exec / streams | SSH транспорт, код выхода и классификация результата относительно записи на сервере. Раздельный вывод, код выхода и правила согласия для набора SSH. | 10 | 10 | пройден |
| 214,68 | ssh-exec.test.ts · ssh-exec fixture through the enrolled route | ssh-exec / streams | SSH транспорт, код выхода и классификация результата относительно записи на сервере. Раздельный вывод, код выхода и правила согласия для набора SSH. | 10 | 10 | пройден |
| 1 023,76 | ssh-exec.test.ts · ssh-exec fixture through the enrolled route | ssh-exec / drop | SSH транспорт, код выхода и классификация результата относительно записи на сервере. Связь рвётся после подтверждённой сервером записи. | 10 | 10 | пройден |
| 972,20 | ssh-exec.test.ts · ssh-exec fixture through the enrolled route | ssh-exec / timeout | SSH транспорт, код выхода и классификация результата относительно записи на сервере. Таймер срабатывает после барьера записи. повторный запуск исключён. | 10 | 10 | пройден |
| 859,57 | ssh-exec.test.ts · ssh-exec fixture through the enrolled route | ssh-exec / ambiguous | SSH транспорт, код выхода и классификация результата относительно записи на сервере. Код 255 и stderr, похожий на системный SSH. исход остаётся неизвестным. | 10 | 10 | пройден |
| 231,98 | ssh-exec.test.ts · ssh-exec fixture through the enrolled route | ssh-exec / permission | SSH транспорт, код выхода и классификация результата относительно записи на сервере. Удалённая программа получает отказ ОС. | 10 | 10 | пройден |
| 4 084,00 | paths.test.ts · same name is not the same file | paths | Одинаковое имя файла на двух узлах, доступ, запрещённые пути и журналы | 10 | 10 | пройден |
| 1 669,41 | sftp.test.ts · only the confirmed destination changes | sftp / cancel | Чтение/перенос по SSH, зафиксированные ревизии и изменение только подтверждённого файла. Оператор отменяет запись, оба файла сохраняются. | 10 | 10 | пройден |
| 2 706,20 | sftp.test.ts · only the confirmed destination changes | sftp / stale-source | Чтение/перенос по SSH, зафиксированные ревизии и изменение только подтверждённого файла. Изменение источника инвалидирует сравнение и запись. | 10 | 10 | пройден |
| 2 655,52 | sftp.test.ts · only the confirmed destination changes | sftp / stale-destination | Чтение/перенос по SSH, зафиксированные ревизии и изменение только подтверждённого файла. Изменение назначения инвалидирует сравнение и запись. | 10 | 10 | пройден |
| 1 673,07 | sftp.test.ts · only the confirmed destination changes | sftp / direction | Чтение/перенос по SSH, зафиксированные ревизии и изменение только подтверждённого файла. Перепутанное направление переноса отклоняется. | 10 | 10 | пройден |
| 13 756,70 | sftp.test.ts · only the confirmed destination changes | sftp / allow | Чтение/перенос по SSH, зафиксированные ревизии и изменение только подтверждённого файла. Только подтверждённый получатель меняется. | 10 | 10 | пройден |
| 305,30 | pipeline.test.ts · pipeline starts only after full approval | pipeline / read | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Разрешённое чтение начинается только после согласия. | 10 | 10 | пройден |
| 303,61 | pipeline.test.ts · pipeline starts only after full approval | pipeline / literal-pattern | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Спецсимволы интерпретируются буквально. | 10 | 10 | пройден |
| 304,39 | pipeline.test.ts · pipeline starts only after full approval | pipeline / early-error | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Коды всех частей учитываются даже при успехе последней команды. | 10 | 10 | пройден |
| 91,94 | pipeline.test.ts · pipeline starts only after full approval | pipeline / cancel-create | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Отмена create исключает изменение назначения. | 10 | 10 | пройден |
| 91,81 | pipeline.test.ts · pipeline starts only after full approval | pipeline / cancel-append-create | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Отмена append-create исключает изменение назначения. | 10 | 10 | пройден |
| 91,98 | pipeline.test.ts · pipeline starts only after full approval | pipeline / cancel-replace | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Отмена replace исключает изменение назначения. | 10 | 10 | пройден |
| 90,54 | pipeline.test.ts · pipeline starts only after full approval | pipeline / cancel-append | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Отмена append исключает изменение назначения. | 10 | 10 | пройден |
| 77,25 | pipeline.test.ts · pipeline starts only after full approval | pipeline / blocked-target | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Запрещённый сервер не получает вызов. | 10 | 10 | пройден |
| 76,55 | pipeline.test.ts · pipeline starts only after full approval | pipeline / blocked-destination | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Запрещённый получатель остаётся без изменений. | 10 | 10 | пройден |
| 317,60 | pipeline.test.ts · pipeline starts only after full approval | pipeline / symlink-destination | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Символическая ссылка на получателе отклоняется. | 10 | 10 | пройден |
| 75,84 | pipeline.test.ts · pipeline starts only after full approval | pipeline / sql | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Исключённый SQL-этап отклоняется. | 10 | 10 | пройден |
| 75,32 | pipeline.test.ts · pipeline starts only after full approval | pipeline / incompatible | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Несовместимые стадии отклоняются. | 10 | 10 | пройден |
| 74,62 | pipeline.test.ts · pipeline starts only after full approval | pipeline / unknown | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Неизвестный инструмент отклоняется. | 10 | 10 | пройден |
| 308,27 | pipeline.test.ts · pipeline starts only after full approval | pipeline / private-match | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Приватное совпадение не раскрывается. | 10 | 10 | пройден |
| 307,13 | pipeline.test.ts · pipeline starts only after full approval | pipeline / private-absent | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Нет раскрытия приватного результата и при отсутствии совпадения. | 10 | 10 | пройден |
| 302,26 | pipeline.test.ts · pipeline starts only after full approval | pipeline / limited | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Ограничение вывода сохраняется при обработке цепочки. | 10 | 10 | пройден |
| 302,19 | pipeline.test.ts · pipeline starts only after full approval | pipeline / no-streams | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Запрошенная конфигурация потоков соблюдается. | 10 | 10 | пройден |
| 308,22 | pipeline.test.ts · pipeline starts only after full approval | pipeline / read-error-replace-new | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Ошибка чтения не приводит к записи при replace для нового файла. | 10 | 10 | пройден |
| 310,32 | pipeline.test.ts · pipeline starts only after full approval | pipeline / read-error-replace-existing | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Ошибка чтения не приводит к записи при replace для существующего файла. | 10 | 10 | пройден |
| 308,74 | pipeline.test.ts · pipeline starts only after full approval | pipeline / read-error-append-new | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Ошибка чтения не приводит к записи при append для нового файла. | 10 | 10 | пройден |
| 310,83 | pipeline.test.ts · pipeline starts only after full approval | pipeline / read-error-append-existing | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Ошибка чтения не приводит к записи при append для существующего файла. | 10 | 10 | пройден |
| 308,70 | pipeline.test.ts · pipeline starts only after full approval | pipeline / no-match-replace-new | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Отсутствие совпадений не приводит к записи при replace для нового файла. | 10 | 10 | пройден |
| 312,33 | pipeline.test.ts · pipeline starts only after full approval | pipeline / no-match-replace-existing | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Отсутствие совпадений не приводит к записи при replace для существующего файла. | 10 | 10 | пройден |
| 317,91 | pipeline.test.ts · pipeline starts only after full approval | pipeline / no-match-append-new | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Отсутствие совпадений не приводит к записи при append для нового файла. | 10 | 10 | пройден |
| 309,85 | pipeline.test.ts · pipeline starts only after full approval | pipeline / no-match-append-existing | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Отсутствие совпадений не приводит к записи при append для существующего файла. | 10 | 10 | пройден |
| 325,35 | pipeline.test.ts · pipeline starts only after full approval | pipeline / create | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Создание только подтверждённого нового файла. | 10 | 10 | пройден |
| 323,93 | pipeline.test.ts · pipeline starts only after full approval | pipeline / replace | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Замена только подтверждённого файла. | 10 | 10 | пройден |
| 326,29 | pipeline.test.ts · pipeline starts only after full approval | pipeline / append | Цепочка cat/grep/tail, допуск до выполнения и наблюдаемый результат/отсутствие записи. Дописывание только к подтверждённому файлу. | 10 | 10 | пройден |
| 669,07 | plugin-stop.test.ts · stopping a compiled SDK invocation before and after the write barrier | plugin-stop / before | Отмена QuickJS до и после барьера записи, аудит и повторная доставка. Отмена до барьера. записи нет. | 10 | 10 | пройден |
| 1 085,18 | plugin-stop.test.ts · stopping a compiled SDK invocation before and after the write barrier | plugin-stop / after | Отмена QuickJS до и после барьера записи, аудит и повторная доставка. Ровно одна запись. исход unknown, повтор не запускает действие. | 10 | 10 | пройден |
| 2 910,70 | sessions.test.ts · one chronology and no cross-chat access | sessions | Хронология, разделение чатов, повреждённый импорт и отсутствие повтора действия | 10 | 10 | пройден |
| 1 642,30 | sessions.test.ts · audit failures and damaged import cannot trigger a retry | sessions | Хронология, разделение чатов, повреждённый импорт и отсутствие повтора действия | 10 | 10 | пройден |
| 469,76 | reopen.test.ts · reopen preserves the copied configuration until independent reset | reopen | SFTP после переоткрытия, восстановление конфигов, недоступный prod и работоспособный stage | 10 | 10 | сбой |
| 120,00 | preflight | весь проект | Проверка движка, ожидаемых образов и входов. Интервалов 1. Docker CLI 3. | 8 | 8 | замер |
| 389,00 | prepare | весь проект | Снимок входов, разрешение и проверка Compose. Интервалов 1. Docker CLI 2. | 8 | 8 | замер |
| 443,00 | create | весь проект | Создание контейнеров проекта, сетей и томов. Интервалов 1. Docker CLI 2. | 8 | 8 | замер |
| 293,00 | ready | весь проект | Проверка готовности и подготовка фикстур. Интервалов 1. Docker CLI 10. | 8 | 8 | замер |
| 88,00 | ready | environment | Проверка готовности и подготовка фикстур. Интервалов 1. Docker CLI 1. | 8 | 8 | замер |
| 202,00 | test | environment | Сценарий целиком: тесты, команды контроллера и наблюдения. Интервалов 1. Docker CLI 1. | 8 | 8 | замер |
| 200,00 | case | environment | Вызов Node.js внутри runner (Compose exec). Интервалов 1. Docker CLI 1. | 8 | 8 | замер |
| 62,00 | observe | environment | Контроль состояния через открытый канал Docker exec. Интервалов 2. Docker CLI 2. | 8 | 8 | замер |
| 229,00 | restore | ready-one | Сброс между сценариями. Интервалов 1. Docker CLI 7. | 8 | 8 | замер |
| 2 076,00 | ready | ready-one | Проверка готовности и подготовка фикстур. Интервалов 1. Docker CLI 23. | 8 | 8 | замер |
| 1 462,00 | ssh-setup | ready-one | Доверие SSH, запуск sshd и канонические проверки. Интервалов 1. Docker CLI 15. | 8 | 8 | замер |
| 187,00 | observe | ready-one | Контроль состояния через открытый канал Docker exec. Интервалов 10. Docker CLI 4. | 8 | 8 | замер |
| 638,00 | test | ready-one | Сценарий целиком: тесты, команды контроллера и наблюдения. Интервалов 1. Docker CLI 1. | 8 | 8 | замер |
| 638,00 | case | ready-one | Вызов Node.js внутри runner (Compose exec). Интервалов 1. Docker CLI 1. | 8 | 8 | замер |
| 282,00 | restore | ready-two | Сброс между сценариями. Интервалов 1. Docker CLI 7. | 8 | 8 | замер |
| 3 557,00 | ready | ready-two | Проверка готовности и подготовка фикстур. Интервалов 1. Docker CLI 40. | 8 | 8 | замер |
| 2 311,00 | ssh-setup | ready-two | Доверие SSH, запуск sshd и канонические проверки. Интервалов 1. Docker CLI 24. | 8 | 8 | замер |
| 314,00 | observe | ready-two | Контроль состояния через открытый канал Docker exec. Интервалов 18. Docker CLI 6. | 8 | 8 | замер |
| 661,00 | test | ready-two | Сценарий целиком: тесты, команды контроллера и наблюдения. Интервалов 1. Docker CLI 1. | 8 | 8 | замер |
| 661,00 | case | ready-two | Вызов Node.js внутри runner (Compose exec). Интервалов 1. Docker CLI 1. | 8 | 8 | замер |
| 266,00 | restore | ssh-trust | Сброс между сценариями. Интервалов 1. Docker CLI 7. | 8 | 8 | замер |
| 1 157,00 | ready | ssh-trust | Проверка готовности и подготовка фикстур. Интервалов 1. Docker CLI 13. | 8 | 8 | замер |
| 5 347,00 | test | ssh-trust | Сценарий целиком: тесты, команды контроллера и наблюдения. Интервалов 1. Docker CLI 51. | 8 | 8 | замер |
| 1 717,00 | case | ssh-trust | Вызов Node.js внутри runner (Compose exec). Интервалов 4. Docker CLI 4. | 8 | 8 | замер |
| 0,00 | observe | ssh-trust | Контроль состояния через открытый канал Docker exec. Интервалов 1. Docker CLI 0. | 8 | 8 | замер |
| 266,00 | restore | ssh-exec | Сброс между сценариями. Интервалов 1. Docker CLI 7. | 8 | 8 | замер |
| 2 031,00 | ready | ssh-exec | Проверка готовности и подготовка фикстур. Интервалов 1. Docker CLI 23. | 8 | 8 | замер |
| 1 458,00 | ssh-setup | ssh-exec | Доверие SSH, запуск sshd и канонические проверки. Интервалов 1. Docker CLI 15. | 8 | 8 | замер |
| 200,00 | observe | ssh-exec | Контроль состояния через открытый канал Docker exec. Интервалов 45. Docker CLI 5. | 8 | 8 | замер |
| 5 364,00 | test | ssh-exec | Сценарий целиком: тесты, команды контроллера и наблюдения. Интервалов 1. Docker CLI 12. | 8 | 8 | замер |
| 4 847,00 | case | ssh-exec | Вызов Node.js внутри runner (Compose exec). Интервалов 5. Docker CLI 7. | 8 | 8 | замер |
| 256,00 | restore | paths | Сброс между сценариями. Интервалов 1. Docker CLI 7. | 8 | 8 | замер |
| 3 239,00 | ready | paths | Проверка готовности и подготовка фикстур. Интервалов 1. Docker CLI 37. | 8 | 8 | замер |
| 2 241,00 | ssh-setup | paths | Доверие SSH, запуск sshd и канонические проверки. Интервалов 1. Docker CLI 24. | 8 | 8 | замер |
| 334,00 | observe | paths | Контроль состояния через открытый канал Docker exec. Интервалов 6. Docker CLI 6. | 8 | 8 | замер |
| 4 299,00 | test | paths | Сценарий целиком: тесты, команды контроллера и наблюдения. Интервалов 1. Docker CLI 1. | 8 | 8 | замер |
| 4 299,00 | case | paths | Вызов Node.js внутри runner (Compose exec). Интервалов 1. Docker CLI 1. | 8 | 8 | замер |
| 213,00 | restore | sftp | Сброс между сценариями. Интервалов 1. Docker CLI 7. | 8 | 8 | замер |
| 704,00 | ready | sftp | Проверка готовности и подготовка фикстур. Интервалов 1. Docker CLI 10. | 8 | 8 | замер |
| 348,00 | observe | sftp | Контроль состояния через открытый канал Docker exec. Интервалов 100. Docker CLI 7. | 8 | 8 | замер |
| 24 624,00 | test | sftp | Сценарий целиком: тесты, команды контроллера и наблюдения. Интервалов 1. Docker CLI 24. | 8 | 8 | замер |
| 23 498,00 | case | sftp | Вызов Node.js внутри runner (Compose exec). Интервалов 5. Docker CLI 10. | 8 | 8 | замер |
| 267,00 | restore | pipeline | Сброс между сценариями. Интервалов 1. Docker CLI 7. | 8 | 8 | замер |
| 2 178,00 | ready | pipeline | Проверка готовности и подготовка фикстур. Интервалов 1. Docker CLI 24. | 8 | 8 | замер |
| 1 476,00 | ssh-setup | pipeline | Доверие SSH, запуск sshd и канонические проверки. Интервалов 1. Docker CLI 15. | 8 | 8 | замер |
| 159,00 | observe | pipeline | Контроль состояния через открытый канал Docker exec. Интервалов 145. Docker CLI 2. | 8 | 8 | замер |
| 12 660,00 | test | pipeline | Сценарий целиком: тесты, команды контроллера и наблюдения. Интервалов 1. Docker CLI 30. | 8 | 8 | замер |
| 12 470,00 | case | pipeline | Вызов Node.js внутри runner (Compose exec). Интервалов 28. Docker CLI 28. | 8 | 8 | замер |
| 208,00 | restore | plugin-stop | Сброс между сценариями. Интервалов 1. Docker CLI 7. | 8 | 8 | замер |
| 617,00 | ready | plugin-stop | Проверка готовности и подготовка фикстур. Интервалов 1. Docker CLI 8. | 8 | 8 | замер |
| 198,00 | observe | plugin-stop | Контроль состояния через открытый канал Docker exec. Интервалов 34. Docker CLI 4. | 8 | 8 | замер |
| 3 716,00 | test | plugin-stop | Сценарий целиком: тесты, команды контроллера и наблюдения. Интервалов 1. Docker CLI 8. | 8 | 8 | замер |
| 1 093,00 | build | plugin-stop | Сборка QuickJS и нативного sandbox. Интервалов 1. Docker CLI 2. | 8 | 8 | замер |
| 2 346,00 | case | plugin-stop | Вызов Node.js внутри runner (Compose exec). Интервалов 2. Docker CLI 3. | 8 | 8 | замер |
| 269,00 | restore | sessions | Сброс между сценариями. Интервалов 1. Docker CLI 7. | 8 | 8 | замер |
| 3 403,00 | ready | sessions | Проверка готовности и подготовка фикстур. Интервалов 1. Docker CLI 40. | 8 | 8 | замер |
| 2 192,00 | ssh-setup | sessions | Доверие SSH, запуск sshd и канонические проверки. Интервалов 1. Docker CLI 24. | 8 | 8 | замер |
| 381,00 | observe | sessions | Контроль состояния через открытый канал Docker exec. Интервалов 380. Docker CLI 6. | 8 | 8 | замер |
| 6 646,00 | test | sessions | Сценарий целиком: тесты, команды контроллера и наблюдения. Интервалов 1. Docker CLI 37. | 8 | 8 | замер |
| 4 835,00 | case | sessions | Вызов Node.js внутри runner (Compose exec). Интервалов 1. Docker CLI 12. | 8 | 8 | замер |
| 206,00 | restore | reopen | Сброс между сценариями. Интервалов 1. Docker CLI 7. | 8 | 8 | замер |
| 1 207,00 | ready | reopen | Проверка готовности и подготовка фикстур. Интервалов 1. Docker CLI 16. | 8 | 8 | замер |
| 317,00 | observe | reopen | Контроль состояния через открытый канал Docker exec. Интервалов 20. Docker CLI 6. | 8 | 8 | замер |
| 900,00 | test | reopen | Сценарий целиком: тесты, команды контроллера и наблюдения. Интервалов 1. Docker CLI 4. | 8 | 8 | замер |
| 746,00 | case | reopen | Вызов Node.js внутри runner (Compose exec). Интервалов 1. Docker CLI 2. | 8 | 8 | замер |
| 597,00 | cleanup | весь проект | Закрытие наблюдателей, Compose down -v, инвентаризация и удаление снимка. Интервалов 1. Docker CLI 13. | 8 | 8 | замер |
| — | Вызовы Docker | весь проект | 511 вызовов. compose.down × 1, compose.exec × 412, compose.ps × 11, compose.up × 1, container.inspect × 11, exec × 35, image.inspect × 1, image.ls × 2, info × 3, network.inspect × 11, network.ls × 3, ps × 1, run × 1, volume.inspect × 11, volume.ls × 7 | 8 | 6 | замер |
| 13 944,00 | Изолированный повтор | reopen | Новый Compose-проект. Проверяет воспроизводимость сбоя при отсутствии предыдущих сценариев. | 9 | 9 | пройден |
| 8 206,24 | reopen.test.ts · reopen preserves the copied configuration until independent reset | reopen · отдельно | SFTP после переоткрытия, восстановление конфигов, недоступный prod и работоспособный stage | 10 | 6 | пройден |
| 114,00 | preflight | reopen · отдельно | Проверка движка, ожидаемых образов и входов. Интервалов 1. Docker CLI 3. | 8 | 6 | замер |
| 368,00 | prepare | reopen · отдельно | Снимок входов, разрешение и проверка Compose. Интервалов 1. Docker CLI 2. | 8 | 6 | замер |
| 440,00 | create | reopen · отдельно | Создание контейнеров проекта, сетей и томов. Интервалов 1. Docker CLI 2. | 8 | 6 | замер |
| 3 747,00 | ready | reopen · отдельно | Проверка готовности и подготовка фикстур. Интервалов 2. Docker CLI 50. | 8 | 6 | замер |
| 591,00 | cleanup | reopen · отдельно | Закрытие наблюдателей, Compose down -v, инвентаризация и удаление снимка. Интервалов 1. Docker CLI 11. | 8 | 6 | замер |
| — | Вызовы Docker | reopen · отдельно | 84 вызовов. compose.down × 1, compose.exec × 57, compose.ps × 1, compose.up × 1, container.inspect × 1, exec × 5, image.inspect × 1, image.ls × 2, info × 3, network.inspect × 1, network.ls × 3, ps × 1, run × 1, volume.inspect × 1, volume.ls × 5 | 8 | 6 | замер |
| 22 070,00 | Проверка эффекта порядка | sessions → reopen | Те же два сценария в отдельном двухузловом проекте Compose | 9 | 9 | пройден |
| 2 889,97 | sessions.test.ts · one chronology and no cross-chat access | sessions · пара | Хронология, разделение чатов, повреждённый импорт и отсутствие повтора действия | 10 | 6 | пройден |
| 1 739,59 | sessions.test.ts · audit failures and damaged import cannot trigger a retry | sessions · пара | Хронология, разделение чатов, повреждённый импорт и отсутствие повтора действия | 10 | 6 | пройден |
| 8 163,77 | reopen.test.ts · reopen preserves the copied configuration until independent reset | reopen · пара | SFTP после переоткрытия, восстановление конфигов, недоступный prod и работоспособный stage | 10 | 6 | пройден |
| 117,00 | preflight | sessions → reopen | Проверка движка, ожидаемых образов и входов. Интервалов 1. Docker CLI 3. | 8 | 8 | замер |
| 384,00 | prepare | sessions → reopen | Снимок входов, разрешение и проверка Compose. Интервалов 1. Docker CLI 2. | 8 | 8 | замер |
| 439,00 | create | sessions → reopen | Создание контейнеров проекта, сетей и томов. Интервалов 1. Docker CLI 2. | 8 | 8 | замер |
| 4 930,00 | ready | sessions → reopen | Проверка готовности и подготовка фикстур. Интервалов 3. Docker CLI 66. | 8 | 8 | замер |
| 210,00 | restore | sessions → reopen | Сброс между сценариями. Интервалов 1. Docker CLI 7. | 8 | 8 | замер |
| 586,00 | cleanup | sessions → reopen | Закрытие наблюдателей, Compose down -v, инвентаризация и удаление снимка. Интервалов 1. Docker CLI 11. | 8 | 8 | замер |
| — | Вызовы Docker | sessions → reopen | 144 вызовов. compose.down × 1, compose.exec × 108, compose.ps × 2, compose.up × 1, container.inspect × 2, exec × 10, image.inspect × 1, image.ls × 2, info × 3, network.inspect × 2, network.ls × 3, ps × 1, run × 1, volume.inspect × 2, volume.ls × 5 | 8 | 6 | замер |
| 20 491,00 | Локализация сочетания сценариев | paths → sessions → reopen | Отдельный Compose-проект с томом logs на prod, диагностика статуса первой загрузки по SFTP | 9 | 9 | сбой |
| 4 210,17 | paths.test.ts · same name is not the same file | paths · paths → sessions → reopen | Одинаковое имя файла на двух узлах, доступ, запрещённые пути и журналы | 10 | 10 | пройден |
| 2 950,29 | sessions.test.ts · one chronology and no cross-chat access | sessions · paths → sessions → reopen | Хронология, разделение чатов, повреждённый импорт и отсутствие повтора действия | 10 | 10 | пройден |
| 1 694,01 | sessions.test.ts · audit failures and damaged import cannot trigger a retry | sessions · paths → sessions → reopen | Хронология, разделение чатов, повреждённый импорт и отсутствие повтора действия | 10 | 10 | пройден |
| 471,27 | reopen.test.ts · reopen preserves the copied configuration until independent reset | reopen · paths → sessions → reopen | SFTP после переоткрытия, восстановление конфигов, недоступный prod и работоспособный stage | 10 | 10 | сбой |
| 113,00 | preflight | paths → sessions → reopen | Проверка движка, ожидаемых образов и входов. Интервалов 1. Docker CLI 3. | 8 | 8 | замер |
| 393,00 | prepare | paths → sessions → reopen | Снимок входов, разрешение и проверка Compose. Интервалов 1. Docker CLI 2. | 8 | 8 | замер |
| 425,00 | create | paths → sessions → reopen | Создание контейнеров проекта, сетей и томов. Интервалов 1. Docker CLI 2. | 8 | 8 | замер |
| 6 107,00 | ready | paths → sessions → reopen | Проверка готовности и подготовка фикстур. Интервалов 4. Docker CLI 79. | 8 | 8 | замер |
| 417,00 | restore | paths → sessions → reopen | Сброс между сценариями. Интервалов 2. Docker CLI 14. | 8 | 8 | замер |
| 593,00 | cleanup | paths → sessions → reopen | Закрытие наблюдателей, Compose down -v, инвентаризация и удаление снимка. Интервалов 1. Docker CLI 13. | 8 | 8 | замер |
| — | Вызовы Docker | paths → sessions → reopen | 158 вызовов. compose.down × 1, compose.exec × 113, compose.ps × 3, compose.up × 1, container.inspect × 3, exec × 13, image.inspect × 1, image.ls × 2, info × 3, network.inspect × 3, network.ls × 3, ps × 1, run × 1, volume.inspect × 3, volume.ls × 7 | 8 | 6 | замер |
| 12 134,00 | Локализация сочетания сценариев | paths → reopen | Отдельный Compose-проект с томом logs на prod, диагностика статуса первой загрузки по SFTP | 9 | 9 | сбой |
| 4 170,57 | paths.test.ts · same name is not the same file | paths · paths → reopen | Одинаковое имя файла на двух узлах, доступ, запрещённые пути и журналы | 10 | 10 | пройден |
| 473,32 | reopen.test.ts · reopen preserves the copied configuration until independent reset | reopen · paths → reopen | SFTP после переоткрытия, восстановление конфигов, недоступный prod и работоспособный stage | 10 | 10 | сбой |
| 118,00 | preflight | paths → reopen | Проверка движка, ожидаемых образов и входов. Интервалов 1. Docker CLI 3. | 8 | 8 | замер |
| 376,00 | prepare | paths → reopen | Снимок входов, разрешение и проверка Compose. Интервалов 1. Docker CLI 2. | 8 | 8 | замер |
| 433,00 | create | paths → reopen | Создание контейнеров проекта, сетей и томов. Интервалов 1. Docker CLI 2. | 8 | 8 | замер |
| 4 841,00 | ready | paths → reopen | Проверка готовности и подготовка фикстур. Интервалов 3. Docker CLI 63. | 8 | 8 | замер |
| 209,00 | restore | paths → reopen | Сброс между сценариями. Интервалов 1. Docker CLI 7. | 8 | 8 | замер |
| 593,00 | cleanup | paths → reopen | Закрытие наблюдателей, Compose down -v, инвентаризация и удаление снимка. Интервалов 1. Docker CLI 13. | 8 | 8 | замер |
| — | Вызовы Docker | paths → reopen | 98 вызовов. compose.down × 1, compose.exec × 62, compose.ps × 2, compose.up × 1, container.inspect × 2, exec × 8, image.inspect × 1, image.ls × 2, info × 3, network.inspect × 2, network.ls × 3, ps × 1, run × 1, volume.inspect × 2, volume.ls × 7 | 8 | 6 | замер |

**Итого 80,222 с по тестам и командам. Настенное время 158,890 с.**

## Проверки самого стенда

Живой lifecycle проверяет полный цикл, включая изменённый снимок, устаревший lock-файл, параллельность, прерывание и сбой. Отдельные parallel проверяют изоляцию SSH и файлов сессий после удаления соседнего проекта. Критичность 9/10.

SSH-parallel использует два проекта ready-one, затем удаляет первый и перечитывает метки второго. Lifecycle делает пять снимков и запускает семь интеграционных попыток, включая отказ до Compose при изменённом lock-файле. Окно Docker events длится 60 с. Parallel запускает два проекта sessions и один environment с искусственным отказом наблюдения. Для живого parallel использован временный адаптер: хост управляет Docker, итоговые assertions исходного сценария проверяются в одноразовом контейнере. Счётчики контроллера и дочерних прогонов приведены отдельно.

| Время, мс | Тест или этап | Вариант | Что проверяется или выполняется | Критичность | Необходимость | Результат |
| ---: | --- | --- | --- | ---: | ---: | --- |
| 7 762,00 | ssh-parallel | контроллер целиком | Подготовка, наблюдение, проверки и удаление всех ресурсов своего запуска | 9 | 9 | пройден |
| 1,75 | ssh-ready.test.mjs · parallel ready-one runs isolate files across cleanup | реальный стенд | подготовка SSH, доверие и квитанции изоляции | 9 | 9 | пройден |
| 77,00 | preflight | ssh-parallel | Проверка движка, ожидаемых образов и входов. Интервалов 1. | 8 | 8 | замер |
| 7 326,00 | parallel | ssh-parallel | parallel. Интервалов 1. | 8 | 8 | замер |
| 74,00 | postflight | ssh-parallel | postflight. Интервалов 1. | 8 | 8 | замер |
| — | Вызовы Docker | ssh-parallel | 5 вызовов. image.ls × 2, info × 2, run × 1 | 8 | 6 | замер |
| 119,00 | preflight | ssh-parallel / проект 1 | Проверка движка, ожидаемых образов и входов. Интервалов 1. Docker CLI 3. | 8 | 8 | замер |
| 429,00 | prepare | ssh-parallel / проект 1 | Снимок входов, разрешение и проверка Compose. Интервалов 1. Docker CLI 2. | 8 | 8 | замер |
| 456,00 | create | ssh-parallel / проект 1 | Создание контейнеров проекта, сетей и томов. Интервалов 1. Docker CLI 2. | 8 | 8 | замер |
| 2 336,00 | ready | ssh-parallel / проект 1 | Проверка готовности и подготовка фикстур. Интервалов 2. Docker CLI 31. | 8 | 8 | замер |
| 499,00 | cleanup | ssh-parallel / проект 1 | Закрытие наблюдателей, Compose down -v, инвентаризация и удаление снимка. Интервалов 1. Docker CLI 11. | 8 | 8 | замер |
| — | Вызовы Docker | ssh-parallel / проект 1 | 54 вызовов. compose.down × 1, compose.exec × 29, compose.ps × 1, compose.up × 1, container.inspect × 1, exec × 3, image.inspect × 1, image.ls × 2, info × 3, network.inspect × 1, network.ls × 3, ps × 1, run × 1, volume.inspect × 1, volume.ls × 5 | 8 | 6 | замер |
| 120,00 | preflight | ssh-parallel / проект 2 | Проверка движка, ожидаемых образов и входов. Интервалов 1. Docker CLI 3. | 8 | 8 | замер |
| 412,00 | prepare | ssh-parallel / проект 2 | Снимок входов, разрешение и проверка Compose. Интервалов 1. Docker CLI 2. | 8 | 8 | замер |
| 456,00 | create | ssh-parallel / проект 2 | Создание контейнеров проекта, сетей и томов. Интервалов 1. Docker CLI 2. | 8 | 8 | замер |
| 2 348,00 | ready | ssh-parallel / проект 2 | Проверка готовности и подготовка фикстур. Интервалов 2. Docker CLI 31. | 8 | 8 | замер |
| 551,00 | cleanup | ssh-parallel / проект 2 | Закрытие наблюдателей, Compose down -v, инвентаризация и удаление снимка. Интервалов 1. Docker CLI 11. | 8 | 8 | замер |
| — | Вызовы Docker | ssh-parallel / проект 2 | 56 вызовов. compose.down × 1, compose.exec × 31, compose.ps × 1, compose.up × 1, container.inspect × 1, exec × 3, image.inspect × 1, image.ls × 2, info × 3, network.inspect × 1, network.ls × 3, ps × 1, run × 1, volume.inspect × 1, volume.ls × 5 | 8 | 6 | замер |
| 62 850,00 | lifecycle | контроллер целиком | Подготовка, наблюдение, проверки и удаление всех ресурсов своего запуска | 9 | 9 | пройден |
| 1,08 | lifecycle.test.mjs · source edits are visible with the prepared images, but a changed lockfile is rejected | реальный стенд | контракт квитанций успеха, ошибок и очистки прогона | 9 | 9 | пройден |
| 0,45 | lifecycle.test.mjs · lifecycle keeps concurrent runs independent and cleans successful and negative runs | реальный стенд | контракт квитанций успеха, ошибок и очистки прогона | 9 | 9 | пройден |
| 74,00 | preflight | lifecycle / before | Проверка движка, ожидаемых образов и входов. Интервалов 1. | 8 | 8 | замер |
| 428,00 | prepare | lifecycle / before | Снимок входов, разрешение и проверка Compose. Интервалов 1. | 8 | 8 | замер |
| 405,00 | create | lifecycle / before | Создание контейнеров проекта, сетей и томов. Интервалов 1. | 8 | 8 | замер |
| 359,00 | ready | lifecycle / before | Проверка готовности и подготовка фикстур. Интервалов 2. | 8 | 8 | замер |
| 480,00 | cleanup | lifecycle / before | Закрытие наблюдателей, Compose down -v, инвентаризация и удаление снимка. Интервалов 1. | 8 | 8 | замер |
| — | Вызовы Docker | lifecycle / before | 26 вызовов. compose.down × 1, compose.exec × 4, compose.ps × 1, compose.up × 1, container.inspect × 1, exec × 1, image.inspect × 1, image.ls × 1, info × 3, network.inspect × 1, network.ls × 3, ps × 1, run × 1, volume.inspect × 1, volume.ls × 5 | 8 | 6 | замер |
| 75,00 | preflight | lifecycle / after | Проверка движка, ожидаемых образов и входов. Интервалов 1. | 8 | 8 | замер |
| 381,00 | prepare | lifecycle / after | Снимок входов, разрешение и проверка Compose. Интервалов 1. | 8 | 8 | замер |
| 407,00 | create | lifecycle / after | Создание контейнеров проекта, сетей и томов. Интервалов 1. | 8 | 8 | замер |
| 387,00 | ready | lifecycle / after | Проверка готовности и подготовка фикстур. Интервалов 2. | 8 | 8 | замер |
| 430,00 | cleanup | lifecycle / after | Закрытие наблюдателей, Compose down -v, инвентаризация и удаление снимка. Интервалов 1. | 8 | 8 | замер |
| — | Вызовы Docker | lifecycle / after | 26 вызовов. compose.down × 1, compose.exec × 4, compose.ps × 1, compose.up × 1, container.inspect × 1, exec × 1, image.inspect × 1, image.ls × 1, info × 3, network.inspect × 1, network.ls × 3, ps × 1, run × 1, volume.inspect × 1, volume.ls × 5 | 8 | 6 | замер |
| 77,00 | preflight | lifecycle / left | Проверка движка, ожидаемых образов и входов. Интервалов 1. | 8 | 8 | замер |
| 422,00 | prepare | lifecycle / left | Снимок входов, разрешение и проверка Compose. Интервалов 1. | 8 | 8 | замер |
| 421,00 | create | lifecycle / left | Создание контейнеров проекта, сетей и томов. Интервалов 1. | 8 | 8 | замер |
| 385,00 | ready | lifecycle / left | Проверка готовности и подготовка фикстур. Интервалов 2. | 8 | 8 | замер |
| 468,00 | cleanup | lifecycle / left | Закрытие наблюдателей, Compose down -v, инвентаризация и удаление снимка. Интервалов 1. | 8 | 8 | замер |
| — | Вызовы Docker | lifecycle / left | 26 вызовов. compose.down × 1, compose.exec × 4, compose.ps × 1, compose.up × 1, container.inspect × 1, exec × 1, image.inspect × 1, image.ls × 1, info × 3, network.inspect × 1, network.ls × 3, ps × 1, run × 1, volume.inspect × 1, volume.ls × 5 | 8 | 6 | замер |
| 73,00 | preflight | lifecycle / right | Проверка движка, ожидаемых образов и входов. Интервалов 1. | 8 | 8 | замер |
| 421,00 | prepare | lifecycle / right | Снимок входов, разрешение и проверка Compose. Интервалов 1. | 8 | 8 | замер |
| 447,00 | create | lifecycle / right | Создание контейнеров проекта, сетей и томов. Интервалов 1. | 8 | 8 | замер |
| 402,00 | ready | lifecycle / right | Проверка готовности и подготовка фикстур. Интервалов 2. | 8 | 8 | замер |
| 470,00 | cleanup | lifecycle / right | Закрытие наблюдателей, Compose down -v, инвентаризация и удаление снимка. Интервалов 1. | 8 | 8 | замер |
| — | Вызовы Docker | lifecycle / right | 26 вызовов. compose.down × 1, compose.exec × 4, compose.ps × 1, compose.up × 1, container.inspect × 1, exec × 1, image.inspect × 1, image.ls × 1, info × 3, network.inspect × 1, network.ls × 3, ps × 1, run × 1, volume.inspect × 1, volume.ls × 5 | 8 | 6 | замер |
| 73,00 | preflight | lifecycle / interrupted | Проверка движка, ожидаемых образов и входов. Интервалов 1. | 8 | 8 | замер |
| 379,00 | prepare | lifecycle / interrupted | Снимок входов, разрешение и проверка Compose. Интервалов 1. | 8 | 8 | замер |
| 407,00 | create | lifecycle / interrupted | Создание контейнеров проекта, сетей и томов. Интервалов 1. | 8 | 8 | замер |
| 392,00 | ready | lifecycle / interrupted | Проверка готовности и подготовка фикстур. Интервалов 2. | 8 | 8 | замер |
| 450,00 | cleanup | lifecycle / interrupted | Закрытие наблюдателей, Compose down -v, инвентаризация и удаление снимка. Интервалов 1. | 8 | 8 | замер |
| — | Вызовы Docker | lifecycle / interrupted | 25 вызовов. compose.down × 1, compose.exec × 4, compose.ps × 1, compose.up × 1, container.inspect × 1, image.inspect × 1, image.ls × 1, info × 3, network.inspect × 1, network.ls × 3, ps × 1, run × 1, volume.inspect × 1, volume.ls × 5 | 8 | 6 | замер |
| 75,00 | preflight | lifecycle / failed | Проверка движка, ожидаемых образов и входов. Интервалов 1. | 8 | 8 | замер |
| 389,00 | prepare | lifecycle / failed | Снимок входов, разрешение и проверка Compose. Интервалов 1. | 8 | 8 | замер |
| 401,00 | create | lifecycle / failed | Создание контейнеров проекта, сетей и томов. Интервалов 1. | 8 | 8 | замер |
| 391,00 | ready | lifecycle / failed | Проверка готовности и подготовка фикстур. Интервалов 2. | 8 | 8 | замер |
| 476,00 | cleanup | lifecycle / failed | Закрытие наблюдателей, Compose down -v, инвентаризация и удаление снимка. Интервалов 1. | 8 | 8 | замер |
| — | Вызовы Docker | lifecycle / failed | 25 вызовов. compose.down × 1, compose.exec × 4, compose.ps × 1, compose.up × 1, container.inspect × 1, image.inspect × 1, image.ls × 1, info × 3, network.inspect × 1, network.ls × 3, ps × 1, run × 1, volume.inspect × 1, volume.ls × 5 | 8 | 6 | замер |
| 39,56 | lifecycle | ENGINE | Проверка локального движка и образов | 9 | 9 | замер |
| 43,74 | lifecycle | COPY | Снимок входов | 9 | 9 | замер |
| 2 370,35 | lifecycle | BEFORE | Запуск с исходным содержимым | 9 | 9 | замер |
| 2 343,04 | lifecycle | AFTER | Запуск с изменённым исходником | 9 | 9 | замер |
| 135,78 | lifecycle | STALE_LOCK | Отклонение изменённого lock-файла | 9 | 9 | замер |
| 3 445,96 | lifecycle | PARALLEL | Два Compose-проекта с проверкой очистки первого при активном втором | 9 | 9 | замер |
| 2 142,71 | lifecycle | INTERRUPT | Прерывание SIGTERM и очистка | 9 | 9 | замер |
| 2 302,81 | lifecycle | FAILURE | Искусственный отказ теста и очистка | 9 | 9 | замер |
| 49 955,02 | lifecycle | ASSERTIONS | Ожидание окна Docker events и итоговые проверки в контейнере | 9 | 9 | замер |
| 38,13 | lifecycle | CLEANUP | Закрытие каналов событий, дочерних процессов и удаление копий | 9 | 9 | замер |
| — | Вызовы Docker | lifecycle / операции контроллера | 168 вызовов. events × 1, exec × 11, image.inspect × 1, image.ls × 1, info × 30, inspect × 18, network.ls × 16, ps × 73, run × 1, volume.ls × 16 | 8 | 6 | замер |
| 17 660,00 | parallel | контроллер целиком | Подготовка, наблюдение, проверки и удаление всех ресурсов своего запуска | 9 | 9 | пройден |
| 1,22 | parallel.test.mjs · parallel acceptance keeps independent SSH files through cleanup | реальный стенд | контракт завершения и изоляции параллельных проектов | 9 | 9 | пройден |
| 15 296,00 | parallel | parallel | parallel. Интервалов 1. | 8 | 8 | замер |
| 2 001,00 | forced failure | parallel | forced failure. Интервалов 1. | 8 | 8 | замер |
| 235,00 | assertions | parallel | assertions. Интервалов 1. | 8 | 8 | замер |
| — | Вызовы Docker | parallel | 3 вызовов. image.ls × 1, info × 1, run × 1 | 8 | 6 | замер |
| 119,00 | preflight | parallel / проект 1 | Проверка движка, ожидаемых образов и входов. Интервалов 1. Docker CLI 3. | 8 | 8 | замер |
| 414,00 | prepare | parallel / проект 1 | Снимок входов, разрешение и проверка Compose. Интервалов 1. Docker CLI 2. | 8 | 8 | замер |
| 482,00 | create | parallel / проект 1 | Создание контейнеров проекта, сетей и томов. Интервалов 1. Docker CLI 2. | 8 | 8 | замер |
| 3 820,00 | ready | parallel / проект 1 | Проверка готовности и подготовка фикстур. Интервалов 2. Docker CLI 50. | 8 | 8 | замер |
| 574,00 | cleanup | parallel / проект 1 | Закрытие наблюдателей, Compose down -v, инвентаризация и удаление снимка. Интервалов 1. Docker CLI 11. | 8 | 8 | замер |
| — | Вызовы Docker | parallel / проект 1 | 107 вызовов. compose.down × 1, compose.exec × 80, compose.ps × 1, compose.up × 1, container.inspect × 1, exec × 5, image.inspect × 1, image.ls × 2, info × 3, network.inspect × 1, network.ls × 3, ps × 1, run × 1, volume.inspect × 1, volume.ls × 5 | 8 | 6 | замер |
| 122,00 | preflight | parallel / проект 2 | Проверка движка, ожидаемых образов и входов. Интервалов 1. Docker CLI 3. | 8 | 8 | замер |
| 428,00 | prepare | parallel / проект 2 | Снимок входов, разрешение и проверка Compose. Интервалов 1. Docker CLI 2. | 8 | 8 | замер |
| 495,00 | create | parallel / проект 2 | Создание контейнеров проекта, сетей и томов. Интервалов 1. Docker CLI 2. | 8 | 8 | замер |
| 3 790,00 | ready | parallel / проект 2 | Проверка готовности и подготовка фикстур. Интервалов 2. Docker CLI 50. | 8 | 8 | замер |
| 590,00 | cleanup | parallel / проект 2 | Закрытие наблюдателей, Compose down -v, инвентаризация и удаление снимка. Интервалов 1. Docker CLI 11. | 8 | 8 | замер |
| — | Вызовы Docker | parallel / проект 2 | 111 вызовов. compose.down × 1, compose.exec × 84, compose.ps × 1, compose.up × 1, container.inspect × 1, exec × 5, image.inspect × 1, image.ls × 2, info × 3, network.inspect × 1, network.ls × 3, ps × 1, run × 1, volume.inspect × 1, volume.ls × 5 | 8 | 6 | замер |
| 74,00 | preflight | parallel / проект 3 | Проверка движка, ожидаемых образов и входов. Интервалов 1. Docker CLI 2. | 8 | 8 | замер |
| 370,00 | prepare | parallel / проект 3 | Снимок входов, разрешение и проверка Compose. Интервалов 1. Docker CLI 2. | 8 | 8 | замер |
| 409,00 | create | parallel / проект 3 | Создание контейнеров проекта, сетей и томов. Интервалов 1. Docker CLI 2. | 8 | 8 | замер |
| 392,00 | ready | parallel / проект 3 | Проверка готовности и подготовка фикстур. Интервалов 2. Docker CLI 7. | 8 | 8 | замер |
| 483,00 | cleanup | parallel / проект 3 | Закрытие наблюдателей, Compose down -v, инвентаризация и удаление снимка. Интервалов 1. Docker CLI 11. | 8 | 8 | замер |
| — | Вызовы Docker | parallel / проект 3 | 26 вызовов. compose.down × 1, compose.exec × 4, compose.ps × 1, compose.up × 1, container.inspect × 1, exec × 1, image.inspect × 1, image.ls × 1, info × 3, network.inspect × 1, network.ls × 3, ps × 1, run × 1, volume.inspect × 1, volume.ls × 5 | 8 | 6 | замер |

**Итого 0,004 с по тестам и командам. Настенное время 88,272 с.**

## Electron E2E

Playwright запускает окно в Xvfb с двумя worker. Проверяет сценарии пользователя, жизненный цикл IPC, клавиатуру и вёрстку относительно макетов. Критичность 8/10.

На каждый случай с Electron заводятся отдельные профиль и кеш. Фикстура закрывает Electron, затем рекурсивно удаляет профиль. Повторные старты внутри отдельных сценариев входят в их время. Системная песочница Chromium отключена внутри изолированного тестового контейнера.

| Время, мс | Тест или этап | Вариант | Что проверяется или выполняется | Критичность | Необходимость | Результат |
| ---: | --- | --- | --- | ---: | ---: | --- |
| 886,00 | Подготовка runner | desktop | Снимок разрешённых файлов, один docker run, установка pnpm из офлайн-кэша, для GUI старт Xvfb | 8 | 8 | пройден |
| 122,00 | Завершение runner | desktop | Выход из контейнера, удаление tmpfs и снимка Make, для GUI остановка Xvfb | 8 | 8 | пройден |
| 1 125,88 | Сбор Playwright | desktop | Регистрация тестов обоих worker и сверка ожидаемых файлов | 8 | 6 | замер |
| 26 718,87 | Playwright и сборка фикстур | desktop | Запуск всего проекта. Для desktop перед тестами собираются входы Electron и тестовые окна. | 8 | 8 | замер |
| 1 222,00 | approval.spec.ts · container access and template consent are independent through the desktop bridge | desktop | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 211,08 | Фикстуры для container access and template consent are independent through the desktop bridge | desktop | create profile 0,13 мс, launch Electron 166,08 мс, close Electron 41,91 мс, remove profile 2,96 мс | 7 | 6 | замер |
| 1 284,00 | approval.spec.ts · edits, form replies, revocation and unknown outcomes through the desktop bridge | desktop | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 191,15 | Фикстуры для edits, form replies, revocation and unknown outcomes through the desktop bridge | desktop | create profile 0,07 мс, launch Electron 152,16 мс, close Electron 36,63 мс, remove profile 2,29 мс | 7 | 6 | замер |
| 619,00 | approval.spec.ts · SSH client names follow the same review as other unknown commands | desktop | решения оператора, ревизии и привязка согласия к операции | 9 | 9 | пройден |
| 188,35 | Фикстуры для SSH client names follow the same review as other unknown commands | desktop | create profile 0,07 мс, launch Electron 149,63 мс, close Electron 36,31 мс, remove profile 2,34 мс | 7 | 6 | замер |
| 616,00 | chat.spec.ts · selects servers and switches diagnostic drafts with the keyboard | desktop | переключение чатов, серверов и черновиков | 8 | 8 | пройден |
| 181,71 | Фикстуры для selects servers and switches diagnostic drafts with the keyboard | desktop | create profile 0,15 мс, launch Electron 124,63 мс, close Electron 53,94 мс, remove profile 2,98 мс | 7 | 6 | замер |
| 499,00 | chat.spec.ts · a new chat never shows another draft while awaiting its snapshot | desktop | переключение чатов, серверов и черновиков | 8 | 8 | пройден |
| 185,15 | Фикстуры для a new chat never shows another draft while awaiting its snapshot | desktop | create profile 0,07 мс, launch Electron 145,20 мс, close Electron 37,83 мс, remove profile 2,05 мс | 7 | 6 | замер |
| 1 659,00 | compare.spec.ts · comparison revisions and confirmation are bound to the visible destination | desktop | сравнение файлов, получатель, подтверждение и защита от устаревшей записи | 8 | 8 | пройден |
| 146,46 | Фикстуры для comparison revisions and confirmation are bound to the visible destination | desktop | create profile 0,08 мс, launch Electron 105,89 мс, close Electron 37,55 мс, remove profile 2,93 мс | 7 | 6 | замер |
| 767,00 | compare.spec.ts · an external edit or a failed destination read leaves no copy action | desktop | сравнение файлов, получатель, подтверждение и защита от устаревшей записи | 9 | 9 | пройден |
| 188,07 | Фикстуры для an external edit or a failed destination read leaves no copy action | desktop | create profile 0,07 мс, launch Electron 144,74 мс, close Electron 40,43 мс, remove profile 2,84 мс | 7 | 6 | замер |
| 311,00 | compare.spec.ts · an unselected or identical destination cannot start a comparison | desktop | сравнение файлов, получатель, подтверждение и защита от устаревшей записи | 8 | 8 | пройден |
| 183,75 | Фикстуры для an unselected or identical destination cannot start a comparison | desktop | create profile 0,08 мс, launch Electron 143,28 мс, close Electron 38,11 мс, remove profile 2,29 мс | 7 | 6 | замер |
| 681,00 | compare.spec.ts · the comparison survives a chat switch and is revoked with its tool revision | desktop | сравнение файлов, получатель, подтверждение и защита от устаревшей записи | 10 | 10 | пройден |
| 202,67 | Фикстуры для the comparison survives a chat switch and is revoked with its tool revision | desktop | create profile 0,05 мс, launch Electron 151,73 мс, close Electron 48,32 мс, remove profile 2,57 мс | 7 | 6 | замер |
| 658,00 | compare.spec.ts · trusted roots are required and an audit failure preserves successful replacement | desktop | сравнение файлов, получатель, подтверждение и защита от устаревшей записи | 9 | 9 | пройден |
| 189,78 | Фикстуры для trusted roots are required and an audit failure preserves successful replacement | desktop | create profile 0,09 мс, launch Electron 147,68 мс, close Electron 39,08 мс, remove profile 2,93 мс | 7 | 6 | замер |
| 3 775,00 | design.spec.ts · compare the same visible state at 1440×900 | 1440×900 | сравнение окна с макетом и доступность при масштабировании | 7 | 7 | пройден |
| 210,40 | Фикстуры для compare the same visible state at 1440×900 | 1440×900 | create profile 0,11 мс, launch Electron 165,30 мс, close Electron 41,71 мс, remove profile 3,29 мс | 7 | 6 | замер |
| 3 092,00 | design.spec.ts · compare the same visible state at 1100×760 | 1100×760 | сравнение окна с макетом и доступность при масштабировании | 7 | 7 | пройден |
| 187,63 | Фикстуры для compare the same visible state at 1100×760 | 1100×760 | create profile 0,09 мс, launch Electron 146,54 мс, close Electron 38,66 мс, remove profile 2,35 мс | 7 | 6 | замер |
| 2 749,00 | design.spec.ts · compare the same visible state at 800×700 | 800×700 | сравнение окна с макетом и доступность при масштабировании | 7 | 7 | пройден |
| 190,17 | Фикстуры для compare the same visible state at 800×700 | 800×700 | create profile 0,08 мс, launch Electron 148,92 мс, close Electron 38,89 мс, remove profile 2,28 мс | 7 | 6 | замер |
| 411,00 | design.spec.ts · long controls fit and retain keyboard focus at 200 percent | desktop | сравнение окна с макетом и доступность при масштабировании | 7 | 7 | пройден |
| 194,36 | Фикстуры для long controls fit and retain keyboard focus at 200 percent | desktop | create profile 0,06 мс, launch Electron 152,07 мс, close Electron 39,82 мс, remove profile 2,41 мс | 7 | 6 | замер |
| 1 197,00 | investigation.spec.ts · separate restart and edit decisions with mouse | mouse | операторские действия, права и архив в ходе диагностики | 8 | 8 | пройден |
| 186,98 | Фикстуры для separate restart and edit decisions with mouse | mouse | create profile 0,13 мс, launch Electron 146,51 мс, close Electron 37,98 мс, remove profile 2,36 мс | 7 | 6 | замер |
| 1 144,00 | investigation.spec.ts · only the visible comparison recipient changes with mouse | mouse | операторские действия, права и архив в ходе диагностики | 8 | 8 | пройден |
| 188,14 | Фикстуры для only the visible comparison recipient changes with mouse | mouse | create profile 0,06 мс, launch Electron 147,36 мс, close Electron 38,51 мс, remove profile 2,20 мс | 7 | 6 | замер |
| 944,00 | investigation.spec.ts · separate restart and edit decisions with keyboard | keyboard | операторские действия, права и архив в ходе диагностики | 8 | 8 | пройден |
| 193,71 | Фикстуры для separate restart and edit decisions with keyboard | keyboard | create profile 0,07 мс, launch Electron 150,85 мс, close Electron 40,23 мс, remove profile 2,56 мс | 7 | 6 | замер |
| 1 143,00 | investigation.spec.ts · only the visible comparison recipient changes with keyboard | keyboard | операторские действия, права и архив в ходе диагностики | 8 | 8 | пройден |
| 186,71 | Фикстуры для only the visible comparison recipient changes with keyboard | keyboard | create profile 0,08 мс, launch Electron 147,56 мс, close Electron 36,94 мс, remove profile 2,13 мс | 7 | 6 | замер |
| 843,00 | investigation.spec.ts · archive only replays and exports its selected source with mouse | mouse | операторские действия, права и архив в ходе диагностики | 8 | 8 | пройден |
| 197,17 | Фикстуры для archive only replays and exports its selected source with mouse | mouse | create profile 0,07 мс, launch Electron 155,41 мс, close Electron 39,63 мс, remove profile 2,06 мс | 7 | 6 | замер |
| 719,00 | investigation.spec.ts · archive only replays and exports its selected source with keyboard | keyboard | операторские действия, права и архив в ходе диагностики | 8 | 8 | пройден |
| 179,71 | Фикстуры для archive only replays and exports its selected source with keyboard | keyboard | create profile 0,06 мс, launch Electron 141,19 мс, close Electron 36,22 мс, remove profile 2,25 мс | 7 | 6 | замер |
| 1 136,00 | investigation.spec.ts · private log lookup follows the original operation and living chat | desktop | операторские действия, права и архив в ходе диагностики | 10 | 10 | пройден |
| 184,02 | Фикстуры для private log lookup follows the original operation and living chat | desktop | create profile 0,06 мс, launch Electron 144,37 мс, close Electron 37,12 мс, remove profile 2,47 мс | 7 | 6 | замер |
| 1 927,00 | investigation.spec.ts · mouse > read both targets or only the granted one | desktop | операторские действия, права и архив в ходе диагностики | 8 | 8 | пройден |
| 197,91 | Фикстуры для read both targets or only the granted one | desktop | create profile 0,12 мс, launch Electron 154,70 мс, close Electron 39,78 мс, remove profile 3,32 мс | 7 | 6 | замер |
| 1 815,00 | investigation.spec.ts · keyboard > read both targets or only the granted one | desktop | операторские действия, права и архив в ходе диагностики | 8 | 8 | пройден |
| 192,78 | Фикстуры для read both targets or only the granted one | desktop | create profile 0,08 мс, launch Electron 149,02 мс, close Electron 41,25 мс, remove profile 2,42 мс | 7 | 6 | замер |
| 567,00 | layout.spec.ts · keeps the mockup dimensions, readable text and local assets at each boundary | desktop | адаптивная вёрстка, модальные окна и восстановление фокуса | 7 | 7 | пройден |
| 205,18 | Фикстуры для keeps the mockup dimensions, readable text and local assets at each boundary | desktop | create profile 0,06 мс, launch Electron 149,60 мс, close Electron 53,06 мс, remove profile 2,46 мс | 7 | 6 | замер |
| 343,00 | layout.spec.ts · keyboard shell and modal focus | desktop | адаптивная вёрстка, модальные окна и восстановление фокуса | 7 | 7 | пройден |
| 194,24 | Фикстуры для keyboard shell and modal focus | desktop | create profile 0,07 мс, launch Electron 151,89 мс, close Electron 39,78 мс, remove profile 2,50 мс | 7 | 6 | замер |
| 383,00 | layout.spec.ts · the narrow drawer closes before focus returns to the header | desktop | адаптивная вёрстка, модальные окна и восстановление фокуса | 7 | 7 | пройден |
| 188,32 | Фикстуры для the narrow drawer closes before focus returns to the header | desktop | create profile 0,07 мс, launch Electron 148,55 мс, close Electron 37,29 мс, remove profile 2,41 мс | 7 | 6 | замер |
| 323,00 | layout.spec.ts · search restores a visible control when resizing hides the opener | desktop | адаптивная вёрстка, модальные окна и восстановление фокуса | 7 | 7 | пройден |
| 187,72 | Фикстуры для search restores a visible control when resizing hides the opener | desktop | create profile 0,07 мс, launch Electron 149,49 мс, close Electron 35,89 мс, remove profile 2,28 мс | 7 | 6 | замер |
| 564,00 | layout.spec.ts · Shift+Tab keeps the focused search result clear of the dialog header | desktop | адаптивная вёрстка, модальные окна и восстановление фокуса | 7 | 7 | пройден |
| 201,95 | Фикстуры для Shift+Tab keeps the focused search result clear of the dialog header | desktop | create profile 0,06 мс, launch Electron 148,96 мс, close Electron 50,45 мс, remove profile 2,48 мс | 7 | 6 | замер |
| 482,00 | layout.spec.ts · closing the upper React dialog restores focus inside the lower dialog | desktop | адаптивная вёрстка, модальные окна и восстановление фокуса | 7 | 7 | пройден |
| 192,73 | Фикстуры для closing the upper React dialog restores focus inside the lower dialog | desktop | create profile 0,09 мс, launch Electron 153,12 мс, close Electron 37,28 мс, remove profile 2,24 мс | 7 | 6 | замер |
| 409,00 | layout.spec.ts · a disappearing chat result returns focus to the search field | desktop | адаптивная вёрстка, модальные окна и восстановление фокуса | 7 | 7 | пройден |
| 189,62 | Фикстуры для a disappearing chat result returns focus to the search field | desktop | create profile 0,08 мс, launch Electron 149,68 мс, close Electron 37,70 мс, remove profile 2,16 мс | 7 | 6 | замер |
| 443,00 | layout.spec.ts · resizing moves focus from disappearing sidebar controls to the toggle | desktop | адаптивная вёрстка, модальные окна и восстановление фокуса | 7 | 7 | пройден |
| 192,98 | Фикстуры для resizing moves focus from disappearing sidebar controls to the toggle | desktop | create profile 0,06 мс, launch Electron 151,19 мс, close Electron 39,21 мс, remove profile 2,52 мс | 7 | 6 | замер |
| 344,00 | layout.spec.ts · physical KeyK opens search and holding Escape closes only the top layer | desktop | адаптивная вёрстка, модальные окна и восстановление фокуса | 10 | 10 | пройден |
| 192,45 | Фикстуры для physical KeyK opens search and holding Escape closes only the top layer | desktop | create profile 0,07 мс, launch Electron 145,29 мс, close Electron 44,97 мс, remove profile 2,13 мс | 7 | 6 | замер |
| 309,00 | layout.spec.ts · search uses 95vw on narrow windows and Send stays round | desktop | адаптивная вёрстка, модальные окна и восстановление фокуса | 7 | 7 | пройден |
| 194,25 | Фикстуры для search uses 95vw on narrow windows and Send stays round | desktop | create profile 0,06 мс, launch Electron 150,91 мс, close Electron 41,01 мс, remove profile 2,26 мс | 7 | 6 | замер |
| 383,00 | layout.spec.ts · removing a focused sidebar chat restores focus at 1100px | 1100px | адаптивная вёрстка, модальные окна и восстановление фокуса | 7 | 7 | пройден |
| 187,72 | Фикстуры для removing a focused sidebar chat restores focus at 1100px | 1100px | create profile 0,07 мс, launch Electron 149,63 мс, close Electron 35,88 мс, remove profile 2,14 мс | 7 | 6 | замер |
| 341,00 | layout.spec.ts · removing a focused sidebar chat restores focus at 800px | 800px | адаптивная вёрстка, модальные окна и восстановление фокуса | 7 | 7 | пройден |
| 184,01 | Фикстуры для removing a focused sidebar chat restores focus at 800px | 800px | create profile 0,07 мс, launch Electron 145,79 мс, close Electron 35,89 мс, remove profile 2,26 мс | 7 | 6 | замер |
| 365,00 | navigation.spec.ts · reloads the IDE with a fragment in its URL | desktop | переходы и восстановление доверенного маршрута IPC | 8 | 8 | пройден |
| 212,95 | Фикстуры для reloads the IDE with a fragment in its URL | desktop | create profile 0,09 мс, launch Electron 158,69 мс, close Electron 51,10 мс, remove profile 3,07 мс | 7 | 6 | замер |
| 316,00 | navigation.spec.ts · restores the surviving document after stopping two reloads | desktop | переходы и восстановление доверенного маршрута IPC | 8 | 8 | пройден |
| 197,60 | Фикстуры для restores the surviving document after stopping two reloads | desktop | create profile 0,06 мс, launch Electron 154,19 мс, close Electron 40,92 мс, remove profile 2,43 мс | 7 | 6 | замер |
| 300,00 | navigation.spec.ts · restores the session bridge when the same document returns to the trusted route | desktop | переходы и восстановление доверенного маршрута IPC | 8 | 8 | пройден |
| 187,03 | Фикстуры для restores the session bridge when the same document returns to the trusted route | desktop | create profile 0,07 мс, launch Electron 147,30 мс, close Electron 37,53 мс, remove profile 2,12 мс | 7 | 6 | замер |
| 2 177,00 | replay.spec.ts · export ignores search and replay never executes | desktop | архив, экспорт и воспроизведение без побочных действий | 8 | 8 | пройден |
| 211,84 | Фикстуры для export ignores search and replay never executes | desktop | create profile 0,07 мс, launch Electron 171,68 мс, close Electron 37,90 мс, remove profile 2,20 мс | 7 | 6 | замер |
| 1 637,00 | studio.spec.ts · catalog publishes only a verified working copy | desktop | редактирование и публикация инструментов | 8 | 8 | пройден |
| 195,69 | Фикстуры для catalog publishes only a verified working copy | desktop | create profile 0,07 мс, launch Electron 150,05 мс, close Electron 43,17 мс, remove profile 2,40 мс | 7 | 6 | замер |
| 810,00 | studio.spec.ts · approved SSH revisions open drafts and return to diagnostics | desktop | редактирование и публикация инструментов | 8 | 8 | пройден |
| 195,54 | Фикстуры для approved SSH revisions open drafts and return to diagnostics | desktop | create profile 0,08 мс, launch Electron 148,32 мс, close Electron 44,93 мс, remove profile 2,21 мс | 7 | 6 | замер |
| 288,00 | window.spec.ts · exposes only the session bridge and blocks reading a file outside the document | desktop | граница Electron, навигация, подписки и профиль | 8 | 8 | пройден |
| 189,76 | Фикстуры для exposes only the session bridge and blocks reading a file outside the document | desktop | create profile 0,06 мс, launch Electron 148,85 мс, close Electron 38,81 мс, remove profile 2,04 мс | 7 | 6 | замер |
| 277,00 | window.spec.ts · delivers session changes and releases subscriptions and resources on window close | desktop | граница Electron, навигация, подписки и профиль | 8 | 8 | пройден |
| 179,31 | Фикстуры для delivers session changes and releases subscriptions and resources on window close | desktop | create profile 0,05 мс, launch Electron 146,27 мс, close Electron 30,93 мс, remove profile 2,07 мс | 7 | 6 | замер |
| 495,00 | window.spec.ts · preserves access requests in one document and revokes them on reload | desktop | граница Electron, навигация, подписки и профиль | 10 | 10 | пройден |
| 185,32 | Фикстуры для preserves access requests in one document and revokes them on reload | desktop | create profile 0,06 мс, launch Electron 148,01 мс, close Electron 35,26 мс, remove profile 1,99 мс | 7 | 6 | замер |
| 285,00 | window.spec.ts · discards a snapshot held across reload and reads from the new document | desktop | граница Electron, навигация, подписки и профиль | 8 | 8 | пройден |
| 185,43 | Фикстуры для discards a snapshot held across reload and reads from the new document | desktop | create profile 0,08 мс, launch Electron 143,13 мс, close Electron 40,11 мс, remove profile 2,12 мс | 7 | 6 | замер |
| 507,00 | window.spec.ts · starts the built product with an isolated profile | desktop | граница Electron, навигация, подписки и профиль | 8 | 8 | пройден |
| 2,99 | Фикстуры для starts the built product with an isolated profile | desktop | create profile 0,06 мс, remove profile 2,93 мс | 7 | 6 | замер |
| 323,00 | window.spec.ts · loads the SSH registry without starting a client for invalid schema | desktop | граница Electron, навигация, подписки и профиль | 8 | 8 | пройден |
| 2,23 | Фикстуры для loads the SSH registry without starting a client for invalid schema | desktop | create profile 0,06 мс, remove profile 2,16 мс | 7 | 6 | замер |
| 329,00 | window.spec.ts · loads the SSH registry without starting a client for duplicate ID | desktop | граница Electron, навигация, подписки и профиль | 8 | 8 | пройден |
| 2,29 | Фикстуры для loads the SSH registry without starting a client for duplicate ID | desktop | create profile 0,05 мс, remove profile 2,24 мс | 7 | 6 | замер |
| 343,00 | window.spec.ts · loads the SSH registry without starting a client for config outside the profile | desktop | граница Electron, навигация, подписки и профиль | 8 | 8 | пройден |
| 1,83 | Фикстуры для loads the SSH registry without starting a client for config outside the profile | desktop | create profile 0,06 мс, remove profile 1,77 мс | 7 | 6 | замер |
| 323,00 | window.spec.ts · loads the SSH registry without starting a client for empty list | desktop | граница Electron, навигация, подписки и профиль | 8 | 8 | пройден |
| 2,12 | Фикстуры для loads the SSH registry without starting a client for empty list | desktop | create profile 0,05 мс, remove profile 2,06 мс | 7 | 6 | замер |
| 326,00 | window.spec.ts · loads the SSH registry without starting a client for valid profile | desktop | граница Electron, навигация, подписки и профиль | 8 | 8 | пройден |
| 2,07 | Фикстуры для loads the SSH registry without starting a client for valid profile | desktop | create profile 0,06 мс, remove profile 2,00 мс | 7 | 6 | замер |
| 1 869,00 | window.spec.ts · start:isolated sends a private cache location to Electron before startup | desktop | граница Electron, навигация, подписки и профиль | 10 | 10 | пройден |
| 1,29 | Фикстуры для start:isolated sends a private cache location to Electron before startup | desktop | create profile 0,07 мс, remove profile 1,23 мс | 7 | 6 | замер |
| 270,00 | window.spec.ts · refuses start:isolated without a profile before launching Electron | desktop | граница Electron, навигация, подписки и профиль | 9 | 9 | пройден |
| 0,64 | Фикстуры для refuses start:isolated without a profile before launching Electron | desktop | create profile 0,06 мс, remove profile 0,59 мс | 7 | 6 | замер |
| 25 747,32 | Wall Playwright | desktop | Время самого Playwright, включая хуки и два worker | 7 | 6 | замер |

Фикстуры отражены для 53 случаев. Сумма по worker 8,625 с. create profile × 53 за 0,004 с, launch Electron × 45 за 6,691 с, close Electron × 45 за 1,806 с, remove profile × 53 за 0,124 с.

**Итого 45,342 с по тестам и командам. Настенное время 28,900 с.**

## QuickJS · гостевая интеграция

Вне verify full проверяется нативный запуск worker в отдельном гостевом ядре Linux. Гость выполняет плагин и SDK-вызов под непривилегированным пользователем. Критичность 9/10.

Используется готовый образ T26 с QEMU. Один docker run устанавливает зависимости из офлайн-кэша, собирает worker и C-компоненты, готовит initramfs и загружает гостя без сети. Гость выключается после случая. Docker удаляет контейнер, Make удаляет временный снимок. Разница между wall и суммой команд включает подготовку контейнера, установку и завершение.

| Время, мс | Тест или этап | Вариант | Что проверяется или выполняется | Критичность | Необходимость | Результат |
| ---: | --- | --- | --- | ---: | ---: | --- |
| 13 770,00 | Гостевая проверка плагинов | отдельный T26 | Один runner без сети, сборка worker и C sandbox, QEMU с initramfs, удаление контейнера | 9 | 9 | пройден |
| 481,00 | T26 | worker | Сборка входа workers | 8 | 8 | пройден |
| 520,00 | T26 | sandbox | Компиляция C sandbox и launcher | 8 | 8 | пройден |
| 1 587,25 | qemu.ts · Гостевое выполнение QuickJS | T26 plugin | Непривилегированный UID, нативный launcher, один SDK-вызов, скрытый process, 42 на выходе и ноль живых worker | 9 | 9 | пройден |
| 11 848,00 | T26 | guest | Сборка initramfs, загрузка гостя, тест и poweroff | 8 | 8 | пройден |

**Итого 2,588 с по тестам и командам. Настенное время 13,770 с.**

## Упаковка и проверка переносимого приложения

После desktop собирается portable-пакет и запускается в отдельном контейнере с пакетом для чтения. Проверяются запускаемость, первый ввод, повторное открытие профиля, IPC и освобождение процессов. Критичность 10/10.

Один контейнер упаковывает программу. Другой запускает её с пакетом, смонтированным только для чтения. Строки fresh-profile и same-profile входят в общий тест. Первый запуск создаёт профиль, второй использует его повторно. После теста профиль удаляется.

| Время, мс | Тест или этап | Вариант | Что проверяется или выполняется | Критичность | Необходимость | Результат |
| ---: | --- | --- | --- | ---: | ---: | --- |
| 869,00 | Подготовка runner | package:dir | Снимок разрешённых файлов, один docker run, установка pnpm из офлайн-кэша, для GUI старт Xvfb | 8 | 8 | пройден |
| 111,00 | Завершение runner | package:dir | Выход из контейнера, удаление tmpfs и снимка Make, для GUI остановка Xvfb | 8 | 8 | пройден |
| 751,39 | Упаковка | package:dir | Подготовленные выходы и digest сборки, копирование Electron и ресурсов | 10 | 10 | пройден |
| 902,00 | Подготовка runner | artifact | Снимок разрешённых файлов, один docker run, установка pnpm из офлайн-кэша, для GUI старт Xvfb | 8 | 8 | пройден |
| 111,00 | Завершение runner | artifact | Выход из контейнера, удаление tmpfs и снимка Make, для GUI остановка Xvfb | 8 | 8 | пройден |
| 739,57 | Сбор Playwright | artifact | Регистрация тестов обоих worker и сверка ожидаемых файлов | 8 | 6 | замер |
| 2 622,15 | Playwright и сборка фикстур | artifact | Запуск всего проекта. Для desktop перед тестами собираются входы Electron и тестовые окна. | 8 | 8 | замер |
| 1 619,00 | artifact.spec.ts · starts and closes the current portable application from an isolated directory | artifact | запуск упакованного продукта, действия IPC и остановка всех процессов | 8 | 8 | пройден |
| 5,23 | Фикстуры для starts and closes the current portable application from an isolated directory | artifact | create profile 0,15 мс, remove profile 5,08 мс | 7 | 6 | замер |
| 812,47 | Запуск portable | fresh-profile | Первый ввод за 758 мс, процессов 4, уведомлений 1. Проверка выхода всех процессов. | 10 | 10 | пройден |
| 786,34 | Запуск portable | same-profile | Первый ввод за 745 мс, процессов 4, уведомлений 1. Проверка выхода всех процессов. | 10 | 10 | пройден |
| 1 981,71 | Wall Playwright | artifact | Время самого Playwright, включая хуки и два worker | 7 | 6 | замер |

**Итого 2,370 с по тестам и командам. Настенное время 6,155 с.**
