CREATE DATABASE shop CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin;
CREATE TABLE shop.orders (
  id INT PRIMARY KEY,
  status VARCHAR(16) NOT NULL
) ENGINE=InnoDB;
INSERT INTO shop.orders VALUES (1, 'ok'), (2, 'failed'), (3, 'failed');
