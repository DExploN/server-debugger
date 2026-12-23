# 3. SSH, файлы, пайплайны и контейнеры

[↑ План реализации](2026-12-23-server-debugger.md) · [Оглавление](README.md) · [SSH, файлы и Docker](../../specs/operations/ssh.md) · [Сценарии](../../specs/tests/scenarios/ssh.md)

Операции на двух тестовых узлах, включая отказы, копирование и обрыв. Обязательны [границы и порядок работы](2026-12-23-server-debugger.md#rules).

## Карта файлов

- `src/host/ssh/` запускает только закреплённый OpenSSH из среды. `src/application/` готовит действия и регистрирует порты в композиции IDE и в runner.
- `plugins/` содержит определения утилит. `tests/integration/` вызывает `invokeTool` из T09. Каждое имя после `test:integration` вносится в `tests/environment/scenarios.mjs` вместе с составом и проверкой результата.
- Контроллер T12 считает помеченные старты отдельно от подготовки и сверяет итог на стороне конкретного сервера.

## Что проверить на ревью

Проверить общий Host *, подмену маршрута, разрыв после записи, одно имя ресурса в разных пространствах и подтверждение всей цепочки до её первого эффекта. Произвольную строку модели нельзя автоматически передавать в shell.

### T13

- [x] **Task 13. Разрешение SSH-алиаса и проверка ключа узла**

  **Зависимости**  [T09](01-core.md#t09), [T12](02-environment.md#t12) · **Спецификация**  [operations/ssh.md](../../specs/operations/ssh.md), [tests/environment/ssh.md](../../specs/tests/environment/ssh.md), [tests/scenarios/ssh.md](../../specs/tests/scenarios/ssh.md)

  **Файлы**
  - Создать `src/host/ssh/target.ts`, `src/host/ssh/client.ts`, `src/application/targets.ts`
  - Изменить `src/main/bootstrap.ts`, `tests/environment/scenarios.mjs`
  - Тесты `tests/unit/ssh-target.test.ts`, `tests/integration/ssh-trust.test.ts`

  **Интерфейсы**
  - Вход — `Session.current`, `prepareAction`, доверенный реестр целей и TestProfile T12. Клиент не передаёт путь к ключу, конфиг или маршрут.
  - Выход — `resolveTarget(s: Scope, id: string): Promise<PinnedTarget>` фиксирует алиас, HostName, User, Port, контекст входа, маршрут и привязку ключа. `openSsh(target: PinnedTarget, use: SshUse): ChildProcess` запускает проверенный клиент. SshUse различает команду, SFTP и туннель.

  - [x] **T13.1** Добавить тест `wildcard is not enrollment`. Оставить только Host *, отдельно сменить порт после показа формы и вложить исполняемую директиву в Include. На стенде независимо удалить ключ узла, заменить его, затем убрать публичный ключ клиента. Положительный контроль вызывает hostname через invokeTool.

    ```ts
    expect([unknown.workConnections, changed.workConnections, executable.configReadsBySsh]).toEqual([0,0,0])
    expect([missing.code, replaced.code, badClient.code]).toEqual(["HOST_KEY","HOST_KEY","AUTH"])
    expect([trusted.starts, missing.starts, replaced.starts, badClient.starts]).toEqual([1,0,0,0])
    expect([trusted.entries, missing.entries, replaced.entries, badClient.entries]).toEqual([1,0,0,0])
    expect(unresolvedAfterReopen).toHaveLength(0)
    expect(knownHostsAfter).toEqual(knownHostsBeforeAttempt)
    ```

  - [x] **T13.2** Запустить `pnpm test:unit tests/unit/ssh-target.test.ts`. Ожидать FAIL — неизвестное имя дошло до рабочего соединения или изменились файлы доверия.
  - [x] **T13.3** В `bootstrap.ts` передать `createSession` только валидированные ID и названия серверов из явного профиля проекта, связанного с `targets.ts`. Без списка целей оставить реестр пустым и показать причину. При ошибке схемы, повторном ID или пути за границами профиля проверить ноль попыток соединения. Не искать профили в домашнем каталоге. В `target.ts` реализовать `resolveTarget`. До `ssh -G` сверить реестр и права, проверить цепочку доверенных включений. Исключить Match exec, LocalCommand, RemoteCommand, ProxyCommand, неожиданные пробросы и непроверяемые переходы. Зафиксировать защищённый профиль без изменяемых входов. Повторяющиеся IdentityFile не терять. `-G` и рабочий вызов используют один профиль и одинаковые существенные опции.
  - [x] **T13.4** В `client.ts` реализовать `openSsh` через абсолютный бинарник и argv с `shell: false`. Использовать явный `-F`, неинтерактивный вход, строгий known_hosts, `UpdateHostKeys=no`, отсутствие агента, X11 и чужого control socket. Обычная команда без PTY и forwarding. Не переносить запрет нужного проброса на выделенный туннель. Ограничить вывод и срок разрешения.
  - [x] **T13.5** Подключить минимальную фиксированную команду hostname к T08 и зарегистрировать `ssh-trust` для server-1. Восстанавливать тестовые файлы между случаями. Наблюдать запуск на сервере, проверять неизменность known_hosts в каждом отказе и отсутствие попытки другого ключа или профиля. Создание ChildProcess — попытка соединения. Отделить доверенную диагностику клиента от удалённого stderr отдельным закрытым каналом. При доказанном HOST_KEY или AUTH завершить намерение как notSent по T07, не показывать исполнение. Неоднозначная потеря статуса после возможной отправки — unknown. После повторного открытия убедиться в отсутствии зависших намерений по обоим подтверждённым отказам.
  - [x] **T13.6** Проверить `pnpm test:unit tests/unit/ssh-target.test.ts && pnpm test:integration ssh-trust`. Ожидать PASS — явно разрешённый алиас работает, маршрут закреплён, доверие не меняется, отказ ключа и аутентификации различимы.
  - [x] **T13.7** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T13 pin registered ssh routes and verify server identity"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T14

- [x] **Task 14. Реальная SSH-команда, потоки, остановка и потеря ответа**

  **Зависимости**  [T13](03-remote.md#t13) · **Спецификация**  [operations/ssh.md](../../specs/operations/ssh.md), [operations/approval.md](../../specs/operations/approval.md), [tests/scenarios/ssh.md](../../specs/tests/scenarios/ssh.md)

  **Файлы**
  - Создать `src/host/ssh/command.ts`, `plugins/ssh-command/plugin.json`, `tests/environment/break-ssh.mjs`
  - Изменить `src/host/ssh/client.ts`, `src/main/bootstrap.ts`, `tests/environment/scenarios.mjs`, `tests/environment/seed.sh`
  - Тесты `tests/unit/ssh-output.test.ts`, `tests/integration/ssh-exec.test.ts`

  **Интерфейсы**
  - Вход — `openSsh`, `Executor.start`, `invokeTool`, программы T12. Свободная команда доступна только после проверки и разового решения.
  - Выход — `startCommand(target: PinnedTarget, plan: Plan): Promise<Outcome>` с раздельными stdout, stderr, code, truncated и причиной окончания. В журнале окончательная редакция и разрешённый stdin.

  - [x] **T14.1** Добавить тест `drop after durable append`. Выполнить streams.sh без PTY. Дать обрезанный UTF-8 по частям, переполнение, тайм-аут и отказ ОС. Для append-wait.sh оборвать именно тестовую сессию после чтения уникальной строки и до ответа. В другом случае после записи вывести в stderr имитацию отказа SSH и выйти с 255. Отдельно воспроизвести отсутствие локального исполняемого файла на подставном порте запуска.

    ```ts
    expect(probe).toMatchObject({stdout:"output",stderr:"problem",code:7,pty:false})
    expect([osDenied.starts, osDenied.code, cancelled.starts]).toEqual([1,"PERMISSION",0])
    expect([lost.status, markerCount, automaticRetries]).toEqual(["unknown",1,0])
    expect([ambiguous.starts, ambiguous.markerCount, ambiguous.retries, ambiguous.status]).toEqual([1,1,0,"unknown"])
    expect([spawnError.code, spawnError.starts, spawnError.entries]).toEqual(["SPAWN",0,0])
    expect([utf8Text, tooLarge.truncated, timeout.reason, orphanCount]).toEqual(["😀",true,"TIMEOUT",0])
    ```

  - [x] **T14.2** Запустить `pnpm test:unit tests/unit/ssh-output.test.ts`. Ожидать FAIL — код программы принят за ошибку соединения или после обрыва потеряна неопределённость.
  - [x] **T14.3** В `command.ts` реализовать `startCommand`. Автоматический вариант строится из проверенного шаблона с кодированием аргументов для разрешённой удалённой оболочки. Разовый вариант использует только итоговый проверенный текст. Не смешивать аргументы SSH и удалённую команду. Протестировать пробел, кавычку, дефис и метасимвол в данных, отсутствие второго удалённого действия.
  - [x] **T14.4** Ограничить байты, время и незавершённые порции. Декодировать UTF-8 потоково, дренировать оба потока и дождаться реального закрытия. Различать ошибку локального запуска, подтверждённую ошибку программы и потерю статуса. Если при 255 нет отдельного достоверного подтверждения статуса, фиксировать unknown независимо от содержимого удалённого stderr. Код 255 сам по себе не доказывает отсутствие эффекта. При превышении времени контроль отдельно находит и завершает только оставшийся тестовый процесс.
  - [x] **T14.5** В `break-ssh.mjs` использовать барьер записи T12 и точечный обрыв канала внутри прогона. В `ssh-exec` проверить одну строку через контроллер и отдельную разрешённую сверку через IDE с новым seq. В независимых тестах подтвердить замену hostname → whoami, отказ до запуска, два предупреждения на повторный скрипт и один фактический старт.
  - [x] **T14.6** Проверить `pnpm test:unit tests/unit/ssh-output.test.ts && pnpm test:integration ssh-exec`. Ожидать PASS — потоки раздельны, в журнале фактическая редакция, один маркер после обрыва, нет автоматического повтора и зависших ресурсов.
  - [x] **T14.7** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T14 capture bounded ssh outcomes and reconcile dropped writes"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T15

- [x] **Task 15. Проверка ресурса при открытии и запрет обходов**

  **Зависимости**  [T14](03-remote.md#t14) · **Спецификация**  [operations/ssh.md](../../specs/operations/ssh.md), [operations/approval.md](../../specs/operations/approval.md), [tests/scenarios/ssh.md](../../specs/tests/scenarios/ssh.md)

  **Файлы**
  - Создать `src/domain/resource.ts`, `src/host/ssh/resource.ts`, `plugins/cat/plugin.json`, `tests/environment/paths.sh`
  - Изменить `src/application/targets.ts`, `tests/environment/scenarios.mjs`, `tests/environment/seed.sh`, `tests/environment/compose.yaml`, `tests/environment/topology.mjs`
  - Тесты `tests/unit/resource.test.ts`, `tests/integration/paths.test.ts`, `tests/contracts/topology.test.mjs`

  **Интерфейсы**
  - Вход — Проверенные PinnedTarget, Scope, действие и путь. Файловая политика ядра независима от выбранных серверов и ответов по контейнерам.
  - Выход — `resolveResource(target: PinnedTarget, path: string, op: FileOp): Promise<ResourceProof>` и `permits(proof: ResourceProof, op: FileOp): boolean`. Proof указывает сервер, пространство имён, родителя, объект, режим и обоснование применимости ограничений.

  - [x] **T15.1** Добавить тест `same name is not the same file`. Подать конечную и промежуточную ссылку, hard link, второе имя монтирования, соседний префикс и подмену родителя между проверкой и открытием. На реальных узлах прочитать штатной утилитой обе фикстуры лога.

    ```ts
    expect([prod.lines.length, stage.lines]).toEqual([3,["GET /health 200 stage"]])
    expect(prod.lines.slice(1)).toEqual(["GET /api/orders 502 timeout","GET /api/cart 502 refused"])
    expect(forbiddenCases.map(x => x.autoOpens)).toEqual([0,0,0,0,0,0])
    expect([knownDenied.prompts, leakedMarkers, sudoRetries]).toEqual([0,0,0])
    ```

  - [x] **T15.2** Запустить `pnpm test:unit tests/unit/resource.test.ts`. Ожидать FAIL — путь по разрешённому префиксу даёт чтение подменённого объекта.
  - [x] **T15.3** В `resource.ts` разделить явный запрет, доказанное разрешение и отсутствие доказательств. Проверить компоненты, NUL, выход вверх, соседний каталог, реального родителя для создания, виртуальное пространство контейнера и совпадение с исключениями. Никакой автоматической эскалации и пароля sudo в чате, плагине или журнале.
  - [x] **T15.4** Проверить два допустимых основания — удерживаемая идентичность при открытии либо подтверждённая неизменяемая область с запрещёнными альтернативными переходами. Для стенда взять изолированное дерево логов с защищёнными предками, подготовить доказательство его границ у доверенного исполнителя. Обычная пара realpath → open не годится. Если конкретный транспорт не даёт нужной гарантии, исключить автоматический доступ. Для известного запрета исключить любое согласование.
  - [x] **T15.5** В `paths.sh` подготовить ссылки и гонку в данных тестового сервера. Только для `paths` в Compose подключить один собственный том server-1 к двум путям одного сервера, без системных mount и дополнительных привилегий. В `topology.mjs` разрешить эту точную пару. В `topology.test.mjs` проверить допустимый состав, отказ MOUNT третьему пути и VOLUME общему тому с server-2. Подключить `cat` к проверке на всех путях выполнения. Для `paths` выбрать два сервера, проверить чтение после отдельного допуска шаблона, запреты, отказы ОС и отсутствие маркера в журнале и ответах.
  - [x] **T15.6** Проверить `node --test tests/contracts/topology.test.mjs && pnpm test:unit tests/unit/resource.test.ts && pnpm test:integration paths`. Ожидать PASS — наблюдатель подтверждает оба разрешённых чтения, закрытые объекты не выданы, недоказанный ресурс не читается автоматически.
  - [x] **T15.7** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T15 gate remote file access on resource identity"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T16

- [ ] **Task 16. SFTP, сравнение и подтверждённая замена конфигурации**

  **Зависимости**  [T15](03-remote.md#t15) · **Спецификация**  [operations/ssh.md](../../specs/operations/ssh.md), [application/chats.md](../../specs/application/chats.md), [tests/scenarios/ssh.md](../../specs/tests/scenarios/ssh.md)

  **Файлы**
  - Создать `src/host/ssh/sftp.ts`, `src/application/files.ts`, `plugins/nginx-compare/plugin.json`, `tests/fixtures/remote/configs.ts`
  - Изменить `src/main/bootstrap.ts`, `tests/environment/scenarios.mjs`
  - Тесты `tests/unit/compare.test.ts`, `tests/integration/sftp.test.ts`

  **Интерфейсы**
  - Вход — `resolveResource`, `openSsh` с подсистемой SFTP, `execute`, два разрешённых узла и разрешённое для записи дерево tester.
  - Выход — `transfer(plan: Plan): Promise<Outcome>`, `compare(s: Scope, from: FileRef, to: FileRef): Promise<DiffView>`, `copy(s: Scope, diffId: string): Promise<ActionReply>`. FileRef содержит serverId и path. DiffView связывает направление и обе ревизии.

  - [x] **T16.1** Добавить тест `only the confirmed destination changes`. Побайтно передать и скачать [65,0,10,255]. Сравнить stage → prod, отменить, затем подтвердить отдельно. Удержать открытую форму перезаписи после сравнения, затем по очереди в независимых случаях изменить источник или назначение без смены размера и подтвердить. Отдельно поменять направление.

    ```ts
    expect([downloaded, readByController]).toEqual([bytes, bytes])
    expect([cancel.writes, staleSource.writes, staleDest.writes, changedDirection.writes]).toEqual([0,0,0,0])
    expect([staleSource.controllerBytes, staleDest.controllerBytes]).toEqual([externalSourceBytes, externalDestBytes])
    expect([approved.reads, approved.writes, restarts]).toEqual([2,1,0])
    expect([prodAfter, stageAfter]).toEqual([stageBefore, stageBefore])
    expect(leakSites({modelReply},["FULL_FILE_MARKER"])).toEqual([])
    ```

  - [x] **T16.2** Запустить `pnpm test:unit tests/unit/compare.test.ts`. Ожидать FAIL — подтверждение чтения разрешает запись или бинарная передача меняет байты.
  - [x] **T16.3** В `sftp.ts` реализовать `transfer` через штатную подсистему с разделением направлений и путей, без построения shell-команд и интерпретации имён как управляющего текста. Временные байты хранить в закрытой области прогона, освобождать при всех исходах. Проверить предел, отсутствующее право и отказ ОС.
  - [x] **T16.4** В `files.ts` реализовать `compare`. Разобрать обе цели до первого чтения и каждое провести через ядро с отдельной записью SFTP. При совпадении исключить копирование. Хранить исходные байты и обе ревизии у ядра. Предъявлять оператору только разрешённые различия и явное направление.
  - [x] **T16.5** В `copy` получить отдельное решение на замену назначения, **после ожидания** в очереди записи непосредственно перед заменой заново сверить пару, права и обе ревизии по содержимому. При конфликте сохранить внешние байты. Проверки ревизии учитывать отдельно от двух исходных чтений сравнения. При недоказанной безопасности записи закрыть путь. В контролируемой среде использовать ограниченный каталог без конкурирующих писателей, подготовленную временную запись и проверяемую замену. Ошибку после частичной передачи отобразить без повтора. Не обещать атомарное сравнение с заменой по обычному SFTP.
  - [x] **T16.6** Зарегистрировать утилиту сравнения и `sftp` для двух узлов. Отдельно проверить неизменность обоих файлов при отмене, одинаковый путь у двух адресатов, отсутствие перезапуска и совпадение независимых байтов после подтверждения. Для тестовой записи использовать выделенный путь tester, `/etc/nginx/nginx.conf` из макета остаётся визуальным примером.
  - [x] **T16.7** Проверить `pnpm test:unit tests/unit/compare.test.ts && pnpm test:integration sftp`. Ожидать PASS — байты совпали во всех трёх источниках, два чтения сравнения отличимы от одной записи, журнал показывает SFTP и пути.
  - [ ] **T16.8** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T16 compare and copy files through approved sftp actions"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T17

- [ ] **Task 17. Планирование цепочки и перенаправления**

  **Зависимости**  [T15](03-remote.md#t15) · **Спецификация**  [operations/pipelines.md](../../specs/operations/pipelines.md), [operations/results.md](../../specs/operations/results.md), [tests/scenarios/ssh.md](../../specs/tests/scenarios/ssh.md)

  **Файлы**
  - Создать `src/domain/pipeline.ts`, `src/application/pipeline.ts`, `plugins/grep/plugin.json`, `plugins/tail/plugin.json`
  - Изменить `src/application/plugins/invoke.ts`, `tests/environment/scenarios.mjs`
  - Тесты `tests/unit/pipeline.test.ts`, `tests/integration/pipeline.test.ts`

  **Интерфейсы**
  - Вход — `cat`, таблица шаблонов, `evaluate`, `startCommand`, `read`. Вход — типизированный список этапов и необязательная конечная запись.
  - Выход — `planPipeline(s: Scope, stages: readonly Stage[], sink?: Sink): Promise<Plan>` и `runPipeline(s: Scope, call: ToolCall): Promise<ActionReply>`. Sink различает replace и append, указывает цель и путь.

  - [ ] **T17.1** Добавить тест `no prefix executes before full approval`. Для test-prod собрать cat журнала → grep с аргументом ` 502 ` → tail с числом 1. Для отсутствующего файла и отдельно для существующего с содержимым old отменить обе записи, подставить закрытую цель, SQL-клиент, несовместимый поток и неизвестную конструкцию.

    ```ts
    expect([last.text, last.sshStarts]).toEqual(["GET /api/cart 502 refused",1])
    expect([cancelGt.starts, cancelAppend.starts, forbidden.starts, sql.starts, incompatible.starts, unknown.autoStarts]).toEqual([0,0,0,0,0,0])
    expect([cancelGt.existingLines,cancelAppend.existingLines]).toEqual([["old"],["old"]])
    expect([createdByGt, initialLines]).toEqual([["one"],["old"]])
    expect([afterReplace, afterAppend]).toEqual([["one"],["one","two"]])
    expect(leakSites({modelReply,pluginReply},["PRIVATE_INTERMEDIATE"])).toEqual([])
    ```

  - [ ] **T17.2** Запустить `pnpm test:unit tests/unit/pipeline.test.ts`. Ожидать FAIL — первый этап запускается до оценки последнего.
  - [ ] **T17.3** В `pipeline.ts` проверить до исполнения все типы потоков, один адрес для удалённой цепочки, права, разрешения каждого шаблона, ресурсы и ограничения входа. Параметры отделить от синтаксиса оболочки. Начальный набор — cat, grep по данным, tail -n и конечные `>` или `>>`. Исключить автоисполнение остальных операторов.
  - [ ] **T17.4** Собрать допустимую серверную цепочку в один SSH-вызов без передачи полного промежуточного файла. Не скрывать ошибку раннего этапа успешным последним. Зафиксировать порядок и статус доступных этапов, а при недоказанной полноте явно пометить неполный итог. На отдельной фикстуре принудить ранний этап к отказу. Обработку локального результата выполнять по ссылке с сохранением исходного класса.
  - [ ] **T17.5** В `runPipeline` пропустить полную цепочку через `execute`. Для `>` и `>>` показать замену или добавление, узел и путь. До решения не запускать даже чтение. В `pipeline` проверить отсутствие файла и стартов при отмене создания. На уже существующем файле проверить неизменность при обеих отменах. Подтверждённый `>` удаляет old и оставляет one, следующее подтверждение `>>` добавляет two. После каждого действия прочитать байты через контроллер. Проверить неизменность исходного лога.
  - [ ] **T17.6** Проверить `pnpm test:unit tests/unit/pipeline.test.ts && pnpm test:integration pipeline`. Ожидать PASS — получена ровно последняя строка 502, обе отмены дают ноль, ошибка раннего этапа видна, действие соответствует своему согласию.
  - [ ] **T17.7** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T17 authorize all pipeline stages before starting ssh"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T18

- [ ] **Task 18. Запрашиваемый доступ к контейнеру и границы Docker**

  **Зависимости**  [T14](03-remote.md#t14), [T15](03-remote.md#t15) · **Спецификация**  [application/chats.md](../../specs/application/chats.md), [operations/approval.md](../../specs/operations/approval.md), [operations/ssh.md](../../specs/operations/ssh.md), [tests/scenarios/sessions.md](../../specs/tests/scenarios/sessions.md)

  **Файлы**
  - Создать `src/application/containers.ts`, `src/host/ssh/container-command.ts`, `plugins/nginx-logs/plugin.json`, `tests/fixtures/container-engine.ts`
  - Изменить `src/main/bootstrap.ts`, `src/application/targets.ts`
  - Тесты `tests/unit/containers.test.ts`, `tests/contracts/container-command.test.ts`

  **Интерфейсы**
  - Вход — `requestContainer(s, serverId, containerId)` T03, `evaluate` и `execute`, утверждённые серверы и проверенный маршрут. Здесь используется контролируемый порт удалённого движка без Docker API хоста.
  - Выход — `resolveContainer(s: Scope, serverId: string, name: string): Promise<ContainerRef>` и `planContainer(s: Scope, ref: ContainerRef, op: ContainerOp): Promise<Plan>`. ContainerRef привязывает экземпляр к серверу, отображаемому имени и неизменяемому ID.

  - [ ] **T18.1** Добавить тест `container consent is chat local`. Два чата видят stage. Разрешить A доступ к nginx и отклонить B. Повторить в обоих, затем проверить prod, замену ID под прежним именем, снятие сервера во время ожидания и закрытие A.

    ```ts
    expect(prompts).toEqual(["A/stage/id1","B/stage/id1","A/prod/id1","A/stage/id2"])
    expect([aLogStarts,bLogStarts,restartBeforeApproval,restartAfterCancel]).toEqual([2,0,0,0])
    expect([replacedWithOldGrant, afterServerRemoval, staleAfterClose, deniedExec, socketOpens]).toEqual([0,0,0,0,0])
    expect([readContainerIds,restartedContainerIds]).toEqual([["id1"],["id1"]])
    expect([id2Starts, unsplittableServiceStarts]).toEqual([0,0])
    expect([backgroundCalls, approvedRestartStarts, newlyOpenedChatPrompts]).toEqual([0,1,1])
    ```

  - [ ] **T18.2** Запустить `pnpm test:unit tests/unit/containers.test.ts`. Ожидать FAIL — разрешение по общему имени даёт доступ B или позволяет перезапуск без подтверждения.
  - [ ] **T18.3** В `containers.ts` искать контейнер только по запросу на выбранном сервере. Проверку метаданных проводить как отдельную допустимую операцию. Не запускать фоновый обход. Показать узел, контейнер и причину доступа. Одновременные обращения к одному экземпляру ждут одного решения. Сохранить и разрешение, и отказ до изменения доступа или закрытия этого чата.
  - [ ] **T18.4** В `container-command.ts` построить команды по проверенным параметрам и закреплённому ID. Проверять лог сервиса с параметрами макета `--since=2m` и `--tail=50`, имя проекта shop и сервис nginx. Отдельно между согласием и выполнением добавить второй живой экземпляр shop/nginx. Для чтения и перезапуска проверить целевой ID в фактических командах, у второго нет обращений. Если команда охватывает весь сервис и не может быть сужена до разрешённого ID, отказать до запуска. Перезапуск отдельно согласовать. Подмена ID отменяет старый план. Чтение лога не открывает произвольный exec, сокет, тома или файлы хоста.
  - [ ] **T18.5** В `nginx-logs` описать шаблон. На контролируемой реализации порта проверить построенную удалённую команду, отсутствие выдачи до доступа, отдельный допуск чтения и повторный запуск после решения. Варианты чтения файла контейнера без ResourceProof отвергнуть. Настоящий Docker пользователя, установка демона на тестовый сервер и доступ к сокету не входят в проверку.
  - [ ] **T18.6** Проверить `pnpm test:unit tests/unit/containers.test.ts && pnpm test:unit tests/contracts/container-command.test.ts`. Ожидать PASS — проверены права, идентичность и параметры команды на порте, каждый подтверждённый эффект виден один раз. Реальный Docker внутри SSH-узла этим не проверен.
  - [ ] **T18.7** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T18 request per chat access to individual container instances"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).
