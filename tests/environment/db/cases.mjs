export const n = 3;

export const statements = {
  control: "SELECT count(*) AS failed_count FROM orders WHERE status = 'failed' /* sd:control */",
  cancelled:
    "SELECT count(*) AS failed_count FROM orders WHERE status = 'failed' /* sd:cancelled */",
  original: "SELECT count(*) AS failed_count FROM orders WHERE status = 'failed' /* sd:original */",
  edited: "SELECT count(*) AS edited_count FROM orders WHERE status = 'ok'",
  role: "INSERT INTO orders VALUES (4, 'ok') /* sd:role */",
  query: "SELECT 1 / (id - 1) FROM orders ORDER BY id /* sd:query */",
  exact: "SELECT i FROM generate_series(1, 3) AS g(i) ORDER BY i /* sd:exact */",
  read: "SELECT i FROM generate_series(1, 4) AS g(i) ORDER BY i /* sd:read */",
  delivery: "SELECT i FROM generate_series(1, 4) AS g(i) ORDER BY i /* sd:delivery */",
  utf8: "SELECT CASE i WHEN 1 THEN 'a😀' WHEN 2 THEN '😀😀' ELSE 'TAIL' END AS v FROM generate_series(1, 3) AS g(i) ORDER BY i /* sd:utf8 */",
  utf8Exact:
    "SELECT CASE i WHEN 1 THEN 'a😀' ELSE '😀😀' END AS v FROM generate_series(1, 2) AS g(i) ORDER BY i /* sd:utf8-exact */",
  utf8Delivery:
    "SELECT CASE i WHEN 1 THEN 'a😀Z' WHEN 2 THEN 'é😀' WHEN 3 THEN 'ok' ELSE 'TAIL' END AS v FROM generate_series(1, 4) AS g(i) ORDER BY i /* sd:utf8-delivery */",
  activeClose: "SELECT pg_sleep(9) FROM orders LIMIT 1 /* sd:active-close */",
  liveControl:
    "SELECT count(*) AS failed_count FROM orders WHERE status = 'failed' /* sd:live-control */",
  liveDown: "SELECT 1 /* sd:live-down */",
  observerStatement: "SELECT 1 /* sd:observer-statement */",
  timeout: "SELECT pg_sleep(6) /* sd:timeout */",
  auth: "SELECT 1 /* sd:auth */",
  broken: "SELECT 1 /* sd:broken */",
  closing: "SELECT 1 /* sd:closing */",
};

export const databaseCases = [
  "control",
  "cancelled",
  "edited",
  "role",
  "query",
  "auth",
  "broken",
  "closing",
  "exact",
  "read",
  "delivery",
  "utf8",
  "utf8Exact",
  "utf8Delivery",
  "activeClose",
  "timeout",
];

export const submittedStatements = [
  "control",
  "edited",
  "role",
  "query",
  "exact",
  "read",
  "delivery",
  "utf8",
  "utf8Exact",
  "utf8Delivery",
  "activeClose",
  "timeout",
];

const clickhouseStatements = {
  ...statements,
  role: "INSERT INTO orders SELECT toUInt64(4), 'ok'",
  query: "SELECT intDiv(1, id - 1) FROM orders ORDER BY id",
  exact: "SELECT number + 1 AS i FROM numbers(3) ORDER BY i",
  read: "SELECT number + 1 AS i FROM numbers(4) ORDER BY i",
  delivery: "SELECT number + 1 AS i FROM numbers(4) ORDER BY i /* sd:delivery */",
  utf8: "SELECT multiIf(number = 0, 'a😀', number = 1, '😀😀', 'TAIL') AS v FROM numbers(3) ORDER BY number",
  utf8Exact: "SELECT if(number = 0, 'a😀', '😀😀') AS v FROM numbers(2) ORDER BY number",
  utf8Delivery:
    "SELECT multiIf(number = 0, 'a😀Z', number = 1, 'é😀', number = 2, 'ok', 'TAIL') AS v FROM numbers(4) ORDER BY number",
  activeClose: "SELECT sleepEachRow(2) FROM numbers(4) SETTINGS max_block_size = 1",
  timeout: "SELECT sleepEachRow(2) FROM numbers(3) SETTINGS max_block_size = 1",
  uint64: "SELECT toUInt64('9007199254740993') AS large, NULL AS n, 'ᴺᵁᴸᴸ' AS literal",
  missingUser: "SHOW CREATE USER no_such_user",
  readonly: "SELECT count(*) AS failed_count FROM orders WHERE status = 'failed' /* sd:readonly */",
  partial:
    "SELECT repeat('x', if(number = 0, 1, 262144) + throwIf(number > 1)) AS v FROM numbers(3) SETTINGS max_block_size = 1, max_threads = 1, output_format_parallel_formatting = 0",
  partialTimeout:
    "SELECT repeat('x', if(number = 0, 1, 262144) + if(number < 2, 0, sleepEachRow(2))) AS v FROM numbers(3) SETTINGS max_block_size = 1, max_threads = 1, output_format_parallel_formatting = 0, short_circuit_function_evaluation = 'force_enable'",
};

export function statementsFor(engine) {
  return engine === "clickhouse" ? clickhouseStatements : statements;
}

export const clickhouseExtraCases = [
  "uint64",
  "missingUser",
  "readonly",
  "partial",
  "partialTimeout",
];
