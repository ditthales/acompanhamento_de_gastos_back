#!/usr/bin/env bash
# Baixa as imagens do registro da Amazon citadas nos arquivos informados (BE-185). Quando ele recusa
# por limite de dados (429), que é dividido entre as máquinas do GitHub, baixa do espelho do Google e dá
# à imagem o mesmo nome: quem vem depois já a encontra na máquina. Só para o GitHub Actions.
# Uso: pull-images.sh <arquivo>...
set -euo pipefail

registry=public.ecr.aws/docker/library
mirror=mirror.gcr.io/library

images=$(grep -hoE "$registry/[a-z0-9-]+:[a-z0-9.-]+" "$@" | sort -u)
for image in $images; do
  docker pull -q "$image" && continue
  copy=$mirror/${image#"$registry/"}
  echo "Usando $copy"
  docker pull -q "$copy"
  docker tag "$copy" "$image"
done
