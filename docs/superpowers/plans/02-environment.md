# 2. Изолированный стенд и контроль эффектов

[↑ План реализации](2026-12-23-server-debugger.md) · [Оглавление](README.md) · [Устройство стенда](../../specs/tests/environment/README.md) · [Приёмка](../../specs/tests/scenarios/README.md)

Воспроизводимый запуск с настоящим OpenSSH и независимым наблюдателем. Обязательны [границы и порядок работы](2026-12-23-server-debugger.md#rules).

## Карта файлов

- `tests/environment/` определяет сервисы, состав сетей и подготовку синтетических данных.
- `scripts/integration.mjs` — управляющий процесс **за пределами тестовых контейнеров и внутри изолированной среды проекта**. Только он обращается к явно выбранному локальному движку.
- `tests/integration/` запускает ядро внутри test-runner. Подменяются инициатор и решения оператора. Подключение к модели и окно не требуются.

## Что проверить на ревью

Проверить подмену Docker-контекста, попытку примонтировать лишний каталог, пустой выбор, сбой очистки поверх исходной ошибки и независимость двух прогонов. Успешный вызов ssh в T12 подтверждает готовность транспорта, приёмка IDE начинается с T14.

### T10

- [ ] **Task 10. Топология Compose и границы доступа к исходникам**

  **Зависимости**  [T01](01-core.md#t01) · **Спецификация**  [tests/environment/README.md](../../specs/tests/environment/README.md), [tests/environment/run.md](../../specs/tests/environment/run.md)

  **Файлы**
  - Создать `tests/environment/compose.yaml`, `tests/environment/runner.Dockerfile`, `tests/environment/server.Dockerfile`, `tests/environment/images.json`, `tests/environment/topology.mjs`, `tests/environment/.dockerignore`
  - Тесты `tests/contracts/topology.test.mjs`

  **Интерфейсы**
  - Вход — Подготовленные офлайн-образы для локального движка и проверенный в T01 lock-файл. Политика запуска из общего плана.
  - Выход — `topology(selection: string[]): Topology` возвращает состав сервисов и сетей. `validateTopology(config: unknown, selection: string[]): void` проверяет полностью разрешённый Compose и ограничения монтирования.

  - [ ] **T10.1** Добавить тест `no host reachability`. Проверить разобранную фактическую конфигурацию для одного и двух узлов, затем по отдельности добавить порт, смонтированный корень, сокет, общий том, host network, privileged и третью сеть.

    ```js
    assert.deepEqual(single.services.sort(), ["server-1","test-runner"])
    assert.deepEqual(two.services.sort(), ["server-1","server-2","test-runner"])
    assert.doesNotThrow(() => validateTopology(singleActual, ["ready-one"]))
    assert.doesNotThrow(() => validateTopology(twoActual, ["ready-two"]))
    assert.throws(() => validateTopology(singleActual, ["ready-two"]), /SERVICES/)
    assert.throws(() => validateTopology(twoActual, ["ready-one"]), /SERVICES/)
    for (const [bad, reason] of violations) assert.throws(() => validateTopology(bad, ["ready-one"]), reason)
    ```

  - [ ] **T10.2** Запустить `node --test tests/contracts/topology.test.mjs`. Ожидать FAIL — нет проверяемого состава или лишнее монтирование принято.
  - [ ] **T10.3** В `compose.yaml` определить две сети `front` и `back` с `internal: true`. У runner только front, у server-1 обе, у server-2 только front. Выборки `environment` и `ready-one` требуют только runner и server-1, `ready-two` добавляет server-2. Сопоставить нарушения с кодами PORT, MOUNT, SOCKET, VOLUME, NETWORK, PRIVILEGED и EXTRA_NETWORK в указанном порядке. В T21–T23 добавлять только нужные базы в back. Не задавать `ports`, `container_name`, внешние тома, host PID/IPC, устройства хоста и сокеты. У каждого запуска собственные изменяемые данные.
  - [ ] **T10.4** В Dockerfile и `images.json` зафиксировать точные версии и локальные идентификаторы подготовленных образов, версии Node, pnpm и OpenSSH. Ограничить контекст сборки белым списком. Зависимости runner для его ОС и архитектуры получить из lock-файла до изолированного запуска. Проверять отпечаток lock-файла и обновлять окружение при изменении. Запретить автоматическое скачивание.
  - [ ] **T10.5** Смонтировать в `/workspace` только отобранные исходники, тесты, плагины, манифесты и конфигурации для чтения. Не передавать весь checkout или родителя, `.git`, `.env`, ключи, личные каталоги, `.ides`. Проверять вложенные файлы и ссылки. Runner работает без root, зависимости доступны отдельно в `/workspace/node_modules`, профиль, `SD_OUT` и временные данные пишутся в тома прогона. Серверы не получают исходники.
  - [ ] **T10.6** В `topology.mjs` проверять результат `docker compose config --format json` с явным файлом, очищенным окружением без пользовательского env-файла и без запуска сервисов. Для теста составить обе конфигурации и отклонить каждое нарушение. В T11 проверить фактические сети и mount после старта.
  - [ ] **T10.7** Проверить `node --test tests/contracts/topology.test.mjs`. Ожидать PASS — все отрицательные варианты отклонены по своей причине, разрешены только требуемые сервисы и два внутренних сегмента.
  - [ ] **T10.8** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T10 define isolated compose topology and read only inputs"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T11

- [ ] **Task 11. Управление одним прогоном, параллельность и очистка**

  **Зависимости**  [T10](02-environment.md#t10) · **Спецификация**  [tests/environment/run.md](../../specs/tests/environment/run.md), [tests/scenarios/README.md](../../specs/tests/scenarios/README.md)

  **Файлы**
  - Создать `scripts/integration.mjs`, `tests/environment/control.mjs`, `tests/environment/scenarios.mjs`, `tests/integration/environment.test.ts`
  - Изменить `package.json`, `README.md`
  - Тесты `tests/contracts/control.test.mjs`, `tests/contracts/lifecycle.test.mjs`

  **Интерфейсы**
  - Вход — `topology(selection: string[]): Topology`, `validateTopology` и доверенное описание локального движка проекта. Конфигурацию от runner не принимать.
  - Выход — `pnpm test:integration <scenario...>`, `run(selection: string[]): Promise<RunReport>`. `RunReport` хранит runId, этап, список выбранных и завершённых случаев, ошибку проверки и отдельный итог очистки. Без аргументов CLI разворачивает все зарегистрированные имена в отдельные вызовы `run([name])`. Явно перечисленные имена также проверять по одному, предварительно отклонив неизвестные. Вызов `run([])` ошибочен. Разные топологии не объединять. Например, `db-pair` — один именованный сценарий с двумя движками.

  - [ ] **T11.1** Добавить тест `fail closed and preserve both failures`. На подставном контроллере проверить отказ до первого изменения для удалённой цели, неизвестной и пустой выборки, отсутствующего образа. Отдельно задать правильный движок и лишний mount, затем чужой endpoint. Воспроизвести ошибку сравнения и очистки одновременно. С подставным реестром `one` и `two` записать аргументы всех вызовов `run` без аргументов CLI.

    ```js
    assert.equal(rejectedMutations, 0)
    assert.deepEqual([wrongEndpointConnections, unexpectedMountMutations], [0,0])
    assert.deepEqual([result.error, result.cleanup.error, result.exitCode], ["ASSERT","CLEANUP",1])
    assert.equal(cleanupRegisteredBeforeFirstCreate, true)
    assert.deepEqual(defaultRuns,[["one"],["two"]])
    assert.deepEqual([empty.exitCode, skipped.exitCode, interrupted.exitCode], [1,1,1])
    ```

  - [ ] **T11.2** Запустить `node --test tests/contracts/control.test.mjs`. Ожидать FAIL — ложный успех при пропуске либо потеря первичной ошибки.
  - [ ] **T11.3** Реализовать в `control.mjs` проверку источника и идентичности локального движка до обращения к нему. Не выбирать контекст по умолчанию. Допускать только явно заданный локальный сокет из доверенного описания. При подмене endpoint или ID остановиться. Проверить наличие всех образов и зависимостей. В `scenarios.mjs` зарегистрировать `environment` и явный список файлов теста для каждой выборки.
  - [ ] **T11.4** В `integration.mjs` создать уникальный проект, один точный файл Compose и область данных. До создания первого ресурса применить `validateTopology` к полностью разрешённому составу. Зафиксировать этот состав в закрытой области прогона и передавать Compose только его, с тем же именем проекта, без повторной интерполяции пользовательских переменных. Заранее зарегистрировать обработку штатного выхода, ошибок, SIGINT и SIGTERM. После запуска выбранных сервисов сверить их ID, labels, сети и тома. Дождаться наблюдаемой готовности до срока. Отдельно проверить исходное состояние, исполнить в runner ровно выбранные тесты, затем сверить эффект независимо через `exec -T` до удаления.
  - [ ] **T11.5** В `environment.test.ts` доказать непривилегированность, отказ записи в /workspace, доступность собственных временных каталогов и отсутствие лишних файлов. В `lifecycle.test.mjs` изменить синтетический исходник в отдельной тестовой копии между запусками. Новый текст виден без пересборки. При изменении lock-файла прежняя среда отвергнута.
  - [ ] **T11.6** Закрыть клиентов, собрать безопасную диагностику и выполнить эквивалент `docker compose -f <тот же файл> -p <имя своего прогона> down -v` только для подтверждённого проекта. Проверить отсутствие его ресурсов. При сбое указать остатки и имя проекта без секретов. Запретить глобальную очистку. При необрабатываемом завершении не обещать автоматического удаления.
  - [ ] **T11.7** В `lifecycle.test.mjs` исполнить два успешных прогона, два параллельных с разными маркерами, прерванный и намеренно проваленный. Первый завершается, второй продолжает. Сравнить результаты без случайных ID, времени и портов, проверить очистку и неизменность исходников. Тест сам возвращает 0 только при подтверждённом ненулевом статусе отрицательных прогонов.
  - [ ] **T11.8** Проверить `node --test tests/contracts/control.test.mjs && pnpm test:integration environment && node --test tests/contracts/lifecycle.test.mjs`. Ожидать PASS — у каждого прогона только свои ресурсы и отчёт, ошибки различимы, выбранные тесты не пропущены, остатки пусты.
  - [ ] **T11.9** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T11 orchestrate bounded runs and verify scoped cleanup"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T12

- [ ] **Task 12. Доверие SSH, данные двух серверов и независимый наблюдатель**

  **Зависимости**  [T11](02-environment.md#t11) · **Спецификация**  [tests/environment/ssh.md](../../specs/tests/environment/ssh.md), [tests/scenarios/ssh.md](../../specs/tests/scenarios/ssh.md), [tests/scenarios/README.md](../../specs/tests/scenarios/README.md)

  **Файлы**
  - Создать `tests/environment/ssh.mjs`, `tests/environment/observe.mjs`, `tests/environment/sshd_config`, `tests/environment/seed.sh`, `tests/fixtures/remote/streams.sh`, `tests/fixtures/remote/append-wait.sh`
  - Изменить `tests/environment/scenarios.mjs`, `tests/environment/server.Dockerfile`, `scripts/integration.mjs`
  - Тесты `tests/integration/ssh-ready.test.ts`, `tests/contracts/ssh-ready.test.mjs`

  **Интерфейсы**
  - Вход — `run(selection)`, project-scoped `exec -T` из T11, отдельный профиль в клиентском контейнере.
  - Выход — `prepareSsh(run: Run, nodes: 1 | 2): Promise<TestProfile>`, `observe(run: Run, marker: string): Promise<Evidence>`. Добавить выборки `ready-one` и `ready-two`. Evidence включает адресата, счётчик стартов и контрольные байты.

  - [ ] **T12.1** Добавить тест `trust before first login`. Отдельно от реального SSH проверить порядок передачи публичных ключей. На изолированном стенде отличить подготовительные подключения от запуска с уникальной меткой.

    ```js
    assert.equal(firstLoginAfterTrust, true)
    assert.deepEqual(one.aliases, ["test-prod"])
    assert.deepEqual(two.aliases, ["test-prod","test-stage"])
    assert.deepEqual([controlStartCount, cleanStartCount, privateKeysCrossed], [1,0,0])
    assert.deepEqual([osDenied.starts, osDenied.bytesChanged], [1,false])
    assert.deepEqual([beforeOtherDown, afterOtherDown], [secondMarker, secondMarker])
    ```

  - [ ] **T12.2** Запустить `node --test tests/contracts/ssh-ready.test.mjs`. Ожидать FAIL — доверие устанавливается после первой попытки или наблюдатель не видит положительный контроль.
  - [ ] **T12.3** В `ssh.mjs` генерировать ключ клиента в runner, разные ключи узлов на каждом сервере. Через контроллер передавать только публичные части, заполнить `authorized_keys` для tester и `known_hosts` по фактическим server-1/server-2. Включить SFTP, вход tester по ключу без root и пароля, запретить ненужные перенаправления. В профиле зафиксировать `IdentitiesOnly yes`, `IdentityAgent none`, `BatchMode yes`, `StrictHostKeyChecking yes`, `ForwardAgent no`, `ConnectTimeout 5`. Алиасы только текущего прогона.
  - [ ] **T12.4** В `seed.sh` создать внутри серверов доступные каталоги tester, файл только для root, конфиги с `proxy_read_timeout 30s;` и `60s;`, журнал по `/var/log/nginx/access.log`. На test-prod строки `GET /index 200 ok`, `GET /api/orders 502 timeout`, `GET /api/cart 502 refused`. На test-stage одна `GET /health 200 stage`. Контроллер читает и сравнивает данные до теста.
  - [ ] **T12.5** В `streams.sh` вывести output и problem раздельно, вернуть 7. В `append-wait.sh` записать уникальную строку, закрыть файл и ждать сигнала. В `observe.mjs` фиксировать запуск по уникальной метке до файлового действия, независимо читать её и состояние файла. Для записи от tester в закрытый файл подтвердить один старт, отказ ОС и неизменные байты. Не давать плагины, Docker API или административные права клиенту.
  - [ ] **T12.6** Зарегистрировать `ready-one` и `ready-two`, выполнить пробу OpenSSH до начала измерения. Проверить точный список алиасов, разные ключи узлов и наблюдаемость контрольного запуска. В `ssh-ready.test.mjs` параллельно запустить два `run(["ready-one"])` с одинаковым алиасом и разными файловыми маркерами. Барьер контроллера удерживает второй до окончания очистки первого. До неё оба читают только свой маркер, затем второй снова подтверждает свой. Сбрасывать изменения ключей внутри каждого случая.
  - [ ] **T12.7** Проверить `node --test tests/contracts/ssh-ready.test.mjs && pnpm test:integration ready-one && pnpm test:integration ready-two`. Ожидать PASS — профили разделены, на одном узле нет test-stage, доступность и данные подтверждены контроллером, доверие не устанавливается из первого сетевого ответа.
  - [ ] **T12.8** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T12 seed independent ssh nodes and observe marked effects"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).
