export const mysqlReaders = { mysql: "mysql_reader", mariadb: "maria_reader" };

const series = (count) =>
  `(SELECT 1 AS i UNION ALL SELECT 2${count >= 3 ? " UNION ALL SELECT 3" : ""}${count === 4 ? " UNION ALL SELECT 4" : ""}) AS g`;

export const mysqlExtraCases = { do: ["do", "afterDo"], json: ["json"] };

export const mysqlStatements = {
  do: "DO 1 /* sd:do */",
  afterDo: "SELECT 1 /* sd:after-do */",
  json: `SELECT JSON_EXTRACT(JSON_ARRAY(CASE i WHEN 1 THEN 'тест😀' ELSE 'tail' END), '$[0]') AS private_doc FROM ${series(2)} ORDER BY i /* sd:json */`,
  observerPrepared: "SELECT 2 /* sd:observer-prepared */",
  query: "SELECT nonexistent FROM orders /* sd:query */",
  exact: `SELECT i FROM ${series(3)} ORDER BY i /* sd:exact */`,
  read: `SELECT i FROM ${series(4)} ORDER BY i /* sd:read */`,
  delivery: `SELECT i FROM ${series(4)} ORDER BY i /* sd:delivery */`,
  utf8: `SELECT CASE i WHEN 1 THEN 'a😀' WHEN 2 THEN '😀😀' ELSE 'TAIL' END AS v FROM ${series(3)} ORDER BY i /* sd:utf8 */`,
  utf8Exact: `SELECT CASE i WHEN 1 THEN 'a😀' ELSE '😀😀' END AS v FROM ${series(2)} ORDER BY i /* sd:utf8-exact */`,
  utf8Delivery: `SELECT CASE i WHEN 1 THEN 'a😀Z' WHEN 2 THEN 'é😀' WHEN 3 THEN 'ok' ELSE 'TAIL' END AS v FROM ${series(4)} ORDER BY i /* sd:utf8-delivery */`,
  activeClose: "SELECT SLEEP(4) FROM orders LIMIT 1 /* sd:active-close */",
  timeout: "SELECT SLEEP(6) /* sd:timeout */",
};

const markerSelect =
  "SELECT marker, CAST(18446744073709551615 AS UNSIGNED) AS v, NULL AS v FROM destination_marker";
export const pairQuery = `${markerSelect} WHERE SLEEP(4) = 0 /* sd:pair */`;
export const pairRepeatQuery = `${markerSelect} /* sd:pair-repeat */`;
export const pairMarkers = { mysql: "from-mysql", mariadb: "from-mariadb" };
