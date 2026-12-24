import type { FormEvent } from "react";
import type { FormSpec, FormValues, Scalar } from "../../../contracts/sdk";

export function Fields({
  schema,
  disabled,
  onReply,
}: {
  schema: FormSpec;
  disabled: boolean;
  onReply(this: void, values: FormValues | null): void;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const values = Object.create(null) as Record<string, Scalar>;
    for (const field of schema.fields) {
      const value = data.get(field.id);
      if (typeof value !== "string" || (!field.required && value === "")) continue;
      values[field.id] =
        field.type === "number"
          ? Number(value)
          : field.type === "boolean"
            ? value === "true"
            : value;
    }
    onReply({ values });
  }

  return (
    <form onSubmit={submit} autoComplete="off">
      <fieldset disabled={disabled}>
        {schema.fields.map(({ id, label, type, privacy, required }) => (
          <label key={id}>
            <span>{label}</span>
            <small>
              {privacy === "secret"
                ? "Секрет"
                : privacy === "private"
                  ? "Только оператору"
                  : "Доступно утилите"}
            </small>
            {type === "boolean" ? (
              <select name={id} required={required}>
                <option value="">Выберите значение</option>
                <option value="true">Да</option>
                <option value="false">Нет</option>
              </select>
            ) : (
              <input
                name={id}
                required={required}
                maxLength={4096}
                type={privacy === "secret" ? "password" : type}
                step={type === "number" ? "any" : undefined}
                inputMode={type === "number" ? "decimal" : undefined}
              />
            )}
          </label>
        ))}
        <div className="approval-actions">
          <button type="button" onClick={() => onReply(null)}>
            Отмена
          </button>
          <button type="submit">Отправить</button>
        </div>
      </fieldset>
    </form>
  );
}
