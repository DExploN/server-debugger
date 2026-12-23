# 1. Основа приложения и исполнение

[↑ План реализации](2026-12-23-server-debugger.md) · [Оглавление](README.md) · [Приложение](../../specs/application/README.md) · [Операции](../../specs/operations/README.md)

Собираемая оболочка и сквозной вызов через ядро с проверяемым исполнителем. Обязательны [границы и порядок работы](2026-12-23-server-debugger.md#rules).

## Карта файлов

- `package.json`, `scripts/` и `tsconfig*.json` задают единую воспроизводимую сборку.
- `src/main/` и `src/preload/` изолируют окно. `src/contracts/` связывает его с сервисами.
- `src/application/` владеет сессиями, данными и исполнением. `src/domain/` принимает чистые решения. `src/host/audit/` пишет очищенные записи.
- `plugins/` и `src/application/plugins/` дают первый путь от имени утилиты до контролируемого эффекта.

## Что проверить на ревью

Проверить транзитивные импорты, прежнюю привязку после reload, отзыв полномочий, дубликат эффекта и недоступную запись аудита. До подключения транспорта подставлять только порт исполнителя.

### T01

- [x] **Task 01. Воспроизводимая сборка и тест границ процессов**

  **Зависимости**  Старт плана · **Спецификация**  [application/README.md](../../specs/application/README.md), [tests/environment/README.md](../../specs/tests/environment/README.md)

  **Файлы**
  - Создать `package.json`, `pnpm-lock.yaml`, `tsconfig.base.json`, `tsconfig.core.json`, `tsconfig.host.json`, `tsconfig.main.json`, `tsconfig.preload.json`, `tsconfig.renderer.json`, `tsconfig.tests.json`, `.oxlintrc.json`, `.oxfmtrc.json`, `vite.config.ts`, `vitest.config.ts`, `playwright.config.ts`, `scripts/check-imports.mjs`, `src/main/bootstrap.ts`, `src/preload/index.ts`, `src/renderer/index.html`, `src/renderer/bootstrap.tsx`
  - Изменить `.gitignore`, `README.md`
  - Тесты `tests/contracts/build.test.mjs`, `tests/contracts/outputs.test.mjs`, `tests/fixtures/imports/contracts/session.ts`, `tests/fixtures/imports/renderer/good.ts`, `tests/fixtures/imports/renderer/bad.ts`, `tests/fixtures/imports/renderer/lazy.ts`, `tests/fixtures/imports/renderer/barrel.ts`

  **Интерфейсы**
  - Вход — Пустое дерево приложения. В изолированной копии доступны Node, pnpm и подготовленные пакеты.
  - Выход — `pnpm build` → `dist/main/index.cjs`, `dist/preload/index.cjs`, `dist/renderer/index.html`. `checkImports(roots: string[]): string[]` возвращает пути нарушений.

  - [x] **T01.1** Добавить тест `build boundaries`. В `node:test` задать разрешённый импорт контракта и запрещённый путь renderer → barrel → `node:fs`, в отдельном `lazy.ts` выполнить литеральный `import("node:fs")`. Считать `tests/fixtures/imports` корнем виртуального src, исключить заведомо плохие фикстуры из продуктового графа и tsc.

    ```js
    assert.deepEqual(checkImports([good]), [])
    assert.match(checkImports([bad]).join("\n"), /bad.*barrel.*node:fs/)
    assert.match(checkImports([lazy]).join("\n"), /lazy.*node:fs/)
    assert.throws(() => checkImports([]))
    ```

  - [x] **T01.2** Запустить `node --test tests/contracts/build.test.mjs`. Ожидать FAIL — проверки графа ещё нет, затем пропущена зависимость через barrel.
  - [x] **T01.3** Зафиксировать доступные совместимые версии Node и pnpm в `engines` и `packageManager`, версии Electron, React, React DOM, TypeScript, Vite, Vitest, Playwright, тестовой DOM-среды, типов, Oxlint и Oxfmt в манифесте и lock-файле. Установить из подготовленного проекта без глобальной установки и произвольных install-скриптов. Прописать путь к подготовленному Electron в окружении сборки. Исключить `node_modules/`, `dist/` и `.run/` из Git, оставив `plugins/` видимым.
  - [x] **T01.4** В `tsconfig.base.json` включить `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `noImplicitOverride`, проверку регистра и fallthrough. Подключить отдельные конфигурации без ambient DOM/Node в ядре, DOM только окну, Node адаптерам, Electron только main и мосту. Для тестов проверить свой набор типов.
  - [x] **T01.5** В `vite.config.ts` собрать три входа раздельно. Окно пока не открывать. Добавить `test:unit` для `tests/unit/**/*.test.ts` и `tests/contracts/**/*.test.ts` в Vitest, `test:ui` для `tests/ui/**/*.test.tsx` в тестовой DOM-среде и `test:e2e` для Playwright. Проверки `tests/contracts/*.test.mjs` запускать через `node --test`. Интеграционные случаи идут только через контроллер T11. В `check` запускать `tsc --noEmit -p` для каждой конфигурации среды, Oxlint с проверкой Promise и React Hooks, Oxfmt в режиме проверки без правки файлов, проверку импортов и её самотест. В [проверки](../../../.agents/skills/write-code/reference/quality/checks.md) включить исходники, конфигурацию и тесты проекта. Исключить эталонные макеты, ожидаемо неверные фикстуры, внешние клоны и каталоги сборки. Пустой выбор тестов приводит к ненулевому коду.
  - [x] **T01.6** В `scripts/check-imports.mjs` реализовать `checkImports(roots: string[]): string[]` через разрешение модулей TypeScript. Проверять граф от всех файлов и входов, aliases, реэкспорты, type-only, require, import(), циклы и запрещённые связи из [write-code](../../../.agents/skills/write-code/reference/base/modules.md). Сверить с графом сборки. Указать команды и условия в README.
  - [x] **T01.7** В `outputs.test.mjs` читать три непустых артефакта и их граф из отчёта сборки. Проверить ссылку HTML на локальный JS, отсутствие Node и Electron в renderer и единственный внешний модуль `electron` в preload. `dist` — путь относительно области вывода, на стенде задаётся через `SD_OUT` в приватном томе. Проверить сборку с каталогом исходников только для чтения.
  - [x] **T01.8** Проверить `pnpm install --offline --frozen-lockfile --ignore-scripts && pnpm build && node --test tests/contracts/build.test.mjs tests/contracts/outputs.test.mjs && pnpm check`. Ожидать PASS — три артефакта имеют разрешённый граф, фактическая загрузка проверяется в T02, отрицательная фикстура падает по нужной причине, lock-файл стабилен.
  - [x] **T01.9** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T01 build isolated desktop entries and test import boundaries"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T02

- [x] **Task 02. Доверенное окно и узкий двусторонний IPC**

  **Зависимости**  [T01](01-core.md#t01) · **Спецификация**  [application/README.md](../../specs/application/README.md), [application/chats.md](../../specs/application/chats.md)

  **Файлы**
  - Создать `src/contracts/session.ts`, `src/main/window.ts`, `src/main/ipc.ts`, `src/renderer/platform/ide.ts`, `tests/e2e/desktop-fixture.ts`, `tests/fixtures/desktop-main.ts`
  - Изменить `src/main/bootstrap.ts`, `src/preload/index.ts`, `src/renderer/bootstrap.tsx`, `vite.config.ts`, `playwright.config.ts`, `package.json`, `README.md`
  - Тесты `tests/contracts/ipc.test.ts`, `tests/e2e/window.spec.ts`

  **Интерфейсы**
  - Вход — Собранные входы T01. Тестовый поставщик выдаёт снимок пустой сессии.
  - Выход — `openWindow(): BrowserWindow`, `registerIpc(services: Services): () => void`. В `window.ide` только именованные `snapshot(): Promise<SessionView>` и `onChange(cb: () => void): () => void`. `SessionView` содержит sessionId, revision и chats.

  - [x] **T02.1** Добавить тест `reject stale document`. Зарегистрировать настоящий обработчик, подать снимок от главного фрейма, дочернего и старого документа того же URL. Удержать переход после начала навигации, затем отменить. До выдачи свежей привязки обращения запрещены.

    ```ts
    expect(first.chats).toEqual([])
    expect([child.code, duringNavigation.code, stale.code]).toEqual(["DENIED", "DENIED", "DENIED"])
    expect(readSession).toHaveBeenCalledTimes(1)
    const afterFreshHandshake = await freshBridge.snapshot()
    expect(afterFreshHandshake.chats).toEqual([])
    expect(readSession).toHaveBeenCalledTimes(2)
    ```

  - [x] **T02.2** Запустить `pnpm test:unit tests/contracts/ipc.test.ts`. Ожидать FAIL — чужой фрейм читает сессию или обработчика нет.
  - [x] **T02.3** В `window.ts` реализовать `openWindow(): BrowserWindow`, локальный протокол `app://ide/index.html` со списком ресурсов сборки, проверяемой CSP и запретом сторонних окон, навигации, разрешений, webview, внешних загрузок. Включить `sandbox`, `contextIsolation`, `webSecurity`, отключить Node во всех фреймах и workers. Перенести профиль и кэши в приватную область прогона до готовности приложения.
  - [x] **T02.4** В `session.ts` описать версию 1 и проверку сообщений. В `ipc.ts` собрать `registerIpc(services: Services): () => void` с закрытой картой именованных портов. Проверять отправителя, главный фрейм, текущий документ, маркер поколения, схему, размер и ответ. Отзывать маркер и подписки при начале навигации. Выдавать свежий маркер конкретной попытке preload после проверки документа, активировать только по подтверждению этого же экземпляра. При отмене перехода повторно проверить оставшийся документ. Запоздалое подтверждение не принимается.
  - [x] **T02.5** В preload скрыть маркер, сделать ровно один слушатель на подписку. В `ide.ts` принимать только проверенный `SessionView`. Привязать загрузку к `bootstrap.ts` и показать заголовок Server Debugger. В `desktop-fixture.ts` реализовать `launchDesktop(profile: TestProfileDir): Promise<ElectronApplication>`. Тестовый вход `desktop-main.ts` подключает управляемые сервисы к тем же функциям main, preload и renderer. Собирать его отдельно для E2E, исключить из пакета. В `window.spec.ts` проверить реальный мост, отказ произвольному каналу, отсутствие `require`, чтения внешнего файла и позднего ответа после reload. Затем прочитать снимок из нового документа. Описать в README команду `pnpm start:isolated` для открытия продуктового входа из свежей сборки в предоставленной среде проекта. При отсутствии изолированного профиля запуска завершить до создания окна и записи в системные каталоги. Проверить оба случая в `window.spec.ts`.
  - [x] **T02.6** Проверить `pnpm test:unit tests/contracts/ipc.test.ts && pnpm build && pnpm test:e2e tests/e2e/window.spec.ts`. Ожидать PASS — доверенная страница читает сессию, неподходящий документ не достигает сервиса, после закрытия нет слушателей.
  - [x] **T02.7** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T02 bind desktop bridge to trusted window documents"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T03

- [x] **Task 03. Сессия, чаты, назначение и отзыв прав**

  **Зависимости**  [T02](01-core.md#t02) · **Спецификация**  [application/chats.md](../../specs/application/chats.md), [operations/approval.md](../../specs/operations/approval.md), [tests/scenarios/sessions.md](../../specs/tests/scenarios/sessions.md)

  **Файлы**
  - Создать `src/domain/access.ts`, `src/application/session.ts`, `tests/fixtures/session.ts`
  - Изменить `src/contracts/session.ts`, `src/main/bootstrap.ts`, `src/main/ipc.ts`, `src/preload/index.ts`, `src/renderer/platform/ide.ts`
  - Тесты `tests/unit/session.test.ts`, `tests/e2e/window.spec.ts`

  **Интерфейсы**
  - Вход — `SessionView`, `registerIpc(services: Services): () => void`. Реестр разрешённых целей задаёт доверенная часть. В тестах использовать явный массив, в T13 подключить проверенный профиль. Пустой реестр не открывает доступ ни к одному серверу.
  - Выход — `createSession(targets: readonly Target[]): Session`. Методы `openChat(title: string): ChatId`, `setServers(id: ChatId, ids: readonly string[]): void`, `decideContainer(requestId: string, allow: boolean): void`, `scope(id: ChatId): Scope`, `current(s: Scope): boolean`, `closeChat(id: ChatId): Promise<void>`. `Scope` фиксирует sessionId, chatId, поколение и сигнал отзыва. В ядре использовать минимальный собственный тип сигнала со свойствами отзыва и подпиской, без зависимости от глобальных типов DOM или Node.

  - [x] **T03.1** Добавить тест `A B revoke regrant`. Открыть A и B. В A разрешить test-prod и test-stage, в B только test-stage. Захватить старый Scope для A, убрать и вернуть доступ. Снять обе оценки полномочий A **до закрытия**. Затем закрыть A при незавершённом создании ресурса и ошибке одного обработчика очистки. Отдельно дать A доступ к nginx на stage, отказать B там же, повторить и запросить nginx на prod. В счётчике stage и prod обозначают две тестовые цели.

    ```ts
    expect([validOldBeforeClose, validNewBeforeClose]).toEqual([false, true])
    expect(cleanupErrors).toHaveLength(1)
    expect([stageA, repeatA, stageB, repeatB]).toEqual([true, true, false, false])
    expect(containerPrompts).toEqual(["A/stage/nginx", "B/stage/nginx", "A/prod/nginx"])
    expect(session.current(scopeB)).toBe(true)
    expect([lateCloses, liveResourcesA, liveResourcesB]).toEqual([1, 0, 1])
    ```

  - [x] **T03.2** Запустить `pnpm test:unit tests/unit/session.test.ts`. Ожидать FAIL — возвращённые права оживляют старую попытку.
  - [x] **T03.3** Описать `Grants` в `access.ts` как выбор серверов и решения по контейнерам внутри чата. Отдельная политика ядра ограничивает пути и виды действий. В тесте до выбора серверов список пуст, один алиас не даёт прав. Для неоднозначной записи уточнить цель. В `session.ts` реализовать `requestContainer(s: Scope, serverId: string, containerId: string): Promise<boolean>` с проверкой сервера до запроса, объединением одновременных ожиданий и сохранением разрешения либо отказа по конкретному экземпляру контейнера и узлу. Отзыв сервера снимает его разрешения и ожидания.
  - [x] **T03.4** В `session.ts` реализовать `createSession(targets: readonly Target[]): Session`. Владение ресурсами оформить через `own(s: Scope, close: () => Promise<void>): void`. Отзыв повышает поколение, закрывает связанные ожидания и ресурсы. Поздно созданный объект освобождается один раз. Ошибка одного закрытия не отменяет остальные.
  - [x] **T03.5** Подключить к главному окну `openChat`, `setServers`, `decideContainer` и `closeChat` через актуальную привязку, с проверкой схемы и разрешённого реестра. Возвращать снимок без внутренних прав доступа к транспорту. Проверить, что смена вида не закрывает чат, два запуска имеют разные sessionId, закрытие окна освобождает владения. В `window.spec.ts` до закрытия зарегистрировать два ресурса через композицию main, после события закрытия проверить два освобождения и ноль живых владельцев.
  - [x] **T03.6** Проверить `pnpm test:unit tests/unit/session.test.ts && pnpm build && pnpm test:e2e tests/e2e/window.spec.ts`. Ожидать PASS — старый Scope отвергнут, B работает, доступ к цели вне реестра закрыт, нет утечек A.
  - [x] **T03.7** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T03 scope grants and resources to live chats"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T04

- [x] **Task 04. Классы данных, ссылки и точный предпросмотр**

  **Зависимости**  [T03](01-core.md#t03) · **Спецификация**  [operations/results.md](../../specs/operations/results.md), [tests/scenarios/sessions.md](../../specs/tests/scenarios/sessions.md)

  **Файлы**
  - Создать `src/domain/disclosure.ts`, `src/contracts/results.ts`, `src/application/results.ts`, `tests/fixtures/leaks.ts`
  - Тесты `tests/unit/results.test.ts`

  **Интерфейсы**
  - Вход — `Session.current(s: Scope): boolean` и `own(s, close)`. Таблица имеет устойчивые позиционные ID колонок и строк, значения и класс происхождения.
  - Выход — `save(s: Scope, data: Table, mode: Mode): ResultId`, `read(s: Scope, id: ResultId, op: ReadOp): ResultView`, `preview(s: Scope, id: ResultId, pick: PickCells): Preview`, `release(s: Scope, previewId: string, note: string): Disclosure`. `Mode = 'agent' | 'private' | 'save'`.

  - [x] **T04.1** Добавить тест `same headings and hidden selection`. Сохранить приватную таблицу с одинаковыми названиями столбцов и первыми ячейками. Выбрать вторую колонку и две строки, затем скрыть одну фильтром. Сверить DTO оператора, плагина и агента. Во втором наборе проставить разные маркеры A1/B1, A2/B2 и A3/B3, добавить секрет и его производное значение. Проверять на втором наборе также pluginView, privateReply и savedReply целиком. В `tests/fixtures/leaks.ts` подготовить `leakSites(outputs: Record<string, unknown>, markers: string[]): string[]`. Возвращать только имена каналов совпадений, значения никогда не печатать. В контрольном случае передать один маркер и ожидать ровно имя канала.

    ```ts
    expect(previewA.rows).toEqual([["B1"], ["B2"]])
    expect(sent.rows).toEqual(previewA.rows)
    expect(sent.columnIds).toEqual([1])
    expect(leakSites({sent},["A1","A2","A3","B3","SECRET","DERIVED"])).toEqual([])
    expect(leakSites({directAgent},["SECRET","DERIVED"])).toEqual([])
    expect(agentOriginalAfterRelease.code).toBe("DENIED")
    expect([foreign.code, expired.code, reused.code]).toEqual(["DENIED", "DENIED", "DENIED"])
    expect(leakSites({pluginView, privateReply, savedReply},["A1","A2","A3","B1","B2","B3","SECRET","DERIVED"])).toEqual([])
    ```

  - [x] **T04.2** Запустить `pnpm test:unit tests/unit/results.test.ts`. Ожидать FAIL — выбор по заголовку смешивает ячейки либо чужая ссылка раскрывает данные.
  - [x] **T04.3** В `disclosure.ts` ввести `classify(sources: readonly DataClass[]): DataClass` и порядок ограничений `public < private < secret`. Источник классифицирует ядро. Смешивание и ошибки не понижают класс. У секрета нет выдаваемого значения. Неизвестный источник проверить как приватный до утверждения правила.
  - [x] **T04.4** В `results.ts` реализовать `save` и `read`. Индексировать по сессии, чату и ResultId. Проверять полномочия, срок, адресата и операцию перед чтением. Оператору доступны страницы, поиск и проекции. Плагину доступны разрешённые открытые данные либо ссылка и безопасные метаданные. Модели — разрешённые данные в agent, статус в private, ссылка и разрешённые метаданные в save.
  - [x] **T04.5** Связать `preview` с неизменной версией результата, порядком ID и фактически допустимыми ячейками, запретить пустой выбор. `release` однократно отдаёт подтверждённую проекцию и очищенный комментарий. Пересобрать другую выборку можно из оригинала. Истечение, отзыв или подмена закрывают выдачу.
  - [x] **T04.6** Проверить границы выдачи строк и UTF-8 отдельно от объёма чтения и хранения. Для тестового лимита 2 строки и отдельной границы 4 байта на значение проверить 2/3 строки, `😀` и `😀x`, отметку усечения у обоих получателей и отсутствие хвостового маркера. Закрытие чата освобождает данные и предпросмотры.
  - [x] **T04.7** Проверить `pnpm test:unit tests/unit/results.test.ts`. Ожидать PASS — выбор совпал побайтно, недоступные маркеры отсутствуют, ссылка A не читается из B и после закрытия A.
  - [x] **T04.8** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T04 scope classified results and confirm exact projections"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T05

- [x] **Task 05. Проверка действия и отдельный допуск шаблона чтения**

  **Зависимости**  [T03](01-core.md#t03) · **Спецификация**  [operations/README.md](../../specs/operations/README.md), [operations/approval.md](../../specs/operations/approval.md), [operations/ssh.md](../../specs/operations/ssh.md)

  **Файлы**
  - Создать `src/domain/action.ts`, `src/domain/policy.ts`, `src/application/templates.ts`, `src/host/storage/template-grants.ts`
  - Тесты `tests/unit/policy.test.ts`

  **Интерфейсы**
  - Вход — `Scope`, `Grants`, фактические ограничения ресурса от доверенного адаптера. Статус загрузки плагина не является правом.
  - Выход — `evaluate(plan: Plan, facts: Facts): Verdict` → `deny | clarify | confirm | warnOnce | auto`. `allowTemplate(key: TemplateKey): void` в доверенном реестре. `Plan` — неизменённый снимок Scope, callId, версии, целей, параметров, действия, эффекта и режима выдачи.

  - [x] **T05.1** Добавить тест `template approval is independent`. Сравнить вызовы до согласия, после разового запуска и после отдельного решения. Изменить только описание и затем расширить диапазон tail от 50 до 51. К одобренному чтению отдельно добавить `>` и `>>`, заменить назначение на закрытое, повторить запрет во вложенной цепочке.

    ```ts
    expect([initial, once, allowed, renamed, widened]).toEqual(["confirm","confirm","auto","auto","confirm"])
    expect([deniedFile, badArgs, sqlClient, badKey]).toEqual(["deny","deny","deny","deny"])
    expect([allowed, replace, append, deniedRedirect, deniedNested]).toEqual(["auto","confirm","confirm","deny","deny"])
    expect([select, restart, unknownScript]).toEqual(["confirm","confirm","warnOnce"])
    ```

  - [x] **T05.2** Запустить `pnpm test:unit tests/unit/policy.test.ts`. Ожидать FAIL — разовое согласие или метка read открывает автоматический запуск.
  - [x] **T05.3** В `action.ts` описать варианты действия SSH, SFTP, SQL, цепочка и сравнение с обязательным набором целей и ресурсов. Развести структурированный шаблон и произвольный текст. В `policy.ts` проверять цель, ресурс, контейнер, исполняемый файл, комбинации ключей, типы и границы, вложенные действия. Запрет имеет приоритет. Неизвестная цель запрещена, отсутствие назначения записи требует уточнения.
  - [x] **T05.4** Сформировать `templateKey(t: Template): TemplateKey` из ID утилиты, исполняемого файла, фиксированных аргументов, подстановок, диапазонов и семантики чтения. Выдавать `allowTemplate` только для сохранённого показанного значения. Зафиксировать решение вне `plugins/` в приватной области приложения с проверкой схемы и атомарной заменой. При повреждении не выдавать авторазрешение.
  - [x] **T05.5** Исключить автоматический запуск произвольного текста, изменяющих режимов той же программы, SQL-клиентов как обхода, недоказанного чтения и вложенных запретов. Для непроверяемых последствий без известного нарушения вернуть `warnOnce` даже в чате с закрытыми путями. Отдельно проверить, что подтверждение доступа к контейнеру не даёт разрешения на restart.
  - [x] **T05.6** Проверить `pnpm test:unit tests/unit/policy.test.ts`. Ожидать PASS — все варианты матрицы совпали, новый экземпляр реестра видит только отдельно одобренный неизменённый шаблон.
  - [x] **T05.7** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T05 evaluate effective actions and persist explicit read grants"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T06

- [x] **Task 06. Однократное решение по фактической редакции**

  **Зависимости**  [T04](01-core.md#t04), [T05](01-core.md#t05) · **Спецификация**  [operations/approval.md](../../specs/operations/approval.md), [tests/scenarios/sessions.md](../../specs/tests/scenarios/sessions.md)

  **Файлы**
  - Создать `src/contracts/approval.ts`, `src/application/approval.ts`, `tests/fixtures/gate.ts`
  - Тесты `tests/unit/approval.test.ts`

  **Интерфейсы**
  - Вход — `evaluate(plan: Plan, facts: Facts): Verdict`, `Session.current`, проверенные решения доверенного окна. `Decision` допускает edit, allow, deny и develop.
  - Выход — `propose(plan: Plan): Promise<Resolution>`, `decide(promptId: string, decision: Decision): void`, `consume(ticket: Ticket, plan: Plan): boolean`. `Resolution` содержит отказ, безопасный переход к разработке или новую редакцию и одноразовый Ticket. Ticket не покидает ядро.

  - [x] **T06.1** Добавить тест `edit revoke race and duplicate approval`. Предложить hostname, заменить на whoami. Доставить согласие на старый и дважды на новый вариант. Отдельно удержать открытую форму и уже выданный Ticket перед допуском. Перейти A → B → A, снять и вернуть права к цели до снятия барьера. Попытаться использовать старую кнопку и Ticket, затем получить новое согласие.

    ```ts
    expect(actualTexts).toEqual(["whoami"])
    expect([oldUsed, revokedUsed, forgedUsed]).toEqual([false, false, false])
    expect([stalePromptStarts, staleTicketStarts, freshStarts]).toEqual([0, 0, 1])
    expect([warningCount, scriptStarts, pendingCount]).toEqual([2, 1, 0])
    ```

  - [x] **T06.2** Запустить `pnpm test:unit tests/unit/approval.test.ts`. Ожидать FAIL — поздняя кнопка или повтор разрешает вторую отправку.
  - [x] **T06.3** В `approval.ts` регистрировать ожидание до показа формы, поддержать синхронный ответ, ограничение срока и количества. Отмена, закрытие, недоставка, отзыв, тайм-аут и develop снимают ожидание и таймер. `approved: true` от плагина не является решением.
  - [x] **T06.4** Привязать `decide` к документу, сессии, чату, вызову, конкретной версии утилиты и редакции, всем целям, аргументам, эффекту и режиму выдачи. После edit повторно разбирать сырой ввод и показать проверенную новую редакцию под новым ID. Смена сервера или маршрута инвалидирует прежнее решение.
  - [x] **T06.5** Реализовать `consume(ticket: Ticket, plan: Plan): boolean` без ожиданий на границе старта. Две конкурирующие попытки получают одно true. Дважды предложить один непроверяемый скрипт в чате с закрытыми ресурсами. Один раз принять и один раз отклонить. Проверить точный текст предупреждения из спецификации, отсутствие формы при известном запрете и отсутствие эффекта при develop.
  - [x] **T06.6** Проверить `pnpm test:unit tests/unit/approval.test.ts`. Ожидать PASS — возможен один запуск итоговой редакции, отзыв до старта даёт ноль, реестр ожиданий пуст.
  - [x] **T06.7** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T06 bind one shot decisions to the reviewed operation"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T07

- [x] **Task 07. Порядок отправки, защищённый журнал и восстановление**

  **Зависимости**  [T04](01-core.md#t04), [T05](01-core.md#t05) · **Спецификация**  [application/console.md](../../specs/application/console.md), [operations/results.md](../../specs/operations/results.md), [tests/scenarios/sessions.md](../../specs/tests/scenarios/sessions.md)

  **Файлы**
  - Создать `src/contracts/audit.ts`, `src/application/audit.ts`, `src/host/audit/jsonl.ts`
  - Тесты `tests/unit/audit.test.ts`

  **Интерфейсы**
  - Вход — `Plan`, правила `classify`, контролируемые часы и приватный том сессии. Только исполнитель имеет запись.
  - Выход — `prepare(plan: Plan): Promise<Intent>`, `sent(intent: Intent): number`, `finish(intent: Intent, outcome: Outcome): Promise<void>`, `entries(filter: AuditFilter): Promise<AuditEntry[]>`, `unresolved(): Promise<Intent[]>` и `lookup(key: EffectKey): Promise<Intent | FinalRecord | null>` по всем запускам этого профиля, включая завершённые. `Outcome` различает успех, подтверждённую ошибку, неполный и неизвестный исход.

  - [x] **T07.1** Добавить тест `dispatch order survives reversed completion`. Отправить SSH из A, SFTP из B и закрытый SQL из A при одном времени, завершить в обратном порядке. Проверить повторное чтение с тома, сбой до отправки, разрыв после неё и отдельную отмену до запуска. В независимом случае получить подтверждённый ответ, вызвать сбой диска в finish и снова открыть журнал.

    ```ts
    expect(restored.map(x => [x.seq,x.type])).toEqual([[1,"SSH"],[2,"SFTP"],[3,"SQL"]])
    expect(restored[0]).toMatchObject({stdout:"output",stderr:"problem",code:7})
    expect([beforeDiskFailureStarts, cancelledEntries, recoveredState]).toEqual([0, 0, "unknown"])
    expect([postSendStarts, journalError, inMemoryStatus, unresolvedAfterReopen.length]).toEqual([1,"AUDIT_IO","ok",1])
    expect(leakSites({rawFiles,restored,errors},["PRIVATE_ROW","PASSWORD","PRIVATE_KEY","DSN_MARK"])).toEqual([])
    ```

  - [x] **T07.2** Запустить `pnpm test:unit tests/unit/audit.test.ts`. Ожидать FAIL — порядок следует времени завершения или закрытые строки попадают на диск.
  - [x] **T07.3** В `audit.ts` описать версионированную запись с session, seq от 1, at в ISO, completedAt, chatId, chat, target, type, text, разрешённым вводом, выходами, ошибкой, признаком усечения и исходом. SSH хранит код при наличии. SFTP хранит действие и пути, SQL — СУБД, базу и окончательный текст. Не генерировать команду shell для SFTP/SQL.
  - [x] **T07.4** Реализовать одну очередь допуска на сессию. До эффекта надёжно сохранить очищенное намерение, устойчивый ключ исполнителя, защищённый отпечаток параметров и идентификатор конфликтующего ресурса. Внутренние ключи не экспортировать. Для асинхронного транспорта выделение номера фиксирует передачу адаптеру и ещё не доказывает запуск на сервере. При передаче исполнителю синхронно выделить seq в порядке начала, без ожидания завершения других операций. Связать итог по ID с исходной записью. Внутренний итог `notSent` при доказанном отказе до рабочей отправки завершает намерение без строки исполненной операции. Его зарезервированный номер не переиспользовать. Отмены до отправки и предложения не входят в список исполненного. При потере подтверждения сохранять неизвестность отдельно от отказа.
  - [x] **T07.5** В `jsonl.ts` писать в `logs/<session>/<chatId>/<serverId>.jsonl` по проверенным машинным ID. Испытать смену названия, незавершённый хвост и восстановление. Подготовленное намерение без доказательства отправки требует сверки, не выдавать его за выполненную команду. При ошибке диска до старта применять консервативную остановку, после старта сохранить полученный исход в памяти, показать ошибку журнала и при следующем открытии потребовать сверку незавершённого намерения без повтора.
  - [x] **T07.6** Формировать безопасные поля до сериализации по разрешённому набору. При невозможности отделить секрет скрыть соответствующее поле целиком. Проверить заголовки, аргументы, stdin, исключения и оба потока. Для private/save сохранять безопасный счётчик и режим. Отправка выборки не дописывает значения. Установить тестовый предел, проверить ровно предел и байт сверх него.
  - [x] **T07.7** Проверить `pnpm test:unit tests/unit/audit.test.ts`. Ожидать PASS — на диске нет маркеров, перечитывание восстанавливает один итог на действие, неполный исход виден, ошибка записи не разрешает новый старт.
  - [x] **T07.8** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T07 journal actual dispatch order and safe outcomes"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T08

- [x] **Task 08. Единая граница исполнения и защита от повторов**

  **Зависимости**  [T06](01-core.md#t06), [T07](01-core.md#t07) · **Спецификация**  [application/README.md](../../specs/application/README.md), [operations/approval.md](../../specs/operations/approval.md), [tests/scenarios/ssh.md](../../specs/tests/scenarios/ssh.md)

  **Файлы**
  - Создать `src/application/execute.ts`, `src/application/ports.ts`, `tests/fixtures/executor.ts`
  - Изменить `src/main/bootstrap.ts`
  - Тесты `tests/unit/execute.test.ts`

  **Интерфейсы**
  - Вход — `evaluate`, `propose`, `consume`, `prepare`, `sent`, `finish` и `Session.current`. `Executor.start(plan: Plan): Promise<Outcome>` начинает фактическую отправку без скрытого ожидания либо синхронно отказывает до неё. Для асинхронного установления связи приём адаптером остаётся попыткой, подтверждённый `notSent` исключает исполненную запись, при сомнении возвращается unknown.
  - Выход — `execute(s: Scope, request: ActionRequest): Promise<ActionReply>`. Внутренний ActionRequest содержит ключ вызова, ID действия, редакцию утилиты и вход. ActionReply разделяет статус, сведения о фактическом действии и разрешённую выдачу.

  - [x] **T08.1** Добавить тест `one effect per logical call`. Удержать на барьере асинхронный lookup на промахе в памяти. Подать дубль, конфликт аргументов, отзыв до старта. Во втором прогоне оборвать ответ после подтверждённой исполнителем отправки и до finish пересоздать сессию с другим sessionId. При восстановлении подать исходный ключ, подмену параметров и другую запись по той же цели от авторизованного владельца. Повторить при потере только ответа RPC после устойчивого finish и ещё одной смене sessionId.

    ```ts
    expect([lookupsForTwins, admissionsForTwins]).toEqual([1,1])
    expect([startsForTwins, startsAfterRevoke, startsAfterRestart]).toEqual([1,0,0])
    expect([collision.code, lost.status, replay.status]).toEqual(["ID_REUSED","unknown","unknown"])
    expect([changedAfterRestart.code, conflictingStartsBeforeReconcile]).toEqual(["ID_REUSED",0])
    expect([finishedReplay.status, finishedCollision.code, finishedRepeatStarts]).toEqual(["ok","ID_REUSED",0])
    expect([startsAfterSyncReject, confirmedEntriesAfterReject, returnedToB]).toEqual([0,0,0])
    ```

  - [x] **T08.2** Запустить `pnpm test:unit tests/unit/execute.test.ts`. Ожидать FAIL — два исполнителя принимают одно намерение или обрыв запускает повтор.
  - [x] **T08.3** В `execute.ts` до первого await создать в памяти одно общее ожидание по ключу с проверкой отпечатка. Ключ исполнения связывает профиль, исходную сессию и чат, инициирующий диалог, ход, вызов и ID вложенного действия. Прежний ключ не пересчитывать от новой сессии. Только владелец ожидания вызывает `lookup` до создания нового устойчивого намерения и сверяет прежнюю запись, включая завершённые намерения. Для совпадения вернуть допустимый статус без закрытых данных, для иного отпечатка — ID_REUSED. Неизвестный ключ прежней области отклонять без запуска. До приёма новых действий через `unresolved()` восстановить запреты на пересекающиеся мутации. При невозможности установить область утраты закрыть мутации до сверки. Не восстанавливать чужие права и данные по ключу. Дубликаты с одинаковыми исходными параметрами разделяют ожидание и единственное согласование. Подмена параметров отклоняется. Смена поколения транспорта не даёт новый эффект.
  - [x] **T08.4** Получить факты от порта `prepareAction(s: Scope, request: ActionRequest): Promise<{plan: Plan, facts: Facts}>` без рабочей команды. Применить политику, уточнение, отдельный доступ к контейнеру и разовое согласование при необходимости. Правку вернуть в тот же путь подготовки. Доступ к БД и другим транспортам допускается только через ядро.
  - [x] **T08.5** Сериализовать конфликтующие записи по реальному получателю. После ожидания очереди и записи намерения повторно сверить права, цель, привязку, отмену и версию. В одной синхронной секции погасить Ticket, запустить `Executor.start` и отметить `sent` при фактической передаче. До допуска полностью завершить асинхронную подготовку. Если старт не состоялся, не выводить выполненную операцию.
  - [x] **T08.6** После старта завершать журнал даже при потере получателя. Перепроверить выдачу каждому получателю. При неизвестном результате удерживать конфликтующие записи до отдельной разрешённой сверки. На повторном открытии журнала не принимать старый ключ за новое намерение. При исчерпании бюджета отказывать новым запросам, не вытесняя активные.
  - [x] **T08.7** Проверить `pnpm test:unit tests/unit/execute.test.ts`. Ожидать PASS — одна попытка и одна запись, двойное решение и повтор RPC безопасны, старый ответ не доставлен в B.
  - [x] **T08.8** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T08 serialize admission and reconcile uncertain effects"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T09

- [ ] **Task 09. Декларативный каталог и штатный вход утилиты**

  **Зависимости**  [T08](01-core.md#t08) · **Спецификация**  [plugins/README.md](../../specs/plugins/README.md), [plugins/development.md](../../specs/plugins/development.md), [operations/approval.md](../../specs/operations/approval.md)

  **Файлы**
  - Создать `src/contracts/plugin.ts`, `src/application/plugins/catalog.ts`, `src/application/plugins/invoke.ts`, `src/host/plugins/read.ts`, `plugins/hostname/plugin.json`, `plugins/hostname/tests/hostname.test.ts`
  - Изменить `src/main/bootstrap.ts`, `vitest.config.ts`
  - Тесты `tests/unit/catalog.test.ts`

  **Интерфейсы**
  - Вход — `execute(s: Scope, request: ActionRequest): Promise<ActionReply>`. На этом шаге доступна декларативная операция SSH, исполнитель в unit-тесте наблюдаемый.
  - Выход — `search(s: Scope, query: string): ToolSummary[]`, `describe(s: Scope, id: string): ToolSpec`, `invokeTool(s: Scope, call: ToolCall): Promise<ActionReply>`. ToolCall несёт ключ вызова, toolId, revision и проверяемые args. Реальная версия и права выбираются ядром.

  - [x] **T09.1** Добавить тест `catalog is not authority`. Загрузить hostname, дублированный ID, несовместимый SDK и ошибочную схему. Вызвать штатную точку с лишним полем, подменой версии, целями A/B и новым шаблоном.

    ```ts
    expect([duplicate, incompatible, extra, stale]).toEqual(["CONFLICT","UNSUPPORTED","INVALID","STALE"])
    expect([invalidSchemaListed, invalidSchemaReply.code, invalidSchemaStarts]).toEqual([false,"UNAVAILABLE",0])
    expect([beforeConsent, afterConsent, outsideChat]).toEqual([0,1,0])
    expect(executed).toEqual([["test-prod","hostname"]])
    ```

  - [x] **T09.2** Запустить `pnpm test:unit tests/unit/catalog.test.ts`. Ожидать FAIL — манифест исполняется в обход общей политики либо старая версия проходит.
  - [x] **T09.3** Определить `parseManifest(raw: unknown): ToolSpec`. Проверить ID, название, назначение, версию, совместимость SDK, типы, обязательность, пределы, варианты шаблонов, требуемые возможности, формы результата, типы потоков и опциональный вход TypeScript. До T26 исполняемый кандидат недоступен. Входные данные не могут задавать путь к транспорту.
  - [x] **T09.4** В `read.ts` читать только разрешённый комплект из корневого `plugins/`, без следования за пределы и без исполнения скриптов. В `catalog.ts` опубликовать валидный набор, сообщить оператору причину конфликта. В `invoke.ts` сверить актуальность revision и аргументы перед преобразованием в ActionRequest. Поиск и описание не запускают утилиту.
  - [x] **T09.5** Добавить `plugins/hostname/plugin.json` с фиксированной командой hostname и параметром логической цели. Зарегистрировать в композиции. Проверить отдельно разовое выполнение, выдачу постоянного допуска шаблону и его сохранение после изменения описания. Манифесты и тесты остаются в Git. Включить этот проверенный проектный тест в Vitest, сторонние тесты из изменяемого каталога не импортировать в доверенный процесс.
  - [x] **T09.6** Проверить `pnpm test:unit tests/unit/catalog.test.ts && pnpm test:unit plugins/hostname/tests/hostname.test.ts`. Ожидать PASS — разрешённая операция достигает одного исполнителя, неправильный вход и отсутствие прав дают ноль, неподдерживаемый SDK объяснён.
  - [ ] **T09.7** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T09 validate manifests and route tools through the application"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).
