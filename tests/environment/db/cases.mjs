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
