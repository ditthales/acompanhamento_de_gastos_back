-- Cria os papéis e o banco da aplicação. Roda como superusuário:
--   * no docker compose (montado em /docker-entrypoint-initdb.d, só na 1ª subida do volume);
--   * no CI (psql -f docker/init.sql);
--   * nos testes (Testcontainers copia este arquivo para o container);
--   * em produção (deploy/compose.yml, BE-141), na criação do banco.
-- As senhas abaixo são de DESENVOLVIMENTO. APP_OWNER_PASSWORD e APP_USER_PASSWORD, quando existem no
-- ambiente, tomam o lugar delas; em produção o Compose não sobe sem as duas.
\set owner_password app_owner_dev
\set user_password app_user_dev
\getenv owner_password APP_OWNER_PASSWORD
\getenv user_password APP_USER_PASSWORD

-- Dono das tabelas: roda as migrações.
CREATE ROLE app_owner LOGIN PASSWORD :'owner_password';

-- Usado pela API: sem superusuário e sem BYPASSRLS, para que o RLS sempre valha.
CREATE ROLE app_user LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'user_password';

CREATE DATABASE gastos OWNER app_owner;

\connect gastos

-- No PostgreSQL 16 o schema public pertence a pg_database_owner (= app_owner aqui).
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO app_user;

-- Tudo o que app_owner criar nas migrações fica acessível para app_user.
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user;
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO app_user;
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO app_user;
