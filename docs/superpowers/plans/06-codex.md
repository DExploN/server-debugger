# 6. Codex и два режима работы

[↑ План реализации](2026-12-23-server-debugger.md) · [Оглавление](README.md) · [Codex](../../specs/application/codex.md) · [Диалоги](../../specs/application/chats.md) · [Технические контракты](../../../.agents/skills/write-code/reference/agent/codex.md)

Адаптер stdio, проверка полномочий, история и отдельная разработка. Обязательны [границы и порядок работы](2026-12-23-server-debugger.md#rules).

## Карта файлов

- `src/host/codex/` содержит проверяемый протокол выбранного бинарника, его конфигурацию, процесс и перевод RPC в типы приложения.
- `src/application/agent/` владеет ходами, вызовами и привязкой к чату. `src/contracts/agent.ts` отдаёт окну только разрешённые намерения и события.
- `tests/fixtures/codex/` — синтетические кадры, управляемая сторона stdio и локальная имитация провайдера внутри изолированной среды.

## Что проверить на ревью

Проверить совпадающие ID двух направлений, запрос раньше события, отзыв последнего получателя, смену привязки при обрыве и непреднамеренную передачу контекста разработки. Не обращаться к установленному на компьютере CLI, личной подписке, браузерной авторизации или сети провайдера.

### T29

- [x] **Task 29. Контракт выбранной версии Codex и двусторонний stdio**

  **Зависимости**  [T01](01-core.md#t01) · **Спецификация**  [application/codex.md](../../specs/application/codex.md)

  **Файлы**
  - Создать `scripts/codex-contract.mjs`, `src/host/codex/protocol.ts`, `src/host/codex/transport.ts`, `tests/fixtures/codex/peer.ts`, `tests/fixtures/codex/frames.jsonl`
  - Изменить `package.json`, `tsconfig.host.json`
  - Тесты `tests/contracts/codex-stdio.test.ts`, `tests/contracts/codex-schema.test.ts`

  **Интерфейсы**
  - Вход — Подготовленный изолированный бинарник выбранного выпуска. Исходная точка проверки — CLI 0.179.0 из спецификации. Только экспериментальные типы этого выпуска.
  - Выход — `pnpm check:codex` сверяет схемы, `createTransport(io: Stdio, limits: FrameLimits): Transport` с `request(frame: ClientRequest): Promise<RpcReply>` и `respond(id: RpcId, reply: RpcReply): void`. Входящие запросы и уведомления передаёт `onFrame(cb: (epoch: string, frame: IncomingFrame) => void): () => void`, поколение захватывается в момент подключения. RpcId различает строку и безопасное целое.

  - [x] **T29.1** Добавить тест `duplex ids and split UTF8`. Подать ответ initialize с ID 0, встречный запрос во время исходящего с тем же ID и ещё один со строковым ID. Разрезать emoji, передать два кадра одной порцией и незаконченный хвост при закрытии. В отдельном случае закрыть соединение, повторить ID в новом и доставить прежние ответ и тайм-аут перед собственным ответом нового.

    ```ts
    expect(handshake).toEqual(["initialize","initialized"])
    expect([initializedBeforeReply,readyOnError]).toEqual([false,false])
    expect([completedByOldReply,completedByOldTimeout,completedByNewReply]).toEqual([0,0,1])
    expect([outboundResolved, inboundIds, decoded]).toEqual([1,[0,"0"],"😀"])
    expect([badUtf8.code, incomplete.code, oversize.code, unsafeId.code]).toEqual(["FRAME","FRAME","TOO_LARGE","INVALID_ID"])
    ```

  - [x] **T29.2** Запустить `pnpm test:unit tests/contracts/codex-stdio.test.ts`. Ожидать FAIL — ответ и встречный запрос завершают одно ожидание или теряется хвост строки.
  - [x] **T29.3** В `codex-contract.mjs` проверять точную версию и в закрытой области сборки запускать `codex app-server generate-ts --experimental --out <каталог-прогона>`. Компилировать используемые поля initialize, config/read, account/read, thread/start, thread/resume, turn и item/tool/call со сгенерированными типами. Зафиксировать отсутствие замены dynamicTools у resume в наблюдаемой схеме. Несоответствие требует повторной проверки. Не хранить личные параметры или весь генератор в Git.
  - [x] **T29.4** В `transport.ts` разделять байты по LF, строго декодировать UTF-8, принимать только проверенные формы конвертов без LSP-заголовков. Ограничить кадр, незавершённый хвост и обе очереди. Обрабатывать обратное давление. Отдельно читать и очищать stderr. Недопустимые числовые ID отклонять до потери точности.
  - [x] **T29.5** Развести направления RPC по поколению соединения и ID. Регистрировать ожидание до записи. Ошибка, ответ, тайм-аут и закрытие освобождают собственную запись один раз. На initialize передать `experimentalApi: true`, initialized только после успеха. Проверить неизвестный запрос, уведомление, дублированный ответ и некорректный result при правильном конверте. Не блокировать чтение на форме оператора.
  - [x] **T29.6** Проверить `pnpm test:unit tests/contracts/codex-stdio.test.ts && pnpm check:codex && pnpm test:unit tests/contracts/codex-schema.test.ts`. Ожидать PASS — схемы совпали с конкретным выпуском, кадры и ID разделены, все ожидания завершены, нет сетевого вызова.
  - [x] **T29.7** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T29 pin the app server contract and multiplex stdio safely"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T30

- [x] **Task 30. Проверка профиля, авторизации и ограничения диагностики**

  **Зависимости**  [T02](01-core.md#t02), [T29](06-codex.md#t29) · **Спецификация**  [application/codex.md](../../specs/application/codex.md), [application/README.md](../../specs/application/README.md)

  **Файлы**
  - Создать `src/host/codex/process.ts`, `src/host/codex/isolation.ts`, `tests/fixtures/codex/provider.ts`, `tests/fixtures/codex/restricted.ts`
  - Изменить `src/main/bootstrap.ts`, `scripts/codex-contract.mjs`
  - Тесты `tests/unit/codex-policy.test.ts`, `tests/contracts/codex-isolation.test.ts`

  **Интерфейсы**
  - Вход — `createTransport` и заранее изолированный процесс проекта с ограниченными каналами. Диагностика и разработка имеют разные процессы, профили и cwd.
  - Выход — `openAgent(mode: AgentMode, context: AgentContext): Promise<AgentPort>`, `verifyDiagnostic(port: AgentPort): Promise<VerifiedSession>`. AgentMode различает diagnostic и development. VerifiedSession нельзя получить из UI.

  - [x] **T30.1** Добавить тест `fail before starting unsafe chat`. Проверить неизвестные настройки, обязательный чужой MCP, неверный cwd, неподтверждённую ОС и отсутствие учётной записи. Подложить тестовые секрет, сокет и каталог с hooks. Проверить запрет у процесса и его потомка и доступность разрешённого канала.

    ```ts
    for (const x of [unverified,configFailure,forcedMcp,wrongCwd,missingLogin]) {
      expect([x.threadStarts,x.resumes,x.turns]).toEqual([0,0,0])
    }
    expect([unverified.spawns,mismatch.turns,unsupportedResume.turns]).toEqual([0,0,0])
    expect([missingLogin.code, forbiddenRpc.code]).toEqual(["AUTH_REQUIRED","DENIED"])
    expect([hookStarts, foreignFileReads, socketConnections, directSsh, childEscapes]).toEqual([0,0,0,0,0])
    expect([allowedChannel, generatedProfileUnchangedOutsideScope]).toEqual([true,true])
    ```

  - [x] **T30.2** Запустить `pnpm test:unit tests/unit/codex-policy.test.ts`. Ожидать FAIL — скрытие инструмента в UI принимается за доказательство изоляции.
  - [x] **T30.3** В `process.ts` выбрать подготовленный абсолютный бинарник и аргумент `app-server` без оболочки. Задать минимальные env, рабочую область, приватный CODEX_HOME и отдельный HOME в выделенном томе на независимую сессию. Не наследовать SSH_AUTH_SOCK, домашнюю папку, хуки, MCP, плагины, чувствительные переменные и дескрипторы. До запуска подтвердить файловые и сетевые ограничения процесса и потомков.
  - [x] **T30.4** В `isolation.ts` проверять `account/read` и штатный статус пользовательской подписки без копирования токенов. Для теста подставить ответы авторизован, вход отсутствует и ошибка. Реализовать отказ с понятным состоянием при отсутствии входа. Реальную авторизацию и вызов живой модели не проводить. Отдельно проверять `config/read`, origins и администрируемые ограничения до создания и возобновления потока.
  - [x] **T30.5** Сверять политику полученного диалога до ввода и каждого хода. В диагностике отключать shell, произвольное чтение, внешние инструменты и расширение прав. Без подтверждённого сочетания изоляции ОС и effective config не выполнять рабочий вызов. Не предоставлять UI RPC-прокси, смену cwd или параметры запуска.
  - [x] **T30.6** В `codex-isolation.test.ts` на подготовленном бинарнике и синтетической конфигурации проверить запуск, остановку, ограничения и рукопожатие. В том же изолированном бинарнике с имитатором провайдера сверить фактические cwd, sandbox, политику согласования и состав инструментов созданного потока до ввода. В T30 использовать минимальную проверочную схему инструмента. В T31 повторить с полным набором. Неподдерживаемое возобновление не даёт хода. В каждом запрещённом канале сначала подтвердить наблюдаемость доступа с контрольной стороны в том же стенде. При невозможности проверить реальный процесс записать блокирующее ограничение.
  - [x] **T30.7** Выполнить три обязательных прогона по [командам проверки адаптера](../../specs/application/codex.md#воспроизведение-проверки-в-docker): unit, контракт `codex-isolation` на `qemu-t30` и положительную гостевую пробу QEMU. Ожидать PASS для отказа до запуска при неподдерживаемых пространствах имён на контейнерном стенде и для разрешённого stdio при закрытых внешних каналах в госте.
  - [x] **T30.8** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T30 verify diagnostic process isolation before starting turns"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T31

- [ ] **Task 31. Постоянные инструменты каталога и обработка встречного вызова**

  **Зависимости**  [T08](01-core.md#t08), [T27](05-plugins.md#t27), [T30](06-codex.md#t30) · **Спецификация**  [application/codex.md](../../specs/application/codex.md), [plugins/development.md](../../specs/plugins/development.md), [tests/scenarios/sessions.md](../../specs/tests/scenarios/sessions.md)

  **Файлы**
  - Создать `src/application/agent/tools.ts`, `src/host/codex/dynamic.ts`, `tests/fixtures/codex/tool-call.ts`
  - Изменить `src/main/bootstrap.ts`, `src/host/codex/protocol.ts`, `src/application/execute.ts`, `tests/contracts/codex-isolation.test.ts`
  - Тесты `tests/contracts/dynamic-tools.test.ts`, `tests/unit/tool-races.test.ts`

  **Интерфейсы**
  - Вход — `VerifiedSession`, `search`, `describe`, `invokeTool`, `Transport.respond` и `execute`. Инициатор не определяет область чата.
  - Выход — `diagnosticTools(): readonly DynamicToolSpec[]` и `handleToolCall(binding: Binding, rpc: IncomingCall): Promise<void>`. Binding фиксирует профиль, поколение, Scope, threadId и turnId. IncomingCall разделяет rpcId, callId, tool, namespace и arguments.

  - [ ] **T31.1** Добавить тест `one operation for two waiting RPCs`. Два RPC с одним callId и идентичным входом. Отозвать первый до решения. Отдельно доставить вызов до item/started, снять последнее ожидание и только потом дать событие. Сменить версию плагина между описанием и выполнением.

    ```ts
    expect(toolNames).toEqual(["search_tools","describe_tool","execute_tool"])
    expect([lastWithdrawnAfterConsent.starts,lastWithdrawnAfterConsent.replies]).toEqual([0,0])
    expect([oneLeftAfterConsent.starts,oneLeftAfterConsent.repliedIds]).toEqual([1,[rpc2]])
    expect([starts, repliedIds, extraTurns]).toEqual([1,[rpc2],0])
    expect([withdrawn.starts,withdrawn.replies,stale.starts,foreignThread.starts,wrongTurn.starts]).toEqual([0,0,0,0,0])
    expect([fresh.revision,oldRevision.code,postStart.auditCount]).toEqual(["v2","STALE",1])
    ```

  - [ ] **T31.2** Запустить `pnpm test:unit tests/unit/tool-races.test.ts`. Ожидать FAIL — дубликат запускает две операции или ответ следует за фокусом окна.
  - [ ] **T31.3** При `thread/start` отправить только предложенные search_tools, describe_tool и execute_tool, проверенные по версии схемы вместе с `isolatedDynamicTools`. Поиск возвращает релевантные описания, describe — схему и revision. Исключить коллизии имён. Не заменять список в `thread/resume`. Проверить тот же открытый чат после обновления плагина без повторного thread/start.
  - [ ] **T31.4** Зарегистрировать входящий `item/tool/call` до первого ожидания. Проверить connection, namespace, имя, схему, threadId, turnId, callId и соответствующий элемент dynamicToolCall. Уведомления ничего не исполняют. Разрешить ранний запрос только с ограниченным ожиданием элемента. Повтор одного rpcId не создавать заново. Два разных RPC с общим ключом разделяют работу T08.
  - [ ] **T31.5** Для `serverRequest/resolved` отозвать только своё ожидание без ответа. Снятие последнего запроса до отправки отменяет согласование и уже выданный допуск. Остановить T08 на барьере журнала после согласия. Снять последний RPC и отпустить барьер. Повторить с сохранением второго RPC. Непосредственно перед стартом проверить наличие действующего получателя. Просроченному локально открытому RPC вернуть один отказ. Если действие уже ушло, сохранить его исход отдельно от ответа. На ошибку или отказ вернуть `success: false`. На успех вернуть допустимые contentItems по исходному ID, без нового turn/start.
  - [ ] **T31.6** В отдельном тесте вернуть результат после редактирования с одновременным переключением чатов, затем отозвать последний RPC после старта. Проверить отсутствие запоздалого ответа, одну запись и фактическую версию в журнале. При вызове устаревшего описания требовать заново получить схему.
  - [ ] **T31.7** Проверить `pnpm test:unit tests/unit/tool-races.test.ts && pnpm test:unit tests/contracts/dynamic-tools.test.ts && pnpm test:unit tests/contracts/codex-isolation.test.ts`. Ожидать PASS — ни одна отмена не запускает лишнюю операцию, действующий получатель получает один ответ, новый поиск видит v2 без перезапуска.
  - [ ] **T31.8** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T31 route versioned tool calls to the originating turn"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T32

- [ ] **Task 32. Жизненный цикл хода, восстановление и история чатов**

  **Зависимости**  [T03](01-core.md#t03), [T31](06-codex.md#t31) · **Спецификация**  [application/chats.md](../../specs/application/chats.md), [application/codex.md](../../specs/application/codex.md), [application/console.md](../../specs/application/console.md)

  **Файлы**
  - Создать `src/contracts/agent.ts`, `src/application/agent/session.ts`, `src/host/codex/history.ts`
  - Изменить `src/main/bootstrap.ts`, `src/main/ipc.ts`, `src/preload/index.ts`, `src/renderer/platform/ide.ts`
  - Тесты `tests/unit/turns.test.ts`, `tests/contracts/history.test.ts`

  **Интерфейсы**
  - Вход — `AgentPort`, `Binding`, `Transport.onFrame` и `handleToolCall`. Список известных чатов связан с конкретным профилем и режимом.
  - Выход — `sendMessage(chatId: ChatId, text: string): Promise<TurnId>`, `interrupt(chatId: ChatId, turnId: TurnId): Promise<void>`, `resume(chatId: ChatId): Promise<SessionView>`, `listChats(): Promise<ChatSummary[]>`. UI перечитывает снимок через T02.

  - [ ] **T32.1** Добавить тест `events preceding turn start and reconnect`. Подать turn/started и две дельты раньше ответа, полное item/completed дважды, затем failed. Оборвать соединение при активном ходе и дать старое событие после нового снимка. В другом случае задержать resume разрешённого потока. В новое соединение подать дельту, уже учтённую в снимке, а после него — запоздалый item/started завершённого элемента. Для фрагмента с неясным перекрытием проверить явный пропуск до сверки.

    ```ts
    expect([finalText,finalStatus,duplicates]).toEqual(["ответ","failed",0])
    expect([extraTurnStarts, oldEpochUpdates, restoredPrivateResults]).toEqual([0,0,0])
    expect([temporary.resumes, foreignThreads, developmentThreads]).toEqual([0,0,0])
    expect([saved.text, saved.status, saved.newTurns, ambiguous.partial]).toEqual(["ответ","completed",0,true])
    expect([saved.resumes, repeatedCursor.partial, interruptSentTo]).toEqual([1,true,[threadId,turnId]])
    ```

  - [ ] **T32.2** Запустить `pnpm test:unit tests/unit/turns.test.ts`. Ожидать FAIL — финальное сообщение задвоено, чужой поток возобновляется или старое событие попадает в другой чат.
  - [ ] **T32.3** Связать процесс, профиль, чат, threadId, turnId и itemId. Подписаться до запроса. Буферизовать ранние события ограниченно, финальный текст замещает дельты. Различать completed, failed и interrupted. Передавать turn/interrupt с обоими ID. Подтверждение запроса остановки не означает отмену уже отправленной команды.
  - [ ] **T32.4** В `history.ts` брать только проверяемые метаданные и историю Codex, исключить разработку и чужие потоки. Не вводить постоянную копию переписки. Ограничить страницы, прервать повтор курсора с явным признаком неполноты. У временного потока после потери процесса показывать недоступность продолжения. Не восстанавливать старые права, ссылки и согласия.
  - [ ] **T32.5** При разрыве снять старые привязки и ожидания, сохранить состояние операций T08. Перед `thread/resume` заново подтвердить профиль, ограничения и совместимость каталога. При отсутствии доказательств запретить продолжение. Сверить снимок и ограниченный буфер без повторной отправки turn/start. Не дописывать дельты к завершённому элементу. Применять хвост только при доказанном отсутствии перекрытия, иначе перечитать снимок или дождаться финального текста с признаком неполноты. Проверить отказ неподдерживаемого resume и независимость журнала от сокращения истории.
  - [ ] **T32.6** Проверить `pnpm test:unit tests/unit/turns.test.ts && pnpm test:unit tests/contracts/history.test.ts`. Ожидать PASS — новый снимок не откатывается, пропуск явно показан, ответы привязаны к исходному чату, никакого неявного нового хода.
  - [ ] **T32.7** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T32 reconcile codex turns without replaying chat effects"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T33

- [ ] **Task 33. Отдельный диалог разработки плагина с Codex**

  **Зависимости**  [T28](05-plugins.md#t28), [T32](06-codex.md#t32) · **Спецификация**  [application/codex.md](../../specs/application/codex.md), [plugins/development.md](../../specs/plugins/development.md)

  **Файлы**
  - Создать `src/application/agent/development.ts`, `src/contracts/development.ts`
  - Изменить `src/main/bootstrap.ts`, `src/main/ipc.ts`, `src/preload/index.ts`, `src/renderer/platform/ide.ts`, `src/host/codex/process.ts`
  - Тесты `tests/contracts/development.test.ts`, `tests/contracts/development-flow.test.ts`

  **Интерфейсы**
  - Вход — `openDraft`, `saveDraft`, `openAgent('development', context)`, SDK и тестовые файлы выбранного плагина. У режима разработки отдельный профиль и список допустимых файлов.
  - Выход — `startDevelopment(draftId: string): Promise<DevThread>`, `requestChange(draftId: string, text: string): Promise<void>`, `publishDraft(draftId: string, base: string | null): Promise<RefreshResult>`. DevThread связывает draftId и свой threadId.

  - [ ] **T33.1** Добавить тест `handoff only approved context`. Подготовить две утилиты и диагностический чат с приватной таблицей и несохранённым вводом. Перейти из отредактированного SSH и SQL, запросить правку, вернуться и заново открыть черновик.

    ```ts
    expect(sshInput.source === "whoami" && sqlInput.source === "SELECT 42").toBe(true)
    expect(leakSites({sshInput,sqlInput,devFiles,devEvents,errors},sensitiveMarkers)).toEqual([])
    expect([sameDraftThread, originalCalls, crossDraftWrites, inheritedTools]).toEqual([true,0,0,0])
    expect([catalogBeforeSave, catalogAfterSave, startsBeforeNewRequest]).toEqual(["v1","v2",0])
    expect([afterNewConsent.starts,afterNewConsent.revision]).toEqual([1,"v2"])
    ```

  - [ ] **T33.2** Запустить `pnpm test:unit tests/contracts/development.test.ts`. Ожидать FAIL — передаётся история, команда запускается при переходе или теряется привязка утилиты.
  - [ ] **T33.3** В `development.ts` создать диалог на черновик. Передавать только задачу, выбранную безопасную редакцию, рабочую копию утилиты, документацию SDK и тесты. Разрешить правку кода этой копии. Не выдавать служебные данные, подключение и инструменты диагностики. В проектном окружении проверить отказ на пути соседней утилиты и личных профилей.
  - [ ] **T33.4** Сымитировать на локальном провайдере предложение «Добавь фильтр по коду 502 за 5 минут и верни JSON». Дождаться изменения исходника, манифеста и проверочного примера в копии. Отклонить неверную сборку без потери v1. `publishDraft` направить в T28, сборкой и активацией управляет ядро.
  - [ ] **T33.5** В `development.test.ts` проверить контракт изоляции. В `development-flow.test.ts` на свежей сборке приложения с синтетическим собеседником открыть каталог до и после сохранения. Проверить отсутствие автоматического запуска и то, что только новый запрос из исходного диагностического чата находит v2 и проходит T05–T08. Проверить сохранение его ввода и независимость разработки второй утилиты.
  - [ ] **T33.6** Проверить `pnpm test:unit tests/contracts/development.test.ts && pnpm build && pnpm test:unit tests/contracts/development-flow.test.ts`. Ожидать PASS — два режима и два черновика не смешаны, изменённая утилита доступна текущему чату, новая операция отдельно проверена.
  - [ ] **T33.7** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T33 link plugin development threads without transferring permissions"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).
