/**
 * Imagem do PostgreSQL dos testes (BE-133): o espelho das imagens oficiais no Amazon ECR Public, sem
 * o limite de downloads do Docker Hub. `POSTGRES_IMAGE` troca por outra (outro registro ou versão).
 */
export const POSTGRES_IMAGE =
  process.env.POSTGRES_IMAGE || 'public.ecr.aws/docker/library/postgres:16';
