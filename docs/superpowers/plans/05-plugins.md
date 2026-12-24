# 5. SDK, изоляция и обновление плагинов

[↑ План реализации](2026-12-23-server-debugger.md) · [Оглавление](README.md) · [Плагины](../../specs/plugins/README.md) · [Каталог](../../specs/plugins/development.md) · [SDK](../../specs/plugins/runtime.md)

Работающие манифесты и проверяемая замена реализации в открытом чате. Обязательны [границы и порядок работы](2026-12-23-server-debugger.md#rules).

## Карта файлов

- `src/contracts/sdk.ts` объявляет проверяемые сообщения. `src/application/plugins/` выдаёт полномочия и связывает вызовы с версией.
- `src/host/plugins/` читает и собирает локальные исходники. Отдельный исполнитель `src/workers/plugin.ts` получает проверенный пакет и ограниченный канал.
- `plugins/<id>/` хранит манифест, необязательный исходник, тестовые данные. Диалог разработки пишет в изолированную копию до сохранения.

## Что проверить на ревью

Нужны отрицательные проверки полномочий вложенного вызова, доступа через текст ошибки, зависания во время работы, распада многофайловой редакции и запоздалой публикации после удаления. Механизм готовности и QuickJS ниже — проверяемые технические предложения.

### T25

- [x] **Task 25. Ограниченный SDK и схемы взаимодействия с оператором**

  **Зависимости**  [T09](01-core.md#t09), [T16](03-remote.md#t16), [T17](03-remote.md#t17), [T18](03-remote.md#t18), [T20](04-databases.md#t20) · **Спецификация**  [plugins/runtime.md](../../specs/plugins/runtime.md), [operations/approval.md](../../specs/operations/approval.md), [operations/results.md](../../specs/operations/results.md)

  По прямому исключению пользователя T25 принята по полному отчёту автора. Независимое ревью этой задачи не завершилось.

  **Файлы**
  - Создать `src/contracts/sdk.ts`, `src/application/plugins/sdk.ts`, `src/application/plugins/forms.ts`, `tests/fixtures/sdk.ts`
  - Изменить `src/application/plugins/invoke.ts`, `src/contracts/plugin.ts`
  - Тесты `tests/unit/sdk.test.ts`, `tests/contracts/forms.test.ts`

  **Интерфейсы**
  - Вход — `invokeTool`, `execute`, `query`, `compare`, `runPipeline`, `read` и утверждённые схемы. Идентичность отправителя устанавливает ядро.
  - Выход — `handleSdk(ctx: Invocation, raw: unknown): Promise<SdkReply>` и `requestForm(ctx: Invocation, schema: FormSpec): Promise<FormValues>`. Invocation содержит Scope, версию, разрешённые возможности, путь вложенных вызовов и общий бюджет.

  - [x] **T25.1** Добавить тест `nested call cannot grant itself access`. Проверить допустимый SSH-шаблон и открытую выборку. Подать неверные аргументы, чужие ссылки, поддельный флаг, HTML в форме, подмену чата, непрямой вызов SQL и цикл A → B → A. В другом тесте при остатке одного вызова дать двум веткам без циклов стартовать на одном барьере. Отдельно дойти до предела глубины и на один уровень дальше.

    ```ts
    expect([validCount, invalidStarts, foreignStarts, forgedStarts, nestedDeniedStarts]).toEqual([1,0,0,0,0])
    expect([siblingStarts,overBudget.code,overBudget.starts]).toEqual([1,"BUDGET",0])
    expect([atDepth.allowed,aboveDepth.code,aboveDepth.starts]).toEqual([true,"DEPTH",0])
    expect([sqlPrompts, beforeSqlDecision, afterOneDecision]).toEqual([1,0,1])
    expect([html.code, cycle.code, staleForm.code]).toEqual(["INVALID","DEPTH","DENIED"])
    expect(leakSites({reply,labels,metadata,errors,nested,auditEntries},hiddenMarkers)).toEqual([])
    ```

  - [x] **T25.2** Запустить `pnpm test:unit tests/unit/sdk.test.ts`. Ожидать FAIL — плагин сам назначает право либо вложенный вызов получает более широкие полномочия.
  - [x] **T25.3** В `sdk.ts` закрыть перечень операций на SSH-шаблоне или предложении, файлах, сравнении, передаче SQL по ID, форме, редакторе, таблице, фильтре, сохранении и вложенной утилите. Для каждого сообщения проверять тип, обязательные поля, допустимые значения и размер. Запретить произвольный HTML, JS, URL, пути к исполняемым программам и флаги подтверждения.
  - [x] **T25.4** В `handleSdk` пересекать возможности родителя, потомка, манифеста, среды и актуального Scope. Бюджет общий для дерева, ID каждого действия отдельный. Вложенная операция повторяет проверку и согласование. По лимиту глубины и при цикле завершать ветку до первого лишнего эффекта. Для SQL без формы показать редактор ядра независимо от поведения плагина.
  - [x] **T25.5** В `forms.ts` связать разрешённые поля с вызовом и версией. Согласование действия остаётся в T06. Проверить отзыв формы, просроченный ответ, отсутствие подстановки значений private и secret в подписи, ошибки и результат. Для public разрешить локальную обработку только в пределах возможностей.
  - [x] **T25.6** Проверить `pnpm test:unit tests/unit/sdk.test.ts && pnpm test:unit tests/contracts/forms.test.ts`. Ожидать PASS — допустимый вызов сработал, вложенные нарушения дают ноль, у приватных результатов доступны только допустимая ссылка и метаданные.
  - [x] **T25.7** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T25 broker typed plugin calls and operator forms"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T26

- [x] **Task 26. Контролируемая сборка и проверка изоляции TypeScript**

  **Зависимости**  [T25](05-plugins.md#t25) · **Спецификация**  [plugins/runtime.md](../../specs/plugins/runtime.md), [tests/environment/README.md](../../specs/tests/environment/README.md)

  **Файлы**
  - Создать `src/host/plugins/build.ts`, `src/host/plugins/runtime.ts`, `src/workers/plugin.ts`, `tsconfig.plugin.json`, `tests/fixtures/plugins/probes.ts`
  - Изменить `package.json`, `pnpm-lock.yaml`, `vite.config.ts`, `scripts/check-imports.mjs`, `src/main/bootstrap.ts`, `src/application/plugins/invoke.ts`, `tests/environment/scenarios.mjs`
  - Тесты `tests/unit/plugin-build.test.ts`, `tests/contracts/plugin-runtime.test.ts`, `tests/integration/plugin-stop.test.ts`

  **Интерфейсы**
  - Вход — `handleSdk`, профили ограничений и согласованный снимок источников `SourceSet`. Подготовленный отдельный процесс не имеет права на ресурсы IDE.
  - Выход — `buildPlugin(input: SourceSet): Promise<Bundle>`, `runPlugin(bundle: Bundle, ctx: Invocation, limits: PluginLimits): Promise<SdkReply>`. При неподтверждённой изоляции программная утилита недоступна, декларативная остаётся доступной.

  - [x] **T26.1** Добавить тест `host resources and quotas`. Дать допустимый расчёт и по одному отрицательному входу на каждую границу. Использовать только синтетические файлы, окружение и сокет изолированного стенда. Сравнить остановку до и после отправки действия.

    ```ts
    expect([forbiddenImport.code,forbiddenImport.executions]).toEqual(["IMPORT_DENIED",0])
    expect([replayed.markers,replayed.totalStarts,replayed.newPrompts]).toEqual([1,1,0])
    expect([publicResult, validSdkStarts, installScriptsRun]).toEqual([42,1,0])
    expect(deniedProbes.sort()).toEqual(expectedProbes.sort())
    expect([effectsBefore, effectsAfter, retriesAfterStop, pendingForms, liveWorkers]).toEqual([0,1,0,0,0])
    expect([otherChatResult, unverified.code]).toEqual(["ok","ISOLATION_UNAVAILABLE"])
    ```

  - [x] **T26.2** Запустить `pnpm test:unit tests/unit/plugin-build.test.ts`. Ожидать FAIL — сборщик принял запрещённый импорт.
  - [x] **T26.3** В `build.ts` собирать TypeScript проверенным сборщиком из переданных байтов с закрытым списком импортов SDK. Отвергать выход из набора, alias на Node, динамическую подмену и плагины сборки. Не запускать package scripts, произвольные тесты и конфиги кандидата в доверенном процессе. Проверить типы отдельно от трансляции.
  - [x] **T26.4** Запустить `pnpm test:unit tests/contracts/plugin-runtime.test.ts` отдельно. Ожидать FAIL на изолированной пробе доступа к синтетическому файлу или отсутствии исполнителя. После реализации убедиться, что основной тест исполнялся реальным процессом.
  - [x] **T26.5** Проверить предложенный QuickJS/WASM в отдельном ограниченном процессе. У дочернего процесса нет унаследованных секретов и каналов кроме заданного IPC. Запрещены файловая система приложения, SSH, ключи и агент, env, сеть, подпроцессы, модули Node, Electron, DOM и чужая память. Сверить каждую пробу с положительным контролем из разрешённого контекста. Самостоятельно node:vm и Compose гарантию не дают.
  - [x] **T26.6** В `runtime.ts` ограничить память, вычислительное время, размер пакета и ответа, число и параллельность SDK-вызовов, глубину. Для каждой границы дать малый тестовый предел и превышение на единицу. Нормальное ожидание формы или сети не съедает CPU-бюджет. Зацикливание и исчерпание памяти останавливаются внешним владельцем с ожиданием выхода, отзывом прав и очисткой.
  - [x] **T26.7** В `plugin-stop` вызвать на стенде через SDK одну запись с барьером T14. Остановить исполнителя до отправки, затем в новом случае после записи. Повторить доставку с тем же ключом через T08 и проверить один старт, один маркер и отсутствие нового согласования. Контроллер проверяет фактическое количество строк, отдельный статус исполнения и работоспособность другого чата. Если кандидат не проходит проверку изоляции, выключить TS-путь, записать причину и оставить задачу открытой.
  - [x] **T26.8** Проверить `pnpm build && pnpm test:unit tests/unit/plugin-build.test.ts && pnpm test:unit tests/contracts/plugin-runtime.test.ts && pnpm test:integration plugin-stop`. Ожидать PASS — реальный отдельный исполнитель прошёл положительный и все отрицательные контроли, квоты измерены, остальные чаты и декларации работают.
  - [x] **T26.9** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T26 verify bounded execution of compiled plugin code"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T27

- [x] **Task 27. Атомарная публикация готовой версии без перезапуска**

  **Зависимости**  [T26](05-plugins.md#t26) · **Спецификация**  [plugins/development.md](../../specs/plugins/development.md), [plugins/runtime.md](../../specs/plugins/runtime.md), [operations/approval.md](../../specs/operations/approval.md)

  **Файлы**
  - Создать `src/host/plugins/watch.ts`, `src/application/plugins/refresh.ts`, `tests/fixtures/plugins/versions.ts`
  - Изменить `src/contracts/plugin.ts`, `src/host/plugins/read.ts`, `src/application/plugins/catalog.ts`, `src/application/plugins/invoke.ts`, `src/main/bootstrap.ts`
  - Тесты `tests/unit/refresh.test.ts`, `tests/contracts/plugin-files.test.ts`

  **Интерфейсы**
  - Вход — `parseManifest`, `buildPlugin`, `runPlugin`, `templateKey`, снимок активного реестра и его ревизия. События ФС — повод перечитать целое.
  - Выход — `refresh(id: string): Promise<RefreshResult>` и `acquire(id: string, revision: string): Lease`. Lease удерживает конкретную реализацию с методом `release(): void`. Изменение публикует одну целую запись схемы и кода.

  - [x] **T27.1** Добавить тест `never mix revisions`. На диске фикстуры записать новую схему раньше исходника с длинной управляемой паузой. Обновить файлы в обратном порядке. Задержать старую сборку, завершить новую, удалить плагин перед поздней публикацией. Старый вызов удерживать до освобождения.

    ```ts
    expect(publishedPairs).toEqual([["schema1","code1"],["schema2","code2"]])
    expect([duringEdit, afterBrokenBuild, oldCallResult, nextCallResult]).toEqual(["v1","v1","v1","v2"])
    expect([disposedBeforeRelease, disposedAfterRelease, resurrected]).toEqual([0,1,false])
    expect([oldApprovalStarts, unchangedTemplatePrompts, widenedTemplatePrompts]).toEqual([0,0,1])
    ```

  - [x] **T27.2** Запустить `pnpm test:unit tests/unit/refresh.test.ts`. Ожидать FAIL — по таймеру публикуется несовместимая пара или прошлый результат воскрешает удалённый ID.
  - [x] **T27.3** Предлагаемая граница готовности — в `plugin.json` для программного плагина указать полный список входов и их отпечатки, включая тестовые данные. Сохранение T28 публикует манифест последним. Из внешней правки или Git автоматически принимать согласованный комплект в любом порядке записи. Отпечатки проверяют целостность снимка, оператор не одобряет их вручную. Для простой декларации достаточно одного файла.
  - [x] **T27.4** В `watch.ts` на старте и изменении каталога сверять состав по ID, включая замену дерева и появление новых файлов. Читать и собирать одни и те же неизменные байты, проверять схему, диапазон SDK, возможности, конфликты ID, типы, сборку и обязательные контрактные примеры. При ошибке оставить последнюю рабочую и объяснить причину. Без прежней версии показать недоступность.
  - [x] **T27.5** В `refresh.ts` перед единым переключением проверить поколение и отсутствие удаления. При подтверждённом удалении каталога снять новые вызовы и старые ожидания. Ошибку чтения не считать удалением. Уже начатые вызовы завершать на их Lease и освобождать его ровно один раз. При каждом новом действии заново проверять полномочия. Старое согласие не переносить на новую версию.
  - [x] **T27.6** В реальной временной копии `plugins/` проверить появление и обновление без перезапуска чата. Отдельно проверить неготовый новый ID, битую сборку, удаление в процессе и сохранение допуска после изменения описания. Смена аргументов требует нового допуска.
  - [x] **T27.7** Проверить `pnpm test:unit tests/unit/refresh.test.ts && pnpm test:unit tests/contracts/plugin-files.test.ts`. Ожидать PASS — никогда не видна смешанная ревизия, действующий код не пропал при ошибке, поздняя сборка не восстановила удалённую утилиту.
  - [x] **T27.8** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T27 publish complete plugin revisions without interrupting calls"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T28

- [x] **Task 28. Безопасная рабочая копия утилиты и сохранение в каталог**

  **Зависимости**  [T24](04-databases.md#t24), [T27](05-plugins.md#t27) · **Спецификация**  [plugins/development.md](../../specs/plugins/development.md), [application/codex.md](../../specs/application/codex.md), [plugins/README.md](../../specs/plugins/README.md)

  **Файлы**
  - Создать `src/application/plugins/drafts.ts`, `src/host/plugins/workspace.ts`, `plugins/README.md`, `plugins/nginx-logs/tests/cases.json`, `plugins/nginx-compare/tests/cases.json`, `plugins/postgres-locks/tests/cases.json`
  - Изменить `src/main/bootstrap.ts`, `src/host/plugins/build.ts`, `README.md`
  - Тесты `tests/unit/plugin-draft.test.ts`, `tests/contracts/plugin-save.test.ts`

  **Интерфейсы**
  - Вход — `Resolution` с результатом develop, `refresh(id)` и редакции исходных файлов. Допустимые файлы ограничены одной утилитой.
  - Выход — `openDraft(input: DraftSource): Promise<Draft>`, `saveDraft(id: string, base: string | null): Promise<RefreshResult>`. Draft содержит ID, название, назначение, параметры, ожидаемый вывод и при разрешении исходный текст.

  - [x] **T28.1** Добавить тест `draft never executes original command`. Изменить hostname на whoami в форме, перейти к разработке, возобновить черновик. Повторить с SQL и синтетическим секретом, создать новый плагин и внести внешнее изменение перед сохранением существующего.

    ```ts
    expect(draft.source === "whoami" && sqlDraft.source === "SELECT 42").toBe(true)
    expect([originalStarts,executorEntries]).toEqual([0,0])
    expect([reopened.keptExternalEdit,reopened.draftIntact,reopened.mixedPublished]).toEqual([true,true,false])
    expect(leakSites({draft,sqlDraft,files,errors},forbiddenContext)).toEqual([])
    expect([outsideWrites, staleSave.code, externalBytesKept]).toEqual([0,"CONFLICT",true])
    expect([broken.published, valid.published, currentChatFindsNewVersion]).toEqual([false,true,true])
    ```

  - [x] **T28.2** Запустить `pnpm test:unit tests/unit/plugin-draft.test.ts`. Ожидать FAIL — переход исполняет команду, черновик автоматически виден в каталоге или перетирает внешние изменения.
  - [x] **T28.3** В `drafts.ts` создавать черновик по ID либо из разрешённой актуальной редакции. Закрывать исходное согласование. Пропускать только проверенное описание и выбранный фрагмент, блокировать перенос реквизитов, приватных строк, переписки и полномочий. Не считать регулярное выражение макета достаточной защитой. До сохранения хранить копию вне наблюдаемого каталога.
  - [x] **T28.4** В `workspace.ts` ограничить доступ проверенным каталогом плагина, исключить ссылки наружу и конфликты ID, проверить базовую ревизию перед заменой. Для нового ID не перезаписывать существующий. При ошибке сохранить черновик, прежние рабочие файлы и активную версию. В тестовой копии прервать сохранение после записи исходника до манифеста, затем внести внешнюю правку и заново открыть рабочую копию. Хранить редактируемый набор и базовую ревизию в закрытой области до успешного переключения. Проверить неизменность внешней правки, восстановление черновика и отсутствие публикации смеси после повторного открытия.
  - [x] **T28.5** Сохранить исходники, проверяемые тестовые примеры и манифест в корневой `plugins/`, обновить `refresh`. Для трёх утилит макета добавить по допустимому и запрещённому примеру. Тестировать кандидата с изолированными входами и отсутствием серверных эффектов. Универсальный каталог не получает кнопку запуска.
  - [x] **T28.6** В `plugins/README.md` дать ссылку вверх, описать поля манифеста, версию SDK, фикстуры, подготовку полного комплекта и безопасные ошибки. Связать с корневым README. Не добавлять в Git личные данные, журнал, результаты, сгенерированный bundle или несохранённый черновик.
  - [x] **T28.7** Проверить `pnpm test:unit tests/unit/plugin-draft.test.ts && pnpm test:unit tests/contracts/plugin-save.test.ts`. Ожидать PASS — новая версия видна без перезапуска, конфликт оставляет правку и черновик, ни один переход в разработку не запускает исходную команду.
  - [x] **T28.8** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T28 save verified plugin drafts from scoped development copies"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).
