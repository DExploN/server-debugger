# 8. Сквозная приёмка и сборка

[↑ План реализации](2026-12-23-server-debugger.md) · [Оглавление](README.md) · [Приёмка стенда](../../specs/tests/scenarios/README.md) · [Сценарии](../../specs/application/chats.md)

Сопоставление с макетом, совместные сценарии и проверка артефакта без установки. Обязательны [границы и порядок работы](2026-12-23-server-debugger.md#rules).

## Карта файлов

- `tests/e2e/` запускает собранное приложение с синтетическим собеседником и тестовым профилем, без подключения к рабочей подписке. Визуальные данные используются только для сравнения экрана.
- `tests/integration/` проходит путь от вызова утилиты до настоящего SSH/SFTP и драйвера БД без Electron. Контроллер проверяет удалённую сторону.
- `scripts/verify.mjs` проверяет полный состав, результаты и очистку. `scripts/package.mjs` собирает переносимый каталог в закрытой области проекта. Никаких установщиков, регистрации приложения, публикации или системных изменений.

## Что проверить на ревью

Проверить ложный успех пустого прогона, расхождение между экраном и реальным адресатом, секрет в отчёте о падении, повреждённый архив и зависимости, которые существовали только в исходной копии. В этой главе нельзя компенсировать пропущенный тест успешным запуском другой группы.

### T42

- [ ] **Task 42. Визуальная приёмка и полные маршруты оператора**

  **Зависимости**  [T37](07-workbench.md#t37), [T39](07-workbench.md#t39), [T40](07-workbench.md#t40), [T41](07-workbench.md#t41) · **Спецификация**  [application/chats.md](../../specs/application/chats.md), [application/console.md](../../specs/application/console.md), [plugins/development.md](../../specs/plugins/development.md), [tests/environment/sandbox.md](../../specs/tests/environment/sandbox.md)

  **Файлы**
  - Создать `tests/e2e/reference.ts`, `tests/fixtures/operator-session.ts`
  - Изменить `tests/e2e/desktop-fixture.ts`, `playwright.config.ts`, `src/renderer/ui/theme.css`, `src/renderer/features/plugins/studio.css`
  - Тесты `tests/e2e/design.spec.ts`, `tests/e2e/investigation.spec.ts`

  **Интерфейсы**
  - Вход — [index.html](../../../mockups/index.html), [chat.html](../../../mockups/chat.html), [audit.js](../../../mockups/audit.js), сборка T34–T41 и фикстура с управляемыми входящими событиями T29. UI и preload настоящие.
  - Выход — `captureState(name: string, viewport: Viewport): Promise<ScreenEvidence>` и два набора проверок Playwright. ScreenEvidence связывает размер, область, доступные имена, фокус, измеренную геометрию и снимок без реквизитов.

  - [ ] **T42.1** Добавить тест `compare the same visible state`. Один шрифт, масштаб, данные и часы для эталона и сборки. Сначала контрольным сдвигом кнопки на 12px в тестовой копии убедиться, что сравнение ловит расхождение. Убрать сдвиг, проверить реальные состояния.

    ```ts
    expect([detectedShift, missingRequiredControls, clippedPrimaryActions]).toEqual([true,0,0])
    expect([cssDeltaMax,focusLost,unhandledErrors]).toEqual([expect.any(Number),0,0])
    expect(cssDeltaMax).toBeLessThanOrEqual(2)
    ```

  - [ ] **T42.2** Запустить `pnpm build && pnpm test:e2e tests/e2e/design.spec.ts`. Ожидать FAIL — контрольное расхождение не обнаружено либо измеренный элемент не совпал с ориентиром.
  - [ ] **T42.3** В `investigation.spec.ts` добавить тест `read both targets or only the granted one`. В двух новых чатах выбрать оба сервера. В первом разрешить оба контейнера, во втором разрешить prod и отказать stage. Подтвердить требуемые шаблоны чтения отдельно. Для каждого адресата посчитать вызовы чтения на порте T18, ответы с логом в чате и операции чтения в консоли. Отделить запрос метаданных и уведомление об отказе от чтения. Сопоставить события по ID действия, чату, узлу и экземпляру, исключить дубли и посторонние старты.

    ```ts
    expect(both.byServer).toEqual({"prod-web":[1,1,1],"stage-web":[1,1,1]})
    expect(partial.byServer).toEqual({"prod-web":[1,1,1],"stage-web":[0,0,0]})
    expect(partial.denied).toEqual(["stage-web"])
    expect([both.unrequestedStarts,partial.unrequestedStarts]).toEqual([0,0])
    ```

  - [ ] **T42.4** Отдельно запустить `pnpm build && pnpm test:e2e tests/e2e/investigation.spec.ts`. Ожидать FAIL — второй узел теряется либо отказ на одном узле меняет исполнение на другом. Сбой сравнения макета не должен скрыть этот RED.
  - [ ] **T42.5** В `reference.ts` открыть макет в отдельном непривилегированном контексте без моста и сети. Из `desktop-fixture.ts` запустить ту же сборку, что в T02, через тестовую композицию поставщиков. Не добавлять переключатели обхода правил в продукт. Подставлять события и подготовленные данные, включая шесть строк PostgreSQL. Не использовать демонстрационный execute для проверки ядра.
  - [ ] **T42.6** Сопоставить размеры 1440×900, 1100×760 и 800×700. Снять чат 502, раскрытый инструмент, SSH-диалог, SQL-редактор, выбор и предпросмотр, сравнение, консоль, каталог и студию. Для общих блоков допускается предложенная погрешность 2 CSS px. Сравнить палитру, типографику, расстояния и порядок фокуса. Отдельно предъявить добавленные элементы T35–T38. Не маскировать целые панели. Проверить узкие окна, длинные значения и 200% масштаба.
  - [ ] **T42.7** В `investigation.spec.ts` пройти восемь маршрутов из таблицы ниже мышью и с клавиатуры. Для каждого шага сопоставить показанную цель, получателя и наблюдаемый вызов. Зарегистрировать пустую историю, загрузку, отмену, отказ, повторное открытие, ошибку и неизвестный исход. Добавить текст с HTML в вывод и убедиться в отсутствии исполнения и сетевой загрузки.
  - [ ] **T42.8** Устранить обнаруженные расхождения в компонентах T34–T41, сохранив исходные mockups неизменными. Для дополнительных состояний согласовать визуальный язык с соседними формами. Отключать захват и трассировку во время ввода секретов. Сохранить обезличенные сравнения только внутри прогона, просмотреть отличия попарно.
  - [ ] **T42.9** Проверить `pnpm build && pnpm test:e2e tests/e2e/design.spec.ts && pnpm test:e2e tests/e2e/investigation.spec.ts`. Ожидать PASS — проверены все размеры и маршруты, у значимых отличий есть объяснение, нет потерянных решений, недоступных кнопок и незапрошенных эффектов.
  - [ ] **T42.10** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T42 verify mockup fidelity and complete operator journeys"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

#### Контрольные маршруты T42

| Вход | Что обязательно проверить |
| --- | --- |
| «Проверь nginx на обоих серверах» | Два разрешения дают по одному чтению, ответу и записи на каждом узле. В другом чате отказ на stage оставляет одно чтение на prod |
| «Перезапусти nginx на stage-web» | Сам доступ не даёт перезапуска. После допуска контейнера показать эффект и запросить отдельное согласие. При отмене ноль запусков |
| «Выполни hostname на prod-web» → whoami | В журнале только отредактированная команда. При переходе в разработку вместо запуска — ноль записей |
| «Сравни конфиги nginx» | Обе стороны, два чтения, отказ оставляет файлы, подтверждение меняет только получателя, без рестарта |
| «Проверить запрос» в карточке 502 | Выбор приватной выдачи, скрытых строк и столбцов, возврат из предпросмотра, точное сообщение |
| Новый чат → SELECT 42 | Сервер и БД до запуска, три режима по очереди. Результаты другого чата не видны |
| «Плагины» → «Редактировать» → «К чату» | Сохранность черновика, запроса и таблицы. После публикации следующая диагностика получает новую редакцию |
| «Консоль» → «Загрузить JSONL» → «К сессии» | Область фильтра, шаги просмотра и выбор источника выгрузки. Архив не запускает операции |

### T43

- [x] **Task 43. Сквозная проверка сессий, изоляции, секретов и независимого контроля**

  **Зависимости**  [T12](02-environment.md#t12), [T16](03-remote.md#t16), [T17](03-remote.md#t17), [T18](03-remote.md#t18), [T22](04-databases.md#t22), [T23](04-databases.md#t23), [T24](04-databases.md#t24), [T26](05-plugins.md#t26), [T31](06-codex.md#t31), [T40](07-workbench.md#t40) · **Спецификация**  [tests/scenarios/README.md](../../specs/tests/scenarios/README.md), [tests/scenarios/sessions.md](../../specs/tests/scenarios/sessions.md), [tests/environment/run.md](../../specs/tests/environment/run.md), [tests/environment/sandbox.md](../../specs/tests/environment/sandbox.md)

  **Файлы**
  - Создать `tests/environment/session-cases.mjs`, `tests/fixtures/initiator.ts`, `tests/fixtures/operator.ts`, `tests/fixtures/audit-faults.ts`
  - Изменить `tests/environment/scenarios.mjs`, `tests/environment/topology.mjs`, `tests/environment/db.mjs`, `tests/environment/observe.mjs`, `tests/contracts/topology.test.mjs`
  - Тесты `tests/integration/sessions.test.ts`, `tests/integration/reopen.test.ts`, `tests/contracts/parallel.test.mjs`

  **Интерфейсы**
  - Вход — `run`, `invokeTool`, `decide`, `entries`, `exportLog`, `readArchive` и `leakSites`. Управляемые инициатор и оператор не заменяют реестр, допуск, транспорт, драйвер, журнал и выдачу.
  - Выход — Сценарии `sessions` и `reopen` с независимыми доказательствами исходов по конкретным маркерам. `parallel.test.mjs` запускает два прогона с одинаковыми алиасами и разными файлами и строками БД.

  - [x] **T43.1** Добавить тест `one chronology and no cross-chat access`. Сохранить ID из `openChat` как `a` для двух серверов и `b` только для test-stage. В новом журнале выполнить SSH на prod из A, SFTP на stage из B, приватный SQL на prod из A. Подключение A к общему узлу проверить отдельным случаем, где совпадает разрешённая цель обоих чатов.

    ```ts
    expect(log.map(x => [x.seq,x.chatId,x.type])).toEqual([[1,a,"SSH"],[2,b,"SFTP"],[3,a,"SQL"]])
    expect([foreignResult.code,foreignConnection.code,replayStarts]).toEqual(["DENIED","DENIED",0])
    expect([liveAfterA,remainingB,originalAppendedLines,duplicateStarts]).toEqual([0,true,1,0])
    expect(leakSites(allOutputs,secretAndDsnMarkers)).toEqual([])
    expect(leakSites({rawJournal,privateExport,reexport},allPrivateCells)).toEqual([])
    ```

  - [x] **T43.2** Запустить `node --test tests/contracts/parallel.test.mjs`. Ожидать FAIL — параллельные прогоны смешивают маркеры или второй прекращается с очисткой первого.
  - [x] **T43.3** Зарегистрировать обе выборки и проверить конфигурацию двух узлов и PostgreSQL через T10. Запустить `pnpm test:integration sessions` и получить отдельный RED при отсутствии связанного маршрута. Использовать действующий стек глав 1–6 с реальными целями стенда и раздельными подтверждениями, без окна и реальной модели. Для совпадающей цели сделать отдельную пару чатов с доступом к test-prod. Положительный контроль перед каждым запретом доказывает работоспособность наблюдателя.
  - [x] **T43.4** Проверить правку, отказ, отзыв, смену цели, двойное подтверждение, закрытие чата до и после отправки и другой активный чат. Считать обращения на сервере и различать их от подготовительных. В отдельном сценарии проверить маркер записи ровно один раз. Сравнить всплывающие данные оператора, выход инструментов, последующие сообщения и журнал в каждом режиме. Выгрузки по разным чатам и узлам собираются в исходную последовательность без дублей.
  - [x] **T43.5** В `sessions.test.ts` добавить `audit failures and damaged import cannot trigger a retry`. Подготовить два независимых файла и два ключа. Считать строки по уникальному маркеру на сервере через T12. Снять показания до сбоя, после действия и после повторного открытия. Для повреждённого архива сверить счётчики обращений и содержимое обеих целей до и после попытки загрузки.

    ```ts
    expect([beforePrepare,afterPrepareError,afterPrepareReopen]).toEqual([0,0,0])
    expect([beforeFinish,afterFinishError,afterFinishReopen,afterReplay]).toEqual([0,1,1,1])
    expect([prepareError,finishError,confirmedOutcome,recovered]).toEqual(["AUDIT_IO","AUDIT_IO","ok","unknown"])
    expect([importRejected,sameLiveSession,unchangedTargets]).toEqual([true,true,true])
    expect([archiveStarts,archiveConnections,retryStarts]).toEqual([0,0,0])
    expect(leakSites({importError,report,liveExport},[damagedMarker,...allPrivateCells])).toEqual([])
    ```

  - [x] **T43.6** Отдельно получить RED на `pnpm test:integration sessions` при нарушении одного из инвариантов T43.5. В `audit-faults.ts` подставить ошибку одного вызова записи в порт приватного файла, сохранив реальный JSONL и транспорт. В первом случае сорвать `prepare` до отправки, во втором — `finish` после подтверждённого сервером добавления. Диск не заполнять. Переоткрыть ядро с тем же томом и новым sessionId. Во втором случае повторить прежний ключ и попытаться выполнить конфликтующую запись до сверки. Требовать неизвестный исход и отсутствие новых стартов. Независимо испортить последнюю строку корректной выгрузки, добавить закрытый маркер и текст операции. Проверить отказ `readArchive`, сохранность живой сессии, отсутствие эффектов на наблюдателе и утечек в диагностике.
  - [x] **T43.7** Повторить успешный и неуспешный вход с уникальным синтетическим секретом. Включить в `allOutputs` протокол агента, плагин, stderr, исключения, файлы журнала, экспорт, повторный экспорт и сформированный тестовый отчёт. В контролируемом отрицательном тесте проверить, что утечка выявлена и напечатано только имя канала. В приватной выдаче проверить отсутствие всех исходных значений даже после передачи фрагмента.
  - [x] **T43.8** В `reopen` перенести три сценария ручной песочницы внутрь прогона. Сверить две строки 502 через IDE и контроль, наличие файла по SFTP, роли блокировки T24 и перенос двух конфигов T16. Повторное открытие ядра в том же окружении сохраняет серверную правку. После явного восстановления фикстуры вернуть исходные байты, после остановки своего узла исключить переход на другой профиль. Профиль на хосте не создавать.
  - [x] **T43.9** Запустить два прогона с разными контрольными маркерами в файлах и БД. Удержать второй до полной очистки первого, проверить данные до и после. Сверить неизменность исходников, отказ при намеренном сбое, ненулевой код и остатки по ID. Для каждого выбранного сценария должно быть доказано выполнение и успешная очистка.
  - [x] **T43.10** Проверить `node --test tests/contracts/topology.test.mjs && pnpm test:integration sessions && pnpm test:integration reopen && node --test tests/contracts/parallel.test.mjs`. Ожидать PASS — ядро и независимый наблюдатель согласны, один общий порядок, ни одной утечки, закрытие A не остановило B, соседние прогоны изолированы.
  - [x] **T43.11** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T43 verify the complete diagnostic flow with independent evidence"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T44

- [ ] **Task 44. Проверка сборки в изоляции и точная фиксация состояния проекта**

  **Зависимости**  [T42](08-acceptance.md#t42), [T43](08-acceptance.md#t43) · **Спецификация**  [README.md](../../specs/README.md), [application/README.md](../../specs/application/README.md), [plugins/README.md](../../specs/plugins/README.md), [tests/README.md](../../specs/tests/README.md), [tests/environment/run.md](../../specs/tests/environment/run.md)

  **Файлы**
  - Создать `scripts/package.mjs`, `scripts/verify.mjs`, `tests/fixtures/verify.mjs`
  - Изменить `package.json`, `pnpm-lock.yaml`, `playwright.config.ts`, `README.md`, `docs/README.md`, `docs/specs/README.md`, `docs/specs/application/README.md`, `docs/specs/operations/README.md`, `docs/specs/plugins/README.md`, `docs/specs/tests/README.md`
  - Тесты `tests/contracts/verify.test.mjs`, `tests/e2e/artifact.spec.ts`, `tests/contracts/docs.test.mjs`

  **Интерфейсы**
  - Вход — Все задачи T01–T43. Проверенный срез процессов и тестов, исходники и lock-файл, приватная область артефактов без внешних профилей.
  - Выход — `pnpm package:dir` создаёт переносимую папку Ubuntu в `SD_OUT`. `pnpm verify` проверяет весь набор и возвращает 0 только после всех обязательных тестов, проверок артефакта, документации и очистки.

  - [ ] **T44.1** Добавить тест `no green on missing suite or case`. По одному убрать движок, обнулить набор, вызвать ошибку утверждения, сорвать очистку, удалить preload и сломать ссылку. В непустом наборе с двумя обязательными тестами поочерёдно пропустить второй, удалить его из отчёта и подменить дублем первого. Подложить пакет предыдущего прогона. Прогнать контроль с полным набором.

    ```js
    assert.deepEqual(invalidRuns.map(r => r.exitCode),[1,1,1,1,1,1])
    assert.deepEqual([oneSkipped,oneAbsent,oneDuplicated,stalePackage].map(r => r.exitCode),[1,1,1,1])
    assert.deepEqual(complete.packageSteps,["desktop","package:dir","artifact"])
    assert.equal(complete.exitCode,0)
    assert.deepEqual(complete.missingScenarios,[])
    assert.deepEqual(complete.remainingResources,[])
    ```

  - [ ] **T44.2** Запустить `node --test tests/contracts/verify.test.mjs`. Ожидать FAIL — пропуск проверки или ошибка очистки дают ложный успех.
  - [ ] **T44.3** Для каждого `pnpm verify` выделить новый пустой `SD_OUT` в приватной области. В `package.mjs` создать новый `SD_OUT/package` только из проверенных выходов `SD_OUT/dist` этого прогона и локально подготовленного Electron. Включить preload, workers, WASM и схемы. Проверить внешние пути бинарников и совместимость ABI используемых модулей. Разделить неизменяемую сборку, рабочий каталог плагинов в проекте и изменяемые данные прогона. Не включать личные данные, доступы, исходники сторонних IDE, макет или стенд.
  - [ ] **T44.4** В `playwright.config.ts` разделить проекты. `desktop` исключает `artifact.spec.ts`, `artifact` выбирает только его. В `artifact.spec.ts` проверить путь и идентификатор текущей сборки и запустить артефакт из отдельного закрытого каталога без доступа к исходным dist и node_modules разработчика. Проверить первый доступный ввод, мост, загрузку декларации, программного исполнителя, драйверов, ошибки недостающего профиля, завершение и повторное открытие. Проверить фактический выход дочерних процессов и освобождение подписок. Для холодной и повторной загрузки зафиксировать времена и счётчики, без произвольного обещания производительности.
  - [ ] **T44.5** В `verify.mjs` до запуска определить по исходникам и явному перечню обязательных случаев ожидаемые ID набора, файла, сценария и варианта. Сверять с отчётами текущего прогона по каждому ID. Отсутствие, пропуск, дубликат, чужой runId или ненулевой статус всегда дают ошибку. Проверить отдельно состав интеграции из таблицы ниже. Не выводить ожидания из полученного отчёта.
  - [ ] **T44.6** В одном запуске `verify.mjs` проверить `pnpm install --offline --frozen-lockfile --ignore-scripts`, `pnpm check`, `pnpm build`, `pnpm check:codex`, `pnpm test:unit`, `node --test tests/contracts/*.test.mjs`, `pnpm test:ui` и `pnpm test:integration`. Затем строго по порядку `pnpm test:e2e --project=desktop`, `pnpm package:dir`, `pnpm test:e2e tests/e2e/artifact.spec.ts`. При ошибке сборки не запускать предыдущий пакет. Очистку и сверку отчётов выполнить и при ошибке.
  - [ ] **T44.7** Обновить README и разделы спецификаций с проверенными командами, режимами, ограничениями и нерешёнными вопросами. Отделить работу макета, изолированного стенда, синтетического провайдера и проверенной сборки. Явно отметить границы проверки реального Codex, SSH, Docker, ссылок, sudo и долговременного хранения. Не добавлять задания на настройку машины пользователя.
  - [ ] **T44.8** В `docs.test.mjs` проверить все относительные ссылки, путь от корневого README и навигацию вверх для новых документов. Сверить `git diff --check` и перечень новых файлов. Проверить отсутствие артефактов, личных данных и следов запуска в рабочем дереве. Завершить с кратким обезличенным отчётом по наборам и очистке.
  - [ ] **T44.9** Проверить `node --test tests/contracts/verify.test.mjs && node --test tests/contracts/docs.test.mjs && pnpm verify`. Ожидать PASS — нет пропусков или утечек, все именованные проверки завершены с кодом 0, переносимая сборка открывается без установки, документация описывает только проверенное.
  - [ ] **T44.10** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T44 verify the isolated desktop artifact and document verified behavior"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

#### Обязательные интеграционные сценарии T44

| Задачи | Имена для `pnpm test:integration` |
| --- | --- |
| [T11](02-environment.md#t11)–[T12](02-environment.md#t12) | `environment`, `ready-one`, `ready-two` |
| [T13](03-remote.md#t13)–[T17](03-remote.md#t17) | `ssh-trust`, `ssh-exec`, `paths`, `sftp`, `pipeline` |
| [T19](04-databases.md#t19)–[T24](04-databases.md#t24) | `tunnel`, `db-postgres`, `db-mysql`, `db-mariadb`, `db-pair`, `db-clickhouse`, `db-locks` |
| [T26](05-plugins.md#t26) | `plugin-stop` |
| [T43](#t43) | `sessions`, `reopen` |
