# Как выразить правила предметной области в TypeScript

Начни с названий состояний и возможных исходов. Объедини поля, которые обязаны появляться вместе. При одном условии достаточно функции. При нескольких взаимоисключающих режимах опиши варианты с полем `kind`. Изолируй чистый переход, когда одна и та же гонка проявляется в разных обработчиках.

## Переход без I/O

В этой модели результат поиска заменяется целиком. Один экземпляр состояния обслуживает одну панель. Контроллер выдаёт разные монотонно возрастающие номера для каждого запуска, включая повтор того же текста запроса.

```ts
type SearchState =
  | { kind: "idle" }
  | { kind: "cancelled" }
  | { kind: "pending", run: number }
  | { kind: "ready", rows: readonly string[] }
  | { kind: "failed", code: "DENIED" | "IO" }

type SearchFailure = Extract<SearchState, { kind: "failed" }>["code"]
type SearchEvent =
  | { kind: "start", run: number }
  | { kind: "done", run: number, rows: readonly string[] }
  | { kind: "error", run: number, code: SearchFailure }
  | { kind: "cancel", run: number }

function unreachable(value: never): never {
  throw new Error("Unknown search event")
}

function transition(state: SearchState, event: SearchEvent): SearchState {
  if (event.kind === "start") return { kind: "pending", run: event.run }
  if (state.kind !== "pending" || state.run !== event.run) return state

  switch (event.kind) {
    case "done": return { kind: "ready", rows: event.rows }
    case "error": return { kind: "failed", code: event.code }
    case "cancel": return { kind: "cancelled" }
    default: return unreachable(event)
  }
}
```

Публикуй `start` синхронно в порядке намерений до запуска работы. Контроллер отвечает за реальную отмену и преобразование отказов в события. Переход лишь решает, что показывать. После `done` не изменяй переданный массив. Для последовательности `start(1), start(2), error(1), done(2), cancel(2)` останутся строки второго поиска. Проверь, что проигнорированное событие сохраняет прежнюю ссылку. Для выдачи по частям добавь явные переходы для порций и проверку последовательности.

## Граница, реестр и частичное изменение

- У сетевого сообщения, IPC и сохранённого профиля входной тип `unknown`. Декодируй один раз на каждой границе доверия. Получи проверенный объект. `as T`, ложный предикат `is T` и `!` не проверяют содержимое. Не пиши в журнал сырой ввод из ветки `default`.
- Для ожидаемых исходов используй объединение с кодами. Оставь пользователю возможность отличить отказ в доступе, пустой результат, отмену, конфликт и потерю связи. Если низкоуровневый вызов бросает, перехвати `unknown` там, где знаешь его смысл.
- Для конечной таблицы задай точные ключи и `satisfies`. Типы параметров внутри одной среды можно получать через `Parameters` и `Awaited<ReturnType<…>>`. Через транспорт передавай отдельные схемы данных.

```ts
const labels = {
  DENIED: "Доступ к поиску закрыт",
  IO: "Не удалось прочитать файлы"
} satisfies Record<SearchFailure, string>

type PreferencePatch = { wrap?: boolean | null }

function applyWrap(old: boolean, patch: PreferencePatch, inherited: boolean) {
  if (!Object.prototype.hasOwnProperty.call(patch, "wrap")) return old
  return patch.wrap ?? inherited
}
```

Второй блок продолжает первый. В проверенном патче отсутствие свойства означает «оставить», `null` — «сбросить на унаследованное», `false` — «выключить». Явный `undefined` на входе запрети. Для номера строки 0, пустого текста и выключенной настройки проверяй отсутствие явно. `filter(Boolean)` удалит все три значения.

## Проверка

В новом проекте включи `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `noImplicitOverride` и `forceConsistentCasingInFileNames`. Обрабатывай отсутствие первого элемента и результата `Map.get`. Для идентификаторов с одинаковым представлением и разным смыслом используй именованные поля или отдельные типы с проверяемыми конструкторами. Не сравнивай лексикографически непрозрачные ревизии диска.

Попробуй добавить новый исход в `SearchState` для поля `code` и пропустить его в `labels`. Проверка типов должна упасть. В тесте патча различи `{}`, `{ wrap: null }` и `{ wrap: false }`. Не лечи нарушение контракта расширением всех типов до `string` или `any`.
