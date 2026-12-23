CREATE ROLE reader LOGIN;
ALTER ROLE reader SET log_statement = 'all';
CREATE DATABASE shop;
\connect shop
CREATE TABLE orders (id integer PRIMARY KEY, status text NOT NULL);
INSERT INTO orders VALUES (1, 'ok'), (2, 'failed'), (3, 'failed');
GRANT SELECT ON orders TO reader;
