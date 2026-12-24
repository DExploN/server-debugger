# 7. Рабочее окно по макету

[↑ План реализации](2026-12-23-server-debugger.md) · [Оглавление](README.md) · [Рабочее окно](../../specs/application/chats.md) · [Эталон HTML/CSS](../../../mockups/chat.html) · [Данные и консоль](../../../mockups/audit.js)

Чаты, согласование, сравнение, данные, консоль, каталог и студия. Обязательны [границы и порядок работы](2026-12-23-server-debugger.md#rules).

## Карта файлов

- `src/renderer/workbench/` отвечает за оболочку, переходы и фокус. В `src/renderer/ui/` живут только общие части диалогов, таблиц и значков. `src/renderer/features/` содержит экраны каждого сценария.
- `src/renderer/platform/ide.ts` — единственный клиент моста. Новый метод идёт через проверяемые `contracts`, именованный preload и `src/main/ipc.ts` к соответствующему сервису. Из renderer не вызывают классы ядра.
- `tests/ui/` проверяет взаимодействие с контролируемым мостом. `tests/e2e/` проверяет настоящую геометрию и фокус в собранном окне. Исходники макета остаются эталоном, его обработчики не поставляются в приложении.

## Что проверить на ревью

Проверить потерю фокуса в модальном слое, переключение чата во время ожидания, длинный текст, одинаковые заголовки и строки таблицы, HTML-подобный вывод сервера. Служебные действия показывать в контексте диалога. Тексты на русском. У каждой иконки-кнопки есть доступное имя.

## Как читать макет

| Экран | Опорные места | Что сохранить |
| --- | --- | --- |
| Диагностика | `#sidebar`, `#diagnostics`, `render`, `switchTo`, `#draft` | Список слева, диалог по центру, отдельная прокрутка, компактный ввод снизу |
| Решение | `card`, `review`, `ssh`, `show` | Карточка в контексте ответа, статус словами, точное действие и редактируемый текст |
| Конфигурация | `compare`, `diff`, `copy` | Источник → назначение, читаемые различия, отдельное решение о замене |
| Результаты | `picker`, `grid`, `preview`, `share` | Отбор, скрытые отмеченные строки, предпросмотр, явная отправка |
| Журнал | `openAudit`, `readLog` | Отдельное окно, область, поиск, шаги архива, загрузка и выгрузка |
| Каталог | `plugins`, `editTool`, `#studio`, `#spec` | Разговор и карточка черновика рядом, явный возврат к диагностике |

**Дополнения к макету.** Выбор серверов, решение о контейнере, управление допуском чтения, ручной ввод реквизитов, состояния неподтверждённого исхода и недоступной изоляции нужны для работы ядра. Использовать те же кнопки, карточки и диалоги. В рабочей сборке не показывать «Локальное демо», готовое расследование, вымышленные серверы и имитацию ответов.

### T34

- [x] **Task 34. Оболочка, оформление и доступные диалоги**

  **Зависимости**  [T02](01-core.md#t02) · **Спецификация**  [application/README.md](../../specs/application/README.md), [application/chats.md](../../specs/application/chats.md)

  **Файлы**
  - Создать `src/renderer/workbench/Shell.tsx`, `src/renderer/ui/Icon.tsx`, `src/renderer/ui/Dialog.tsx`, `src/renderer/ui/theme.css`, `tests/fixtures/ui.ts`
  - Изменить `src/renderer/bootstrap.tsx`, `package.json`, `pnpm-lock.yaml`, `vitest.config.ts`
  - Тесты `tests/ui/shell.test.tsx`, `tests/e2e/layout.spec.ts`

  **Интерфейсы**
  - Вход — `window.ide.snapshot` и `onChange` T02. Геометрию считать по CSS-пикселям содержимого, отдельно от рамки окна ОС.
  - Выход — `Shell({session}: ShellProps): ReactElement`, `Dialog({title,wide,onClose,children}: DialogProps): ReactElement` и `Icon({name}: IconProps): ReactElement`. Компоненты принимают данные и callbacks, без вызовов транспорта.

  - [x] **T34.1** Добавить тест `keyboard shell and modal focus`. В DOM проверить доступные имена и восстановление фокуса. В окне с шириной содержимого 1440 проверить реальные размеры. Повторить на границах 1101/1100, 801/800 и по высоте 761/760.

    ```ts
    expect(buttonNames).toEqual(expect.arrayContaining(["Новый чат","Поиск","Плагины","Консоль","Список чатов"]))
    expect([sidebar1440, messages1440, headerTall, headerShort]).toEqual([274,760,64,55])
    expect(thread1440).toBe(1440-sidebar1440)
    expect([sidebarAt801, sidebarAt800, focusReturned, backgroundKeyActions]).toEqual([true,false,true,0])
    expect([horizontalOverflow, externalRequests]).toEqual([0,0])
    ```

  - [x] **T34.2** Запустить `pnpm test:ui tests/ui/shell.test.tsx`. Ожидать FAIL — нет доступной навигации и возврата фокуса в исходную кнопку.
  - [x] **T34.3** В `theme.css` перенести светлую палитру `#242528`, `#75787f`, `#e6e6e4`, `#f7f7f6`, `#285ce6`. Основа 14px/1.5, сообщения 15px/1.6, моноширинный текст 13px. Боковая панель `#f7f7f5`, активная строка `#e6edff`, фокус 2px с отступом 2px. Иконки взять из локальных SVG макета, декоративным задать aria-hidden. Сохранить читаемость текста, контраст проверить в реальном окне.
  - [x] **T34.4** В `Shell.tsx` собрать боковую колонку `clamp(232px,19.5vw,274px)`, заголовок от 64px, содержимое `min(760px,calc(100% - 76px))`, прокручиваемую ленту и нижний ввод. Для ширины ≤1100 оставить по 24px, ≤800 по 14px и скрываемую панель поверх окна. При высоте ≤760 перейти к заголовку 55px и компактным отступам. Проверить отсутствие обрезания длинного заголовка кнопками и горизонтального скролла страницы.
  - [x] **T34.5** В `Dialog.tsx` использовать модальный dialog с заголовком, доступным закрытием и возвратом фокуса. Ширина `min(688px,95vw)` или `min(860px,95vw)`, высота до 94dvh, радиус 19px. Верхний слой блокирует горячие клавиши нижнего. Escape снимает только верхний слой. Проверить Tab, Shift+Tab и исчезновение исходной кнопки.
  - [x] **T34.6** Настроить DOM-тесты React и в `layout.spec.ts` проверять геометрию в настоящем окне с фиксированными размерами области содержимого. Не измерять размеры в эмуляции DOM. Открыть «Поиск» уже на этом шаге для пустого списка из SessionView. В реальном dialog проверить Tab, Shift+Tab, Escape и возврат фокуса в кнопку. Для геометрии измерять #messages отдельно от полного #thread. Прочие ещё не подключённые действия оставить выключенными. Не загружать стили, шрифты или сценарии из сети.
  - [x] **T34.7** Проверить `pnpm test:ui tests/ui/shell.test.tsx && pnpm build && pnpm test:e2e tests/e2e/layout.spec.ts`. Ожидать PASS — основные ориентиры совпали с макетом, модальный фокус и узкие режимы подтверждены в окне.
  - [x] **T34.8** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T34 build the responsive keyboard accessible desktop shell"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T35

- [x] **Task 35. Диагностические чаты, ввод и выбор доступных серверов**

  **Зависимости**  [T03](01-core.md#t03), [T32](06-codex.md#t32), [T34](07-workbench.md#t34) · **Спецификация**  [application/chats.md](../../specs/application/chats.md), [operations/approval.md](../../specs/operations/approval.md), [tests/scenarios/sessions.md](../../specs/tests/scenarios/sessions.md)

  **Файлы**
  - Создать `src/renderer/features/chat/Chat.tsx`, `src/renderer/features/chat/Composer.tsx`, `src/renderer/features/chat/Servers.tsx`, `src/renderer/features/chat/store.ts`
  - Изменить `src/renderer/workbench/Shell.tsx`, `src/renderer/platform/ide.ts`, `src/contracts/session.ts`, `src/main/ipc.ts`, `src/preload/index.ts`
  - Тесты `tests/ui/chat.test.tsx`, `tests/e2e/chat.spec.ts`

  **Интерфейсы**
  - Вход — `listChats`, `openChat`, `setServers`, `closeChat`, `sendMessage`, `interrupt` и снимок сессии. Для выбора серверов получить только доступные логические ID и подписи.
  - Выход — `Chat({chatId}: ChatProps): ReactElement`, `Composer({chatId}: ChatProps): ReactElement`, `Servers({chatId}: ChatProps): ReactElement`. `useChat(chatId: ChatId): ChatView` различает черновик, сообщения, активный ход и ожидаемые решения.

  - [x] **T35.1** Добавить тест `draft and late replies stay with A`. Переключить A → B → A, доставить отложенный ответ A во время ввода в B. После возврата проверить его наличие ровно один раз в A и оба черновика. Проверить новый чат, поиск Ctrl/Cmd+K по названию, отсутствие разработки, снятие сервера и два узла в одном расследовании.

    ```ts
    expect([aDraft,bDraft,bReceivedFromA,devSearchHits]).toEqual(["черновик A","черновик B",0,0])
    expect([aReceivedFromA, minAt761, minAt760]).toEqual([1,42,36])
    expect([emptySends,composingSends,shiftEnterSends,enterSends]).toEqual([0,0,0,1])
    expect([selectedInA,selectedInB]).toEqual([["test-prod","test-stage"],["test-stage"]])
    expect([backgroundScans,startsAfterRemoval,staleSnapshotWrites,liveSubscriptions]).toEqual([0,0,0,1])
    ```

  - [x] **T35.2** Запустить `pnpm test:ui tests/ui/chat.test.tsx`. Ожидать FAIL — общий черновик, неверный получатель позднего события или неподтверждённая цель.
  - [x] **T35.3** В `store.ts` подписываться до чтения снимка, использовать `useSyncExternalStore` и стабильные ссылки до смены ревизии. Отбрасывать старые ответы, при пропуске перечитать снимок. При отзыве исключать недоступные данные. Проверить Strict Mode, очистку при закрытии и один живой слушатель после повторного монтажа.
  - [x] **T35.4** Собрать «Новый чат», список «Диагностика», активную строку и индикатор ожидания. Поиск по заголовкам с «Нет совпадений», переход с закрытием узкой панели. В шапке рядом с «Консоль» дать компактный выбор «Серверы». Предложить его при первой необходимости. Разрешить менять только серверы этого чата, без выбора путей, ключей и ручного списка контейнеров.
  - [x] **T35.5** В `Composer.tsx` сохранять ввод по chatId. Под вводом только `@result` и отправка. Высота 42–110px, при высоте окна до 760px включительно минимум 36px, радиус контейнера 19px, круглая кнопка 34px. Пробелы не отправлять, Enter вызывает одну отправку, Shift+Enter вставляет строку, IME не прерывать. При отказе отправки оставить черновик. Показать состояние хода, остановку, ошибку и недоступность диагностики.
  - [x] **T35.6** В `Chat.tsx` выводить текст через React, раскрываемые действия с сервером, статусом, результатом и временем. Пузырь оператора справа не шире 83% на широком экране. Проверить отображение «Проверь nginx на обоих серверах» на подготовленной истории с двумя ответами по адресатам. Реальный путь от запроса через подтверждения T36 проверить в T42. В `chat.spec.ts` пройти клавиатурой поиск, выбор серверов и смену чатов. Измерить min-height пустого ввода при высоте 761px и 760px. Не реализовывать распознавание фраз из демо.
  - [x] **T35.7** Проверить `pnpm test:ui tests/ui/chat.test.tsx && pnpm build && pnpm test:e2e tests/e2e/chat.spec.ts`. Ожидать PASS — два чата имеют независимые черновики и наборы серверов, поздний ответ остался в A, ввод и поиск работают без мыши.
  - [x] **T35.8** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T35 connect chat navigation drafts and server selection"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T36

- [x] **Task 36. Доступ к контейнеру, разрешение чтения и согласование SSH**

  **Зависимости**  [T06](01-core.md#t06), [T18](03-remote.md#t18), [T25](05-plugins.md#t25), [T33](06-codex.md#t33), [T35](07-workbench.md#t35) · **Спецификация**  [operations/approval.md](../../specs/operations/approval.md), [application/chats.md](../../specs/application/chats.md), [plugins/runtime.md](../../specs/plugins/runtime.md), [tests/scenarios/sessions.md](../../specs/tests/scenarios/sessions.md)

  **Файлы**
  - Создать `src/renderer/features/approval/Prompt.tsx`, `src/renderer/features/approval/Command.tsx`, `src/renderer/features/approval/Fields.tsx`
  - Изменить `src/renderer/features/chat/Chat.tsx`, `src/contracts/approval.ts`, `src/main/ipc.ts`, `src/preload/index.ts`, `src/renderer/platform/ide.ts`
  - Тесты `tests/ui/approval.test.tsx`, `tests/e2e/approval.spec.ts`

  **Интерфейсы**
  - Вход — `decideContainer`, `allowTemplate`, `decide`, `requestForm`, `startDevelopment`. Идентификатор и текст проверенного плана присылает ядро.
  - Выход — `Prompt({prompt}: PromptProps): ReactElement` со строго разными вариантами container, template, fields и command. Мост даёт `replyPrompt(id: string, decision: Decision): Promise<void>`, `replyFields(id: string, values: FormValues): Promise<void>`, `decideTemplate(id: string, allow: boolean): Promise<void>` и `decideContainer(requestId: string, allow: boolean): Promise<void>`. Main по выданному ID проверяет тип ожидания, владельца и срок. Для допуска шаблона извлекает свой `TemplateKey` из ожидания.

  - [x] **T36.1** Добавить тест `three different decisions`. При первом обращении к stage/nginx отклонить доступ. В другом чате подтвердить доступ и разовое чтение. Допустить шаблон отдельно. Запросить перезапуск, затем отменить. Дважды показать предупреждение о скрипте.

    ```ts
    expect([containerDeniedStarts, startsOnGrant, templateGrantsAfterOnce, restarts]).toEqual([0,0,0,0])
    expect([promptsForA1,promptsForB1,promptsForA2,readGrantsRequired]).toEqual([1,1,1,1])
    expect([warningTexts, scriptStarts]).toEqual([[riskText,riskText],1])
    expect([executedTexts, consoleTexts]).toEqual([["whoami"],["whoami"]])
    expect([staleClicks, pluginTransitionStarts, deniedPrompts, pathEditors]).toEqual([0,0,0,0])
    expect([wrongKind.code,grantsAfterMismatch,startsAfterMismatch]).toEqual(["DENIED",0,0])
    ```

  - [x] **T36.2** Запустить `pnpm test:ui tests/ui/approval.test.tsx`. Ожидать FAIL — поздняя кнопка, форма параметров или допуск контейнера запускают действие без нужного решения.
  - [x] **T36.3** Показать в контексте исходного чата запрос «Разрешить доступ к контейнеру?» с узлом, именем, идентификатором экземпляра и причиной. Явно объяснить срок действия решения в этом чате. Разрешить или отклонить через `decideContainer`. Отдельно для шаблона отобразить исполняемый файл, постоянные и переменные аргументы и диапазоны. Одноразовая кнопка не выдаёт постоянного разрешения.
  - [x] **T36.4** В `Fields.tsx` отрисовать только разрешённые поля SDK. В `Command.tsx` показывать сервер, контейнер, назначение, эффект, смысл параметров и редактируемую команду. Для примера из макета объяснить docker compose, -p shop и влияние restart nginx. Перед исполнением показать именно проверенную команду для разрешённого экземпляра T18. Не выдавать команду для сервиса за команду для одного ID. При неоднозначной цели блокировать отправку до выбора. Отобразить уточнение после редактирования и заново проверенную редакцию.
  - [x] **T36.5** Для warnOnce вывести дословно `Не удалось проверить все действия скрипта. Он может изменить данные или обратиться к ресурсам, закрытым для этого чата. Подтверждение разрешит один запуск.` Отдельно проверить известный запрет без кнопки обхода. «Отмена», «Выполнить», «Создать плагин» и закрытие по Escape ведут к разным проверенным исходам. После отзыва, смены версии или закрытия карточка не действует.
  - [x] **T36.6** В `approval.spec.ts` через настоящий мост передать ID запроса контейнера в `decideTemplate`, убедиться в отказе без выдачи допуска и проверить, что исходный запрос действует. Затем в собранном окне дважды обратиться к одному ID из A и B после разрешения и отказа соответственно. На чат одно решение по ID, в B ноль стартов, в A есть независимый запрос допуска чтения. Смена ID под тем же именем запрашивает доступ ещё раз. Отдельно пройти hostname → whoami, двойной клик, смену A → B → A, возврат прав и позднее решение. Проверить фактические счётчики исполнителя, отсутствие сырых данных в журнале, состояние «Исход неизвестен» без кнопки слепого повтора. Переход в разработку передаёт только текущую разрешённую редакцию.
  - [x] **T36.7** Проверить `pnpm test:ui tests/ui/approval.test.tsx && pnpm build && pnpm test:e2e tests/e2e/approval.spec.ts`. Ожидать PASS — каждое независимое решение действует в своей области, утверждается только фактический текст, дубли не имеют эффекта.
  - [x] **T36.8** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T36 present distinct container template and command decisions"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T37

- [x] **Task 37. Сравнение файлов и подтверждение направления переноса**

  **Зависимости**  [T16](03-remote.md#t16), [T36](07-workbench.md#t36) · **Спецификация**  [application/chats.md](../../specs/application/chats.md), [operations/ssh.md](../../specs/operations/ssh.md)

  **Файлы**
  - Создать `src/contracts/files.ts`, `src/renderer/features/files/Compare.tsx`
  - Изменить `src/renderer/features/chat/Chat.tsx`, `src/main/ipc.ts`, `src/preload/index.ts`, `src/renderer/platform/ide.ts`, `src/application/files.ts`
  - Тесты `tests/ui/compare.test.tsx`, `tests/e2e/compare.spec.ts`

  **Интерфейсы**
  - Вход — `compare`, `copy` T16, доверенный ID текущего предложения. Визуальные значения из `mockups/audit.js`.
  - Выход — `Compare({proposal}: CompareProps): ReactElement`, `compareFiles(id: string, from: FileRef, to: FileRef): Promise<DiffView>` и `changePair(id: string, from: FileRef, to: FileRef): Promise<void>`, `requestCopy(diffId: string): Promise<void>` для согласования T06.

  - [x] **T37.1** Добавить тест `the visible arrow is the write destination`. Открыть «Сравнение конфигураций nginx», поменять направление, запросить diff и удержать старый ответ. Проверить равенство, отмену и последующую замену только получателя.

    ```ts
    expect([fromLabel,toLabel]).toEqual(["stage-web","prod-web"])
    expect(diffLines).toEqual(["− proxy_read_timeout 30s;","+ proxy_read_timeout 60s;"])
    expect([equal.copyButtons, stale.copyButtons, cancelled.writes, approved.restarts]).toEqual([0,0,0,0])
    expect([oldDiffRequest.code,oldDiffRequest.prompts,oldDiffRequest.writes]).toEqual(["STALE",0,0])
    expect(approved.writtenTargets).toEqual(["prod-web"])
    ```

  - [x] **T37.2** Запустить `pnpm test:ui tests/ui/compare.test.tsx`. Ожидать FAIL — после смены адресата виден старый diff или запись направляется источнику.
  - [x] **T37.3** Показать в ленте две подписанные цели, оба пути, направление и «Сравнить». Не подставлять второй сервер по позиции в массиве. Для одного узла и невыбранной цели исключить случайную перезапись. Связать ответ с актуальной парой и запросом. При смене выбора немедленно снять старое действие. Через changePair в main повышать ревизию предложения, отзывать прежний diffId и решение. Принимать новый результат только для действующей ревизии.
  - [x] **T37.4** Показать «Файлы совпадают» без записи или допустимый diff и «Копировать» с направлением. В отдельном диалоге подтвердить оба пути и узла, минусом старое значение назначения, плюсом новое. Явно указать «Без перезапуска nginx». Кнопку подписать «Перезаписать на …». После конфликта требовать нового сравнения.
  - [x] **T37.5** В `compare.spec.ts` после смены направления и возврата подать старый diffId через мост и получить STALE без формы и записи. Сделать новое сравнение и довести копирование до успеха. Проверить оба направления, закрытие и повторное подтверждение, изменение под открытым диалогом и адресата в журнале. Не передавать модели полные файлы. На ошибке второго чтения скрыть действие копирования и показать причину.
  - [x] **T37.6** Проверить `pnpm test:ui tests/ui/compare.test.tsx && pnpm build && pnpm test:e2e tests/e2e/compare.spec.ts`. Ожидать PASS — видимая стрелка совпадает с получателем, исходник сохранён, на отказе, конфликте и совпадении записей нет.
  - [x] **T37.7** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T37 review a directional file diff before replacement"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T38

- [x] **Task 38. Подключение к БД, карточка запроса и редактор SQL**

  **Зависимости**  [T20](04-databases.md#t20), [T21](04-databases.md#t21), [T22](04-databases.md#t22), [T23](04-databases.md#t23), [T24](04-databases.md#t24), [T36](07-workbench.md#t36) · **Спецификация**  [operations/databases.md](../../specs/operations/databases.md), [operations/results.md](../../specs/operations/results.md), [application/chats.md](../../specs/application/chats.md)

  **Файлы**
  - Создать `src/renderer/features/sql/Login.tsx`, `src/renderer/features/sql/QueryCard.tsx`, `src/renderer/features/sql/Review.tsx`
  - Изменить `src/renderer/features/approval/Prompt.tsx`, `src/renderer/features/chat/Chat.tsx`, `src/contracts/database.ts`, `src/renderer/platform/ide.ts`
  - Тесты `tests/ui/sql.test.tsx`, `tests/e2e/sql.spec.ts`

  **Интерфейсы**
  - Вход — `connectDb`, `replyPrompt`, `Mode` и проверенная карточка предложения. Источник дизайна — card(), review() и initialSQL.
  - Выход — `Login({request}: LoginProps): ReactElement`, `QueryCard({item}: QueryProps): ReactElement`, `Review({prompt}: PromptProps): ReactElement`. Результат содержит безопасные поля статуса и ID для T39.

  - [x] **T38.1** Добавить тест `edited query and receiver are inseparable`. В чате 502 открыть «Проверить запрос». В новом чате взять SELECT 42 без цели, выбрать сервер и базу, отредактировать до SELECT 43, поменять получателя и доставить прежнее решение.

    ```ts
    expect([initialMode, submitWithoutTarget, emptySqlEnabled]).toEqual(["private",false,false])
    expect([lockEditorSql,lockStartsBeforeConsent,lockConfirmedSql]).toEqual([initialSQL,0,initialSQL])
    expect([modeOnly.oldStarts,modeOnly.newStarts,modeOnly.agentRows]).toEqual([0,1,0])
    expect([noteForA,noteForB]).toEqual(["проверяю сам",null])
    expect([beforeDecision, staleStarts, declinedStarts, developStarts]).toEqual([0,0,0,0])
    expect([sentSql, finalMode, finalDiaryText]).toEqual(["SELECT 43","save","SELECT 43"])
    expect(leakSites({chat, textHistory, savedState, journal, error, report},credentialMarkers)).toEqual([])
    ```

  - [x] **T38.2** Запустить `pnpm test:ui tests/ui/sql.test.tsx`. Ожидать FAIL — пустой запрос, прежняя цель или прежний режим допускают исполнение.
  - [x] **T38.3** Сделать доверенную форму ручного ввода для выбранного сервера, одной из четырёх СУБД и базы. Секрет в отдельном password-поле только до сдачи формы, очистка при закрытии и ошибке. Не копировать его в редактор, чат, снимки, скриншоты, трассы, отчёты или хранилище браузера. Различать ошибки T20 и показать возможность исправить ввод.
  - [x] **T38.4** Отобразить заголовок «Проверка блокировок», узел, СУБД, базу, ожидаемое действие и SQL. Состояния «Ждёт подтверждения», «Отклонено», ошибка, «Видно только вам», «Сохранено как @result», «Передано агенту». Предусмотреть возврат отклонённого предложения только как новый вызов. Не выводить «Только чтение» по одному префиксу SELECT.
  - [x] **T38.5** В диалоге «Подтверждение запроса» вывести объяснение, итоговый многострочный SQL и необязательное «Пояснение для агента». Три radio в группе «Кому показать результат?» — «Передать агенту», «Показать только мне» по умолчанию, «Сохранить как @result». Показать ограничения выдачи. Правка текста, назначения или режима обновляет редакцию. Повторное нажатие не создаёт второй запрос.
  - [x] **T38.6** В `sql.spec.ts` открыть предложение `postgres-locks` T24 в `Review.tsx`, сверить `initialSQL`, узел и режим private, подтвердить и сопоставить с единственной отправкой наблюдаемому драйверу. В независимых случаях пройти через IPC отмену, переход в разработку и подтверждение изменённого текста. Проверить режимы и отсутствие запуска при закрытии окна, неверной форме и устаревшей кнопке. Подтвердить фактические текст, цель и режим на наблюдаемой стороне ядра. В отдельном случае при неизменных SQL и цели сменить только agent на private, отправить старое решение через IPC. Подтвердить новую редакцию. Проверить отсутствие строк у агента и доставку пояснения «проверяю сам» только исходному чату A.
  - [x] **T38.7** Проверить `pnpm test:ui tests/ui/sql.test.tsx && pnpm build && pnpm test:e2e tests/e2e/sql.spec.ts`. Ожидать PASS — секреты не выходят за форму и порт, редактирование и три получателя работают для одного конечного запроса.
  - [x] **T38.8** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T38 connect trusted database login and editable SQL approval"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T39

- [x] **Task 39. Таблица, @result и подтверждение выбранных ячеек**

  **Зависимости**  [T04](01-core.md#t04), [T35](07-workbench.md#t35), [T38](07-workbench.md#t38) · **Спецификация**  [operations/results.md](../../specs/operations/results.md), [application/chats.md](../../specs/application/chats.md), [tests/scenarios/sessions.md](../../specs/tests/scenarios/sessions.md)

  **Файлы**
  - Создать `src/renderer/features/results/Picker.tsx`, `src/renderer/features/results/Preview.tsx`, `src/renderer/ui/Table.tsx`, `tests/fixtures/orders-locks.ts`
  - Изменить `src/application/results.ts`, `src/application/agent/session.ts`, `src/contracts/results.ts`, `src/main/ipc.ts`, `src/preload/index.ts`, `src/renderer/platform/ide.ts`, `src/renderer/features/chat/Composer.tsx`, `src/renderer/features/sql/QueryCard.tsx`
  - Тесты `tests/ui/results.test.tsx`, `tests/e2e/share.spec.ts`

  **Интерфейсы**
  - Вход — `read`, `preview` и `release` T04. Диагностическому контексту передавать только разрешённый Disclosure через привязанный чат T32.
  - Выход — `listResults(chatId: ChatId): Promise<ResultSummary[]>`, `readResultPage(chatId: ChatId, id: ResultId, query: PageQuery): Promise<ResultPage>`, `previewCells(id: ResultId, pick: PickCells): Promise<Preview>`, `shareCells(previewId: string, note: string): Promise<void>` и `Picker({id}: PickerProps): ReactElement`. При каждом вызове ядро устанавливает Scope. Внутренний метод сессии `sendSelection(s: Scope, selection: Disclosure): Promise<TurnId>` принимает только результат `release` и не публикуется в мосте.

  - [x] **T39.1** Добавить тест `hidden selections survive filtering`. Использовать шесть строк sampleRows из audit.js и размер страницы 2. На первой странице отметить PID 4271. Найти по `billing-worker` строку 4302 со второй страницы, отметить её, оставить pid и blocked_by. Фильтр orders-api скрывает 4302. Вернуться из предпросмотра, затем подтвердить ровно один раз.

    ```ts
    expect([firstPagePids,searchPids]).toEqual([["4271","4276"],["4302"]])
    expect([foreignPage.code,expiredPage.code,deniedPageRows]).toEqual(["DENIED","DENIED",0])
    expect(leakSites({foreignPage,expiredPage},allPrivateValues)).toEqual([])
    expect([selectedRows, hiddenRows, selectedColumns]).toEqual([2,1,2])
    expect(projected.rows).toEqual([["4271","3910"],["4302","4271"]])
    expect(confirmed.rows).toEqual(projected.rows)
    expect([shareCount, typedResultExpansions, visibleFromB, expiredShares]).toEqual([1,0,0,0])
    expect(leakSites({agent},["billing-worker","00:00:58","4361"])).toEqual([])
    expect(leakSites({journal},allPrivateValues)).toEqual([])
    expect([oldPreview.code,oldPreview.deliveries,confirmed.note]).toEqual(["STALE",0,"выборка"])
    expect([selectionTurnsInA,selectionTurnsInB,extraToolReplies,automaticRetries]).toEqual([1,0,0,0])
    ```

  - [x] **T39.2** Запустить `pnpm test:ui tests/ui/results.test.tsx`. Ожидать FAIL — скрытый выбор потерян либо подтверждается другой набор данных.
  - [x] **T39.3** Связать `@result` с результатами текущего чата во всех трёх режимах, показывать сервер, режим и безопасный текст SQL. Для пустого списка дать подсказку. Вручную введённое `@result` остаётся текстом. В agent показать разрешённую таблицу, в private сразу открыть отбор, в save оставить его закрытым до обращения.
  - [x] **T39.4** Сделать широкую таблицу до 40vh с фиксированной шапкой, доступными чекбоксами строк и столбцов, состоянием indeterminate, поиском по всем столбцам и выбором только видимых строк. Скрытые отметки сохраняются и учитываются в счётчике aria-live. В `readResultPage` проверять документ и живой Scope в main. Через `read` T04 сверять владельца, срок и право чтения перед поиском и перед выдачей. `PageQuery` несёт ограниченный текст, смещение и размер страницы. Фильтровать по всем разрешённым оператору значениям до разбиения на страницы. `ResultPage` возвращает только запрошенные строки с устойчивыми позиционными ID, столбцы, число совпадений и признак усечения. Смена фильтра сбрасывает смещение и исключает старые ответы. При пустой строковой или столбцовой выборке выключить «Предпросмотр».
  - [x] **T39.5** В `Preview.tsx` показать «Что получит агент», фактическую ограниченную проекцию с отметкой неполноты и «Комментарий». «Изменить выбор» сохраняет фильтр и текст, снимает старый ID через `discardPreview(previewId: string): Promise<void>` в мосте и ядре. После возврата предъявить старый ID через IPC и убедиться в отказе. «Отправить в чат» предъявляет ID предпросмотра, не доверяет ячейкам из renderer. Перед выдачей ещё раз проверить права, версию и чат. В `src/application/agent/session.ts` передать подтверждённые ячейки и комментарий как одно новое сообщение оператора через механизм T32 в исходный диалог. Не открывать остальные строки при последующей обработке. Не дублировать ответ на старый RPC.
  - [x] **T39.6** В `share.spec.ts` через настоящий мост воспроизвести поиск за первой страницей из T39.1. Из B запросить результат A, затем в A запросить страницу по просроченному ID. Оба запроса отклонить до выдачи строк, числа совпадений и любых значений. На действующем результате проверить три режима, повторное открытие оригинала и создание другой выборки. Проверить смешанные дубли заголовков, переход к B и позднюю отправку после закрытия A. Сопоставить ответ инструмента и фактическую передачу в ход исходного чата T32 с комментарием «выборка». Сымитировать потерю ответа на отправку, повторный клик и смену видимого чата. Проверить по обращениям к провайдеру, что отправка не повторилась и B ничего не получил. В `entries` проверить отсутствие всех значений приватной таблицы, включая переданные. Проверку файла после отправки выполнить в T40.
  - [x] **T39.7** Проверить `pnpm test:ui tests/ui/results.test.tsx && pnpm build && pnpm test:e2e tests/e2e/share.spec.ts`. Ожидать PASS — в чат ровно один раз переданы только четыре указанные ячейки и комментарий, оригинал остаётся приватным, в B ссылка не работает.
  - [x] **T39.8** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T39 preview and share exact cells from chat scoped results"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T40

- [x] **Task 40. Консоль, фильтры, экспорт и безопасное воспроизведение JSONL**

  **Зависимости**  [T07](01-core.md#t07), [T35](07-workbench.md#t35), [T39](07-workbench.md#t39) · **Спецификация**  [application/console.md](../../specs/application/console.md), [tests/scenarios/sessions.md](../../specs/tests/scenarios/sessions.md)

  **Файлы**
  - Создать `src/application/archive.ts`, `src/host/audit/archive-files.ts`, `src/renderer/features/console/Console.tsx`, `tests/fixtures/archive.ts`
  - Изменить `src/contracts/audit.ts`, `src/main/ipc.ts`, `src/preload/index.ts`, `src/renderer/platform/ide.ts`, `src/renderer/workbench/Shell.tsx`
  - Тесты `tests/unit/archive.test.ts`, `tests/ui/console.test.tsx`, `tests/e2e/replay.spec.ts`

  **Интерфейсы**
  - Вход — `entries(filter: AuditFilter)`, реальные очищенные записи T07 и локальные фикстуры форматов readLog из audit.js.
  - Выход — `exportLog(source: LogSource, filter: AuditFilter): Promise<ArchiveFile>`, `readArchive(bytes: Uint8Array, limits: ArchiveLimits): Archive`, `Console({chatId}: ChatProps): ReactElement`. ArchiveFile — безопасное имя и разрешённые байты. LogSource выбирает живую сессию либо конкретный ID проверенного архива. Импорт не зависит от исполнителя.

  - [x] **T40.1** Добавить тест `export ignores search and replay never executes`. Смешать пять операций, в том числе изменение. Для prod оставить номера 1,2,4 и для stage 3,5. Сузить экран поиском и шагом просмотра, выгрузить повторно, открыть архив и пройти вперёд и назад. При совпадающих chatId=A и server=prod в разных сессиях live и archive повторить выгрузку самого архива на первом шаге с поиском, затем вернуться к живому журналу. В обеих выгрузках private после T39 проверить отсутствие всех исходных значений, в том числе переданных агенту.

    ```ts
    expect([prodSeq,stageSeq,reassembled]).toEqual([[1,2,4],[3,5],[1,2,3,4,5]])
    expect([archiveExport.session,archiveExport.seq,afterReturn.session]).toEqual(["archive",[1,2,4],"live"])
    expect(archiveExport.name).toBe("server-debugger-archive-chat-A-server-prod.jsonl")
    expect(leakSites({archiveExport},["LIVE_ONLY",...allPrivateValues])).toEqual([])
    expect([firstStep, afterNext, afterBack, executorCalls, networkCalls]).toEqual([1,2,1,0,0])
    expect([new Set(sessions).size, duplicateRows, legacySqlVisible]).toEqual([1,0,false])
    expect(leakSites({archive,dom,errors},secretMarkers)).toEqual([])
    ```

  - [x] **T40.2** Запустить `pnpm test:unit tests/unit/archive.test.ts`. Ожидать FAIL — фильтр поиска меняет экспорт, нумерация сбрасывается или загружаемый текст достигает исполнителя.
  - [x] **T40.3** В `archive.ts` разделить выбор текущего чата/всей сессии и сервера от текстового поиска и номера шага. Разрешать источник по идентификатору и привязке окна. Экспортировать всю допустимую область выбранного источника без повторной нумерации, с исходными session и seq, одной записью на строку и завершающим LF. Имя `server-debugger-<session>-chat-<chat>-server-<server>.jsonl` строить из безопасных идентификаторов. Файлы читать и сохранять только в разрешённой области проекта без автоматической записи в Downloads.
  - [x] **T40.4** Для `readArchive` валидировать размеры до разбора, UTF-8, версии и структуру, даты, единую сессию, положительные возрастающие seq с допустимыми пропусками. Неприемлемый архив не заменяет доступную сессию. Прогнать ровно 10 МиБ и 10 000 строк и отдельно превышение на единицу как профиль совместимости макета. Не закреплять этим лимиты дискового журнала приложения.
  - [x] **T40.5** Поддержать современный экспорт и пары command/result с совпадением operation, target и chatId. Для старого SQL скрыть результат. В отсутствии session и seq показать условный идентификатор по времени первой строки и номер строки, предупредить о невозможности точного межфайлового порядка. Не объединять файлы разных запусков. Проверить несовпадающую пару, вредоносную разметку, дубль номера и повреждённую последнюю строку.
  - [x] **T40.6** В `Console.tsx` перенести фильтры и область 49vh из openAudit. Показать локальное время, номер, адресата, тип, итоговый ввод, раздельные потоки, код, ошибку, усечение и неизвестный исход. Выводить как текст. «Загрузить JSONL» открывает отдельный архив с первого шага. «Назад», «Далее», «К сессии» не затрагивают текущие операции. Проверить экспорт по каждому чату и серверу, повтор без дубликатов и отключённые кнопки на границах.
  - [x] **T40.7** Проверить `pnpm test:unit tests/unit/archive.test.ts && pnpm test:ui tests/ui/console.test.tsx && pnpm build && pnpm test:e2e tests/e2e/replay.spec.ts`. Ожидать PASS — сохранён порядок, закрытые строки не попали в файл, повторное открытие и перемотка дают ноль сетевых запросов и команд.
  - [x] **T40.8** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T40 export safe JSONL and replay archives without execution"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).

### T41

- [x] **Task 41. Каталог утилит и студия разработки**

  **Зависимости**  [T28](05-plugins.md#t28), [T33](06-codex.md#t33), [T36](07-workbench.md#t36), [T38](07-workbench.md#t38) · **Спецификация**  [plugins/README.md](../../specs/plugins/README.md), [plugins/development.md](../../specs/plugins/development.md), [application/chats.md](../../specs/application/chats.md)

  **Файлы**
  - Создать `src/renderer/features/plugins/Catalog.tsx`, `src/renderer/features/plugins/Studio.tsx`, `src/renderer/features/plugins/studio.css`
  - Изменить `src/renderer/workbench/Shell.tsx`, `src/renderer/features/approval/Command.tsx`, `src/renderer/features/sql/Review.tsx`, `src/application/plugins/drafts.ts`, `src/renderer/platform/ide.ts`, `src/contracts/development.ts`, `src/preload/index.ts`, `src/main/ipc.ts`
  - Тесты `tests/ui/plugins.test.tsx`, `tests/e2e/studio.spec.ts`

  **Интерфейсы**
  - Вход — `openDraft`, `startDevelopment`, `requestChange` и `publishDraft`. Каталог и активные кандидаты принадлежат ядру.
  - Выход — `Catalog(): ReactElement` и `Studio({draftId}: StudioProps): ReactElement`. Мост `listPlugins(): Promise<PluginCard[]>` и `editPlugin(source: DraftSource): Promise<Draft>`, `updateDraft(draftId: string, revision: string, fields: {name: string, purpose: string}): Promise<Draft>` передаёт проверенные данные, идентификаторы и разрешённый текст.

  - [x] **T41.1** Добавить тест `draft survives navigation without executing`. Проверить три карточки макета, создать и продолжить черновик. Войти из отредактированных команд SSH и SQL. Оставить несохранённую диагностику, выполнить успешное и ошибочное обновление и удалить утилиту во время сборки.

    ```ts
    expect([manualRunButtons, commandsOnTransition, extraDiagnosticChats]).toEqual([0,0,0])
    expect([draftLabel, pendingTextKept, returnedResultId]).toEqual(["Черновик",true,originalId])
    expect([duringSave,afterValid,afterInvalid,afterDeletedBuild]).toEqual(["v1","v2","v2",null])
    expect([reopened.name, published.purpose, adjacentChanged,manualAgentCalls]).toEqual(["Лог","Проверка 502",false,0])
    expect([reopened.purpose, published.name, staleFields.code]).toEqual(["Проверка 502","Лог","CONFLICT"])
    expect([sshSourceMatches,sqlSourceMatches,foreignDraftVisible]).toEqual([true,true,false])
    ```

  - [x] **T41.2** Запустить `pnpm test:ui tests/ui/plugins.test.tsx`. Ожидать FAIL — черновик потерян, видна старая сборка или переход выполняет действие.
  - [x] **T41.3** Из нижней кнопки «Плагины» открыть «Серверные утилиты». Отобразить «Журнал nginx», «Сравнение конфигураций nginx» и «Блокировки PostgreSQL» из реестра, состояние версии и понятную причину недоступности. Поддержать «Новый плагин», «Редактировать», «Черновик», «Продолжить», «Каталог» и «К чату». Не добавлять ручной запуск.
  - [x] **T41.4** В `Studio.tsx` разместить слева обсуждение и ввод с aria-live, справа «Черновик утилиты», «Название», «Назначение», «Исходный текст», «Параметры и вывод» и «Сохранить в каталог». В широкой студии использовать `minmax(0,1fr) minmax(325px,39%)`. Узкую перестроить так, чтобы все поля оставались доступны с клавиатуры без обрезания.
  - [x] **T41.5** В `drafts.ts` реализовать `updateDraft` с проверкой владельца и ревизии, не перетирать правки из соседней версии. В `studio.spec.ts` вручную записать «Лог» и «Проверка 502» без Codex. Заново открыть черновик, сохранить и проверить поля в каталоге и сохранность соседней утилиты. Проверить обязательность обоих текстовых полей, привязку работы к draftId и состояние при валидации, сбое сборки и конфликте. Показать последнюю рабочую редакцию, объяснить отдельное разрешение нового шаблона. При удалении снять действие и не показать запоздалую публикацию.
  - [x] **T41.6** В `studio.spec.ts` пройти «Создать плагин» из обеих форм. Показать изменённый исходный текст, безопасный отказ при обнаружении реквизитов, продолжение обсуждения и возврат в исходную диагностику с её вводом и результатами. Успешное обновление проверить поиском из того же чата без перезапуска.
  - [x] **T41.7** Проверить `pnpm test:ui tests/ui/plugins.test.tsx && pnpm build && pnpm test:e2e tests/e2e/studio.spec.ts`. Ожидать PASS — черновики и диалоги разделены, обе точки входа работают, видимая версия соответствует реестру, каталог не запускает серверных операций.
  - [x] **T41.8** Сверить изменения с `git diff --check` и зафиксировать `git commit -m "T41 connect the plugin catalog and draft studio to development"` по [правилу фиксации](2026-12-23-server-debugger.md#commit).
