CREATE DATABASE shop CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
CREATE TABLE shop.orders (
  id INTEGER NOT NULL,
  status VARCHAR(16) NOT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB;
INSERT INTO shop.orders (id, status) VALUES (1, 'ok'), (2, 'failed'), (3, 'failed');
