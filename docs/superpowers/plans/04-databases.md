# 4. Туннели и четыре СУБД

[↑ План реализации](2026-12-23-server-debugger.md) · [Оглавление](README.md) · [Базы данных](../../specs/operations/databases.md) · [Матрица](../../specs/tests/scenarios/databases.md)

Запросы через штатные драйверы, подтверждение, ограничения и блокировки. Обязательны [границы и порядок работы](2026-12-23-server-debugger.md#rules).

## Карта файлов

- `src/host/ssh/tunnel.ts` и `src/host/db/` владеют соединениями и переводят ошибки драйверов. `src/application/db/` связывает их с чатом и оператором.
- `tests/environment/db/` содержит диалекты создания и контрольного чтения. Состав и точную версию каждого заранее доступного образа фиксировать в `images.json`, служебный запрос готовности и ограничение ожидания в `db.mjs`.
- `tests/integration/database.test.ts` — общий сценарий T21. Каждый новый движок проходит его независимо и не может быть пропущен при недоступности.

## Что проверить на ревью

Проверить подмену назначения туннеля, тёзок с портом 3306, утечку ошибки входа, чтение сверх лимита драйвером и оставшуюся после тайм-аута блокировку. Для каждой базы вести отдельный счётчик финального пользовательского SQL, исключая служебные запросы.

## Общая фикстура T21–T24

В базе `shop` создать `orders(id, status)` со строками `(1, 'ok'), (2, 'failed'), (3, 'failed')`. Администратор контроллера готовит данные. Для каждого движка создать своего `reader` только с правом чтения и отдельного пользователя управления. Не выдавать контроллеру полномочия через приложение. При наличии двух БД отличать их отдельными маркерами вне трёх исходных строк.

```sql
SELECT count(*) AS failed_count
FROM orders
WHERE status = 'failed'
```

В IDE после подтверждения ожидается одна строка с `failed_count = 2` с учётом представления целого драйвером. Контроллер **внутри соответствующей БД** выполняет `SELECT id FROM orders WHERE status = 'failed' ORDER BY id` и получает `[2, 3]`. Для SQL-варианта с правкой `failed` на `ok` ожидается 1 и только новый запрос в журнале. Эти проверки применяются к каждому движку.

### T19

- [ ] **Task 19. Туннель на разрешённое назначение и освобождение соединения**

  **Зависимости**  [T12](02-environment.md#t12), [T13](03-remote.md#t13) · **Спецификация**  [operations/databases.md](../../specs/operations/databases.md), [tests/environment/ssh.md](../../specs/tests/environment/ssh.md), [tests/environment/README.md](../../specs/tests/environment/README.md)

  **Файлы**
  - Создать `src/host/ssh/tunnel.ts`, `src/application/db/connections.ts`, `tests/environment/db.mjs`
  - Изменить `tests/environment/compose.yaml`, `tests/environment/topology.mjs`, `tests/environment/images.json`, `tests/environment/ssh.mjs`, `tests/environment/scenarios.mjs`, `tests/contracts/topology.test.mjs`
  - Тесты `tests/unit/tunnel.test.ts`, `tests/integration/tunnel.test.ts`

  **Интерфейсы**
  - Вход — `resolveTarget` и `openSsh`, `Session.own`, разрешённое назначение `DbTarget` с serverId, engine, service, port, database. Состав определяется доверенной частью.
  - Выход — `openTunnel(s: Scope, target: DbTarget): Promise<Tunnel>`, где Tunnel содержит локальный endpoint и `close(): Promise<void>`. `connection(s: Scope, id: ConnectionId): DbConnection` проверяет живого владельца.

  - [x] **T19.1** Добавить тест `only via allowed jump`. Создать два параллельных туннеля на postgres через test-prod, удержать третий до закрытия A. Контроллер сравнивает доступность одного IP:порта с runner и server-1 и проверяет отказ forwarding на другую пару, заведомо доступную с server-1, например его собственный тестовый SSH-порт. Не передавать туда SQL или реквизиты. При отдельном конфликте занять выбранный loopback-порт до привязки.

    ```ts
    expect([directFromRunner, directFromServer, viaTunnel, wrongDestination]).toEqual([false,true,true,false])
    expect([canReachControlFromServer, blockedForward.reason]).toEqual([true,"FORWARD_DENIED"])
    expect([foreignListenerAdopted, bytesAtForeignListener]).toEqual([false,0])
    expect(boundAddresses).toEqual(["127.0.0.1","127.0.0.1"])
    expect(new Set(boundPorts).size).toBe(2)
    expect([closedAListeners, lateChildren, bStillWorks, ordinarySshForwards]).toEqual([0,0,true,0])
    ```

  - [x] **T19.2** Запустить `pnpm test:unit tests/unit/tunnel.test.ts`. Ожидать FAIL — прямое подключение возможно или закрытие A оставляет слушатель.
  - [x] **T19.3** Добавить PostgreSQL протокола TCP 5432 в back только для `tunnel` и следующих PG-сценариев. Дать server-1 доступ к postgres:5432 через ограничение SSH forwarding только к этой паре. Проверить типы сетей, отсутствие опубликованных портов и достижимость по IP из обеих сетевых позиций. Подтвердить готовность служебным запросом в контейнере БД.
  - [x] **T19.4** В `tunnel.ts` реализовать `openTunnel` через отдельный SSH-канал на явно разрешённый endpoint. Локальный слушатель только loopback внутри runner, порт выделяется динамически. Не принимать чужой слушатель при конфликте. Владеть им до закрытия, проверять отказ запуска, время установки и прохождение трафика до нужной БД. Удалённое имя разрешает SSH-сервер.
  - [x] **T19.5** В `connections.ts` привязать соединение и очищаемый ресурс к Scope. Запретить другой чат даже с тем же сервером. Проверить позднее завершение открытия при отзыве, однократное закрытие слушателя и процесса. В `tunnel` отличить недоступность порта БД от ошибки SSH отдельным успешным чтением hostname. Рабочий SQL через драйвер проверяется в T21.
  - [x] **T19.6** Проверить `pnpm test:unit tests/unit/tunnel.test.ts && node --test tests/contracts/topology.test.mjs && pnpm test:integration tunnel`. Ожидать PASS — только разрешённый туннель достигает базы, порты не пересекаются, B работает после закрытия A, чужой ID отвергнут.
  - [ ] **T19.7** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T19 own restricted database tunnels per chat"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T20

- [ ] **Task 20. Реквизиты, согласование каждого SQL и режим выдачи**

  **Зависимости**  [T08](01-core.md#t08), [T19](04-databases.md#t19) · **Спецификация**  [operations/databases.md](../../specs/operations/databases.md), [operations/results.md](../../specs/operations/results.md), [tests/scenarios/sessions.md](../../specs/tests/scenarios/sessions.md)

  **Файлы**
  - Создать `src/contracts/database.ts`, `src/application/db/query.ts`, `src/host/db/credentials.ts`, `plugins/sql-exec/plugin.json`
  - Изменить `src/application/db/connections.ts`, `src/main/bootstrap.ts`, `src/main/ipc.ts`, `src/preload/index.ts`, `src/renderer/platform/ide.ts`
  - Тесты `tests/unit/sql.test.ts`, `tests/contracts/credentials.test.ts`

  **Интерфейсы**
  - Вход — `connection`, `execute`, `propose`, `save`. Ручной ввод только из доверенной формы. Подставной драйвер видит выбранный endpoint и итоговую редакцию.
  - Выход — `connectDb(input: DbLogin): Promise<ConnectionId>` у проверенного окна с привязкой к чату. `query(s: Scope, call: ToolCall): Promise<ActionReply>`, `DbDriver.execute(sql: string, limits: ReadLimits): Promise<QueryResult>`. Соединение передаётся в конструктор адаптера, наружу уходит только ID.

  - [ ] **T20.1** Добавить тест `no SQL before fresh decision`. Подать вызов плагина с лишним `approved` и проверить отказ до формы. Отдельно отклонить ручной SELECT 42, допустимый вызов плагина с тем же SQL отредактировать до SELECT 43, подтвердить дважды. Ещё раз запросить SELECT 43 с новым ID и отклонить.

    ```ts
    expect([forged.code,forged.prompts,forged.starts]).toEqual(["INVALID",0,0])
    expect([beforeApproval, rejectedStarts, duplicateStarts, repeatedBeforeApproval]).toEqual([0,0,0,0])
    expect(driverSql).toEqual(["SELECT 43"])
    expect([foreignConnection.code, expiredConnection.code]).toEqual(["DENIED","DENIED"])
    expect(leakSites({agent,plugin,audit,diagnostics,exportDto,report},markers)).toEqual([])
    ```

  - [ ] **T20.2** Запустить `pnpm test:unit tests/unit/sql.test.ts`. Ожидать FAIL — SELECT проходит автоматически или плагин получает пароль либо закрытые строки.
  - [ ] **T20.3** Декодировать `DbLogin` в привязанном IPC T02, проверять serverId, СУБД, базу и назначение по реестру. Секрет передавать непосредственно доверенному адаптеру, без состояния чата, аргументов процессов и логирования входящих DTO. Хранить только в памяти владельца, удалить ссылки при закрытии. Проверить отключение чужого фрейма до создания туннеля.
  - [ ] **T20.4** Для `sql-exec` потребовать ID подключения и предлагаемый SQL. Запретить обходы через программы БД и пайплайны. После правок заново проверить связь, сервер, базу, SQL и получателя. Отдельный запуск требует нового согласия. Не вводить лимит числа запросов на чат. Одно решение не расширяет роль БД.
  - [ ] **T20.5** Подключить драйвер к T08 после решения и повторной проверки прав. В `query.ts` переводить ошибки в разные коды `AUTH`, `TUNNEL`, `DB_UNREACHABLE`, `PERMISSION` и `QUERY`. Не возвращать сырые исключения. Применить `leakSites(outputs: Record<string, unknown>, markers: string[]): string[]` из T04. На синтетическом входе путь обнаружения возвращает только имя канала, без сырых значений, аргументов и вывода assertion diff. Проверить положительный контроль обнаружения и отсутствие утечек при успешном входе и ошибке во всех каналах, включая сформированный отчёт и очищенную проекцию `entries` для экспорта. Файл JSONL проверяется после T40 в T43.
  - [ ] **T20.6** Для agent, private и save передать итог в T04, показать усечение. Прямую выдачу ограничить независимо от чтения драйвера, выбор оператора не ослабляет класс источника. При отказе или develop не пересылать SQL и не создавать записи исполнения. Сравнить три DTO и итоговый текст журнала.
  - [ ] **T20.7** Проверить `pnpm test:unit tests/unit/sql.test.ts && pnpm test:unit tests/contracts/credentials.test.ts`. Ожидать PASS — до решения пользовательских запросов нет, два получения одного решения дают только SELECT 43, чужое подключение и утечки исключены.
  - [ ] **T20.8** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T20 isolate database credentials and approve every submitted query"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T21

- [ ] **Task 21. Драйвер PostgreSQL и общий тест SQL через IDE**

  **Зависимости**  [T20](04-databases.md#t20) · **Спецификация**  [tests/scenarios/databases.md](../../specs/tests/scenarios/databases.md), [operations/databases.md](../../specs/operations/databases.md)

  **Файлы**
  - Создать `src/host/db/postgres.ts`, `tests/environment/db/postgres.sql`, `tests/environment/db/observe.mjs`
  - Изменить `package.json`, `pnpm-lock.yaml`, `src/main/bootstrap.ts`, `tests/environment/db.mjs`, `tests/environment/scenarios.mjs`
  - Тесты `tests/unit/postgres.test.ts`, `tests/integration/database.test.ts`

  **Интерфейсы**
  - Вход — `DbDriver.execute`, `invokeTool`, Database T19. Подготовить фикстуру главы и штатный pg-драйвер без прямого обращения к back.
  - Выход — `postgres(connection: DbConnection): DbDriver` и `databaseCases(engine: Engine): void` с одинаковым набором обязательных проверок. `Engine` принимает postgres, mysql, mariadb, clickhouse.

  - [ ] **T21.1** Добавить тест `postgres reader over tunnel`. Через sql-exec выполнить и отменить контрольный запрос, изменить его, согласовать корректный INSERT от reader. Вынести матрицу в databaseCases, сравнить точный порядок пользовательских запросов и данные БД.

    ```ts
    expect([rowCount, Number(failed_count), Number(editedCount)]).toEqual([1,2,1])
    expect([cancelledSeen, originalSeenInEditedCase, editedSeen]).toEqual([0,0,1])
    expect([insert.code, controlIds, totalRows]).toEqual(["PERMISSION",[2,3],3])
    expect([wrongPassword.code, brokenTunnel.code, badSql.code]).toEqual(["AUTH","TUNNEL","QUERY"])
    expect([dbPortDown.code, hostnameDuringDbFailure.code]).toEqual(["DB_UNREACHABLE",0])
    expect([atLimit.driverRows, over.driverRows, over.reachedReadLimit]).toEqual([N,N,true])
    expect([atLimit.sentRows, atLimit.truncated, over.sentRows, over.truncated]).toEqual([N,false,N,true])
    ```

  - [ ] **T21.2** Запустить `pnpm test:unit tests/unit/postgres.test.ts`. Ожидать FAIL — контрольное чтение или классификация отказа недоступны.
  - [ ] **T21.3** В `postgres.sql` подготовить общую фикстуру, в `observe.mjs` сверить данные, независимо наблюдать запросы по меткам и роли, отличить служебные запросы от проверяемых. Перед отрицательными случаями наблюдатель должен увидеть известный запуск. Не записывать реквизиты в SQL или отчёт.
  - [ ] **T21.4** В `postgres.ts` реализовать `postgres(connection: DbConnection): DbDriver` с параметризованным входом только через endpoint T19, необходимым контролем потока чтения, конечным временем и освобождением клиента. В unit проверить точность целых, NULL, порядок и повторяющиеся имена колонок. Добавить зависимости только в проект и подготовить среду по lock-файлу.
  - [ ] **T21.5** Зарегистрировать `db-postgres`. В `databaseCases` добавить отказ роли, авторизации, запроса, отключённый порт БД при работающем SSH, отмену, правку, повтор, журнал и закрытие чата. Утилиту запускать именно через `invokeTool`. Проверить лимиты на упорядоченных уникальных строках при N и N+1. Считать фактически извлечённые строки внутри драйвера до T04. Если нужен просмотр следующей строки для установления усечения, учитывать отдельно не более одной дополнительной строки и не включать её в `driverRows`. Повторить с лимитом выдачи N при лимите чтения больше N+1, подтвердить N+1 прочитанных и N отправленных. Отдельно проверить границу UTF-8, отсутствие хвостового маркера и ноль оставшихся клиентов. Для каждого варианта независимо сверять состояние до очистки.
  - [ ] **T21.6** Проверить `pnpm test:unit tests/unit/postgres.test.ts && pnpm test:integration db-postgres`. Ожидать PASS — выполнена общая матрица, контроль БД видит только утверждённую редакцию, два failed и три неизменные строки.
  - [ ] **T21.7** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T21 exercise approved queries through the postgres driver"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T22

- [ ] **Task 22. Независимые подключения MySQL и MariaDB**

  **Зависимости**  [T21](04-databases.md#t21) · **Спецификация**  [operations/databases.md](../../specs/operations/databases.md), [tests/scenarios/databases.md](../../specs/tests/scenarios/databases.md), [tests/environment/ssh.md](../../specs/tests/environment/ssh.md)

  **Файлы**
  - Создать `src/host/db/mysql.ts`, `tests/environment/db/mysql.sql`, `tests/environment/db/mariadb.sql`
  - Изменить `package.json`, `pnpm-lock.yaml`, `src/main/bootstrap.ts`, `tests/environment/compose.yaml`, `tests/environment/images.json`, `tests/environment/topology.mjs`, `tests/environment/ssh.mjs`, `tests/environment/scenarios.mjs`, `tests/environment/db.mjs`, `tests/environment/db/observe.mjs`, `tests/contracts/topology.test.mjs`, `tests/integration/database.test.ts`
  - Тесты `tests/unit/mysql.test.ts`, `tests/integration/mysql-pair.test.ts`

  **Интерфейсы**
  - Вход — `databaseCases(engine)`, `DbDriver.execute`, OpenSSH T19 и две независимые фикстуры. Адрес из DbTarget, не из аргумента модели.
  - Выход — `mysql(connection: DbConnection): DbDriver` с явным различием engine, параметров подключения и кодов выбранной СУБД. Сценарии `db-mysql`, `db-mariadb` и `db-pair`.

  - [ ] **T22.1** Добавить тест `same port different databases`. Запустить общую матрицу для каждого сервиса. При совместном запуске ввести разные маркеры, одновременно читать их, закрыть MySQL и повторить запрос в MariaDB.

    ```ts
    expect([mysqlDb.service, mariaDb.service]).toEqual(["mysql","mariadb"])
    expect([mysqlDb.port,mariaDb.port]).toEqual([3306,3306])
    expect(mysqlTunnel.port).not.toBe(mariaTunnel.port)
    expect([fromMysql,fromMaria,afterMysqlClose]).toEqual([mysqlMarker,mariaMarker,mariaMarker])
    expect([mysqlControlIds,mariaControlIds]).toEqual([[2,3],[2,3]])
    ```

  - [ ] **T22.2** Запустить `pnpm test:unit tests/unit/mysql.test.ts`. Ожидать FAIL — ключ соединения учитывает только порт или один движок пропущен.
  - [ ] **T22.3** Добавить отдельные образы mysql и mariadb в back, протокол MySQL по TCP 3306, разные DDL, пользователей и проверки готовности. В одиночной выборке разрешить только соответствующую пару SSH и узел БД. В парной — две пары. Проверить достижимость каждого IP с сервера и изоляцию от клиента. В тесте топологии запретить условное добавление лишней БД.
  - [ ] **T22.4** Подключить совместимый проектный драйвер `mysql2`. Не объединять пулы разных чатов, серверов и движков. Проверить остановку потока, освобождение соединений и отсутствие второго запроса после ошибки. Если конкретный протокол требует другого адаптера, оставить прежний контракт и подтвердить новым набором драйверных тестов.
  - [ ] **T22.5** Провести все случаи `databaseCases` дважды, проверить разные коды отказа и правильное поле СУБД в журнале. В `db-pair` сверить оба маркера независимо в контейнерах, различие локальных портов и работу оставшегося туннеля.
  - [ ] **T22.6** Проверить `pnpm test:unit tests/unit/mysql.test.ts && node --test tests/contracts/topology.test.mjs && pnpm test:integration db-mysql && pnpm test:integration db-mariadb && pnpm test:integration db-pair`. Ожидать PASS — три отдельных успешных прогона, общее значение 3306 не смешало ни подключение, ни строки, ни журнал.
  - [ ] **T22.7** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T22 test mysql and mariadb as distinct tunnel destinations"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T23

- [ ] **Task 23. ClickHouse с собственным протоколом, форматом и ролью**

  **Зависимости**  [T21](04-databases.md#t21) · **Спецификация**  [operations/databases.md](../../specs/operations/databases.md), [tests/scenarios/databases.md](../../specs/tests/scenarios/databases.md)

  **Файлы**
  - Создать `src/host/db/clickhouse.ts`, `tests/environment/db/clickhouse.sql`
  - Изменить `package.json`, `pnpm-lock.yaml`, `src/main/bootstrap.ts`, `tests/environment/compose.yaml`, `tests/environment/images.json`, `tests/environment/topology.mjs`, `tests/environment/ssh.mjs`, `tests/environment/scenarios.mjs`, `tests/environment/db.mjs`, `tests/environment/db/observe.mjs`, `tests/contracts/topology.test.mjs`, `tests/integration/database.test.ts`
  - Тесты `tests/unit/clickhouse.test.ts`

  **Интерфейсы**
  - Вход — `DbDriver.execute` и `databaseCases('clickhouse')`. Предложенный протокол — HTTP только внутри туннеля к clickhouse:8123.
  - Выход — `clickhouse(connection: DbConnection): DbDriver` с потоковым чтением, явным сопоставлением столбцов и ошибок, сценарий `db-clickhouse`.

  - [ ] **T23.1** Добавить тест `clickhouse reader permissions and streamed result`. Проверить ответ с целым в виде строки, ответ с ошибкой после первой порции, лимит N+1 и корректный INSERT от reader по диалекту ClickHouse.

    ```ts
    expect([Number(row.failed_count),controlIds,totalRows]).toEqual([2,[2,3],3])
    expect(largeUInt64).toBe("9007199254740993")
    expect([fromRunner8123,fromServer8123,throughTunnel8123]).toEqual([false,true,true])
    expect([insert.code,insert.observed,midstream.status]).toEqual(["PERMISSION",true,"partial"])
    expect([modelRows, truncated, remainingRequests]).toEqual([N,true,0])
    expect(leakSites({url,diagnostics,report},credentialMarkers)).toEqual([])
    ```

  - [ ] **T23.2** Запустить `pnpm test:unit tests/unit/clickhouse.test.ts`. Ожидать FAIL — ошибка в конце потока выглядит полным результатом либо использован неверный протокол.
  - [ ] **T23.3** Описать отдельный сервис back, ограниченный SSH destination, совместимый локальный образ, проверку готовности, DDL собственной таблицы и разрешения reader. В `topology.test.mjs` запретить прямой маршрут и публикацию 8123. Независимо проверить права, начальные строки и обособленный адрес. В `db-clickhouse` проверить один и тот же IP:8123 из runner и server-1, затем успешно прочитать данные через туннель. Проверить UInt64 сверх безопасного целого, сравнивая исходную строку без приведения к Number.
  - [ ] **T23.4** Реализовать `clickhouse` через `@clickhouse/client`. Передавать аутентификацию средствами клиента без секрета в URL или журнале. Никаких произвольных адресов или редиректов. Разобрать колонки и значения без потери точности. Согласованный SQL не переписывать скрытым изменением запроса. При обрыве не обозначать частичную выборку полной.
  - [ ] **T23.5** Прогнать `databaseCases` через тот же `invokeTool` и собственный наблюдатель запросов ClickHouse. Подтвердить, что несогласованного запроса не было, а отклонённый ролью INSERT достиг БД. Дождаться завершения запросов и сверить три контрольные строки.
  - [ ] **T23.6** Проверить `pnpm test:unit tests/unit/clickhouse.test.ts && node --test tests/contracts/topology.test.mjs && pnpm test:integration db-clickhouse`. Ожидать PASS — проверена вся матрица, частичное чтение различимо, получение ответа и отмена освобождают клиент.
  - [ ] **T23.7** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T23 verify clickhouse through its own driver and fixture"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T24

- [ ] **Task 24. Диагностика блокировки PostgreSQL и обязательная очистка**

  **Зависимости**  [T21](04-databases.md#t21) · **Спецификация**  [tests/scenarios/databases.md](../../specs/tests/scenarios/databases.md), [application/chats.md](../../specs/application/chats.md), [plugins/README.md](../../specs/plugins/README.md)

  **Файлы**
  - Создать `plugins/postgres-locks/plugin.json`, `tests/environment/db/locks.mjs`
  - Изменить `tests/environment/scenarios.mjs`, `tests/environment/db.mjs`
  - Тесты `tests/contracts/locks.test.mjs`, `tests/integration/postgres-locks.test.ts`

  **Интерфейсы**
  - Вход — `db-postgres`, T20 и T21, SQL `initialSQL` из [макета](../../../mockups/chat.html). Две служебные сессии и третий наблюдатель не являются обращениями агента.
  - Выход — `withLock(run: Run, check: (pair: LockPair) => Promise<void>): Promise<void>` и утилита `postgres-locks`. LockPair содержит фактические PID ожидающего и блокирующего соединений.

  - [ ] **T24.1** Добавить тест `confirmed waiter and blocker`. Удержать первую транзакцию на строке id=2, во второй запросить конфликтующую блокировку. Дождаться доказанного ожидания с ограничением времени. Поместить в результат другую ожидающую пару перед целевой. Для воспроизводимости в контрактном тесте использовать перестановку двух независимых пар. Выполнить проверку, затем отдельно вызвать сбой и тайм-аут при подготовке до входа в check.

    ```js
    assert.notEqual(pair.waiter, pair.blocker)
    assert.notEqual(rows[0].pid, pair.waiter)
    assert.equal(Array.isArray(row.blocked_by), true)
    assert.deepEqual([row.pid,row.blocked_by.some(pid => pid === pair.blocker)], [pair.waiter,true])
    assert.deepEqual([enteredOnSetupTimeout,openTransactions,remainingLocks,ordersChanged],[false,0,0,false])
    assert.deepEqual([startsBeforeConsent,startsAfterDenial,approvedSqlCount], [0,0,1])
    assert.deepEqual([liveAfterSuccess,liveAfterFailure,liveAfterTimeout], [0,0,0])
    ```

  - [ ] **T24.2** Запустить `node --test tests/contracts/locks.test.mjs`. Ожидать FAIL — ожидающий и блокирующий перепутаны или аварийная ветка оставляет транзакцию.
  - [ ] **T24.3** В `locks.mjs` зафиксировать PID обеих служебных сессий и использовать третью для наблюдения отношения ожидания. Задать конечный срок. Выполнять диагностику рабочей ролью с минимальной видимостью тестовой пары. Не выдавать роли приложения право записи для подготовки блокировки.
  - [ ] **T24.4** Добавить манифест с предложением SQL из макета, полями pid, application_name, wait_time и blocked_by. В `db-locks` вызвать `postgres-locks` через `invokeTool` и `query` T20 без Electron. Тестовый оператор в `postgres-locks.test.ts` получает предложение через `propose` и отвечает через `decide` T06. Сначала отказать и подтвердить по наблюдениям БД ноль запросов диагностики. Для нового вызова сверить текст, адресата и режим private, разрешить и дождаться одного запуска. В результате оператора выбрать строку по настоящему PID независимо от соседних процессов, сверить блокирующий PID, режим выдачи и текст исполненного SQL. Редактор проверяется отдельно в [T38](07-workbench.md#t38).
  - [ ] **T24.5** Охватить подготовку и вызов check общим try/finally с первой созданной сессии. В finally отменить ожидание, откатить обе транзакции, закрыть клиентов и через третью сессию до удаления стенда подтвердить отсутствие исходной блокировки, обеих транзакций и служебной пары, неизменность orders. Затем закрыть наблюдателя. Повторить на реальном стенде для успеха, отказа проверки и дедлайна. Отдельно показать обе ошибки, если сбой очистки совпал с ошибкой теста.
  - [ ] **T24.6** Проверить `node --test tests/contracts/locks.test.mjs && pnpm test:integration db-locks`. Ожидать PASS — обе роли совпали с контрольными PID, отказы и тайм-аут оставили ноль блокировок и не изменили orders.
  - [ ] **T24.7** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T24 diagnose postgres lock pairs and release both transactions"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).
