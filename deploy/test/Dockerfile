# AlmaLinux 9 com systemd, para testar deploy/setup-server.sh no CI (BE-140). Não vai para produção.
ARG REGISTRY=public.ecr.aws/docker/library
FROM ${REGISTRY}/almalinux:9
RUN dnf -y -q install systemd openssh-server openssh-clients sudo rpcbind && dnf clean all \
  && ssh-keygen -A && systemctl enable sshd rpcbind.socket
CMD ["/sbin/init"]
