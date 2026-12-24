import type { ResultPage } from "../../contracts/results";

type Selection = {
  rows: ReadonlySet<number>;
  excluded: ReadonlySet<number>;
  selectRows(ids: number[], checked: boolean): void;
  selectColumns(ids: number[], checked: boolean): void;
};

function Toggle({
  label,
  count,
  total,
  onChange,
}: {
  label: string;
  count: number;
  total: number;
  onChange: (checked: boolean) => void;
}) {
  return (
    <input
      type="checkbox"
      aria-label={label}
      checked={total > 0 && count === total}
      disabled={total === 0}
      ref={(node) => {
        if (node) node.indeterminate = count > 0 && count < total;
      }}
      onChange={(event) => onChange(event.currentTarget.checked)}
    />
  );
}

export function Table({
  columns,
  rows,
  selection,
}: {
  columns: ResultPage["columns"];
  rows: ResultPage["rows"];
  selection?: Selection;
}) {
  return (
    <div className="result-table" tabIndex={0} role="region" aria-label="Таблица результатов">
      <table>
        <thead>
          <tr>
            {selection && (
              <th scope="col">
                <Toggle
                  label="Все видимые строки"
                  count={rows.filter(({ id }) => selection.rows.has(id)).length}
                  total={rows.length}
                  onChange={(checked) =>
                    selection.selectRows(
                      rows.map(({ id }) => id),
                      checked,
                    )
                  }
                />
              </th>
            )}
            {columns.map(({ id, heading }, index) => (
              <th scope="col" key={id}>
                {selection && (
                  <Toggle
                    label={`Столбец ${index + 1} ${heading}`}
                    count={Number(!selection.excluded.has(id))}
                    total={1}
                    onChange={(checked) => selection.selectColumns([id], checked)}
                  />
                )}
                {heading}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ id, cells }) => (
            <tr key={id}>
              {selection && (
                <td>
                  <Toggle
                    label={`Строка ${id + 1}`}
                    count={Number(selection.rows.has(id))}
                    total={1}
                    onChange={(checked) => selection.selectRows([id], checked)}
                  />
                </td>
              )}
              {columns.map((column, index) => (
                <td key={column.id}>{cells[index]}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
