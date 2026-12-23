CREATE DATABASE shop;
CREATE TABLE shop.orders (id UInt64, status String) ENGINE = MergeTree ORDER BY id;
INSERT INTO shop.orders VALUES (1, 'ok'), (2, 'failed'), (3, 'failed');
